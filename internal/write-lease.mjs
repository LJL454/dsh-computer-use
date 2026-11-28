/**
 * Single-writer lease and element identity re-check（方案 P1-4.6 第 2–3 步的可测切片）.
 *
 * Two independent guarantees, deliberately kept apart:
 *
 *   * **one mouse, one writer** — a lease names the session that may write, expires on its own, and
 *     can be taken away (the stop switch is the reason that path exists). A lease never "almost"
 *     holds: either the caller has it, or it learns who does.
 *   * **identity is not an automation id** — a descriptor matches a fresh row only by the fields the
 *     plan lists (runtime id when the provider has one, window/process identity, control type and
 *     structure). Zero matches, several matches and mismatched identities are all refusals; an
 *     automation id alone is never accepted as proof.
 */
export const LEASE_CODES = ['OK', 'LEASE_HELD', 'LEASE_UNKNOWN', 'LEASE_EXPIRED', 'LEASE_NOT_OWNER'];

export function createWriteLease({ ttlMs = 30_000, now = () => Date.now() } = {}) {
  let holder = null;
  let pauses = 0;
  const queue = [];
  const describe = current => current === null ? null : {
    sessionKey: current.sessionKey, ownerSessionKey: current.ownerSessionKey, isSubagent: current.isSubagent,
    label: current.label, action: current.action, acquiredAt: current.acquiredAt, expiresAt: current.expiresAt,
  };
  const held = () => ({ ok: false, code: 'LEASE_HELD', holder: describe(holder), leaseId: '' });
  function acquireNow({ sessionKey, target = null, action = '', ttl, retainUntilRelease = false, ownerSessionKey = sessionKey, isSubagent = false, label = '' } = {}) {
      const at = now();
      if (holder !== null && (holder.retainUntilRelease || holder.expiresAt > at) && (holder.retainUntilRelease || holder.sessionKey !== String(sessionKey ?? ''))) {
        return { ok: false, code: 'LEASE_HELD', holder: describe(holder), leaseId: '' };
      }
      const lifetime = Number.isFinite(Number(ttl)) && Number(ttl) > 0 ? Number(ttl) : ttlMs;
      holder = { sessionKey: String(sessionKey ?? ''), ownerSessionKey: String(ownerSessionKey ?? ''), isSubagent, label, target, action: String(action ?? ''), leaseId: `lease-${(holder?.leaseId ?? 'x').length}${at.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`, acquiredAt: at, expiresAt: at + lifetime };
      holder.retainUntilRelease = retainUntilRelease;
      return { ok: true, code: 'OK', leaseId: holder.leaseId, expiresAt: holder.expiresAt, holder: describe(holder) };
  }

  function wake() {
    if (pauses > 0 || (holder !== null && (holder.retainUntilRelease || holder.expiresAt > now()))) return;
    while (queue.length > 0) {
      const waiter = queue[0];
      try {
        waiter.assertLive?.();
        waiter.signal?.throwIfAborted();
      } catch (error) {
        waiter.finish(null, error);
        continue;
      }
      waiter.finish(acquireNow(waiter.args));
      break;
    }
  }

  return {
    acquire(args) {
      if (pauses > 0 || queue.length > 0) return held();
      return acquireNow(args);
    },
    acquireWithWait({ maxWaitMs, signal, assertLive, ...args }) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (!(maxWaitMs > 0)) return Promise.resolve(this.acquire(args));
      return new Promise((resolve, reject) => {
        const abort = () => waiter.finish(null, signal.reason);
        const waiter = {
          args, signal, assertLive,
          finish(result, error) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            queue.splice(queue.indexOf(waiter), 1);
            if (error) reject(error);
            else resolve(result);
          },
        };
        const timer = setTimeout(() => { waiter.finish(held()); wake(); }, maxWaitMs);
        queue.push(waiter);
        signal?.addEventListener('abort', abort, { once: true });
        wake();
      });
    },
    pause() {
      pauses += 1;
      return () => { pauses -= 1; wake(); };
    },
    check({ leaseId, sessionKey } = {}) {
      const at = now();
      if (holder === null || holder.leaseId !== String(leaseId ?? '')) return { ok: false, code: 'LEASE_UNKNOWN' };
      if (!holder.retainUntilRelease && holder.expiresAt <= at) return { ok: false, code: 'LEASE_EXPIRED', expiresAt: holder.expiresAt };
      if (holder.sessionKey !== String(sessionKey ?? '')) return { ok: false, code: 'LEASE_NOT_OWNER' };
      return { ok: true, code: 'OK', expiresAt: holder.expiresAt };
    },
    release({ leaseId, sessionKey } = {}) {
      const check = this.check({ leaseId, sessionKey });
      if (!check.ok) return { ok: false, code: check.code };
      holder = null;
      wake();
      return { ok: true, code: 'OK' };
    },
    /** The stop switch takes the lease away rather than waiting for it to expire. */
    preempt({ reason = 'stopped' } = {}) {
      const previous = holder;
      holder = null;
      wake();
      return { ok: true, released: previous === null ? null : { sessionKey: previous.sessionKey, action: previous.action }, reason: String(reason) };
    },
    snapshot() { return holder === null ? null : { ...holder }; },
  };
}

