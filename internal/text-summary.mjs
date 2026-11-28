/**
 * Bounded head/tail summaries of text that is too big to hold（方案 P1-1 的"流式来源"一半）.
 *
 * `head-tail.mjs` already answers the question for a string: keep both ends, count the omission in
 * both units, never cut a surrogate pair. What it cannot do is *not load the file*: a 100 MB log
 * has to be read whole before it can be summarised, and its real UTF-8 size has to be known up
 * front.
 *
 * This module is the other half:
 *
 *   - **bounded by the answer, not by the input.** A file is streamed; a head buffer and a fixed
 *     tail ring are kept, and everything between them is counted and discarded. Peak memory is
 *     `head + tail + one chunk`, whatever the file weighs.
 *   - **decoded incrementally.** `StringDecoder` holds a partial UTF-8 sequence between chunks, so a
 *     four-byte emoji split across a read boundary is one character, not two replacement glyphs.
 *   - **honest about what it did not see.** If the scan budget runs out before the end of the file,
 *     the total size was **not** measured: `sizeKnown: false`, `originalBytes/omittedBytes: null`,
 *     `coverage: 'head_tail'`. A guessed total is worse than no total.
 *   - **the omission is addressable.** When the size is known, the receipt carries the byte range of
 *     the part that was left out, so a caller can fetch that range on purpose instead of paging by
 *     trial and error.
 *
 * The UIA `TextPattern` source the plan also asks for is **not** here: reading a document's start and
 * end through bounded `TextRange`s is a native (COM) job, and it belongs with the observer role that
 * can be stopped (R6). This module says so by refusing that source kind rather than pretending.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_MARKER, headTail, measureText } from './head-tail.mjs';

/** How much of a file this will ever decode. Past it, the summary says it stopped looking. */
// 100 MB 的第一版验收要能扫完：预算设为 256 MiB。它仍然是**有界**的，只是比典型文件大。
export const DEFAULT_SCAN_BUDGET_BYTES = 256 * 1024 * 1024;

/**
 * The longest suffix of `text` that fits in `byteBudget` UTF-8 bytes, cut on a code-point boundary.
 * @returns `{ suffix, bytes, chars }`.
 */
function tailByBytes(text, byteBudget) {
  const limit = Number.isFinite(Number(byteBudget)) ? Math.max(0, Math.floor(Number(byteBudget))) : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(limit)) return { suffix: text, bytes: measureText(text).bytes, chars: text.length };
  let bytes = 0;
  let index = text.length;
  while (index > 0) {
    let unitStart = index - 1;
    let codePoint = text.charCodeAt(unitStart);
    if (codePoint >= 0xdc00 && codePoint <= 0xdfff && unitStart > 0) {
      const high = text.charCodeAt(unitStart - 1);
      if (high >= 0xd800 && high <= 0xdbff) {
        unitStart -= 1;
        codePoint = text.codePointAt(unitStart);
      }
    }
    const size = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + size > limit) break;
    bytes += size;
    index = unitStart;
  }
  const suffix = text.slice(index);
  return { suffix, bytes, chars: suffix.length };
}

/** The longest prefix of `text` that fits in `byteBudget` UTF-8 bytes, cut on a code-point boundary. */
function headByBytes(text, byteBudget) {
  const limit = Number.isFinite(Number(byteBudget)) ? Math.max(0, Math.floor(Number(byteBudget))) : Number.POSITIVE_INFINITY;
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    const size = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + size > limit) break;
    bytes += size;
    index += codePoint > 0xffff ? 2 : 1;
  }
  const prefix = text.slice(0, index);
  return { prefix, bytes, chars: prefix.length };
}

/**
 * Summarise a string (delegates to `head-tail.mjs`; kept here so callers have one entry point).
 * @returns the same shape as `headTail`, plus `coverage: 'whole' | 'head_tail'`.
 */
export function summarizeText(text, options = {}) {
  const fitted = headTail(text, options);
  return { ...fitted, coverage: fitted.truncated === true ? 'head_tail' : 'whole', source: 'string' };
}

/**
 * Summarise a stream without keeping it.
 *
 * @param input.stream - a readable stream (already open).
 * @param input.sizeBytes - the total size when it is known up front (a `stat`), else null.
 * @param input.maxBytes - UTF-8 ceiling for the returned text, marker included.
 * @param input.maxChars - UTF-16 code-unit ceiling for the returned text.
 * @param input.headRatio - share of the content budget the head may use.
 * @param input.scanBudgetBytes - how much may be decoded before the totals become unknown.
 * @param input.onChunk - optional observer per chunk (tests use it to watch the read stay bounded).
 */
