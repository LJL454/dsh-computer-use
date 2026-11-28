/**
 * Collection cap and paging decision for browser tabs（方案 P1-9，列表类回复的统一规则）.
 *
 * Kept out of the tool body so the rule can be tested without a browser: the decision is about a
 * list and two switches, nothing else.
 *
 * The three promises:
 *
 *   * a **cap** truncates collection and says so — `collected` plus a note that refuses to call the
 *     result "only these tabs";
 *   * **paging** is opt-in (`max_bytes`/`snapshot`/`cursor`), and it pages the list that was
 *     *enumerated*, not a fresh enumeration: re-enumerating loses or repeats records;
 *   * a **cursor without a snapshot** is refused, because a cursor means nothing outside the
 *     snapshot it was made for.
 *
 * @returns `{ visible, collected, truncatedByCap, note, wantsPaging, maxBytes }`.
 */
export function planTabCollection({ tabs, limit, configuredLimit, maxBytes, snapshot, cursor } = {}) {
  const list = Array.isArray(tabs) ? tabs : [];
  const collected = list.length;
  const requested = Number(limit);
  const configured = Number(configuredLimit);
  const cap = Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : (Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 0);
  const truncatedByCap = cap > 0 && collected > cap;
  const visible = truncatedByCap ? list.slice(0, cap) : list;
  const note = truncatedByCap
    ? `${collected} tab(s) were enumerated and the first ${visible.length} are shown (\`limit\`). Page with \`max_bytes\` for the rest — the list is not "only these tabs".`
    : '';
  const wantsPaging = maxBytes !== undefined || snapshot !== undefined || cursor !== undefined;
  if (wantsPaging && (snapshot === undefined || snapshot === '') && Number(cursor) > 0) {
    const error = new Error('[BAD_REQUEST] browser_state needs `snapshot` together with a non-zero `cursor`; a cursor only means something inside the snapshot it was made for');
    error.code = 'BAD_REQUEST';
    throw error;
  }
  const bytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : 4096;
  return { visible, collected, truncatedByCap, note, wantsPaging, maxBytes: bytes };
}
