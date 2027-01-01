'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { NativeStartupCoordinator } = require('../../electron/native-startup');

function fixture(x64OnArm64 = false) {
  let elapsed; let finishes = 0; const changes = []; const cleared = [];
  const startup = new NativeStartupCoordinator({ x64OnArm64, onFinish: () => { finishes++; }, onChange: state => changes.push(state), schedule: (fn, ms) => { assert.equal(ms, 90000); elapsed = fn; return 7; }, unschedule: id => cleared.push(id) });
  return { startup, changes, cleared, finishCount: () => finishes, timeout: () => elapsed() };
}
for (const state of ['authenticated', 'needs_login', 'needs_2fa']) test(`startup reveals the application exactly once for ${state}`, () => {
  const f = fixture();
  f.startup.observe({ state: 'checking' });
  f.startup.observe({ state: 'authenticating' });
  assert.equal(f.finishCount(), 0);
  f.startup.observe({ state }); f.startup.observe({ state }); f.timeout();
  assert.equal(f.finishCount(), 1);
  assert.deepEqual(f.startup.snapshot(), { phase: 'complete' });
  assert.deepEqual(f.cleared, [7]);
});
test('startup failures and watchdog expose recovery without changing account state', () => {
  for (const state of ['unverified', 'runtime_unavailable', 'watchdog']) {
    const f = fixture();
    if (state === 'watchdog') f.timeout(); else f.startup.observe({ state });
    assert.equal(f.finishCount(), 0);
    assert.deepEqual(f.changes, [{ phase: 'failed' }]);
    f.startup.observe({ state: 'checking' });
    assert.deepEqual(f.startup.snapshot(), { phase: 'failed' });
    f.startup.finish(); f.startup.finish();
    assert.equal(f.finishCount(), 1);
  }
});
test('late successful recovery can leave the failure screen but disposal cannot reopen UI', () => {
  const recovered = fixture(); recovered.timeout(); recovered.startup.observe({ state: 'authenticated' });
  assert.equal(recovered.finishCount(), 1);
  const closed = fixture(); closed.startup.dispose(); closed.timeout(); closed.startup.observe({ state: 'needs_login' }); closed.startup.finish();
  assert.equal(closed.finishCount(), 0); assert.deepEqual(closed.changes, []);
});

test('a concrete version error can replace a generic startup failure', () => {
  const f = fixture();
  f.timeout();
  f.startup.observe({state:'runtime_unavailable',code:'native_service_version_mismatch'});
  f.startup.observe({state:'runtime_unavailable',code:'native_service_version_mismatch'});
  assert.deepEqual(f.changes,[{phase:'failed'},{phase:'failed',reason:'version_mismatch'}]);
});
test('WoA startup recommends migration before service readiness and distinguishes repeated guest failures', () => {
  const f = fixture(true);
  assert.deepEqual(f.startup.snapshot(),{phase:'loading',arm64Migration:'recommended'});
  const failure = {state:'runtime_unavailable',stage:'runtime_boot',code:'native_guest_exited'};
  f.startup.observe(failure);
  f.startup.observe(failure);
  assert.equal(f.changes.length,1);
  assert.equal(f.startup.snapshot().arm64Migration,'guest_failed');
  f.startup.observe({...failure,stage:'runtime_state',code:'native_state_invalid'});
  assert.equal(f.startup.snapshot().arm64Migration,'recommended');
  f.startup.observe({...failure,stage:'desktop_service',code:'native_service_version_mismatch'});
  assert.equal(f.startup.snapshot().reason,'version_mismatch');
  f.startup.observe({state:'needs_login'});
  assert.equal(f.finishCount(),1);
  assert.deepEqual(f.startup.snapshot(),{phase:'complete'});
  const native = fixture();
  native.startup.observe(failure);
  assert.deepEqual(native.startup.snapshot(),{phase:'failed',reason:'local_service'});
});

