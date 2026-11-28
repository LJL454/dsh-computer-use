/**
 * Image sizing and byte budgets, decided before the encoder does its work（方案 P0-2）.
 *
 * The problem this solves is not "make screenshots smaller". It is that a 4K screenshot is
 * expensive to move, expensive to read, and — past a certain size — not more legible than a 2048
 * pixel one, while a 900 pixel one cannot show an 8 pt label at all. So the goal is a *policy*:
 *
 *   high       economy by default: longest edge capped, then the byte ceiling enforced on **one
 *              sample** — the worker encodes the size/byte variants itself (S1), so the host does
 *              not have to take a second capture to fit a budget.
 *   original   no automatic downscale; only the safety ceiling (4× the byte budget) can force one
 *              reduction, because "original" is a promise about pixels, not about megabytes.
 *   legacy     exactly what shipped before: the caller's scale, nothing added. Kept so an
 *              existing deployment can migrate deliberately rather than be surprised.
 *
 * Two rules keep this honest, and both are the review's:
 *
 *   1. **Shrink the sample, do not re-capture it.** The correction belongs where the pixels and the
 *      encoder already are (native `ImageFiles.EncodeVariants`); a second capture can return a
 *      *different* screen, and then the picture and the receipt describe two different moments.
 *      A worker that predates S1 reports no `nativeEncoding`, and only then does the host fall back
 *      to capturing again at a smaller scale (bounded, so a pathological screen cannot loop).
 *   2. **Never upscale, never re-expand.** A scale above 1 makes a bigger file that shows nothing
 *      new, and a "correction" that grows the answer is not a correction.
 *
 * The projection contract is untouched: the capture's own envelope reports the real encoded size
 * and the effective scale, so a coordinate read off the delivered image still maps back to a
 * physical pixel. Nothing here changes what a coordinate means.
 */

/** The three modes. `high` is the default for new callers; `legacy` matches 1.50.1. */
export const DETAILS = Object.freeze(['high', 'original', 'legacy']);

/** Longest edge `high` aims for. 1440px balances small-text readability and multimodal TTFT/token cost. */
export const DEFAULT_MAX_EDGE = 1440;
/** Byte ceiling `high` aims for before it re-captures smaller. */
export const DEFAULT_MAX_BYTES = 750_000;
/** How many additional captures a budget may cost. Two is enough for 4K→2048→bytes. */
export const MAX_REENCODES = 2;

/** Normalise a caller's detail value; unknown values fall back rather than throw. */
export function normalizeDetail(value, fallback = 'legacy') {
  const text = String(value ?? '').trim().toLowerCase();
  if (DETAILS.includes(text)) return text;
  return DETAILS.includes(fallback) ? fallback : 'legacy';
}

/** Clamp a scale into the range the worker accepts. */
function clampScale(scale, fallback = 1) {
  const value = Number(scale);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(1, Math.max(0.05, value));
}

/**
 * The first attempt's scale.
 *
 * `high` starts at the caller's explicit scale when they gave one — an explicit scale is a
 * ceiling, never a floor — and trusts the capture to report its real size. That is deliberate: the
 * window's size is not known before the first capture, and guessing it from a stale enumeration
 * would make the first attempt wrong in a way nobody could see.
 *
 * @param input.detail - 'high' | 'original' | 'legacy'.
 * @param input.scale - the caller's explicit scale, if any.
 * @returns `{detail, scale, explicit, autoScale}`.
 */
export function planCapture({ detail = 'high', scale } = {}) {
  const mode = normalizeDetail(detail, 'high');
  const explicit = Number.isFinite(Number(scale)) && Number(scale) > 0;
  return {
    detail: mode,
    scale: explicit ? clampScale(scale) : 1,
    explicit,
    autoScale: mode === 'high',
  };
}

/**
 * Should this capture be taken again, smaller?
 *
 * @param input - what the last capture actually produced plus the policy in force.
 * @returns `{again, scale, reason}`; `again: false` always carries the reason it stopped.
 */
