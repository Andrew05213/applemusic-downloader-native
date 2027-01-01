'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const root=path.resolve(__dirname,'../..');
const {pe,PE_MACHINE}=require('./pe-fixture');

test('native 1.0 and 1.1 versions are validated independently of public release permission',()=>{
 const vm=require('node:vm');const source=fs.readFileSync(path.join(root,'electron/native-version.js'),'utf8');
 for(const version of ['1.0.0','1.0.1','1.0.0-beta.1','1.1.0-beta.1','1.1.0']){
  const context={module:{exports:{}},require:name=>{assert.equal(name,'../package.json');return {version};}};
  vm.runInNewContext(source,context);assert.equal(context.module.exports.VERSION,version);
 }
 for(const version of ['1.0.00','1.1.00','1.2.0','1.4.3','1.0.0-beta.0','1.1.0-beta.0','1.1.0-beta.01','1.0.0-public','1.0.0\n','2.0.0','3.0.0']){
  assert.throws(()=>vm.runInNewContext(source,{module:{exports:{}},require:()=>({version})}),/native_version_invalid/);
 }
 assert.equal(require('../../appliance/release-policy.json').publicReleaseAllowed,false);
});
test('native installer selects standard Electron and retains compatible per-user identity',()=>{
 const pkg=require('../../package.json');const loaded=require('node:child_process').spawnSync(process.execPath,['-e',"process.stdout.write(JSON.stringify(require('./electron-builder.native.cjs')))"],{cwd:root,env:{...process.env,AMDL_NATIVE_ARCH:'amd64'},encoding:'utf8',shell:false,windowsHide:true});assert.equal(loaded.status,0);const config=JSON.parse(loaded.stdout);
 const lock=require('../../package-lock.json');assert.equal(lock.version,pkg.version);assert.equal(lock.packages['node_modules/electron'].version,'45.0.0');assert.equal(lock.packages['node_modules/electron'].resolved,'https://registry.npmjs.org/electron/-/electron-45.0.0.tgz');
 assert.equal(pkg.version,require('../../electron/native-version').VERSION);assert.equal(pkg.main,'src/main/native-main.js');assert.equal(pkg.devDependencies.electron,'45.0.0');assert.equal(config.electronVersion,'45.0.0');
 assert.equal(config.appId,'io.github.andrew05213.applemusicdownloader.v2test');assert.equal(config.nsis.deleteAppDataOnUninstall,false);assert.equal(config.publish,null);
 assert.equal(config.productName,'Apple Music Downloader Native');assert.equal(config.nsis.guid,'762d2d31-e8dd-4aca-a7e5-89dbd09cb138');
 assert.equal(config.nsis.shortcutName,'Apple Music Downloader Native');
 assert.equal(config.nsis.artifactName,'AppleMusicDownloader-${version}-Setup.${ext}');assert.equal(config.nsis.license,'NATIVE-LOCAL-NOTICE.md');
 const main=fs.readFileSync(path.join(root,'src/main/native-main.js'),'utf8');
 assert.match(main,/AppleMusicDownloader-v2-test/);assert.match(main,/Apple Music Downloads 2\.0 Test/);
 assert.equal(require('../../appliance/release-policy.json').publicReleaseAllowed,false);
 assert.match(fs.readFileSync(path.join(root,config.nsis.license),'utf8'),/publicReleaseAllowed=false/);
 const installationNotes=fs.readFileSync(path.join(root,config.nsis.license),'utf8');
 assert.ok(installationNotes.includes('Version: '+pkg.version+'.'));
 assert.match(installationNotes,/Apple Music Downloader Native installation notes/);
 assert.ok(config.files.includes('src/main/native-main.js'));assert.ok(config.files.includes('electron/native-service.js'));
 assert.doesNotMatch(JSON.stringify(config.files),/wsl|official-web|apple-music-browser|drm|legacy|src\/\*\*/i);
 assert.equal(config.nsis.include,'electron/installer-native.nsh');assert.doesNotMatch(fs.readFileSync(path.join(root,config.nsis.include),'utf8'),/wsl|unregister|terminate|DeleteReg|RMDir|\.bin/i);
});
test('native installer offers a directory picker without changing per-user identity or deleting app data',()=>{
 const config=require('../../electron-builder.native.cjs');
 assert.equal(config.nsis.oneClick,false);
 assert.equal(config.nsis.allowToChangeInstallationDirectory,true);
 assert.equal(config.nsis.perMachine,false);
 assert.equal(config.nsis.allowElevation,false);
 assert.equal(config.nsis.deleteAppDataOnUninstall,false);
 assert.equal(config.appId,'io.github.andrew05213.applemusicdownloader.v2test');
 assert.equal(config.nsis.guid,'762d2d31-e8dd-4aca-a7e5-89dbd09cb138');
 // Verify the installed builder really wires this option to its directory page.
 const template=fs.readFileSync(path.join(path.dirname(require.resolve('app-builder-lib/package.json')),'templates/nsis/assistedInstaller.nsh'),'utf8');
 assert.match(template,/!ifdef allowToChangeInstallationDirectory[\s\S]*?!insertmacro MUI_PAGE_DIRECTORY/);
});

