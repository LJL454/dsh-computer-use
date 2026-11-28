/**
 * Running observations in parallel — the parts that can go wrong（方案 R6–R10 的契约层）.
 *
 * Three separate promises, each with its own way of being broken:
 *
 *   * **R6 — only read-only components run together.** A capture next to a write is a race: the pixels
 *     may predate the keystroke or follow it, and nothing in the reply says which. So the planner puts
 *     reads in one wave and writes strictly after it, one at a time;
 *   * **R7/R9 — the timeline stays legible.** Components overlap, so "when was this true" has to be
 *     answerable per component, with the overlaps stated rather than smoothed away;
 *   * **R8/R10 — a ticket is spent once, and only where it was issued.** Consuming twice, or landing
 *     somewhere else than the scope recorded, is refused with a code that says which of the two it was.
 */
export const PARALLEL_CODES = [
  'PLAN_OK',
  'PLAN_WRITE_FORCED_SERIAL',
  'PLAN_EMPTY',
  'TIMELINE_OK',
  'TIMELINE_OVERLAP',
  'TICKET_OK',
  'TICKET_ALREADY_CONSUMED',
  'TICKET_SCOPE_MISMATCH',
  'TICKET_UNKNOWN',
];

const READ_ONLY_KINDS = new Set(['read']);
// 只接受真正的数字：`Number(null)` 是 0、`Number('')` 也是 0，用 `Number(...)` 判"有没有值"会把空值读成时间轴上的零点。
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const sameScope = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/**
 * Split components into waves: every read-only one may run together, anything else runs alone after.
 *
 * @param components - `[{name, kind: 'read'|'write'|'control', estimatedMs}]`.
 * @returns `{ok, code, waves: [[names]], serialized: [names], reason}`.
 */
export function planParallelObservation({ components = [] } = {}) {
  const list = (Array.isArray(components) ? components : []).filter((one) => one !== null && typeof one === 'object');
  if (list.length === 0) return { ok: true, code: 'PLAN_EMPTY', waves: [], serialized: [], reason: 'nothing to observe' };
  const reads = list.filter((one) => READ_ONLY_KINDS.has(String(one.kind ?? ''))).map((one) => String(one.name ?? ''));
  const rest = list.filter((one) => !READ_ONLY_KINDS.has(String(one.kind ?? ''))).map((one) => String(one.name ?? ''));
  const waves = [];
  if (reads.length > 0) waves.push(reads);
  // 写与读不同波：它们先后顺序会改变画面内容，并行等于把竞态写进回复。
  for (const name of rest) waves.push([name]);
  return {
    ok: true,
    code: rest.length > 0 ? 'PLAN_WRITE_FORCED_SERIAL' : 'PLAN_OK',
    waves,
    serialized: rest,
    reason: rest.length > 0
      ? `${reads.length} read(s) may run together; ${rest.length} non-read component(s) run one at a time after them`
      : `${reads.length} read-only component(s) may run together`,
  };
}

/**
 * Lay observed components on one timeline, keeping their own windows and stating the overlaps.
 *
 * @param components - `[{name, sampledFrom, sampledTo}]`.
 * @returns `{ok, code, entries, overlaps, span}` — `span` is display only, as in `mergeObservation`.
 */
export function collapseTimeline({ components = [] } = {}) {
  const entries = (Array.isArray(components) ? components : [])
    .map((one) => ({ name: String(one?.name ?? ''), from: num(one?.sampledFrom), to: num(one?.sampledTo) }))
    .filter((one) => one.from !== null && one.to !== null)
    .sort((left, right) => left.from - right.from);
  const overlaps = [];
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1];
    const current = entries[index];
    if (current.from < previous.to) overlaps.push({ between: [previous.name, current.name], overlapMs: previous.to - current.from });
  }
  const span = entries.length === 0
    ? null
    : { from: entries[0].from, to: Math.max(...entries.map((one) => one.to)) };
  return {
    ok: true,
    code: overlaps.length > 0 ? 'TIMELINE_OVERLAP' : 'TIMELINE_OK',
    entries,
    overlaps,
    span,
    displayOnly: true,
  };
}

/**
 * Spend a ticket once, and only where it was issued.
 *
 * @param ticket - `{id, scope, consumedAt}` as kept by the write log.
 * @param call - `{ticketId, scope}`.
 * @returns `{ok, code, reason}` — a second consumption is its own code, not "unknown ticket".
 */
export function consumeTicket({ ticket = null, call = {} } = {}) {
  if (ticket === null || typeof ticket !== 'object') {
    return { ok: false, code: 'TICKET_UNKNOWN', reason: `no ticket "${String(call.ticketId ?? '')}" was issued` };
  }
  // `null` 是"还没花掉"，不是 0 分——`Number(null)` 是 0，直接判有限会把每张新票都当成已使用。
  const spent = ticket.consumedAt === null || ticket.consumedAt === undefined ? null : num(ticket.consumedAt);
  if (spent !== null) {
    return { ok: false, code: 'TICKET_ALREADY_CONSUMED', reason: `the ticket was already spent at ${spent}; a replay needs a new confirmation` };
  }
  if (call.scope !== undefined && !sameScope(ticket.scope, call.scope)) {
    return { ok: false, code: 'TICKET_SCOPE_MISMATCH', reason: `the ticket was issued for ${JSON.stringify(ticket.scope ?? null)} and this call lands at ${JSON.stringify(call.scope ?? null)}` };
  }
  return { ok: true, code: 'TICKET_OK', reason: 'the ticket is unspent and the scope matches' };
}
