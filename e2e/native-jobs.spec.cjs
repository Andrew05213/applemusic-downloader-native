'use strict';
const { test, expect } = require('@playwright/test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const renderer = pathToFileURL(path.resolve(__dirname, '../src/renderer/native-index.html')).href;

async function install(page) {
  await page.clock.install();
  await page.route(/^https?:\/\//, route => route.fulfill({ status: 204, body: '' }));
  await page.addInitScript(() => {
    window.jobFixture = {
      jobs: ['one','two'].map(id => ({id, url:'https://music.apple.com/us/album/' + id,
        status:'succeeded', total:1, succeeded:1, failed:0, skipped:0, unavailable:0,
        items:[{sourceId:id, name:'Fixture ' + id, status:'succeeded'}]})),
      calls:[], details:{}, holdDelete:false, holdList:false, pendingDeletes:[], pendingLists:[], pendingRechecks:[],
      holdRecheck:false, recheckState:'authenticated', deleteError:'', failList:false,
      pendingPages:[],holdPage:false,failPage:false,
      releaseDeletes(){this.pendingDeletes.splice(0).forEach(resolve=>resolve());},
      releaseLists(){this.pendingLists.splice(0).forEach(resolve=>resolve());},
      releaseRechecks(){this.pendingRechecks.splice(0).forEach(resolve=>resolve());}
    };
    const lastRows=new Map();
    function summary(job){
      const {items,...row}=job, signature=JSON.stringify(items),old=lastRows.get(job.id);
      const revision=(old?.revision||0)+(old?.signature===signature?0:1);
      lastRows.set(job.id,{signature,revision});
      const failure=items.find(item=>['failed','unavailable'].includes(item.status));
      return {...row,itemCount:items.length,itemsRevision:String(revision),waitingForSession:job.status==='running'&&items.some(item=>item.status==='interrupted'&&item.errorCode==='session_verification_pending'),firstFailedItem:failure&&{errorCode:failure.errorCode,errorMessage:failure.errorMessage}};
    }
    window.nativeDesktop = {
      getState:async()=>({state:'needs_login',runtimeReady:true}), onSession(){}, openLogin:async()=>{},
      api:async(target, options={})=>{
        const f=window.jobFixture; f.calls.push({target,method:options.method||'GET'});
        if(target.startsWith('/api/v1/catalog/detail'))return f.details[new URL(target,'http://fixture').searchParams.get('id')]||{groups:[]};
        if(target.startsWith('/api/v1/catalog/'))return{groups:[]};
        if(target==='/api/v1/jobs?active=true&limit=100&summary=true')return {jobs:f.jobs.filter(job=>['running','cancelling','queued'].includes(job.status)).map(summary)};
        if(target==='/api/v1/jobs?retryTargets=true'){
          const targets=f.jobs.filter(j=>j.failed>0&&['partial','failed'].includes(j.status)).map(({id,attempt})=>({id,attempt}));
          if(f.removeFirstTarget)f.jobs=f.jobs.filter(j=>j.id!==targets[0].id);
          return {targets};
        }
        if(target.startsWith('/api/v1/jobs?limit=30&summary=true')){
          const q=new URL(target,'http://fixture').searchParams,offset=Number(q.get('offset')),filter=q.get('filter');
          const rows=f.jobs.filter(j=>!filter||j.status===filter);
          const snapshot=structuredClone(rows.slice(offset,offset+30).map(summary));
          if(f.holdList)await new Promise(resolve=>f.pendingLists.push(resolve));
          if(f.failList)throw new Error('native_api_failed');
          return{jobs:snapshot,hasMore:rows.length>offset+30};
        }
        const url=new URL(target,'http://fixture');
        if(url.searchParams.has('failedOnlyAttempt')&&options.method==='POST'){
          const job=f.jobs.find(j=>j.id===url.pathname.split('/')[4]);
          if(job.attempt!==Number(url.searchParams.get('failedOnlyAttempt')))throw Error('stale');
          job.status='queued';return job;
        }
        if(url.pathname.endsWith('/items')){
          const job=f.jobs.find(j=>j.id===url.pathname.split('/')[4]);
          const offset=Number(url.searchParams.get('offset')),limit=Number(url.searchParams.get('limit'));
          const result=structuredClone({items:job.items.slice(offset,offset+limit),total:job.items.length,revision:summary(job).itemsRevision});
          if(f.holdPage)await new Promise(resolve=>f.pendingPages.push(resolve));
          if(f.failPage)throw Error('fixture_page_failure');
          return result;
        }
        if(target==='/api/native/recheck' && options.method==='POST'){
          if(f.holdRecheck)await new Promise(resolve=>f.pendingRechecks.push(resolve));
          return{state:f.recheckState};
        }
        if(target==='/api/v1/jobs/one/retry' && options.method==='POST'){
          const job=f.jobs[0];
          job.status='queued';
          for(const item of job.items){
            if(['failed','interrupted'].includes(item.status))Object.assign(item,{status:'queued',errorCode:''});
          }
          return{job};
        }
        if(options.method==='DELETE'){
          if(f.holdDelete)await new Promise(resolve=>f.pendingDeletes.push(resolve));
          if(f.deleteError)throw new Error('Error invoking remote method native:api: Error: '+f.deleteError);
          f.jobs=f.jobs.filter(job=>!target.startsWith('/api/v1/jobs/'+job.id));
          return{ok:true};
        }
        throw new Error('Unexpected fixture request: '+target);
      }
    };
  });
  await page.goto(renderer);
  await page.getByRole('button',{name:'下载任务',exact:true}).click();
  await expect(page.locator('.job')).toHaveCount(2);
}
const card = page => page.locator('[data-job-id="one"]');
const expand = page => card(page).locator('.job-details summary').click();
const record = page => card(page).getByRole('button',{name:'仅删除任务',exact:true});
const openMenu = page => card(page).getByRole('button',{name:'更多操作',exact:true}).click();
const mutations = page => page.evaluate(()=>window.jobFixture.calls.filter(call=>call.method==='DELETE'));
const pageCalls = page => page.evaluate(()=>window.jobFixture.calls.filter(call=>call.target.includes('/items?')).map(call=>call.target));

test('task dots follow status changes, without empty counters or completed meters',async({page})=>{
  await install(page);
  const task=card(page),dot=task.locator('.job-dot');
  const tone=()=>dot.evaluate(el=>getComputedStyle(el,'::before').backgroundColor);
  await expect(dot).toHaveAttribute('title','完成');
  await expect(task.locator('.job-counts')).toHaveText('1 首');
  await expect(task.locator('progress')).toBeHidden();
  const tones=new Set([await tone()]);
  for(const [status,label] of [['queued','排队中'],['running','下载中'],['interrupted','已中断'],['failed','失败']]){
    await page.evaluate(status=>Object.assign(jobFixture.jobs[0],{status,succeeded:0,failed:status==='failed'?1:0}),status);
    await page.clock.fastForward(1000);
    await expect(dot).toHaveAttribute('title',label);
    await expect(task.locator('progress')).toBeVisible({visible:status==='running'});
    tones.add(await tone());
  }
  expect(tones.size).toBe(5);
  await page.emulateMedia({forcedColors:'active'});
  await expect(task.locator('.job-state')).toHaveCSS('clip-path','none');
  await expect(task.locator('.job-state')).toHaveText('失败');
});

test('narrow filters and task menu are reachable without horizontal scrolling',async({page})=>{
  await page.setViewportSize({width:390,height:760});
  await install(page);
  for(const filter of await page.locator('#history-filters button').all())await expect(filter).toBeInViewport({ratio:1});
  await expect(record(page)).toBeHidden();
  await openMenu(page);
  await expect(record(page)).toBeInViewport({ratio:1});
  await page.keyboard.press('Escape');
  await expect(record(page)).toBeHidden();
  expect(await mutations(page)).toEqual([]);
});

test('deletion after snapshot cannot shift the 31st bulk retry out of selection',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const f=window.jobFixture;f.removeFirstTarget=true;
    f.jobs=Array.from({length:61},(_,i)=>({...f.jobs[0],id:'r'+i,attempt:1,status:'partial',failed:1}));
  });
  page.once('dialog',d=>d.accept());
  await page.locator('#history-retry').click();
  await expect(page.locator('#jobs-status')).toContainText('已重新排队 60 个任务');
  expect(await page.evaluate(()=>window.jobFixture.jobs.every(j=>j.status==='queued'))).toBe(true);
});

