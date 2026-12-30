'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { VERSION } = require('./native-version');
const { normalizeNativeArch } = require('./native-arch');
const { verifyPeMachine } = require('./native-pe');

function buildNativeService(options = {}) {
  const root = options.repositoryRoot || path.resolve(__dirname, '..');
  const arch = normalizeNativeArch(options.arch || process.env.AMDL_NATIVE_ARCH || process.arch);
  const output = path.join(root, 'electron', 'bin', 'amdl-service.exe');
  fs.mkdirSync(path.dirname(output), {recursive: true});
  const result = (options.runner || spawnSync)('go', [
    'build', '-mod=readonly', '-trimpath', '-buildvcs=false',
    '-ldflags=-s -w -buildid= -X github.com/Andrew05213/applemusic_downloader/internal/buildinfo.Version=' + VERSION,
    '-o', output, '.',
  ], {
    cwd: path.join(root, 'apple-music-downloader'), shell: false, stdio: 'inherit',
    env: { ...require('./native-build-environment').buildEnvironment(root), GOOS: 'windows', GOARCH: arch, CGO_ENABLED: '0' },
  });
  if (result.error || result.status !== 0) throw new Error('native_service_build_failed');
  verifyPeMachine(output, arch);
  return output;
}

if (require.main === module) {
  (async () => {
    const arch = normalizeNativeArch(process.env.AMDL_NATIVE_ARCH || process.arch);
    buildNativeService({arch});
    if (process.platform === 'win32') await require('./native-audio-tools').prepare({arch});
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = {buildNativeService};
