import { boundedStage, stageBudget } from './bounded-stage.mjs';
/**
 * R6's other half: reads get their own worker, so a hung UIA walk cannot take liveness or stop with it
 * （方案 P1-4 的 R6："新进程 ... 独立 UIA 线程和重捕获"）.
 *
 * Why a process and not a thread: the worker's dispatch loop reads a line and executes it on the same STA
 * thread, so a `uitree` that never returns also stops `health` from being read — that is the blocking the plan
 * names. Moving reads into a *second* worker (started with `--role observer`, which refuses every write) gives
 * the isolation without rewriting that loop: a stuck read worker can be killed and respawned while the host's
 * own liveness, stop and writes are untouched.
 *
 * Bounded on purpose: one instance, one restart budget, and `stats()` that cannot be mistaken for health.
 */

/** How many times a broken observer is respawned before the host stops trying. */
export const OBSERVER_RESTART_LIMIT = 3;

/**
 * @param options.spawn - `() => instance`：起一个 `--role observer` 的 worker（返回带 `start/request/alive/dispose` 的对象）。
 * @param options.restartLimit - 覆盖重启上限（测试用）。
 * @param options.now - 时钟。
 */
export function createObserverInstance({ spawn, restartLimit = OBSERVER_RESTART_LIMIT, now = () => Date.now() } = {}) {
  if (typeof spawn !== 'function') throw new Error('createObserverInstance needs a spawn function');

  let instance = null;
  let starting = null;
  let disposed = false;
  let startedAt = 0;
  let spawns = 0;
  let restarts = 0;
  let failures = 0;
  let lastFailure = null;
  /** 最近一次"它没答上来"的时刻：用来区分"没起来"和"起来了但卡住"。 */
  let lastStall = null;

  function describe() {
    return instance === null
      ? null
      : {
        pid: Number(instance.info?.pid ?? 0),
        role: String(instance.info?.role ?? 'unknown'),
        generation: instance.info?.generation ?? null,
        alive: instance.alive === true,
        startedAt,
        spawns,
        restarts,
        // 能力清单：调用方要判断"这条只读命令这一代答不答得上来"，不该靠发一次再看它是否报错——
        // 在 observer 上，一次协议错误会退役整代实例（见 read 的失败分支）。
        capabilities: Array.isArray(instance.info?.capabilities) ? [...instance.info.capabilities] : [],
      };
  }

  /** 起一个观察者。已经起来就复用——重复 spawn 会让"这是哪个进程在观察"变成猜。 */
  async function ensure() {
    if (disposed) throw Object.assign(new Error('observer disposed'), {code:'DISPOSED'});
    if (starting !== null) return starting;
    if (instance !== null && instance.alive === true) return instance;
    if (restarts > restartLimit) throw Object.assign(new Error('[OBSERVER_UNAVAILABLE] observer rebuild budget exhausted'), {code:'OBSERVER_UNAVAILABLE'});
    const target = spawn();
    instance = target;
    spawns += 1;
    startedAt = now();
    const pending = (async () => {
      try {
        await target.start();
        if (disposed || instance !== target) throw Object.assign(new Error('observer generation retired during startup'), {code:'DISPOSED'});
        if (String(target.info?.role ?? 'unknown') !== 'observer') throw Object.assign(new Error(`[OBSERVER_WRONG_ROLE] worker reports ${target.info?.role ?? 'unknown'}, not "observer"; the read would not be isolated`), {code:'OBSERVER_WRONG_ROLE'});
        return target;
      } catch (error) {
        if (instance === target) {
          instance = null;
          restarts += 1;
          try { target.dispose?.(); } catch {}
        }
        throw error;
      }
    })();
    starting = pending;
    try { return await pending; } finally { if (starting === pending) starting = null; }
  }

  /**
   * Run one read-only command on the observer.
   *
   * A failure is counted and the instance is dropped, so the next call starts a fresh one instead of talking to
   * a worker that just hung. The failure is rethrown: the caller must not mistake "no answer" for "no windows".
   */
  async function read(cmd, args = {}, options = {}) {
    let target;
    try {
      target = await boundedStage(() => ensure(), stageBudget(options));
    } catch (unavailable) {
      // "起不来"与"答不上来"是两件不同的事：前者允许退回宿主 worker，后者不允许（那会把卡住原样搬过去）。
      failures += 1;
      lastFailure = { cmd, message: String(unavailable?.message ?? unavailable).slice(0, 200), at: now() };
      unavailable.observer = { kind: ['ABORTED','CANCELLED','DEADLINE_EXCEEDED','DISPOSED'].includes(unavailable?.code) ? 'interrupted' : 'unavailable', cmd };
      throw unavailable;
    }
    try {
      return await boundedStage(() => target.request(cmd, args, options), stageBudget(options));
    } catch (failure) {
      failures += 1;
      lastFailure = { cmd, message: String(failure?.message ?? failure).slice(0, 200), at: now() };
      const timedOut = String(failure?.code ?? '') === 'TIMEOUT'
        || String(failure?.code ?? '') === 'DEADLINE_EXCEEDED'
        || /timed out|timeout|deadline/i.test(String(failure?.message ?? ''));
      // Native UIA watchdog returned on time: only its apartment is quarantined.
      // Keep this process until the bounded apartment pool is exhausted or transport stalls.
      const isolated = /\[UIA_READ_TIMEOUT\]/.test(String(failure?.message ?? '')) && target.alive === true;
      if (timedOut) lastStall = { cmd, at: now() };
      // A stale request cannot retire a replacement, and cancelling one queued read
      // must not kill another session's active read. The bridge owns in-flight hard cancellation.
      if (!isolated && !['ABORTED','CANCELLED'].includes(failure?.code) && instance === target) {
        try { target.dispose?.(); } catch {}
        instance = null;
        restarts += 1;
      }
      // 给调用方一个可判定的类别，而不是让它去猜错误文本。
      failure.observer = { kind: isolated ? 'isolated_timeout' : timedOut ? 'stalled' : 'failed', cmd };
      throw failure;
    }
  }

  /**
   * 这一代实例有没有声明某项能力。
   *
   * 存在的理由不是"省一次往返"，而是**一次错的命令要付整代实例**：`read` 在非取消类失败时会把实例退役，
   * 所以拿一条白名单外的/旧版不认识的只读命令去试，代价是让正在用的观察者原地重启。先问能力再发命令，
   * 才能把"这一代不支持"与"这一代挂了"分开。
   *
   * @param name - the capability name, e.g. `audit.pattern-state.v1`.
   * @returns `{ known, supported, capabilities }`；实例起不来时抛出（那不是"不支持"）。
   */
  async function supports(name) {
    const target = await ensure();
    const list = Array.isArray(target.info?.capabilities) ? [...target.info.capabilities] : [];
    return { known: list.length > 0, supported: list.includes(String(name)), capabilities: list };
  }

  /** Give up on the current observer and start a new one next time. */
  function recycle(reason) {
    if (instance !== null) {
      try { instance.dispose?.(); } catch { /* best effort */ }
      instance = null;
      restarts += 1;
    }
    lastFailure = { cmd: 'recycle', message: String(reason ?? 'recycled'), at: now() };
    return describe();
  }

  function dispose() {
    disposed = true;
    if (instance !== null) {
      try { instance.dispose?.(); } catch { /* best effort */ }
      instance = null;
    }
  }

  /** Body-free statistics: enough to tell "never used" from "used and unhealthy". */
  function stats() {
    return {
      enabled: true,
      instance: describe(),
      spawns,
      restarts,
      restartsRemaining: Math.max(0, restartLimit - restarts),
      failures,
      lastFailure,
      lastStall,
      // 有意不提供 `healthy: true`：观察者活着不代表它答得上来，那要靠一次真实的读。
      note: 'liveness of the read worker is reported separately from the liveness of this host',
    };
  }

  return { ensure, read, recycle, dispose, stats, supports };
}
