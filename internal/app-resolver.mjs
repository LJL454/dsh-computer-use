/**
 * One resolver for "which window does this call mean"（方案 P0-5 第 4–5 步）.
 *
 * Every entry point that can name a target — `computer_observe({app})`, the launch attribution, a
 * policy identity, an action step — must answer the same question the same way, and must **never
 * pick one of several**. The outcomes are explicit:
 *
 *   * `resolved` — exactly one window, with the basis that was used (`hwnd`, `app`, `app+title`);
 *   * `ambiguous` — several candidates; they are returned ranked by this plugin's own usage
 *     signals, and nothing is acted on;
 *   * `not_found` — nothing matches, including "the application is running but no window title
 *     contains what you asked for";
 *   * `inaccessible` — the window exists but its identity could not be read, so it cannot be
 *     matched reliably.
 *
 * Usage signals only order the candidates. They never turn an ambiguous match into a decision:
 * the acceptance rule is that automatic execution requires uniqueness, and a signal is a hint
 * about what the user probably meant, not evidence about what this window is.
 */

import { appIdentityFor, foldWindowsByApp } from './app-identity.mjs';

const windowOf = (row) => ({
  hwnd: Number(row.hwnd ?? 0),
  title: String(row.title ?? ''),
  process: String(row.process ?? ''),
  pid: Number(row.pid ?? 0),
  ...(String(row.image ?? '') === '' ? {} : { image: String(row.image) }),
  ...(String(row.startedAt ?? '') === '' ? {} : { startedAt: String(row.startedAt) }),
});

/**
 * Resolve one target to one window, or explain why it cannot.
 *
 * @param input.rows - the current window list (a fresh enumeration).
 * @param input.hwnd - a window handle, when the caller named one.
 * @param input.app - an application name, executable name or path fragment.
 * @param input.title - a window-title substring that narrows an application.
 * @param input.signals - the usage store (optional; only orders candidates).
 * @returns `{ status, window?, appKey?, basis?, matchedBy?, candidates, reason? }`.
 */
