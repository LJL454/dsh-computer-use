/**
 * B12 的 JS 一半：把 UIA 文本按**来源**处理，并说明每个字段到底读了多少。
 *
 * 先把边界说清楚，因为这段话决定了这一层能做到什么：
 *
 *   * worker 的 `result.text` 已经是**字符串**——IPC、JSON 解码与字符串分配都已经发生过了。
 *     把一个大字符串切成流**不会**减少那次传输，它只减少"再复制一份完整 UTF-8 Buffer"。
 *   * 所以这里的收益分三层，各自记在不同的 `source` 上：
 *       - `string`：本来就小，直接走 head/tail 快路径（不加异步、不加流）；
 *       - `chunked_string`：已经是内存里的字符串，按**码点安全**的块喂给 `summarizeStream`，
 *         避免整份 Buffer；原字符串仍在内存里，IPC 没有减少；
 *       - `file`：受控 artifact 文件，按需读首尾，不 `readFile` 全文；
 *       - `stream`：真正的 Readable，有界扫描；顺序流取真尾部通常仍要读到 EOF。
 *   * 真正"不让 worker 把整篇文档发过来"需要原生分块协议，那是传输层的事，不是换一个 JS 函数。
 *     这里不把 `chunked_string` 说成"IPC 零拷贝"。
 *
 * 还有一条容易骗人的地方：`summarizeStream` 的扫描上限默认 256 MiB。对 UI 采样盲用它是错的——
 * 一旦提前停止，手上的"尾部"是**已扫描前缀的尾部**，不是文档尾部。所以这里把
 * `coverage: 'scanned_prefix'`、`scannedBytes` 与 `scanTruncated` 一起报出来，原总长未知就是 null。
 */
import { Readable, addAbortSignal } from 'node:stream';
import { summarizeStream, summarizeFile, summarizeText, DEFAULT_SCAN_BUDGET_BYTES } from './text-summary.mjs';

/** 文本来源。界面按它决定"这条摘要证明了什么"。 */
export const TEXT_SOURCE_KINDS = Object.freeze(['string', 'chunked_string', 'file', 'stream', 'unreadable']);

/** 字段读取顺序：先读最可能是用户现在关心的那两个，再读文档，最后读选中项。 */
export const DEFAULT_TEXT_PRIORITY = Object.freeze(['focused', 'selection', 'document', 'selected']);

/**
 * Split a string into UTF-8 chunks **without splitting a surrogate pair**.
 *
 * 这一步只负责 UTF-16 代理项边界；可见摘要的 grapheme 边界（组合符、ZWJ）由摘要器自己的
 * head/tail 规则处理。`units < 2` 是编程错误：一个单位切出来的块连代理项都放不下。
 * @param text - the existing string.
 * @param units - target chunk length in UTF-16 code units.
 */
export function* utf8Chunks(text, units = 4096) {
  if (!Number.isInteger(units) || units < 2) throw new RangeError('units must be >= 2');
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + units);
    const previous = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (end < text.length && previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
    yield Buffer.from(text.slice(start, end), 'utf8');
    start = end;
  }
}

/**
 * Wrap an existing string as a readable.
 *
 * 它明确不是"把传输变成流"：字符串已经在内存里了。它只是让摘要器可以按块处理，从而不再复制一份
 * 完整的 UTF-8 Buffer。
 * @param text - the existing string.
 * @param signal - optional abort signal (`addAbortSignal` destroys the stream on abort).
 */
export function streamExistingText(text, signal = null) {
  const stream = Readable.from(utf8Chunks(text), { objectMode: false, highWaterMark: 16 * 1024 });
  return signal === null ? stream : addAbortSignal(signal, stream);
}

/** A string that already fits the per-field budget: no stream, no async work. */
function fitsDirectly(text, maxBytes, maxChars) {
  if (text.length > maxChars) return false;
  // 只有可能超预算时才去量 UTF-8 字节：小字符串最贵的那一步不值得每次都做。
  return text.length * 4 <= maxBytes || summarizeText(text, { maxBytes, maxChars }).truncated !== true;
}

/**
 * Summarise one field, whatever its source is.
 *
 * @param input.value - the string (or a descriptor `{value,path,source}`).
 * @param input.maxBytes / input.maxChars - this field's share of the **shared** budget.
 * @param input.signal / input.remainingMs / input.scanBudgetBytes
 * @returns `{status, value, truncated, source, coverage, sizeKnown, scannedBytes, scanTruncated}`.
 */
