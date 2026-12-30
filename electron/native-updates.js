'use strict';

const {artifactSuffix} = require('./native-arch');
const repository = 'Andrew05213/applemusic-downloader-native';
const component = '(0|[1-9][0-9]{0,8})';
const pattern = new RegExp('^' + [component, component, component].join('[.]') + '(?:-beta[.]([1-9][0-9]{0,8}))?$');

function parseVersion(version) {
  const match = pattern.exec(version);
  if (!match) return null;
  const [,major,minor,patch,beta] = match;
  return [+major,+minor,+patch,beta ? +beta : Infinity];
}

function newer(candidate, current) {
  for (let i = 0; i < current.length; i++) {
    if (candidate[i] !== current[i]) return candidate[i] > current[i];
  }
  return false;
}

function hasAsset(assets, name) {
  return Array.isArray(assets) && assets.some(asset =>
    asset?.name === name && asset.state === 'uploaded' && Number.isSafeInteger(asset.size) && asset.size > 0);
}

// Use the installed Electron architecture even under x64 emulation on Windows ARM64.
function createUpdates(version, request = globalThis.fetch, arch = process.arch) {
  const local = parseVersion(version);
  if (!local) throw Error('native_version_invalid');
  const suffix = artifactSuffix(arch);
  const beta = Number.isFinite(local[3]);
  let pending, available;

  async function fetchReleases(route, signal) {
    const endpoint = 'https://api.github.com/repos/' + repository + '/releases';
    const response = await request(endpoint + route, {
      signal, redirect:'error', credentials:'omit',
      headers:{Accept:'application/vnd.github+json','User-Agent':'AppleMusicDownloader-Native'}
    });
    if (response.status === 429 || response.status === 403) throw Error('update_rate_limited');
    if (!response.ok) throw Error('update_unavailable');
    return response.json();
  }

  function candidate(release) {
    if (release?.draft !== false || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) return null;
    const value = release.tag_name.slice(1);
    const parsed = parseVersion(value);
    if (!parsed || release.prerelease !== Number.isFinite(parsed[3]) || (!beta && release.prerelease)) return null;
    const installer = 'AppleMusicDownloader-' + value + '-Setup' + suffix + '.exe';
    const complete = hasAsset(release.assets, installer) && hasAsset(release.assets, installer + '.sha256');
    return {value, parsed, installer, complete};
  }

  async function lookup() {
    available = null;
    const signal = AbortSignal.timeout(10000);
    // Keep the stable fast path. The latest tag may ship only the other architecture.
    if (!beta) {
      const latest = candidate(await fetchReleases('/latest', signal));
      if (!latest) throw Error('update_unavailable');
      if (!newer(latest.parsed, local)) return null;
      if (latest.complete) {
        available = latest;
        return latest.value;
      }
    }
    const releases = await fetchReleases('?per_page=30', signal);
    if (!Array.isArray(releases)) throw Error('update_unavailable');
    const candidates = releases.map(candidate).filter(Boolean);
    if (beta && !candidates.length) throw Error('update_unavailable');
    for (const item of candidates) {
      if (item.complete && newer(item.parsed, available?.parsed ?? local)) available = item;
    }
    return available?.value ?? null;
  }
  return {
    check() {
      pending ??= lookup().finally(() => { pending = null; });
      return pending;
    },
    installerName() { return available?.installer ?? null; },
    // Never forward a renderer string or a URL from the release body to the OS.
    releasePage() {
      if (!available) throw Error('update_unavailable');
      return 'https://github.com/' + repository + '/releases/tag/v' + available.value;
    }
  };
}

module.exports = {createUpdates};