export async function summarizeStream({
  stream,
  sizeBytes = null,
  maxBytes = 2048,
  maxChars = Number.POSITIVE_INFINITY,
  headRatio = 0.5,
  scanBudgetBytes = DEFAULT_SCAN_BUDGET_BYTES,
  marker = DEFAULT_MARKER,
  onChunk = null,
} = {}) {
  const byteBudget = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const charBudget = Number.isFinite(Number(maxChars)) ? Math.max(0, Math.floor(Number(maxChars))) : Number.POSITIVE_INFINITY;
  const markerText = typeof marker === 'function' ? String(marker({ omittedChars: 0, omittedBytes: 0 }) ?? '') : '';
  const markerBytes = measureText(markerText).bytes;
  const markerChars = markerText.length;
  const roomBytes = Math.max(0, byteBudget - markerBytes);
  const roomChars = Math.max(0, charBudget - markerChars);
  const headBytes = Math.floor(roomBytes * Math.min(0.9, Math.max(0.1, Number(headRatio) || 0.5)));
  const headChars = Math.floor(roomChars * Math.min(0.9, Math.max(0.1, Number(headRatio) || 0.5)));
  const tailByteBudget = Math.max(0, roomBytes - headBytes);
  const tailCharBudget = Math.max(0, roomChars - headChars);
  const scanBudget = Math.max(1024, Math.floor(Number(scanBudgetBytes) || DEFAULT_SCAN_BUDGET_BYTES));

  const decoder = new StringDecoder('utf8');
  let head = '';
  let headDone = headBytes === 0 && headChars === 0;
  let tail = '';
  let rawBytes = 0;
  let chars = 0;
  let truncatedScan = false;

  const pushTail = (chunk) => {
    if (tailCharBudget === 0) return;
    tail += chunk;
    // Keep the ring bounded: trim from the front by code points until it fits the byte budget.
    if (tail.length > tailCharBudget * 2 || measureText(tail).bytes > tailByteBudget * 2) {
      tail = tailByBytes(tail, tailByteBudget).suffix;
    }
  };

  for await (const chunk of stream) {
    if (rawBytes >= scanBudget) { truncatedScan = true; break; }
    rawBytes += chunk.length;
    chars += 0; // counted per decoded piece below
    const text = decoder.write(chunk);
    chars += text.length;
    if (text === '') continue;
    if (!headDone) {
      head += text;
      const fitted = headByBytes(head, headBytes);
      if (fitted.bytes >= headBytes || head.length >= headChars || measureText(head).bytes >= headBytes) {
        head = fitted.prefix;
        headDone = true;
        // Whatever did not fit the head belongs to the middle, not to the tail ring.
        pushTail(text.slice(fitted.prefix.length));
      }
    } else {
      pushTail(text);
    }
    if (typeof onChunk === 'function') onChunk({ rawBytes, chars });
  }
  const flushed = decoder.end();
  if (flushed !== '') {
    chars += flushed.length;
    if (!headDone) {
      head = headByBytes(head + flushed, headBytes).prefix;
    } else {
      pushTail(flushed);
    }
  }

  const sizeKnown = truncatedScan !== true && sizeBytes !== null && sizeBytes !== undefined && sizeBytes !== ''
    && Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) >= 0;
  const totalBytes = sizeKnown ? Number(sizeBytes) : null;
  const totalChars = sizeKnown ? chars : null;

  // 整个输入比预算还小：原样返回，不造一个"省略了 0 字节"的标记。
  // `headDone === false` 才意味着"头都没填满"，也就是整段都在 head 里（tail 环从没收到东西）。
  if (headDone === false) {
    const wholeBytes = measureText(head).bytes;
    const wholeChars = head.length;
    if (wholeBytes <= byteBudget && wholeChars <= charBudget) {
      return {
        text: head,
        head: { chars: wholeChars, bytes: wholeBytes },
        tail: { chars: 0, bytes: 0 },
        marker: '',
        truncated: false,
        sizeKnown,
        coverage: 'whole',
        originalBytes: sizeKnown ? totalBytes ?? wholeBytes : null,
        originalChars: sizeKnown ? totalChars ?? wholeChars : null,
        omittedBytes: sizeKnown ? Math.max(0, (totalBytes ?? wholeBytes) - wholeBytes) : null,
        omittedChars: sizeKnown ? Math.max(0, (totalChars ?? wholeChars) - wholeChars) : null,
        returnedBytes: wholeBytes,
        returnedChars: wholeChars,
        scannedBytes: rawBytes,
        scanTruncated: truncatedScan,
        source: 'stream',
        range: null,
      };
    }
  }

  // 组装 head + marker + tail，并且**按真实标记长度**再收一次：标记里的两个数字会长大，预留的
  // 占位符算不准，抢出 16 字节就是"超预算"。这里最多重切两次，不再回读。
  let headBudgetNow = headBytes;
  let tailBudgetNow = tailByteBudget;
  let headFit = headByBytes(head, headBudgetNow);
  let tailFit = tailByBytes(tail, tailBudgetNow);
  let omittedBytes = sizeKnown ? Math.max(0, totalBytes - headFit.bytes - tailFit.bytes) : null;
  let omittedChars = sizeKnown ? Math.max(0, totalChars - headFit.chars - tailFit.chars) : null;
  let fittedMarker = typeof marker === 'function' ? String(marker({ omittedChars: omittedChars ?? 0, omittedBytes: omittedBytes ?? 0, sizeKnown }) ?? '') : '';
  for (let pass = 0; pass < 3; pass += 1) {
    const over = headFit.bytes + measureText(fittedMarker).bytes + tailFit.bytes - byteBudget;
    if (over <= 0) break;
    // 从尾巴那一侧收：头提供上下文，末尾标记往往才是最要紧的一行，各让一半但尾巴优先保住。
    const fromTail = Math.min(tailFit.bytes, Math.ceil(over / 2));
    const fromHead = Math.min(headFit.bytes, over - fromTail);
    headBudgetNow = Math.max(0, headBudgetNow - fromHead);
    tailBudgetNow = Math.max(0, tailBudgetNow - fromTail);
    headFit = headByBytes(head, headBudgetNow);
    tailFit = tailByBytes(tail, tailBudgetNow);
    omittedBytes = sizeKnown ? Math.max(0, totalBytes - headFit.bytes - tailFit.bytes) : null;
    omittedChars = sizeKnown ? Math.max(0, totalChars - headFit.chars - tailFit.chars) : null;
    fittedMarker = typeof marker === 'function' ? String(marker({ omittedChars: omittedChars ?? 0, omittedBytes: omittedBytes ?? 0, sizeKnown }) ?? '') : '';
  }
  const text = `${headFit.prefix}${fittedMarker}${tailFit.suffix}`;
  return {
    text,
    head: { chars: headFit.chars, bytes: headFit.bytes },
    tail: { chars: tailFit.chars, bytes: tailFit.bytes },
    marker: fittedMarker,
    truncated: omittedBytes === null ? true : omittedBytes > 0,
    sizeKnown,
    coverage: sizeKnown && omittedBytes === 0 ? 'whole' : 'head_tail',
    originalBytes: totalBytes,
    originalChars: totalChars,
    omittedBytes,
    omittedChars,
    returnedBytes: measureText(text).bytes,
    returnedChars: text.length,
    scannedBytes: rawBytes,
    scanTruncated: truncatedScan,
    source: 'stream',
    /** The byte range that was left out, so a caller can fetch exactly that. */
    range: sizeKnown && omittedBytes > 0
      ? { startByte: headFit.bytes, endByte: Number(sizeBytes) - tailFit.bytes, bytes: omittedBytes }
      : null,
  };
}

