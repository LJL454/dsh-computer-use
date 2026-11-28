/**
 * One call, one budget（方案 4.3 / K01）.
 *
 * The bug this module exists for is arithmetic, not architecture: the public call used to build
 * its budget as `actionTimeout + startTimeout`, then each retry spent `actionTimeout` again, and
 * `computer_observe` re-derived its own deadline from `Date.now()` while the capture it awaited
 * got a fresh `Math.max(1000, remaining)`. Every one of those additions is invisible in isolation
 * and together they mean a call with an 800 ms budget could run for 800 + startup + 800 ms.
 *
 * So the rules are stated once, here:
 *
 *   * the budget starts when the **public tool** is entered, not when the worker is asked. The
 *     admission gate, the policy check, the lease wait, the worker start, the retries and the
 *     attachment upload all spend from the same deadline;
 *   * `remainingMs()` is a question with one answer, measured on a **monotonic** clock. Wall-clock
 *     time is for log lines and expiry stamps only — a clock step must not hand back budget;
 *   * `budgetFor(defaultMs)` can only ever *shrink* the time it is given. There is no `max(...)`
 *     floor anywhere in this file, because "at least a second" is exactly how a 100 ms deadline
 *     becomes a 1.1 s call;
 *   * the terminal outcome is recorded **once** (`finishOnce`). A cancel that races a timeout is
 *     two descriptions of one ending, not two samples.
 *
 * Deliberately not here: any attempt to interrupt a blocked COM/WinRT call. A JS-side deadline
 * cannot unwind a synchronous native call, so the honest hard stop is the host supervisor that
 * kills the worker (P1-8 / R6). This module makes the deadline *visible and shared*; it does not
 * pretend to pre-empt code that cannot be pre-empted.
 */

/** Failure code for "the budget ran out". Not in retry.mjs's terminal list by accident: retrying a spent deadline cannot help. */
export const DEADLINE_CODE = 'DEADLINE_EXCEEDED';
/** Failure code for "someone asked for this call to stop" (Esc, revoke, turn end, stop). */
export const CANCELLED_CODE = 'ABORTED';

/**
 * The clock a call context runs on.
 *
 * `performance.now()` is monotonic by specification; `Date.now()` is not, and a call whose
 * remaining budget is computed from a wall clock gets *more* time when the machine's clock steps
 * backwards. Exported so a test can hand in its own.
 */
export function monotonicClock() {
  return {
    name: 'monotonic:performance.now',
    now: () => performance.now(),
  };
}

/** Wall-clock helper, used only for timestamps that a human reads later. */
function wallNow() {
  return Date.now();
}

function cancelledError(reason) {
  const error = new Error(
    reason === undefined || reason === null || String(reason) === ''
      ? 'the call was cancelled, so nothing more was sent to the desktop'
      : `the call was cancelled (${String(reason)}), so nothing more was sent to the desktop`,
  );
  error.code = CANCELLED_CODE;
  error.delivery = 'not_sent';
  error.cancelled = true;
  return error;
}

function deadlineError(remainingMs) {
  const error = new Error(
    `[${DEADLINE_CODE}] the call's budget was spent${Number.isFinite(remainingMs) ? ` (${Math.max(0, Math.round(remainingMs))} ms left)` : ''}, so nothing more was sent to the desktop; the steps that already ran did happen — observe again and give the next call a larger budget, or split it`,
  );
  error.code = DEADLINE_CODE;
  error.delivery = 'not_sent';
  error.deadlineExceeded = true;
  return error;
}

/**
 * Create the context for one public tool invocation.
 *
 * @param input.sessionId - the conversation the call belongs to.
 * @param input.turnId - the turn, when the host named one (null otherwise).
 * @param input.authEpoch - the grant epoch captured at admission.
 * @param input.timeoutMs - the **total** budget for the whole call.
 * @param input.clock - injectable monotonic clock (`{now(), name?}`); tests drive this.
 * @param input.signal - an outer abort signal (the tool execution's). Aborting it aborts this call.
 * @param input.authorize - called by `assertLive()`; throws the real authorization error.
 * @param input.turnOpen - called by `assertLive()`; throws the real turn/lifecycle error.
 * @param input.randomId - injectable id factory (tests).
 * @returns the context described above.
 */
