'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createRequire} = require('node:module');
const {finished} = require('node:stream/promises');
const {spawnSync} = require('node:child_process');
const {prepare, PATCHES} = require('../../scripts/npm-build-compat');
const root = path.resolve(__dirname, '../..');
const lock = require('../../package-lock.json');
const modules = name => Object.entries(lock.packages).filter(([p]) => p === 'node_modules/' + name || p.endsWith('/node_modules/' + name));
const temporary = t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-build-deps-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  return directory;
};
function write(root, relative, text) {
  const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, text); return file;
}
function compatibilityFixture(t) {
  const fixture = temporary(t), packages = {};
  for (const patch of PATCHES) {
    for (const [relative, entry] of modules(patch.package).filter(([,e]) => e.version === patch.version)) {
      packages[relative] = entry;
      write(fixture, relative + '/package.json', JSON.stringify({name:patch.package, version:patch.version}));
      let original = fs.readFileSync(path.join(root, relative, patch.file), 'utf8');
      for (const edit of patch.edits || [{from:patch.from,to:patch.to}]) original = original.replaceAll(edit.to,edit.from);
      write(fixture, relative + '/' + patch.file, original);
    }
  }
  for (const name of ['minimatch','glob','tar']) {
    for (const [relative, entry] of modules(name)) {
      packages[relative] = entry;
      write(fixture, relative + '/package.json', JSON.stringify({name,version:entry.version}));
    }
  }
  write(fixture, 'package-lock.json', JSON.stringify({packages}));
  return fixture;
}

test('complete installed tree uses genuine patched engines, not audit aliases or version edits', () => {
  assert.deepEqual(prepare(root, {checkOnly:true}), {prepared:true,changed:0});
  assert.equal(modules('minimatch').length, 1);
  for (const [relative, entry] of modules('minimatch')) {
    assert.equal(entry.version, '11.0.31');
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/minimatch\/-\/minimatch-/);
    assert.match(entry.integrity, /^sha512-/);
    assert.equal(require(path.join(root,relative,'package.json')).version, '11.0.31');
  }
  assert.ok(modules('glob').length > 0);
  for (const [relative,entry] of modules('glob')) {
    assert.equal(entry.version, '15.0.20');
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/glob\/-\/glob-/);
    assert.match(entry.integrity, /^sha512-/);
    assert.equal(require(path.join(root,relative,'package.json')).version, '15.0.20');
  }
  assert.ok(modules('tar').length > 0);
  for (const [relative, entry] of modules('tar')) {
    assert.equal(entry.version, '8.2.3');
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/tar\/-\/tar-/);
    assert.match(entry.integrity, /^sha512-/);
    assert.equal(require(path.join(root,relative,'package.json')).version, '8.2.3');
  }
  const spawn = modules('cross-spawn');
  assert.ok(spawn.length > 0);
  for (const [relative, entry] of spawn) {
    assert.equal(entry.version, '7.1.2');
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/cross-spawn\/-\/cross-spawn-/);
    assert.match(entry.integrity, /^sha512-/);
    assert.equal(require(path.join(root,relative,'package.json')).version, '7.1.2');
  }
});

test('build tools resolve patched semver without changing their expected major', () => {
  for (const [consumer, version] of [
    ['app-builder-lib', '7.8.6'],
    ['app-builder-lib/node_modules/@electron/get', '6.3.2'],
    ['tiny-async-pool', '5.7.3'],
  ]) {
    const from = createRequire(path.join(root, 'node_modules', consumer, 'package.json'));
    assert.equal(from('semver/package.json').version, version, consumer);
    assert.equal(from('semver').satisfies('1.2.3', '^1.2.0'), true);
  }
});

test('compatibility preparation is idempotent and rejects unknown bytes before any write', t => {
  const fixture = compatibilityFixture(t);
  assert.throws(() => prepare(fixture, {checkOnly:true}), /not_prepared/);
  const patch = PATCHES[1], [relative] = modules(patch.package).find(([,e]) => e.version === patch.version);
  const file = path.join(fixture,relative,patch.file), original = fs.readFileSync(file);
  fs.appendFileSync(file, '\nunknown code');
  assert.throws(() => prepare(fixture), /identity_mismatch/);
  const [first] = modules(PATCHES[0].package).find(([,e]) => e.version === PATCHES[0].version);
  assert.ok(fs.readFileSync(path.join(fixture,first,PATCHES[0].file),'utf8').includes(PATCHES[0].from));
  fs.writeFileSync(file, original);
  const changed=PATCHES.reduce((count,patch)=>count+modules(patch.package).filter(([,e])=>e.version===patch.version).length,0);
  assert.deepEqual(prepare(fixture), {prepared:true,changed});
  assert.deepEqual(prepare(fixture), {prepared:true,changed:0});
  assert.deepEqual(prepare(fixture, {checkOnly:true}), {prepared:true,changed:0});
  const packageFile = path.join(fixture,relative,'package.json');
  fs.writeFileSync(packageFile,JSON.stringify({name:patch.package,version:'99.0.0'}));
  assert.throws(() => prepare(fixture), /version_changed/);
});

