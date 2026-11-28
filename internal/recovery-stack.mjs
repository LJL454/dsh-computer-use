/**
 * 恢复栈：把"这次会话改过、但活得比调用更久"的东西还回去（方案 P2-5 的"完整恢复栈"）.
 *
 * 为什么需要它：`viewport` 步骤会把页面按 375×812 排版，之后这个覆盖**一直生效**。调用方忘了 reset，
 * 或者会话就这么结束了，页面就永远停在手机宽度上——而没有任何一处代码记得"这是我设的，该由我收回"。
 * 同样的形状还有窗口被隐藏/最小化、以及任何"改了外部状态"的动作。
 *
 * 三条规则：
 *
 *   1. **LIFO**：后改的先还——先设 viewport 再隐藏窗口，收回时要先恢复窗口，否则操作落在看不见的页面上。
 *   2. **幂等**：同一个键只还一次。已经 reset 过的条目在设置点就被弹出，所以会话结束时不会再去清一遍
 *      （清一个别人设的覆盖是改变状态，不是恢复）。
 *   3. **失败要说，不抛**：恢复发生在会话收尾，那里没人接异常；失败被记下来并在 `/status` 里可见，
 *      因为"我以为还回去了，其实没有"正是这个栈要防的事。
 */

/** 一条记录最多留多少个待还动作（超过就丢最老的，并记下来）。 */
const DEFAULT_LIMIT = 32;

/**
 * @param options.limit - 最多记多少条待还动作。
 * @param options.now - 可注入时钟（测试）。
 * @param options.onError - 恢复失败时的观察者（默认静默；宿主传一个 logger）。
 */
export function createRecoveryStack({ limit = DEFAULT_LIMIT, now = () => Date.now(), onError = null } = {}) {
  /** @type {Array<{kind: string, key: string, label: string, undo: Function, at: number}>} */
  const entries = [];
  const history = [];
  let dropped = 0;

  const push = ({ kind, key, label = '', undo }) => {
    if (typeof undo !== 'function') return null;
    const entry = { kind: String(kind ?? 'unknown'), key: String(key ?? ''), label: String(label), undo, at: now() };
    entries.push(entry);
    while (entries.length > limit) {
      entries.shift();
      dropped += 1;
    }
    return entry;
  };

  /** 某个键的待还动作还在不在（reset 过就没有了）。 */
  const has = (key) => entries.some((one) => one.key === String(key));

  /** 弹出一个键（已经还过了，别再还一次）。 */
  const pop = (key) => {
    const at = entries.findIndex((one) => one.key === String(key));
    if (at < 0) return null;
    const [entry] = entries.splice(at, 1);
    return entry;
  };

  /**
   * 全部还回去（LIFO），并给出一份可读的结果。
   *
   * @param options.reason - 为什么要还（`session-end` / `dispose` / `revoke`），写进结果。
   * @returns `{reason, attempted, restored, failed, results}`。
   */
  async function runAll({ reason = 'unspecified' } = {}) {
    const pending = entries.splice(0).reverse();
    const results = [];
    let restored = 0;
    let failed = 0;
    for (const entry of pending) {
      try {
        await entry.undo();
        restored += 1;
        results.push({ kind: entry.kind, key: entry.key, label: entry.label, ok: true });
      } catch (error) {
        failed += 1;
        const message = String(error?.message ?? error).slice(0, 200);
        results.push({ kind: entry.kind, key: entry.key, label: entry.label, ok: false, error: message });
        if (typeof onError === 'function') {
          try { onError(error, entry); } catch { /* 观察者自己坏了也不能中断恢复 */ }
        }
      }
    }
    const report = { reason: String(reason), attempted: pending.length, restored, failed, results };
    history.push({ ...report, at: now() });
    while (history.length > 8) history.shift();
    return report;
  }

  return {
    push,
    has,
    pop,
    runAll,
    /** 诊断：还有多少待还、最近几次恢复的结果（不含任何页面内容）。 */
    describe() {
      return {
        pending: entries.map((one) => ({ kind: one.kind, key: one.key, label: one.label, at: one.at })),
        dropped,
        limit,
        history: history.map((one) => ({ reason: one.reason, attempted: one.attempted, restored: one.restored, failed: one.failed, at: one.at })),
      };
    },
  };
}