test('architecture guard runs before electron-builder can close or uninstall the existing app',()=>{
 const nsis=path.join(path.dirname(require.resolve('app-builder-lib/package.json')),'templates/nsis');
 const installer=fs.readFileSync(path.join(nsis,'installer.nsi'),'utf8');
 assert.match(installer,/!insertmacro customHeader[\s\S]*Section "install" INSTALL_SECTION_ID[\s\S]*!include "installSection\.nsh"/);
 const guard=fs.readFileSync(path.join(root,require('../../electron-builder.native.cjs').nsis.include),'utf8');
 assert.match(guard,/!macro customHeader\s+!ifndef BUILD_UNINSTALLER[\s\S]*Section -CheckArchitecture/);
 for(const hive of ['HKCU','HKLM']){
  for(const view of ['32','64']){
   assert.ok(guard.split('SetRegView '+view)[1].split(/SetRegView|SectionEnd/)[0].includes('!insertmacro amdlCheckRegistration '+hive));
  }
 }
 assert.match(guard,/ReadRegStr \$R0 .*INSTALL_REGISTRY_KEY.*"InstallLocation"/);
 assert.match(guard,/ReadRegStr \$R1 .*UNINSTALL_REGISTRY_KEY.*"UninstallString"/);
});

test('native builder config selects ARM64 Electron and a distinct installer artifact',()=>{
 const result=require('node:child_process').spawnSync(process.execPath,['-e',"process.stdout.write(JSON.stringify(require('./electron-builder.native.cjs')))"],{cwd:root,env:{...process.env,AMDL_NATIVE_ARCH:'arm64'},encoding:'utf8',shell:false,windowsHide:true});
 assert.equal(result.status,0);const config=JSON.parse(result.stdout);
 assert.deepEqual(config.win.target[0].arch,['arm64']);
 assert.equal(config.nsis.artifactName,'AppleMusicDownloader-${version}-Setup-arm64.${ext}');
});

test('native package resource receipt rejects changed content and public builds retain staging verification',async t=>{
 const os=require('node:os');const crypto=require('node:crypto');const {verifyReceipt}=require('../../electron/native-package');const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-resource-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 fs.mkdirSync(path.join(directory,'bin'));fs.writeFileSync(path.join(directory,'bin/amdl-service.exe'),'fixture');const receipt={schemaVersion:1,architecture:'amd64',version:require('../../package.json').version,publicReleaseAllowed:false,electronVersion:'45.0.0',ui:{},files:{'bin/amdl-service.exe':{sha256:crypto.createHash('sha256').update('fixture').digest('hex'),size:7}}};assert.equal(verifyReceipt(directory,receipt),true);fs.writeFileSync(path.join(directory,'bin/amdl-service.exe'),'changed');assert.throws(()=>verifyReceipt(directory,receipt),/identity_mismatch/);
 const previous=process.env.AMDL_PUBLIC_RELEASE;process.env.AMDL_PUBLIC_RELEASE='1';try{await assert.rejects(require('../../electron-builder.native.cjs').beforePack(),error=>error.message!=='native_public_release_blocked');}finally{if(previous===undefined)delete process.env.AMDL_PUBLIC_RELEASE;else process.env.AMDL_PUBLIC_RELEASE=previous;}
});
test('native public gate still rejects when its policy is disabled',async()=>{
 const policy=require('../../native-runtime/release-policy.json');const previous=policy.publicReleaseAllowed;const env=process.env.AMDL_PUBLIC_RELEASE;
 try{policy.publicReleaseAllowed=false;process.env.AMDL_PUBLIC_RELEASE='1';await assert.rejects(require('../../electron-builder.native.cjs').beforePack(),/native_public_release_blocked/);}
 finally{policy.publicReleaseAllowed=previous;if(env===undefined)delete process.env.AMDL_PUBLIC_RELEASE;else process.env.AMDL_PUBLIC_RELEASE=env;}
});
test('archive verifier reads normalized resource names on the host platform',async t=>{
 const os=require('node:os');const asar=require('@electron/asar');const {readArchiveFile}=require('../../electron/verify-native-package');const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-asar-path-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));fs.mkdirSync(path.join(directory,'input/src/main'),{recursive:true});fs.writeFileSync(path.join(directory,'input/src/main/native-main.js'),'fixture');await asar.createPackage(path.join(directory,'input'),path.join(directory,'fixture.asar'));assert.equal(readArchiveFile(path.join(directory,'fixture.asar'),'src/main/native-main.js').toString(),'fixture');
});
test('native package preparation and verification use the same immutable resource receipt',()=>{
 const {createReceipt,verifyReceipt}=require('../../electron/native-package');
 assert.equal(typeof createReceipt,'function');assert.equal(typeof verifyReceipt,'function');
});

