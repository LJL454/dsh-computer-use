/**
 * Merging an observation of several components（方案 P1-4 的并行观察规则）.
 *
 * The plan's warning is specific: components are sampled at different moments, so
 *
 *   * **each component reports its own sampling interval** — there is no single "observation time",
 *     and collapsing them into one timestamp is how a stale tree ends up looking as fresh as the
 *     picture next to it;
 *   * **actionability is per component** — a screenshot that succeeded does not make refs from a
 *     tree that failed actionable. Only refs whose own source is both successful and fresh are
 *     offered; everything else is withheld **with its reason**.
 *
 * The overall span exists for display ("this answer is about 10:04:31–10:04:31.4"), and is marked as
 * display-only so nobody builds a decision on it.
 */
export const WITHHOLD_REASONS = ['SOURCE_FAILED', 'SOURCE_STALE', 'SOURCE_UNKNOWN', 'NO_SAMPLING_WINDOW', 'NO_REFS'];

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * @param components - `[{ name, status: 'ok'|'failed'|'timeout'|'skipped', sampledFrom, sampledTo,
 *   confidence: 'fresh'|'stale'|'unknown', refs }]`.
 * @returns `{ components, actionable, withheld, span, displayOnly }`.
 */
export function mergeObservation({ components } = {}) {
  const list = Array.isArray(components) ? components : [];
  const summary = [];
  const actionable = [];
  const withheld = [];
  const starts = [];
  const ends = [];

  for (const [index, component] of list.entries()) {
    const name = String(component?.name ?? `component-${index}`);
    const status = String(component?.status ?? 'unknown');
    const confidence = String(component?.confidence ?? 'unknown');
    const from = num(component?.sampledFrom);
    const to = num(component?.sampledTo);
    if (from !== null) starts.push(from);
    if (to !== null) ends.push(to);
    const refs = Array.isArray(component?.refs) ? component.refs : [];
    const entry = {
      name,
      status,
      confidence,
      sampledFrom: from,
      sampledTo: to,
      ...(refs.length === 0 ? {} : { refCount: refs.length }),
    };

    let reason = '';
    if (refs.length === 0) reason = 'NO_REFS';
    else if (status !== 'ok') reason = 'SOURCE_FAILED';
    else if (from === null || to === null) reason = 'NO_SAMPLING_WINDOW';
    else if (confidence === 'stale') reason = 'SOURCE_STALE';
    else if (confidence !== 'fresh') reason = 'SOURCE_UNKNOWN';

    if (reason === '') {
      for (const ref of refs) actionable.push({ ...ref, source: name, sampledFrom: from, sampledTo: to });
      entry.actionable = refs.length;
    } else {
      if (refs.length > 0) {
        withheld.push({ source: name, reason, count: refs.length });
        entry.withheld = refs.length;
        entry.withholdReason = reason;
      }
    }
    summary.push(entry);
  }

  const span = starts.length === 0 || ends.length === 0
    ? null
    : { from: Math.min(...starts), to: Math.max(...ends) };

  return {
    components: summary,
    actionable,
    withheld,
    span,
    // 这个区间只用于展示"这份回答覆盖了哪一段时间"，不能拿来当任何组件的采样时刻。
    displayOnly: true,
  };
}
