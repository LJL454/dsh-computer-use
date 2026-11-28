/**
 * Which capture backend answers a request（方案 P0-1 的契约层）.
 *
 * The plan puts a second backend (Windows Graphics Capture) beside the existing GDI one, and is
 * explicit about the three things that must not be left to taste:
 *
 *   * **an explicit request is an answer, not a hint** — asking for `wgc` on a machine that cannot
 *     provide it is refused with a code, not silently served by GDI (a caller comparing pixels needs
 *     to know which engine produced them);
 *   * **automatic selection may fall back, but must say so** — every fallback carries a reason, so
 *     "why does this frame look different" has one place to look;
 *   * **capabilities differ per backend** — a window covered by another window, a region, and
 *     protected content are not equally available, and the reply states which backend actually
 *     answered.
 *
 * This module decides; the native half executes. Everything unknown is refused.
 */
export const CAPTURE_BACKENDS = ['gdi', 'wgc', 'dxgi'];
export const CAPTURE_CODES = [
  'CAPTURE_OK',
  'CAPTURE_BACKEND_UNAVAILABLE',
  'CAPTURE_BACKEND_UNKNOWN',
  'CAPTURE_FULFILLED_BY_FALLBACK',
  'CAPTURE_OS_TOO_OLD',
];

/** What each backend can do, as the worker reports it. */
export const CAPTURE_CAPABILITIES = {
  dxgi: {region:true,coveredWindow:false,protectedContent:false,note:'DXGI desktop duplication; each output uses its own adapter'},
  gdi: { region: true, coveredWindow: false, protectedContent: false, note: 'BitBlt: reads the pixels the desktop shows, so a covered window can only be read when it is raised' },
  wgc: { region: false, coveredWindow: true, protectedContent: false, note: 'Windows.Graphics.Capture: reads the window itself, but neither a sub-rectangle nor DRM-protected content' },
};

const same = (left, right) => String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();

/**
 * @param options.requested - `'auto'` (default), `'gdi'` or `'wgc'`.
 * @param options.available - what the worker says it has: `['gdi']`, `['gdi','wgc']`, …
 * @param options.osBuild - Windows build number, when known (WGC needs 19041 or newer).
 * @param options.needsRegion - the request includes a sub-rectangle.
 * @param options.allowFallback - whether `auto` may settle for another backend (default true).
 */
export function selectCaptureBackend({ requested = 'auto', available = [], osBuild = null, needsRegion = false, allowFallback = true } = {}) {
  const list = (Array.isArray(available) ? available : [])
    .map((one) => String(one ?? '').toLowerCase())
    .filter((one) => CAPTURE_BACKENDS.includes(one));
  const wanted = String(requested ?? 'auto').toLowerCase();

  if (wanted !== 'auto' && !CAPTURE_BACKENDS.includes(wanted)) {
    return { ok: false, code: 'CAPTURE_BACKEND_UNKNOWN', backend: null, reason: `"${wanted}" is not a capture backend this build knows; it has ${CAPTURE_BACKENDS.join(' and ')}` };
  }

  const wgcUsable = list.includes('wgc') && (osBuild === null || Number(osBuild) >= 19_041) && needsRegion === false;
  const gdiUsable = list.includes('gdi');

  if (wanted === 'dxgi') {
    return list.includes('dxgi')
      ? { ok: true, code: 'CAPTURE_OK', backend: 'dxgi', capabilities: CAPTURE_CAPABILITIES.dxgi, fellBack: false }
      : { ok: false, code: 'CAPTURE_BACKEND_UNAVAILABLE', backend: null, reason: 'dxgi was requested but is unavailable' };
  }

  if (wanted === 'gdi') {
    if (gdiUsable) return { ok: true, code: 'CAPTURE_OK', backend: 'gdi', capabilities: CAPTURE_CAPABILITIES.gdi, fellBack: false };
    return { ok: false, code: 'CAPTURE_BACKEND_UNAVAILABLE', backend: null, reason: 'gdi was asked for and is not in the worker\'s list' };
  }

  if (wanted === 'wgc') {
    if (list.includes('wgc') && osBuild !== null && Number(osBuild) < 19_041) {
      return { ok: false, code: 'CAPTURE_OS_TOO_OLD', backend: null, reason: `Windows Graphics Capture needs build 19041 or newer; this machine reports ${Number(osBuild)}` };
    }
    if (wgcUsable) return { ok: true, code: 'CAPTURE_OK', backend: 'wgc', capabilities: CAPTURE_CAPABILITIES.wgc, fellBack: false };
    // 明确点名要 wgc 而拿不到：**不悄悄换成 gdi**，否则调用方比较像素时无从知道换了引擎。
    return { ok: false, code: 'CAPTURE_BACKEND_UNAVAILABLE', backend: null, reason: 'wgc was asked for and this machine cannot provide it (missing, too old, or the request needs a sub-rectangle)' };
  }

  // auto：优先能覆盖被遮挡窗口的 wgc；不行再退，并且**必须报告退让原因**。
  if (wgcUsable) return { ok: true, code: 'CAPTURE_OK', backend: 'wgc', capabilities: CAPTURE_CAPABILITIES.wgc, fellBack: false };
  if (gdiUsable && allowFallback) {
    const why = list.includes('wgc') === false ? 'the worker does not offer wgc' : (needsRegion ? 'a sub-rectangle is not available from wgc' : 'wgc is unavailable on this build');
    return { ok: true, code: 'CAPTURE_FULFILLED_BY_FALLBACK', backend: 'gdi', capabilities: CAPTURE_CAPABILITIES.gdi, fellBack: true, reason: why };
  }
  return { ok: false, code: 'CAPTURE_BACKEND_UNAVAILABLE', backend: null, reason: 'no capture backend is available for this request' };
}

/**
 * The failures the native half reports, and what a caller can do about each. Kept here so the worker
 * and the host agree on the words, and so a test can hold the list still.
 */
export const CAPTURE_FAILURE_HINTS = {
  WGC_PROTECTED_CONTENT: 'this window is protected (DRM); no backend can read it — capture the screen after raising it, or ask the user',
  WGC_WINDOW_NOT_CAPTURABLE: 'this window refuses Windows Graphics Capture; retry with backend "gdi" (a covered window will have to be raised first)',
  WGC_CLOSED_DURING_CAPTURE: 'the window closed while it was being captured; re-observe before deciding anything',
  GDI_OCCLUDED: 'the window is covered; raise it (computer_focus) or ask for backend "wgc"',
};
