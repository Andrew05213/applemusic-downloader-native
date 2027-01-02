'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
test('native download settings expose audio integrity policy explanations and task repair status',()=>{
 const renderer=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/native-renderer.js'),'utf8');
 assert.match(renderer,/audioIntegrityPolicy','音频完整性',\['compatible','strict_lossless'\]/);
 assert.match(renderer,/兼容模式（默认）/);
 assert.match(renderer,/严格无损/);
 assert.match(renderer,/自动修复已知的音频帧格式异常，尽可能保证完整播放。/);
 assert.match(renderer,/检测到音频数据异常时停止保存，不执行兼容修复。/);
 assert.match(renderer,/已兼容修复 '\+item\.audioIntegrity\.repairedFrameCount\+' 个异常音频帧/);
 const shell=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/native-shell.css'),'utf8');
 assert.match(shell,/#audio-integrity-hint/);
 const appearance=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/native-appearance.css'),'utf8');
 assert.match(appearance,/#audio-integrity-hint/);
});
