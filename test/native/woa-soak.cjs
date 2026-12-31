'use strict';
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const {performance} = require('node:perf_hooks');

// On a clean hosted worker count only binaries under our owned install and
// isolated runtime. Don't terminate processes or export process names or paths.
function sample(executable, manifest) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $app = [IO.Path]::GetFullPath($env:WOA_APP)
    $service = Join-Path (Split-Path $app) 'resources\\bin\\amdl-service.exe'
    $guest = Join-Path (Split-Path $env:WOA_MANIFEST) 'qemu\\qemu-system-aarch64.exe'
    $all = @(Get-Process -Name 'Apple Music Downloader Native','amdl-service','qemu-system-aarch64' -ErrorAction SilentlyContinue)
    $rows = foreach ($file in @($app,$service,$guest)) {
      $matching = @($all | Where-Object { $_.Path -eq $file })
      $bytes = 0L
      foreach ($p in $matching) { $bytes += $p.PrivateMemorySize64 }
      @{count=$matching.Count; bytes=$bytes}
    }
    ConvertTo-Json -InputObject $rows -Compress`;
  return JSON.parse(execFileSync(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:15000,
      env:{...process.env,WOA_APP:executable,WOA_MANIFEST:manifest}}));
}

function summarize(samples, durationMs) {
  assert.ok(durationMs>=1800000 && samples.length>=30);
  return ['electron','service','guest'].map((component,index)=>{
    const values=samples.map(row=>{
      const {count,bytes}=row[index];
      assert.ok((index===0?count>0:count===1) && Number.isSafeInteger(bytes) && bytes>0);
      return bytes;
    });
    const median=group=>group.sort((a,b)=>a-b)[2];
    const growthBytes=median(values.slice(-5))-median(values.slice(2,7));
    // Bounded smoke threshold, not a proof of leak freedom.
    assert.ok(growthBytes<=256*1024*1024,'woa_private_memory_growth');
    return {component,peakBytes:Math.max(...values),growthBytes};
  });
}

async function soak(owner, executable, manifest, validate) {
  const samples=[];
  const start=performance.now();
  for (;;) {
    const state=await owner.evaluate(()=>window.nativeDesktop.api('/api/native/state'));
    const current=validate(state,'arm64');
    assert.equal(current.accelerator,'tcg');
    assert.ok(!state.runtime.acceleratorFallback);
    samples.push(sample(executable,manifest));
    const durationMs=Math.floor(performance.now()-start);
    if(durationMs>=1800000) return {durationMs,samples:samples.length,memory:summarize(samples,durationMs)};
    await new Promise(resolve=>setTimeout(resolve,Math.min(60000,1800000-durationMs)));
  }
}

module.exports={sample,summarize,soak};