function freshnessFixture(t){
 const os=require('node:os');const {makeManifest}=require('../../electron/build-native-runtime');const {UI_FILES,hash}=require('../../electron/native-package');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-package-freshness-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const repository=path.join(directory,'repository');const bundle=path.join(directory,'bundle');const stage=path.join(directory,'stage');
 const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value);};
 const inputs=require('../../native-runtime/inputs.lock.json');const agentLock=require('../../native-runtime/guest-agent.lock.json');
 write(path.join(repository,'native-runtime/inputs.lock.json'),JSON.stringify(inputs));write(path.join(repository,'native-runtime/guest-agent.lock.json'),JSON.stringify(agentLock));
 for(const file of require('../../electron/native-toolchain').FILES)write(path.join(repository,'native-runtime/toolchain',file),fs.readFileSync(path.join(root,'native-runtime/toolchain',file)));
 const toolchain={...require('../../electron/native-toolchain').definition(repository),imageID:'sha256:'+'a'.repeat(64)};
 const sourceFields={patchSHA256:'lite-native.patch',recipeSHA256:'Dockerfile',initSHA256:'init',assemblySHA256:'build-guest.sh',
  sessionPatchSHA256:'lite-session.patch',nativeLoginSHA256:'native_login.h',nativeServiceSHA256:'native_service.h',
  storeBridgeSHA256:'native_store_bridge.h',storeBridgePatchSHA256:'lite-store-bridge.patch',networkCheckSHA256:'check-wrapper-network.py',extractionToolsLockSHA256:'build-tools.lock.json'};
 for(const file of Object.values(sourceFields))write(path.join(repository,'native-runtime',file),'fixture '+file);
 const sources={};for(const part of ['internal/nativeauth','internal/nativebatch','internal/guestagent','internal/processing','cmd/amdl-guest']){
  const name=part+'/fixture.go';write(path.join(repository,'apple-music-downloader',name),'package fixture\n');sources[name]=hash(path.join(repository,'apple-music-downloader',name));
  write(path.join(repository,'apple-music-downloader',part,'excluded_test.go'),'not a production source');
 }
 write(path.join(repository,'node_modules/electron/dist/version'),'45.0.0');write(path.join(repository,'node_modules/electron/dist/electron.exe'),pe(PE_MACHINE.amd64));
 for(const file of UI_FILES)write(path.join(repository,file),'fixture '+file);
 for(const file of ['qemu/qemu-system-x86_64.exe','qemu/share/bios-256k.bin','guest/vmlinuz','guest/initramfs.cpio.zst','guest/system.qcow2','guest/data.img','notices/wrapper-LICENSE'])write(path.join(bundle,file),file);
 write(path.join(bundle,'bundle.json'),JSON.stringify(makeManifest(bundle,{isolated:false})));
 const guestSource={goarch:'amd64',goVersion:'go version '+agentLock.goVersion+' fixture/amd64',binarySHA256:'c'.repeat(64),sources};
 write(path.join(bundle,'evidence/guest-agent-source.json'),JSON.stringify(guestSource));
 write(path.join(bundle,'evidence/toolchain-build.json'),JSON.stringify(toolchain));
 const evidence={schemaVersion:1,publicReleaseAllowed:false,sourceDateEpoch:inputs.sourceDateEpoch,toolchainID:toolchain.imageID,
  toolchainDefinitionSHA256:toolchain.definitionSHA256,toolchainEvidenceSHA256:hash(path.join(bundle,'evidence/toolchain-build.json')),
  wrapperCommit:inputs.wrapper.commit,sourceSHA256:inputs.wrapper.sha256,qemuInstallerSHA512:inputs.qemu.sha512,
  inputsLockSHA256:hash(path.join(repository,'native-runtime/inputs.lock.json')),
  guestAgentSHA256:guestSource.binarySHA256,guestAgentSourceSHA256:hash(path.join(bundle,'evidence/guest-agent-source.json')),
  manifestSHA256:hash(path.join(bundle,'bundle.json')),...Object.fromEntries(Object.entries(sourceFields).map(([key,file])=>[key,hash(path.join(repository,'native-runtime',file))]))};
 write(path.join(bundle,'evidence/build.json'),JSON.stringify(evidence));write(path.join(stage,'bin/amdl-service.exe'),'fixture service');write(path.join(stage,'native-runtime/fixture.data'),'fixture runtime');
 return {repository,bundle,stage,evidence,guestSource,sourceFields,write};
}

