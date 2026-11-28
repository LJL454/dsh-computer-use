/**
 * 执行模式、代次与停止（方案「共用的会话接口和工具范围」第 1–4 条）。
 *
 * 这个模块只做四件事，每一件都是一个"做错了不会报错、只会静默"的地方：
 *
 *   1. **默认不改已有会话**：没有记录 = 部署默认（legacy，代次 0）。所有读操作都不写表，
 *      于是"面板看一眼状态"不会替用户把一个会话改成 legacy，旧客户端省略字段也走原路径。
 *   2. **切模式有顺序**：先关旧代次的新派发（draining），再等在途动作到可判定边界，最后才推进
 *      代次并启用新模式。drain 没成功就**什么都不改**——模式不变、代次不推进。因为"没等到边界
 *      却按新模式继续"正是会让用户以为已经隔离了的那种错。
 *   3. **工具参数只能收紧**：clamp 只回答"这次调用能不能更严格"，不替用户改模式；跨族
 *      （网页后台 ↔ 独立应用后台）不可比，而不是"更严格"。
 *   4. **停止是三个独立事实**：新派发已关闭 / 在途动作状态 / 输入释放。本模块只负责第一件，
 *      另外两件由调用方在返回的 facts 里如实填写；没填就是 pending / unknown，不冒充已确认。
 *
 * drain 是注入的（index.js 里才是 abort / 取消 worker）：这个文件里没有进程、没有计时器默认值，
 * 只有时序与判定，所以它能被假时钟和假 在途动作 完整测出来。
 */

export const DEFAULT_BACKGROUND_MODE = 'background';
export const EXECUTION_MODES = Object.freeze(['legacy', 'attached', 'web-background', 'app-background', DEFAULT_BACKGROUND_MODE]);

export const MODE_CODES = Object.freeze([
  'MODE_OK', 'MODE_UNKNOWN', 'MODE_UNCHANGED', 'MODE_DRAINING', 'MODE_DRAIN_TIMEOUT',
  'MODE_LOOSEN_REFUSED', 'MODE_INCOMPARABLE', 'MODE_SWITCHED', 'MODE_STOPPED',
]);

/**
 * `checkDispatch` 还会返回 `MODE_STALE_GENERATION`，契约 §1 的 `MODE_CODES` 漏列了它。
 * 不往原数组里塞（怕 lead 已按契约写死联合类型），单独导出，用哪个表一目了然。
 */
export const MODE_DISPATCH_CODES = Object.freeze([
  'MODE_OK', 'MODE_STALE_GENERATION', 'MODE_DRAINING', 'MODE_STOPPED', 'MODE_UNKNOWN',
]);

/** 纯后台模式：主桌面不该因为本任务被占用。legacy / attached 仍属于前台路径。 */
export const isWebBackground = mode => mode === DEFAULT_BACKGROUND_MODE || mode === 'web-background';
export const isAppBackground = mode => mode === DEFAULT_BACKGROUND_MODE || mode === 'app-background';
export const isStrictBackground = mode => isWebBackground(mode) || isAppBackground(mode);

/** 严格程度排序：数值越大越严格；两个后台族同分，所以它们之间的比较要先判"跨族不可比"。 */
const STRICTNESS = Object.freeze({ legacy: 0, attached: 1, 'web-background': 2, 'app-background': 2, [DEFAULT_BACKGROUND_MODE]: 2 });

/** 在途动作的三种可判定状态 + 未知（调用方没告诉我们就只能是未知）。 */
const IN_FLIGHT_STATES = Object.freeze(['none', 'completed', 'cancelled', 'unknown']);
/** 输入释放的三种事实（模块自己释放不了键鼠，所以默认是"待确认"）。 */
const INPUT_STATES = Object.freeze(['confirmed', 'pending', 'not-required']);

const DEFAULT_SWITCH_TIMEOUT_MS = 5_000;

/**
 * @param options.now - 可注入时钟（测试用）。
 * @param options.defaultMode - 部署默认模式；非法值回落到 legacy。
 * @param options.appBackend - 应用后台后端的诚实声明：`null`、`'vm'`、或 `{ backend, verified, reason }`
 *   （也接受返回它的函数）。本模块不验证任何后端，不给就一律"未验证"。
 * @param options.setTimer / options.clearTimer - 可注入计时器（测试用假计时器，不必真的等 5 秒）。
 */
