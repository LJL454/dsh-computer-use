/**
 * Write log: ticket consumption, write start/end and affected scope（方案 P1-4.6 第 6 步的切片）.
 *
 * The plan asks that "票据消费、写起止与影响范围" be recorded so later observation and token
 * verification read the *same* state machine. That is the point of this log: it is not a debug
 * print, it is the record the next verification step consults.
 *
 * Rules kept deliberately boring:
 *   * an entry exists as soon as a write is about to happen (`begin`), so a crash leaves evidence of
 *     an in-flight write rather than nothing;
 *   * `end` fills the outcome and the affected scope, and can only be called once;
 *   * entries expire and the list is bounded, because an unbounded log is a leak with extra steps;
 *   * `outcome: 'unknown'` is a first-class value — a write whose fate is unknown must not look
 *     like either success or failure.
 */
export const WRITE_OUTCOMES = ['ok', 'failed', 'unknown', 'cancelled'];

export function createWriteLog({ limit = 128, ttlMs = 30 * 60_000, now = () => Date.now() } = {}) {
  let counter = 0;
  const entries = new Map();

  function prune() {
    const at = now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(id);
    }
    while (entries.size > limit) {
      const oldest = [...entries.entries()].sort((left, right) => left[1].startedAt - right[1].startedAt)[0];
      if (oldest === undefined) break;
      entries.delete(oldest[0]);
    }
  }

  return {
    /** @returns `{ id, startedAt }` — the ticket is consumed here, before anything is dispatched. */
    begin({ sessionKey, token = '', action = '', target = null, scope = null, leaseId = '' } = {}) {
      const at = now();
      const id = `w-${(counter += 1).toString(36)}-${at.toString(36)}`;
      entries.set(id, {
        id,
        sessionKey: String(sessionKey ?? ''),
        token: String(token ?? ''),
        leaseId: String(leaseId ?? ''),
        action: String(action ?? ''),
        target,
        scope,
        startedAt: at,
        endedAt: 0,
        outcome: 'in-flight',
        affected: null,
        expiresAt: at + ttlMs,
      });
      prune();
      return { id, startedAt: at };
    },
    /** @returns `{ ok, code }`; a second `end` for the same id is refused, not overwritten. */
    end({ id, outcome = 'ok', affected = null } = {}) {
      const entry = entries.get(String(id ?? ''));
      if (entry === undefined) return { ok: false, code: 'WRITE_UNKNOWN' };
      if (entry.outcome !== 'in-flight') return { ok: false, code: 'WRITE_ALREADY_ENDED' };
      if (!WRITE_OUTCOMES.includes(String(outcome))) return { ok: false, code: 'WRITE_BAD_OUTCOME' };
      entry.endedAt = now();
      entry.outcome = String(outcome);
      entry.affected = affected;
      return { ok: true, code: 'OK' };
    },
    get(id) {
      const entry = entries.get(String(id ?? ''));
      return entry === undefined ? null : { ...entry };
    },
    /** Newest first, for the status route and for the next verification step. */
    recent(count = 10) {
      return [...entries.values()]
        .filter((entry) => entry.expiresAt > now())
        .sort((left, right) => right.startedAt - left.startedAt)
        .slice(0, Math.max(0, Number(count) || 0))
        .map((entry) => ({ ...entry }));
    },
    /** Whether a write of this session is still in flight — the question a "is it safe to proceed" check asks. */
    inFlight(sessionKey) {
      return [...entries.values()].filter((entry) => entry.outcome === 'in-flight' && entry.expiresAt > now()
        && (sessionKey === undefined || entry.sessionKey === String(sessionKey)));
    },
    size() { return entries.size; },
  };
}