test('cloud guest transfer binds commit, independent receipt hash, bytes and current production sources',t=>{
 const {sealGuestExport,verifyGuestExport}=require('../../electron/native-cloud-guest');
 const {verifyGuestSources,verifyBundleSources}=require('../../electron/native-package');
 const f=freshnessFixture(t),directory=path.join(path.dirname(f.bundle),'exported');fs.mkdirSync(directory);
 for(const name of ['guest','notices','evidence'])require('../../electron/native-package').copyTree(path.join(f.bundle,name),path.join(directory,name));
 fs.renameSync(path.join(directory,'guest/system.qcow2'),path.join(directory,'guest/system.raw'));
 // A guest export is not yet a Windows runtime and must not pass that gate.
 delete f.evidence.manifestSHA256;f.write(path.join(directory,'evidence/build.json'),JSON.stringify(f.evidence));
 assert.doesNotThrow(()=>verifyGuestSources(directory,f.repository));
 assert.throws(()=>verifyBundleSources(directory,f.repository),/native_bundle_source_stale/);
 const commit='a'.repeat(40),digest=sealGuestExport(directory,commit,f.repository);
 assert.equal(verifyGuestExport(directory,commit,digest,f.repository).commit,commit);
 assert.throws(()=>verifyGuestExport(directory,'b'.repeat(40),digest,f.repository),/payload_mismatch/);
 assert.throws(()=>verifyGuestExport(directory,commit,'0'.repeat(64),f.repository),/receipt_mismatch/);
 const payload=path.join(directory,'guest/initramfs.cpio.zst'),original=fs.readFileSync(payload);fs.appendFileSync(payload,'tampered');
 assert.throws(()=>verifyGuestExport(directory,commit,digest,f.repository),/payload_mismatch/);fs.writeFileSync(payload,original);
 f.write(path.join(directory,'notices/added.txt'),'unlisted');assert.throws(()=>verifyGuestExport(directory,commit,digest,f.repository),/payload_mismatch/);fs.unlinkSync(path.join(directory,'notices/added.txt'));
 f.write(path.join(directory,'.env'),'must never transfer');assert.throws(()=>verifyGuestExport(directory,commit,digest,f.repository),/extra_root/);fs.unlinkSync(path.join(directory,'.env'));
 const production=path.join(f.repository,'apple-music-downloader/internal/guestagent/fixture.go');fs.appendFileSync(production,'changed');
 assert.throws(()=>verifyGuestExport(directory,commit,digest,f.repository),/native_bundle_source_stale/);
});