test('startup preload exposes only fixed presentation actions and copies its state', async () => {
  const calls = []; const listeners = new Map(); let exposed;
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../src/preload/native-startup-preload.js'), 'utf8'), { require: name => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'nativeStartup'); exposed = value; } }, ipcRenderer: { invoke: async (...args) => { calls.push(args); return { phase: 'loading', token: 'SENTINEL' }; }, on: (key, value) => listeners.set(key, value), removeListener: key => listeners.delete(key) } };
  } });
  assert.deepEqual(Object.keys(exposed).sort(), ['enter', 'exportDiagnostics', 'getState', 'onState', 'quit']);
  assert.equal(JSON.stringify(await exposed.getState()), '{"phase":"loading"}');
  let value; const unsubscribe = exposed.onState(state => { value = state; });
  listeners.get('native:startup-state')({}, { phase: 'bad', token: 'SENTINEL' });
  assert.equal(JSON.stringify(value), '{"phase":"failed"}');
  listeners.get('native:startup-state')({}, { phase: 'failed', reason: 'version_mismatch', token: 'SENTINEL' });
  assert.equal(JSON.stringify(value), '{"phase":"failed","reason":"version_mismatch"}');
  for (const [phase,arm64Migration,expected] of [['loading','recommended','recommended'],
    ['failed','guest_failed','guest_failed'],['loading','guest_failed'],['failed','SENTINEL']]) {
    listeners.get('native:startup-state')({}, {phase,arm64Migration,token:'SENTINEL'});
    assert.equal(value.arm64Migration,expected);
    assert.doesNotMatch(JSON.stringify(value),/SENTINEL/);
  }
  await exposed.enter(); await exposed.quit(); await exposed.exportDiagnostics(); unsubscribe();
  assert.deepEqual(calls, [['native:startup-state'], ['native:startup-enter'], ['native:startup-quit'], ['native:startup-export-diagnostics']]);
  assert.equal(listeners.size, 0);
});
test('startup resources enter the exact native package whitelist', () => {
  const { UI_FILES } = require('../../electron/native-package');
  const config = require('../../electron-builder.native.cjs');
  for (const file of ['electron/native-startup.js', 'src/preload/native-startup-preload.js', 'src/renderer/native-startup.html', 'src/renderer/native-startup.js', 'src/renderer/native-migration.js', 'src/renderer/native-startup.css']) {
    assert.ok(UI_FILES.includes(file)); assert.ok(config.files.includes(file)); assert.ok(fs.existsSync(path.resolve(__dirname, '../..', file)));
  }
});

test('early desktop trace is bounded, does not contain raw errors, and cannot break startup', t => {
  const {startupTrace} = require('../../electron/native-startup');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'amdl-startup-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const file = path.join(dir,'desktop-startup.log');
  fs.writeFileSync(file, 'a'.repeat(16384));
  const journal = startupTrace(dir);
  journal.mark('windows'); journal.mark('PRIVATE_PATH'); assert.equal(journal.fail(new Error('PRIVATE_ERROR')), 'windows');
  const rows = fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r=>[r.stage,r.outcome]), [['entry','begin'],['windows','reached'],['windows','failed']]);
  assert.ok(rows.every(r=>Object.keys(r).sort().join(',')==='at,outcome,pid,stage'));
  assert.equal(fs.statSync(file+'.previous').size,16384);
  assert.doesNotThrow(()=>startupTrace(file).mark('windows'));
});

test('packaged startup checks both concurrent paths without assuming which one finishes first', () => {
  const {assertStartupTrace} = require('../native/native-electron-live.cjs');
  const trace = (...tail) => ['entry','ready','single_instance','cache','windows','load_pages',...tail]
    .map((stage,i) => ({stage,outcome:i===0?'begin':'reached'}));
  const cloud = trace('splash_visible','service_ready','main_visible','runtime_ready');
  assertStartupTrace(cloud);
  assertStartupTrace(trace('service_ready','runtime_ready','splash_visible','main_visible'));
  assertStartupTrace(trace('service_ready','splash_visible','main_visible','runtime_ready'));
  assert.throws(() => assertStartupTrace(cloud.slice(0,-1)));
  assert.throws(() => assertStartupTrace([...cloud,cloud.at(-1)]));
  assert.throws(() => assertStartupTrace(trace('splash_visible','main_visible','service_ready','runtime_ready')));
  assert.throws(() => assertStartupTrace(trace('service_ready','main_visible','splash_visible','runtime_ready')));
  assert.throws(() => assertStartupTrace(trace('splash_visible','runtime_ready','service_ready','main_visible')));
  assert.throws(() => assertStartupTrace(cloud.map(e => e.stage==='service_ready'?{...e,outcome:'failed'}:e)));
});

