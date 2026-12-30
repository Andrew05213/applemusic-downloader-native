'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const audio=require('../../electron/native-audio-tools');
const bundled=path.resolve(__dirname,'../../electron/bin/audio-tools');
test('staging rejects missing or substituted tools',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'amdl-audio-check-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const dest=path.join(dir,'stage');
  assert.throws(()=>audio.stage(dir,dest));assert.equal(fs.existsSync(dest),false);
  fs.writeFileSync(path.join(dir,'ffmpeg.exe'),'placeholder');
  assert.throws(()=>audio.stage(dir,dest),/bundled_audio_tool_invalid/);
  assert.equal(fs.existsSync(dest),false);
});
test('stages only pinned tools and their notices', {skip:!fs.existsSync(bundled)}, t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'amdl-audio-stage-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const arch=audio.verify(bundled);
  audio.stage(bundled,dir);
  assert.deepEqual(fs.readdirSync(dir).sort(),Object.keys(audio.VARIANTS[arch].members).sort());
  audio.verify(dir);
});
test('ARM64 audio tools pin native winarm64 FFmpeg binaries and license',()=>{
  assert.equal(audio.VARIANTS.arm64.archiveHash,'aacf1a4bb73a3da118361d0a7e02dc9a3ebbd805b9218994b1a1cfad2579b73f');
  assert.deepEqual(Object.keys(audio.VARIANTS.arm64.members).sort(),['LICENSE.txt','ffmpeg.exe','ffprobe.exe']);
  assert.match(audio.VARIANTS.arm64.url,/winarm64-gpl-9\.1\.zip$/);
});
