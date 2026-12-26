'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {doctor,argumentsFor,validateSelection,environment}=require('../../scripts/native-dev');
const hostNativeArch={x64:'amd64',arm64:'arm64'};

test('archive bootstrap is an explicit locked dependency, not a builder implementation detail',()=>{
 const root=path.resolve(__dirname,'../..'),pkg=require(path.join(root,'package.json')),lock=require(path.join(root,'package-lock.json'));
 assert.equal(pkg.devDependencies['7zip-bin'],'5.2.0');
 assert.equal(lock.packages['node_modules/7zip-bin'].version,pkg.devDependencies['7zip-bin']);
 assert.equal(lock.packages[''].devDependencies['7zip-bin'],pkg.devDependencies['7zip-bin']);
});
test('developer commands have explicit isolated mode and never publish',()=>{
 const previous=process.env.AMDL_NATIVE_ARCH;delete process.env.AMDL_NATIVE_ARCH;
 try{
  const hostArch=hostNativeArch[process.arch];assert.ok(hostArch,`explicit host mapping missing for Node ${process.arch}`);
  assert.deepEqual(argumentsFor(['setup','--isolated']),{action:'setup',isolated:true,arch:hostArch});
  assert.deepEqual(argumentsFor(['package']),{action:'package',isolated:false,arch:hostArch});
  for(const [requested,native] of [['x64','amd64'],['amd64','amd64'],['arm64','arm64'],['aarch64','arm64']]){
   assert.deepEqual(argumentsFor(['package','--arch',requested]),{action:'package',isolated:false,arch:native});
  }
  for(const args of [['publish'],['package','--isolated'],['doctor','--skip-checks'],['run','--isolated','--isolated'],['package','--arch'],['package','--arch','ia32'],['package','--arch','arm64','--arch','x64']])assert.throws(()=>argumentsFor(args),/native_dev_arguments_invalid/);
 }finally{if(previous===undefined)delete process.env.AMDL_NATIVE_ARCH;else process.env.AMDL_NATIVE_ARCH=previous;}
});
test('developer defaults have explicit x64 and ARM64 host expectations',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-dev-host-arch-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const modulePath=path.resolve(__dirname,'../../scripts/native-dev.js');
 for(const [nodeArch,nativeArch] of [['x64','amd64'],['arm64','arm64']]){
  const code=`Object.defineProperty(process,'arch',{value:${JSON.stringify(nodeArch)}});delete process.env.AMDL_NATIVE_ARCH;const s=require(${JSON.stringify(modulePath)});const env=s.environment(${JSON.stringify(root)});process.stdout.write(JSON.stringify({args:s.argumentsFor(['package']),electronArchitecture:env.ELECTRON_INSTALL_ARCH,nativeArchitecture:env.AMDL_NATIVE_ARCH}));`;
  const env={...process.env};delete env.AMDL_NATIVE_ARCH;
  const result=require('node:child_process').spawnSync(process.execPath,['-e',code],{env,encoding:'utf8',shell:false,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{args:{action:'package',isolated:false,arch:nativeArch},electronArchitecture:nodeArch,nativeArchitecture:nativeArch});
 }
});
test('developer preflight reports missing prerequisites with recovery steps without starting builds',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-dev-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const commands=[];
 const result=doctor({root,platform:'win32',arch:'x64',nodeVersion:'v22.18.0',runner:(command,args)=>{commands.push([command,args]);return {status:1};}});
 assert.equal(result.passed,false);assert(result.checks.filter(item=>!item.ok).every(item=>item.next));
 assert(!commands.some(([,args])=>args.includes('build')||args.includes('run')));
 const original=process.env.GOMODCACHE;
 const env=environment(root);assert(env.GOMODCACHE.startsWith(root+path.sep));assert.equal(process.env.GOMODCACHE,original);
 const hostArch=hostNativeArch[process.arch];assert.equal(env.ELECTRON_INSTALL_ARCH,process.arch);assert.equal(env.AMDL_NATIVE_ARCH,hostArch);
 for(const [requested,native,node] of [['x64','amd64','x64'],['arm64','arm64','arm64']]){
  const selected=environment(root,requested);assert.equal(selected.ELECTRON_INSTALL_ARCH,node);assert.equal(selected.AMDL_NATIVE_ARCH,native);
 }
});
test('developer runtime selection cannot escape the current checkout or use old bundles',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-selection-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const bundle of ['../../old-runtime','.',path.resolve(root,'..','other-workspace')])assert.throws(()=>validateSelection({schemaVersion:1,bundle},root),/native_development_selection_invalid/);
 assert.throws(()=>validateSelection({schemaVersion:1,bundle:'.artifacts/runtime/old'},root),/native_bundle_source_stale/);
});

test('Electron 45 package is a valid prerequisite before its on-demand binary download',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-electron-prerequisite-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const [file,value]of [['node_modules/electron/package.json',JSON.stringify({version:'45.0.0'})],['node_modules/7zip-bin/win/x64/7za.exe','fixture']]){fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),value);}
 const options={root,platform:'win32',arch:'x64',nodeVersion:'v22.18.0',runner:(command,args)=>({status:0,stdout:command==='go'?'go version go1.25.0 windows/amd64':command==='git'?'git version fixture':args[0]==='info'?'linux/x86_64':'docker buildx fixture'})};
 const health=doctor(options);assert.equal(health.passed,true);assert.match(health.checks.find(item=>item.name==='Electron package').detail,/setup downloads/);
 assert.equal(doctor({...options,arch:'arm64'}).passed,true);
 assert.equal(doctor({...options,nodeVersion:'v22.11.0'}).passed,false);
});