test('history pages, filters and bulk retry cover more than one page',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const f=window.jobFixture;
    f.jobs=Array.from({length:104},(_,i)=>({...f.jobs[0],id:'h'+i,attempt:1,status:i<65?'succeeded':'partial',failed:i<65?0:1}));
  });
  await page.clock.fastForward(1100);
  await expect(page.locator('.job')).toHaveCount(30);
  await page.locator('#history-next').click();
  await expect(page.locator('[data-job-id="h30"]')).toBeVisible();
  await page.locator('[data-filter="partial"]').click();
  await expect(page.locator('[data-job-id="h65"]')).toBeVisible();
  await page.locator('#history-next').click();
  await expect(page.locator('.job')).toHaveCount(9);
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#history-retry').click();
  await expect(page.locator('#jobs-status')).toContainText('已重新排队 39 个任务');
  await expect(page.locator('.job')).toHaveCount(0);
  const calls=await page.evaluate(()=>window.jobFixture.calls.filter(c=>c.method==='POST').map(c=>c.target));
  expect(calls).toEqual(Array.from({length:39},(_,i)=>'/api/v1/jobs/h'+(65+i)+'/retry?failedOnlyAttempt=1'));
});

test('a 5000-track job polls summaries and only reads a bounded visible page on demand',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const job=window.jobFixture.jobs[0];job.items=Array.from({length:5000},(_,i)=>({sourceId:String(i),name:'Track '+i,status:'succeeded'}));
    job.total=job.succeeded=job.items.length;
  });
  await page.clock.fastForward(1000);
  await expect(card(page).locator('summary')).toContainText('5000 首');
  expect(await pageCalls(page)).toEqual([]);
  await expect(card(page).locator('li')).toHaveCount(0);
  await expand(page);
  const list=card(page).locator('li');
  await expect(list).toHaveCount(50);await expect(list.first()).toHaveText('Track 0 · 完成');
  await list.first().evaluate(row=>window.firstRow=row);
  await page.clock.fastForward(3000);
  expect(await pageCalls(page)).toEqual(['/api/v1/jobs/one/items?offset=0&limit=50']);
  expect(await list.first().evaluate(row=>row===window.firstRow)).toBe(true);
  // Changes on a different page should not replace identical visible rows.
  await page.evaluate(()=>window.jobFixture.jobs[0].items[4999].name='Changed title');
  await page.clock.fastForward(1000);
  await expect.poll(()=>pageCalls(page).then(calls=>calls.length)).toBe(2);
  await expect(card(page).locator('ul')).not.toHaveAttribute('aria-busy','true');
  expect(await list.first().evaluate(row=>row===window.firstRow)).toBe(true);
  await card(page).getByRole('button',{name:'下一页'}).click();
  await expect(list.first()).toHaveText('Track 50 · 完成');await expect(list).toHaveCount(50);
  await expect(card(page).locator('.job-page-controls')).toContainText('51–100 / 5000 首');
  await expand(page);
  await page.evaluate(()=>window.jobFixture.jobs[0].items[50].name='Changed while closed');
  await page.clock.fastForward(3000);
  expect(await pageCalls(page)).toHaveLength(3);
  await expand(page);
  await expect(list.first()).toHaveText('Changed while closed · 完成');
  expect(await pageCalls(page)).toHaveLength(4);
});