export function resolveAppTarget({ rows = [], hwnd = 0, app = '', title = '', signals = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const fold = foldWindowsByApp(list);
  const signalFor = (key) => {
    if (signals === null || signals === undefined || typeof signals.get !== 'function') return null;
    try { return signals.get(key); } catch { return null; }
  };
  const decorate = (entry) => {
    const signal = signalFor(entry.key);
    return {
      key: entry.key,
      label: entry.label,
      basis: entry.basis,
      ...(entry.image === '' ? {} : { image: entry.image }),
      windowCount: Number(entry.windowCount ?? 0),
      windows: (entry.processes ?? []).flatMap((process) => (process.windows ?? []).map(windowOf)),
      launchesByPlugin: Number(signal?.launchesByPlugin ?? 0),
      lastLaunchedByPluginAt: Number(signal?.lastLaunchedByPluginAt ?? 0),
      usesByPlugin: Number(signal?.usesByPlugin ?? 0),
      lastUsedAt: Number(signal?.lastUsedAt ?? 0),
    };
  };
  const ranked = (entries) => entries.map(decorate).sort((a, b) => (
    (b.lastUsedAt - a.lastUsedAt)
    || (b.lastLaunchedByPluginAt - a.lastLaunchedByPluginAt)
    || (b.windowCount - a.windowCount)
    || a.label.localeCompare(b.label)
  ));

  if (Number(hwnd) > 0) {
    const row = list.find((one) => Number(one.hwnd) === Number(hwnd));
    if (row === undefined) {
      return { status: 'not_found', reason: `no visible window has hwnd ${hwnd}; it may have closed since it was listed`, candidates: [] };
    }
    const identity = appIdentityFor(row);
    return {
      status: 'resolved',
      window: windowOf(row),
      appKey: identity.key,
      basis: identity.basis,
      matchedBy: 'hwnd',
      candidates: [],
      ...(identity.basis === 'unknown' ? { reason: identity.reason } : {}),
    };
  }

  const wanted = String(app ?? '').trim().toLowerCase();
  if (wanted === '') {
    return { status: 'not_found', reason: 'name a window handle, an application, or both an application and a title', candidates: ranked(fold.apps) };
  }
  const matches = fold.apps.filter((entry) => (
    entry.label.toLowerCase() === wanted
    || entry.label.toLowerCase().includes(wanted)
    || (entry.image !== '' && (entry.image === wanted || entry.image.endsWith(`\\${wanted}`) || entry.image.includes(wanted)))
    || (entry.basis === 'process' && entry.label.toLowerCase() === wanted)
  ));
  const candidates = ranked(matches);

  if (matches.length === 0) {
    // An unknown-identity window whose process name matches is *found but unreadable*, which is a
    // different answer from "not running": the caller can decide to pass an hwnd instead.
    const unknownMatches = fold.unknown.filter((entry) => String(entry.process ?? '').toLowerCase().includes(wanted));
    if (unknownMatches.length > 0) {
      return {
        status: 'inaccessible',
        reason: `a window of "${unknownMatches[0].process}" matches, but its application identity could not be read, so it cannot be matched reliably. Pass \`hwnd\` (${unknownMatches.map((one) => one.hwnd).join(', ')}) instead.`,
        candidates: unknownMatches.map((one) => ({ key: 'unknown', label: String(one.process ?? ''), basis: 'unknown', windowCount: 1, windows: [windowOf(one)], launchesByPlugin: 0, lastLaunchedByPluginAt: 0, usesByPlugin: 0, lastUsedAt: 0 })),
      };
    }
    return { status: 'not_found', reason: `no running application matches "${app}"`, candidates: candidates.length > 0 ? candidates : ranked(fold.apps).slice(0, 8) };
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', reason: `${matches.length} running applications match "${app}"; name one exactly (or pass an hwnd)`, candidates };
  }

  const only = matches[0];
  let windows = only.processes.flatMap((process) => process.windows ?? []);
  const wantedTitle = String(title ?? '').trim();
  if (wantedTitle !== '') {
    windows = windows.filter((one) => String(one.title ?? '').toLowerCase().includes(wantedTitle.toLowerCase()));
    if (windows.length === 0) {
      return {
        status: 'not_found',
        reason: `"${only.label}" is running, but no window title contains "${wantedTitle}"`,
        candidates,
      };
    }
  }
  if (windows.length > 1) {
    return {
      status: 'ambiguous',
      reason: `"${only.label}" has ${windows.length} windows${wantedTitle === '' ? '; pass `title` or `hwnd`' : ` matching "${wantedTitle}"`}`,
      candidates: [{ ...candidates[0], windows: windows.map(windowOf) }],
    };
  }
  return {
    status: 'resolved',
    window: windowOf(windows[0]),
    appKey: only.key,
    basis: only.basis,
    matchedBy: wantedTitle === '' ? 'app' : 'app+title',
    candidates,
    ...(only.unknownIdentity === true ? { reason: only.reason } : {}),
  };
}

/**
 * Check, immediately before dispatch, that the window is still the one that was chosen.
 *
 * A handle can be recycled: the application closes and another window is created with the same
 * hwnd. Comparing the process id (and the start time, when both sides know it) is what turns
 * "the handle still exists" into "it is still that window".
 *
 * @param input.target - the resolved window (`{hwnd, pid, startedAt}`).
 * @param input.rows - a fresh enumeration.
 * @returns `{ ok, row?, reason? }`.
 */
export function revalidateWindow({ target = {}, rows = [] } = {}) {
  const wanted = Number(target?.hwnd ?? 0);
  if (!(wanted > 0)) return { ok: false, code: 'WINDOW_GONE', reason: 'the target has no window handle' };
  const row = (Array.isArray(rows) ? rows : []).find((one) => Number(one.hwnd) === wanted);
  if (row === undefined) return { ok: false, code: 'WINDOW_GONE', reason: `hwnd ${wanted} is no longer in the window list; it may have closed` };
  const targetPid = Number(target?.pid ?? 0);
  if (targetPid > 0 && Number(row.pid) !== targetPid) {
    return { ok: false, code: 'WINDOW_REUSED', reason: `hwnd ${wanted} now belongs to process ${row.pid}, not ${targetPid} — the handle was reused` };
  }
  const targetStart = String(target?.startedAt ?? '');
  const rowStart = String(row.startedAt ?? '');
  if (targetStart !== '' && rowStart !== '' && targetStart !== rowStart) {
    return { ok: false, code: 'WINDOW_REUSED', reason: `hwnd ${wanted} is now a different process instance (started ${rowStart}, expected ${targetStart})` };
  }
  return { ok: true, row };
}
