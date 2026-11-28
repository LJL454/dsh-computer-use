/**
 * 环境策略（契约 §5；方案第 62、107 行）.
 *
 * 方案要的是两段可测的判断，不是一套新的状态机：
 *
 *   第 62 行「执行与观看独立计时」：来宾 worker 独立驱动动作，观察窗口只订阅画面，**不能触发宿主输入、
 *   激活目标或阻塞执行**；连接丢失或画面过期时标明画面状态，**依赖新帧的写入暂停**。
 *   第 107 行「锁屏、注销与剪贴板」：父桌面锁屏时独立记录来宾是否仍连接、画面是否更新、动作是否可验证，
 *   未经该组合验收时**暂停视觉写入**；父会话注销结束子会话；**关闭可配置的剪贴板重定向**，用已知内容
 *   检测父剪贴板是否变化，若变化则分别排查重定向、实际同步配置和第三方程序，**不预设原因**。
 *
 * 从这个模块里**拿不到 IO**：它只回答"这一步能不能写/能不能看/剪贴板算不算干净"，并把自己依据的事实
 * 逐条摆在回执里（`facts`）。三个入口都是纯函数，`now` 注入。
 *
 * 两条口径必须写死，否则接线时一定会被合并成一个 `ok`：
 *
 *   * **连接健康 ≠ 动作结果已确认。** `facts.connectionHealthy` 与 `facts.outcomeConfirmed` 永远分列；
 *     `ENV_GUEST_DISCONNECTED` 与 `ENV_OUTCOME_UNKNOWN` 是两个码，不是一个。
 *   * **观察不等于输入。** `watch()` 的 `readOnly` 恒为 `true`，`forwarding !== 'none'` 直接拒，
 *     与画面新不新鲜无关——转发输入这件事没有"但是"。
 */

/** 契约 §5 的码 + 本模块的补充码（每条都在说一件别的事，不是给同一种失败换名字）。 */
export const ENV_CODES = Object.freeze([
  // decide()
  'ENV_ALLOWED',
  'ENV_PARENT_LOCKED_SUSPEND',
  'ENV_PARENT_LOGGED_OFF',
  'ENV_GUEST_DISCONNECTED',
  'ENV_FRAME_STALE',
  'ENV_OUTCOME_UNKNOWN',
  // clipboard()
  'ENV_CLIPBOARD_OFF',
  'ENV_CLIPBOARD_UNCHANGED',
  'ENV_CLIPBOARD_CHANGED',
  // watch()
  'ENV_WATCH_OK',
  'ENV_WATCH_STALE',
  'ENV_WATCH_FORWARDING_REFUSED',
  // 补充：入参不是"读/写"、父桌面状态本身不可用、剪贴板缺证据
  'ENV_ACTION_INVALID',
  'ENV_PARENT_STATE_UNKNOWN',
  'ENV_CLIPBOARD_UNVERIFIED',
]);

/** 画面多久算过期（毫秒）。方案没有给数字，这里给一个有依据的默认值并允许逐次覆盖。 */
export const DEFAULT_STALE_AFTER_MS = 1500;

/**
 * 父桌面状态读数的可用期（毫秒）。
 *
 * 锁屏状态是"上一次采样的结论"，不是此刻的事实。读数太旧时按"不知道"处理——不知道父桌面是否锁着，
 * 就不写。这条比契约多一句，但它防的正是方案第 107 行点名的那种事故。
 */
export const DEFAULT_PARENT_STATE_FRESH_MS = 15000;

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPositive = (value) => isFiniteNumber(value) && value > 0;

/** 摘要证据：非空字符串即可（探针算的是哪种摘要由它自己决定，这里只比"同不同"）。 */
const digestEvidence = (value) => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
};

/**
 * Build one environment policy.
 *
 * @param options.now - 注入的时钟（测试用）。
 * @param options.staleAfterMs - 画面过期阈值默认值（毫秒），可被单次调用覆盖。
 * @param options.parentStateFreshMs - 父桌面状态读数的可用期默认值（毫秒）。
 */
