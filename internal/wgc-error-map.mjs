/**
 * WGC failure vocabulary and the borderless decision（方案 P0-1 的判定层）.
 *
 * Two things native code cannot decide on its own:
 *
 *   * **what a failure means for the caller** — `WGC_WINDOW_NOT_CAPTURABLE` is final, `WGC_CLOSED_DURING_CAPTURE`
 *     is retryable, and telling them apart is what lets the host say "observe again" instead of "this window
 *     cannot be captured";
 *   * **whether the frame will carry the yellow border** — hiding it needs Windows 11 22H2 or newer and a
 *     session that allows it; when it is not available the frame is still correct, so the answer is
 *     "with-border, and here is why", never a refusal.
 *
 * The codes here are the ones the C# side actually throws; `wgc-error-map-test.mjs` parses the native sources
 * and fails if this table and those sources drift apart.
 */
export const WGC_FAILURE_MAP = {
  WGC_WINDOW_NOT_CAPTURABLE: { retryable: false, hint: 'this window cannot be captured by Windows Graphics Capture; retry with backend "gdi" (raise it first if it is covered)' },
  WGC_PROTECTED_CONTENT: { retryable: false, hint: 'the window is protected (DRM); no backend can read it - ask the user' },
  WGC_POOL_UNAVAILABLE: { retryable: true, hint: 'the frame pool could not be created for this size; re-observe the window and try once more' },
  WGC_SESSION_UNKNOWN: { retryable: false, hint: 'there is no open capture session for this window; open one before grabbing a frame' },
  WGC_CLOSED_DURING_CAPTURE: { retryable: true, hint: 'the window closed or the session ended mid-capture; re-observe before deciding anything' },
  WGC_DEVICE_UNAVAILABLE: { retryable: false, hint: 'no D3D11 device could be created on this machine; use backend "gdi" - WGC cannot run without one' },
  WGC_OS_TOO_OLD: { retryable: false, hint: 'this build of Windows predates Windows Graphics Capture (19041); use backend "gdi"' },
  WGC_PROJECTION_MISSING: { retryable: false, hint: 'this executable was compiled without the WinRT projection; use backend "gdi" or rebuild with Windows.winmd' },
  WGC_NOT_IMPLEMENTED: { retryable: false, hint: 'this build answers "not implemented" for a WGC entry point; use backend "gdi"' },
};

/** The borderless decision, as a value rather than an `if` buried in the capture code. */
export function decideBorderless({ osBuild = 0, allowsBorderless = true } = {}) {
  const build = Number(osBuild);
  if (!Number.isFinite(build) || build <= 0) {
    return { ok: false, code: 'WGC_BORDER_UNKNOWN_OS', borderless: false, reason: 'the OS build is unknown, so the border cannot be promised away' };
  }
  if (build < 22_621) {
    return { ok: true, code: 'WGC_BORDER_REQUIRED', borderless: false, reason: `build ${build} predates 22H2; the capture works and carries the yellow border` };
  }
  if (allowsBorderless !== true) {
    return { ok: true, code: 'WGC_BORDER_REQUIRED', borderless: false, reason: 'this session does not allow changing the border setting; the frame is still correct' };
  }
  return { ok: true, code: 'WGC_BORDER_HIDDEN', borderless: true, reason: `build ${build} supports borderless capture` };
}

/**
 * Which kind of "cannot capture this window" a message is.
 *
 * The worker separates them (`hwnd 0`, `hwnd N is not a window`, and a refused `CreateForWindow`), and the
 * caller's next move differs: a zero handle is a bug in the caller, a stale handle means re-observe, a refused
 * window means use another backend. Collapsing them into one string is what makes a retry loop look reasonable
 * when it is not.
 *
 * @returns `{kind, retryable, hint}` with kind one of `zero-handle` | `not-a-window` | `gone` | `refused` | `unknown`.
 */
export function classifyWindowRefusal(message) {
  const text = String(message ?? '');
  if (/hwnd 0\b/.test(text)) {
    return { kind: 'zero-handle', retryable: false, hint: 'a zero handle means the caller had no window; read the window list first' };
  }
  if (/is not a window/.test(text)) {
    return { kind: 'not-a-window', retryable: false, hint: 'the handle does not name a window any more; re-observe before using it' };
  }
  if (/WGC_WINDOW_GONE|no longer/.test(text)) {
    return { kind: 'gone', retryable: true, hint: 'the window closed during capture; re-observe and retry once' };
  }
  if (/WGC_WINDOW_NOT_CAPTURABLE/.test(text)) {
    return { kind: 'refused', retryable: false, hint: 'Windows refused to capture this window; use backend "gdi"' };
  }
  return { kind: 'unknown', retryable: false, hint: '' };
}

/**
 * What a specific HRESULT from `CreateForWindow` means, in words a caller can act on.
 *
 * E_NOINTERFACE only says the requested COM interface was unavailable. The wrong
 * riid in CreateForWindow produced exactly this failure on a working desktop.
 * Do not diagnose a missing compositor from an HRESULT alone.
 *
 * @param hresult - `0x80004002`, `-2147467262`, or the hex text taken from a refusal.
 * @returns `{code, retryable, hint}`; an unknown value comes back as `WGC_HRESULT_UNKNOWN` rather than guessed.
 */
export function explainWgcHresult(hresult) {
  let value = null;
  if (typeof hresult === 'number' && Number.isFinite(hresult)) value = hresult >>> 0;
  if (typeof hresult === 'string') {
    const match = hresult.match(/0x([0-9a-fA-F]{1,8})/);
    if (match !== null) value = Number.parseInt(match[1], 16) >>> 0;
  }
  if (value === null) return { code: 'WGC_HRESULT_UNKNOWN', retryable: false, hint: '' };
  switch (value) {
    case 0x80004002:
      return { code: 'WGC_HRESULT_NO_INTERFACE', retryable: false, hint: 'the requested COM interface is unavailable; verify the IGraphicsCaptureItem IID (79C3F95B-31F7-4EC2-A464-632EF5D30760) and WinRT interop before diagnosing the capture environment' };
    case 0x80070005:
      return { code: 'WGC_HRESULT_ACCESS_DENIED', retryable: false, hint: 'the window belongs to a higher integrity level or another session; ask the user instead of retrying' };
    case 0x80070057:
      return { code: 'WGC_HRESULT_INVALID_ARG', retryable: false, hint: 'the handle is not a capturable window; re-observe and use a handle from the window list' };
    case 0x887C0001:
      return { code: 'WGC_HRESULT_CLOSED', retryable: true, hint: 'the window closed while the item was being created; observe again' };
    default:
      return { code: 'WGC_HRESULT_UNKNOWN', retryable: false, hint: `Windows returned 0x${value.toString(16).toUpperCase()} creating the capture item` };
  }
}

/**
 * @returns `{known, retryable, hint}` — an unknown code is reported as unknown rather than defaulted to
 * "retryable", because retrying a permanent failure is how a loop gets written by accident.
 */
export function describeWgcFailure(code) {
  const key = String(code ?? '');
  const entry = WGC_FAILURE_MAP[key];
  if (entry === undefined) {
    return { known: false, retryable: false, hint: '', code: key };
  }
  return { known: true, retryable: entry.retryable === true, hint: entry.hint, code: key };
}
