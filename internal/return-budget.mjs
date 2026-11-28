/**
 * Return budgets, snapshot cursors and line-per-record rendering (方案 P1-9).
 *
 * Four separate limits, because they fail in four different ways and the old code had one:
 *
 *   1. **Collection** — how much is read at all. A budget applied after a 200 MB read is not a
 *      budget, it is a truncation, so callers cap the collection first (worker side).
 *   2. **Structured value** — the JSON the host validates. Trimming must keep the object
 *      well-formed and keep every record that carries a side effect or a failure; a schema that
 *      rejects the answer is worse than a short answer.
 *   3. **Presentation** — the rendered text the model reads, measured in UTF-8 bytes *and*
 *      UTF-16 code units, since those are the two numbers different parts of the host count.
 *   4. **Paging** — "there are more, here is how to get them". A cursor into an immutable
 *      snapshot, not an `offset` into a list that is re-enumerated on every call: live windows
 *      appear and disappear, and an offset silently skips or repeats records when they do.
 *
 * The snapshot store is the part worth reading carefully. A snapshot is bound to
 * `{session, query, target, generation}` and expires; a page request that names a different
 * session, a different query or an expired snapshot is refused with a code the caller can act
 * on (`CURSOR_EXPIRED` → read again; `CURSOR_MISMATCH` → the caller changed the question).
 * Paging never re-enumerates: it reads the array that was captured, so "record 7 of 30" means
 * the same thing on the third page as on the first.
 */

import { measureText, headTail } from './head-tail.mjs';

/** How many snapshots stay alive at once. Small on purpose: a cursor is a convenience, not storage. */
const DEFAULT_SNAPSHOT_LIMIT = 16;
/** Five minutes: long enough to read ten pages, short enough that a stale cursor is the exception. */
const DEFAULT_SNAPSHOT_TTL_MS = 5 * 60 * 1000;

/** The error a paging request gets, with a `code` the caller can branch on. */
export class SnapshotError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'SnapshotError';
    this.code = code;
    Object.assign(this, detail);
  }
}

/**
 * One return budget, in both units.
 *
 * `take()` is the only supported way to shorten a string: it keeps both ends (P1-1), charges the
 * result against the budget, and reports what it charged. Nothing here counts a string by
 * `length` alone when the caller asked for bytes, or the other way round.
 *
 * @param options.maxBytes - UTF-8 ceiling for everything taken from this budget.
 * @param options.maxChars - UTF-16 ceiling, applied independently.
 * @param options.usedBytes / options.usedChars - starting consumption (shared envelopes).
 */
export function createReturnBudget({ maxBytes = 8192, maxChars = Number.POSITIVE_INFINITY, usedBytes = 0, usedChars = 0 } = {}) {
  const ceilingBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) >= 0 ? Math.floor(Number(maxBytes)) : Number.POSITIVE_INFINITY;
  const ceilingChars = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 0 ? Math.floor(Number(maxChars)) : Number.POSITIVE_INFINITY;
  let usedB = Math.max(0, Math.floor(Number(usedBytes) || 0));
  let usedC = Math.max(0, Math.floor(Number(usedChars) || 0));
  let truncated = false;
  const omitted = [];

  const remainingBytes = () => Math.max(0, ceilingBytes - usedB);
  const remainingChars = () => Math.max(0, ceilingChars - usedC);

  return {
    /** Charge an already-formatted piece (a header, a note) against the budget. */
    charge(text) {
      const measure = measureText(String(text ?? ''));
      usedB += measure.bytes;
      usedC += measure.chars;
      return measure;
    },
    /** Take as much of `text` as the budget still allows, keeping both ends. */
    take(text, extra = {}) {
      const value = typeof text === 'string' ? text : String(text ?? '');
      const fitted = headTail(value, {
        maxBytes: remainingBytes(),
        maxChars: remainingChars(),
        ...extra,
      });
      usedB += fitted.returnedBytes;
      usedC += fitted.returnedChars;
      if (fitted.truncated) {
        truncated = true;
        omitted.push({
          field: String(extra.field ?? ''),
          omittedChars: fitted.omittedChars,
          omittedBytes: fitted.omittedBytes,
        });
      }
      return fitted;
    },
    /** Take one record, or report that it does not fit. Nothing partial is returned. */
    tryTake(text, extra = {}) {
      const value = typeof text === 'string' ? text : String(text ?? '');
      const measure = measureText(value);
      if (measure.bytes > remainingBytes() || measure.chars > remainingChars()) return null;
      usedB += measure.bytes;
      usedC += measure.chars;
      return { text: value, ...measure };
    },
    used: () => ({ bytes: usedB, chars: usedC }),
    remaining: () => ({ bytes: remainingBytes(), chars: remainingChars() }),
    /** What the caller reports next to the data: used, limits and what was dropped. */
    report() {
      return {
        bytes: usedB,
        chars: usedC,
        maxBytes: Number.isFinite(ceilingBytes) ? ceilingBytes : null,
        maxChars: Number.isFinite(ceilingChars) ? ceilingChars : null,
        truncated,
        omitted,
      };
    },
  };
}

