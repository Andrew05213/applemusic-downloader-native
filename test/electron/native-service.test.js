'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { NativeService, allowedAPI } = require('../../electron/native-service');

function pendingService() {
  const child = new EventEmitter();
  for (const name of ['stdout','stderr','stdin']) child[name] = new PassThrough();
  child.kill = () => child.emit('close', 1);
  const service = new NativeService({executable:'fixture.exe',manifest:'fixture.json',dataDirectory:'fixture-data',outputDirectory:'fixture-output',guestPort:12340,spawnChild:()=>child});
  const receipt = () => child.stdout.write(JSON.stringify({nativeServer:true,version:require('../../package.json').version,port:12345})+'\n');
  return {child,service,receipt};
}

test('motion artwork is fetched only by catalog ID through a bounded private endpoint', async t => {
  const {service, child, receipt} = pendingService();
  receipt();
  await service.ready;
  t.after(() => child.emit('close', 0));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(url, service.origin + '/api/native/motion-cover/us/albums/42');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + service.token);
    if (calls === 2) return new Response(null, {status:204});
    return new Response('test', {headers:{'content-type':'video/mp4','content-length':calls === 1 ? '4' : '99999999'}});
  });
  for (const key of ['us/albums/../42','us/playlists/p.private','us/songs/2?token=x','https://invalid.example/']) {
    await assert.rejects(service.motionCover(key), /invalid_cover/);
  }
  assert.equal(calls, 0);
  assert.equal(allowedAPI('GET','/api/native/motion-cover/us/albums/42'), false);
  assert.equal((await service.motionCover('us/albums/42')).data.toString(), 'test');
  assert.equal(await service.motionCover('us/albums/42'), null);
  await assert.rejects(service.motionCover('us/albums/42'), /invalid_cover/);
  assert.equal(service.requests.size, 0);
});

test('bootstrap deadline fails closed and ignores late receipts without resetting its timer', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,service,receipt} = pendingService();
  const rejected = assert.rejects(service.ready, /native_service_timeout/);
  t.mock.timers.tick(29000);
  child.stdout.write('not a receipt\n');
  t.mock.timers.tick(1000);
  await rejected;
  assert.equal(service.failed, true);
  assert.equal(child.stdin.writableEnded, true);
  receipt();
  assert.equal(service.origin, '');
  await assert.rejects(service.api('/api/native/state'), /native_api_unavailable/);
  child.emit('close', 0); await service.completion;
});

test('a fresh service can start after a timed-out bootstrap; valid readiness clears deadline', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const first = pendingService();
  const rejected = assert.rejects(first.service.ready, /native_service_timeout/);
  t.mock.timers.tick(30000); await rejected;
  first.child.emit('close', 0); await first.service.completion;
  const next = pendingService();
  t.mock.timers.tick(29999); next.receipt();
  assert.equal(await next.service.ready, 'http://127.0.0.1:12345');
  t.mock.timers.tick(60000);
  assert.equal(next.service.failed, false);
  assert.equal(next.child.stdin.writableEnded, false);
  next.child.emit('close', 0); await next.service.completion;
});

test('oversized bootstrap output fails closed before any receipt can be accepted', async () => {
  const {child,service,receipt} = pendingService();
  const rejected = assert.rejects(service.ready, /native_service_protocol_invalid/);
  child.stdout.write('x'.repeat(131073)); await rejected; receipt();
  assert.equal(service.origin, ''); assert.equal(service.failed, true);
  child.emit('close', 0); await service.completion;
});

test('old backend fails immediately instead of waiting for the startup deadline', async () => {
  const {child,service,receipt} = pendingService();
  const failure = assert.rejects(service.ready, /^Error: native_service_version_mismatch$/);
  child.stdout.write(JSON.stringify({nativeServer:true,version:'0.0.0',port:12345})+'\n');
  await failure;
  receipt();
  assert.equal(service.origin, '');
  assert.equal(child.stdin.writableEnded, true);
  child.emit('close', 0);
  await service.completion;
});

