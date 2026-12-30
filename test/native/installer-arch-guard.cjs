'use strict';

// Compile the production NSIS guard, with no payload, registry writes or uninstall
// action. A distinct success code proves execution reached the next section.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {pe, PE_MACHINE} = require('../electron/pe-fixture');
const root = path.resolve(__dirname, '../..');
const nsis = path.join(root, '.tmp-v2-native/builder-cache/nsis/nsis-3.0.4.1');
const include = path.join(root, require('../../electron-builder.native.cjs').nsis.include);
const pass = 42, blocked = 1638;

function compile(work, arch) {
  const name = 'guard-' + arch;
  const key = 'Software\\AMDL-Guard-' + randomUUID();
  const source = `Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "AMDL architecture fixture"
OutFile "${name}.exe"
!include "LogicLib.nsh"
!include "${include}"
!define ${arch === 'arm64' ? 'APP_ARM64' : 'APP_64'} "fixture"
!define APP_EXECUTABLE_FILENAME "fixture.exe"
!define INSTALL_REGISTRY_KEY "${key}"
!define UNINSTALL_REGISTRY_KEY "${key}\\Uninstall"
!insertmacro customHeader
Function .onInit
  ReadEnvStr $R0 "AMDL_TEST_TARGET"
  \${If} $INSTDIR != $R0
    SetErrorLevel 99
    Quit
  \${EndIf}
FunctionEnd
Section
  ReadEnvStr $R0 "AMDL_TEST_LOCATION"
  ReadEnvStr $R1 "AMDL_TEST_UNINSTALL"
  Call amdlCheckRegistered
  SetErrorLevel ${pass}
SectionEnd
`;
  fs.writeFileSync(path.join(work, name + '.nsi'), '\uFEFF' + source);
  const result = spawnSync(path.join(nsis, 'Bin/makensis.exe'), ['/WX', '/V2', name + '.nsi'], {
    cwd:work, windowsHide:true, encoding:'utf8', env:{...process.env, NSISDIR:nsis}
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return path.join(work, name + '.exe');
}

function testGuard(work, arch, other) {
  const probe = compile(work, arch);
  function fixture(name, bytes) {
    const folder = path.join(work, arch + ' ' + name);
    fs.mkdirSync(folder);
    if (bytes) fs.writeFileSync(path.join(folder, 'fixture.exe'), bytes);
    return folder;
  }
  const empty = fixture('empty');
  const same = fixture('same', pe(PE_MACHINE[arch]));
  const opposite = fixture('opposite', pe(PE_MACHINE[other]));
  function check(expected, target, location = '', uninstall = '') {
    const result = spawnSync(probe, ['/S', '/D=' + target], {
      // NSIS requires /D= to be last and unquoted even for paths with spaces.
      cwd:work, windowsHide:true, windowsVerbatimArguments:true, timeout:15000,
      env:{...process.env, AMDL_TEST_TARGET:target, AMDL_TEST_LOCATION:location, AMDL_TEST_UNINSTALL:uninstall}
    });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, JSON.stringify({arch, target, location, uninstall}));
  }
  check(pass, empty);
  check(pass, same);
  check(pass, empty, same);
  check(blocked, opposite);
  check(blocked, opposite, same);
  check(blocked, empty, opposite);
  check(blocked, same, opposite);
  check(blocked, empty, empty);
  check(blocked, empty, '', 'orphaned');
  check(blocked, fixture('unsupported', pe(PE_MACHINE.x86)));
  check(blocked, fixture('truncated', pe(PE_MACHINE[arch]).subarray(0, 0x85)));
  for (const offset of [0, 0x3c, 0x80, 0x83]) {
    const broken = pe(PE_MACHINE[arch]);
    broken[offset] ^= 1;
    check(blocked, fixture('broken-' + offset, broken));
  }
  assert.deepEqual(fs.readFileSync(path.join(opposite, 'fixture.exe')), pe(PE_MACHINE[other]));
  console.log(arch + ' installer guard passed');
}

const work = fs.mkdtempSync(path.join(root, '.tmp-v2-native/guard-'));
try {
  testGuard(work, 'amd64', 'arm64');
  testGuard(work, 'arm64', 'amd64');
} finally {
  fs.rmSync(work, {recursive:true, force:true});
}
