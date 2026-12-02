'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright');
const { safeRuntime } = require('../../electron/native-diagnostics');
const root = path.resolve(__dirname, '../..');

function makeAAC(directory) {
  // Generate one second of mono 440 Hz PCM, then encode it with macOS Core Audio.
  const rate = 44100;
  const wav = Buffer.alloc(44 + rate * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++) wav.writeInt16LE(Math.round(8192 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  const source = path.join(directory, 'tone.wav');
  const target = path.join(directory, 'tone.m4a');
  fs.writeFileSync(source, wav);
  execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', source, target], { timeout: 30000 });
  return fs.readFileSync(target).toString('base64');
}

async function playLocalTone(page, data) {
  return page.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    const audio = document.createElement('audio');
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/mp4' }));
    audio.muted = true;
    audio.src = url;
    document.body.append(audio);
    let timeout;
    try {
      const ended = new Promise((resolve, reject) => {
        audio.onended = resolve;
        audio.onerror = () => reject(Error('synthetic_aac_decode_failed'));
        timeout = setTimeout(() => reject(Error('synthetic_aac_playback_timeout')), 20000);
      });
      await Promise.all([ended, audio.play()]);
      return { ended: audio.ended, seconds: audio.currentTime, mseSupported: MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"') };
    } finally {
      clearTimeout(timeout);
      audio.pause(); audio.removeAttribute('src'); audio.load(); audio.remove();
      URL.revokeObjectURL(url);
    }
  }, data);
}

async function windowForPage(app, name) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const page = app.windows().find(candidate => candidate.url().endsWith('/' + name));
    if (page) return page;
    await delay(100);
  }
  throw Error('Packaged window did not open: ' + name);
}

async function openDownloadSettings(page) {
  await page.getByRole('button', { name: '设置与状态', exact: true }).click();
  // The save handler accepts input only after these service-backed fields load.
  await page.locator('#preference-fields [data-preference]').first().waitFor({ state: 'visible' });
}

async function saveAndReloadQuality(page, format) {
  const quality = page.getByLabel('默认音质');
  await quality.selectOption(format);
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.waitForFunction(value => {
    const saved = JSON.parse(localStorage.getItem('native-v2-download-defaults') || '{}');
    return saved.quality === value && document.getElementById('notice').textContent === '设置已保存，下一个任务生效。';
  }, format);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openDownloadSettings(page);
  const reloaded = await quality.inputValue();
  assert.equal(reloaded, format, 'saved format did not survive a renderer reload');
  return reloaded;
}

async function verifyDownloadQualities(page, result) {
  await openDownloadSettings(page);
  const quality = page.getByLabel('默认音质');
  result.initial = await quality.inputValue();
  assert.equal(result.initial, 'alac');
  result.options = {};
  result.reloaded = [];
  for (const format of ['flac', 'mp3']) {
    const option = quality.locator('option[value="' + format + '"]');
    assert.equal(await option.count(), 1);
    assert.equal(await option.isEnabled(), true);
    result.options[format] = (await option.textContent()).trim();
    assert.ok(result.options[format].startsWith(format.toUpperCase()), 'incorrect display label for ' + format);
  }
  try {
    for (const format of ['flac', 'mp3']) result.reloaded.push(await saveAndReloadQuality(page, format));
  } finally {
    result.restored = await saveAndReloadQuality(page, 'alac');
  }
}

async function closePackagedApp(app) {
  const child = app.process();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  let timeout;
  try {
    await Promise.race([
      Promise.all([app.close(), exited]),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('packaged_app_exit_timeout')), 75000); }),
    ]);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    throw error;
  } finally { clearTimeout(timeout); }
}

function runtimeDiagnostic(runtime) {
  const safe = safeRuntime(runtime) || {};
  const fields = ['stage', 'code', 'guestBootEvent', 'guestMachine', 'accelerator', 'acceleratorFallback', 'processExitCode'];
  return Object.fromEntries(fields.filter(key => safe[key] !== undefined).map(key => [key, safe[key]]));
}

