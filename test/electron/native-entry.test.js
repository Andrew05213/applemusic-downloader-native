'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const os=require('node:os');
const {nativeLaunch}=require('../../electron/start-native');
const root=path.resolve(__dirname,'../..');
function ipcFixture(apiOverride,savePath,Menu) {
 const vm=require('node:vm');const handlers=new Map();const requests=[];const frame={url:'file:///fixture/native-login.html'};const webContents={mainFrame:frame};const win={webContents,isDestroyed:()=>false};
 const context=vm.createContext({require(name){if(name==='electron')return {Menu,app:{whenReady:()=>new Promise(()=>{}),on(){}},dialog:{showMessageBox:async()=>({response:0}),showSaveDialog:async()=>({canceled:false,filePath:savePath})},ipcMain:{handle:(name,handler)=>handlers.set(name,handler)}};if(name==='../../electron/native-service')return {NativeService:class{},allowedAPI:require('../../electron/native-service').allowedAPI};if(name==='../../electron/native-login')return require('../../electron/native-login');if(name==='../../electron/native-version')return {VERSION:'fixture'};return require(name);},__dirname:path.join(root,'src/main'),process,console,URL,setInterval,clearInterval,fixtureWindow:win,fixtureAPI:async(target,options)=>{requests.push({target,options});return apiOverride?apiOverride(target,options):{state:'authenticating',secret:'SENTINEL'};}});
 vm.runInContext(fs.readFileSync(path.join(root,'src/main/native-main.js'),'utf8'),context);
 vm.runInContext('login={window:fixtureWindow,observe(){}};service={api:fixtureAPI};bindIPC();',context);
 frame.url=vm.runInContext('loginURL',context);return {handlers,requests,event:{sender:webContents,senderFrame:frame},context};
}

test('manual URL menu uses native edit roles only in the editable main-page URL field',()=>{
 const win={webContents:new (require('node:events').EventEmitter)()};
 const menus=[];
 const vm=require('node:vm'),{context,requests}=ipcFixture(null,null,{
   buildFromTemplate:items=>({popup:opts=>menus.push({items,opts})})
 });
 vm.runInContext('bindURLMenu',context)(win);
 const url=vm.runInContext('nativeURL',context);
 const params={pageURL:url,frameURL:url,isEditable:true,formControlType:'input-url',
   editFlags:{canCut:false,canCopy:false,canPaste:true,canSelectAll:true}};
 const show=overrides=>win.webContents.emit('context-menu',{preventDefault(){}},{...params,...overrides});
 for(const other of [{pageURL:'other'},{frameURL:'other'},{formControlType:'input-password'},{isEditable:false}])show(other);
 assert.equal(menus.length,0);
 show({});
 assert.equal(menus[0].opts.window,win);
 assert.deepEqual(Array.from(menus[0].items,x=>x.role||x.type),['cut','copy','paste','separator','selectAll']);
 assert.equal(menus[0].items[2].label,'粘贴');
 assert.equal(menus[0].items[2].enabled,true);
 assert.equal(menus[0].items[0].enabled,false);
 show({frameURL:'',editFlags:{canPaste:false}});
 assert.equal(menus[1].items[2].enabled,false);
 assert.equal(requests.length,0);
});

test('export includes only numeric Lite phase summaries, separate from jobs',async t=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'lite-metrics-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
 const file=path.join(d,'export.txt'),g={requests:2,bytes:128,completed_bytes:128,wait_ns:1,create_ns:2,copy_ns:3,sdk_ns:4,held_ns:10,bytes_per_second:20,raw:'PRIVATE'};
 const data={seen:1,streams:[{end:'close',first:{...g,sdk_calls:2},reuse:g,transport_requests:1,streamID:'PRIVATE'}]};
 const f=ipcFixture(async target=>target==='/api/native/processing'?data:{jobs:[]},file);
 await f.handlers.get('native:export-diagnostics')(f.event);
 const raw=fs.readFileSync(file,'utf8');assert.doesNotMatch(raw,/PRIVATE/);
 const s=JSON.parse(raw).liteProcessing;assert.equal(s.available,true);assert.equal(s.streams[0].first.sdk_ns,4);assert.equal(s.streams[0].first.sdk_calls,2);assert.equal(s.streams[0].transport_requests,1);assert.equal(s.omitted,0);
 const {safeLiteProcessing}=require('../../electron/native-diagnostics');
 assert.equal(safeLiteProcessing({seen:0,streams:[]}).available,true);
 assert.equal(safeLiteProcessing(undefined).available,false);
 assert.equal(safeLiteProcessing({seen:1,streams:[]}).available,false);
 assert.equal(safeLiteProcessing({seen:1,streams:[{end:'close',first:{},reuse:g}]}).available,false);
});