export function createCallContext({
  sessionId = '',
  turnId = null,
  authEpoch = 0,
  timeoutMs = 0,
  clock = monotonicClock(),
  signal = null,
  authorize = null,
  turnOpen = null,
  randomId = null,
} = {}) {
  const requestedMs = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 0;
  const startedAt = clock.now();
  const deadlineAt = startedAt + requestedMs;
  const controller = new AbortController();
  const requestId = typeof randomId === 'function'
    ? String(randomId())
    : `call-${startedAt.toFixed(3)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  /** Wall-clock start, for receipts and logs only. Never used in a subtraction. */
  const startedWallAt = wallNow();
  let terminal = null;
  let abortReason = null;

  // Clamped on both sides: never negative (the deadline passed) and never more than the call was
  // given (a clock that jumps backwards must not hand out budget the caller never asked for).
  const remainingMs = () => Math.min(requestedMs, Math.max(0, deadlineAt - clock.now()));

  // An outer abort (Esc / revoke / turn end / a host cancel) becomes this call's abort, so every
  // place that only knows about `context.signal` still stops. The listener is removed in
  // `dispose()` — a long session would otherwise accumulate one listener per call.
  let onOuterAbort = null;
  if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
    if (signal.aborted === true) {
      abortReason = signal.reason ?? 'the caller aborted before the call started';
      controller.abort(abortReason);
    } else {
      onOuterAbort = () => {
        abortReason = signal.reason ?? 'the caller aborted';
        controller.abort(abortReason);
      };
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  const context = {
    kind: 'dsh-computer-use/call-context',
    requestId,
    sessionId: String(sessionId ?? ''),
    turnId: turnId === null || turnId === undefined ? null : String(turnId),
    authEpoch: Number(authEpoch) || 0,
    /** Total budget this call was given, in ms. */
    budgetMs: requestedMs,
    startedAt,
    startedWallAt,
    deadlineAt,
    clock: String(clock?.name ?? 'monotonic:performance.now'),
    signal: controller.signal,

    remainingMs,

    /** Whether anything has already been recorded as this call's ending. */
    get settled() {
      return terminal !== null;
    },

    /** How the call ended, or null while it is still running. */
    get outcome() {
      return terminal === null ? null : terminal.outcome;
    },

    /**
     * The part of the budget a stage may spend.
     *
     * Monotone in one direction only: `min(defaultMs, remaining)`. A stage that asks for 45 s with
     * 300 ms left gets 300 ms — which is the whole point, because the old `Math.max(1000, …)`
     * floor turned exactly that case into a 1 s overshoot.
     *
     * @param defaultMs - what this stage would take if the call had unlimited time.
     * @returns a non-negative number of ms; 0 means "do not start".
     */
    budgetFor(defaultMs) {
      const wanted = Number.isFinite(Number(defaultMs)) ? Math.max(0, Number(defaultMs)) : 0;
      return Math.max(0, Math.min(wanted, remainingMs()));
    },

    /**
     * The budget for a stage that must not start at all when too little is left.
     *
     * @param defaultMs - the stage's own preference.
     * @param floorMs - below this, the stage is refused rather than started and cut off.
     * @returns the usable budget, or 0 when the stage must not start.
     */
    budgetForStage(defaultMs, floorMs = 1) {
      const budget = context.budgetFor(defaultMs);
      return budget >= Math.max(0, Number(floorMs) || 0) ? budget : 0;
    },

    /**
     * Throw unless this call may still dispatch.
     *
     * Order matters: a cancel is reported as a cancel even when the clock has also run out, and
     * the authorization and turn checks run last so their messages are the ones a caller sees.
     */
    assertLive() {
      if (controller.signal.aborted === true) throw cancelledError(abortReason);
      if (clock.now() >= deadlineAt) throw deadlineError(remainingMs());
      if (typeof authorize === 'function') authorize();
      if (typeof turnOpen === 'function') turnOpen();
      return context;
    },

    /** Abort this call. Idempotent: the first reason wins, later ones are not allowed to rewrite it. */
    abort(reason) {
      if (controller.signal.aborted === true) return false;
      abortReason = reason ?? 'aborted';
      controller.abort(abortReason);
      return true;
    },

    /**
     * Record the terminal outcome exactly once.
     *
     * @param outcome - 'success' | 'cancelled' | 'timeout' | 'rejected' | 'driver_exit' | 'unknown'.
     * @param metrics - optional sink with `finish({outcome, totalMs, budgetMs})`.
     * @returns whether this call recorded the ending (false for every later attempt).
     */
    finishOnce(outcome, metrics = null) {
      if (terminal !== null) return false;
      const totalMs = Math.max(0, clock.now() - startedAt);
      terminal = { outcome: String(outcome ?? 'unknown'), totalMs, at: wallNow() };
      if (metrics !== null && metrics !== undefined && typeof metrics.finish === 'function') {
        try {
          metrics.finish({ outcome: terminal.outcome, totalMs, budgetMs: requestedMs });
        } catch {
          /* a metric sink may not break the ending it is describing */
        }
      }
      if (onOuterAbort !== null && signal !== null && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onOuterAbort);
        onOuterAbort = null;
      }
      return true;
    },

    /** Detach from the outer signal. Safe to call twice. */
    dispose() {
      if (onOuterAbort !== null && signal !== null && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onOuterAbort);
        onOuterAbort = null;
      }
    },

    /** A plain description for receipts and `/computer-use/status`. No clock handles. */
    describe() {
      return {
        requestId,
        sessionId: context.sessionId,
        turnId: context.turnId,
        budgetMs: requestedMs,
        remainingMs: Math.round(remainingMs()),
        elapsedMs: Math.round(Math.max(0, clock.now() - startedAt)),
        clock: context.clock,
        settled: terminal !== null,
        outcome: terminal === null ? null : terminal.outcome,
        totalMs: terminal === null ? null : Math.round(terminal.totalMs),
      };
    },
  };

  return context;
}

/**
 * The deadline error, for callers that need to raise one themselves (a stage that refuses to
 * start because nothing is left, rather than being cut off mid-flight).
 */
export function createDeadlineError(remainingMs) {
  return deadlineError(remainingMs);
}

/** The optional per-tool total-budget resolution shared by `withTrace` and the tools it wraps. */
export function resolveTotalBudget({
  named = 0,
  ownDefaultMs = 0,
  startupMs = 0,
  extraMs = 0,
  maximumMs = 0,
} = {}) {
  const namedMs = Number(named) > 0 ? Number(named) : 0;
  // A budget the caller named is the **total**: adding startup on top is the bug this file
  // documents. A default is a sum because nobody named one: the tool's own ceiling plus the
  // start it will need, so an unnamed call cannot be shorter than it used to be.
  const total = namedMs > 0
    ? namedMs + Math.max(0, Number(extraMs) || 0)
    : Math.max(0, Number(ownDefaultMs) || 0) + Math.max(0, Number(startupMs) || 0) + Math.max(0, Number(extraMs) || 0);
  const cap = Number(maximumMs) > 0 ? Number(maximumMs) : 0;
  return cap > 0 ? Math.min(total, cap) : total;
}
