/**
 * The receipt budget for a batch (方案 P1-9 第 5 步).
 *
 * A batch of up to 50 steps produces a receipt that has to answer, afterwards, "what ran, what
 * failed, what was never reached". That part cannot be shortened: dropping it would mean the
 * caller cannot tell a step that never ran from one that failed, and might repeat a write that
 * already happened.
 *
 * So the budget works in two halves:
 *
 *   1. **Before dispatch**: the mandatory part is estimated from the steps alone. If the caller's
 *      budget cannot hold it, the call is refused *before anything on the desktop is touched*.
 *      Refusing afterwards, or trimming the receipt, would leave side effects nobody can account
 *      for.
 *   2. **After the batch**: the optional detail (long `performed` lines, evidence notes) is what
 *      gives way. Those lines move into an artifact the caller can actually read, and the receipt
 *      keeps a reference plus how much was moved — never a silent truncation.
 *
 * Numbers are UTF-8 bytes, because that is what the model pays for and what the host sends.
 */

import { measureText } from './head-tail.mjs';

/** The per-step part of the mandatory receipt: index, action, state, separators. */
const STEP_BASE_BYTES = 48;
/** The head fields that must survive: count, failedAt, outcome and their keys. */
const HEAD_BASE_BYTES = 160;
/** A `performed` line is kept inline up to this size; longer lines move to the artifact. */
export const INLINE_LINE_BYTES = 512;

/**
 * The smallest receipt this batch must be able to carry.
 * @param steps - the steps as the caller sent them.
 * @returns `{ minimumBytes, minimumChars, steps }`.
 */
export function estimateBatchReceipt(steps) {
  const count = Array.isArray(steps) ? steps.length : 0;
  const minimumBytes = HEAD_BASE_BYTES + count * STEP_BASE_BYTES;
  return {
    steps: count,
    minimumBytes,
    // Characters are what most callers set; a byte estimate is the safe direction (UTF-8 never
    // takes fewer bytes than characters for the scripts this plugin sees).
    minimumChars: minimumBytes,
  };
}

/**
 * Decide whether a caller's budget can hold the mandatory receipt.
 *
 * @param input.steps - the steps.
 * @param input.maxChars - the caller's budget, or undefined for "no budget".
 * @returns `{ ok, minimumChars, minimumBytes, reason }`.
 */
export function planReceiptBudget({ steps = [], maxChars } = {}) {
  const estimate = estimateBatchReceipt(steps);
  if (maxChars === undefined || maxChars === null || maxChars === '') {
    return { ok: true, ...estimate, reason: '' };
  }
  const budget = Number(maxChars);
  if (!Number.isFinite(budget) || budget <= 0) {
    return { ok: false, ...estimate, reason: '`max_chars` must be a positive number of characters' };
  }
  if (budget < estimate.minimumChars) {
    return {
      ok: false,
      ...estimate,
      reason: `a ${estimate.steps}-step batch needs at least ${estimate.minimumChars} characters for its receipt (one row per step, plus the head), and max_chars is ${budget}. Nothing was run: raise max_chars to at least ${estimate.minimumChars}, or send fewer steps.`,
    };
  }
  return { ok: true, ...estimate, reason: '' };
}

/**
 * Move the oversized parts of a receipt into an artifact, keeping the rest inline.
 *
 * The compacted value keeps every field it had; only string entries that are too long are
 * *replaced by a pointer line* and copied, verbatim, into the artifact text (one JSON record per
 * line, so the artifact is line-readable). Nothing is dropped without a count.
 *
 * @param input.value - the receipt value built from the worker's answer.
 * @param input.maxChars - the caller's budget (undefined = no compaction).
 * @param input.inlineLineBytes - how long a `performed` line may stay inline.
 * @returns `{ value, artifactText, movedLines, movedBytes, inlineBytes }`.
 */
export function compactReceipt({ value, maxChars, inlineLineBytes = INLINE_LINE_BYTES } = {}) {
  const budget = Number(maxChars);
  if (!Number.isFinite(budget) || budget <= 0) {
    return { value, artifactText: '', movedLines: 0, movedBytes: 0, inlineBytes: measureText(JSON.stringify(value)).bytes };
  }
  const records = [];
  const performed = [];
  let movedLines = 0;
  let movedBytes = 0;
  for (const line of Array.isArray(value.performed) ? value.performed : []) {
    const text = String(line);
    const size = measureText(text).bytes;
    if (size <= inlineLineBytes) {
      performed.push(text);
      continue;
    }
    const index = records.length;
    records.push({ step: index, kind: 'performed', text });
    performed.push(`[step ${index}] ${measureText(text).bytes} bytes of detail — see the artifact (record ${index})`);
    movedLines += 1;
    movedBytes += size;
  }
  const compacted = { ...value, performed };
  if (records.length > 0) {
    compacted.detail = {
      records: records.length,
      movedBytes,
      note: 'the full lines are in the artifact; this list keeps a pointer per moved line',
    };
  }
  const inlineBytes = measureText(JSON.stringify(compacted)).bytes;
  return {
    value: compacted,
    artifactText: records.length === 0 ? '' : records.map((record) => JSON.stringify(record)).join('\n'),
    movedLines,
    movedBytes,
    inlineBytes,
  };
}
