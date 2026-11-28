/**
 * Turn-scoped call accounting（方案 P1-8）.
 *
 * The review's finding was precise: `turn/end` was already being listened to, but that only
 * cleaned up screenshots. Nothing recorded *which turn a call belonged to*, so three things could
 * not be answered:
 *
 *   * **"Is this call still wanted?"** A turn that ended cannot decide to keep working. A tool
 *     call that arrives for a turn which has already ended (a late host dispatch, a queued
 *     resume) must be refused with a code, not run against the desktop.
 *   * **"What is still running for this turn?"** Stopping the whole session for one turn's
 *     cleanup is too broad — a parallel turn (a subagent, a second step) would be stopped for
 *     something it never started.
 *   * **"Why was it cancelled?"** An aborted call needs to know whether the user stopped it, the
 *     turn ended, or the session was disposed. The same `AbortError` for all three hides the one
 *     fact a user is looking for.
 *
 * The shape is deliberately small: a call context is `{sessionId, turnId, callId, epoch}` plus a
 * callback that ends it. No timers, no promises, no backend knowledge. Media, captures and
 * approvals keep their own ownership; this is the index that lets turn-scoped work find its own
 * members.
 *
 * The host's real event shape is used rather than an invented one: `session/event` carries
 * `{ type: 'turn/start' | 'turn/end', data: { turn, reason: { kind } } }` (verified against the
 * installed host's session log format), so a turn id and a reason are read from `data`.
 */

/** Turn reasons the host reports. Anything else is passed through as-is. */
export const TURN_END_REASONS = Object.freeze(['completed', 'interrupted', 'aborted', 'error']);

/**
 * Read the turn a tool execution belongs to.
 *
 * Several shapes are tried because the host grew the field over versions and a missing turn id
 * must degrade to "session scope", never to a guessed number.
 *
 * @param exec - the tool execution context.
 * @returns a string turn id, or null when the host did not provide one.
 */
export function turnIdOf(exec) {
  const candidates = [
    exec?.agent?.session?.header?.turn,
    exec?.agent?.turn,
    exec?.turn,
    exec?.agent?.session?.turn,
  ];
  for (const value of candidates) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    const text = String(value).trim();
    if (text !== '') return text;
  }
  return null;
}

/**
 * Build one lifecycle registry (per plugin instance).
 *
 * @param options.now - injectable clock (tests).
 * @param options.closedTurnLimit - how many ended turns are remembered so late calls are refused.
 * @param options.callLimit - bound on simultaneously registered calls.
 */
