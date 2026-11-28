/**
 * What a running batch is doing, from the worker's own progress events（方案 P1-3 的消费者）.
 *
 * The v3 worker has been emitting `{type:"event", requestId, seq, stage, step, completed, total}`
 * lines for a while, and until now the host parsed them, de-duplicated them and **threw them away**:
 * `PowerShellBackend` forwarded them to an `onWorkerEvent` nobody set. So "实时进度" was a protocol
 * feature with no reader — the honest description was "the worker can tell you, and nothing listens".
 *
 * This module is the reader. It is deliberately small and pure, and it obeys four rules that a
 * progress bar is usually allowed to break:
 *
 *   * **No events, no progress.** A request that never emitted an event has no entry at all, and
 *     `forSession()` returns `null`. A fabricated `0%` would be the one number a caller trusts most
 *     and that nothing measured.
 *   * **Events come from one request, in order.** An event for an unknown request, after the answer,
 *     or with a `seq` that does not advance is counted as ignored and changes nothing. Moving a bar
 *     backwards because a second writer echoed an old event is worse than not moving it.
 *   * **The count is monotonic.** `completed` only grows; a decrease is remembered as a regression
 *     (the number stays at the high-water mark) because "3 of 8" followed by "1 of 8" is a protocol
 *     bug, not a smaller job.
 *   * **The record ends with the answer.** A finished request keeps its last observation for a short
 *     tail so a poll that lands just after the reply still sees how it ended; then it is gone, and a
 *     late event cannot revive it.
 *
 * `now` is injectable so the tests can age an entry without sleeping.
 */

/** There is exactly one producer of progress today, and it is the worker's event stream. */
export const PROGRESS_SOURCE = 'worker-events';

const bounded = (value, max = 24) => {
  const text = value === undefined || value === null ? '' : String(value);
  return text.length > max ? text.slice(0, max) : text;
};

const count = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
};

/**
 * @param options.maxEntries - how many requests are remembered at once (oldest evicted first).
 * @param options.tailMs - how long a finished request stays readable (default 2.5 s).
 * @param options.staleMs - when a still-live entry's last event is older than this, it is stale.
 * @param options.now - injectable wall clock (tests).
 */
