/**
 * 晚到终态的记账（方案 P1-8 / 复核第 1 条）：把"这个 id 已经结算过"这件事做成可测的规则。
 *
 * 隔离本身在传输层已经成立——超时后 pending 条目被移除，晚到的 result 不会结算任何请求。问题是**没有账**：
 * 产品无法回答"那条结果是被丢了，还是根本没到"。这个模块就是那本账，规则足够小、足够纯，能单独测。
 */

/** 只留最近多少个已结算 id。追问更早的 id 没有意义，而无限集合本身就是泄漏。 */
export const ABANDONED_LIMIT = 64;

/**
 * @param options.limit - 覆盖上限（测试用）。
 * @param options.now - 时钟（诊断带时间）。
 */
export function createLateReplyTracker({ limit = ABANDONED_LIMIT, now = () => Date.now() } = {}) {
  /** id -> 结算时刻。Map 保序，所以淘汰就是"删最老的"。 */
  const settled = new Map();
  let late = 0;
  let unknownTerminals = 0;
  const recent = [];

  /** 记下"这个 id 已经结算过"。 */
  function remember(id) {
    const key = Number(id);
    if (!Number.isFinite(key)) return false;
    settled.delete(key); // 重新插入以刷新顺序（同一个 id 被再次结算也算最新）
    settled.set(key, now());
    while (settled.size > limit) {
      const oldest = settled.keys().next().value;
      if (oldest === undefined) break;
      settled.delete(oldest);
    }
    return true;
  }

  /**
   * 一条终态到了，但没人等它。返回它属于哪一类，并记账。
   *
   * @returns `'late'`（属于已结算的请求）或 `'unknown'`（从没结算过，可能是另一个连接的 id）。
   */
  function classify(id) {
    const key = Number(id);
    if (Number.isFinite(key) && settled.has(key)) {
      late += 1;
      recent.push({ at: now(), id: key, kind: 'late' });
      if (recent.length > 8) recent.splice(0, recent.length - 8);
      return 'late';
    }
    unknownTerminals += 1;
    recent.push({ at: now(), id: Number.isFinite(key) ? key : null, kind: 'unknown' });
    if (recent.length > 8) recent.splice(0, recent.length - 8);
    return 'unknown';
  }

  function stats() {
    return {
      settled: settled.size,
      limit,
      late,
      unknownTerminals,
      recent: recent.slice(),
      note: 'a late terminal is discarded: it settles nothing, it is only counted',
    };
  }

  return { remember, classify, stats };
}
