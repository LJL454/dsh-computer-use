/**
 * 环境操作层（契约 §11）：`computer_app_session` 的 `watch` / `release` / `deliver` / `canWrite`.
 *
 * 这一层**不判定**任何环境事实。它只做三件事，每件都能单独数出来：
 *
 *   1. **把回执折成判定用的事实**：`watch` 把来宾 `capture` 的回执（`capturedAt`/`bytes`/…）折算成
 *      `frameAgeMs` 交给 `policy.watch(...)`。年龄**不夹紧**：`capturedAt` 在未来时年龄是负的，
 *      原样交出去，由策略按"新鲜度未知"处理——答案因此是确定的（`ENV_WATCH_STALE`），
 *      而不是被人为改成 `0` 之后变成一个好看的"新鲜"。
 *   2. **把依赖的答复原样带出**：`release` 沿用 `guest-bridge` 的三档词表
 *      （`confirmed | pending | not-required`）与 `releaseConfirmed`；`deliver` 只转发
 *      `guest-delivery` 的回执，补一个 `actionSent:false`。判定码、原因、交付账字段一律不改写。
 *   3. **失败不升格成成功**：`bridge.release` 抛错、`delivery.receive` 抛错、`policy.decide` 抛错，
 *      三种抛错分别按"待确认 / 未交付 / 不知道"记账，不编一个好看的成功码。
 *
 * 三条次序写死，因为它们不是"同一种失败换名字"：
 *
 *   * `watch` 的**转发拒绝先于一切**：`forwarding !== 'none'` 直接拒，连帧都不看——观察窗口只有在
 *     能关掉输入转发与剪贴板共享时才可用（方案第 61 行），这件事与画面新不新鲜无关。因此
 *     "没有帧 + 有人在转发"回的是 `ENV_WATCH_FORWARDING_REFUSED`，不是 `ENV_WATCH_NO_FRAME`。
 *   * `watch` 的 **`readOnly` 恒为 `true`**：四个码里没有任何一个是"可以转发"。
 *   * `deliver` 的 **`actionSent` 恒为 `false`**：交接产物没有往桌面投任何输入。它与 `release` 的
 *     `actionSent`（释放帧确实写出去了）是两个事实，别合并成一个"动过手"。
 *
 * 依赖（`policy` / `bridge` / `delivery`）与时钟全部注入，这一层自己不做 IO：环境策略、
 * 来宾释放状态、交付校验都不在这里重写一遍。
 */

/** `release` 的三档（与 `guest-bridge` 的 `GUEST_RELEASE_STATES` 同词表；测试里对着它比对防漂移）。 */
export const ENV_OPS_RELEASE_STATES = Object.freeze(['confirmed', 'pending', 'not-required']);

/** 本层会出现在 `watch` 回执里的码（契约 §11 的四个）。 */
export const ENV_OPS_WATCH_CODES = Object.freeze([
  'ENV_WATCH_OK',
  'ENV_WATCH_STALE',
  'ENV_WATCH_FORWARDING_REFUSED',
  'ENV_WATCH_NO_FRAME',
]);

/** 本层会出现在 `release` 回执里的码（契约 §11 的三个）。 */
export const ENV_OPS_RELEASE_CODES = Object.freeze([
  'GUEST_RELEASED',
  'GUEST_RELEASE_PENDING',
  'GUEST_RELEASE_NOT_REQUIRED',
]);

/** 四个入口的名字，接线方拿它做"注入了没有"的检查。 */
export const ENV_OPS_METHODS = Object.freeze(['watch', 'release', 'deliver', 'canWrite']);

/** 帧读数不出来的情形：没有帧、有帧但没有可解析的采集时刻、当前时间读不出来。 */
export const ENV_OPS_FRAME_PROBLEMS = Object.freeze(['frame-absent', 'captured-at-unreadable', 'clock-unusable']);

const TEXT = (value) => (value === undefined || value === null ? '' : String(value));
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPositive = (value) => isFiniteNumber(value) && value > 0;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const messageOf = (error) => (error instanceof Error ? error.message : TEXT(error));

/**
 * 回执里的采集时刻 → 毫秒。
 *
 * 只认三种写法：数字（**一律按毫秒读，不猜单位**）、`Date`、可被 `Date.parse` 解析的字符串
 * （契约 §9 给的就是 ISO）。纯数字串按毫秒读：如果调用方塞的是秒级 epoch，它会变成 1970 年，
 * 于是画面"过期"——宁可过期，也不能把 1970 年当成新帧。
 *
 * 读不出来就回 `null`：不知道采集时刻，就不知道画面年龄。
 */
