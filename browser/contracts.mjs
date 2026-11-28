/** Small registration/rendering contracts; loading a desktop plugin needs no CDP engine. */
export const ACTION_BUDGET = Object.freeze({ defaultMs: 15000, maxMs: 60000 });
export function clampActionBudget(value) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return ACTION_BUDGET.defaultMs;
  return Math.min(ACTION_BUDGET.maxMs, Math.max(1000, Math.round(requested)));
}
export function browserWaitMs({ seconds, ms }) {
  if (seconds !== undefined && ms === undefined && Number.isFinite(seconds) && seconds >= 0.05 && seconds <= 30)
    return Math.round(seconds * 1000);
  if (seconds === undefined && Number.isInteger(ms) && ms >= 50 && ms <= 30_000) return ms;
  return 0;
}

export function effectiveActionBudget(timeoutMs, steps) {
  if (timeoutMs !== undefined) return clampActionBudget(timeoutMs);
  let impliedWaitMs = 0;
  for (const step of Array.isArray(steps) ? steps : []) {
    if (step?.action === 'wait') impliedWaitMs += browserWaitMs(step);
    if (step?.action === 'wait_for' && Number.isInteger(step.timeout_ms)) impliedWaitMs += step.timeout_ms;
  }
  return Math.min(ACTION_BUDGET.maxMs, Math.max(ACTION_BUDGET.defaultMs, impliedWaitMs + 5000));
}

export const BROWSER_ACTIONS = Object.freeze(['navigate', 'click', 'fill', 'type', 'upload', 'scroll', 'hover', 'press', 'select', 'tabs', 'wait_for', 'wait', 'state', 'viewport', 'window', 'dialog']);
export function formatBrowserNode(node) {
  const states = node.states.length > 0 ? ` [${node.states.join(',')}]` : '';
  const value = node.value === undefined || node.value === '' ? '' : ` = ${JSON.stringify(node.value)}`;
  return `${node.ref ? `[${node.ref}] ` : ''}${node.role} ${JSON.stringify(node.name)}${value}${states}`;
}