test('failed detail request leaves summary and actions available, with an explicit retry',async({page})=>{
  await install(page);await page.evaluate(()=>window.jobFixture.failPage=true);
  await expand(page);await expect(card(page).getByRole('button',{name:'重试加载'})).toBeVisible();
  await openMenu(page);
  await expect(record(page)).toBeEnabled();
  await page.clock.fastForward(3000);
  expect(await pageCalls(page)).toHaveLength(1);
  await page.evaluate(()=>window.jobFixture.failPage=false);
  await card(page).getByRole('button',{name:'重试加载'}).click();
  await expect(card(page).locator('li')).toHaveText('Fixture one · 完成');
});

test('navigating while a page is in flight does not display the obsolete page',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const f=window.jobFixture;f.holdPage=true;
    f.jobs[0].items=Array.from({length:51},(_,i)=>({sourceId:String(i),name:'Track '+i,status:'succeeded'}));
  });
  await page.clock.fastForward(1000);await expand(page);
  await expect.poll(()=>page.evaluate(()=>window.jobFixture.pendingPages.length)).toBe(1);
  await card(page).getByRole('button',{name:'下一页'}).click();
  await page.evaluate(()=>{const f=window.jobFixture;f.holdPage=false;f.pendingPages.splice(0).forEach(resolve=>resolve());});
  await expect(card(page).locator('li')).toHaveCount(1);await expect(card(page).locator('li')).toHaveText('Track 50 · 完成');
  expect(await pageCalls(page)).toEqual(['/api/v1/jobs/one/items?offset=0&limit=50','/api/v1/jobs/one/items?offset=50&limit=50']);
});

