'use strict';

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

// A stable install never prompts for a beta. Beta users also see newer stable releases.
function createUpdates(version, request = globalThis.fetch) {
  const local = parseVersion(version);
  if (!local) throw Error('native_version_invalid');
  const beta = Number.isFinite(local[3]);
  let pending, available;
  async function lookup() {
    available = null;
    const endpoint = 'https://api.github.com/repos/' + repository + '/releases';
    const response = await request(endpoint + (beta ? '?per_page=30' : '/latest'), {
      signal:AbortSignal.timeout(10000), redirect:'error', credentials:'omit',
      headers:{Accept:'application/vnd.github+json','User-Agent':'AppleMusicDownloader-Native'}
    });
    if (response.status === 429 || response.status === 403) throw Error('update_rate_limited');
    if (!response.ok) throw Error('update_unavailable');
    const body = await response.json();
    const releases = beta ? body : [body];
    if (!Array.isArray(releases)) throw Error('update_unavailable');
    let best;
    for (const release of releases) {
      if (release?.draft !== false || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) continue;
      const value = release.tag_name.slice(1);
      const parsed = parseVersion(value);
      if (!parsed || release.prerelease !== Number.isFinite(parsed[3]) || (!beta && release.prerelease)) continue;
      if (!best || newer(parsed,best.parsed)) best = {value,parsed};
    }
    if (!best) throw Error('update_unavailable');
    if (newer(best.parsed,local)) available = best.value;
    return available;
  }
  return {
    check() {
      pending ??= lookup().finally(() => { pending = null; });
      return pending;
    },
    // Never forward a renderer string or a URL from the release body to the OS.
    releasePage() {
      if (!available) throw Error('update_unavailable');
      return 'https://github.com/' + repository + '/releases/tag/v' + available;
    }
  };
}

module.exports = {createUpdates};