export function createEnvironmentPolicy({
  now = Date.now,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  parentStateFreshMs = DEFAULT_PARENT_STATE_FRESH_MS,
} = {}) {
  const frameBudget = isPositive(staleAfterMs) ? staleAfterMs : DEFAULT_STALE_AFTER_MS;
  const parentBudget = isPositive(parentStateFreshMs) ? parentStateFreshMs : DEFAULT_PARENT_STATE_FRESH_MS;

  /**
   * 画面新不新鲜：只有"报了一个非负的毫秒数且不超过预算"才算新鲜。
   * 没报、报了负数（时钟回拨）、报了 NaN，一律算不知道——不知道的画面就是过期的画面。
   */
  const frameVerdict = (frameAgeMs, budget) => {
    if (!isFiniteNumber(frameAgeMs) || frameAgeMs < 0) {
      return { fresh: false, age: isFiniteNumber(frameAgeMs) ? frameAgeMs : null, why: 'unknown' };
    }
    return { fresh: frameAgeMs <= budget, age: frameAgeMs, why: frameAgeMs > budget ? 'old' : 'fresh' };
  };

  const frameReason = (verdict, budget) => (verdict.why === 'unknown'
    ? `没有拿到画面年龄（frameAgeMs=${JSON.stringify(verdict.age)}）；画面新鲜度未知时按过期处理，依赖新帧的动作暂停`
    : `画面已经 ${verdict.age} 毫秒没更新（阈值 ${budget} 毫秒）；依赖新帧的写入暂停，先标明画面状态`);

  return {
    /** 画面过期阈值（毫秒），接线方拿它报状态。 */
    staleAfterMs: frameBudget,
    /** 父桌面状态读数的可用期（毫秒）。 */
    parentStateFreshMs: parentBudget,

    /**
     * 父桌面状态 → 这一步能不能做。
     *
     * 写操作的暂停条件各有独立码、按固定次序判定：父会话已注销 → 父桌面已锁屏 → 父状态不可用 →
     * 来宾断连 → 画面过期 → 结果未知。读操作只受画面新鲜度约束（方案第 62 行只对"依赖新帧的写入"
     * 要求暂停），也不受"结果未知"约束——读回来的东西不会因为结果未知而变成写。
     *
     * @param input.parent - `{ locked, sessionEnded, at }`；两个布尔都必须是显式的，`at` 可选。
     * @param input.guest - `{ connectionHealthy, frameAgeMs, outcomeConfirmed }`。
     * @param input.action - `'read'|'write'`。
     * @returns `{ ok, code, reason, suspend, action, at, facts }`。
     */
    decide({ parent, guest, action } = {}) {
      const at = now();
      const kind = action === 'read' ? 'read' : action === 'write' ? 'write' : null;
      if (kind === null) {
        return {
          ok: false,
          code: 'ENV_ACTION_INVALID',
          reason: `action 必须是 'read' 或 'write'（收到 ${JSON.stringify(action)}）；分不清读写就没法判断该不该暂停`,
          suspend: true,
          action: action === undefined ? null : action,
          at,
          facts: {},
        };
      }

      const parentFacts = parent !== null && typeof parent === 'object' ? parent : {};
      const guestFacts = guest !== null && typeof guest === 'object' ? guest : {};
      const parentLocked = typeof parentFacts.locked === 'boolean' ? parentFacts.locked : null;
      const parentSessionEnded = typeof parentFacts.sessionEnded === 'boolean' ? parentFacts.sessionEnded : null;
      const parentStateAgeMs = isFiniteNumber(parentFacts.at) ? at - parentFacts.at : null;
      const parentStateKnown = parentLocked !== null && parentSessionEnded !== null
        && (parentStateAgeMs === null || parentStateAgeMs <= parentBudget);
      const verdict = frameVerdict(guestFacts.frameAgeMs, frameBudget);
      const connectionHealthy = guestFacts.connectionHealthy === true;
      const connectionReported = typeof guestFacts.connectionHealthy === 'boolean';
      const outcomeConfirmed = guestFacts.outcomeConfirmed === true;

      const facts = {
        // 父桌面
        parentLocked,
        parentSessionEnded,
        parentStateAgeMs,
        parentStateFreshMs: parentBudget,
        parentStateKnown,
        // 来宾连接：健康是一个事实……
        connectionHealthy,
        connectionReported,
        // 画面
        frameAgeMs: verdict.age,
        frameFresh: verdict.fresh,
        staleAfterMs: frameBudget,
        // ……动作结果已确认是另一个事实，永不合并
        outcomeConfirmed,
        outcomeReported: typeof guestFacts.outcomeConfirmed === 'boolean',
        separateFacts: ['connectionHealthy', 'outcomeConfirmed'],
      };

      const reply = (ok, code, reason, suspend) => ({ ok, code, reason, suspend, action: kind, at, facts });

      if (kind === 'read') {
        if (verdict.fresh !== true) return reply(false, 'ENV_FRAME_STALE', frameReason(verdict, frameBudget), true);
        return reply(true, 'ENV_ALLOWED',
          '读操作：画面新鲜，允许只读观察；读不看父桌面锁屏、也不看动作结果是否已确认（那不是读的前置条件）', false);
      }

      if (parentSessionEnded === true) {
        return reply(false, 'ENV_PARENT_LOGGED_OFF',
          '父会话已注销：子会话/来宾随之结束，这一步不写；保留任务状态与恢复入口，不假装动作成功了', true);
      }
      if (parentLocked === true) {
        return reply(false, 'ENV_PARENT_LOCKED_SUSPEND',
          '父桌面已锁屏：未经"锁屏组合"验收时暂停视觉写入；解锁后刷新身份与观察再续做（方案第 107 行）', true);
      }
      if (parentStateKnown !== true) {
        return reply(false, 'ENV_PARENT_STATE_UNKNOWN',
          `父桌面状态不可用（locked=${JSON.stringify(parentLocked)}、sessionEnded=${JSON.stringify(parentSessionEnded)}、读数年龄=${JSON.stringify(parentStateAgeMs)} 毫秒/可用 ${parentBudget} 毫秒）；不知道就不写`, true);
      }
      if (!connectionHealthy) {
        return reply(false, 'ENV_GUEST_DISCONNECTED',
          connectionReported
            ? '来宾连接已断：停止接收写入；连接健康与动作结果已确认分列，断连只说明前者'
            : '来宾连接健康没有上报：没有证据就不写（缺证据不等于连接还在）', true);
      }
      if (verdict.fresh !== true) return reply(false, 'ENV_FRAME_STALE', frameReason(verdict, frameBudget), true);
      if (!outcomeConfirmed) {
        return reply(false, 'ENV_OUTCOME_UNKNOWN',
          '上一步动作结果未知：结果未知时不自动重放，只读回；连接健康仍单独记录，不因结果未知而改写连接事实', true);
      }
      return reply(true, 'ENV_ALLOWED',
        '父桌面未锁未注销、来宾连接健康、画面新鲜、上一步结果已确认：允许写', false);
    },

    /**
     * 剪贴板：默认关闭重定向；开启时看父剪贴板摘要有没有变。
     *
     * @param input.redirection - `'off'|'on'`；除 `'on'` 之外都按关闭处理（默认值就是关闭）。
     * @param input.parentDigestBefore / input.parentDigestAfter - 开启时必需的证据。
     * @returns `{ ok, code, reason, redirection, compared, at }`。
     */
    clipboard({ redirection = 'off', parentDigestBefore, parentDigestAfter } = {}) {
      const at = now();
      const enabled = redirection === 'on';
      if (!enabled) {
        return {
          ok: true,
          code: 'ENV_CLIPBOARD_OFF',
          reason: `剪贴板重定向默认关闭（收到 redirection=${JSON.stringify(redirection ?? null)}）；关闭时不比对摘要、也不建通道——跨机交接走任务目录，不靠剪贴板`,
          redirection: 'off',
          compared: false,
          at,
        };
      }
      const before = digestEvidence(parentDigestBefore);
      const after = digestEvidence(parentDigestAfter);
      if (before === null || after === null) {
        return {
          ok: false,
          code: 'ENV_CLIPBOARD_UNVERIFIED',
          reason: `重定向已开启，但缺少父剪贴板摘要（before=${before === null ? '缺失' : '有'}、after=${after === null ? '缺失' : '有'}）；没有证据不能声称父剪贴板没被改过`,
          redirection: 'on',
          compared: false,
          at,
        };
      }
      if (before !== after) {
        return {
          ok: false,
          code: 'ENV_CLIPBOARD_CHANGED',
          reason: `父剪贴板摘要从 ${before} 变成 ${after}。分别排查重定向、实际同步配置和第三方程序，不预设原因。`,
          redirection: 'on',
          compared: true,
          parentDigestBefore: before,
          parentDigestAfter: after,
          at,
        };
      }
      return {
        ok: true,
        code: 'ENV_CLIPBOARD_UNCHANGED',
        reason: `父剪贴板摘要前后一致（${before}）；这只说明已知内容没变，不能外推成"剪贴板通道是安全的"`,
        redirection: 'on',
        compared: true,
        parentDigestBefore: before,
        parentDigestAfter: after,
        at,
      };
    },

    /**
     * 观察通道：只读、不转发输入、画面多久算过期。
     *
     * `forwarding !== 'none'` 直接拒——普通远程桌面查看器只有在能禁用输入转发与剪贴板共享时才可用
     * （方案第 61 行）；这条判定先于画面新鲜度，因为"转发输入"再新鲜也不行。
     *
     * @param input.frameAgeMs - 最新画面多少毫秒前。
     * @param input.staleAfterMs - 本次的过期阈值（默认取工厂值）。
     * @param input.forwarding - `'none'` 之外的一切值都拒。
     * @returns `{ ok, code, reason, readOnly:true, ... }`。
     */
    watch({ frameAgeMs, staleAfterMs: perCall = frameBudget, forwarding = 'none' } = {}) {
      const at = now();
      const budget = isPositive(perCall) ? perCall : frameBudget;
      const verdict = frameVerdict(frameAgeMs, budget);
      const base = { readOnly: true, forwarding: forwarding === 'none' ? 'none' : String(forwarding), staleAfterMs: budget, frameAgeMs: verdict.age, at };
      if (forwarding !== 'none') {
        return {
          ok: false,
          code: 'ENV_WATCH_FORWARDING_REFUSED',
          reason: `观察通道不转发输入（forwarding=${JSON.stringify(base.forwarding)}）；观察窗口只订阅本任务画面，不触发宿主键鼠、不激活目标、不共享剪贴板`,
          ...base,
        };
      }
      if (verdict.fresh !== true) {
        return {
          ok: false,
          code: 'ENV_WATCH_STALE',
          reason: `${frameReason(verdict, budget)}；重新打开只显示同一任务的最新画面，不创建第二个应用实例，也不因画面过期终止执行`,
          ...base,
        };
      }
      return {
        ok: true,
        code: 'ENV_WATCH_OK',
        reason: `画面 ${verdict.age} 毫秒前更新（阈值 ${budget} 毫秒）；只读订阅，显隐只解除/恢复显示，不挂起执行`,
        ...base,
      };
    },
  };
}