test('late item page cannot overwrite a newer revision reported by polling',async({page})=>{
  await install(page);await page.evaluate(()=>window.jobFixture.holdPage=true);
  await expand(page);
  await expect.poll(()=>page.evaluate(()=>window.jobFixture.pendingPages.length)).toBe(1);
  await page.evaluate(()=>{const job=window.jobFixture.jobs[0];job.items[0].name='Updated track';job.failed=1;});
  await page.clock.fastForward(1000);await expect(card(page).locator('.job-summary')).toContainText('失败 1');
  await page.evaluate(()=>window.jobFixture.pendingPages.splice(0).forEach(resolve=>resolve()));
  await expect.poll(()=>pageCalls(page).then(calls=>calls.length)).toBe(2);
  await expect(card(page).locator('li')).toHaveCount(0);
  await page.evaluate(()=>{const f=window.jobFixture;f.holdPage=false;f.pendingPages.splice(0).forEach(resolve=>resolve());});
  await expect(card(page).locator('li')).toHaveText('Updated track · 完成');
});

test('paused session leaves successful tracks visible and resumes without a manual retry',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const job=window.jobFixture.jobs[0];
    Object.assign(job,{status:'running',total:2,succeeded:1,failed:0});
    job.items.push({sourceId:'pending',name:'Remaining track',status:'interrupted',errorCode:'session_verification_pending'});
  });
  await page.clock.fastForward(3000);
  await expect(card(page).locator('.job-state')).toHaveText('等待会话恢复');
  await expect(card(page).locator('.job-counts')).toHaveText('2 首 · 成功 1');
  await expand(page);
  await expect(card(page).getByText('Fixture one · 完成')).toBeVisible();
  await expect(card(page).getByText('恢复后自动续跑未完成的曲目。',{exact:false})).toBeVisible();
  await expect(card(page).getByRole('button',{name:'取消',exact:true})).toBeEnabled();
  await expect(card(page).getByRole('button',{name:'继续',exact:true})).toBeEnabled();
  await expect(card(page).getByRole('button',{name:'重试失败项'})).toHaveCount(0);
  await page.evaluate(()=>{
    const job=window.jobFixture.jobs[0];
    Object.assign(job,{status:'succeeded',succeeded:2});
    Object.assign(job.items[1],{status:'succeeded',errorCode:''});
  });
  await page.clock.fastForward(3000);
  await expect(card(page).locator('.job-state')).toHaveText('完成');
  await expect(card(page).locator('.job-counts')).toHaveText('2 首');
  await expect(card(page).getByText('等待会话恢复',{exact:false})).toHaveCount(0);
  await expect(card(page).getByRole('button',{name:'继续',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>window.jobFixture.calls.some(call=>call.method==='POST'))).toBe(false);
});

