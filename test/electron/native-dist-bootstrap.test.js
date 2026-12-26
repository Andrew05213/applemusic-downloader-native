'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const {prepareElectron,clearWrongElectronArchitecture}=require('../../electron/dist-native');
const {pe,PE_MACHINE}=require('./pe-fixture');
test('fresh release packaging explicitly prepares the pinned Windows Electron runtime',()=>{
 const root=path.resolve(__dirname,'../..'),env={PATH:'fixture',ELECTRON_CACHE:'fixture-cache',ELECTRON_OVERRIDE_DIST_PATH:'untrusted',electron_use_remote_checksums:'1',npm_config_electron_use_remote_checksums:'1',ELECTRON_SKIP_BINARY_DOWNLOAD:'1'};const calls=[];
 prepareElectron(root,env,(...args)=>calls.push(args));
 assert.equal(calls.length,1);const [exe,args,selected]=calls[0];assert.equal(exe,process.execPath);assert.deepEqual(args,[path.join(root,'node_modules/electron/install.js')]);
 assert.equal(selected.ELECTRON_INSTALL_PLATFORM,'win32');assert.equal(selected.ELECTRON_INSTALL_ARCH,'x64');assert.equal(selected.electron_config_cache,'fixture-cache');assert.equal(selected.PATH,'fixture');
 for(const key of ['ELECTRON_OVERRIDE_DIST_PATH','electron_use_remote_checksums','npm_config_electron_use_remote_checksums','ELECTRON_SKIP_BINARY_DOWNLOAD'])assert.equal(Object.hasOwn(selected,key),false);
 assert.equal(env.ELECTRON_SKIP_BINARY_DOWNLOAD,'1','caller environment must not be modified');
 const source=fs.readFileSync(path.join(root,'electron/dist-native.js'),'utf8');assert.ok(source.indexOf('prepareElectron(ROOT, buildEnv, undefined, nativeArch)')<source.indexOf('prepare(stage, bundle)'));
});
test('Electron installer errors stop the release rather than silently using an absent runtime',()=>{
 assert.throws(()=>prepareElectron('.',{},()=>{throw Error('fixture installer failed');}),/fixture installer failed/);
});
test('fresh ARM64 packaging downloads the pinned arm64 Electron runtime',()=>{
 const calls=[];prepareElectron('.', {ELECTRON_CACHE:'fixture-cache'}, (...args)=>calls.push(args), 'arm64');
 assert.equal(calls[0][2].ELECTRON_INSTALL_PLATFORM,'win32');assert.equal(calls[0][2].ELECTRON_INSTALL_ARCH,'arm64');
});
test('switching package architecture replaces the cached Electron binary',t=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const root=fs.mkdtempSync(path.join(os.tmpdir(),'amdl-electron-arch-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dist=path.join(root,'node_modules/electron/dist');fs.mkdirSync(dist,{recursive:true});fs.writeFileSync(path.join(dist,'electron.exe'),pe(PE_MACHINE.arm64));fs.writeFileSync(path.join(root,'node_modules/electron/path.txt'),'electron.exe');
 assert.equal(clearWrongElectronArchitecture(root,'arm64'),false);assert.equal(fs.existsSync(path.join(dist,'electron.exe')),true);
 assert.equal(clearWrongElectronArchitecture(root,'amd64'),true);assert.equal(fs.existsSync(dist),false);assert.equal(fs.existsSync(path.join(root,'node_modules/electron/path.txt')),false);
});
