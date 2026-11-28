/**
 * Layered retry decisions（方案 P1-7）.
 *
 * The old rule was one line: "idempotent read + TIMEOUT/WORKER_EXITED/START_TIMEOUT → retry once,
 * immediately". It was right about the important half — never replay a write — and it was wrong
 * about the rest, in ways that show up as flaky tasks rather than as bugs:
 *
 *   * a restart that needs 2 seconds to come up was retried in 0 ms, so the retry raced the same
 *     failure and the guidance said "try again" about something that had just been tried twice;
 *   * `HELPER_UNAVAILABLE` — the case the restart delay exists for — was not covered at all;
 *   * the retry did not consult the call's remaining budget, so a short-deadline call could spend
 *     its whole budget waiting for a retry it would never reach;
 *   * "failed twice" was not counted anywhere, so "retrying is useless for this failure" was not
 *     an observable fact.
 *
 * This module answers one question, in one place: **for this failure, this kind of call and the
 * time left, should we wait how long before exactly one more attempt?** Saying no is a normal
 * answer and carries a reason — that is what a caller needs in order to stop retrying a fact
 * about the desktop.
 *
 * Deliberate boundaries:
 *
 *   * **A write is never replayed here.** Not "unless the code looks safe": the call has to be a
 *     read, or the failure has to prove nothing was dispatched (`delivery: not_sent`) for the one
 *     family where that is knowable. `delivery: unknown` means it may have happened.
 *   * **The plan does not sleep.** It says how long; `awaitRetry` does the waiting and is
 *     cancellable, so a stop or a closed turn ends the wait instead of being ignored for 2 s.
 *   * **The budget is shared, not refreshed.** `remainingMs` comes from the caller's own deadline.
 *     A retry never resets it.
 */

/** Failures that are terminal for this call: retrying them repeats a decision, not a transport. */
const TERMINAL = new Set([
  'ABORTED',
  'CANCELLED',
  'TURN_CLOSED',
  'TARGET_DENIED_BY_POLICY',
  'PROTOCOL_MISMATCH',
  'BAD_REQUEST',
  'UNSUPPORTED_PLATFORM',
  'OVERLAY_NOT_READY',
]);

/** Failures that mean the transport died. For a read, a fresh worker may simply succeed. */
const TRANSPORT = new Set([
  'TIMEOUT',
  'START_TIMEOUT',
  'WORKER_EXITED',
  'SPAWN_FAILED',
  'TRANSPORT',
  'NO_WORKER_SCRIPT',
  'DRIVER_EXIT',
]);

/** How long a restarted worker is given before the retry is attempted. */
export const TRANSPORT_RETRY_DELAY_MS = 2000;
/** The helper family uses a shorter beat: it is a local process, not a session restart. */
export const HELPER_RETRY_DELAY_MS = 200;
/** Clipboard contention clears in milliseconds; waiting seconds would only extend it. */
export const CLIPBOARD_RETRY_DELAY_MS = 300;
/**
 * After the wait, an attempt still needs time to be an attempt (方案 K01 / P1-7 第 4 条).
 *
 * Waiting 2 s and then discovering there is 0 ms left to try is the failure mode this number
 * exists for: the retry would spend the caller's whole budget on a wait it can never use, and the
 * error would say "retried" about something that was never sent. 250 ms is a floor for "a request
 * can be written and answered locally", not a performance claim.
 */
export const MIN_ATTEMPT_BUDGET_MS = 250;

/**
 * Decide one retry.
 *
 * @param input.command - backend command (only used to explain the decision).
 * @param input.code - the failure's `code`, when it has one.
 * @param input.delivery - 'not_sent' | 'dispatched' | 'unknown'. `unknown` is treated as
 *   "it may have happened", which for a write means no retry.
 * @param input.idempotent - whether repeating this call is free of side effects.
 * @param input.readOnly - whether this call only observes (some retries are safe only for reads).
 * @param input.attempt - how many extra attempts have already been made (0 on the first failure).
 * @param input.remainingMs - the call's remaining budget; `Infinity` when unbounded.
 * @returns `{retry, delayMs, maxAttempts, family, reason, attempt, code, delivery}` — `retry:
 *   false` always carries a `reason` a human can act on.
 */