test('startup defaults to a movable normal window, not fullscreen or frameless', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/native-main.js'), 'utf8');
  const options = source.match(/startupWindow = new BrowserWindow\(\{([^\n]+)\}\);/)[1];
  assert.match(options, /width: 1100, height: 720/);
  assert.match(options, /center: true, fullscreen: false, frame: true/);
  assert.doesNotMatch(options, /fullscreen: true|frame: false/);
});

function mainFixture(host) {
  const calls = []; const handlers = new Map();
  const window = name => {
    const frame = { url: '' };
    return { isDestroyed: () => false, webContents: { mainFrame: frame, send() {} }, close: () => calls.push(name + '-close'), show: () => calls.push(name + '-show'), focus: () => calls.push(name + '-focus') };
  };
  const boot = window('splash'); const owner = window('main');
  const context = vm.createContext({ require: name => name === 'electron' ? { app: { runningUnderARM64Translation: host?.translated, whenReady: () => new Promise(() => {}), on() {}, quit: () => calls.push('quit') }, ipcMain: { handle: (name, action) => handlers.set(name, action) } } : require(name), __dirname: path.resolve(__dirname, '../../src/main'), process: host ? {platform:host.platform,arch:host.arch,argv:[]} : process, console, URL, setInterval, clearInterval, fixtureBoot: boot, fixtureOwner: owner, fixtureCalls: calls });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src/main/native-main.js'), 'utf8'), context);
  vm.runInContext('startupWindow=fixtureBoot;owner=fixtureOwner;login={observe(){fixtureCalls.push("login");}};startup={snapshot(){return {phase:"loading"}},finish(){fixtureCalls.push("finish")},observe(value){fixtureCalls.push("startup-"+value.state)}};bindIPC();', context);
  boot.webContents.mainFrame.url = vm.runInContext('startupURL', context);
  owner.webContents.mainFrame.url = vm.runInContext('nativeURL', context);
  return { calls, handlers, context, boot, owner, event: win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame }) };
}
test('only the owner may check releases or change the transparent window controls', async () => {
  const f = mainFixture();
  const { VERSION } = require('../../electron/native-version');
  const options = [];
  f.owner.setTitleBarOverlay = value => options.push(value);
  for (const name of ['native:version','native:appearance','native:check-update','native:open-update']) {
    await assert.rejects(f.handlers.get(name)(f.event(f.boot)), /native_sender_rejected/);
  }
  const event = f.event(f.owner);
  assert.equal(await f.handlers.get('native:version')(event), VERSION);
  await assert.rejects(f.handlers.get('native:open-update')(event,'https://example.invalid'),/update_unavailable/);
  await assert.rejects(f.handlers.get('native:appearance')(event,'#ffffff'),/native_sender_rejected/);
  for (const mode of ['light','player','dark']) await f.handlers.get('native:appearance')(event,mode);
  if (process.platform === 'win32') {
    assert.deepEqual(options.map(v=>v.symbolColor), ['#36363c','#ffffff','#c1c1ca']);
    assert.ok(options.every(v=>v.color==='#00000000' && v.height===60));
  } else assert.equal(options.length,0);
});