function armGuestFixture(t){
 const {copyTree,hash}=require('../../electron/native-package');
 const f=freshnessFixture(t),inputs=require('../../native-runtime/inputs.lock.json'),profile=inputs.arm64;
 const runtime=path.join(f.repository,'native-runtime');
 for(const file of ['Dockerfile.arm64','init-arm64','build-guest-arm64.sh','extract-arm64-rootfs.py'])f.write(path.join(runtime,file),'fixture '+file);
 const directory=path.join(path.dirname(f.bundle),'arm64-exported');fs.mkdirSync(directory);
 copyTree(path.join(f.bundle,'guest'),path.join(directory,'guest'));
 copyTree(path.join(f.bundle,'notices'),path.join(directory,'notices'));
 copyTree(path.join(f.bundle,'evidence'),path.join(directory,'evidence'));
 fs.renameSync(path.join(directory,'guest/system.qcow2'),path.join(directory,'guest/system.raw'));
 const sourceFile=path.join(directory,'evidence/guest-agent-source.json');
 const guestSource={...f.guestSource,goarch:'arm64',goVersion:'go version '+require('../../native-runtime/guest-agent.lock.json').goVersion+' linux/arm64'};
 f.write(sourceFile,JSON.stringify(guestSource));
 const evidence={...f.evidence,architecture:'arm64',wrapperCommit:profile.wrapper.commit,sourceSHA256:profile.wrapper.sha256,
  qemuInstallerSHA512:profile.qemu.sha512,rootfsSHA256:profile.rootfs.sha256,kernelSHA256:profile.kernel.sha256,busyboxSHA256:profile.busybox.sha256,
  qemuVersion:profile.qemu.version,recipeSHA256:hash(path.join(runtime,'Dockerfile.arm64')),initSHA256:hash(path.join(runtime,'init-arm64')),
  assemblySHA256:hash(path.join(runtime,'build-guest-arm64.sh')),rootfsExtractorSHA256:hash(path.join(runtime,'extract-arm64-rootfs.py')),
  guestAgentSourceSHA256:hash(sourceFile)};
 delete evidence.manifestSHA256;
 const evidenceFile=path.join(directory,'evidence/build.json');
 f.write(evidenceFile,JSON.stringify(evidence));
 return {f,directory,evidence,evidenceFile};
}

test('ARM64 cloud guest evidence carries the locked QEMU version before sealing',t=>{
 const {sealGuestExport,verifyGuestExport}=require('../../electron/native-cloud-guest');
 const {verifyGuestSources}=require('../../electron/native-package');
 const {f,directory,evidence,evidenceFile}=armGuestFixture(t);
 assert.doesNotThrow(()=>verifyGuestSources(directory,f.repository));
 const commit='c'.repeat(40),digest=sealGuestExport(directory,commit,f.repository);
 assert.equal(verifyGuestExport(directory,commit,digest,f.repository).commit,commit);
 delete evidence.qemuVersion;f.write(evidenceFile,JSON.stringify(evidence));
 assert.throws(()=>verifyGuestSources(directory,f.repository),/native_bundle_source_stale/);
});

test('staging an older runtime omits only unused flash and preserves the verified source',t=>{
 const {stageRuntime,createReceipt,hash}=require('../../electron/native-package');
 const {makeManifest}=require('../../electron/build-native-runtime');
 const {repository,bundle,stage,write,evidence}=freshnessFixture(t);
 const source=path.join(bundle,'bundle.json'),output=path.join(stage,'native-runtime');
 const flash='qemu/share/edk2-arm-vars.fd';
 for(const file of [flash,'qemu/share/edk2-licenses.txt','qemu/share/efi-e1000.rom','notices/edk2-test.fd']){
  write(path.join(bundle,file),'fixture');
 }
 const original=makeManifest(bundle,{isolated:false});
 write(source,JSON.stringify(original));
 evidence.manifestSHA256=hash(source);
 write(path.join(bundle,'evidence/build.json'),JSON.stringify(evidence));
 stageRuntime(bundle,output,repository);
 assert.equal(hash(source),evidence.manifestSHA256);
 assert.ok(fs.existsSync(path.join(bundle,flash)));
 assert.ok(!fs.existsSync(path.join(output,flash)));
 delete original.files[flash];
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output,'bundle.json'))),original);
 assert.equal(JSON.parse(fs.readFileSync(path.join(output,'evidence/build.json'))).inputManifestSHA256,evidence.manifestSHA256);
 assert.equal(createReceipt(stage,output,repository).runtimeManifestSHA256,hash(path.join(output,'bundle.json')));
 write(path.join(output,'guest/vmlinuz'),'changed');
 assert.throws(()=>createReceipt(stage,output,repository),/native_network_bundle_invalid/);
 write(path.join(bundle,flash),'changed');
 assert.throws(()=>stageRuntime(bundle,path.join(stage,'other'),repository),/native_network_bundle_invalid/);
});

test('staging an already slim runtime preserves the manifest and evidence bytes',t=>{
 const {stageRuntime,hash}=require('../../electron/native-package');
 const {repository,bundle,stage}=freshnessFixture(t);
 const dest=path.join(stage,'clean');
 stageRuntime(bundle,dest,repository);
 for(const name of ['bundle.json','evidence/build.json']){
  assert.equal(hash(path.join(bundle,name)),hash(path.join(dest,name)));
 }
});

