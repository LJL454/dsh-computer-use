/**
 * Host-side committed-reference registry（方案 P1-4 的 R1，最小可用切片）.
 *
 * The rule this exists to enforce is the document's sentence: *"没找到即返回重观察，不能退回
 * automationId 猜测"*. A token is an opaque handle to **one committed record**; resolving it checks
 * every property the plan lists — session ownership, generation, expiry, target, actionability and
 * whether the record was pruned for display — and any failure is a refusal with the code that names
 * which check failed. There is no fallback path, because a fallback is exactly how a write lands on
 * whatever happens to be at that automation id now.
 *
 * What this does **not** do yet: hold the writer lease, re-acquire the UIA object in-process, or
 * compare runtimeId. Those need the writer half (P1-4.6) and are not faked here.
 */
export const REF_CODES = [
  'OK',
  'REF_UNKNOWN',
  'REF_SESSION_MISMATCH',
  'REF_STALE_GENERATION',
  'REF_EXPIRED',
  'REF_TARGET_CHANGED',
  'REF_NOT_ACTIONABLE',
  'REF_BUDGET_PRUNED',
  'REF_ALREADY_CONSUMED',
];

export const DEFAULT_REF_TTL_MS = 5 * 60_000;

export function createRefRegistry({ ttlMs = DEFAULT_REF_TTL_MS, limit = 512, now = () => Date.now(), idFactory } = {}) {
  let counter = 0;
  /** @type {Map<string, object>} */
  const records = new Map();
  const nextToken = () => (typeof idFactory === 'function'
    ? String(idFactory())
    : `ref-${(counter += 1).toString(36)}-${Math.floor(now() % 1_000_000).toString(36)}`);

  function prune() {
    const at = now();
    for (const [token, record] of records) {
      if (record.expiresAt <= at) records.delete(token);
    }
    while (records.size > limit) {
      const oldest = [...records.entries()].sort((left, right) => left[1].committedAt - right[1].committedAt)[0];
      if (oldest === undefined) break;
      records.delete(oldest[0]);
    }
  }

  return {
    /**
     * @param input.sessionKey - the session the observation belongs to.
     * @param input.generation - worker generation the descriptor came from.
     * @param input.target - `{ hwnd, processId, title }` or any stable target identity.
     * @param input.descriptor - the element identity path (kept verbatim, never re-derived from display rows).
     * @param input.actionable - whether the observation judged this element actionable.
     * @param input.pruned - whether the row survived only as a pruned/filtered display row.
     */
    commit({ sessionKey, generation = '', target = null, descriptor = null, actionable = true, pruned = false, ttl, token: wantedToken } = {}) {
      const at = now();
      const lifetime = Number.isFinite(Number(ttl)) && Number(ttl) > 0 ? Number(ttl) : ttlMs;
      // 调用方可以**指定** token：桌面 worker 自己铸造的 `s<gen>.<n>` 就是那张不透明句柄，
      // 它必须保持原样（模型看到的就是它），所以这里只补上归属与消费语义，不另发一个新名字。
      const token = typeof wantedToken === 'string' && wantedToken !== '' ? wantedToken : nextToken();
      // 同一个 token 再提交一次是"又读到了同一个元素"：覆盖旧记录，但不复活已经花掉的那张。
      const previous = records.get(token);
      if (previous !== undefined && previous.consumed === true) {
        // 已经用于写过的 token 不会被一次新读悄悄复活——那会让"一次写一次票"变成一句空话。
        return { token, expiresAt: previous.expiresAt, revived: false, reason: 'this token was already consumed by a write; a fresh read must mint a new one' };
      }
      records.set(token, {
        token,
        sessionKey: String(sessionKey ?? ''),
        generation: String(generation ?? ''),
        target,
        descriptor,
        actionable: actionable === true,
        pruned: pruned === true,
        committedAt: at,
        expiresAt: at + lifetime,
        consumed: false,
      });
      prune();
      return { token, expiresAt: at + lifetime, revived: true };
    },
    /**
     * @returns `{ ok, code, reason, record }` — `ok` only when every check passed.
     */
    resolve({ token, sessionKey, generation, target, requireActionable = true } = {}) {
      const deny = (code, reason) => ({ ok: false, code, reason, record: null });
      const record = records.get(String(token ?? ''));
      if (record === undefined) {
        return deny('REF_UNKNOWN', 'no committed record for this token; re-observe the window instead of guessing a selector');
      }
      if (record.expiresAt <= now()) {
        records.delete(record.token);
        return deny('REF_EXPIRED', 'the committed record expired; re-observe before acting');
      }
      if (String(sessionKey ?? '') !== record.sessionKey) {
        return deny('REF_SESSION_MISMATCH', 'the token belongs to another session');
      }
      if (String(generation ?? '') !== record.generation) {
        return deny('REF_STALE_GENERATION', `the token came from worker generation ${record.generation || '(none)'}; the worker has since been replaced`);
      }
      const wanted = target ?? null;
      if (wanted !== null && record.target !== null) {
        // 只比**两边都知道**的字段：调用方常常只知道 hwnd（动作没点名 pid），把缺失当成"另一个进程"
        // 会让一次合法的写被判成换了目标。已知且不同才是 REF_TARGET_CHANGED。
        const mismatched = ['hwnd', 'processId'].filter((key) => {
          const mine = String(wanted[key] ?? '').trim();
          const theirs = String(record.target[key] ?? '').trim();
          if (mine === '' || mine === '0' || theirs === '' || theirs === '0') return false;
          return mine !== theirs;
        });
        if (mismatched.length > 0) {
          return deny('REF_TARGET_CHANGED', `the token was committed for ${mismatched.map((key) => `${key} ${String(record.target[key])}`).join(' and ')}, and this call lands at ${mismatched.map((key) => `${key} ${String(wanted[key])}`).join(' and ')}`);
        }
      }
      if (requireActionable && record.actionable !== true) {
        return deny('REF_NOT_ACTIONABLE', 'the observation did not judge this element actionable; re-observe or use a different one');
      }
      if (record.pruned === true) {
        return deny('REF_BUDGET_PRUNED', 'this token only survived as a pruned display row; the original tree path is not recoverable from it');
      }
      if (record.consumed === true) {
        return deny('REF_ALREADY_CONSUMED', 'the token was already used for a write; observe again for another one');
      }
      return { ok: true, code: 'OK', reason: 'session, generation, target, actionability and budget checks all passed', record };
    },
    /** Mark a token used by a write. Returns the record, or null when it was not resolvable first. */
    consume(token) {
      const record = records.get(String(token ?? ''));
      if (record === undefined) return null;
      record.consumed = true;
      return record;
    },
    forget(token) {
      return records.delete(String(token ?? ''));
    },
    clear(sessionKey) {
      let removed = 0;
      for (const [token, record] of [...records.entries()]) {
        if (record.sessionKey === String(sessionKey ?? '')) { records.delete(token); removed += 1; }
      }
      return removed;
    },
    size() { return records.size; },
  };
}