export function retryPlan({
  command = '',
  code = '',
  delivery = 'unknown',
  idempotent = false,
  readOnly = false,
  attempt = 0,
  remainingMs = Number.POSITIVE_INFINITY,
  minAttemptMs = MIN_ATTEMPT_BUDGET_MS,
} = {}) {
  const failureCode = String(code ?? '');
  const attemptCount = Math.max(0, Math.floor(Number(attempt) || 0));
  const budget = Number.isFinite(Number(remainingMs)) ? Math.max(0, Number(remainingMs)) : Number.POSITIVE_INFINITY;
  const usableAttemptMs = Math.max(0, Number(minAttemptMs) || 0);
  const base = { command: String(command), code: failureCode, delivery: String(delivery), attempt: attemptCount };
  const refuse = (reason, family = 'none') => ({ ...base, retry: false, delayMs: 0, maxAttempts: 0, family, reason });
  const allow = (family, delayMs, maxAttempts, reason) => {
    if (attemptCount >= maxAttempts) {
      return refuse(`already retried ${attemptCount} time(s); this is a fact about the desktop, not about the attempt`, family);
    }
    // A retry that cannot finish before the deadline spends the caller's budget on a wait it can
    // never use. Refusing here is what keeps "the deadline" honest. The delay alone is not enough:
    // an attempt still needs a moment of its own, or the plan would queue a wait whose only
    // possible outcome is a second refusal from the clock.
    if (budget < delayMs + usableAttemptMs) {
      return refuse(`${Math.round(budget)} ms remain and the ${family} retry waits ${delayMs} ms plus at least ${usableAttemptMs} ms to attempt, so it would not be attempted before the deadline`, family);
    }
    return { ...base, retry: true, delayMs, maxAttempts, family, reason };
  };

  if (failureCode !== '' && TERMINAL.has(failureCode)) {
    return refuse('this failure is a decision, not a transport fault; repeating it would repeat the decision');
  }
  if (failureCode === 'SPAWN_FAILED' && delivery === 'not_sent') {
    if (!idempotent) return refuse('a write is never automatically replayed after startup failure');
    return allow('helper', HELPER_RETRY_DELAY_MS, 2, 'process creation failed before readiness or dispatch; at most two bounded helper retries');
  }
  if (TRANSPORT.has(failureCode)) {
    if (!idempotent) {
      return refuse('a write may already have happened; only an observation can tell, so it is not replayed');
    }
    return allow('transport', TRANSPORT_RETRY_DELAY_MS, 1, 'the worker was restarted; a fresh one may simply answer');
  }
  if (failureCode === 'HELPER_UNAVAILABLE') {
    if (delivery !== 'not_sent') {
      return refuse('the helper may have received the call, so it is not repeated');
    }
    if (!idempotent) {
      return refuse('only a read is repeated against a helper that may have been mid-call');
    }
    return allow('helper', HELPER_RETRY_DELAY_MS, 2, 'a helper that has not been dispatched to can be asked twice more');
  }
  if (failureCode === 'POINTER_NOT_SETTLED') {
    if (!readOnly) {
      return refuse('the pointer did not settle after a write; repeating the write is exactly what must not happen');
    }
    return allow('pointer', 0, 1, 'a read can look again once the pointer has stopped moving');
  }
  if (failureCode === 'CLIPBOARD_BUSY') {
    if (delivery !== 'not_sent') {
      return refuse('the clipboard may already hold the new content; read it before writing again');
    }
    return allow('clipboard', CLIPBOARD_RETRY_DELAY_MS, 1, 'a clipboard that could not be opened was not written to');
  }
  if (delivery === 'dispatched') {
    return refuse('the call reached the desktop; nothing is retried without verifying the result first');
  }
  return refuse('this failure has no automatic retry; observe again and decide from what you see');
}

/**
 * Wait for the plan's delay, unless the caller cancels or a stop arrives.
 *
 * @param plan - the result of `retryPlan`.
 * @param options.signal - abort signal; aborting rejects with `code: 'ABORTED'`.
 * @param options.sleep - injectable timer (tests; default `setTimeout` in a promise).
 * @returns resolves when the delay has passed.
 */
export async function awaitRetry(plan, { signal, sleep } = {}) {
  const delayMs = Math.max(0, Number(plan?.delayMs) || 0);
  const wait = typeof sleep === 'function'
    ? sleep
    // Deliberately **not** unref'd: this timer is the caller's own progress, not housekeeping.
    // An unref'd timer can be dropped when nothing else holds the loop open, and then the await
    // this function returns never settles — a retry wait that silently becomes a hang (or, in a
    // one-shot verification run, an exit with "unsettled top-level await").
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const abortError = () => {
    const error = new Error('the retry wait was cancelled, so nothing more was sent');
    error.code = 'ABORTED';
    error.delivery = 'not_sent';
    return error;
  };
  if (signal?.aborted === true) throw abortError();
  if (delayMs <= 0) return;
  let onAbort = null;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([wait(delayMs), aborted]);
  } finally {
    if (onAbort !== null) signal?.removeEventListener?.('abort', onAbort);
  }
}

/** The policy, in the form `computer_help` and the generated docs publish. */
export function describeRetryPolicy() {
  return [
    { family: 'transport', codes: [...TRANSPORT], delayMs: TRANSPORT_RETRY_DELAY_MS, maxAttempts: 1, requires: 'idempotent (read)' },
    { family: 'helper', codes: ['HELPER_UNAVAILABLE', 'SPAWN_FAILED'], delayMs: HELPER_RETRY_DELAY_MS, maxAttempts: 2, requires: 'delivery=not_sent and idempotent; SPAWN_FAILED takes this branch before transport' },
    { family: 'pointer', codes: ['POINTER_NOT_SETTLED'], delayMs: 0, maxAttempts: 1, requires: 'read-only call' },
    { family: 'clipboard', codes: ['CLIPBOARD_BUSY'], delayMs: CLIPBOARD_RETRY_DELAY_MS, maxAttempts: 1, requires: 'delivery=not_sent' },
    { family: 'never', codes: [...TERMINAL], delayMs: 0, maxAttempts: 0, requires: 'terminal failures are never repeated' },
  ];
}