export function createExecutionModes({ now = Date.now, defaultMode = 'legacy', appBackend = null, setTimer, clearTimer } = {}) {
  const fallbackMode = EXECUTION_MODES.includes(defaultMode) ? defaultMode : 'legacy';
  const schedule = typeof setTimer === 'function'
    ? setTimer
    : (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    };
  const unschedule = typeof clearTimer === 'function' ? clearTimer : (timer) => clearTimeout(timer);

  /** sessionId → { mode, generation, since, stopped, lastStop }：只有写操作会建记录。 */
  const records = new Map();
  /** sessionId → 正在进行的 drain 状态。 */
  const drains = new Map();
  /** sessionId → 上一次 drain 的结论（诊断 / snapshot 用）。 */
  const lastDrains = new Map();

  const keyOf = (sessionId) => (sessionId === undefined || sessionId === null ? '' : String(sessionId));

  /** 读快照，不建记录。 */
  function resolve(sessionId) {
    const live = records.get(keyOf(sessionId));
    if (live === undefined) {
      return {
        mode: fallbackMode,
        generation: 0,
        since: null,
        strictBackground: isStrictBackground(fallbackMode),
        source: 'default',
      };
    }
    return {
      mode: live.mode,
      generation: live.generation,
      since: live.since,
      strictBackground: isStrictBackground(live.mode),
      source: 'explicit',
    };
  }

  const mode = (sessionId) => resolve(sessionId).mode;
  const generation = (sessionId) => resolve(sessionId).generation;

  /** 写记录时的当前状态（没有记录就用默认值起一份，但不落表）。 */
  function writableRecord(sessionId) {
    const key = keyOf(sessionId);
    const live = records.get(key);
    if (live !== undefined) return { key, record: live };
    const fresh = resolve(key);
    return {
      key,
      record: { mode: fresh.mode, generation: fresh.generation, since: null, stopped: false, lastStop: null },
    };
  }

  function beginDrain(key, { mode: targetMode, reason, timeoutMs }) {
    const state = {
      targetMode,
      reason: String(reason ?? ''),
      timeoutMs,
      startedAt: now(),
      /** 由 waitForDrain 在同一个同步栈里挂上；stop / forget 靠它把等待打断。 */
      finish: null,
      aborted: false,
    };
    drains.set(key, state);
    return state;
  }

  /**
   * 等注入的 drain 给出结论。四种结论：done / error / timeout / cancelled。
   * 注意 `drain` 在本函数里是**同步**调用的，所以 `switchMode()` 返回之前 draining 已经置位。
   */
  function waitForDrain(state, drain, context) {
    const budget = normalizeTimeout(state.timeoutMs);
    return new Promise((settle) => {
      let done = false;
      const startedAt = now();
      const finish = (outcome) => {
        if (done) return;
        done = true;
        unschedule(timer);
        settle(outcome);
      };
      const timer = schedule(() => finish({ kind: 'timeout', waitedMs: now() - startedAt }), budget);
      state.finish = finish;
      if (typeof drain !== 'function') {
        // 没有注入 drain：本模块没有在途动作需要等，视为已确认（调用方自己决定这样做是否安全）。
        finish({ kind: 'done', value: { confirmed: true, injected: false }, waitedMs: 0 });
        return;
      }
      let pending;
      try {
        pending = drain({ sessionId: context.sessionId, generation: context.generation, reason: context.reason, timeoutMs: budget });
      } catch (error) {
        finish({ kind: 'error', error, waitedMs: now() - startedAt });
        return;
      }
      if (pending === null || pending === undefined || typeof pending.then !== 'function') {
        finish({ kind: 'done', value: pending, waitedMs: now() - startedAt });
        return;
      }
      pending.then(
        (value) => finish({ kind: 'done', value, waitedMs: now() - startedAt }),
        (error) => finish({ kind: 'error', error, waitedMs: now() - startedAt }),
      );
    });
  }

  function normalizeTimeout(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return DEFAULT_SWITCH_TIMEOUT_MS;
    return number;
  }

  /**
   * 切模式：标记 draining → 等 drain → 成功才推进代次并启用新模式。
   * @returns 见契约 §1；失败时模式与代次都保持调用前的样子。
   */
  async function switchMode({ sessionId, mode: requested, drain, timeoutMs = DEFAULT_SWITCH_TIMEOUT_MS, reason = '' } = {}) {
    const key = keyOf(sessionId);
    const before = resolve(key);
    const asked = typeof requested === 'string' ? requested : '';

    if (!EXECUTION_MODES.includes(asked)) {
      return {
        ok: false,
        code: 'MODE_UNKNOWN',
        mode: before.mode,
        generation: before.generation,
        previous: before.mode,
        drain: null,
        reason: `未知的执行模式 ${JSON.stringify(String(requested))}；可用值：${EXECUTION_MODES.join(' / ')}`,
      };
    }
    if (drains.has(key)) {
      // 切换中重复 switchMode：给一个确定答案，不叠加第二次 drain、不排第二个代次。
      return {
        ok: false,
        code: 'MODE_DRAINING',
        mode: before.mode,
        generation: before.generation,
        previous: before.mode,
        drain: { cancelled: false, confirmed: false, waitedMs: 0, error: null, pending: true },
        reason: '上一次模式切换仍在等待在途动作到判定边界；等它结束再切',
      };
    }
    if (before.mode === asked) {
      return {
        ok: true,
        code: 'MODE_UNCHANGED',
        mode: before.mode,
        generation: before.generation,
        previous: before.mode,
        drain: { cancelled: false, confirmed: true, waitedMs: 0, error: null, injected: false },
        reason: '请求的模式与当前模式相同：不 drain、不推进代次',
      };
    }

    const budget = normalizeTimeout(timeoutMs);
    const state = beginDrain(key, { mode: asked, reason, timeoutMs: budget });
    const outcome = await waitForDrain(state, drain, { sessionId: key, generation: before.generation, reason, timeoutMs: budget });
    if (drains.get(key) === state) drains.delete(key);
    const waitedMs = Number.isFinite(outcome.waitedMs) ? outcome.waitedMs : 0;

    // stop / forget 在等待期间打断：模式不改，代次由停止那一步推进。
    if (outcome.kind === 'cancelled' || state.aborted === true) {
      const after = resolve(key);
      const record = { code: 'MODE_STOPPED', mode: after.mode, generation: after.generation, waitedMs, at: now(), by: outcome.by ?? 'stop' };
      lastDrains.set(key, record);
      return {
        ok: false,
        code: 'MODE_STOPPED',
        mode: after.mode,
        generation: after.generation,
        previous: before.mode,
        drain: { cancelled: true, confirmed: false, waitedMs, error: null, injected: typeof drain === 'function', by: record.by },
        reason: '切换被停止打断：模式没有改变，代次由 stop 推进',
      };
    }

    const reported = outcome.kind === 'done' && outcome.value !== null && typeof outcome.value === 'object' ? outcome.value : {};
    const failed = outcome.kind === 'timeout' || outcome.kind === 'error' || (outcome.kind === 'done' && reported.confirmed === false);
    if (failed) {
      const errorText = outcome.kind === 'error'
        ? String(outcome.error?.message ?? outcome.error ?? 'drain 抛错')
        : (reported.confirmed === false ? String(reported.reason ?? '在途动作未到可判定边界') : null);
      const drainResult = {
        cancelled: outcome.kind === 'error' || reported.cancelled === true,
        confirmed: false,
        waitedMs,
        error: errorText,
        timedOut: outcome.kind === 'timeout',
        injected: typeof drain === 'function',
      };
      lastDrains.set(key, { code: 'MODE_DRAIN_TIMEOUT', mode: before.mode, generation: before.generation, waitedMs, at: now(), error: errorText });
      return {
        ok: false,
        code: 'MODE_DRAIN_TIMEOUT',
        // 模式与代次都没变：这不是"切换慢一点"，而是"这次没有切换"。
        mode: before.mode,
        generation: before.generation,
        previous: before.mode,
        drain: drainResult,
        inFlight: {
          state: 'unknown',
          note: '在途动作没有到达可判定边界；本模块不推进代次、不重放，调用方核实后再重试或停止',
        },
        reason: `等待在途动作失败（${errorText ?? '超时'}）：模式保持 ${before.mode}，代次保持 ${before.generation}`,
      };
    }

    const { record } = writableRecord(key);
    const next = {
      mode: asked,
      generation: before.generation + 1,
      since: now(),
      stopped: false,
      lastStop: record.lastStop ?? null,
    };
    records.set(key, next);
    lastDrains.set(key, { code: 'MODE_SWITCHED', mode: next.mode, generation: next.generation, waitedMs, at: now(), error: null });
    return {
      ok: true,
      code: 'MODE_SWITCHED',
      mode: next.mode,
      generation: next.generation,
      previous: before.mode,
      drain: {
        cancelled: reported.cancelled === true,
        confirmed: true,
        waitedMs,
        error: null,
        injected: typeof drain === 'function',
      },
      reason: String(reason ?? ''),
    };
  }

  /**
   * 本次调用能用的有效模式：请求的只能比当前更严格。
   * 不改状态——它是一个纯计算，同一个会话并发两步各自收紧互不影响。
   */
  function clamp({ sessionId, requested } = {}) {
    const current = resolve(sessionId);
    const asked = typeof requested === 'string' ? requested : '';
    const base = { mode: current.mode, requested: asked, generation: current.generation };
    if (!EXECUTION_MODES.includes(asked)) {
      return { ok: false, code: 'MODE_UNKNOWN', ...base, effective: current.mode, reason: `未知的执行模式 ${JSON.stringify(String(requested))}` };
    }
    if (asked === current.mode) {
      return { ok: true, code: 'MODE_OK', ...base, effective: current.mode, reason: '与当前模式相同' };
    }
    if (current.mode === DEFAULT_BACKGROUND_MODE && isStrictBackground(asked)) {
      return { ok:true, code:'MODE_OK', ...base, effective:asked, reason:'仅对本次调用限定后台类型' };
    }
    if (isStrictBackground(asked) && isStrictBackground(current.mode)) {
      return {
        ok: false,
        code: 'MODE_INCOMPARABLE',
        ...base,
        effective: current.mode,
        reason: `网页后台与独立应用后台不同族（${current.mode} → ${asked}），严格程度不可比；保持当前模式`,
      };
    }
    const rankAsked = STRICTNESS[asked] ?? 0;
    const rankCurrent = STRICTNESS[current.mode] ?? 0;
    if (rankAsked < rankCurrent) {
      return {
        ok: false,
        code: 'MODE_LOOSEN_REFUSED',
        ...base,
        effective: current.mode,
        reason: `请求的模式 ${asked} 比当前模式 ${current.mode} 更宽松；工具参数只能收紧，不能放宽已选约束`,
      };
    }
    return { ok: true, code: 'MODE_OK', ...base, effective: asked, reason: `本次调用改用更严格模式 ${asked}` };
  }

  /**
   * 派发前检查：draining 一律拒；代次对不上就拒；停过的会话拒。
   * @returns `{ ok, code, mode, generation }`，失败时另带 reason。
   */
  function checkDispatch({ sessionId, generation: asked } = {}) {
    const key = keyOf(sessionId);
    const current = resolve(key);
    if (drains.has(key)) {
      return {
        ok: false,
        code: 'MODE_DRAINING',
        mode: current.mode,
        generation: current.generation,
        reason: '模式切换中：新派发关闭，写入既不接受也不跨代排队',
      };
    }
    if (asked !== undefined && asked !== null) {
      const number = Number(asked);
      if (!Number.isFinite(number) || Math.trunc(number) !== current.generation) {
        return {
          ok: false,
          code: 'MODE_STALE_GENERATION',
          mode: current.mode,
          generation: current.generation,
          asked: Number.isFinite(number) ? number : null,
          reason: `这次派发属于代次 ${String(asked)}，当前代次是 ${current.generation}：旧代次的引用/批准/排队写入不能再用`,
        };
      }
    }
    const live = records.get(key);
    if (live !== undefined && live.stopped === true) {
      return {
        ok: false,
        code: 'MODE_STOPPED',
        mode: live.mode,
        generation: live.generation,
        reason: live.lastStop?.reason ? `已停止：${live.lastStop.reason}` : '已停止：重新启用前不再接受派发',
      };
    }
    return { ok: true, code: 'MODE_OK', mode: current.mode, generation: current.generation };
  }

  /** 应用后台后端的诚实声明：没有就一律未验证，不回退主桌面。 */
  function appBackendInfo(sessionId) {
    const unchecked = {
      backend: '',
      verified: false,
      reason: '还没有经过目标机验证的应用后台后端（child-session / vm）：app 后台路径保持关闭，不回退主桌面',
    };
    if (appBackend === null || appBackend === undefined) return unchecked;
    let value;
    try {
      value = typeof appBackend === 'function' ? appBackend(sessionId) : appBackend;
    } catch (error) {
      return { backend: '', verified: false, reason: `应用后台后端声明无法读取：${String(error?.message ?? error)}` };
    }
    if (value === null || value === undefined) return unchecked;
    if (typeof value === 'string') {
      return { backend: value, verified: true, reason: `后端 ${value} 由调用方声明为已验证` };
    }
    const verified = value.verified === true;
    return {
      backend: value.backend === undefined || value.backend === null ? '' : String(value.backend),
      verified,
      reason: String(value.reason ?? (verified ? `后端 ${String(value.backend ?? '')} 已由调用方声明为已验证` : '后端未验证')),
    };
  }

  /** 面板与 /state 用的能力表。桌面 v5 事实：app.stepGate 恒 false。 */
  function capabilities(sessionId) {
    const current = resolve(sessionId);
    const currentMode = current.mode;
    const background = isStrictBackground(currentMode);
    const app = appBackendInfo(sessionId);
    return {
      mode: currentMode,
      generation: current.generation,
      web: {
        pageBinding: currentMode === 'attached' || isWebBackground(currentMode),
        watch: isWebBackground(currentMode),
        strict: isWebBackground(currentMode),
      },
      app: {
        isolated: isAppBackground(currentMode) && app.verified === true,
        backend: app.verified === true ? app.backend : null,
        verified: app.verified === true,
        stepGate: false,
        reason: app.reason,
      },
      desktop: {
        allowed: true,
        requiresForegroundApproval: background,
        escCapture: !background,
      },
    };
  }

  /**
   * 停止：关闭新派发并推进代次（旧引用/批准/排队写入随之作废）。重复调用幂等。
   * switch 期间的送达的 stop 会把这次切换取消（该次切换返回 MODE_STOPPED）。
   */
  function stop({ sessionId, reason = '', input = 'pending', inFlight = null } = {}) {
    const key = keyOf(sessionId);
    const before = resolve(key);
    const { record } = writableRecord(key);
    const alreadyStopped = record.stopped === true;
    let switchCancelled = false;
    const active = drains.get(key);
    if (active !== undefined) {
      switchCancelled = true;
      drains.delete(key);
      active.aborted = true;
      active.finish?.({ kind: 'cancelled', by: 'stop', waitedMs: now() - active.startedAt });
    }
    if (!alreadyStopped) record.generation += 1;
    record.stopped = true;
    record.lastStop = { at: now(), reason: String(reason ?? ''), generation: record.generation };
    records.set(key, record);

    const inFlightState = IN_FLIGHT_STATES.includes(inFlight) ? inFlight : 'unknown';
    const inputState = INPUT_STATES.includes(input) ? input : 'pending';
    return {
      ok: true,
      code: 'MODE_STOPPED',
      mode: record.mode,
      previous: before.mode,
      generation: record.generation,
      alreadyStopped,
      switchCancelled,
      reason: String(reason ?? ''),
      facts: {
        dispatch: {
          closed: true,
          generation: record.generation,
          note: '停止之后的新派发一律拒绝，直到下一次切换模式重新启用',
        },
        inFlight: {
          state: inFlightState,
          confirmed: inFlightState === 'none' || inFlightState === 'completed' || inFlightState === 'cancelled',
          note: inFlightState === 'unknown'
            ? (switchCancelled
              ? '切换被停止打断，在途动作未到判定边界：调用方核实后再决定是否重试'
              : '调用方没有报告在途动作状态：不冒充已判定')
            : '由调用方报告',
        },
        input: {
          state: inputState,
          confirmed: inputState === 'confirmed' || inputState === 'not-required',
          note: '键鼠释放由调用方执行并回报；本模块不持有输入',
        },
      },
    };
  }

  /** 清掉一个会话的模式记录（会话销毁）。切换中的 drain 会被取消。 */
  function forget(sessionId) {
    const key = keyOf(sessionId);
    const forgotten = records.delete(key);
    const active = drains.get(key);
    let cancelledSwitch = false;
    if (active !== undefined) {
      cancelledSwitch = true;
      drains.delete(key);
      active.aborted = true;
      active.finish?.({ kind: 'cancelled', by: 'forget', waitedMs: now() - active.startedAt });
    }
    lastDrains.delete(key);
    return { forgotten, cancelledSwitch };
  }

  /** 可 JSON 化的完整状态（喂 statePayload / 面板）。 */
  function snapshot(sessionId) {
    const key = keyOf(sessionId);
    const current = resolve(key);
    const live = records.get(key);
    const active = drains.get(key);
    return {
      sessionId: key,
      mode: current.mode,
      generation: current.generation,
      since: current.since,
      source: current.source,
      strictBackground: current.strictBackground,
      stopped: live?.stopped === true,
      lastStop: live?.lastStop ?? null,
      draining: active === undefined
        ? { active: false }
        : { active: true, targetMode: active.targetMode, startedAt: active.startedAt, timeoutMs: active.timeoutMs, reason: active.reason },
      lastDrain: lastDrains.get(key) ?? null,
    };
  }

  /** 有显式记录的会话（默认值不是一个会话，列不出来）。 */
  function list() {
    return [...records.entries()].map(([sessionId, record]) => ({
      sessionId,
      mode: record.mode,
      generation: record.generation,
      since: record.since,
    }));
  }

  return { resolve, mode, generation, switchMode, clamp, checkDispatch, capabilities, stop, forget, snapshot, list };
}
