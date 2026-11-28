/**
 * The public capture provider boundary（方案 P0-1 / K02）.
 *
 * Three things are separated here that used to be one word:
 *
 *   * **surface** — *what* is being observed (a window, its client area, a display, a region);
 *   * **provider** — *how* the pixels are obtained (`auto`, `printwindow`, `wgc`);
 *   * **backend** — what actually answered (`printwindow` or `wgc`), which is what a caller
 *     comparing pixels or debugging "why is this frame different" needs to know.
 *
 * The rules, once, here:
 *
 *   * an explicit provider is an **answer**, not a hint: `wgc` on a machine that cannot offer it is
 *     refused with a code. It is never quietly served by GDI — a caller measuring pixels would have
 *     no way to know the engine changed;
 *   * `auto` may fall back, but only **after** the validated PrintWindow path actually failed, and
 *     the fallback carries the original failure as `fallbackReason`;
 *   * geometry is either **known** or the frame is **display-only**. A capture whose size does not
 *     match the window rectangle it claims to be is not silently stretched onto that rectangle: a
 *     coordinate read off such an image would land somewhere else, and "clicked the wrong thing"
 *     is the failure this whole module exists to make impossible.
 *
 * This module is pure: it decides, and describes. The worker executes.
 */
import { CAPTURE_FAILURE_HINTS, CAPTURE_BACKENDS } from './capture-backend.mjs';

/** The public spelling. `printwindow` is the honest name for the GDI path: it is what it calls. */
export const PROVIDERS = ['auto', 'printwindow', 'wgc', 'dxgi'];

/** provider → the `capture-backend.mjs` vocabulary (`auto` stays `auto`: that module decides). */
export function backendRequestFor(provider) {
  if (provider === 'dxgi') return 'dxgi';
  if (provider === 'wgc') return 'wgc';
  if (provider === 'printwindow') return 'gdi';
  return 'auto';
}

/**
 * @param value - the raw `provider` argument.
 * @returns `{ ok: true, provider }` or `{ ok: false, code, message }`; no guess for an unknown word.
 */
export function normalizeProvider(value) {
  if (value === undefined || value === null || String(value).trim() === '') return { ok: true, provider: 'auto' };
  const text = String(value).trim().toLowerCase();
  if (PROVIDERS.includes(text)) return { ok: true, provider: text };
  return {
    ok: false,
    code: 'CAPTURE_BACKEND_UNKNOWN',
    message: `"${text}" is not a capture provider this build knows; it has ${PROVIDERS.join(', ')}. A provider says how the pixels are obtained, not what is being observed — use \`surface\`/\`window\` for that.`,
  };
}

/** The refusal a caller sees when the provider they named cannot answer. */
export function describeRefusal({ provider, code, reason }) {
  const which = provider === 'wgc' ? 'Windows Graphics Capture' : provider === 'dxgi' ? 'DXGI Desktop Duplication' : 'PrintWindow';
  const hint = CAPTURE_FAILURE_HINTS[code] ?? '';
  const why = String(reason ?? '').trim();
  return {
    code: code ?? 'CAPTURE_BACKEND_UNAVAILABLE',
    message: `[${code ?? 'CAPTURE_BACKEND_UNAVAILABLE'}] provider "${provider}" (${which}) cannot answer this request${why === '' ? '' : `: ${why}`}. No frame was produced and nothing fell back — asking for a provider by name means "these pixels or an error".${hint === '' ? '' : ` ${hint}`}`,
    hint,
  };
}

/**
 * Turn a native `WGC_*` failure into a public code plus the next step.
 *
 * The native strings look like `WGC_WINDOW_NOT_CAPTURABLE CreateForWindow 0x80004002`: the code is
 * the first token, the detail is the rest and is kept verbatim — a truncated HRESULT is a bug report
 * nobody can act on.
 */
export function classifyWgcFailure(errorText, stage = 'wgcgrab') {
  const text = String(errorText ?? '').trim();
  const match = text.match(/^(WGC_[A-Z_]+)\b\s*([^]*)$/);
  const code = match === null ? 'WGC_CAPTURE_FAILED' : match[1];
  const detail = match === null ? text : match[2].trim();
  return {
    code,
    stage,
    detail,
    hint: CAPTURE_FAILURE_HINTS[code] ?? '',
    message: `[${code}] Windows Graphics Capture refused at ${stage}${detail === '' ? '' : `: ${detail}`}`,
  };
}

/**
 * Is a WGC frame's mapping to the desktop known?
 *
 * WGC's `CreateForWindow` gives the window's own pixels. The projection from an image pixel to a
 * screen point is `rect.origin + imagePixel` **only when the captured size equals the window's
 * rectangle size**. When they differ — a DPI virtualisation, a border the capture does not include,
 * a resize mid-capture — the difference is real and unknown, so the answer is `known: false`, and
 * the frame must not be used for coordinate input.
 *
 * @param input.wgc - `{ width, height }` as the worker measured the capture.
 * @param input.windowRect - `{ x, y, width, height }` from the window enumeration, when it exists.
 * @param input.tolerance - how many pixels of difference still count as the same rectangle.
 */