test('Continue rechecks a paused session without retrying or duplicating the job',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const f=window.jobFixture,job=f.jobs[0];
    f.holdRecheck=true; f.recheckState='unverified';
    Object.assign(job,{status:'running',total:2});
  });
  await page.clock.fastForward(3000);
  await expect(card(page).locator('.job-summary')).toHaveText(/下载中/);
  await expect(card(page).getByRole('button',{name:'继续',exact:true})).toHaveCount(0);
  await page.evaluate(()=>window.jobFixture.jobs[0].items.push({
    sourceId:'pending',name:'Remaining track',status:'interrupted',errorCode:'session_verification_pending'
  }));
  await page.clock.fastForward(3000);
  const resume=card(page).getByRole('button',{name:'继续',exact:true});
  await resume.click();
  const pending=card(page).locator('[data-job-action="recheck"]');
  await expect(pending).toBeDisabled();
  await pending.evaluate(button=>button.onclick());
  await page.clock.fastForward(3000);
  expect(await page.evaluate(()=>window.jobFixture.calls.filter(call=>call.method==='POST'))).toEqual([
    {target:'/api/native/recheck',method:'POST'}
  ]);
  await page.evaluate(()=>{const f=window.jobFixture;f.holdRecheck=false;f.releaseRechecks();});
  await expect(card(page).locator('.job-feedback')).toHaveText('会话尚未恢复，恢复后任务会自动继续。');
  await expect(resume).toBeEnabled();
  await expand(page);
  await expect(card(page).getByText('Fixture one · 完成')).toBeVisible();
});

test('Continue requeues an interrupted job and leaves completed tracks visible',async({page})=>{
  await install(page);
  await page.evaluate(()=>{
    const job=window.jobFixture.jobs[0];
    Object.assign(job,{status:'interrupted',total:2});
    job.items.push({sourceId:'pending',name:'Remaining track',status:'interrupted'});
  });
  await page.clock.fastForward(3000);
  await card(page).getByRole('button',{name:'继续',exact:true}).click();
  await expect(card(page).locator('.job-summary')).toHaveText(/排队中.*成功 1/);
  await expand(page);
  await expect(card(page).getByText('Fixture one · 完成')).toBeVisible();
  await expect(card(page).getByText('Remaining track · 排队中')).toBeVisible();
  await expect(card(page).getByRole('button',{name:'继续',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>window.jobFixture.calls.filter(call=>call.method==='POST'))).toEqual([
    {target:'/api/v1/jobs/one/retry',method:'POST'}
  ]);
});

test('polling preserves a pressed delete button through pointer-up',async({page})=>{
  await install(page);
  await openMenu(page);
  const target=record(page), box=await target.boundingBox();
  await target.evaluate(button=>{window.pressedJobButton=button;});
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2); await page.mouse.down();
  await page.clock.fastForward(3000);
  expect(await target.evaluate(button=>window.pressedJobButton===button)).toBe(true);
  await page.mouse.up();
  await expect(card(page)).toHaveCount(0);
  expect(await mutations(page)).toEqual([{target:'/api/v1/jobs/one/record',method:'DELETE'}]);
});

test('slow deletion keeps pending state across polling and prevents repeated operations',async({page})=>{
  await install(page); await page.evaluate(()=>{window.jobFixture.holdDelete=true;});
  await openMenu(page);
  await record(page).click();
  await expect(card(page).getByRole('button',{name:'正在删除…',exact:true})).toBeDisabled();
  await expect(card(page).getByRole('button',{name:'删除任务与文件',exact:true})).toBeDisabled();
  await card(page).locator('[data-job-action="record"]').evaluate(button=>{button.onclick();button.onclick();});
  await page.clock.fastForward(9000);
  expect((await mutations(page)).length).toBe(1);
  await expect(card(page)).toHaveAttribute('aria-busy','true');
  await expect(card(page).locator('.job-feedback')).toHaveText('正在删除，请稍候…');
  await page.evaluate(()=>{window.jobFixture.holdDelete=false;window.jobFixture.releaseDeletes();});
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator('#jobs-status')).toHaveText('任务已删除，下载文件已保留。');
});

