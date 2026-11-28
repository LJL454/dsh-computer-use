/**
 * 会话登记：谁开着「电脑操作」、以及会话标识怎么归一化（9.txt §10 的"会话管理"那一块）。
 *
 * 授权是**按会话**、默认关闭的。把鼠标键盘交给模型比读文件大一步，所以它必须是一个用户为某一次
 * 对话打开、也能再关掉的东西——这正是输入框那个芯片表达的意思。授权本身存在这里（内存里，
 * DSH 重启即回到默认值，对一个能操控鼠标键盘的能力来说这个默认是刻意的）。
 *
 * 从 `index.js` 搬出来（§10 宿主半边拆分）：这块只有两个变量和三个函数，却是"每个入口最先问"
 * 的东西，独立成模块之后"谁能动桌面"这条线在一个文件里读得完。
 */

/**
 * 会话标识的归一化。
 *
 * 缺失/空值统一成 `''`（匿名会话）：匿名会话也要能被授权与记账，不能因为拿不到 id 就绕过门禁。
 * @param sessionId - 原始会话标识。
 * @returns 用于 Map 键的字符串。
 */
export const sessionKey = (sessionId) => (sessionId === undefined || sessionId === null ? '' : String(sessionId));

/**
 * 授权登记表：`sessionKey -> 显式授权`。**没有记录**表示"用部署默认值"，
 * 所以"关掉"必须显式写 `false`（见 `revoke`），而不是删掉记录。
 */
export function createSessions({ defaultEnabled }) {
  const grants = new Map();
  const subagentOptIns = new Set();
  const lineage = new Map();

  function remember(session) {
    const key = sessionKey(session?.id);
    if (!key) return;
    const header = session.header;
    if (lineage.has(key) && header?.origin === undefined) return;
    lineage.set(key, {
      parentSession: sessionKey(header?.parentSession),
      isSubagent: header?.origin === 'subagent',
      declaredDepth: Number(header?.delegationDepth) || 0,
    });
  }

  function resolveLineage(sessionId, lookup) {
    const selfKey = sessionKey(sessionId);
    const record = key => {
      if (!lineage.has(key)) {
        const session = lookup?.(key);
        if (sessionKey(session?.id) === key) remember(session);
      }
      return lineage.get(key);
    };
    const self = record(selfKey);
    if (!self?.isSubagent) return { selfKey, ownerKey: selfKey, isSubagent: false, depth: 0 };
    const ancestors = new Set([selfKey]);
    let parent = self.parentSession;
    while (parent && !ancestors.has(parent) && ancestors.size <= 10) {
      const next = record(parent);
      if (!next) break;
      if (!next.isSubagent) {
        return { selfKey, ownerKey: parent, isSubagent: true, depth: Math.max(ancestors.size, self.declaredDepth) };
      }
      ancestors.add(parent);
      parent = next.parentSession;
    }
    return { selfKey, ownerKey: null, isSubagent: true, depth: self.declaredDepth };
  }

  const subagents = () => [...lineage].filter(([, value]) => value.isSubagent).map(([key]) => key);
  function descendants(sessionId) {
    const ancestor = sessionKey(sessionId);
    const keys = new Set([ancestor]);
    for (const key of keys) {
      for (const [child, value] of lineage) {
        if (value.isSubagent && value.parentSession === key) keys.add(child);
      }
    }
    keys.delete(ancestor);
    return [...keys];
  }
  /**
   * 授权代次（方案 4.5 / PR07）：每次撤销 +1。
   *
   * 只靠"现在有没有授权"挡不住已经起跑的调用——它在撤权之前拿到的许可，在撤权之后依然会在
   * 某个 await 之后继续往下跑。代次让"许可"变成可比较的值：调用开始时记下它，真正派发前再比一次，
   * 不相等就说明这中间被撤过权，必须停。重新授权**不**回退代次，所以旧调用永远不会因为再次
   * 打开开关而复活。
   */
  const epochs = new Map();

  /**
   * 这个会话现在能不能用。
   * @param sessionId - 会话标识。
   * @returns 显式授权优先，否则用部署默认值。
   */
  const isEnabled = (sessionId) => grants.get(sessionKey(sessionId)) ?? defaultEnabled;

  /** 显式授权（芯片打开时）。代次不变：重新授权不复活旧调用。 */
  const grant = (sessionId) => grants.set(sessionKey(sessionId), true);

  /** 显式收回（芯片关闭、急停、会话被撤销时）。每次撤销都推进代次。 */
  const advanceEpoch = (key) => {
    const next = (epochs.get(key) ?? 0) + 1;
    epochs.set(key, next);
    return next;
  };
  const revoke = (sessionId) => {
    const key = sessionKey(sessionId);
    grants.set(key, false);
    subagentOptIns.delete(key);
    return advanceEpoch(key);
  };

  /** 这个会话当前的授权代次（从未撤销过是 0）。 */
  const epoch = (sessionId) => epochs.get(sessionKey(sessionId)) ?? 0;

  /** 这个会话是否有过显式授权记录（控制块要区分"关着"与"被停过"）。 */
  const hasExplicit = (sessionId) => grants.has(sessionKey(sessionId));

  /** 清掉一个会话的全部登记（会话销毁时）。同样推进代次，避免销毁后旧调用复活。 */
  const forget = (sessionId) => {
    const key = sessionKey(sessionId);
    const found = grants.delete(key);
    subagentOptIns.delete(key);
    lineage.delete(key);
    advanceEpoch(key);
    return found;
  };

  return {
    isEnabled, grant, revoke, epoch, advanceEpoch, hasExplicit, forget, defaultEnabled,
    remember, resolveLineage, subagents, descendants,
    isExplicitlyGranted: key => grants.get(sessionKey(key)) === true,
    isSubagentAllowed: key => subagentOptIns.has(sessionKey(key)),
    allowSubagents(key, allow) {
      if (allow) subagentOptIns.add(sessionKey(key));
      else subagentOptIns.delete(sessionKey(key));
    },
  };
}