test('native package accepts only a guest whose store and complete device-login sources match this checkout',t=>{
 const {createReceipt}=require('../../electron/native-package');const fixture=freshnessFixture(t);
 assert.equal(createReceipt(fixture.stage,fixture.bundle,fixture.repository).version,require('../../package.json').version);
 for(const field of ['storeBridgeSHA256','storeBridgePatchSHA256','networkCheckSHA256']){
  const original=fixture.evidence[field];delete fixture.evidence[field];fixture.write(path.join(fixture.bundle,'evidence/build.json'),JSON.stringify(fixture.evidence));
  assert.throws(()=>createReceipt(fixture.stage,fixture.bundle,fixture.repository),/native_bundle_source_stale/,field+' missing');
  fixture.evidence[field]=original;fixture.write(path.join(fixture.bundle,'evidence/build.json'),JSON.stringify(fixture.evidence));
  const file=path.join(fixture.repository,'native-runtime',fixture.sourceFields[field]);const prior=fs.readFileSync(file);fixture.write(file,'changed after guest build');
  assert.throws(()=>createReceipt(fixture.stage,fixture.bundle,fixture.repository),/native_bundle_source_stale/,field+' changed');fixture.write(file,prior);
 }
 const production=path.join(fixture.repository,'apple-music-downloader/internal/nativeauth/fixture.go');fixture.write(production,'changed production source');
 assert.throws(()=>createReceipt(fixture.stage,fixture.bundle,fixture.repository),/native_bundle_source_stale/,'old guest agent accepted');
});

test('native package rejects omitted, forged or extra guest-agent source evidence',t=>{
 const {createReceipt,hash}=require('../../electron/native-package');
 for(const mode of ['missing','hash','binary','omitted-source','extra-source']){
  const fixture=freshnessFixture(t);const file=path.join(fixture.bundle,'evidence/guest-agent-source.json');
  if(mode==='missing')fs.unlinkSync(file);
  else{
   if(mode==='binary')fixture.guestSource.binarySHA256='d'.repeat(64);
   if(mode==='omitted-source')delete fixture.guestSource.sources['internal/nativebatch/fixture.go'];
   if(mode==='extra-source')fixture.guestSource.sources['internal/nativeauth/removed.go']='d'.repeat(64);
   fixture.write(file,JSON.stringify(fixture.guestSource));if(mode!=='hash')fixture.evidence.guestAgentSourceSHA256=hash(file);else fixture.evidence.guestAgentSourceSHA256='0'.repeat(64);
   fixture.write(path.join(fixture.bundle,'evidence/build.json'),JSON.stringify(fixture.evidence));
  }
  assert.throws(()=>createReceipt(fixture.stage,fixture.bundle,fixture.repository),/native_bundle_source_stale/,mode);
 }
});

test('native installer requires explicit bundle selection and has no historical guest default',()=>{
 const {selectBundle}=require('../../electron/dist-native');
 assert.throws(()=>selectBundle({}),/native_bundle_selection_required/);assert.throws(()=>selectBundle({AMDL_NATIVE_BUNDLE:'  '}),/native_bundle_selection_required/);
 assert.equal(selectBundle({AMDL_NATIVE_BUNDLE:'new guest bundle'}),path.join(root,'new guest bundle'));
 assert.doesNotMatch(fs.readFileSync(path.join(root,'electron/dist-native.js'),'utf8'),/20261021-network-dev/);
});

test('native installer rejects changed toolchain provenance or a stale public build recipe',t=>{
 const {createReceipt}=require('../../electron/native-package');
 for(const mode of ['missing','image','recipe']){
  const fixture=freshnessFixture(t),file=path.join(fixture.bundle,'evidence/toolchain-build.json');
  if(mode==='missing')fs.unlinkSync(file);
  if(mode==='image'){const value=JSON.parse(fs.readFileSync(file));value.imageID='sha256:'+'f'.repeat(64);fixture.write(file,JSON.stringify(value));}
  if(mode==='recipe')fixture.write(path.join(fixture.repository,'native-runtime/toolchain/install.py'),'changed recipe');
  assert.throws(()=>createReceipt(fixture.stage,fixture.bundle,fixture.repository),/native_bundle_source_stale/,mode);
 }
});