export function resolveGeometry({ wgc = null, windowRect = null, tolerance = 0 } = {}) {
  const width = Number(wgc?.width ?? 0);
  const height = Number(wgc?.height ?? 0);
  if (!(width > 0 && height > 0)) {
    return { known: false, reason: 'the capture did not report a usable size, so there is nothing to map from' };
  }
  if (windowRect === null || windowRect === undefined) {
    return { known: false, reason: 'the window rectangle was not observed, so an image pixel has no known place on the desktop' };
  }
  const rect = {
    x: Number(windowRect.x ?? Number.NaN),
    y: Number(windowRect.y ?? Number.NaN),
    width: Number(windowRect.width ?? 0),
    height: Number(windowRect.height ?? 0),
  };
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)) {
    return { known: false, reason: 'the window rectangle has no origin, so a capture of it cannot be placed on the desktop' };
  }
  const slack = Math.max(0, Number(tolerance) || 0);
  if (Math.abs(rect.width - width) > slack || Math.abs(rect.height - height) > slack) {
    return {
      known: false,
      reason: `the capture is ${width}x${height} but the window rectangle is ${rect.width}x${rect.height}; the difference is real and unmapped, so this frame is for reading, not for coordinates`,
      mismatch: { capture: { width, height }, window: { width: rect.width, height: rect.height } },
    };
  }
  return {
    known: true,
    sourceRect: { x: rect.x, y: rect.y, width, height },
    reason: 'the captured size equals the window rectangle, so image pixel (px,py) is desktop point (x+px, y+py)',
  };
}

/**
 * The `capture` receipt block: how the pixels were obtained, and what is known about them.
 *
 * 方案 §八.3（WGC/DXGI 接入并发）：`reused`/`stale`/`policyAdjusted` 是**这一帧**的事实，不是调度层的
 * 猜测——它们只在为真时写入（回执保持瘦），且只描述"这张图是怎么来的"：
 *
 *   * `reused` —— 这次交付的是会话缓存里已有的那一帧，本次没有采样、没有编码；
 *   * `stale` —— 复用的那一帧已经比会话知道的最新源帧旧；
 *   * `policyAdjusted` —— 复用了一张编码策略与本次请求不同的旧图（尺寸不一定是这次要的）。
 *
 * 真实采样时刻仍然走已有的 `sampledAt`（复用不刷新它）。**不**把 worker 的 `frameTime` 塞进回执：它是
 * 系统相对时间，跨进程不可比。
 */
export function captureReceipt({
  providerRequested = 'auto',
  backend = 'printwindow',
  sourceKind = 'window',
  fallbackReason = null,
  geometry = null,
  contentSize = null,
  encodedSize = null,
  attachedSize = null,
  spanMs = null,
  sampledAt = null,
  producerGeneration = null,
  reused = false,
  stale = false,
  policyAdjusted = false,
  note = '',
} = {}) {
  const block = {
    providerRequested: PROVIDERS.includes(providerRequested) ? providerRequested : 'auto',
    backend: CAPTURE_BACKENDS.includes(backend === 'printwindow' ? 'gdi' : backend) ? backend : 'unknown',
    sourceKind,
    geometryKnown: geometry?.known === true,
    displayOnly: geometry?.known !== true,
  };
  if (fallbackReason !== null && fallbackReason !== undefined && String(fallbackReason) !== '') block.fallbackReason = String(fallbackReason);
  if (geometry?.known === true) block.sourceRect = { ...geometry.sourceRect };
  if (geometry !== null && geometry?.known !== true && typeof geometry.reason === 'string') block.geometryReason = geometry.reason;
  if (geometry?.mismatch !== undefined) block.sizeMismatch = { ...geometry.mismatch };
  if (contentSize !== null) block.contentSize = { width: Number(contentSize.width ?? 0), height: Number(contentSize.height ?? 0) };
  if (encodedSize !== null) block.encodedSize = { width: Number(encodedSize.width ?? 0), height: Number(encodedSize.height ?? 0) };
  if (attachedSize !== null) block.attachedSize = { width: Number(attachedSize.width ?? 0), height: Number(attachedSize.height ?? 0) };
  if (Number.isFinite(Number(spanMs))) block.spanMs = Math.max(0, Math.round(Number(spanMs)));
  if (typeof sampledAt === 'string' && sampledAt !== '') block.sampledAt = sampledAt;
  if (typeof producerGeneration === 'string' && producerGeneration !== '') block.producerGeneration = producerGeneration;
  // 只写真值：`false` 与"没问过"在这里读起来应该一样。
  if (reused === true) block.reused = true;
  if (stale === true) block.stale = true;
  if (policyAdjusted === true) block.policyAdjusted = true;
  if (note !== '') block.note = note;
  return block;
}

/** Whether a failure is worth one WGC attempt in `auto` mode. */
export function worthFallbackToWgc(code) {
  const text = String(code ?? '');
  if (text === '') return false;
  // A policy/grant/deadline refusal is not a capture problem: falling back would answer a different
  // question than the one that was asked.
  if (/^(TARGET_DENIED|CONFIRMATION_REQUIRED|ABORTED|CANCELLED|TURN_CLOSED|DEADLINE)/.test(text)) return false;
  return /^(WINDOW_|CAPTURE_|PRINTWINDOW_|GDI_|SCREEN_|DISPLAY_|REGION_)/.test(text)
    || /^(WINDOW_GONE|CAPTURE_TOO_LARGE|DISPLAY_UNKNOWN)$/.test(text);
}