test('actual export IPC retains the last failure after cancel and guest reset',async t=>{
 const vm=require('node:vm');const {DiagnosticJournal}=require('../../electron/native-diagnostics');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const destination=path.join(dir,'export.txt');
 const f=ipcFixture(async target=>target==='/api/native/state'?{runtime:{phase:'ready',authState:'needs_login'},session:{state:'needs_login'}}:{state:'needs_login',code:'native_auth_cancelled'},destination);
 f.context.fixtureJournal=new DiagnosticJournal(path.join(dir,'auth-diagnostics.json'));
 f.context.fixtureWindow.close=()=>{};
 f.context.fixtureFailure={state:'needs_login',code:'native_login_failed',diagnostics:{events:[{traceId:'a'.repeat(32),seq:1,attempt:1,at:Date.now(),stage:'lite_bind',outcome:'failed',code:'native_music_binding_failed'}]}};
 vm.runInContext('journal=fixtureJournal; observe(fixtureFailure);',f.context);
 await f.handlers.get('native:cancel-login')(f.event);await f.handlers.get('native:export-diagnostics')(f.event);
 const out=JSON.parse(fs.readFileSync(destination));assert.equal(out.schemaVersion,2);assert.equal(out.diagnostics.lastFailure.stage,'lite_bind');assert.equal(out.diagnostics.lastFailure.code,'native_music_binding_failed');assert.equal(out.session.state,'needs_login');assert.doesNotMatch(fs.readFileSync(destination,'utf8'),/SENTINEL/);
 assert.equal(new DiagnosticJournal(path.join(dir,'auth-diagnostics.json')).snapshot().lastFailure.stage,'lite_bind');
});
test('actual export IPC retains specific finish response code and HTTP 200',async t=>{
 const vm=require('node:vm');const {DiagnosticJournal}=require('../../electron/native-diagnostics');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-finish-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const destination=path.join(dir,'export.txt');
 const f=ipcFixture(async target=>target==='/api/native/state'?{runtime:{phase:'ready',authState:'needs_login'},session:{state:'needs_login'}}:{state:'needs_login',code:'native_auth_cancelled'},destination);
 f.context.fixtureJournal=new DiagnosticJournal(path.join(dir,'auth-diagnostics.json'));f.context.fixtureWindow.close=()=>{};
 f.context.fixtureFailure={state:'needs_login',code:'native_gsa_provider_unavailable',stage:'adi_provision_finish',diagnostics:{events:[{traceId:'b'.repeat(32),seq:1,attempt:1,at:Date.now(),stage:'adi_provision_finish',outcome:'failed',code:'native_adi_plist_integer_range',httpStatus:200,body:'SENTINEL'}]}};
 vm.runInContext('journal=fixtureJournal; observe(fixtureFailure);',f.context);
 await f.handlers.get('native:cancel-login')(f.event);await f.handlers.get('native:export-diagnostics')(f.event);
 const out=JSON.parse(fs.readFileSync(destination));assert.equal(out.diagnostics.lastFailure.stage,'adi_provision_finish');assert.equal(out.diagnostics.lastFailure.code,'native_adi_plist_integer_range');assert.equal(out.diagnostics.lastFailure.httpStatus,200);assert.doesNotMatch(fs.readFileSync(destination,'utf8'),/SENTINEL/);
 assert.equal(new DiagnosticJournal(path.join(dir,'auth-diagnostics.json')).snapshot().lastFailure.code,'native_adi_plist_integer_range');
});