/**
 * Summarise a file. Unknown size (a pipe, a file that changed under us) is reported as unknown, not
 * guessed from the first chunk.
 *
 * @param input.path - file to read.
 * @returns `summarizeStream`'s shape plus `path` and `sizeBytes`.
 */
export async function summarizeFile({ path, ...options } = {}) {
  let sizeBytes = null;
  try {
    const info = await stat(path);
    sizeBytes = info.size;
  } catch {
    sizeBytes = null;
  }
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  try {
    const summary = await summarizeStream({ ...options, stream, sizeBytes });
    return { ...summary, path: String(path), sizeBytes };
  } finally {
    stream.destroy();
  }
}

/** Read one byte range of a file (the "fetch the omission on purpose" half). */
export async function readByteRange({ path, startByte = 0, maxBytes = 4096 } = {}) {
  const start = Math.max(0, Math.floor(Number(startByte) || 0));
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 4096));
  const stream = createReadStream(path, { start, end: start + limit - 1, highWaterMark: Math.min(64 * 1024, limit) });
  const decoder = new StringDecoder('utf8');
  let text = '';
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      text += decoder.write(chunk);
      if (bytes >= limit) break;
    }
    text += decoder.end();
  } finally {
    stream.destroy();
  }
  return { text, startByte: start, bytes, requestedBytes: limit };
}