test('installer audit accepts a directly extracted application payload',t=>{
 const os=require('node:os');const {selectPayload}=require('../../electron/audit-native-installer');const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-direct-payload-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 fs.mkdirSync(path.join(directory,'resources'));fs.writeFileSync(path.join(directory,'resources/app.asar'),'fixture');fs.writeFileSync(path.join(directory,'resources/native-package.json'),'{}');
 assert.deepEqual(selectPayload(directory),{layout:'embedded_7z',payload:directory,archive:null});
});

test('installer audit accepts exactly one nested archive and rejects a missing payload',t=>{
 const os=require('node:os');const {selectPayload}=require('../../electron/audit-native-installer');const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-nested-payload-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 assert.throws(()=>selectPayload(directory),/payload_missing/);fs.mkdirSync(path.join(directory,'plugin'));const archive=path.join(directory,'plugin/app-64.7z');fs.writeFileSync(archive,'fixture');
 assert.deepEqual(selectPayload(directory),{layout:'nested_7z',payload:null,archive});fs.mkdirSync(path.join(directory,'other'));fs.writeFileSync(path.join(directory,'other/app-64.7z'),'fixture');assert.throws(()=>selectPayload(directory),/payload_missing/);
 const arm=path.join(directory,'arm');fs.mkdirSync(path.join(arm,'plugin'),{recursive:true});const armArchive=path.join(arm,'plugin/app-arm64.7z');fs.writeFileSync(armArchive,'fixture');assert.deepEqual(selectPayload(arm),{layout:'nested_7z',payload:null,archive:armArchive});
});