for(const [code,text] of [['output_busy','其他下载或文件删除正在进行'],['job_deleting','此任务正在删除'],['file_in_use','文件正在被其他程序使用'],['file_changed','文件已被修改'],['file_access_denied','没有权限删除文件'],['file_delete_failed','部分文件未能删除']]){
  test('deletion error '+code+' is retained on the card and can be retried',async({page})=>{
    await install(page); await page.evaluate(code=>{window.jobFixture.deleteError=code;},code);
    page.on('dialog',dialog=>dialog.accept());
    await openMenu(page);
    await card(page).getByRole('button',{name:'删除任务与文件',exact:true}).click();
    await expect(card(page).locator('.job-feedback')).toContainText(text);
    await page.clock.fastForward(6000);
    await expect(card(page).locator('.job-feedback')).toContainText(text);
    await expect(record(page)).toBeEnabled();
    await page.evaluate(()=>{window.jobFixture.deleteError='';});
    await record(page).click(); await expect(card(page)).toHaveCount(0);
    expect((await mutations(page)).map(call=>call.target)).toEqual(['/api/v1/jobs/one','/api/v1/jobs/one/record']);
  });
}

test('a stale list response cannot resurrect an acknowledged deletion',async({page})=>{
  await install(page); await page.evaluate(()=>{window.jobFixture.holdList=true;});
  await page.clock.fastForward(3000);
  await expect.poll(()=>page.evaluate(()=>window.jobFixture.pendingLists.length)).toBe(1);
  await openMenu(page);
  await record(page).click(); await expect(card(page)).toHaveCount(0);
  await page.evaluate(()=>{window.jobFixture.holdList=false;window.jobFixture.releaseLists();});
  await expect(page.locator('.job')).toHaveCount(1);
  await page.clock.fastForward(3000); await expect(card(page)).toHaveCount(0);
});

test('a refresh failure after successful removal is not reported as a delete failure',async({page})=>{
  await install(page); await page.evaluate(()=>{window.jobFixture.failList=true;});
  await openMenu(page);
  await record(page).click(); await expect(card(page)).toHaveCount(0);
  await expect(page.locator('#jobs-status')).toHaveText('任务已删除，但列表刷新失败，稍后会自动重试。');
  await expect(page.locator('[data-job-id="two"]')).toBeVisible();
});

test('slow list requests are coalesced instead of stacking every three seconds',async({page})=>{
  await install(page); await page.evaluate(()=>{window.jobFixture.holdList=true;});
  await page.clock.fastForward(12000);
  await expect.poll(()=>page.evaluate(()=>window.jobFixture.pendingLists.length)).toBe(1);
  await page.evaluate(()=>{window.jobFixture.holdList=false;window.jobFixture.releaseLists();});
  await openMenu(page);
  await expect(record(page)).toBeEnabled();
});

test('already removed tasks are handled idempotently',async({page})=>{
  await install(page); await page.evaluate(()=>{window.jobFixture.deleteError='not_found';window.jobFixture.jobs=[];});
  await openMenu(page);
  await record(page).click(); await expect(card(page)).toHaveCount(0);
  await expect(page.locator('#jobs-status')).toContainText('任务已删除');
});

test('keyboard focus survives polling and Enter still deletes the same task',async({page})=>{
  await install(page); await openMenu(page); await record(page).focus();
  await page.clock.fastForward(6000);
  await expect(record(page)).toBeFocused();
  await page.keyboard.press('Enter'); await expect(card(page)).toHaveCount(0);
});

test('a timeout is not reported as success and leaves a retryable card',async({page})=>{
  await install(page); await page.evaluate(()=>{window.jobFixture.deleteError='AbortError';});
  await openMenu(page);
  await record(page).click();
  await expect(card(page).locator('.job-feedback')).toContainText('结果尚未确认');
  await expect(record(page)).toBeEnabled();
  await expect(page.locator('#jobs-status')).not.toContainText('任务已删除');
});

test('pending and failed delete feedback fits a narrow screen',async({page},testInfo)=>{
  await page.setViewportSize({width:390,height:844});
  await install(page); await page.evaluate(()=>{window.jobFixture.deleteError='output_busy';});
  await openMenu(page);
  await record(page).click(); await expect(card(page).locator('.job-feedback')).toContainText('其他下载');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('native-delete-390.png'),fullPage:true});
});