export function nextAttempt({
  detail = 'high',
  attempt = 0,
  scale = 1,
  sourceWidth = 0,
  sourceHeight = 0,
  imageWidth = 0,
  imageHeight = 0,
  bytes = 0,
  maxEdge = DEFAULT_MAX_EDGE,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  const mode = normalizeDetail(detail, 'high');
  const attempts = Math.max(0, Math.floor(Number(attempt) || 0));
  const edge = Number.isFinite(Number(maxEdge)) && Number(maxEdge) > 0 ? Number(maxEdge) : DEFAULT_MAX_EDGE;
  const budget = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_MAX_BYTES;
  const currentScale = clampScale(scale);
  const width = Number(imageWidth);
  const height = Number(imageHeight);
  if (mode === 'legacy') return { again: false, scale: currentScale, reason: 'legacy keeps the caller\'s scale and adds nothing' };
  if (attempts >= MAX_REENCODES) {
    return { again: false, scale: currentScale, reason: `the re-capture budget (${MAX_REENCODES}) is spent; raise max_bytes or lower the caller's scale` };
  }
  // 1. The longest edge. `high` enforces it; `original` never does.
  if (mode === 'high' && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    const longest = Math.max(width, height);
    if (longest > edge) {
      const factor = edge / longest;
      const next = clampScale(currentScale * factor);
      if (next < currentScale - 0.001) {
        return {
          again: true,
          scale: next,
          reason: `the delivered image was ${width}x${height}, longer than ${edge} px; re-capturing at ${Math.round(next * 100)}%`,
        };
      }
    }
  }
  // 2. The byte ceiling. `high` enforces it; `original` only when the safety cap is exceeded.
  const ceiling = mode === 'high' ? budget : budget * 4;
  const measured = Number(bytes);
  if (Number.isFinite(measured) && measured > ceiling) {
    if (mode === 'original' && measured > budget * 4) {
      // A single reduction, to the safety ceiling rather than to the economy one: original is a
      // promise about pixels, and this is the only case where it gives way.
      const factor = Math.sqrt((budget * 2) / measured);
      const next = clampScale(currentScale * Math.min(1, Math.max(0.25, factor)));
      if (next < currentScale - 0.001) {
        return { again: true, scale: next, reason: `${measured} bytes exceeded the safety cap (4× ${budget}); reducing to ${Math.round(next * 100)}%` };
      }
    }
    const factor = Math.sqrt(budget / measured);
    const next = clampScale(currentScale * Math.min(1, Math.max(0.2, factor)));
    if (next < currentScale - 0.001) {
      return { again: true, scale: next, reason: `${measured} bytes exceeded ${budget}; re-capturing at ${Math.round(next * 100)}%` };
    }
  }
  const source = Number.isFinite(Number(sourceWidth)) && Number(sourceWidth) > 0
    ? `${Math.round(Number(sourceWidth))}x${Math.round(Number(sourceHeight))}`
    : 'unknown';
  return { again: false, scale: currentScale, reason: `inside the budget (${Number.isFinite(measured) ? measured : 0} bytes, source ${source})` };
}

/**
 * What the worker's own encoder did with one sample (S1).
 *
 * The native reply carries `nativeEncoding` — one sample, N variants, X encodes, Y cache hits. This
 * turns it into the two things the receipt needs: how many extra attempts the *worker* made, and one
 * sentence that says it in the caller's terms. A reply without the field is an older worker: the
 * answer is `null`, and the caller keeps its re-capture loop.
 *
 * @param native - the `nativeEncoding` block from a capture reply, or undefined.
 * @returns `{attempts, reason, samples, encodes, cacheHits, variants}`, or null when there is no block.
 */
export function nativeEncodingReceipt(native) {
  if (native === null || native === undefined || typeof native !== 'object') return null;
  const variants = Array.isArray(native.variants) ? native.variants : [];
  const encodes = Number(native.encodes ?? 0);
  const cacheHits = Number(native.cacheHits ?? 0);
  const samples = Number(native.samples ?? 0);
  const sizes = variants
    .filter((one) => Number(one?.width) > 0 && Number(one?.height) > 0)
    .map((one) => `${Number(one.width)}x${Number(one.height)}${Number(one.bytes) > 0 ? `@${Number(one.bytes)}B` : ''}`);
  const attempts = Math.max(0, variants.length - 1);
  const worked = `the worker encoded ${variants.length} variant(s) from ${samples || 1} sample(s): ${encodes} encode(s), ${cacheHits} cache hit(s)`;
  return {
    attempts,
    samples: samples || 1,
    encodes,
    cacheHits,
    variants: variants.length,
    reason: sizes.length === 0 ? worked : `${worked} — ${sizes.join(', ')}`,
  };
}

/**
 * The receipt the tools publish next to the image, so a caller can see what the policy did.
 * @param input - the policy in force and what happened.
 * @returns the `imageBudget` value.
 */
export function budgetReceipt({ detail = 'high', attempts = 0, maxEdge = DEFAULT_MAX_EDGE, maxBytes = DEFAULT_MAX_BYTES, reasons = [], scale = 1 } = {}) {
  return {
    detail: normalizeDetail(detail, 'high'),
    attempts: Math.max(0, Math.floor(Number(attempts) || 0)),
    maxEdge: Number(maxEdge) || DEFAULT_MAX_EDGE,
    maxBytes: Number(maxBytes) || DEFAULT_MAX_BYTES,
    scale: clampScale(scale),
    autoScaled: Math.max(0, Math.floor(Number(attempts) || 0)) > 0,
    ...(Array.isArray(reasons) && reasons.length > 0 ? { reasons: reasons.map((reason) => String(reason).slice(0, 200)) } : {}),
  };
}
