/**
 * Field-level summaries（方案 P1-9 第 4 步）.
 *
 * The byte budget has one failure mode that looks like success: a single record containing one huge
 * string (a window title from a page, a paste of a whole document, a stack trace) passes "the first
 * record must fit" while swallowing the entire allowance — and the fields after it never appear at
 * all. Cutting the string mid-way is worse still: the reader cannot tell a genuine short value from
 * a chopped one.
 *
 * So an oversized field is **summarised, not cut**:
 *
 *   * the value keeps a preview plus an exact `… [+N chars]` marker, so its type and schema stay
 *     valid and the reader sees the truncation;
 *   * the full text is returned separately in `spilled`, for the caller to put in a session-owned
 *     artifact it can name in a controlled way;
 *   * nothing is dropped silently — a field never disappears from the record.
 *
 * @param records - the records about to be rendered.
 * @param options.limit - longest string kept verbatim (default 512).
 * @param options.fields - per record, which fields to inspect (default: all top-level strings).
 * @returns `{ records, details, spilled }` — `records` is a copy, never the caller's array.
 */
export const FIELD_LIMIT_CHARS = 512;

export function summariseFields(records, { limit = FIELD_LIMIT_CHARS, fields = null } = {}) {
  const list = Array.isArray(records) ? records : [];
  const cap = Number.isFinite(Number(limit)) && Number(limit) >= 0 ? Math.floor(Number(limit)) : FIELD_LIMIT_CHARS;
  const details = [];
  const spilled = [];
  const out = list.map((record, index) => {
    if (record === null || typeof record !== 'object') return record;
    const names = typeof fields === 'function' ? fields(record) : (Array.isArray(fields) ? fields : Object.keys(record));
    let copy = null;
    for (const field of names) {
      const value = record[field];
      if (typeof value !== 'string' || value.length <= cap) continue;
      copy = copy ?? { ...record };
      const preview = `${value.slice(0, cap)}… [${value.length - cap} more chars]`;
      copy[field] = preview;
      details.push({ index, field, chars: value.length, kept: cap, marker: `… [${value.length - cap} more chars]` });
      spilled.push({ index, field, chars: value.length, text: value });
    }
    return copy ?? record;
  });
  return { records: out, details, spilled };
}