/**
 * Fit a list of records into one budget without losing the records that matter.
 *
 * Order of decisions, and the reason for each:
 *
 *   1. **Essential records first.** A failed step, an unknown outcome, an action that already
 *      had a side effect — these must survive; a summary that drops the one row saying "this may
 *      have happened" is not a summary, it is a false statement.
 *   2. **Then as many records as fit**, in order, each one whole. A record is never cut in half:
 *      half a row is unusable and unverifiable.
 *   3. **Then a note about what is left**, with the position to continue from.
 *
 * When the essential records alone do not fit, the answer says so (`overBudget: true`) rather
 * than quietly dropping the most important part of itself.
 *
 * @param records - records in their natural order.
 * @param options.render - `(record) => string`, one rendered record (no trailing newline).
 * @param options.budget - a budget from `createReturnBudget`.
 * @param options.isEssential - `(record) => boolean`.
 * @param options.startAt - first record index to keep (continuation).
 * @returns `{rendered, kept, omitted, hasMore, nextOffset, used, overBudget, essentialOmitted}`
 */
export function fitRecords(records, { render, budget, isEssential = () => false, startAt = 0 } = {}) {
  const list = Array.isArray(records) ? records : [];
  const from = Math.max(0, Math.min(list.length, Math.floor(Number(startAt) || 0)));
  const positions = [];
  for (let position = from; position < list.length; position += 1) positions.push(position);
  const essential = positions.filter((position) => isEssential(list[position], position));
  const essentialSet = new Set(essential);
  const rest = positions.filter((position) => !essentialSet.has(position));
  const kept = [];
  const skipped = [];

  const takeWhole = (position) => {
    const text = String(render(list[position], position) ?? '');
    if (budget.tryTake(text) === null) return false;
    kept.push({ index: position, record: list[position], text });
    return true;
  };

  // Pass one: the records that cannot be dropped. Their order in the output is the caller's
  // order, not this pass's order — the sort below restores it.
  const essentialOmitted = essential.filter((position) => !takeWhole(position));
  // Pass two: everything else, in order. A record too large to fit is skipped rather than
  // ending the page: one enormous window title should not hide the twenty short ones after it.
  for (const position of rest) {
    if (!takeWhole(position)) skipped.push(position);
  }
  kept.sort((a, b) => a.index - b.index);
  const lastKept = kept.length === 0 ? from - 1 : kept[kept.length - 1].index;
  const hasMore = lastKept < list.length - 1;
  return {
    rendered: kept.map((entry) => entry.text),
    kept: kept.map((entry) => entry.record),
    omitted: list.length - kept.length,
    skipped,
    hasMore,
    nextOffset: hasMore ? lastKept + 1 : null,
    used: budget.used(),
    report: budget.report(),
    overBudget: essentialOmitted.length > 0,
    essentialOmitted,
  };
}

