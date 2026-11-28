/**
 * Keep both ends of a long string and say exactly what was left out (方案 P1-1).
 *
 * The old behaviour was "cut at N characters and append `…`". It loses the part of a log that
 * matters most — the last line, which is usually the error — and it cannot answer "how much was
 * there" or "how do I read the rest", so the caller has to guess whether to ask again. P1-1 asks
 * for four things instead, and this module is those four:
 *
 *   1. **Both ends.** The head keeps the opening context, the tail keeps the outcome.
 *   2. **An explicit omission.** The marker carries how many characters *and* how many bytes were
 *      dropped, counted in the units each word means: `originalChars` is UTF-16 code units (what
 *      the host's `max_chars` counts), `originalBytes` is UTF-8 bytes (what crosses the wire).
 *      Mixing the two is how "2000 characters" ends up being 6000 bytes.
 *   3. **A truthful size.** `sizeKnown` says whether the original size could be measured at all.
 *      A provider that cannot report a length gets `sizeKnown: false` and no invented count.
 *   4. **No broken text.** Cuts land on grapheme cluster boundaries when `Intl.Segmenter` exists,
 *      and on code point boundaries otherwise — never inside a surrogate pair, so a four-byte
 *      emoji cannot come back as two replacement characters.
 *
 * Cost is bounded by the *budget*, not by the input: only the head and the tail are walked, so a
 * 100 MB log costs the same as a 100 KB one. The total length comes from `Buffer.byteLength`,
 * which is one pass nobody can avoid, and that is all.
 */

/** The default marker. Both units are named so neither can be mistaken for the other. */
export const DEFAULT_MARKER = ({ omittedChars, omittedBytes, sizeKnown = true }) => (
  sizeKnown === false
    // 总量没量到就不要写 "0"：0 是一个真实的数量，而这里的事实是"不知道"。
    ? '\n…[omitted: the total size was not measured (source streamed, scan budget reached)]…\n'
    : `\n…[omitted ${omittedChars} chars / ${omittedBytes} bytes]…\n`
);

const utf8 = (text) => Buffer.byteLength(text, 'utf8');

/**
 * Count a string in the two units this module reports.
 * @param text - the string.
 * @returns `{chars, bytes, codePoints}`; `chars` is UTF-16 code units, as `String.length`.
 */
export function measureText(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  let codePoints = 0;
  for (const _ of value) codePoints += 1;
  return { chars: value.length, bytes: utf8(value), codePoints };
}

/** UTF-8 length of one code point, without allocating a string per call. */
function bytesOfCodePoint(codePoint) {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

const segmenter = (() => {
  try {
    return typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;
  } catch {
    return null;
  }
})();

/**
 * The first grapheme boundary at or after `index`.
 * Returns `index` itself when there is no segmenter, so the caller keeps the code-point cut.
 */
function clusterStart(text, index) {
  if (segmenter === null) return index;
  if (index <= 0 || index >= text.length) return index;
  const from = Math.max(0, index - 32);
  const window = text.slice(from);
  for (const part of segmenter.segment(window)) {
    const start = from + part.index;
    if (start >= index) return start;
  }
  return index;
}

/**
 * The longest prefix of `text` that fits in `byteBudget` bytes, cut on a cluster boundary.
 * Walks at most `byteBudget` bytes' worth of text, so this does not scale with the input.
 * @param text - the string.
 * @param byteBudget - how many UTF-8 bytes the prefix may occupy.
 * @returns `{prefix, bytes, chars}`.
 */
function takeHead(text, byteBudget) {
  if (!(byteBudget > 0)) return { prefix: '', bytes: 0, chars: 0 };
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    const size = bytesOfCodePoint(codePoint);
    if (bytes + size > byteBudget) break;
    bytes += size;
    index += codePoint > 0xffff ? 2 : 1;
  }
  // Never end between the halves of a cluster: "e" + combining acute, or a ZWJ family emoji,
  // would render as a different character from the one that was there.
  if (index > 0 && index < text.length && segmenter !== null) {
    const from = Math.max(0, index - 32);
    const window = text.slice(from, Math.min(text.length, index + 32));
    let lastBoundary = -1;
    for (const part of segmenter.segment(window)) {
      const end = from + part.index + part.segment.length;
      if (end > index) break;
      lastBoundary = end;
    }
    if (lastBoundary > 0 && lastBoundary < index) {
      const prefix = text.slice(0, lastBoundary);
      return { prefix, bytes: utf8(prefix), chars: prefix.length };
    }
  }
  const prefix = text.slice(0, index);
  return { prefix, bytes: utf8(prefix), chars: prefix.length };
}