test('actual export retains redacted token diagnostic after closing login and reloading journal',async t=>{
 const vm=require('node:vm');const {DiagnosticJournal}=require('../../electron/native-diagnostics');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-token-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const destination=path.join(dir,'export.txt'),journalFile=path.join(dir,'auth-diagnostics.json');
 const f=ipcFixture(async target=>target==='/api/native/state'
  ?{runtime:{phase:'ready',authState:'needs_login'},session:{state:'needs_login'}}
  :{state:'needs_login',code:'native_auth_cancelled'},destination);
 const base={traceId:'c'.repeat(32),attempt:4,at:Date.now(),stage:'device_login'};
 const detail={stage:'developer_token',reason:'developer_token_fetch_failed',attempt:5,usedCache:false,httpStatus:200};
 const failed={...base,seq:8,outcome:'failed',code:'native_login_token_cache_failed',exitCode:1,
  tokenDiagnostic:{...detail,token:'SENTINEL_TOKEN',body:'SENTINEL_BODY'}};
 f.context.fixtureWindow.close=()=>{};
 f.context.fixtureJournal=new DiagnosticJournal(journalFile);
 f.context.fixtureFailure={state:'needs_login',stage:'device_login',code:'native_login_failed',diagnostics:{events:[
  {...base,seq:6,outcome:'waiting',tokenDiagnostic:{...detail,httpStatus:800}},
  {...base,seq:7,outcome:'waiting',tokenDiagnostic:{stage:'music_token_fallback',reason:'cache_fallback_used',attempt:2,usedCache:true,httpStatus:403}},
  failed,
 ],lastFailure:failed}};
 vm.runInContext('journal=fixtureJournal; observe(fixtureFailure);',f.context);
 await f.handlers.get('native:cancel-login')(f.event);
 f.context.fixtureJournal=new DiagnosticJournal(journalFile);
 vm.runInContext('journal=fixtureJournal;',f.context);
 await f.handlers.get('native:export-diagnostics')(f.event);
 const raw=fs.readFileSync(destination,'utf8'),out=JSON.parse(raw);
 assert.equal(out.diagnostics.lastFailure.code,'native_login_token_cache_failed');
 assert.deepEqual(out.diagnostics.lastFailure.tokenDiagnostic,detail);
 assert.equal(out.diagnostics.events.some(e=>e.seq===6&&e.traceId===base.traceId),false);
 assert.equal(out.diagnostics.events.find(e=>e.seq===7&&e.traceId===base.traceId).tokenDiagnostic.usedCache,true);
 assert.doesNotMatch(raw,/SENTINEL/);
});

test('actual export includes bounded download reasons, never private job fields', async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-job-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const destination=path.join(dir,'export.txt');
 const items=Array.from({length:70},()=>({status:'unavailable',errorCode:'catalog_track_missing',errorMessage:'PRIVATE',name:'PRIVATE',sourceId:'i.PRIVATE',relativePath:'PRIVATE'}));
 items[1]={status:'failed',errorCode:'PRIVATE'};items[2]={status:'skipped',errorCode:'duplicate_track'};
 const job={status:'partial',total:70,failed:1,unavailable:68,skipped:1,url:'PRIVATE',id:'PRIVATE',title:'PRIVATE',items};
 const f=ipcFixture(async target=>target==='/api/native/processing?scope=jobs'?{jobs:[job]}:{runtime:{phase:'ready'},session:{state:'authenticated'}},destination);
 await f.handlers.get('native:export-diagnostics')(f.event);
 const raw=fs.readFileSync(destination,'utf8'), out=JSON.parse(raw);
 assert.equal(out.downloadTasks.available,true);
 const [entry]=out.downloadTasks.jobs;
 assert.deepEqual(entry.reasons,{catalog_track_missing:68,unknown:1,duplicate_track:1});
 assert.equal(entry.unavailable,68);assert.equal(entry.items.length,64);assert.equal(entry.omittedItems,6);
 assert.deepEqual(entry.items[1],{position:2,status:'failed',reason:'unknown'});
 assert.doesNotMatch(raw,/PRIVATE/);
});