test('tar supports builder archive extraction and node-gyp filtered header streams', async t => {
  const fixture = temporary(t);
  const builderGet = require.resolve('app-builder-lib/out/util/electronGet');
  const builderTar = createRequire(builderGet)('tar');
  const archive = path.join(fixture, 'headers.tgz');
  write(fixture, 'sdk/include/node.h', 'fixture header');
  write(fixture, 'sdk/notes.txt', 'ignored by node-gyp');
  await builderTar.create({file:archive, cwd:fixture, gzip:true}, ['sdk']);

  const full = path.join(fixture, 'full');
  await require(builderGet).extractArchive(archive, full);
  assert.equal(fs.readFileSync(path.join(full, 'include/node.h'), 'utf8'), 'fixture header');
  assert.equal(fs.readFileSync(path.join(full, 'notes.txt'), 'utf8'), 'ignored by node-gyp');

  // Run the installed client's streaming pipeline, including its existing SHA-256
  // verification, against a loopback-only mirror (no system cache or network).
  const version = '22.0.0', headers = 'node-v' + version + '-headers.tar.gz';
  const files = new Map([[headers, fs.readFileSync(archive)], ['win-x64/node.lib', Buffer.from('stub')]]);
  const hash = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const sums = [...files].map(([name, bytes]) => hash(bytes) + '  ' + name).join('\n');
  files.set('SHASUMS256.txt', Buffer.from(sums));
  const server = require('node:http').createServer((req, res) => {
    const prefix = '/v' + version + '/';
    const bytes = req.url.startsWith(prefix) && files.get(req.url.slice(prefix.length));
    res.writeHead(bytes ? 200 : 404);
    res.end(bytes || undefined);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const dev = path.join(fixture, 'dev'), mirror = 'http://127.0.0.1:' + server.address().port;
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  const cli = require.resolve('node-gyp/bin/node-gyp.js');
  const install = (dir, ...extra) => execFile(process.execPath, [cli, 'install', version,
    '--dist-url=' + mirror, '--devdir=' + dir, '--arch=x64', '--noproxy=127.0.0.1', ...extra],
    {windowsHide:true, timeout:20000});
  await install(dev);
  assert.equal(fs.readFileSync(path.join(dev, version, 'include/node.h'), 'utf8'), 'fixture header');
  assert.equal(fs.existsSync(path.join(dev, version, 'notes.txt')), false);
  const local = path.join(fixture, 'from-file');
  await install(local, '--tarball=' + archive);
  assert.equal(fs.readFileSync(path.join(local, version, 'include/node.h'), 'utf8'), 'fixture header');
  assert.equal(fs.existsSync(path.join(local, version, 'notes.txt')), false);
  files.set('SHASUMS256.txt', Buffer.from(sums.replace(hash(files.get(headers)), '0'.repeat(64))));
  await assert.rejects(install(path.join(fixture, 'bad-sum')), /checksum.*not match/);
});

test('preparation refuses a shared node_modules junction and mismatched installed engines', t => {
  const fixture = compatibilityFixture(t), linked = temporary(t);
  fs.symlinkSync(path.join(fixture,'node_modules'),path.join(linked,'node_modules'),process.platform==='win32'?'junction':'dir');
  assert.throws(() => prepare(linked), /dependencies_linked/);
  const [relative] = modules('minimatch')[0];
  fs.writeFileSync(path.join(fixture,relative,'package.json'),JSON.stringify({name:'minimatch',version:'10.2.6'}));
  assert.throws(() => prepare(fixture), /engine_mismatch/);
});

test('minimatch optimization cannot amplify globparts beyond the requested budget', () => {
  const script = `const assert=require('node:assert/strict');const {Minimatch}=require('minimatch');
    const options={optimizationLevel:2,braceExpandMax:128};
    assert.ok(new Minimatch('root/**/*.txt',options).match('root/sub/file.txt'));
    assert.throws(()=>new Minimatch('root/'+('**/../part/leaf/').repeat(18)+'end',options),
      {name:'RangeError',message:/too many patterns/});`;
  const result = spawnSync(process.execPath,['--max-old-space-size=128','-e',script],{cwd:root,shell:false,windowsHide:true,timeout:5000,encoding:'utf8'});
  assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
});

test('modern glob stops reading directories when its signal aborts during the first read', async t => {
  const fixture = temporary(t);
  for (let i=0;i<4;i++) for (let j=0;j<4;j++) write(fixture,`${i}/${j}/file.txt`,'fixture');
  const asarRequire=createRequire(require.resolve('@electron/asar'));
  const {glob}=asarRequire('glob');
  const controller=new AbortController(), reason=new Error('fixture_abort');let reads=0;
  const scopedFS={...fs,readdir(...args){
    reads++;const callback=args.pop();
    fs.readdir(...args,(error,entries)=>{if(reads===1)controller.abort(reason);callback(error,entries);});
  }};
  await assert.rejects(glob('**/*',{cwd:fixture,fs:scopedFS,signal:controller.signal}),/fixture_abort/);
  const atReject=reads;await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(reads,atReject);assert.equal(reads,1);
});

test('all pinned glob copies retain sync and async matching conventions', async t => {
  const fixture=temporary(t);
  const corpus=require('../fixtures/build-glob-contracts.json');
  for(const file of corpus.files)write(fixture,file,file);
  for(const [relative] of modules('glob')){
    const {glob,globSync}=createRequire(path.join(root,relative,'package.json'))('glob');
    for(const item of corpus.cases){
      const options={cwd:fixture,nocase:false,...item.options};
      const normalize=files=>files.map(file=>file.replaceAll('\\','/')).sort();
      assert.deepEqual(normalize(globSync(item.pattern,options)),item.expected,relative+': '+item.pattern);
      assert.deepEqual(normalize(await glob(item.pattern,options)),item.expected,relative+': '+item.pattern);
    }
  }
});

test('all ASAR callers retain unpack patterns and exact round trips with the fixed matcher', async t => {
  const fixture=temporary(t), source=path.join(fixture,'input');
  const names=['main.js','.hidden','bin/helper.node','native/sub/item.txt','歌曲 (Live) [1].txt'];
  for(const file of names)write(source,file,'fixture '+file);
  let i=0;
  for(const [relative] of modules('@electron/asar')){
    const asar=require(path.join(root,relative,'lib/asar.js'));const archive=path.join(fixture,`${i++}.asar`);
    const writer=await asar.createPackageWithOptions(source,archive,{unpack:'*.node',unpackDir:'**/native'});
    // ASAR 3 returns out.end() while the last write may still be pending.
    // ASAR 4 waits for completion itself and resolves with no stream.
    if(writer)await finished(writer,{cleanup:true});
    const listing=asar.listPackage(archive).map(file=>file.replaceAll('\\','/').replace(/^\/+/,''));
    for(const name of names)assert.ok(listing.includes(name),relative+': '+JSON.stringify(listing));
    assert.equal(asar.statFile(archive,path.join('bin','helper.node')).unpacked,true,relative);
    assert.equal(asar.statFile(archive,path.join('native','sub','item.txt')).unpacked,true,relative);
    const output=path.join(fixture,'out-'+i);asar.extractAll(archive,output);
    for(const file of names)assert.equal(fs.readFileSync(path.join(output,file),'utf8'),'fixture '+file,relative+': '+file);
  }
});

test('directory comparison and filelist preserve their old filtering contracts', async t => {
  const fixture=temporary(t), left=path.join(fixture,'left'),right=path.join(fixture,'right');
  for(const folder of [left,right])for(const file of ['main.js','.hidden.js','nested/歌曲.js','skip-item.js'])write(folder,file,'same');
  write(left,'ignore.map','left');write(right,'ignore.map','right');
  const compare=require('dir-compare'), options={compareContent:true,includeFilter:'*.js',excludeFilter:'skip-*'};
  assert.equal(compare.compareSync(left,right,options).same,true);
  assert.equal((await compare.compare(left,right,options)).same,true);
  write(right,'nested/歌曲.js','changed');
  assert.equal(compare.compareSync(left,right,options).same,false);
  const {FileList}=require('filelist');
  const list=new FileList().include(path.join(left,'**/*.js'),{dot:true,allowWindowsEscape:false}).exclude(file=>path.basename(file).startsWith('skip-'));
  assert.deepEqual(list.toArray().map(file=>path.relative(left,file).replaceAll('\\','/')).sort(),['.hidden.js','main.js','nested/歌曲.js']);
});

test('legacy rimraf callers can still remove matching paths with sync and callback APIs', async t => {
  const fixture=temporary(t), rimraf=require('rimraf');
  const keep=write(fixture,'keep.txt','fixture');
  const sync=write(fixture,'sync/one.fixture','fixture');
  const asyncFile=write(fixture,'async/two.fixture','fixture');
  const match=name=>path.join(fixture,name,'*.fixture');
  rimraf.sync(match('sync'));
  await new Promise((resolve,reject)=>rimraf(match('async'),error=>error?reject(error):resolve()));
  assert.equal(fs.existsSync(sync),false);
  assert.equal(fs.existsSync(asyncFile),false);
  assert.equal(fs.readFileSync(keep,'utf8'),'fixture');
});

test('legacy temp cleanup keeps literal bracketed paths and never deletes neighbors', async t => {
  const fixture=temporary(t),temp=require('temp').track();t.after(()=>temp.track(false));
  const sibling=write(fixture,'neighbor/file.txt','keep');
  const directory=temp.mkdirSync({dir:fixture,prefix:'literal [1] '});write(directory,'child/file.txt','remove');
  const result=await new Promise((resolve,reject)=>temp.cleanup((error,result)=>error?reject(error):resolve(result)));
  assert.ok(result.dirs>=1);assert.equal(fs.existsSync(directory),false);assert.equal(fs.readFileSync(sibling,'utf8'),'keep');
});