function capturedAtMs(value) {
  if (isFiniteNumber(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    if (/^\d+$/.test(text)) {
      const ms = Number(text);
      return Number.isFinite(ms) ? ms : null;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 一次 `capture` 回执 → 画面年龄（毫秒）。
 *
 * `why` 说明这个年龄是怎么来的：`captured-at` 表示算出来了（可能是负数，表示帧在未来，原样保留）；
 * 另外两种表示没有可用的帧——契约要求这两种给 `ENV_WATCH_NO_FRAME`，而不是含糊的"过期"。
 */
function frameReading(frame, at) {
  if (!isPlainObject(frame)) return { ageMs: null, why: 'frame-absent' };
  const captured = capturedAtMs(frame.capturedAt);
  if (captured === null) return { ageMs: null, why: 'captured-at-unreadable' };
  if (!isFiniteNumber(at)) return { ageMs: null, why: 'clock-unusable' };
  return { ageMs: at - captured, why: 'captured-at' };
}

/**
 * 谁在说"观察通道要不要转发输入"。
 *
 * 契约 §11 的 `watch` 入参里没有 `forwarding`（工具面也不传它），所以默认就是 `'none'`——
 * 但只要调用方或回执自己报了别的值，就必须看得见、并且拒。来源也一并写进回执：
 * "依据谁说的"跟"拒了什么"一样重要。
 */
function resolveForwarding(explicit, frame) {
  if (explicit !== undefined && explicit !== null) return { value: explicit, source: 'input' };
  if (isPlainObject(frame) && frame.forwarding !== undefined && frame.forwarding !== null) {
    return { value: frame.forwarding, source: 'frame' };
  }
  return { value: 'none', source: 'default' };
}

/**
 * Build one environment-ops layer.
 *
 * @param options.policy - `internal/environment-policy.mjs` 的实例（`watch` / `decide` / `staleAfterMs`）。
 * @param options.bridge - `internal/guest-bridge.mjs` 的实例（只用到 `release`）。
 * @param options.delivery - `internal/guest-delivery.mjs` 的实例（只用到 `receive`）。
 * @param options.now - 注入的时钟（测试用）；非函数时退回 `Date.now`。
 */
export function createEnvironmentOps({ policy = null, bridge = null, delivery = null, now = Date.now } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;

  /** 本次判定的过期阈值：单次覆盖 → 策略工厂值 → 未知（`null`，不编一个默认值）。 */
  const budgetOf = (perCall) => {
    if (isPositive(perCall)) return perCall;
    return isFiniteNumber(policy?.staleAfterMs) ? policy.staleAfterMs : null;
  };

  return {
    /**
     * 观察：只读、不转发输入。
     *
     * @param input.sessionId / input.environmentId / input.connectionId - 观察对象（原样回填，便于回执对账）。
     * @param input.frame - 来宾 `capture` 的回执；`null`/缺 `capturedAt` 都是"没有可用的帧"。
     * @param input.forwarding - 可选；`'none'` 之外的一切值都拒（缺省 `'none'`）。
     * @param input.staleAfterMs - 可选；本次的过期阈值，透传给策略。
     * @returns `{ ok, code, readOnly:true, reason, frame, frameAgeMs, staleAfterMs, forwarding, at, … }`。
     */
    watch({ sessionId, environmentId, connectionId, frame, forwarding, staleAfterMs } = {}) {
      const at = clock();
      const reading = frameReading(frame, at);
      const pick = resolveForwarding(forwarding, frame);
      const label = pick.value === 'none' ? 'none' : String(pick.value);
      const base = {
        sessionId: TEXT(sessionId),
        environmentId: TEXT(environmentId),
        connectionId: TEXT(connectionId),
        readOnly: true,
        frame: isPlainObject(frame) ? frame : null,
        frameAgeMs: reading.ageMs,
        staleAfterMs: budgetOf(staleAfterMs),
        forwarding: label,
        forwardingSource: pick.source,
        at,
      };

      // 1) 转发拒绝先于一切：连帧都不用看。"再新鲜也不行"这条没有例外。
      if (label !== 'none') {
        return {
          ok: false,
          code: 'ENV_WATCH_FORWARDING_REFUSED',
          reason: `观察通道不转发输入（forwarding=${JSON.stringify(label)}，来源 ${pick.source}）；观察窗口只订阅本任务画面，不触发宿主键鼠、不激活目标、不共享剪贴板（方案第 61 行）`,
          ...base,
        };
      }

      // 2) 没有可用的帧：缺帧与缺采集时刻分开说，但都是"没法观察"，不是一个含糊的过期。
      if (reading.why !== 'captured-at') {
        const why = reading.why === 'frame-absent'
          ? '没有拿到画面回执（frame 缺失）'
          : reading.why === 'captured-at-unreadable'
            ? `画面回执里没有可解析的 capturedAt（收到 ${JSON.stringify(frame?.capturedAt ?? null)}）`
            : '当前时间读不出来，画面年龄算不了';
        return {
          ok: false,
          code: 'ENV_WATCH_NO_FRAME',
          reason: `${why}；没有采集时刻就没有画面年龄，也就没有可观察的画面状态——先 capture 再观察，不拿一帧来路不明的画面当证据`,
          frameProblem: reading.why,
          ...base,
        };
      }

      // 3) 交给策略判新鲜度：年龄原样交出去（负年龄=帧在未来，策略会按"未知"处理）。
      if (typeof policy?.watch !== 'function') {
        return {
          ok: false,
          code: 'ENV_WATCH_STALE',
          reason: '没有注入 policy.watch（环境策略没有接线）：画面新鲜度判不了，按过期处理，这一帧不要当成观察依据',
          frameProblem: null,
          ...base,
        };
      }
      let verdict;
      try {
        verdict = policy.watch({
          frameAgeMs: reading.ageMs,
          forwarding: 'none',
          ...(isPositive(staleAfterMs) ? { staleAfterMs } : {}),
        });
      } catch (error) {
        return {
          ok: false,
          code: 'ENV_WATCH_STALE',
          reason: `policy.watch 抛错（${messageOf(error)}）：画面新鲜度没有结论，按过期处理，不假设画面是新的`,
          frameProblem: null,
          ...base,
        };
      }
      const effectiveBudget = isFiniteNumber(base.staleAfterMs)
        ? base.staleAfterMs
        : (isFiniteNumber(verdict?.staleAfterMs) ? verdict.staleAfterMs : null);
      return {
        // 策略的结论原样带出：码、原因、它自己摆的事实都留着，只把本层恒真的字段盖上。
        ...verdict,
        ok: verdict?.ok === true,
        code: TEXT(verdict?.code),
        reason: TEXT(verdict?.reason),
        frameProblem: null,
        ...base,
        staleAfterMs: effectiveBudget,
      };
    },

    /**
     * 释放来宾侧输入：三档如实报，抛错不升格成"已释放"。
     *
     * @param input.connectionId - 来宾连接 id。
     * @param input.reason - 释放原因（透传给来宾）。
     * @returns `{ ok, code, releaseState, released, releaseConfirmed, reason, bridgeCode, threw, connectionId, at }`。
     */
    async release({ connectionId, reason = '' } = {}) {
      const at = clock();
      const subject = { connectionId: TEXT(connectionId) };
      const pending = (why, extra = {}) => ({
        ok: false,
        code: 'GUEST_RELEASE_PENDING',
        releaseState: 'pending',
        released: [],
        releaseConfirmed: false,
        reason: why,
        bridgeCode: null,
        threw: false,
        actionSent: null,
        note: '',
        ...subject,
        at,
        ...extra,
      });

      if (typeof bridge?.release !== 'function') {
        return pending('没有注入 bridge.release（来宾通道没有接线）：无法证明来宾释放了输入，按"待确认"记账，不当成已释放');
      }
      let receipt;
      try {
        receipt = await bridge.release({ connectionId, reason });
      } catch (error) {
        return pending(`bridge.release 抛错（${messageOf(error)}）：释放没有回执，按"待确认"记账；不知道释放成没成，就不说它成了`, { threw: true });
      }

      const reported = receipt?.releaseState;
      const released = Array.isArray(receipt?.released) ? receipt.released.map((one) => TEXT(one)) : [];
      // 三档只认来宾/通道自己说的那三档；说不上来的，按"有释放清单就算确认、否则待确认"降级——
      // 绝不在没有明说的情况下给出 `not-required`（那是"没有可释放的"，不是我们能替它断言的）。
      const state = ENV_OPS_RELEASE_STATES.includes(reported)
        ? reported
        : (released.length > 0 ? 'confirmed' : 'pending');
      const okSide = receipt?.ok === true && (state === 'confirmed' || state === 'not-required');
      const code = okSide
        ? (state === 'confirmed' ? 'GUEST_RELEASED' : 'GUEST_RELEASE_NOT_REQUIRED')
        : 'GUEST_RELEASE_PENDING';
      const bridgeReason = TEXT(receipt?.reason);
      const settled = state === 'confirmed'
        ? `来宾已释放输入（${released.join(', ') || '清单为空'}）；releaseConfirmed:true`
        : state === 'not-required'
          ? '来宾回了"没有可释放的输入"：这是"无需释放"，不是"释放成功"；两者在停止回执里必须分开'
          : `来宾/通道没有给出可确认的释放状态（releaseState=${JSON.stringify(reported ?? null)}）：按"待确认"记账`;
      return {
        // 通道的字段原样带出（released / releaseConfirmed / note / actionSent 都在里面）。
        ...(isPlainObject(receipt) ? receipt : {}),
        ok: okSide,
        code,
        releaseState: okSide ? state : 'pending',
        reportedState: reported === undefined || reported === null ? null : TEXT(reported),
        released,
        releaseConfirmed: receipt?.releaseConfirmed === true,
        reason: bridgeReason === '' ? settled : bridgeReason,
        bridgeCode: TEXT(receipt?.code),
        threw: false,
        actionSent: receipt?.actionSent === true ? true : (receipt?.actionSent === false ? false : null),
        note: TEXT(receipt?.note),
        ...subject,
        at,
      };
    },

    /**
     * 交接：把来宾报告的产物交给交付账。**只转发**，不改判定。
     *
     * @param input.sessionId / input.taskId - 任务键（原样交给交付账归一化）。
     * @param input.name / input.bytes / input.sha256 / input.expectedSha256 - 原样透传；本层不做校验。
     * @returns 交付账回执 + `{ actionSent:false, threw, at }`。
     */
    async deliver({ sessionId, taskId, name, bytes, sha256, expectedSha256 } = {}) {
      const at = clock();
      if (typeof delivery?.receive !== 'function') {
        return {
          ok: false,
          code: 'GUEST_FILE_BAD_REQUEST',
          deliverableId: null,
          record: null,
          reason: '没有注入 delivery.receive（交接目录没有接线）：没有交付账就没有"收到"这回事，什么都没收',
          actionSent: false,
          threw: false,
          at,
        };
      }
      let receipt;
      try {
        // 参数原样透传：长度/摘要/名字的判定全部由交付账自己做，这一层不预先"修正"任何一项。
        receipt = await delivery.receive({ sessionId, taskId, name, bytes, sha256, expectedSha256 });
      } catch (error) {
        const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'GUEST_FILE_BAD_REQUEST';
        return {
          ok: false,
          code,
          deliverableId: null,
          record: null,
          reason: `delivery.receive 抛错（${messageOf(error)}）：没有回执，按"未交付"处理，不说成已收到`,
          actionSent: false,
          threw: true,
          at,
        };
      }
      const receiptIsObject = isPlainObject(receipt);
      return {
        // 回执整体转发（code / deliverableId / record / name / bytes / sha256 / mediaType /
        // deduplicated / digestSource / ledgerWritten / reason…），只补本层的两个字段。
        ...(receiptIsObject ? receipt : {}),
        ok: receiptIsObject && receipt.ok === true,
        // 没有回执就没有码可转：按"未交付"归到交付账自己的请求级失败，不编一个成功。
        code: receiptIsObject ? TEXT(receipt.code) : 'GUEST_FILE_BAD_REQUEST',
        deliverableId: receiptIsObject && typeof receipt.deliverableId === 'string' && receipt.deliverableId !== '' ? receipt.deliverableId : null,
        record: receiptIsObject ? (receipt.record ?? null) : null,
        reason: receiptIsObject
          ? TEXT(receipt.reason)
          : `交付账没有回执（收到 ${JSON.stringify(receipt ?? null)}）：没有回执就没有"收到"，按"未交付"处理`,
        // 交接产物没有往桌面投任何输入：这一步的 actionSent 永远是 false。
        actionSent: false,
        threw: false,
        at,
      };
    },

    /**
     * 写前置：任何时候都要先问这条。
     *
     * @param input.parent - 原样交给策略（`{ locked, sessionEnded, at }`）。
     * @param input.guest - 原样交给策略（`{ connectionHealthy, frameAgeMs, outcomeConfirmed }`）。
     * @returns `policy.decide` 的结论，`action` 固定 `'write'`。
     */
    canWrite({ parent, guest } = {}) {
      const at = clock();
      const unknown = (why) => ({
        ok: false,
        code: 'ENV_PARENT_STATE_UNKNOWN',
        reason: why,
        suspend: true,
        action: 'write',
        at,
        facts: {},
      });
      if (typeof policy?.decide !== 'function') {
        return unknown('没有注入 policy.decide（环境策略没有接线）：不知道父桌面状态就不写，不算允许');
      }
      let verdict;
      try {
        verdict = policy.decide({ parent, guest, action: 'write' });
      } catch (error) {
        return unknown(`policy.decide 抛错（${messageOf(error)}）：这一步该不该暂停没有结论，按暂停处理`);
      }
      if (!isPlainObject(verdict)) {
        return unknown(`policy.decide 没有回执（收到 ${JSON.stringify(verdict ?? null)}）：没有结论就不写，按暂停处理`);
      }
      // 策略的结论原样返回；`action` 钉死成 'write'——这个入口只问写，不问读。
      return { ...verdict, action: 'write' };
    },
  };
}