test('startup IPC accepts only the exact startup window and main frame', () => {
  const f = mainFixture();
  for (const name of ['native:startup-state', 'native:startup-enter', 'native:startup-quit', 'native:startup-export-diagnostics']) {
    assert.throws(() => f.handlers.get(name)(f.event(f.owner)), /native_sender_rejected/);
    assert.throws(() => f.handlers.get(name)({ sender: f.boot.webContents, senderFrame: { url: f.boot.webContents.mainFrame.url } }), /native_sender_rejected/);
  }
  assert.equal(JSON.stringify(f.handlers.get('native:startup-state')(f.event(f.boot))), '{"phase":"loading"}');
  f.handlers.get('native:startup-enter')(f.event(f.boot));
  assert.deepEqual(f.calls, ['finish']);
});
test('actual main presentation gates login and reveals the owner before delivering its session', async () => {
  const f = mainFixture();
  vm.runInContext('observe({state:"checking"});observe({state:"needs_login"});mainLoaded=Promise.resolve();', f.context);
  assert.deepEqual(f.calls, ['startup-checking', 'startup-needs_login']);
  await vm.runInContext('revealMain()', f.context);
  assert.deepEqual(f.calls.slice(2), ['splash-close', 'main-show', 'main-focus', 'login']);
  await vm.runInContext('revealMain()', f.context);
  assert.equal(f.calls.filter(value => value === 'main-show').length, 1);
});
test('verification arriving after early reveal opens a single two-factor prompt', async () => {
  const f = mainFixture();
  await vm.runInContext('mainLoaded=Promise.resolve();login.open=()=>fixtureCalls.push("2fa");revealMain()', f.context);
  vm.runInContext('observe({state:"needs_2fa"});observe({state:"needs_2fa"})', f.context);
  assert.equal(f.calls.filter(call=>call==='2fa').length,1);
});
test('catalog readiness reflects the guest runtime in both initial snapshots and session events', async () => {
  const f = mainFixture();
  const published = [];
  f.owner.webContents.send = (channel, snapshot) => {
    assert.equal(channel, 'native:session-state');
    published.push(snapshot.runtimeReady);
  };
  const read = () => f.handlers.get('native:state')(f.event(f.owner));
  assert.equal((await read()).runtimeReady, false);
  vm.runInContext('service = { api: async () => fixtureState };', f.context);
  for (const [phase, session, ready] of [
    ['starting', { state: 'checking' }, false],
    ['ready', { state: 'checking' }, true],
    ['ready', { state: 'authenticated', region: 'cn' }, true],
    ['failed', { state: 'authenticated', region: 'cn' }, false],
  ]) {
    f.context.fixtureState = { runtime: { phase }, session };
    await vm.runInContext('refresh()', f.context);
    assert.equal((await read()).runtimeReady, ready);
  }
  assert.deepEqual(published, [false, true, true, false]);
});
test('main snapshots and events after early reveal use host identity, never a service-supplied hint', async () => {
  for (const host of [
    {platform:'win32',arch:'x64',translated:true,showGuide:true},
    {platform:'win32',arch:'x64',translated:false},
    {platform:'win32',arch:'arm64',translated:false},
    {platform:'win32',arch:'arm64',translated:true},
    {platform:'darwin',arch:'x64',translated:true},
    {platform:'linux',arch:'x64',translated:true},
  ]) {
    const f = mainFixture(host);
    const read = () => f.handlers.get('native:state')(f.event(f.owner));
    const published = [];
    f.owner.webContents.send = (_channel, snapshot) => published.push(snapshot.arm64Migration);
    const initial = host.showGuide ? 'recommended' : undefined;
    assert.equal((await read()).arm64Migration,initial);
    await vm.runInContext('mainLoaded=Promise.resolve();revealMain()',f.context);
    vm.runInContext("runtimeFailed({stage:'runtime_boot',code:'native_guest_exited'})",f.context);
    const failed = host.showGuide ? 'guest_failed' : undefined;
    assert.equal((await read()).arm64Migration,failed);
    vm.runInContext("observe({state:'needs_login',arm64Migration:'guest_failed'})",f.context);
    assert.equal((await read()).arm64Migration,initial);
    assert.deepEqual(published,[failed,initial]);
  }
});

test('closing during the pending main-page load cannot reveal windows later', async () => {
  const f = mainFixture(); let release;
  f.context.fixtureLoaded = new Promise(resolve => { release = resolve; });
  const pending = vm.runInContext('mainLoaded=fixtureLoaded;revealMain()', f.context);
  vm.runInContext('closing=true;', f.context); release(); await pending;
  assert.deepEqual(f.calls, []);
});

