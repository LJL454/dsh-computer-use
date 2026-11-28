/**
 * What a confirmation level means, and what changes when it changes（方案 P0-4 的契约层）.
 *
 * The panel is the easy part; the rules behind it are the part that bites:
 *
 *   * **a level decides which kinds are gated**, not how scary a single call looks — the same click is
 *     gated at `writes` and not at `destructive`, because what matters is whether it writes;
 *   * **a grant is bound to the level it was given at** — a ticket taken while the session sat at
 *     `writes` does not authorise a kind that only `all` gates. Otherwise lowering the level later
 *     would silently upgrade every ticket already in hand;
 *   * **changing the level invalidates outstanding tickets** — the person who granted them was
 *     answering a different question;
 *   * **a change never reaches back into a call already in flight** — that call was allowed under the
 *     rules in force when it started, and rewriting history would be worse than the risk.
 *
 * Everything unknown is refused.
 */
import { CONFIRM_LEVELS, gatedKinds } from './confirm-policy.mjs';

export const CONFIRM_LEVEL_ORDER = ['off', 'destructive', 'writes', 'all'];

/**
 * Which call kinds each level gates（**从 `confirm-policy.gatedKinds` 派生**，不再维护第二张表）.
 *
 * Two tables would drift, and the one that drifted would be the one deciding whether a write is
 * allowed. `off` gates nothing; `all` gates everything.
 */
export const LEVEL_GATED_KINDS = Object.fromEntries(CONFIRM_LEVELS.map((level) => [level, [...gatedKinds(level)]]));

export const LEVEL_CODES = [
  'LEVEL_OK',
  'LEVEL_UNKNOWN',
  'LEVEL_UNCHANGED',
  'LEVEL_TICKETS_INVALIDATED',
  'GRANT_LEVEL_TOO_LOW',
  'GRANT_KIND_NOT_GATED',
  'GRANT_EXPIRED',
  'GRANT_REVOKED',
];

const same = (left, right) => String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();

export function describeLevel(level) {
  const name = String(level ?? '').toLowerCase();
  if (!CONFIRM_LEVEL_ORDER.includes(name)) {
    return { ok: false, code: 'LEVEL_UNKNOWN', level: null, gatedKinds: [], reason: `"${String(level)}" is not a confirmation level` };
  }
  return { ok: true, code: 'LEVEL_OK', level: name, gatedKinds: [...LEVEL_GATED_KINDS[name]] };
}

/** Does this level gate that kind? An unknown level gates nothing and says so. */
export function levelGates(level, kind) {
  const described = describeLevel(level);
  if (described.ok !== true) return false;
  return described.gatedKinds.includes(String(kind ?? '').toLowerCase());
}

/**
 * Apply a level change to a session.
 *
 * @returns `{ ok, code, level, invalidated, appliesToInFlight }` — `appliesToInFlight` is always false.
 */
export function changeLevel({ from = 'off', to = 'off', pendingTickets = 0 } = {}) {
  const next = describeLevel(to);
  if (next.ok !== true) return { ok: false, code: 'LEVEL_UNKNOWN', level: null, invalidated: 0, appliesToInFlight: false, reason: next.reason };
  const previous = describeLevel(from);
  if (previous.ok === true && same(from, to)) {
    return { ok: true, code: 'LEVEL_UNCHANGED', level: next.level, invalidated: 0, appliesToInFlight: false, reason: 'the level did not change' };
  }
  // 无论升高还是降低，手里的票据都作废：当时答应的是另一个问题。
  const invalidated = Math.max(0, Number(pendingTickets) || 0);
  return {
    ok: true,
    code: invalidated > 0 ? 'LEVEL_TICKETS_INVALIDATED' : 'LEVEL_OK',
    level: next.level,
    invalidated,
    appliesToInFlight: false,
    reason: invalidated > 0
      ? `the level changed from ${String(from)} to ${next.level}; ${invalidated} outstanding ticket(s) were granted under the old level and are void`
      : `the level changed from ${String(from)} to ${next.level}`,
  };
}

/**
 * May this ticket authorise this call?
 *
 * @param ticket - `{grantedAtLevel, kind, expiresAt, revoked}`.
 */
export function validateGrant({ ticket = null, level = 'off', kind = '', now = 0 } = {}) {
  if (ticket === null || typeof ticket !== 'object') {
    return { ok: false, code: 'GRANT_REVOKED', reason: 'there is no ticket to validate' };
  }
  if (ticket.revoked === true) return { ok: false, code: 'GRANT_REVOKED', reason: 'the ticket was revoked' };
  const expiresAt = Number(ticket.expiresAt);
  if (Number.isFinite(expiresAt) && Number(now) >= expiresAt) {
    return { ok: false, code: 'GRANT_EXPIRED', reason: `the ticket expired at ${expiresAt}` };
  }
  if (levelGates(level, kind) !== true) {
    return { ok: false, code: 'GRANT_KIND_NOT_GATED', reason: `level "${String(level)}" does not gate kind "${String(kind)}", so a ticket for it authorises nothing` };
  }
  if (levelGates(ticket.grantedAtLevel, kind) !== true) {
    return { ok: false, code: 'GRANT_LEVEL_TOO_LOW', reason: `the ticket was granted at level "${String(ticket.grantedAtLevel)}", which does not gate "${String(kind)}" either` };
  }
  return { ok: true, code: 'LEVEL_OK', reason: `granted at "${String(ticket.grantedAtLevel)}" for kind "${String(kind)}", still within the current level "${String(level)}"` };
}
