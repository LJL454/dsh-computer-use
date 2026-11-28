import { randomBytes } from 'node:crypto';
/**
 * Pending actions, one-shot tickets and scope preapprovals（方案 P0-4 第 3–6 步）.
 *
 * The rules this store exists to keep, each of which is a way an approval system goes wrong:
 *
 *   * **a ticket is for one action, not for a kind of action.** The ticket carries the action hash and
 *     the target fingerprint; presenting it for a *different* click, a different window, or a batch
 *     whose steps changed is a refusal, not a warning;
 *   * **one consumption.** `consume` is a single synchronous check-and-set: two concurrent calls
 *     presenting the same ticket cannot both succeed, because JavaScript runs one of them first and
 *     the record is already marked;
 *   * **epochs travel with the ticket.** A grant, a policy edit, a registry change, or a different turn
 *     invalidates it. An approval for "the world as it was" is not an approval for the world now;
 *   * **a preapproval is a different animal.** It says "these actions on this object until then, this
 *     many times" — it is never a one-shot ticket that got reused, and a one-shot ticket never
 *     becomes one;
 *   * **bounded.** Every table has a limit, so a model that spams refusals cannot grow the store.
 *
 * Deliberately not here: *who* is allowed to call `issue`. That question belongs to the caller (the
 * panel route, a future host adapter). This module records the approver it was told about so the
 * receipt can say where a ticket came from — it cannot verify a human.
 */
import { ACTION_DECISIONS } from './action-decision.mjs';

export const APPROVAL_CODES = Object.freeze([
  'APPROVAL_OK',
  'APPROVAL_PENDING',
  'APPROVAL_REQUIRED',
  'APPROVAL_UNKNOWN_TICKET',
  'APPROVAL_TICKET_CONSUMED',
  'APPROVAL_TICKET_EXPIRED',
  'APPROVAL_ACTION_CHANGED',
  'APPROVAL_TARGET_CHANGED',
  'APPROVAL_OWNER_CHANGED',
  'APPROVAL_TURN_CHANGED',
  'APPROVAL_EPOCH_STALE',
  'APPROVAL_POLICY_STALE',
  'APPROVAL_REGISTRY_STALE',
  'APPROVAL_PREAPPROVAL_UNKNOWN',
  'APPROVAL_PREAPPROVAL_EXHAUSTED',
  'APPROVAL_PREAPPROVAL_EXPIRED',
  'APPROVAL_PREAPPROVAL_SCOPE',
  'HANDOFF_REQUIRED',
  'APPROVAL_BAD_REQUEST',
]);

/**
 * @param options.now - injectable clock (tests).
 * @param options.ttlMs - how long one ticket lives.
 * @param options.limits - table sizes; every table is bounded on purpose.
 */