test('large playlist export preserves sparse positions and counts outside the sampled rows',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-history-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const destination=path.join(dir,'export.txt');
 const job={status:'partial',total:500,failed:450,omittedReasons:{manifest_failed:385,PRIVATE:1},omittedTimings:404,
   items:Array.from({length:96},(_,i)=>({position:i+30,...(i<64?{status:'failed',errorCode:'manifest_failed'}:{}),
     timing:{fragments:1,readMs:1,requests:1,queuedRequests:0,queueMs:0,replyMs:1,muxWriteMs:1}}))};
 const f=ipcFixture(async target=>target==='/api/native/processing?scope=jobs'?{jobs:Array(32).fill(job)}:{runtime:{phase:'ready'}},destination);
 await f.handlers.get('native:export-diagnostics')(f.event);
 const raw=fs.readFileSync(destination,'utf8'),tasks=JSON.parse(raw).downloadTasks;
 assert.equal(tasks.available,true);assert.equal(tasks.jobs.length,32);assert.doesNotMatch(raw,/PRIVATE/);
 for(const j of tasks.jobs){
   assert.deepEqual(j.reasons,{manifest_failed:449,unknown:1});
   assert.equal(j.omittedItems,386);assert.equal(j.omittedTimings,404);
   assert.equal(j.items[0].position,30);assert.equal(j.trackTimings[95].position,125);
 }
});

test('task read failure does not erase the rest of the export or imply zero failed tracks',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-job-unavailable-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const destination=path.join(dir,'export.txt');
 const f=ipcFixture(async target=>{
   if(target==='/api/native/processing?scope=jobs')throw new Error('PRIVATE');
   return {runtime:{phase:'ready'},session:{state:'authenticated'}};
 },destination);
 await f.handlers.get('native:export-diagnostics')(f.event);
 const raw=fs.readFileSync(destination,'utf8'),out=JSON.parse(raw);
 assert.deepEqual(out.collection,{partial:true,sections:{state:'ok',tasks:'request_failed',processing:'invalid_response'}});assert.deepEqual(out.downloadTasks,{available:false});assert.equal(out.runtime.phase,'ready');assert.doesNotMatch(raw,/PRIVATE/);
});

test('diagnostics retain both lookup paths and retry history beyond eight jobs without raw fields',()=>{
 const {safeLiteProcessing,safeDownloadTasks}=require('../../electron/native-diagnostics');
 const pair=[{path:'playback',fallback:false,outcome:'sdk_error',playbackErrorCode:3076,url:'PRIVATE'},
   {path:'download',fallback:true,outcome:'sdk_error',storeErrorCode:1,storeFailureType:2,message:'PRIVATE'}];
 const out=safeLiteProcessing({seen:0,streams:[],lookups:[pair,[{...pair[0],outcome:'PRIVATE'}]]});
 assert.equal(out.lookups.length,1);
 assert.equal(out.lookups[0][0].playbackErrorCode,3076);
 assert.equal(out.lookups[0][1].storeFailureType,2);
 const tasks=safeDownloadTasks({jobs:Array(12).fill({items:[{status:'failed',errorCode:'retry_item_not_observed',firstErrorCode:'manifest_failed',name:'PRIVATE'}]})});
 assert.equal(tasks.jobs[11].items[0].firstReason,'manifest_failed');
 assert.equal(tasks.jobs[11].items[0].reason,'retry_item_not_observed');
 assert.doesNotMatch(JSON.stringify([out,tasks]),/PRIVATE/);
});

test('download diagnostics retain only safe resume metrics and fixed failure codes',()=>{
 const {safeDownloadTasks}=require('../../electron/native-diagnostics');
 const base={fragments:0,readMs:0,requests:0,queuedRequests:0,queueMs:0,replyMs:0,muxWriteMs:0};
 const resume={http2Resets:2,resumeAttempts:2,resumes:1,resumeOffset:352240323,resumeStatus:206};
 const reasons=['media_http2_transient','media_resume_unavailable_transient','media_resume_rejected','media_resume_exhausted'];
 const items=reasons.map(errorCode=>({status:'failed',errorCode,timing:{...base,...resume,etag:'SENTINEL',url:'SENTINEL'}}));
 items.push({status:'succeeded',timing:{...base,http2Resets:'SENTINEL',resumeAttempts:1,resumes:2,resumeOffset:-1,resumeStatus:999}});
 const [job]=safeDownloadTasks({jobs:[{items}]}).jobs;
 assert.deepEqual(job.items.map(i=>i.reason),reasons);
 assert.deepEqual(job.trackTimings[0],{position:1,...base,...resume});
 assert.deepEqual(job.trackTimings[4],{position:5,...base,resumeAttempts:1});
 assert.doesNotMatch(JSON.stringify(job),/SENTINEL/);
});