test('bootstrap preserves fixed failure receipts but does not surface arbitrary process output', async () => {
  for (const [code, expected] of [['native_job_store_unavailable','native_job_store_unavailable'],['PRIVATE_STDOUT_SENTINEL','native_service_unavailable']]) {
    const {child,service} = pendingService();
    const failure = assert.rejects(service.ready, {message:expected});
    child.stderr.write('PRIVATE_STDERR_SENTINEL');
    child.stdout.write(JSON.stringify({nativeServer:false,code})+'\n');
    await failure;
    child.emit('close', -1073741515);
    await service.completion;
    assert.equal(service.exitCode, 0xc0000135);
  }
});

test('state polling classifies connection failures and bounds unresponsive requests', async t => {
  const {child,service,receipt}=pendingService();
  t.after(()=>child.emit('close',0));
  receipt();
  await service.ready;
  const response=t.mock.method(globalThis,'fetch',async()=>{throw new TypeError('private network details')});
  await assert.rejects(service.api('/api/native/state'),{message:'native_api_connection_failed'});
  response.mock.mockImplementation(async(_url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
  await assert.rejects(service.api('/api/native/state',{},5),{message:'native_api_timeout'});
});

test('queue requests distinguish API rejections, connection errors and timeouts without leaking details', async t => {
  const {child,service,receipt}=pendingService();
  t.after(()=>child.emit('close',0));
  receipt();
  await service.ready;
  const fetchMock=t.mock.method(globalThis,'fetch');
  for (const route of ['/api/v1/browser-download/resolve','/api/v1/jobs']) {
    const post={method:'POST'};
    fetchMock.mock.mockImplementation(async()=>Response.json({error:{code:'invalid_request',message:'SENTINEL'}},{status:400}));
    await assert.rejects(service.api(route,post),{message:'invalid_request'});
    fetchMock.mock.mockImplementation(async()=>{throw new TypeError('SENTINEL');});
    await assert.rejects(service.api(route,post),{message:'native_api_connection_failed'});
    fetchMock.mock.mockImplementation(async(_url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
    await assert.rejects(service.api(route,post,5),{message:'native_api_timeout'});
  }
});

test('runtime retry keeps the failure snapshot on the error without accepting HTTP 503 as success', async t => {
  const {child,service,receipt}=pendingService();
  t.after(()=>child.emit('close',0));
  receipt();
  await service.ready;
  const runtime={phase:'failed',stage:'runtime_bundle',code:'native_bundle_invalid'};
  t.mock.method(globalThis,'fetch',async()=>Response.json({error:{code:'native_session_operation_failed'},runtime},{status:503}));
  await assert.rejects(service.api('/api/native/retry',{method:'POST'}), error => {
    assert.equal(error.message,'native_session_operation_failed');
    assert.deepEqual(error.runtime,runtime);
    return true;
  });
});

test('native service uses fixed argv, stdin capability, private headers and complete receipts', async (t) => {
  let token; let call;
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    if(req.url==='/api/v1/jobs/abc/record'){res.writeHead(204);res.end();return;}
    if(req.url==='/api/native/playback'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,mode:'full',mediaPath:'/api/native/playback/'+'a'.repeat(32)}));return;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({runtime:{phase:'ready'},session:{state:'needs_login'}}));
  }); await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  const child = new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>child.emit('close',1);
  child.stdin.once('data',raw=>{token=JSON.parse(raw).apiAccessToken;queueMicrotask(()=>child.stdout.write(JSON.stringify({nativeServer:true,version:require('../../package.json').version,port:server.address().port})+'\n'));});
  child.stdin.once('finish',()=>child.emit('close',0));
  const service=new NativeService({executable:'fixed.exe',manifest:'bundle.json',dataDirectory:'own-data',outputDirectory:'output',guestPort:12340,toolDirectory:'own-tools',spawnChild:(...args)=>{call=args;return child;}});
  t.after(()=>service.close());await service.ready;
  assert.equal(call[2].shell,false);assert.equal(call[2].windowsHide,true);assert.deepEqual(call[1],['__native-desktop','--manifest','bundle.json','--data-dir','own-data','--output-dir','output','--guest-port','12340']);
  assert.equal(call[1].includes(token),false);assert.equal(Object.values(call[2].env).includes(token),false);assert.equal(token.length,64);
  assert.equal((await service.api('/api/native/state')).session.state,'needs_login');
  assert.deepEqual(await service.api('/api/v1/jobs/abc/record',{method:'DELETE'}),{ok:true});
  const play=await service.api('/api/native/playback',{method:'POST',body:{id:'123',region:'us'}});assert.equal(play.mediaURL,service.origin+play.mediaPath);
  assert.equal(service.mediaHeaders({webContentsId:1,url:play.mediaURL,requestHeaders:{}},1).Authorization,'Bearer '+token);
  assert.equal(service.mediaHeaders({webContentsId:2,url:play.mediaURL,requestHeaders:{}},1).Authorization,undefined);
  await assert.rejects(service.api('https://example.com'),/native_api_unavailable/);
  await service.close();assert.equal(service.closed,true);
});