/** Stable fingerprint of a query, so a cursor cannot be spent on a different question. */
export function fingerprintQuery(query) {
  const normalise = (value) => {
    if (Array.isArray(value)) return value.map(normalise);
    if (value !== null && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        if (key.startsWith('_')) continue;
        out[key] = normalise(value[key]);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(normalise(query ?? {}));
}

/**
 * Immutable snapshots with cursors, bound to who asked and what they asked.
 *
 * @param options.ttlMs - how long a snapshot stays readable.
 * @param options.limit - how many snapshots are kept (LRU).
 * @param options.now - injectable clock (tests).
 * @param options.idFactory - injectable id maker (tests).
 */
export function createSnapshotStore({ ttlMs = DEFAULT_SNAPSHOT_TTL_MS, limit = DEFAULT_SNAPSHOT_LIMIT, now = Date.now, idFactory } = {}) {
  const entries = new Map();
  const ttl = Math.max(1000, Math.floor(Number(ttlMs) || DEFAULT_SNAPSHOT_TTL_MS));
  const capacity = Math.max(1, Math.floor(Number(limit) || DEFAULT_SNAPSHOT_LIMIT));
  let counter = 0;
  const makeId = idFactory ?? (() => {
    counter += 1;
    return `snap-${now().toString(36)}-${counter.toString(36)}`;
  });

  const purge = () => {
    const at = now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(id);
    }
    while (entries.size > capacity) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  return {
    /**
     * Capture a list and return the handle a caller pages with.
     * @param input.sessionId - who is asking; a cursor is not transferable.
     * @param input.query - the question, fingerprinted.
     * @param input.target - the target identity, for the caller's own display and for checks.
     * @param input.generation - worker/generation the list came from.
     * @param input.items - the records, copied.
     */
    put({ sessionId = '', query = {}, target = null, generation = '', items = [] } = {}) {
      purge();
      const id = makeId();
      const captured = Array.isArray(items) ? items.slice() : [];
      const entry = {
        id,
        sessionId: String(sessionId ?? ''),
        queryFingerprint: fingerprintQuery(query),
        query: query ?? {},
        target,
        generation: String(generation ?? ''),
        items: captured,
        createdAt: now(),
        expiresAt: now() + ttl,
      };
      entries.set(id, entry);
      // Enforce the ceiling *after* the insert: purging only beforehand leaves the store one
      // entry over its limit for as long as the newest snapshot lives.
      while (entries.size > capacity) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return {
        snapshotId: id,
        cursor: 0,
        total: captured.length,
        expiresAt: entry.expiresAt,
        generation: entry.generation,
        hasMore: captured.length > 0,
      };
    },
    /**
     * Read one page.
     *
     * `cursor` is an index into the captured list. `limit` is optional: without it the page runs
     * until the budget is spent, which is the common case (a budget in bytes is the real limit).
     */
    page({ snapshotId, cursor = 0, sessionId = '', query, target, budget, limit } = {}) {
      const entry = entries.get(String(snapshotId ?? ''));
      if (entry === undefined) {
        throw new SnapshotError('CURSOR_EXPIRED', 'that snapshot is no longer available; read the window list again to get a new cursor', { snapshotId });
      }
      if (entry.expiresAt <= now()) {
        entries.delete(entry.id);
        throw new SnapshotError('CURSOR_EXPIRED', `that snapshot expired ${Math.max(0, now() - entry.expiresAt)} ms ago; read again`, { snapshotId, expiresAt: entry.expiresAt });
      }
      if (sessionId !== '' && entry.sessionId !== '' && String(sessionId) !== entry.sessionId) {
        throw new SnapshotError('CURSOR_MISMATCH', 'that cursor belongs to another conversation, so its records are not available here', { snapshotId, session: 'mismatch' });
      }
      if (query !== undefined && fingerprintQuery(query) !== entry.queryFingerprint) {
        throw new SnapshotError('CURSOR_MISMATCH', 'that cursor was made for a different query; a cursor cannot be spent on a new question', { snapshotId, query: 'mismatch' });
      }
      if (target !== undefined && target !== null) {
        const expected = JSON.stringify(entry.target ?? null);
        if (JSON.stringify(target) !== expected) {
          throw new SnapshotError('CURSOR_MISMATCH', 'that cursor was made for a different target', { snapshotId, target: 'mismatch' });
        }
      }
      const start = Math.max(0, Math.min(entry.items.length, Math.floor(Number(cursor) || 0)));
      let end = entry.items.length;
      if (Number.isFinite(Number(limit)) && Number(limit) > 0) end = Math.min(end, start + Math.floor(Number(limit)));
      // Pages are contiguous: the page stops at the first record that does not fit and the
      // cursor points at it, so nothing between two pages is skipped or repeated.
      let index = start;
      const items = [];
      if (budget !== undefined) {
        while (index < end) {
          const text = JSON.stringify(entry.items[index]);
          if (budget.tryTake(text) === null) break;
          items.push(entry.items[index]);
          index += 1;
        }
      } else {
        items.push(...entry.items.slice(start, end));
        index = end;
      }
      const blocked = budget !== undefined && items.length === 0 && index < end;
      return {
        snapshotId: entry.id,
        cursor: index,
        items,
        total: entry.items.length,
        hasMore: index < entry.items.length,
        expiresAt: entry.expiresAt,
        ...(budget !== undefined ? { budget: budget.report() } : {}),
        ...(blocked
          ? { blocked: true, note: 'the next record alone is larger than the page budget; raise max_bytes, or read that one with a larger budget' }
          : {}),
      };
    },
    /** Drop everything a conversation owns (session teardown). */
    dropSession(sessionId) {
      let dropped = 0;
      for (const [id, entry] of entries) {
        if (entry.sessionId === String(sessionId ?? '')) {
          entries.delete(id);
          dropped += 1;
        }
      }
      return dropped;
    },
    size: () => entries.size,
    purge,
  };
}

/**
 * One JSON object per line (方案 P1-9 第 3 条).
 *
 * Each record goes on its own line, so a consumer can process record N without parsing record
 * N+1, and a truncated stream loses at most one line. The metadata — where this page starts,
 * whether more exist, when the cursor dies — is its own first line rather than a wrapper, because
 * a wrapper would force every consumer to hold the whole page before reading any of it.
 *
 * @param options.meta - the meta record (cursor, total, hasMore, expiresAt, budget).
 * @param options.records - records to render.
 * @returns a string with one `\n`-terminated JSON document per line.
 */
export function toNdjson({ meta = null, records = [] } = {}) {
  const lines = [];
  if (meta !== null && meta !== undefined) lines.push(JSON.stringify({ type: 'meta', ...meta }));
  for (const record of Array.isArray(records) ? records : []) {
    lines.push(JSON.stringify({ type: 'record', value: record }));
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/** Parse NDJSON back into `{meta, records}`; used by tests and by the caller that reads a spill file. */
export function parseNdjson(text) {
  const meta = [];
  const records = [];
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JSON.parse(line);
    if (parsed?.type === 'meta') meta.push(parsed);
    else if (parsed?.type === 'record') records.push(parsed.value);
  }
  return { meta: meta.length === 1 ? meta[0] : meta, records };
}