test('timings include successful tracks, use only aggregate numbers and reject malformed metrics',()=>{
 const {safeDownloadTasks}=require('../../electron/native-diagnostics');
 const metrics={readMs:9,queueMs:50,replyMs:21,muxWriteMs:3,requests:9,queuedRequests:6,fragments:2,transportRequests:6,batchRequests:1};
 const item={name:'SENTINEL',sourceId:'SENTINEL',status:'succeeded',timing:{...metrics,secret:'SENTINEL'}};
 const [{trackTimings,omittedTimings}]=safeDownloadTasks({jobs:[{items:[item,{...item,timing:{...metrics,requests:-1}},...Array(1024).fill(item)]}]}).jobs;
 assert.deepEqual(trackTimings[0],{position:1,...metrics});assert.equal(trackTimings[1].position,3);
 assert.equal(trackTimings.length,1024);assert.equal(omittedTimings,1);assert.doesNotMatch(JSON.stringify(trackTimings),/SENTINEL/);
});

test('guest failure survives status polling, process shutdown and offline export without private fields', async t=>{
 const vm=require('node:vm');const {DiagnosticJournal}=require('../../electron/native-diagnostics');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-runtime-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const destination=path.join(dir,'export.txt');
 const guest={phase:'failed',stage:'runtime_boot',code:'native_guest_exited',processExitCode:0xc0000135,guestBootEvent:'data_mount_failed'};
 const f=ipcFixture(async()=>({runtime:{...guest,stderr:'PRIVATE_STDERR'},session:{state:'unverified',token:'PRIVATE_TOKEN'}}),destination);
 f.context.fixtureJournal=new DiagnosticJournal(path.join(dir,'auth-diagnostics.json'));
 await vm.runInContext('journal=fixtureJournal; refresh()',f.context);
 await vm.runInContext('refresh()',f.context);
 await vm.runInContext('startupWindow=fixtureWindow;fixtureWindow.webContents.mainFrame.url=startupURL;service=undefined;',f.context);
 await f.handlers.get('native:startup-export-diagnostics')(f.event);
 const data=fs.readFileSync(destination,'utf8');
 const out=JSON.parse(data);
 assert.deepEqual(out.collection,{partial:true,sections:{state:'unavailable',tasks:'unavailable',processing:'unavailable'}});assert.deepEqual(out.runtime,guest);
 assert.deepEqual(out.downloadTasks,{available:false});
 assert.equal(out.session.code,'native_guest_exited');
 assert.equal(out.diagnostics.lastFailure.processExitCode,guest.processExitCode);
 assert.equal(out.diagnostics.lastFailure.guestBootEvent,'data_mount_failed');
 assert.equal(out.diagnostics.events.filter(event=>event.code==='native_guest_exited').length,1);
 assert.equal(new DiagnosticJournal(f.context.fixtureJournal.file).snapshot().lastFailure.code,'native_guest_exited');
 assert.doesNotMatch(data,/PRIVATE/);
});

test('retired SMS IPC is absent and login rejects its legacy method',async()=>{
 const f=ipcFixture();assert.equal(f.handlers.has('native:sms-send'),false);assert.equal(f.handlers.has('native:sms-code'),false);
 for(const method of ['sms','voice'])await assert.rejects(f.handlers.get('native:login')(f.event,{appleEmail:'fixture@example.invalid',applePassword:'fixture',method}),/native_login_rejected/);
 assert.equal(f.requests.length,0);
 for(const method of [undefined,'device'])await f.handlers.get('native:login')(f.event,{appleEmail:'fixture@example.invalid',applePassword:'fixture',method,mediaUserToken:'SENTINEL'});
 assert.equal(f.requests.length,2);for(const request of f.requests)assert.deepEqual(Object.keys(request.options.body).sort(),['appleEmail','applePassword']);
});