test('native renderer API does not expose tokens, arbitrary origins or guest routes',()=>{
  for(const target of ['/api/native/state','/api/v1/catalog/home?region=us','/api/v1/catalog/discover?region=cn','/api/v1/jobs'])assert.equal(allowedAPI('GET',target),true);
  for(const target of ['https://example.com','/session/credentials','/api/native/tokens','/api/v1/jobs#other','/api/../native/state','/api/v1/catalog/charts'])assert.equal(allowedAPI('GET',target),false);
  assert.equal(allowedAPI('POST','/api/v1/catalog/discover?region=cn'),false);
  const items='/api/v1/jobs/abc/items?offset=50&limit=50';
  assert.equal(allowedAPI('GET',items),true);
  for(const method of ['POST','PUT','DELETE'])assert.equal(allowedAPI(method,items),false);
  assert.equal(allowedAPI('GET','/api/v1/jobs/abc/items/other'),false);
});
test('changing discovery region supersedes the older discovery request without cancelling the library',async t=>{
  const {child,service,receipt}=pendingService();
  t.after(()=>child.emit('close',0));
  receipt();await service.ready;
  let finishLibrary;
  const libraryDone=new Promise(resolve=>{finishLibrary=resolve;});
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    const path=new URL(url).pathname;
    if(path==='/api/v1/catalog/library'){
      await libraryDone;
      signal.throwIfAborted();
      return Response.json({library:true});
    }
    if(url.endsWith('region=us'))return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    return Response.json({storefront:'cn'});
  });
  const older=assert.rejects(service.api('/api/v1/catalog/discover?region=us'),{name:'AbortError'});
  const library=service.api('/api/v1/catalog/library?region=cn');
  assert.deepEqual(await service.api('/api/v1/catalog/discover?region=cn'),{storefront:'cn'});
  finishLibrary();
  await older;
  assert.deepEqual(await library,{library:true});
});
test('sidebar and prefetch requests do not supersede an in-flight home request', async t => {
  const { child, service, receipt } = pendingService();
  t.after(() => child.emit('close', 0));
  receipt();
  await service.ready;
  let completeHome;
  let homeSignal;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/home')) {
      homeSignal = signal;
      return new Promise((resolve, reject) => {
        completeHome = () => resolve(Response.json({ home: true }));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return Response.json({ pathname });
  });
  const home = service.api('/api/v1/catalog/home?region=cn');
  const result = Promise.all([
    home,
    service.api('/api/v1/catalog/library?region=cn', { catalogScope: 'sidebar' }),
    service.api('/api/v1/catalog/detail?id=10&region=cn', { catalogScope: 'prefetch' }),
  ]);
  // All three continuations run once the already-resolved service is awaited.
  await Promise.resolve();
  assert.ok(homeSignal && !homeSignal.aborted);
  completeHome();
  assert.deepEqual(await result, [
    { home: true }, { pathname: '/api/v1/catalog/library' }, { pathname: '/api/v1/catalog/detail' },
  ]);
});
test('retired SMS control routes are blocked for every method',()=>{
  for(const target of ['/api/native/sms/send','/api/native/sms/code']){
    assert.equal(allowedAPI('POST',target),false);
    for(const method of ['GET','PUT','DELETE'])assert.equal(allowedAPI(method,target),false);
    assert.equal(allowedAPI('POST',target+'?token=sentinel'),false);
  }
  for(const target of ['/api/native/sms','/api/native/sms/send/','/api/native/sms/voice','/api/native/sms/send/other'])assert.equal(allowedAPI('POST',target),false);
});