export const IDENTITY_CODES = ['OK', 'IDENTITY_NOT_FOUND', 'IDENTITY_AMBIGUOUS', 'IDENTITY_MISMATCH', 'NO_RUNTIME_ID', 'AUTOMATION_ID_ALONE'];

/**
 * @param descriptor - `{ runtimeId, windowHwnd, processId, controlType, path }` from the committed record.
 * @param rows - fresh observation rows with the same fields.
 * @returns `{ ok, code, reason, row }`.
 */
export function verifyIdentity({ descriptor, rows } = {}) {
  const deny = (code, reason) => ({ ok: false, code, reason, row: null });
  if (descriptor === null || typeof descriptor !== 'object') return deny('IDENTITY_MISMATCH', 'no descriptor to verify');
  const list = Array.isArray(rows) ? rows : [];
  const wantedRuntime = descriptor.runtimeId === undefined || descriptor.runtimeId === null ? '' : String(descriptor.runtimeId);
  const key = (row) => ['windowHwnd', 'processId', 'controlType'].map((field) => String(row[field] ?? '')).join('|');
  const candidates = list.filter((row) => key(row) === key(descriptor));
  if (candidates.length === 0) {
    return deny('IDENTITY_NOT_FOUND', 'no row matches the window, process and control type of the descriptor; re-observe instead of looking it up by automation id');
  }
  if (wantedRuntime !== '') {
    const exact = candidates.filter((row) => String(row.runtimeId ?? '') === wantedRuntime);
    if (exact.length === 1) return { ok: true, code: 'OK', reason: 'runtime id, window, process and control type all match', row: exact[0] };
    if (exact.length === 0) return deny('IDENTITY_MISMATCH', 'the runtime id of the descriptor belongs to no row in the fresh observation');
    return deny('IDENTITY_AMBIGUOUS', `${exact.length} rows claim the same runtime id`);
  }
  // No runtime id: an automation id may only *find candidates*, never prove identity.
  const automationId = String(descriptor.automationId ?? '');
  if (automationId === '') {
    return deny('NO_RUNTIME_ID', 'the provider offers no runtime id and the descriptor carries no other distinguishing field');
  }
  const byAutomation = candidates.filter((row) => String(row.automationId ?? '') === automationId);
  if (byAutomation.length === 0) return deny('IDENTITY_MISMATCH', 'no candidate carries that automation id');
  if (byAutomation.length > 1) return deny('IDENTITY_AMBIGUOUS', `${byAutomation.length} candidates share that automation id, so it does not identify one element`);
  const pathMatches = Array.isArray(descriptor.path) && Array.isArray(byAutomation[0].path)
    ? descriptor.path.join('>') === byAutomation[0].path.join('>')
    : false;
  if (!pathMatches) {
    return deny('AUTOMATION_ID_ALONE', 'the automation id is unique here but the structural path differs, and an automation id alone is not identity');
  }
  return { ok: true, code: 'OK', reason: 'path and automation id agree and the automation id is unique among the candidates', row: byAutomation[0] };
}