test('playback bytes are exposed only to the app owner frame, never the login window',async()=>{
 const vm=require('node:vm'),f=ipcFixture();
 for(const name of ['native:playback-chunk','native:playback-cancel'])await assert.rejects(f.handlers.get(name)(f.event,'/api/native/playback/'+'a'.repeat(32)+'/init'),/native_sender_rejected/);
 f.context.byteCalls=[];vm.runInContext('owner=fixtureWindow;fixtureWindow.webContents.mainFrame.url=nativeURL;service.playbackChunk=async path=>{byteCalls.push(path);return new Uint8Array([1,2])};service.cancelPlaybackChunks=base=>byteCalls.push(base)',f.context);
 const target='/api/native/playback/'+'a'.repeat(32);
 assert.deepEqual([...await f.handlers.get('native:playback-chunk')(f.event,target+'/init')],[1,2]);
 assert.equal(await f.handlers.get('native:playback-cancel')(f.event,target),true);
 await assert.rejects(f.handlers.get('native:playback-cancel')(f.event,target+'/init'),/native_sender_rejected/);
 await assert.rejects(f.handlers.get('native:playback-chunk')({...f.event,senderFrame:{url:f.event.senderFrame.url}},target+'/init'),/native_sender_rejected/);
 assert.equal(f.context.byteCalls.length,2);
});