async function summariseField({ value, maxBytes, maxChars, signal = null, remainingMs = null, scanBudgetBytes = DEFAULT_SCAN_BUDGET_BYTES, thresholdChars = 2048 } = {}) {
  const text = typeof value === 'string' ? value : (typeof value?.value === 'string' ? value.value : null);
  const path = typeof value?.path === 'string' ? value.path : (typeof value?.file === 'string' ? value.file : null);
  if (text === null && path === null) {
    return { status: String(value?.status ?? 'unavailable'), source: 'unreadable', coverage: null, sizeKnown: false, scannedBytes: 0, note: 'this field carries neither text nor a file this build may read' };
  }
  if (text !== null && (text.length <= thresholdChars && fitsDirectly(text, maxBytes, maxChars))) {
    // 快路径：小字符串不进流。
    const fitted = summarizeText(text, { maxBytes, maxChars });
    return {
      status: 'ok',
      value: fitted.text,
      ...(fitted.truncated === true ? { truncated: true } : {}),
      source: 'string',
      coverage: fitted.coverage,
      sizeKnown: true,
      scannedBytes: Buffer.byteLength(text, 'utf8'),
    };
  }
  // 只有**真的给了**剩余时间才检查：`Number(null)` 是 0，那会把"没告诉我预算"当成"预算已用光"。
  const hasRemaining = remainingMs !== null && remainingMs !== undefined;
  const left = hasRemaining ? (typeof remainingMs === 'function' ? Number(remainingMs()) : Number(remainingMs)) : Number.POSITIVE_INFINITY;
  if (Number.isFinite(left) && left <= 0) {
    return { status: 'unavailable', source: 'unreadable', coverage: null, sizeKnown: false, scannedBytes: 0, note: 'the call budget ran out before this field was read' };
  }
  /**
   * 把摘要重新收进**这道**预算。
   *
   * `summarizeStream` 的字符上限是软的（头/尾按字节裁，可能留下比 `maxChars` 更多的字符），
   * 而这张表的承诺是"共享的字节与字符预算"。所以最后再按字节+字符收一次；收过就仍然是截断。
   */
  const enforce = (text, truncated) => {
    if (typeof text !== 'string') return { text, truncated };
    if (text.length <= maxChars && Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated };
    const fitted = summarizeText(text, { maxBytes, maxChars });
    return { text: fitted.text, truncated: true };
  };
  if (path !== null) {
    const summary = await summarizeFile({ path, sizeBytes: null, maxBytes, maxChars, ...(signal === null ? {} : { signal }) });
    const bounded = enforce(summary.text, summary.truncated === true);
    return {
      status: 'ok',
      value: bounded.text,
      ...(bounded.truncated ? { truncated: true } : {}),
      source: 'file',
      coverage: summary.coverage,
      sizeKnown: summary.sizeKnown === true,
      scannedBytes: summary.scannedBytes ?? 0,
      ...(summary.scanTruncated === true ? { scanTruncated: true } : {}),
    };
  }
  const stream = streamExistingText(text, signal);
  try {
    const summary = await summarizeStream({
      stream,
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      maxBytes,
      maxChars,
      scanBudgetBytes,
    });
    const truncatedScan = summary.scanTruncated === true;
    const bounded = enforce(summary.text, summary.truncated === true);
    return {
      status: 'ok',
      value: bounded.text,
      ...(bounded.truncated ? { truncated: true } : {}),
      // 提前停止时，"尾部"只是已扫描前缀的尾部：这条覆盖必须改名，不能冒充文档尾。
      source: 'chunked_string',
      coverage: truncatedScan ? 'scanned_prefix' : summary.coverage,
      sizeKnown: summary.sizeKnown === true,
      scannedBytes: summary.scannedBytes ?? 0,
      ...(truncatedScan ? { scanTruncated: true } : {}),
    };
  } finally {
    // 读取结束/异常/取消都关流：一个忘了 destroy 的流会把 socket 留在那里。
    stream.destroy?.();
  }
}