export function createApprovalStore({ now = Date.now, ttlMs = 120_000, limits = {}, verifyReceipt = null } = {}) {
  const pendingLimit = Math.max(8, Number(limits.pending) || 64);
  const ticketLimit = Math.max(8, Number(limits.tickets) || 256);
  const preapprovalLimit = Math.max(8, Number(limits.preapprovals) || 64);
  const defaultTtl = Math.max(1_000, Number(ttlMs) || 120_000);

  /** pendingActionId → record */
  const pending = new Map();
  /** ticketId → record */
  const tickets = new Map();
  /** preapprovalId → record */
  const preapprovals = new Map();
  let sequence = 0;
  const stamp = () => `${(sequence += 1).toString(36)}-${Math.floor(now()).toString(36)}`;

  const trim = (map, limit) => {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  /** Record a pending action so a human (or a host channel) can be asked about it later. */
  function beginPending({ sessionId = '', turnId = null, intent = null, steps = 1, executedIndex = 0, ttl = null } = {}) {
    if (intent === null || typeof intent?.actionHash !== 'string') {
      return { ok: false, code: 'APPROVAL_BAD_REQUEST', reason: 'a pending action needs a normalised intent (with an action hash)' };
    }
    const pendingActionId = `pa-${stamp()}`;
    const record = {
      pendingActionId,
      sessionId: String(sessionId ?? ''),
      originTurnId: turnId === null || turnId === undefined ? null : String(turnId),
      actionHash: String(intent.actionHash),
      targetFingerprint: intent.targetFingerprint ?? null,
      intent,
      steps: Math.max(1, Math.floor(Number(steps) || 1)),
      executedIndex: Math.max(0, Math.floor(Number(executedIndex) || 0)),
      createdAt: now(),
      expiresAt: now() + (ttl !== null && Number.isFinite(Number(ttl)) ? Math.max(1_000, Number(ttl)) : defaultTtl),
      ticketId: null,
    };
    pending.set(pendingActionId, record);
    trim(pending, pendingLimit);
    return { ok: true, code: 'APPROVAL_PENDING', pendingActionId, record: { ...record } };
  }

  /** The live pending action for a session + action hash, if there is one. */
  function findPending({ sessionId = '', actionHash = '' } = {}) {
    for (const record of pending.values()) {
      if (record.expiresAt <= now()) continue;
      if (record.sessionId !== String(sessionId ?? '')) continue;
      if (record.actionHash !== String(actionHash ?? '')) continue;
      return { ...record };
    }
    return null;
  }

  /**
   * Issue the one ticket for a pending action.
   *
   * @param input.pendingActionId - which action is being approved.
   * @param input.approver - where the approval came from (`panel`, `host`, …); recorded, not trusted.
   * @param input.epochs - `{ authEpoch, policyVersion, registryEpoch }` at approval time.
   */
  function issueTicket({ pendingActionId = '', approver = 'unknown', epochs = {}, sessionId, receipt = null } = {}) {
    const record = pending.get(String(pendingActionId));
    if (record === undefined) {
      return { ok: false, code: 'APPROVAL_UNKNOWN_TICKET', reason: `there is no pending action ${String(pendingActionId)}` };
    }
    if (sessionId !== undefined && record.sessionId !== String(sessionId)) return { ok: false, code: 'APPROVAL_OWNER_CHANGED', reason: 'pending action belongs to another session' };
    if (record.expiresAt <= now()) {
      pending.delete(record.pendingActionId);
      return { ok: false, code: 'APPROVAL_TICKET_EXPIRED', reason: 'that pending action expired before it was decided' };
    }
    if (verifyReceipt && !verifyReceipt(receipt, { sessionId: record.sessionId, pendingActionId: record.pendingActionId, actionHash: record.actionHash, epochs: { authEpoch: String(epochs.authEpoch ?? ''), policyVersion: String(epochs.policyVersion ?? ''), registryEpoch: String(epochs.registryEpoch ?? '') } })) return { ok: false, code: 'APPROVAL_AUTHORITY_REQUIRED', reason: 'a signed host owner decision for this action is required' };
    if (record.ticketId !== null) {
      // 一个 pending 只发一张票：重复点"批准"不该换来第二张可以再用一次的东西。
      const existing = tickets.get(record.ticketId);
      if (existing !== undefined && existing.consumedAt === null) {
        return { ok: true, code: 'APPROVAL_OK', ticketId: record.ticketId, reused: true, ticket: { ...existing } };
      }
      return { ok: false, code: 'APPROVAL_TICKET_CONSUMED', reason: 'this pending action already produced a ticket that has been used' };
    }
    const ticketId = `tk-${randomBytes(24).toString('base64url')}`;
    const ticket = {
      ticketId,
      kind: 'single-action',
      pendingActionId: record.pendingActionId,
      ownerSession: record.sessionId,
      originTurnId: record.originTurnId,
      resumeLinkId: null,
      actionHash: record.actionHash,
      targetFingerprint: record.targetFingerprint,
      authEpoch: String(epochs.authEpoch ?? ''),
      policyVersion: String(epochs.policyVersion ?? ''),
      registryEpoch: String(epochs.registryEpoch ?? ''),
      approver: String(approver),
      receipt: receipt === null ? null : structuredClone(receipt),
      issuedAt: now(),
      expiresAt: Math.min(record.expiresAt, now() + defaultTtl),
      consumedAt: null,
    };
    tickets.set(ticketId, ticket);
    record.ticketId = ticketId;
    trim(tickets, ticketLimit);
    return { ok: true, code: 'APPROVAL_OK', ticketId, ticket: { ...ticket } };
  }

  /**
   * Consume a ticket for one action. The only place a ticket can turn into a dispatch.
   *
   * @param input.ticketId - the ticket presented.
   * @param input.intent - the normalised intent of the action about to run.
   * @param input.sessionId, input.turnId - who is asking, now.
   * @param input.epochs - `{ authEpoch, policyVersion, registryEpoch }` now.
   */
  function consume({ ticketId = '', intent = null, sessionId = '', turnId = null, epochs = {} } = {}) {
    const ticket = tickets.get(String(ticketId));
    if (ticket === undefined) return { ok: false, code: 'APPROVAL_UNKNOWN_TICKET', reason: `no ticket ${String(ticketId)}` };
    if (verifyReceipt && !verifyReceipt(ticket.receipt, { sessionId: ticket.ownerSession, pendingActionId: ticket.pendingActionId, actionHash: ticket.actionHash, epochs: { authEpoch: ticket.authEpoch, policyVersion: ticket.policyVersion, registryEpoch: ticket.registryEpoch } })) return { ok: false, code: 'APPROVAL_AUTHORITY_REQUIRED', reason: 'the host approval receipt cannot be verified' };
    if (ticket.consumedAt !== null) {
      return { ok: false, code: 'APPROVAL_TICKET_CONSUMED', reason: `that ticket was already used at ${new Date(ticket.consumedAt).toISOString()}` };
    }
    if (ticket.expiresAt <= now()) {
      return { ok: false, code: 'APPROVAL_TICKET_EXPIRED', reason: 'that ticket expired before it was presented' };
    }
    if (ticket.ownerSession !== String(sessionId ?? '')) {
      return { ok: false, code: 'APPROVAL_OWNER_CHANGED', reason: 'that ticket belongs to a different session' };
    }
    const askingTurn = turnId === null || turnId === undefined ? null : String(turnId);
    if (ticket.originTurnId !== askingTurn && ticket.resumeLinkId === null) {
      return { ok: false, code: 'APPROVAL_TURN_CHANGED', reason: `that ticket was approved in turn ${String(ticket.originTurnId)} and is being presented in ${String(askingTurn)}; continuing across turns needs a host-verified resume link` };
    }
    if (intent === null || intent?.actionHash !== ticket.actionHash) {
      return { ok: false, code: 'APPROVAL_ACTION_CHANGED', reason: 'the action being dispatched is not the action that was approved (its parameters or target changed)' };
    }
    if (String(epochs.authEpoch ?? '') !== ticket.authEpoch) {
      return { ok: false, code: 'APPROVAL_EPOCH_STALE', reason: `the grant epoch is ${String(epochs.authEpoch)} but the ticket was issued under ${ticket.authEpoch}` };
    }
    if (String(epochs.policyVersion ?? '') !== ticket.policyVersion) {
      return { ok: false, code: 'APPROVAL_POLICY_STALE', reason: 'the app policy changed after that ticket was issued' };
    }
    if (String(epochs.registryEpoch ?? '') !== ticket.registryEpoch) {
      // 「批准时还没有 worker」不是一张作废的票：那时没有任何登记表可被换掉，动作的目标身份由
      // action hash + 目标指纹绑定，仍会被复核。等**知道**了代次再比，才不会让一次预热把用户的
      // 批准变成拒绝。空串与 `no-worker` 都是"当时不知道"。
      const unknownAtIssue = ticket.registryEpoch === '' || ticket.registryEpoch === 'no-worker';
      if (!unknownAtIssue) {
        return { ok: false, code: 'APPROVAL_REGISTRY_STALE', reason: 'the reference registry changed after that ticket was issued' };
      }
    }
    // 单次消费：这一行是同步的 check-and-set，两个并发呈现者不可能都成功。
    ticket.consumedAt = now();
    return { ok: true, code: 'APPROVAL_OK', ticket: { ...ticket } };
  }

  /**
   * A scope preapproval: "these actions on this object, until then, this many times".
   *
   * @param input.sessionId, input.scope - who, and the object/action scope (`{ hwnd, tools, kinds }`).
   * @param input.count - how many actions it covers; `null` means until expiry.
   */
  function grantPreapproval({ sessionId = '', scope = null, count = 1, ttl = null, approver = 'unknown' } = {}) {
    if (scope === null || typeof scope !== 'object') {
      return { ok: false, code: 'APPROVAL_BAD_REQUEST', reason: 'a preapproval needs a scope (which object, which actions)' };
    }
    const preapprovalId = `pre-${stamp()}`;
    const uses = count === null ? null : Math.max(1, Math.floor(Number(count) || 1));
    const record = {
      preapprovalId,
      sessionId: String(sessionId ?? ''),
      scope: { ...scope },
      usesLeft: uses,
      usesTotal: uses,
      approver: String(approver),
      createdAt: now(),
      expiresAt: now() + (Number.isFinite(Number(ttl)) ? Math.max(1_000, Number(ttl)) : defaultTtl),
    };
    preapprovals.set(preapprovalId, record);
    trim(preapprovals, preapprovalLimit);
    return { ok: true, code: 'APPROVAL_OK', preapprovalId, record: { ...record } };
  }

  /** Whether a live preapproval covers this intent. Does **not** consume it — `usePreapproval` does. */
  function findPreapproval({ sessionId = '', intent = null } = {}) {
    if (intent === null || typeof intent !== 'object') return null;
    for (const record of preapprovals.values()) {
      if (record.expiresAt <= now()) continue;
      if (record.usesLeft !== null && record.usesLeft <= 0) continue;
      if (record.sessionId !== String(sessionId ?? '')) continue;
      const scope = record.scope ?? {};
      if (Array.isArray(scope.tools) && !scope.tools.includes(String(intent.tool ?? ''))) continue;
      if (Array.isArray(scope.kinds) && !scope.kinds.includes(String(intent.kind ?? ''))) continue;
      if (scope.hwnd !== undefined && Number(scope.hwnd) !== Number(intent.targetFingerprint?.hwnd ?? 0)) continue;
      if (typeof scope.actionHash === 'string' && scope.actionHash !== intent.actionHash) continue;
      return { ...record };
    }
    return null;
  }

  /** Spend one use of a preapproval. Refuses when it is gone, exhausted or out of scope. */
  function usePreapproval({ preapprovalId = '', intent = null, sessionId = '' } = {}) {
    const record = preapprovals.get(String(preapprovalId));
    if (record === undefined) return { ok: false, code: 'APPROVAL_PREAPPROVAL_UNKNOWN', reason: 'no such preapproval' };
    if (record.expiresAt <= now()) return { ok: false, code: 'APPROVAL_PREAPPROVAL_EXPIRED', reason: 'that preapproval expired' };
    if (record.usesLeft !== null && record.usesLeft <= 0) return { ok: false, code: 'APPROVAL_PREAPPROVAL_EXHAUSTED', reason: 'that preapproval has no uses left' };
    if (record.sessionId !== String(sessionId ?? '')) return { ok: false, code: 'APPROVAL_OWNER_CHANGED', reason: 'that preapproval belongs to a different session' };
    const covered = findPreapproval({ sessionId, intent });
    if (covered === null || covered.preapprovalId !== record.preapprovalId) {
      return { ok: false, code: 'APPROVAL_PREAPPROVAL_SCOPE', reason: 'that preapproval does not cover this action' };
    }
    if (record.usesLeft !== null) record.usesLeft -= 1;
    return { ok: true, code: 'APPROVAL_OK', remaining: record.usesLeft, record: { ...record } };
  }

  /** Drop every live approval for one session (a revoke, or a turn that ended). */
  function revokeSession(sessionId) {
    const key = String(sessionId ?? '');
    let removed = 0;
    for (const [id, record] of [...pending]) {
      if (record.sessionId === key) { pending.delete(id); removed += 1; }
    }
    for (const [id, record] of [...tickets]) {
      if (record.ownerSession === key && record.consumedAt === null) { tickets.delete(id); removed += 1; }
    }
    for (const [id, record] of [...preapprovals]) {
      if (record.sessionId === key) { preapprovals.delete(id); removed += 1; }
    }
    return removed;
  }

  /** Drop everything (a policy version change invalidates every approval at once). */
  function revokeAll() {
    const removed = pending.size + tickets.size + preapprovals.size;
    pending.clear();
    tickets.clear();
    preapprovals.clear();
    return removed;
  }

  /** What the panel and `/status` can show. Secrets are not here because they were never stored. */
  function list(sessionId = null) {
    const key = sessionId === null ? null : String(sessionId);
    const pick = (record, owner) => (key === null || String(owner) === key);
    return {
      pending: [...pending.values()].filter((one) => pick(one, one.sessionId)).map((one) => ({
        pendingActionId: one.pendingActionId,
        sessionId: one.sessionId,
        originTurnId: one.originTurnId,
        actionHash: one.actionHash,
        tool: one.intent?.tool ?? '',
        action: one.intent?.action ?? '',
        parameters: structuredClone(one.intent?.params ?? {}),
        kind: one.intent?.kind ?? '',
        target: one.targetFingerprint,
        steps: one.steps,
        expiresAt: one.expiresAt,
        ticketId: one.ticketId,
      })),
      tickets: [...tickets.values()].filter((one) => pick(one, one.ownerSession)).map((one) => ({
        ticketId: one.ticketId,
        pendingActionId: one.pendingActionId,
        actionHash: one.actionHash,
        approver: one.approver,
        issuedAt: one.issuedAt,
        expiresAt: one.expiresAt,
        consumedAt: one.consumedAt,
        // 票绑定了什么，面板与诊断就要能看到什么：否则「这张票为什么不能用」只能靠猜。
        epochs: { authEpoch: one.authEpoch, policyVersion: one.policyVersion, registryEpoch: one.registryEpoch },
      })),
      preapprovals: [...preapprovals.values()].filter((one) => pick(one, one.sessionId)).map((one) => ({
        preapprovalId: one.preapprovalId,
        scope: one.scope,
        usesLeft: one.usesLeft,
        expiresAt: one.expiresAt,
        approver: one.approver,
      })),
    };
  }

  function counts() {
    return { pending: pending.size, tickets: tickets.size, preapprovals: preapprovals.size };
  }

  return { beginPending, findPending, issueTicket, consume, grantPreapproval, findPreapproval, usePreapproval, revokeSession, revokeAll, list, counts };
}

/** The four decisions, re-exported so a caller does not import two modules for one question. */
export { ACTION_DECISIONS };