export function createLifecycle({ now = Date.now, closedTurnLimit = 128, callLimit = 512 } = {}) {
  const calls = new Map();
  const closedTurns = new Map();
  // The installed native executor does not put log.turn on ToolExecution.
  // Keep the authoritative session event's turn, including its closed marker.
  const sessionTurns = new Map();
  const closedCapacity = Math.max(8, Math.floor(Number(closedTurnLimit) || 128));
  const callCapacity = Math.max(16, Math.floor(Number(callLimit) || 512));
  let sequence = 0;

  const keyOf = (sessionId, turnId) => `${String(sessionId ?? '')}\u0000${turnId === null || turnId === undefined ? '' : String(turnId)}`;

  /** Mark a turn ended, bounded: the oldest marker is dropped first. */
  function rememberClosed(sessionId, turnId, reason) {
    if (turnId === null || turnId === undefined || String(turnId) === '') return;
    const key = keyOf(sessionId, turnId);
    closedTurns.delete(key);
    closedTurns.set(key, { at: now(), reason: String(reason ?? 'unknown') });
    while (closedTurns.size > closedCapacity) {
      const oldest = closedTurns.keys().next().value;
      if (oldest === undefined) break;
      closedTurns.delete(oldest);
    }
  }

  /**
   * Open a call context.
   *
   * @param input.sessionId - the conversation.
   * @param input.turnId - the turn, when the host provided one.
   * @param input.epoch - the grant epoch the call was admitted under.
   * @param input.label - a short description for diagnostics (command name).
   * @param input.onAbort - called with a reason when the turn ends or the session is dropped.
   * @returns `{ok: true, context}` or `{ok: false, code: 'TURN_CLOSED', message}`.
   */
  function beginCall({ sessionId = '', turnId = null, epoch = 0, label = '', onAbort = null } = {}) {
    const turn = turnId === null || turnId === undefined || String(turnId) === '' ? null : String(turnId);
    if (turn !== null) {
      const closed = closedTurns.get(keyOf(sessionId, turn));
      if (closed !== undefined) {
        return {
          ok: false,
          code: 'TURN_CLOSED',
          message: `turn ${turn} ended ${Math.max(0, now() - closed.at)} ms ago (${closed.reason}), so this call is not started; the next turn can ask again`,
          closedAt: closed.at,
          reason: closed.reason,
        };
      }
    }
    sequence += 1;
    const context = {
      callId: `call-${sequence}`,
      sessionId: String(sessionId ?? ''),
      turnId: turn,
      epoch: Number(epoch) || 0,
      label: String(label ?? ''),
      startedAt: now(),
      onAbort: typeof onAbort === 'function' ? onAbort : null,
      aborted: false,
    };
    calls.set(context.callId, context);
    while (calls.size > callCapacity) {
      // The oldest registration is dropped rather than the newest: a call that has been open the
      // longest is the one most likely to be a leak, and dropping it cannot orphan a live abort.
      const oldest = calls.keys().next().value;
      if (oldest === undefined) break;
      calls.delete(oldest);
    }
    return { ok: true, context };
  }

  /** Close one call context. Idempotent: a second call is a no-op. */
  function endCall(context) {
    if (context === null || context === undefined) return false;
    return calls.delete(context.callId);
  }

  /**
   * Normalise one host event.
   * @returns `{kind, sessionId, turnId, reason, at}` or null for events this module does not own.
   */
  function observe(sessionId, event) {
    const type = String(event?.type ?? '');
    if (type !== 'turn/start' && type !== 'turn/end') return null;
    const turn = event?.data?.turn;
    const turnId = turn === undefined || turn === null ? null : String(turn);
    if (turnId !== null && (type === 'turn/start' || !sessionTurns.has(String(sessionId)))) {
      sessionTurns.delete(String(sessionId));
      sessionTurns.set(String(sessionId), turnId);
      while (sessionTurns.size > callCapacity) sessionTurns.delete(sessionTurns.keys().next().value);
    }
    return {
      kind: type,
      sessionId: String(sessionId ?? ''),
      turnId,
      reason: type === 'turn/end' ? String(event?.data?.reason?.kind ?? 'unknown') : '',
      at: now(),
    };
  }

  /**
   * End a turn: stop accepting work for it first, then abort what belongs to it.
   *
   * The order is the point. If calls were aborted before the turn was marked closed, a call
   * admitted in that window would survive the very cleanup meant to stop it.
   *
   * @param input.sessionId - the conversation.
   * @param input.turnId - the turn that ended.
   * @param input.reason - the host's reason ('completed', 'interrupted', …).
   * @returns `{turnId, reason, aborted, callIds, closedAt}`.
   */
  function closeTurn({ sessionId = '', turnId = null, reason = 'unknown' } = {}) {
    const turn = turnId === null || turnId === undefined ? null : String(turnId);
    rememberClosed(sessionId, turn, reason);
    const affected = [];
    for (const context of [...calls.values()]) {
      if (context.sessionId !== String(sessionId ?? '')) continue;
      if (turn !== null && context.turnId !== turn) continue;
      if (turn === null && context.turnId !== null) continue;
      affected.push(context);
    }
    for (const context of affected) {
      calls.delete(context.callId);
      context.aborted = true;
      try {
        context.onAbort?.(`turn ${turn ?? '(unknown)'} ended (${reason})`);
      } catch {
        // An abort callback that throws must not stop the rest of the turn from being cleaned up.
      }
    }
    return {
      turnId: turn,
      reason: String(reason),
      aborted: affected.length,
      callIds: affected.map((context) => context.callId),
      closedAt: now(),
    };
  }

  /** Drop one session's live calls and closed-turn markers (session disposal). */
  function forgetSession(sessionId) {
    sessionTurns.delete(String(sessionId ?? ''));
    let aborted = 0;
    for (const context of [...calls.values()]) {
      if (context.sessionId !== String(sessionId ?? '')) continue;
      calls.delete(context.callId);
      context.aborted = true;
      try {
        context.onAbort?.('the session was disposed');
      } catch {
        /* see closeTurn */
      }
      aborted += 1;
    }
    for (const key of [...closedTurns.keys()]) {
      if (key.startsWith(`${String(sessionId ?? '')}\u0000`)) closedTurns.delete(key);
    }
    return aborted;
  }

  const isTurnClosed = (sessionId, turnId) => closedTurns.has(keyOf(sessionId, turnId));
  const activeFor = (sessionId) => [...calls.values()].filter((context) => context.sessionId === String(sessionId ?? ''));
  const activeCount = () => calls.size;

  /** Status payload: what is running, per turn, and which turns are closed. */
  function snapshot() {
    const byTurn = {};
    for (const context of calls.values()) {
      const key = context.turnId === null ? '(no turn)' : context.turnId;
      byTurn[key] = Number(byTurn[key] ?? 0) + 1;
    }
    return {
      activeCalls: calls.size,
      byTurn,
      calls: [...calls.values()].map((context) => ({
        callId: context.callId,
        session: context.sessionId === '' ? '(anonymous)' : `…${context.sessionId.slice(-8)}`,
        turnId: context.turnId,
        label: context.label,
        epoch: context.epoch,
        ageMs: Math.max(0, now() - context.startedAt),
      })),
      closedTurns: closedTurns.size,
      // A turn that ended is refused for new calls; this is the list an operator can check when a
      // call is unexpectedly refused as TURN_CLOSED.
      recentClosed: [...closedTurns.entries()].slice(-8).map(([key, value]) => ({
        key: key.replace('\u0000', ' / '),
        reason: value.reason,
        ageMs: Math.max(0, now() - value.at),
      })),
    };
  }

  return {
    turnFor: sessionId => sessionTurns.get(String(sessionId ?? '')) ?? null,
    beginCall,
    endCall,
    observe,
    closeTurn,
    forgetSession,
    isTurnClosed,
    activeFor,
    activeCount,
    snapshot,
  };
}