/**
 * Summarise every text field of one UIA read, sharing **one** byte/char budget.
 *
 * 共享预算是对的：给四个字段各发一份 `maxBytes`，一次读的回复就能按字段数量膨胀；而"先读
 * focused/selection"意味着用户最关心的那两个不会因为文档很长而变成空。
 * @param raw - the worker's `text` block (`{target, focused, selection, document, selected}`).
 * @param options.maxBytes / options.maxChars - the whole block's budget.
 * @param options.signal - the public call's signal; an abort **throws**, it is not a field result.
 * @param options.remainingMs - remaining public budget (number or function).
 * @param options.priority - field order (default focused → selection → document → selected).
 * @param options.thresholdChars - strings at or below this length take the fast path.
 * @returns `{text, meta}` where `meta.fields` names what each field actually read.
 */
export async function summarizeUiTextFields(raw, {
  maxBytes = 64 * 1024,
  maxChars = 20_000,
  signal = null,
  remainingMs = null,
  priority = DEFAULT_TEXT_PRIORITY,
  thresholdChars = 2048,
  scanBudgetBytes = DEFAULT_SCAN_BUDGET_BYTES,
} = {}) {
  if (raw === null || typeof raw !== 'object') return { text: null, meta: { fields: [], cancelled: false } };
  const totalBytes = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const totalChars = Math.max(0, Math.floor(Number(maxChars) || 0));
  let bytesLeft = totalBytes;
  let charsLeft = totalChars;
  const text = { ...raw };
  const fields = [];
  let cancelled = false;
  for (const name of priority) {
    if (raw[name] === undefined || raw[name] === null) continue;
    if (signal?.aborted === true) {
      // 取消是**调用**的事件，不是一个字段的结论：向上抛，让 withTrace/门禁按取消处理。
      const error = new Error('[ABORTED] the call was cancelled while its text was being summarised');
      error.code = 'ABORTED';
      error.delivery = 'not_sent';
      throw error;
    }
    if (bytesLeft <= 0 || charsLeft <= 0) {
      // 预算用光：字段仍在，但明确说没读，而不是塞一个空字符串（"空"和"没读"是两件事）。
      text[name] = { status: 'unavailable', note: 'the shared text budget was spent by the fields read before this one' };
      fields.push({ name, source: 'unreadable', coverage: null, bytes: 0, chars: 0, skipped: 'BUDGET' });
      cancelled = true;
      continue;
    }
    const summary = await summariseField({
      value: raw[name],
      maxBytes: bytesLeft,
      maxChars: charsLeft,
      signal,
      remainingMs,
      thresholdChars,
      scanBudgetBytes,
    });
    const usedBytes = typeof summary.value === 'string' ? Buffer.byteLength(summary.value, 'utf8') : 0;
    const usedChars = typeof summary.value === 'string' ? summary.value.length : 0;
    // 一个**被截断**的字段已经把它那份预算花掉了：剩下的字段不该再从"它没返回的那部分"里拿时间。
    // 否则 `value: ''`（标记比预算还长时 headTail 的诚实结果）会让预算看起来没花过。
    const spentBytes = summary.truncated === true ? bytesLeft : usedBytes;
    const spentChars = summary.truncated === true ? charsLeft : usedChars;
    bytesLeft = Math.max(0, bytesLeft - spentBytes);
    charsLeft = Math.max(0, charsLeft - spentChars);
    text[name] = {
      ...(raw[name] !== null && typeof raw[name] === 'object' ? raw[name] : {}),
      ...summary,
      ...(summary.value === undefined ? {} : { value: summary.value }),
    };
    fields.push({
      name,
      source: summary.source,
      coverage: summary.coverage ?? null,
      bytes: usedBytes,
      chars: usedChars,
      truncated: summary.truncated === true,
      scannedBytes: summary.scannedBytes ?? 0,
      sizeKnown: summary.sizeKnown === true,
      ...(summary.scanTruncated === true ? { scanTruncated: true } : {}),
    });
  }
  return {
    text,
    meta: {
      fields,
      budget: { maxBytes: totalBytes, maxChars: totalChars, usedBytes: totalBytes - bytesLeft, usedChars: totalChars - charsLeft },
      cancelled,
      // 这张表说的是"每个字段从哪来、读了多少"，不是"整篇文档只有这么长"。
      note: 'coverage is per field: scanned_prefix means the scan stopped early and the tail is the end of the scanned prefix, not the end of the document',
    },
  };
}