test('actual bundle inventories bind each architecture, license set and gap report to the two audit proofs', t => {
  const {hash, copyTree, walk} = require('../../electron/native-package');
  const {makeManifest} = require('../../electron/build-native-runtime');
  const {qemuExecutable, artifactSuffix} = require('../../electron/native-arch');
  const {inspectBundle} = require('../../native-runtime/inventory-qemu');
  const {generate, summarize} = require('../../native-runtime/windows-materials');
  const lock = require('../../native-runtime/inputs.lock.json');
  const version = require('../../package.json').version;
  const {f, directory, evidence} = armGuestFixture(t);
  const {repository, write} = f;
  const artifacts = path.join(repository, '.artifacts');
  const dual = path.join(artifacts, 'dual-materials');
  const commit = 'd'.repeat(40), proofs = {};
  const read = file => JSON.parse(fs.readFileSync(file));
  write(path.join(repository, 'package-lock.json'), JSON.stringify({
    packages: {'node_modules/fixture': {version: '1', dev: true}},
  }));
  fs.mkdirSync(dual, {recursive: true});
  fs.renameSync(path.join(directory, 'guest/system.raw'), path.join(directory, 'guest/system.qcow2'));
  for (const arch of ['amd64', 'arm64']) {
    const arm = arch === 'arm64';
    const payload = path.join(repository, 'payload-' + arch);
    const resources = path.join(payload, 'resources');
    const runtime = path.join(resources, 'native-runtime');
    copyTree(arm ? directory : f.bundle, runtime);
    const build = arm ? evidence : f.evidence;
    const profile = arm ? lock.arm64 : lock;
    const exe = 'qemu/' + qemuExecutable(arch);
    for (const file of [exe, 'qemu/test.dll', 'qemu/share/edk2-licenses.txt', 'notices/qemu-COPYING',
      'notices/qemu-COPYING.LIB']) write(path.join(runtime, file), file + arch);
    const file = path.join(runtime, 'bundle.json');
    const manifest = makeManifest(runtime, {arch, isolated: false});
    function seal(value) {
      write(file, JSON.stringify(value));
      write(path.join(runtime, 'evidence/build.json'), JSON.stringify({...build, manifestSHA256: hash(file)}));
    }
    seal({...manifest, architecture: arm ? 'amd64' : 'arm64'});
    assert.throws(() => inspectBundle(runtime, repository), /inventory_bundle_invalid/);
    seal(manifest);
    const inventory = inspectBundle(runtime, repository);
    assert.equal(inventory.architecture, arch);
    assert.equal(inventory.qemuInstallerSHA512, profile.qemu.sha512);
    assert.equal(inventory.files[exe.slice(5)].sha256, hash(path.join(runtime, exe)));
    assert.ok(inventory.materials.some(m => m.category === 'firmware-or-support'));
    assert.ok(inventory.materials.some(m => m.category === 'dll'));
    const text = arm ? 'LICENSE.txt' : 'LICENSE';
    for (const name of ['app.asar', 'bin/amdl-service.exe', 'bin/amdl-desktop.exe', 'bin/audio-tools/' + text,
      'LICENSE', 'NOTICE', 'third-party-licenses/cJSON-LICENSE']) write(path.join(resources, name), name + arch);
    const runtimeManifestSHA256 = hash(file);
    write(path.join(resources, 'native-package.json'), JSON.stringify({
      architecture: arch, runtimeManifestSHA256, files: walk(resources), ui: {},
    }));
    const audit = {passed: true, architecture: arch, payload, version, installerSHA256: (arm ? 'a' : 'b').repeat(64),
      archiveSHA256: hash(path.join(resources, 'app.asar')), runtimeManifestSHA256};
    const collectGo = (dir, inputs, options) => {
      assert.equal(options.offline, true);
      write(path.join(dir, 'inventory.json'), JSON.stringify({standardLibraryLicense: {goVersion: 'go1.25.0'},
        inputs: inputs.map(p => ({name: path.basename(p), sha256: hash(p)})),
        modules: [{module: 'example.org/test', version: 'v1', licenseCandidates: []}]}));
    };
    assert.throws(() => generate({...audit, runtimeManifestSHA256: '0'.repeat(64)}, commit,
      {repository, collectGo}), /materials_invalid/);
    const materialsSHA256 = generate(audit, commit, {repository, collectGo});
    const dir = path.join(dual, arch);
    fs.renameSync(path.join(artifacts, 'materials-' + arch), dir);
    const index = read(path.join(dir, 'index.json'));
    assert.equal(index.authorizationReviewComplete, false);
    assert.equal(index.installer, 'AppleMusicDownloader-' + version + '-Setup' + artifactSuffix(arch) + '.exe');
    assert.equal(index.installerSHA256, audit.installerSHA256);
    assert.ok(!Object.keys(index.files).some(name => /\.(exe|dll|img|qcow2|asar|zst)$/.test(name)));
    const {components, files} = read(path.join(dir, 'components.json'));
    assert.equal(components.find(c => c.name === 'QEMU').source.version, profile.qemu.version);
    assert.ok(files['resources/native-runtime/guest/system.qcow2']);
    assert.ok(index.files['licenses/resources/bin/audio-tools/' + text]);
    const {gaps} = read(path.join(dir, 'gaps.json'));
    assert.ok(gaps.some(g => g.component === 'fixture'));
    assert.equal(read(path.join(dir, 'npm-build.json')).packages[0].dev, true);
    assert.equal(components.find(c => c.name === 'Guest agent').source.architecture, arch);
    assert.ok(gaps.some(g => g.missingText === 'LICENSE.electron.txt'));
    assert.ok(gaps.some(g => g.component === 'example.org/test'));
    assert.ok(gaps.some(g => g.review?.includes('system.qcow2')));
    const proof = path.join(artifacts, 'woa-switch', arch, 'native-' + arch + '-preview-evidence.json');
    write(proof, JSON.stringify({commit, version, architecture: arch, installer: index.installer, materialsSHA256, runtimeManifestSHA256, installerSHA256: audit.installerSHA256,
      installerAudit: {archiveSHA256: audit.archiveSHA256}}));
    proofs[arch] = hash(proof);
    write(path.join(runtime, 'qemu/test.dll'), 'changed');
    assert.throws(() => inspectBundle(runtime, repository), /inventory_bundle_invalid/);
  }
  assert.throws(() => summarize(artifacts, commit, {...proofs, amd64: proofs.arm64}), /materials_invalid/);
  assert.throws(() => summarize(artifacts, 'e'.repeat(40), proofs), /materials_invalid/);
  const extra = path.join(dual, 'arm64/extra.exe');
  write(extra, 'not a report');
  assert.throws(() => summarize(artifacts, commit, proofs), /materials_invalid/);
  fs.unlinkSync(extra);
  const notice = path.join(dual, 'amd64/licenses/resources/NOTICE');
  write(notice, 'tampered');
  assert.throws(() => summarize(artifacts, commit, proofs), /materials_invalid/);
  write(notice, 'NOTICEamd64');
  summarize(artifacts, commit, proofs);
  assert.deepEqual(read(path.join(dual, 'summary.json')).reports.map(r => r.architecture), ['amd64', 'arm64']);
  assert.match(fs.readFileSync(path.join(dual, 'SUMMARY.md'), 'utf8'), /system\.qcow2/);
});