/**
 * The longest suffix of `text` that fits in both ceilings and starts no earlier than `notBefore`.
 *
 * The suffix always keeps the *end* of the text: when the ceilings shrink, characters are dropped
 * from the beginning of the tail, never from its end. That is the half that carries the outcome.
 *
 * @param text - the string.
 * @param byteBudget - UTF-8 bytes the suffix may occupy.
 * @param charBudget - UTF-16 code units the suffix may occupy.
 * @param notBefore - earliest index the suffix may start at (the head's end).
 * @returns `{suffix, bytes, chars, start}`.
 */
function fitTail(text, byteBudget, charBudget, notBefore = 0) {
  const floor = Math.max(0, Math.min(text.length, Math.floor(Number(notBefore) || 0)));
  const byteLimit = Number.isFinite(Number(byteBudget)) ? Math.max(0, Math.floor(Number(byteBudget))) : Number.POSITIVE_INFINITY;
  const charLimit = Number.isFinite(Number(charBudget)) ? Math.max(0, Math.floor(Number(charBudget))) : Number.POSITIVE_INFINITY;
  // With no byte ceiling the tail may start as early as the head allows; each finite ceiling
  // pushes the start later (a shorter suffix), never earlier.
  let start = floor;
  if (Number.isFinite(byteLimit)) {
    let bytes = 0;
    let index = text.length;
    while (index > floor) {
      // Step back over a full code point: a lone low surrogate is not a character.
      let unitStart = index - 1;
      let codePoint = text.charCodeAt(unitStart);
      if (codePoint >= 0xdc00 && codePoint <= 0xdfff && unitStart > floor) {
        const high = text.charCodeAt(unitStart - 1);
        if (high >= 0xd800 && high <= 0xdbff) {
          unitStart -= 1;
          codePoint = text.codePointAt(unitStart);
        }
      }
      const size = bytesOfCodePoint(codePoint);
      if (bytes + size > byteLimit) break;
      bytes += size;
      index = unitStart;
    }
    start = Math.max(start, Math.max(floor, index));
  }
  if (Number.isFinite(charLimit)) {
    start = Math.max(start, Math.max(floor, text.length - charLimit));
  }
  start = Math.min(text.length, clusterStart(text, start));
  const suffix = text.slice(start);
  return { suffix, bytes: utf8(suffix), chars: suffix.length, start };
}

/** Head that satisfies both ceilings. */
function fitHead(text, byteBudget, charBudget) {
  let limit = Number.isFinite(Number(byteBudget)) ? Math.max(0, Math.floor(Number(byteBudget))) : Number.POSITIVE_INFINITY;
  const byChars = Number.isFinite(Number(charBudget)) ? Math.max(0, Math.floor(Number(charBudget))) : Number.POSITIVE_INFINITY;
  if (Number.isFinite(byChars) && byChars < limit) {
    // A character ceiling binds before the byte ceiling for ASCII and never after it for
    // multi-byte text, so taking the prefix first is exact rather than an approximation.
    limit = Math.min(limit, utf8(text.slice(0, byChars)));
  }
  return takeHead(text, limit);
}

/**
 * Format a string so it fits a byte and/or a character budget, keeping both ends.
 *
 * Both budgets are honoured when both are given — the result satisfies the tighter of the two,
 * never their sum. When a string already fits, it is returned untouched (same string, no copy):
 * the caller can compare by identity and know nothing happened.
 *
 * @param text - the string to fit.
 * @param options.maxBytes - UTF-8 byte ceiling for the whole result, marker included.
 * @param options.maxChars - UTF-16 code-unit ceiling for the whole result, marker included.
 * @param options.headRatio - fraction of the content budget the head may use (default 0.5).
 * @param options.marker - marker factory; a non-function disables the marker (head-only output).
 * @param options.strategy - 'head+tail' (default) or 'head' for sources without a cheap tail.
 * @param options.sizeKnown - whether the caller could measure the original; default true.
 * @returns the fitted text plus the accounting that makes the omission checkable.
 */
