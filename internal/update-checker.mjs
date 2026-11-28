import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareVersions, parseVersion, satisfies } from './preflight.mjs';

export const MARKET_INDEX_URL = 'https://ljl454.github.io/dsh-computer-use/index.json';
const releasesUrl = 'https://github.com/LJL454/dsh-computer-use/releases/tag/';
const releaseApi = 'https://api.github.com/repos/LJL454/dsh-computer-use/releases/latest';
const defaults = { autoCheck: true, intervalHours: 6, dismissedVersion: '' };
const hour = 3_600_000;
const versionFormat = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function semanticVersion(value) {
  if (typeof value !== 'string' || !versionFormat.test(value)) return null;
  const version = parseVersion(value);
  return version.prerelease.some(part => /^0[0-9]+$/.test(part)) ? null : version;
}

function checkPreferences(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.keys(patch).some(key => !Object.hasOwn(defaults, key)) ||
      (Object.hasOwn(patch, 'autoCheck') && typeof patch.autoCheck !== 'boolean') ||
      (Object.hasOwn(patch, 'intervalHours') && (!Number.isInteger(patch.intervalHours) || patch.intervalHours < 1 || patch.intervalHours > 168)) ||
      (Object.hasOwn(patch, 'dismissedVersion') && typeof patch.dismissedVersion !== 'string')) {
    throw new TypeError('无效的更新偏好');
  }
  return patch;
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { return null; }
}