test('device login and six-digit code reach the real NativeService transport',async t=>{
 const http=require('node:http');const {EventEmitter}=require('node:events');const {PassThrough}=require('node:stream');const {NativeService}=require('../../electron/native-service');const received=[];let token;
 const server=http.createServer((request,response)=>{assert.equal(request.headers.authorization,'Bearer '+token);let raw='';request.on('data',part=>{raw+=part;});request.on('end',()=>{received.push({target:request.url,method:request.method,body:JSON.parse(raw)});response.setHeader('Content-Type','application/json');response.end(JSON.stringify({state:'authenticating',secret:'SENTINEL'}));});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
 const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>child.emit('close',1);child.stdin.once('data',raw=>{token=JSON.parse(raw).apiAccessToken;queueMicrotask(()=>child.stdout.write(JSON.stringify({nativeServer:true,version:require('../../package.json').version,port:server.address().port})+'\n'));});child.stdin.once('finish',()=>child.emit('close',0));
 const service=new NativeService({executable:'fixture.exe',manifest:'bundle.json',dataDirectory:'fixture',outputDirectory:'fixture',guestPort:12340,spawnChild:()=>child});t.after(()=>service.close());await service.ready;
 const f=ipcFixture((...args)=>service.api(...args));
 await f.handlers.get('native:login')(f.event,{appleEmail:'fixture@example.invalid',applePassword:'fixture'});
 await f.handlers.get('native:two-factor')(f.event,'123456');
 assert.deepEqual(received,[{target:'/api/native/login',method:'POST',body:{appleEmail:'fixture@example.invalid',applePassword:'fixture'}},{target:'/api/native/two-factor',method:'POST',body:{code:'123456'}}]);
 assert.equal(f.handlers.has('native:sms-send'),false);
});

test('private auth interaction IPC enforces login owner and validates scoped answers',async()=>{
 const vm=require('node:vm');
 const q={protocolVersion:1,scope:'a'.repeat(32),attemptId:'18446744073709551615',requestId:'9007199254740993',expiresAfterMs:1000,kind:4,unsupported:0,textTruncated:false,title:'PRIVATE_TITLE',message:'PRIVATE_MESSAGE',buttons:[{id:'2',label:'Submit',role:2,enabled:true,unsupported:0}],fields:[{id:'3',label:'Code',type:5,required:true,minBytes:6,maxBytes:6,digitsOnly:true}]};
 const accepted=[];
 const f=ipcFixture(async(target,options)=>{assert.equal(target,'/api/native/interaction');if(options?.method==='POST'){accepted.push(structuredClone(options.body));return {accepted:true};}return {interaction:q};});
 const got=await f.handlers.get('native:get-auth-interaction')(f.event);assert.equal(got.attemptId,q.attemptId);
 const a={protocolVersion:1,scope:q.scope,attemptId:q.attemptId,requestId:q.requestId,buttonId:'2',disposition:1,values:[{fieldId:'3',value:'123456'}]};
 for(const change of [{scope:'b'.repeat(32)},{requestId:'1'},{values:[{fieldId:'3',value:'12345x'}]}])await assert.rejects(f.handlers.get('native:answer-auth-interaction')(f.event,{...a,...change}),/native_interaction_rejected/);
 await f.handlers.get('native:answer-auth-interaction')(f.event,a);assert.equal(accepted[0].values[0].value,'123456');
 await assert.rejects(f.handlers.get('native:get-auth-interaction')({...f.event,senderFrame:{url:f.event.senderFrame.url}}),/native_sender_rejected/);
 vm.runInContext('owner=fixtureWindow;fixtureWindow.webContents.mainFrame.url=nativeURL;',f.context);
 await assert.rejects(f.handlers.get('native:get-auth-interaction')(f.event),/native_sender_rejected/);
 await assert.rejects(f.handlers.get('native:answer-auth-interaction')(f.event,a),/native_sender_rejected/);
 await assert.rejects(f.handlers.get('native:api')(f.event,'/api/native/interaction'),/native_api_rejected/);
});
test('default development entry selects only native app-owned UI and protocol-1 runtime',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-entry-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const manifest=path.join(directory,'bundle.json');fs.writeFileSync(manifest,JSON.stringify({controlProtocol:1}));
 const launch=nativeLaunch(root,['--native-manifest',manifest],'electron.exe');assert.equal(launch.args[0],path.join(root,'src/main/native-main.js'));assert.equal(require('../../package.json').scripts.start,'node electron/start-native.js');
 assert.throws(()=>nativeLaunch(root,[],'electron.exe'),/native_manifest_argument_required/);fs.writeFileSync(manifest,'{}');assert.throws(()=>nativeLaunch(root,['--native-manifest',manifest],'electron.exe'),/native_bundle_protocol_required/);
 for(const name of ['src/main/native-main.js','src/preload/native-preload.js','electron/native-service.js','electron/start-native.js']){const source=fs.readFileSync(path.join(root,name),'utf8');assert.doesNotMatch(source,/require\([^)]*(?:wsl-manager|apple-music-browser|official-web-player|drm-runtime)|WebContentsView|\.cookies\./);}
 for(const name of ['dist:win:online','dist:win:offline'])assert.equal(require('../../package.json').scripts[name],'npm run dist:native');
});

test('export distinguishes a timed out section from a valid empty section',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'diag-partial-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const dest=path.join(dir,'export.txt');let fail=true;
 const f=ipcFixture(async target=>{
   if(target==='/api/native/state') return {runtime:{phase:'ready'},session:{state:'unverified'}};
   if(target.includes('?scope=jobs')) { if(fail)throw Error('native_api_timeout'); return {jobs:[]}; }
   return {seen:0,streams:[]};
 },dest);
 await f.handlers.get('native:export-diagnostics')(f.event);
 let out=JSON.parse(fs.readFileSync(dest));assert.deepEqual(out.collection,{partial:true,sections:{state:'ok',tasks:'timeout',processing:'ok'}});
 fail=false;await f.handlers.get('native:export-diagnostics')(f.event);
 out=JSON.parse(fs.readFileSync(dest));assert.deepEqual(out.collection,{partial:false,sections:{state:'ok',tasks:'ok',processing:'ok'}});
});

test('recorded desktop IPC failures expose the same fixed code to the caller and journal',async t=>{
 const vm=require('node:vm'), {DiagnosticJournal}=require('../../electron/native-diagnostics');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'diag-ipc-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let reason='private_user_supplied_identifier';
 const f=ipcFixture(async()=>{throw Error(reason);});f.context.fixtureJournal=new DiagnosticJournal(path.join(dir,'journal'));
 vm.runInContext('journal=fixtureJournal',f.context);
 for(const [input,expected] of [[reason,'native_operation_failed'],['native_api_timeout','native_api_timeout']]){
   reason=input;await assert.rejects(f.handlers.get('native:recheck')(f.event),e=>e.message===expected);
   assert.equal(f.context.fixtureJournal.snapshot().lastFailure.code,expected);
 }
 assert.doesNotMatch(JSON.stringify(f.context.fixtureJournal.snapshot()),/private_user_supplied_identifier/);
});