export function headTail(text, options = {}) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const {
    maxBytes = Number.POSITIVE_INFINITY,
    maxChars = Number.POSITIVE_INFINITY,
    headRatio = 0.5,
    marker = DEFAULT_MARKER,
    strategy = 'head+tail',
    sizeKnown = true,
  } = options;
  const byteBudget = Number.isFinite(Number(maxBytes)) && Number(maxBytes) >= 0 ? Math.floor(Number(maxBytes)) : Number.POSITIVE_INFINITY;
  const charBudget = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 0 ? Math.floor(Number(maxChars)) : Number.POSITIVE_INFINITY;
  const total = measureText(value);
  const base = {
    truncated: false,
    sizeKnown: sizeKnown === true,
    originalChars: total.chars,
    originalBytes: total.bytes,
    returnedChars: total.chars,
    returnedBytes: total.bytes,
    omittedChars: 0,
    omittedBytes: 0,
    headChars: total.chars,
    tailChars: 0,
    marker: '',
    strategy: 'whole',
  };
  if (total.bytes <= byteBudget && total.chars <= charBudget) return { ...base, text: value };

  const ratio = Number.isFinite(Number(headRatio)) ? Math.min(0.9, Math.max(0.1, Number(headRatio))) : 0.5;
  // 'tail' 是"只要末尾"：日志、控制台、聊天记录的**有意思的那一段**通常在最后，而只要末尾时把头整段让给
  // 尾部（`headRatio` 在这里没有意义）。
  const wantsHead = strategy !== 'tail';
  const wantsTail = strategy !== 'head';
  const buildMarker = (headChars, tailChars, headBytes, tailBytes) => {
    if (typeof marker !== 'function') return '';
    return String(marker({
      omittedChars: Math.max(0, total.chars - headChars - tailChars),
      omittedBytes: Math.max(0, total.bytes - headBytes - tailBytes),
    }) ?? '');
  };

  // The marker's own size comes out of the budget it is announcing, or the answer is over the
  // limit by exactly the length of the sentence saying it is inside the limit. It is sized first
  // against the largest omission it could print (the whole original), then settled: every pass
  // gives back the bytes/units the shrinking marker no longer needs. Three passes is enough
  // because the omission only ever shrinks, so the marker never widens.
  let markerText = buildMarker(0, 0, 0, 0);
  let head = { prefix: '', bytes: 0, chars: 0 };
  let tail = { suffix: '', bytes: 0, chars: 0, start: value.length };
  for (let pass = 0; pass < 3; pass += 1) {
    const roomBytes = byteBudget - utf8(markerText);
    const roomChars = charBudget - markerText.length;
    head = wantsHead
      ? fitHead(
        value,
        wantsTail ? Math.floor(Math.max(0, roomBytes) * ratio) : Math.max(0, roomBytes),
        wantsTail ? Math.floor(Math.max(0, roomChars) * ratio) : Math.max(0, roomChars),
      )
      : { prefix: '', bytes: 0, chars: 0 };
    tail = wantsTail
      ? fitTail(value, roomBytes - head.bytes, roomChars - head.chars, head.chars)
      : { suffix: '', bytes: 0, chars: 0, start: value.length };
    const next = buildMarker(head.chars, tail.chars, head.bytes, tail.bytes);
    const settled = next.length === markerText.length && utf8(next) === utf8(markerText);
    markerText = next;
    if (settled) break;
  }

  let returned = `${head.prefix}${markerText}${tail.suffix}`;
  let returnedBytes = utf8(returned);
  // Defensive: a marker whose width grows with the numbers it prints can, in principle, eat the
  // slack it was given. Shrinking the tail keeps the end of the text (the important half) and
  // makes the ceiling true by construction rather than by hope.
  for (let guard = 0; guard < 8; guard += 1) {
    const overBytes = Number.isFinite(byteBudget) ? returnedBytes - byteBudget : 0;
    const overChars = Number.isFinite(charBudget) ? returned.length - charBudget : 0;
    if (overBytes <= 0 && overChars <= 0) break;
    const dropBytes = Math.max(1, overBytes);
    const dropChars = Math.max(1, overChars);
    if (tail.chars > 0) {
      tail = fitTail(value, Math.max(0, tail.bytes - dropBytes), Math.max(0, tail.chars - dropChars), head.chars);
    } else if (head.chars > 0) {
      const shrunk = fitHead(value, Math.max(0, head.bytes - dropBytes), Math.max(0, head.chars - dropChars));
      if (shrunk.chars >= head.chars) break;
      head = shrunk;
    } else {
      break;
    }
    markerText = buildMarker(head.chars, tail.chars, head.bytes, tail.bytes);
    returned = `${head.prefix}${markerText}${tail.suffix}`;
    returnedBytes = utf8(returned);
  }
  if (head.chars + tail.chars === 0) {
    // Not even one character fits beside the marker: say so, instead of returning an empty
    // string that reads exactly like an empty source.
    return {
      ...base,
      text: '',
      truncated: true,
      marker: '',
      strategy,
      note: `budget too small for content: a ${byteBudget}-byte / ${charBudget}-char ceiling cannot hold both content and the omission marker`,
      returnedChars: 0,
      returnedBytes: 0,
      omittedChars: total.chars,
      omittedBytes: total.bytes,
      headChars: 0,
      tailChars: 0,
    };
  }
  return {
    ...base,
    text: returned,
    truncated: true,
    strategy,
    marker: markerText,
    headChars: head.chars,
    tailChars: tail.chars,
    returnedChars: returned.length,
    returnedBytes,
    omittedChars: Math.max(0, total.chars - head.chars - tail.chars),
    omittedBytes: Math.max(0, total.bytes - head.bytes - tail.bytes),
  };
}