async function saveJson(directory, name, data) {
  const path = join(directory, name);
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(temp, JSON.stringify(data) + '\n');
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export function createUpdateChecker({ directory, packageFile, name, runningVersion, hostVersion, fetchImpl = fetch }) {
  let preferences = defaults;
  let installedVersion = runningVersion;
  let status = {};
  let marketCache = null;
  let busy;
  let writes = Promise.resolve();
  let timer;
  const lifecycle = new AbortController();
  const running = semanticVersion(runningVersion);
  const ready = Promise.all([
    readJson(join(directory, 'update-preferences.json')),
    readJson(join(directory, 'update-status.json')),
  ]).then(([savedPreferences, saved]) => {
    try { preferences = { ...defaults, ...checkPreferences(savedPreferences) }; } catch { /* Defaults. */ }
    if (saved && semanticVersion(saved.latestVersion)) {
      const { market, ...cached } = saved;
      status = cached;
      if (market?.etag && semanticVersion(market.release?.latestVersion)) marketCache = market;
    }
  });

  function snapshot() {
    const restartRequired = installedVersion !== runningVersion;
    const latest = semanticVersion(status.latestVersion);
    return { status: {
      checkedAt: status.checkedAt ?? null,
      source: status.source ?? null,
      runningVersion,
      installedVersion,
      latestVersion: status.latestVersion ?? null,
      latestCommit: status.latestCommit ?? null,
      publishedAt: status.publishedAt ?? null,
      releaseUrl: latest ? releasesUrl + 'v' + status.latestVersion : null,
      releaseNotesSummary: status.releaseNotesSummary ?? '',
      compatibleWithDsh: status.range && hostVersion ? satisfies(hostVersion, status.range) : null,
      hasUpdate: status.error || !latest || !running ? null : !restartRequired && compareVersions(latest, running) > 0,
      restartRequired,
      error: status.error ?? '',
    }, preferences };
  }

  async function refreshInstalledVersion() {
    const manifest = await readJson(packageFile);
    if (semanticVersion(manifest?.version)) installedVersion = manifest.version;
  }

  const stable = value => {
    const version = semanticVersion(value);
    return version && !version.prerelease.length && version.major >= 3 ? version : null;
  };

  async function getJson(url, headers) {
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(8000)]);
    try {
      const response = await fetchImpl(url, { headers, signal });
      if (response.status === 304) return { unchanged: true };
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { data: await response.json(), etag: response.headers.get('etag') };
    } catch (error) {
      if (signal.reason?.name === 'TimeoutError') throw new Error('请求超时');
      throw error;
    }
  }

  async function marketRelease() {
    const headers = marketCache ? { 'if-none-match': marketCache.etag } : {};
    const { unchanged, data, etag } = await getJson(MARKET_INDEX_URL, headers);
    if (unchanged && marketCache) return marketCache.release;
    const plugin = data?.format === 1 && Array.isArray(data.plugins) && data.plugins.find(entry => entry?.name === name);
    let newest;
    let parsedNewest;
    for (const item of Array.isArray(plugin?.versions) ? plugin.versions : []) {
      const parsed = stable(item?.version);
      if (!parsed || !/^[0-9a-f]{40}$/.test(item.source?.commit) ||
          !Number.isInteger(item.publishTimestamp) || item.publishTimestamp <= 0 ||
          typeof item.engines?.dsh !== 'string' || !item.engines.dsh) continue;
      if (!parsedNewest || compareVersions(parsed, parsedNewest) > 0) {
        newest = item;
        parsedNewest = parsed;
      }
    }
    if (!newest) throw new Error('市场源尚无可用正式版');
    const release = {
      source: 'market-index', latestVersion: newest.version, latestCommit: newest.source.commit,
      publishedAt: newest.publishTimestamp * 1000, range: newest.engines.dsh,
      releaseNotesSummary: status.latestVersion === newest.version ? status.releaseNotesSummary : '',
    };
    marketCache = etag ? { etag, release } : null;
    return release;
  }

  async function githubRelease() {
    const { data } = await getJson(releaseApi, { accept: 'application/vnd.github+json' });
    const version = typeof data?.tag_name === 'string' && data.tag_name.startsWith('v') ? data.tag_name.slice(1) : '';
    if (data?.draft !== false || data?.prerelease !== false || !stable(version)) {
      throw new Error('尚无可用正式版');
    }
    return {
      source: 'github-releases', latestVersion: version, publishedAt: Date.parse(data.published_at) || null,
      releaseNotesSummary: typeof data.body === 'string' ? data.body.slice(0, 300) : '',
    };
  }

  function schedule(delayMs) {
    clearTimeout(timer);
    if (lifecycle.signal.aborted || !preferences.autoCheck) return;
    timer = setTimeout(async () => {
      await ready;
      if (!preferences.autoCheck || lifecycle.signal.aborted) return;
      const interval = hour * preferences.intervalHours;
      const remaining = status.runningVersion === runningVersion && !status.error
        ? status.checkedAt + interval - Date.now() : 0;
      if (remaining > 0) schedule(remaining);
      else {
        await check();
        schedule(hour * preferences.intervalHours);
      }
    }, delayMs);
    timer.unref?.();
  }

  function check() {
    if (busy) return busy;
    busy = (async () => {
      await ready;
      if (lifecycle.signal.aborted) return snapshot();
      const onDisk = refreshInstalledVersion();
      let result;
      try {
        result = await marketRelease();
      } catch (marketError) {
        if (lifecycle.signal.aborted) return snapshot();
        try {
          result = await githubRelease();
        } catch (githubError) {
          result = { ...status, error: `市场源 ${marketError.message}。GitHub ${githubError.message}。` };
        }
      }
      await onDisk;
      if (lifecycle.signal.aborted) return snapshot();
      status = { ...result, checkedAt: Date.now(), runningVersion };
      await saveJson(directory, 'update-status.json', { ...status, market: marketCache }).catch(() => {});
      return snapshot();
    })().finally(() => { busy = undefined; });
    return busy;
  }

  async function getStatus() {
    await Promise.all([ready, refreshInstalledVersion()]);
    return snapshot();
  }

  async function setPreferences(patch) {
    checkPreferences(patch);
    const save = writes.then(async () => {
      await ready;
      const next = { ...preferences, ...patch };
      const scheduleChanged = next.autoCheck !== preferences.autoCheck || next.intervalHours !== preferences.intervalHours;
      await saveJson(directory, 'update-preferences.json', next);
      preferences = next;
      if (scheduleChanged) schedule(30_000);
      return snapshot();
    });
    writes = save.catch(() => {});
    return save;
  }

  function summary() {
    const { hasUpdate, latestVersion, restartRequired, checkedAt } = snapshot().status;
    return { hasUpdate, latestVersion, restartRequired, checkedAt };
  }

  schedule(30_000);
  return { getStatus, check, setPreferences, summary, dispose() {
    clearTimeout(timer);
    lifecycle.abort();
  } };
}