async function diagnoseGuest(page, lastRuntime, uiState) {
  const journal = uiState?.diagnostics?.lastFailure;
  const known = {
    ...runtimeDiagnostic({ ...journal, phase: 'failed' }),
    ...runtimeDiagnostic({ stage: uiState?.stage, code: uiState?.code, phase: 'failed' }),
    ...runtimeDiagnostic(lastRuntime),
  };
  let timeout;
  try {
    const runtime = await Promise.race([
      page.evaluate(async () => (await window.nativeDesktop.api('/api/native/state')).runtime),
      new Promise(resolve => { timeout = setTimeout(resolve, 3000); }),
    ]);
    return { ...known, ...runtimeDiagnostic(runtime) };
  } catch {
    return known;
  } finally { clearTimeout(timeout); }
}

async function smoke(executable, manifestArgument, evidencePath) {
  assert.equal(process.platform, 'darwin', 'smoke requires macOS');
  assert.equal(process.arch, 'arm64', 'smoke requires a native Apple Silicon runner');
  const executablePath = fs.realpathSync(executable);
  const contents = path.dirname(path.dirname(executablePath));
  assert.equal(path.basename(path.dirname(executablePath)), 'MacOS');
  assert.equal(path.basename(contents), 'Contents');
  const defaultBundle = manifestArgument === '-';
  const manifest = defaultBundle ? path.join(contents, 'Resources/native-runtime/bundle.json') : fs.realpathSync(manifestArgument);
  const bundle = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.equal(bundle.controlProtocol, 1);
  assert.equal(bundle.guestArch, 'arm64', 'the packaged bundle must contain an ARM64 guest');
  const scratch = path.join(root, '.tmp-v2-native');
  fs.mkdirSync(scratch, { recursive: true });
  const directory = fs.mkdtempSync(path.join(scratch, 'mac-smoke-'));
  const args = [];
  let expectedProfile;
  if (defaultBundle) {
    assert.equal(process.env.GITHUB_ACTIONS, 'true');
    assert.equal(process.env.RUNNER_OS, 'macOS');
    assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'default-profile smoke requires an ephemeral GitHub-hosted machine');
    expectedProfile = path.join(os.homedir(), 'Library/Application Support/AppleMusicDownloader-v2-test');
    assert.equal(fs.existsSync(expectedProfile), false, 'default profile already exists');
  } else {
    assert.equal(bundle.isolated, true, 'explicit fixture must use an isolated guest');
    expectedProfile = path.join(directory, 'profile');
    fs.mkdirSync(expectedProfile);
    fs.writeFileSync(path.join(expectedProfile, '.native-fixture'), 'synthetic-only\n');
    args.push('--native-manifest', manifest, '--native-fixture-profile', expectedProfile);
  }
  const evidence = { passed: false, defaultBundle, isolatedGuest: bundle.isolated, bundleGuestArch: bundle.guestArch, realAccountsUsed: 0, stage: 'launch' };
  let app;
  let child;
  let owner, runtime, state;
  try {
    const env = { HOME: os.homedir(), TMPDIR: os.tmpdir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
    const start = Date.now();
    app = await electron.launch({ executablePath, args, env, timeout: 60000 });
    child = app.process();
    owner = await windowForPage(app, 'native-index.html');
    owner.setDefaultTimeout(20000);
    const identity = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged, name: app.getName(), version: app.getVersion(), arch: process.arch,
      executable: process.execPath, profile: app.getPath('userData'), appPath: app.getAppPath(),
    }));
    assert.equal(identity.packaged, true);
    assert.equal(identity.arch, 'arm64');
    assert.equal(fs.realpathSync(identity.executable), executablePath);
    assert.equal(fs.realpathSync(identity.profile), fs.realpathSync(expectedProfile));
    assert.equal(fs.realpathSync(identity.appPath), fs.realpathSync(path.join(contents, 'Resources/app.asar')));
    assert.equal(identity.version, require('../../package.json').version);
    evidence.packaged = true;
    evidence.version = identity.version;
    evidence.stage = 'guest';
    await owner.waitForFunction(() => typeof window.nativeDesktop?.getState === 'function');
    const deadline = Date.now() + 180000;
    do {
      state = await owner.evaluate(() => window.nativeDesktop.getState());
      if (state.state === 'runtime_unavailable') throw Error('runtime_unavailable: ' + (state.code || 'unknown'));
      if (state.runtimeReady && state.state === 'needs_login') {
        runtime = await owner.evaluate(async () => (await window.nativeDesktop.api('/api/native/state')).runtime);
        if (runtime.phase === 'ready') break;
      }
      await delay(300);
    } while (Date.now() < deadline);
    assert.equal(runtime?.phase, 'ready', 'Fresh guest did not reach login. Last UI state: ' + state?.state);
    evidence.guestReadyMs = Date.now() - start;
    assert.equal(runtime.guestMachine, 'aarch64', 'running guest must report its ARM64 machine');
    assert.ok(['hvf', 'tcg'].includes(runtime.accelerator), 'unexpected macOS guest accelerator');
    const verified = runtimeDiagnostic(runtime);
    evidence.guestMachine = verified.guestMachine;
    evidence.accelerator = verified.accelerator;
    evidence.acceleratorFallback = verified.acceleratorFallback || null;
    evidence.stage = 'login';
    const login = await windowForPage(app, 'native-login.html');
    login.setDefaultTimeout(20000);
    await login.locator('#login-email').waitFor({ state: 'visible' });
    assert.equal(await login.locator('#login-email').inputValue(), '');
    assert.equal(await login.locator('#login-password').inputValue(), '');
    evidence.session = 'needs_login';
    await Promise.all([login.waitForEvent('close', {timeout:20000}), login.locator('#login-cancel').click()]);
    evidence.stage = 'download-settings';
    evidence.downloadQualities = {};
    await verifyDownloadQualities(owner, evidence.downloadQualities);
    evidence.stage = 'aac';
    evidence.syntheticAAC = await playLocalTone(owner, makeAAC(directory));
    assert.equal(evidence.syntheticAAC.ended, true);
    assert.ok(evidence.syntheticAAC.seconds >= 0.9);
    assert.equal(evidence.syntheticAAC.mseSupported, true);
    evidence.stage = 'quit';
    await closePackagedApp(app);
    assert.equal(child.exitCode, 0, 'packaged application did not exit cleanly');
    app = undefined;
    evidence.exitCode = child.exitCode;
    evidence.stage = 'complete';
    evidence.passed = true;
  } catch (error) {
    if (!owner || (evidence.stage !== 'guest' && evidence.stage !== 'login')) throw error;
    evidence.runtimeFailure = await diagnoseGuest(owner, runtime, state);
    const failure = new Error('Packaged ' + evidence.stage + ' check failed: ' + JSON.stringify(evidence.runtimeFailure));
    failure.code = 'SMOKE_GUEST_FAILURE';
    throw failure;
  } finally {
    try { if (app && child?.exitCode == null && !child?.signalCode) await closePackagedApp(app); }
    catch (error) { if (!evidence.runtimeFailure) throw error; }
    finally {
      fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
      fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
    }
  }
}

const [executable, manifest, evidence] = process.argv.slice(2);
if (!executable || !manifest || !evidence) throw Error('Usage: node smoke.cjs APP_EXECUTABLE MANIFEST_OR_DASH EVIDENCE_JSON');
smoke(executable, manifest, path.resolve(evidence)).catch(error => {
  console.error(error.code === 'SMOKE_GUEST_FAILURE' ? error.message : error);
  process.exitCode = 1;
});