test('service starts alongside the pages; even an instant result waits for both windows', async () => {
  const f = mainFixture();
  let splashReady, mainReady;
  f.boot.loadURL = () => new Promise(resolve => { splashReady = resolve; });
  f.owner.loadURL = () => new Promise(resolve => { mainReady = resolve; });
  const delays = [];
  f.context.setTimeout = (_, delay) => delays.push(delay);
  const pending = vm.runInContext(`
    startup.phase='loading';
    start=async()=>{fixtureCalls.push('launch');startup.phase='complete';void revealMain();};
    loadAndStart(fixtureBoot);
  `, f.context);
  assert.deepEqual(f.calls, ['launch']);
  mainReady();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['launch']);
  splashReady();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['launch','splash-show','splash-close','main-show','main-focus','login']);
  assert.deepEqual(delays, [2000]);
});

test('local control reveals the shell before account recovery without marking the runtime ready', async () => {
  const f = mainFixture();
  f.boot.loadURL = f.owner.loadURL = async () => {};
  const pending = [];
  f.context.setTimeout = (fn, ms) => pending.push({fn,ms});
  await vm.runInContext("startup.phase='loading';start=async()=>{service={origin:'http://127.0.0.1'}};loadAndStart(fixtureBoot)", f.context);
  const reveal = pending[0];
  assert.ok(reveal.ms >= 0 && reveal.ms <= 650);
  reveal.fn();
  assert.ok(f.calls.includes('finish'));
  assert.equal(vm.runInContext('runtimeReady',f.context),false);
  assert.equal(vm.runInContext('state.state',f.context),'checking');
});

test('fast startup checks wait for the previous response and stop on shutdown', async () => {
  const f = mainFixture();
  const pending = [];
  f.context.setTimeout = (fn, ms) => pending.push({fn, ms});
  let release;
  f.context.reply = new Promise(resolve => { release = resolve; });
  vm.runInContext("startup.phase='loading';refresh=async()=>{await reply;runtimeReady=true};scheduleRefresh()", f.context);
  assert.equal(pending[0].ms, 500);
  const first = pending.shift().fn();
  assert.equal(pending.length, 0);
  release();
  await first;
  assert.equal(pending[0].ms, 250);
  vm.runInContext("startup.phase='failed'", f.context);
  await pending.shift().fn();
  assert.equal(pending[0].ms, 2000);
  vm.runInContext('closing=true', f.context);
  await pending.shift().fn();
  assert.equal(pending.length, 0);
});

test('recheck disposes failed bootstrap before one replacement, including concurrent clicks', async () => {
  const f = mainFixture(); let release;
  f.context.fixtureClose = new Promise(resolve => { release = resolve; });
  vm.runInContext('service={failed:true,closed:false,async close(){fixtureCalls.push("close-old");await fixtureClose;this.closed=true;}};start=async()=>{fixtureCalls.push("start-new");service={closed:false,failed:false}};refresh=async()=>{fixtureCalls.push("refresh")};', f.context);
  const first = f.handlers.get('native:recheck')(f.event(f.owner));
  const second = f.handlers.get('native:recheck')(f.event(f.owner));
  assert.deepEqual(f.calls, ['close-old']);
  release(); await Promise.all([first,second]);
  assert.deepEqual(f.calls, ['close-old','start-new','refresh']);
});

test('polling cannot overwrite the retained bootstrap failure with generic API errors', async () => {
  const f = mainFixture();
  vm.runInContext('service={failed:true,closed:false,api(){throw Error("must not poll a failed service")}};journal={record(){fixtureCalls.push("generic-error")}};', f.context);
  await vm.runInContext('refresh()', f.context);
  assert.deepEqual(f.calls, []);
});

test('manual runtime retry preserves the stage and error from its failure response', async () => {
  const f = mainFixture();
  vm.runInContext(`
    runtimeFailed({stage:'runtime_boot',code:'native_guest_not_ready'});
    service={async api(target) {
      fixtureCalls.push(target);
      const error=Error('native_session_operation_failed');
      error.runtime={phase:'failed',stage:'runtime_state',code:'native_state_in_use'};
      throw error;
    }};
  `, f.context);
  await assert.rejects(f.handlers.get('native:recheck')(f.event(f.owner)), {message:'native_state_in_use'});
  assert.equal(vm.runInContext('state.stage',f.context),'runtime_state');
  assert.equal(vm.runInContext('lastRuntime.code',f.context),'native_state_in_use');
  assert.equal(f.calls.filter(call=>call==='/api/native/retry').length,1);
});