test('task headings use durable names rather than raw URLs',async({page})=>{
  await install(page);await page.evaluate(()=>{window.jobFixture.jobs[0].title='专辑 · The Demon Diaries';});
  await page.clock.fastForward(1000);await expect(card(page).locator('h3')).toHaveText('专辑 · The Demon Diaries');
  await expect(card(page).locator('h3')).not.toContainText('https://');
});
test('old task names resolve once and are cached without blocking delete controls',async({page})=>{
  await install(page);await page.evaluate(()=>{
    window.jobFixture.jobs[0].url='https://music.apple.com/us/album/123?i=456';window.jobFixture.jobs[0].items=[];
    window.jobFixture.details['456']={resource:{title:'Selected Song'}};
  });
  await page.clock.fastForward(1000);await expect(card(page).locator('h3')).toHaveText('Selected Song');
  await openMenu(page);
  await expect(record(page)).toBeEnabled();await page.clock.fastForward(5000);
  expect(await page.evaluate(()=>window.jobFixture.calls.filter(c=>c.target.startsWith('/api/v1/catalog/detail')).length)).toBe(1);
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('native-v2-job-names'))['https://music.apple.com/us/album/123?i=456'])).toBe('Selected Song');
});
test('failed items and their task show an actionable specific cause',async({page})=>{
  await install(page);await page.evaluate(()=>{
    const job=window.jobFixture.jobs[0];job.status='failed';job.failed=1;job.succeeded=0;job.errorCode='execution_failed';
    job.items[0].status='failed';job.items[0].errorCode='license_failed';
  });
  await page.clock.fastForward(1000);
  await expect(card(page).locator('.job-failure')).toContainText('解密许可获取失败');
  await expand(page);
  await expect(card(page).locator('.job-item-failure')).toContainText('地区与订阅权限');
});

for(const [code,message] of [['manifest_queue_timeout_transient','请求排队超时'],['manifest_empty_transient','暂未返回播放地址'],['manifest_response_invalid','响应异常'],['quality_unavailable','所选音质']])test(`media failure ${code} is distinct from generic resource/network failure`,async({page})=>{
 await install(page);await page.evaluate(code=>{const job=window.jobFixture.jobs[0];Object.assign(job,{status:'failed',failed:1,succeeded:0,errorCode:code});Object.assign(job.items[0],{status:'failed',errorCode:code});},code);await page.clock.fastForward(1000);
 await expect(card(page).locator('.job-failure')).toContainText(message);await expand(page);await expect(card(page).locator('.job-item-failure')).toContainText(message);
});
test('live download speed stops during decryption and disappears on completion',async({page})=>{
  await install(page);await page.evaluate(()=>{
    const job=window.jobFixture.jobs[0];job.status='running';job.transfer={bytes:2097152,bytesPerSecond:1048576,at:Date.now(),phase:'downloading'};
  });
  await page.clock.fastForward(1000);await expect(card(page).locator('.job-transfer')).toContainText('1.0 MiB/s');
  await page.evaluate(()=>{window.jobFixture.jobs[0].transfer={bytes:2097152,bytesPerSecond:0,at:Date.now(),phase:'decrypting'};});
  await page.clock.fastForward(1000);await expect(card(page).locator('.job-transfer')).toContainText('正在解密');
  await expect(card(page).locator('.job-transfer')).not.toContainText('/s');
  await page.evaluate(()=>{window.jobFixture.jobs[0].status='succeeded';});
  await page.clock.fastForward(1000);await expect(card(page).locator('.job-transfer')).toHaveText('');
});
test('a stalled list refresh cannot leave stale speed on screen',async({page})=>{
  await install(page);await page.evaluate(()=>{const job=window.jobFixture.jobs[0];job.status='running';job.transfer={bytes:1024,bytesPerSecond:512,at:Date.now(),phase:'downloading'};});
  await page.clock.fastForward(1000);await expect(card(page).locator('.job-transfer')).toContainText('/s');
  await page.evaluate(()=>{window.jobFixture.holdList=true;});
  await page.clock.fastForward(5000);await expect(card(page).locator('.job-transfer')).toHaveText('等待传输状态…');
});