export function createProgressLedger({ maxEntries = 64, tailMs = 2_500, staleMs = 5_000, now = () => Date.now() } = {}) {
  /** requestId → entry, insertion-ordered (that order is the eviction order). */
  const entries = new Map();
  const counters = { begun: 0, updated: 0, finished: 0, ignored: 0, regressions: 0, evicted: 0, lateAfterAnswer: 0 };
  /** 单调序号：同一毫秒里开始的几条请求也要有确定的"谁更新"，时钟相同不是理由。 */
  let ordinal = 0;

  const prune = (at) => {
    for (const [id, entry] of entries) {
      if (entry.finishedAt === null) continue;
      if (at - entry.finishedAt <= tailMs) continue;
      entries.delete(id);
    }
  };

  const evict = () => {
    while (entries.size > Math.max(1, maxEntries)) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
      counters.evicted += 1;
    }
  };

  return {
    /** A request is about to be written to the worker. Re-using an id starts a new record. */
    begin({ requestId, tool = '', sessionId = '', at = now() } = {}) {
      const id = String(requestId ?? '');
      if (id === '') return { begun: false, reason: 'a request without an id cannot own progress' };
      entries.delete(id);
      ordinal += 1;
      entries.set(id, {
        requestId: id,
        ordinal,
        tool: bounded(tool),
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        stage: '',
        step: null,
        completed: null,
        total: null,
        seq: -1,
        events: 0,
        startedAt: at,
        updatedAt: at,
        finishedAt: null,
        outcome: null,
      });
      counters.begun += 1;
      prune(at);
      evict();
      return { begun: true, requestId: id };
    },

    /**
     * One worker event.
     * @returns `{ accepted, reason }` — `accepted: false` is a description, never an exception:
     *   an event stream is an observer of a request that already has its own fate.
     */
    update(event = {}, at = now()) {
      const id = String(event.requestId ?? event.id ?? '');
      const entry = entries.get(id);
      if (id === '') {
        counters.ignored += 1;
        return { accepted: false, reason: 'the event named no request' };
      }
      if (entry === undefined) {
        counters.ignored += 1;
        return { accepted: false, reason: `no progress record for request ${id}` };
      }
      if (entry.finishedAt !== null) {
        counters.ignored += 1;
        counters.lateAfterAnswer += 1;
        return { accepted: false, reason: `request ${id} was already answered` };
      }
      const seq = count(event.seq);
      if (seq === null) {
        counters.ignored += 1;
        return { accepted: false, reason: 'the event carried no sequence number' };
      }
      if (seq <= entry.seq) {
        counters.ignored += 1;
        counters.regressions += 1;
        return { accepted: false, reason: `seq ${seq} does not advance past ${entry.seq}` };
      }
      entry.seq = seq;
      entry.events += 1;
      entry.updatedAt = at;
      const stage = bounded(event.stage);
      if (stage !== '') entry.stage = stage;
      const step = count(event.step);
      // step 与 completed 是同一件事的两种写法：都只向前，倒退的是协议回声而不是更小的活。
      if (step !== null) entry.step = Math.max(entry.step ?? 0, step);
      const total = count(event.total);
      if (total !== null && total > 0) entry.total = Math.max(entry.total ?? 0, total);
      const completed = count(event.completed);
      if (completed !== null) entry.completed = Math.max(entry.completed ?? 0, completed);
      counters.updated += 1;
      return { accepted: true, reason: '' };
    },

    /** The answer arrived (or the request failed). The last observation stays readable briefly. */
    finish({ requestId, outcome = 'unknown', at = now() } = {}) {
      const id = String(requestId ?? '');
      const entry = entries.get(id);
      if (entry === undefined) return { closed: false, reason: `no progress record for request ${id}` };
      if (entry.finishedAt !== null) return { closed: false, reason: `request ${id} was already finished` };
      entry.finishedAt = at;
      entry.outcome = bounded(outcome, 16);
      entry.updatedAt = at;
      counters.finished += 1;
      prune(at);
      return { closed: true };
    },

    /**
     * What this session's chip may show, or `null`.
     *
     * A live request wins over a finished one; among several live ones the most recently updated is
     * the one a single chip can honestly describe.
     */
    forSession(sessionId = '', at = now()) {
      prune(at);
      const key = typeof sessionId === 'string' ? sessionId : '';
      const mine = [...entries.values()].filter((entry) => entry.sessionId === key);
      if (mine.length === 0) return null;
      const live = mine.filter((entry) => entry.finishedAt === null).sort((left, right) => (right.updatedAt - left.updatedAt) || (right.ordinal - left.ordinal))[0];
      const chosen = live ?? mine.sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0) || (right.ordinal - left.ordinal))[0];
      if (chosen === undefined) return null;
      if (chosen.events === 0) {
        // The request is running but has said nothing yet: that is "no progress", not "0 %".
        return null;
      }
      const total = chosen.total ?? 0;
      const completed = chosen.completed ?? 0;
      const percent = total > 0 ? Math.max(0, Math.min(100, Math.round((completed / total) * 100))) : null;
      const ageMs = Math.max(0, at - chosen.updatedAt);
      const block = {
        source: PROGRESS_SOURCE,
        requestId: chosen.requestId,
        tool: chosen.tool,
        stage: chosen.stage,
        step: chosen.step,
        completed: chosen.completed,
        total: chosen.total,
        percent,
        events: chosen.events,
        seq: chosen.seq,
        live: chosen.finishedAt === null,
        startedAt: chosen.startedAt,
        updatedAt: chosen.updatedAt,
        ageMs,
        stale: chosen.finishedAt === null && ageMs > staleMs,
      };
      if (chosen.finishedAt !== null) {
        block.finishedAt = chosen.finishedAt;
        block.outcome = chosen.outcome;
      }
      return block;
    },

    /** Counters for `/status` and the tests. No request ids, no text. */
    describe(at = now()) {
      prune(at);
      let live = 0;
      for (const entry of entries.values()) if (entry.finishedAt === null) live += 1;
      return {
        source: PROGRESS_SOURCE,
        live,
        tracked: entries.size,
        tailMs,
        staleMs,
        counters: { ...counters },
      };
    },

    /** Drop everything (used by tests and by a backend that is being disposed). */
    clear() {
      entries.clear();
    },
  };
}
