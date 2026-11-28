/**
 * 宿主侧的来宾连接 —— 契约 `outputs/guest-execution-contract-20261120.md` 第 2 节。
 *
 * 这一层的职责是"把一条管道变成一段**有账可查**的关系"，它要回答四个问题，而每个问题都有一个
 * 看起来能用、实际上在撒谎的答案：
 *
 *   1. **这是来宾吗？** 代理连上了、回了 hello，只说明"有个进程在说话"。所以 hello 要过三道：
 *      会话必须是**另一个人**的会话（等于宿主会话 → `GUEST_NOT_GUEST_SESSION` 并**立刻杀进程**：
 *      真实应用窗口与输入焦点都会落在用户的桌面上，方案第 95 行）、进程身份可核
 *      （pid + 创建时间/镜像至少两项，任一不符 → `GUEST_IDENTITY_MISMATCH`）、协议版本相符
 *      （`GUEST_PROTOCOL_MISMATCH`，**不尝试兼容**）。顺序就是"这是谁 → 是不是我们的 → 说同一句话吗"。
 *
 *   2. **这一帧到底出去了没有？** 超时的诚实答案是"发出去了但没回音"，不是"没做成"。所以
 *      `GUEST_TIMEOUT` 一律带 `actionSent:true` + `outcomeConfirmed:false`，调用方据此只读回、不重放
 *      （契约第 0 节第 5 条）。迟到的回执会把这个 id 从未确认表里划掉并计入 `lateReplies`。
 *
 *   3. **连接健康 ≠ 动作结果已确认。** 两个事实分列（第 0 节第 6 条）：`connectionHealthy` 说管道，
 *      `outcomeConfirmed` 说账本。断线之后前者 false，后者**不会**因此变 true。
 *
 *   4. **杀谁？** 只用 `spawn` 给的那把子进程句柄，**永远**不用 hello 里的 pid 去杀。
 *      hello 里的 pid 可能不是我们的（那正是 `GUEST_IDENTITY_MISMATCH` 的一个分支），
 *      按 pid 杀等于把一个未核实的进程从用户会话里干掉。
 *
 * 全部 IO 注入：`spawn` / `write` / `onData` / `kill` / `readIdentity` / `now` / `setTimer` /
 * `clearTimer` / `limits`。不注入也能跑：`write`/`onData`/`kill` 退回到子进程对象的
 * `stdin.write` / `stdout.on` / `child.kill()`，`readIdentity` 缺省时身份一律"不可核"。
 * 因此"启动超时 / 身份不符 / 别人会话 / 断线 / 排队 / 关闭后不再写"都能在没有真进程的机器上被测穿。
 *
 * 不自动重连：断线只记事实并挂牌，重连必须由调用方显式再 `connect` 一次（那会是一条新连接、新代次）。
 */

import { createExitWaiter } from './generation.mjs';
import { GUEST_PROTOCOL_VERSION, compareProtocolVersion, createFrameReader, encodeFrame, validateFrame } from './guest-protocol.mjs';

/** 连接的内部状态。`lost` 之后不会自己回到 `ready`。 */
export const GUEST_CONNECTION_STATES = Object.freeze(['connecting', 'ready', 'busy', 'lost', 'closing', 'closed']);

/** 输入释放的三种事实（沿用 `execution-mode.mjs` 的 `confirmed / pending / not-required`）。 */
export const GUEST_RELEASE_STATES = Object.freeze(['confirmed', 'pending', 'not-required']);

/** 默认预算。全部可被 `limits` 覆盖。 */
export const GUEST_LIMITS = Object.freeze({
  /** 等 hello 的预算。等不到就是 `GUEST_HANDSHAKE_TIMEOUT`，不无限等。 */
  helloTimeoutMs: 10_000,
  /** 一条请求的默认预算。 */
  requestTimeoutMs: 15_000,
  /** 释放只问一次：释放不出来要如实说"待确认"，不该把宿主卡在这里。 */
  releaseTimeoutMs: 3_000,
  /** 等进程真的退出的预算（沿用既有 2 秒兜底口径）。 */
  exitTimeoutMs: 2_000,
  /** 单连接排队上限：来宾是单线程执行体，堆太多只是把宿主的等待变长。 */
  maxQueued: 8,
  /** 同时"还活着"的连接数上限。 */
  maxConnections: 4,
  /** 记录条数（含已关闭的诊断记录）与每条记录的事件条数。 */
  history: 16,
  /** 单帧上限，透传给帧读取器。 */
  maxFrameBytes: 1 << 20,
});

const TEXT = (value) => (value === null || value === undefined ? '' : String(value));

function positive(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function resolveLimits(overrides) {
  const source = overrides !== null && typeof overrides === 'object' ? overrides : {};
  const out = { ...GUEST_LIMITS };
  for (const key of Object.keys(GUEST_LIMITS)) {
    if (source[key] === undefined) continue;
    out[key] = positive(source[key], GUEST_LIMITS[key]);
  }
  out.maxQueued = Math.max(1, Math.floor(out.maxQueued));
  out.maxConnections = Math.max(1, Math.floor(out.maxConnections));
  out.history = Math.max(4, Math.floor(out.history));
  return out;
}

/** 子进程默认写入：契约只要求"帧确实写出去"，这里就用子进程的 stdin。 */
function defaultWrite({ child, line }) {
  const stdin = child?.stdin;
  if (stdin === null || stdin === undefined || typeof stdin.write !== 'function') throw new Error('子进程没有可写的 stdin');
  stdin.write(line);
  return true;
}

/** 子进程默认订阅：stdout 的 data 是帧，end/close/exit 都是"通道没了"。 */
function defaultSubscribe({ child, onChunk, onEnd }) {
  const cleanups = [];
  const stream = child?.stdout;
  if (stream !== null && stream !== undefined && typeof stream.on === 'function') {
    const data = (chunk) => onChunk(chunk);
    const end = () => onEnd('stdout 结束');
    stream.on('data', data);
    stream.on('end', end);
    stream.on('close', end);
    cleanups.push(() => {
      stream.off?.('data', data);
      stream.off?.('end', end);
      stream.off?.('close', end);
    });
  }
  if (typeof child?.on === 'function') {
    const exit = () => onEnd('进程退出');
    child.on('exit', exit);
    cleanups.push(() => child.off?.('exit', exit));
  }
  return () => {
    for (const one of cleanups) {
      try {
        one();
      } catch {
        // 清理失败不改变事实：通道已经没人听了。
      }
    }
  };
}

/** 子进程默认终止：只用我们手里的句柄。 */
function defaultKill({ child }) {
  if (typeof child?.kill !== 'function') return false;
  child.kill();
  return true;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 会话 id 的读法。**`null` 不是 0**：`Number(null)` 是 0，而 0 是合法的 Windows 会话号（Services），
 * 所以"没给"必须留在"没给"这一档，否则一个缺失的参数会被读成"宿主会话是 0"，然后一路放行。
 *
 * @returns 非负整数或 null（= 没给 / 给坏了）。
 */
function sessionIdOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0) return null;
  return numeric;
}

/**
 * 建立一个宿主侧的来宾桥。
 *
 * @param options.spawn - `({ exe, args, env }) => child`；lead 注入真实 spawn。缺省时 `connect` 报
 *   `GUEST_SPAWN_FAILED`（不起进程也不猜路径）。
 * @param options.readIdentity - `(pid) => { ok, pid, createdAt, imagePath, sessionId, reason }`
 *   （可以是 Promise）。缺省时身份永远"不可核"，握手因此拒绝——证明不了就不是自己人。
 * @param options.write - `({ connectionId, child, line, frame }) => boolean`，写失败抛错或返回 false。
 * @param options.onData - `({ connectionId, child, onChunk, onEnd }) => unsubscribe`。
 * @param options.kill - `({ connectionId, child, reason }) => boolean`。
 * @param options.now - 可注入时钟（只用于时间戳与耗时，不用于超时判定）。
 * @param options.setTimer / options.clearTimer - 可注入计时器，测试里不必真的等十几秒。
 * @param options.limits - 覆盖 `GUEST_LIMITS`。
 */
export function createGuestBridge({ spawn, readIdentity, write, onData, kill, now = Date.now, setTimer, clearTimer, limits = {} } = {}) {
  const caps = resolveLimits(limits);
  const clock = typeof now === 'function' ? now : Date.now;
  const schedule = typeof setTimer === 'function'
    ? setTimer
    : (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    };
  const unschedule = typeof clearTimer === 'function'
    ? clearTimer
    : (timer) => {
      try {
        clearTimeout(timer);
      } catch {
        // 已经清过或不是真计时器：忽略。
      }
    };
  const exitWaiter = createExitWaiter({ timeoutMs: caps.exitTimeoutMs });

  /** connectionId → record。 */
  const records = new Map();
  let connectionSeq = 0;
  let requestSeq = 0;

  const recordOf = (connectionId) => records.get(TEXT(connectionId));

  function note(record, kind, detail) {
    record.events.push({ at: clock(), kind, detail: TEXT(detail) });
    while (record.events.length > caps.history) record.events.shift();
  }

  function newRecord({ backend, exe, args }) {
    const connectionId = `guest-${++connectionSeq}`;
    const record = {
      connectionId,
      backend: TEXT(backend),
      exe: TEXT(exe),
      args: Array.isArray(args) ? args.map((one) => TEXT(one)) : [],
      child: null,
      pid: null,
      hello: null,
      identity: null,
      state: 'connecting',
      connectionHealthy: false,
      writesLocked: false,
      createdAt: clock(),
      readyAt: null,
      closedAt: null,
      inFlight: null,
      queue: [],
      unconfirmed: new Map(),
      lastAnswer: null,
      lastLate: null,
      lastError: null,
      lossReason: null,
      byeAt: null,
      events: [],
      reader: createFrameReader({ maxFrameBytes: caps.maxFrameBytes }),
      /** 握手期间读不出来的东西：等不到 hello 时要靠它区分"没说话"与"说的是别的东西"。 */
      handshakeNoise: [],
      unsubscribe: null,
      helloSettle: null,
      helloTimer: null,
      counters: {
        connects: 1,
        spawns: 0,
        sent: 0,
        replies: 0,
        errors: 0,
        timeouts: 0,
        cancels: 0,
        queued: 0,
        dropped: 0,
        strays: 0,
        lateReplies: 0,
        kills: 0,
        disconnects: 0,
      },
    };
    records.set(connectionId, record);
    pruneRecords();
    return record;
  }

  /** 记录表有界：先淘汰已关闭的，再淘汰 lost；活着的连接一条都不动。 */
  function pruneRecords() {
    while (records.size > caps.history) {
      const victim = [...records.values()].find((one) => one.state === 'closed')
        ?? [...records.values()].find((one) => one.state === 'lost');
      if (victim === undefined) return;
      records.delete(victim.connectionId);
    }
  }

  const liveCount = () => [...records.values()].filter((one) => one.state === 'connecting' || one.state === 'ready' || one.state === 'busy' || one.state === 'closing').length;

  /* ── 写 ─────────────────────────────────────────────────────────────── */

  /**
   * 写一帧。**唯一的**出口：所有帧都经过这里，所以"关闭之后不再写出任何帧"只需要在这里挡一次。
   *
   * @returns `{ sent, local, code, reason, line }`。`local:true` 表示是本端拒绝（帧不合法/编不出来），
   *   与"通道没了"是两件事：前者一帧都没发，后者也一帧都没发，但原因不同、可重试性也不同。
   */
  function writeFrame(record, frame) {
    if (record.writesLocked === true) {
      return { sent: false, local: false, code: 'GUEST_DISCONNECTED', reason: `连接 ${record.connectionId} 已经关闭：不再写出任何帧` };
    }
    if (record.connectionHealthy !== true || record.child === null) {
      return { sent: false, local: false, code: 'GUEST_DISCONNECTED', reason: `连接 ${record.connectionId} 的通道不在可写状态（${record.state}）` };
    }
    const checked = validateFrame(frame);
    if (checked.ok !== true) {
      return { sent: false, local: true, code: checked.code, reason: checked.reason };
    }
    let line = '';
    try {
      line = encodeFrame(frame);
    } catch (error) {
      return { sent: false, local: true, code: TEXT(error?.code) || 'GUEST_FRAME_UNENCODABLE', reason: TEXT(error?.reason ?? error?.message ?? error) };
    }
    const writeImpl = typeof write === 'function' ? write : defaultWrite;
    try {
      const result = writeImpl({ connectionId: record.connectionId, child: record.child, line, frame: checked.frame });
      if (result === false) throw new Error('注入的 write 返回了 false');
    } catch (error) {
      const reason = `写入失败：${TEXT(error?.message ?? error)}`;
      // 管道坏了就是断了：帧没有确认送达，不能记成"发出去了"。
      markLost(record, reason);
      return { sent: false, local: false, code: 'GUEST_DISCONNECTED', reason };
    }
    record.counters.sent += 1;
    return { sent: true, local: false, code: 'GUEST_FRAME_OK', reason: '', line };
  }

  /* ── 断线 ───────────────────────────────────────────────────────────── */

  /**
   * 记一次断线：连接不再健康、在途请求按"结果未知"收尾、排队请求一帧都没发。
   * **不重连**（契约第 2 节最后一条硬规则）：这里既不 spawn 也不碰记录表。
   */
  function markLost(record, reason, code = 'GUEST_DISCONNECTED') {
    if (record.state === 'closed' || record.state === 'lost') return false;
    record.counters.disconnects += 1;
    record.lossReason = { code, reason: TEXT(reason), at: clock() };
    record.lastError = record.lossReason;
    record.connectionHealthy = false;
    record.state = 'lost';
    note(record, 'lost', reason);
    if (record.inFlight !== null) {
      settleInFlight(record, { ok: false, code: 'GUEST_DISCONNECTED', reason: `断线：${TEXT(reason)}；已发出的那一帧结果未知，只读回不重放`, outcomeConfirmed: false });
    }
    const waiting = record.queue.splice(0);
    for (const item of waiting) {
      item.resolve({ id: null, method: item.method, ok: false, code: 'GUEST_DISCONNECTED', reason: `断线：${TEXT(reason)}；这条请求一帧都没发出去`, actionSent: false, outcomeConfirmed: true });
    }
    return true;
  }

  function onChannelEnd(record, why) {
    if (record.state === 'connecting') {
      record.helloSettle?.({ state: 'ended', why: TEXT(why) });
      return;
    }
    if (record.state === 'closing' || record.state === 'closed') return;
    markLost(record, `通道结束（${TEXT(why)}）`);
  }

  /* ── 杀进程：只用 spawn 的句柄 ──────────────────────────────────────── */

  function killChild(record, why) {
    if (record.child === null) return { sent: false, reason: '没有子进程句柄' };
    record.counters.kills += 1;
    const killImpl = typeof kill === 'function' ? kill : defaultKill;
    try {
      const result = killImpl({ connectionId: record.connectionId, child: record.child, reason: TEXT(why) });
      note(record, 'kill', `${TEXT(why)}（句柄 pid=${record.pid ?? 'unknown'}；绝不按 hello 里的 pid 杀）`);
      return { sent: result !== false, reason: '' };
    } catch (error) {
      note(record, 'kill-failed', TEXT(error?.message ?? error));
      return { sent: false, reason: TEXT(error?.message ?? error) };
    }
  }

  /* ── 请求记账 ───────────────────────────────────────────────────────── */

  function settleInFlight(record, outcome) {
    const flight = record.inFlight;
    if (flight === null) return false;
    record.inFlight = null;
    if (flight.timer !== null && flight.timer !== undefined) unschedule(flight.timer);
    if (typeof flight.detachSignal === 'function') flight.detachSignal();
    const answer = {
      id: flight.id,
      method: flight.method,
      ok: outcome.ok === true,
      code: outcome.code,
      reason: TEXT(outcome.reason),
      actionSent: flight.actionSent === true,
      outcomeConfirmed: outcome.outcomeConfirmed === true,
      sentAt: flight.sentAt,
      settledAt: clock(),
    };
    if (outcome.result !== undefined) answer.result = outcome.result;
    if (outcome.remoteCode !== undefined) answer.remoteCode = outcome.remoteCode;
    if (outcome.detail !== undefined) answer.detail = outcome.detail;
    if (answer.outcomeConfirmed !== true && answer.actionSent === true) {
      // 发出去了但结局不明：留在未确认表里，直到迟到的回执把它划掉。
      record.unconfirmed.set(flight.id, { id: flight.id, method: flight.method, at: clock(), code: answer.code });
    }
    record.lastAnswer = { id: flight.id, code: answer.code, at: answer.settledAt };
    if (record.state === 'busy') record.state = record.connectionHealthy === true ? 'ready' : 'lost';
    note(record, 'answer', `${flight.id} ${answer.code}`);
    flight.resolve(answer);
    drain(record);
    return true;
  }

  function drain(record) {
    if (record.inFlight !== null) return;
    if (record.state !== 'ready') return;
    const next = record.queue.shift();
    if (next === undefined) return;
    if (next.signal !== null && next.signal !== undefined && next.signal.aborted === true) {
      // 排队期间就被取消：一帧都没发出去，可以安全重试。
      next.resolve({ id: null, method: next.method, ok: false, code: 'GUEST_CANCELLED', reason: '排队期间调用方取消：一帧都没发出去', actionSent: false, outcomeConfirmed: true });
      drain(record);
      return;
    }
    runNow(record, next);
  }

  /** 真正把一条请求写出去，并挂上超时/取消。一行在途、其余排队（guest 是单线程执行体）。 */
  function runNow(record, item) {
    const id = `r${++requestSeq}`;
    const frame = { kind: 'request', id, method: item.method };
    if (item.params !== undefined) frame.params = item.params;
    const written = writeFrame(record, frame);
    if (written.sent !== true) {
      item.resolve({
        id: null,
        method: item.method,
        ok: false,
        code: written.local === true ? 'GUEST_BAD_REQUEST' : 'GUEST_DISCONNECTED',
        reason: `这一帧没有发出去：${written.reason}`,
        actionSent: false,
        outcomeConfirmed: true,
      });
      return;
    }
    const budget = positive(item.timeoutMs, caps.requestTimeoutMs);
    record.inFlight = {
      id,
      method: item.method,
      sentAt: clock(),
      actionSent: true,
      resolve: item.resolve,
      timer: null,
      detachSignal: null,
      cancelRequested: false,
    };
    record.state = 'busy';
    note(record, 'sent', `${id} ${item.method}`);
    record.inFlight.timer = schedule(() => {
      if (record.inFlight === null || record.inFlight.id !== id) return;
      record.counters.timeouts += 1;
      settleInFlight(record, {
        ok: false,
        code: 'GUEST_TIMEOUT',
        reason: `${budget} ms 内没有回音：帧确实写出去了（actionSent），所以只读回、不重放`,
        outcomeConfirmed: false,
      });
    }, budget);
    if (item.signal !== null && item.signal !== undefined) attachAbort(record, item.signal);
  }

  /** 调用方的取消信号：写一帧 cancel，并把这条请求按"已取消/结果未知"收尾。 */
  function attachAbort(record, signal) {
    const flight = record.inFlight;
    if (flight === null) return;
    const onAbort = () => {
      if (record.inFlight !== flight) return;
      flight.cancelRequested = true;
      const sent = writeFrame(record, { kind: 'cancel', id: flight.id, reason: '宿主侧调用方取消' });
      if (sent.sent === true) record.counters.cancels += 1;
      settleInFlight(record, {
        ok: false,
        code: 'GUEST_CANCELLED',
        reason: sent.sent === true
          ? '调用方取消：已经发出 cancel 帧，来宾按取消边界收尾；这条请求的结果未知，不重放'
          : `调用方取消，但 cancel 帧没写出去（${sent.reason}）：按结果未知记账`,
        outcomeConfirmed: false,
      });
    };
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
      flight.detachSignal = () => signal.removeEventListener?.('abort', onAbort);
    }
  }

  /* ── 读 ─────────────────────────────────────────────────────────────── */

  function feed(record, chunk) {
    const { frames, dropped } = record.reader.push(chunk);
    if (dropped.length > 0) {
      record.counters.dropped += dropped.length;
      for (const one of dropped) {
        note(record, 'dropped', `${TEXT(one.code)}: ${TEXT(one.reason)}`);
        // 握手期间来的"不是本协议的帧"是另一回事：那不是沉默，那是对端在说别的话。
        if (record.state === 'connecting') record.handshakeNoise.push({ code: TEXT(one.code), reason: TEXT(one.reason) });
      }
    }
    for (const frame of frames) acceptFrame(record, frame);
  }

  function acceptFrame(record, frame) {
    if (record.state === 'connecting') {
      if (frame.kind === 'hello') {
        record.helloSettle?.({ state: 'hello', frame });
        return;
      }
      if (frame.kind === 'error') {
        record.helloSettle?.({ state: 'error', frame });
        return;
      }
      record.counters.strays += 1;
      note(record, 'stray', `握手期间的 ${frame.kind} 帧：先等 hello`);
      return;
    }
    const flight = record.inFlight;
    switch (frame.kind) {
      case 'reply': {
        if (flight !== null && flight.id === frame.id) {
          record.counters.replies += 1;
          settleInFlight(record, { ok: true, code: 'GUEST_OK', result: frame.result, reason: '', outcomeConfirmed: true });
        } else {
          noteLate(record, frame);
        }
        return;
      }
      case 'error': {
        if (flight !== null && flight.id === frame.id) {
          record.counters.errors += 1;
          settleInFlight(record, {
            ok: false,
            code: 'GUEST_REMOTE_ERROR',
            reason: TEXT(frame.reason) || `来宾报错 ${TEXT(frame.code)}`,
            remoteCode: TEXT(frame.code),
            ...(frame.detail !== undefined ? { detail: frame.detail } : {}),
            outcomeConfirmed: true,
          });
        } else {
          noteLate(record, frame);
        }
        return;
      }
      case 'cancel': {
        if (flight !== null && flight.id === frame.id) {
          flight.cancelAckedAt = clock();
          note(record, 'cancel-ack', `${frame.id}：来宾确认收到取消，终态仍等它的回执或超时`);
        } else {
          record.counters.strays += 1;
          note(record, 'stray', `不在途的 cancel ${frame.id}`);
        }
        return;
      }
      case 'bye': {
        record.byeAt = clock();
        markLost(record, '来宾发了 bye：它要退出了，在途请求不会再有回音');
        return;
      }
      default: {
        record.counters.strays += 1;
        note(record, 'stray', `重复或意外的 ${frame.kind} 帧`);
      }
    }
  }

  /** 迟到的终态：把这个 id 从未确认表里划掉——这是"结果未知"变成"结果已知"的**唯一**方式。 */
  function noteLate(record, frame) {
    if (record.unconfirmed.has(frame.id)) {
      record.unconfirmed.delete(frame.id);
      record.counters.lateReplies += 1;
      record.lastLate = { id: frame.id, kind: frame.kind, at: clock() };
      note(record, 'late', `${frame.id} 的 ${frame.kind} 迟到：结果从"未知"变成"已知"`);
      return;
    }
    record.counters.strays += 1;
    note(record, 'stray', `对不上任何在途/未确认请求的 ${frame.kind} ${frame.id}`);
  }

  /* ── 连接 ───────────────────────────────────────────────────────────── */

  /** 握手失败后的收尾：不再听这条通道（进程那头已经按各自的理由处理过了）。 */
  function detach(record) {
    record.helloSettle = null;
    if (typeof record.unsubscribe === 'function') {
      try {
        record.unsubscribe();
      } catch {
        // 退订失败不改变事实：这条连接已经判死了。
      }
      record.unsubscribe = null;
    }
  }

  function failure(record, code, reason, extra = {}) {
    record.lastError = { code, reason: TEXT(reason), at: clock() };
    record.connectionHealthy = false;
    if (record.state !== 'closed') record.state = 'lost';
    record.lossReason = { code, reason: TEXT(reason), at: clock() };
    detach(record);
    note(record, 'refused', `${code}: ${TEXT(reason)}`);
    return {
      ok: false,
      code,
      connectionId: record.connectionId,
      hello: record.hello === null ? null : { ...record.hello },
      reason: TEXT(reason),
      ...extra,
    };
  }

  async function readIdentityOf(pid) {
    if (typeof readIdentity !== 'function') return null;
    try {
      const raw = await Promise.resolve(readIdentity(pid));
      if (raw === null || raw === undefined || typeof raw !== 'object') return null;
      return {
        ok: raw.ok === true,
        pid: Number(raw.pid),
        createdAt: TEXT(raw.createdAt),
        imagePath: TEXT(raw.imagePath),
        sessionId: Number.isInteger(Number(raw.sessionId)) ? Number(raw.sessionId) : null,
        reason: TEXT(raw.reason),
      };
    } catch (error) {
      return { ok: false, pid: Number.NaN, createdAt: '', imagePath: '', sessionId: null, reason: `readIdentity 抛错：${TEXT(error?.message ?? error)}` };
    }
  }

  /**
   * 身份判据：pid + 创建时间/镜像**至少两项**。只有 pid 不算身份（pid 会被复用）。
   *
   * @returns null（通过）或 `{ code, reason, evidence }`。
   */
  function judgeIdentity({ hello, childPid, exe, live }) {
    const pid = Number(hello.pid);
    if (live === null) {
      return { code: 'NO_READER', reason: '没有注入 readIdentity：进程身份不可核，不能接收写任务' };
    }
    if (live.ok !== true) {
      return { code: 'IDENTITY_UNPROVEN', reason: `读不到 pid ${pid} 的身份：${live.reason || 'readIdentity 没有给出可用的身份'}` };
    }
    if (live.sessionId > 0 && live.sessionId !== hello.sessionId) return { code: 'DIFFERENT_SESSION', reason: '实际进程会话与来宾 hello 不符' };
    if (!Number.isInteger(live.pid) || live.pid !== pid) {
      return { code: 'DIFFERENT_PID', reason: `readIdentity 说的是 pid ${live.pid}，hello 说的是 ${pid}` };
    }
    if (Number.isInteger(childPid) && childPid > 0 && childPid !== pid) {
      return { code: 'NOT_OUR_CHILD', reason: `spawn 给出的是 pid ${childPid}，hello 说自己是 ${pid}：说话的不是我们起的那一个` };
    }
    if (live.createdAt === '' && live.imagePath === '') {
      return { code: 'UNPROVEN', reason: '只有 pid 不算身份（pid 会被复用）：创建时间与镜像路径都缺，至少要有一样' };
    }
    if (exe !== '' && live.imagePath !== '' && live.imagePath.toLowerCase() !== exe.toLowerCase()) {
      return { code: 'DIFFERENT_IMAGE', reason: `镜像 ${live.imagePath} 不是这次启动给的 ${exe}` };
    }
    if (TEXT(hello.createdAt) !== '' && live.createdAt !== '' && TEXT(hello.createdAt) !== live.createdAt) {
      return { code: 'RECYCLED_PID', reason: `hello 的创建时间 ${hello.createdAt} 与现场读到的 ${live.createdAt} 不一致：pid 被复用了` };
    }
    if (TEXT(hello.imagePath) !== '' && live.imagePath !== '' && TEXT(hello.imagePath).toLowerCase() !== live.imagePath.toLowerCase()) {
      return { code: 'DIFFERENT_IMAGE', reason: `hello 报的镜像 ${hello.imagePath} 与现场读到的 ${live.imagePath} 不一致` };
    }
    return null;
  }

  /**
   * 启动并握手；**只有 hello 通过三道校验才 ready**（契约第 2 节）。
   *
   * @returns `{ ok, code, connectionId, hello, reason, ... }`；`code` 只会是
   *   `GUEST_READY | GUEST_NOT_GUEST_SESSION | GUEST_HANDSHAKE_TIMEOUT | GUEST_IDENTITY_MISMATCH |
   *   GUEST_SPAWN_FAILED | GUEST_PROTOCOL_MISMATCH`，另有两个本端拒绝：`GUEST_BUSY`（连接数到上限）、
   *   以及来宾自己用 `error` 帧报上来的码（原样带回，`reported` 里保留它说的那个）。
   */
  async function connect(options = {}) {
    const { backend = '', expectedSessionId = null, hostSessionId = null, exe = '', args = [], helloTimeoutMs, env = undefined } = options ?? {};
    if (liveCount() >= caps.maxConnections) {
      return {
        ok: false,
        code: 'GUEST_BUSY',
        connectionId: null,
        hello: null,
        reason: `同时活着的来宾连接已到上限 ${caps.maxConnections}：先关一条再开（首版同一子会话被占用时就是 busy）`,
      };
    }
    const record = newRecord({ backend, exe, args });
    const budget = positive(helloTimeoutMs, caps.helloTimeoutMs);

    // hello 的等待在 spawn 之前就挂好：真实管道里，子进程完全可能在 spawn 返回后立刻说话。
    let settleHello = () => {};
    const helloWait = new Promise((resolve) => {
      settleHello = resolve;
    });
    record.helloSettle = (value) => {
      settleHello(value);
      record.helloSettle = null;
    };
    record.helloTimer = schedule(() => record.helloSettle?.({ state: 'timeout', budget }), budget);

    const handshake = async () => {
      if (typeof spawn !== 'function') {
        killChild(record, '没有 spawn');
        return failure(record, 'GUEST_SPAWN_FAILED', '没有注入 spawn：一个进程都不起，也不猜执行体路径');
      }
      if (TEXT(exe).trim() === '') {
        killChild(record, '没有执行体');
        return failure(record, 'GUEST_SPAWN_FAILED', '没有执行体路径：来宾执行体必须由调用方点名（native/guest-agent/build/guest-agent.exe）');
      }
      let child = null;
      try {
        child = spawn({ exe: String(exe), args: record.args, env });
      } catch (error) {
        return failure(record, 'GUEST_SPAWN_FAILED', `spawn 抛错：${TEXT(error?.message ?? error)}`);
      }
      if (child === null || child === undefined || typeof child !== 'object') {
        return failure(record, 'GUEST_SPAWN_FAILED', 'spawn 没有给出子进程对象');
      }
      record.child = child;
      const childPid = Number(child.pid);
      record.pid = Number.isInteger(childPid) && childPid > 0 ? childPid : null;
      record.counters.spawns += 1;
      const subscribe = typeof onData === 'function' ? onData : defaultSubscribe;
      try {
        const off = subscribe({ connectionId: record.connectionId, child, onChunk: (chunk) => feed(record, chunk), onEnd: (why) => onChannelEnd(record, why) });
        record.unsubscribe = typeof off === 'function' ? off : null;
      } catch (error) {
        killChild(record, '订阅输出失败');
        return failure(record, 'GUEST_SPAWN_FAILED', `接不上子进程的输出：${TEXT(error?.message ?? error)}`);
      }

      const outcome = await helloWait;
      if (record.helloTimer !== null) {
        unschedule(record.helloTimer);
        record.helloTimer = null;
      }
      if (outcome.state === 'timeout') {
        killChild(record, '握手超时');
        if (record.handshakeNoise.length > 0) {
          // 沉默和"说的不是本协议"要分开：后者是对端版本/方言不对，不是它没吭声。
          const first = record.handshakeNoise[0];
          return failure(record, 'GUEST_PROTOCOL_MISMATCH', `握手期间收到 ${record.handshakeNoise.length} 条不是本协议的帧（${first.code}: ${first.reason}）：不尝试兼容`, {
            detail: 'unreadable-hello',
            waitedMs: clock() - record.createdAt,
            noise: record.handshakeNoise.map((one) => ({ ...one })),
          });
        }
        return failure(record, 'GUEST_HANDSHAKE_TIMEOUT', `${budget} ms 内没有收到 hello：来宾必须在启动后立刻报自己的会话 id`, { waitedMs: clock() - record.createdAt });
      }
      if (outcome.state === 'ended') {
        killChild(record, '握手前通道结束');
        return failure(record, 'GUEST_SPAWN_FAILED', `进程或管道在 hello 之前就结束了（${TEXT(outcome.why)}）：这次启动没有可用的通道`, { waitedMs: clock() - record.createdAt });
      }
      if (outcome.state === 'error') {
        // 来宾自己报的错：§3 要求它在"不是来宾会话"时输出 error 帧再退出，这里原样带回它的码。
        const reported = TEXT(outcome.frame.code);
        const code = reported.startsWith('GUEST_') ? reported : 'GUEST_PROTOCOL_MISMATCH';
        record.lastError = { code, reason: TEXT(outcome.frame.reason), at: clock() };
        record.lossReason = { code, reason: TEXT(outcome.frame.reason), at: clock() };
        record.state = 'lost';
        record.connectionHealthy = false;
        // 不杀：它自己就会退出（§3 的退出码 2）。退订是不再听这条已经判死的通道。
        detach(record);
        note(record, 'refused', `来宾自己报错 ${reported || '(无码)'}`);
        return {
          ok: false,
          code,
          connectionId: record.connectionId,
          hello: { ...outcome.frame },
          reported,
          reason: TEXT(outcome.frame.reason) || `来宾在握手阶段报错 ${reported}`,
        };
      }

      const hello = outcome.frame;
      record.hello = { ...hello };

      // ① 会话：必须是**另一个人**的会话。等于宿主会话 → 立刻杀进程（真实窗口与焦点会落在用户桌面上）。
      const announcedSession = Number(hello.sessionId);
      const host = sessionIdOf(hostSessionId);
      const expected = sessionIdOf(expectedSessionId);
      if (host === null) {
        killChild(record, '没有宿主会话 id');
        return failure(record, 'GUEST_NOT_GUEST_SESSION', '没有宿主会话 id：无法证明"来宾在自己的会话里"，这种启动不接收任何写任务', { detail: 'host-session-unknown' });
      }
      if (announcedSession === host) {
        killChild(record, 'hello 报的是宿主会话');
        return failure(record, 'GUEST_NOT_GUEST_SESSION', `hello 报的会话 ${announcedSession} 就是宿主会话：那不是来宾，那是用户的桌面`, { detail: 'host-session', killed: true });
      }
      if (expected === null) {
        killChild(record, '没有已核实的来宾会话 id');
        return failure(record, 'GUEST_NOT_GUEST_SESSION', '没有已核实的来宾会话 id：无法证明它落在我们核实的那个子会话里', { detail: 'expected-session-unknown' });
      }
      if (announcedSession !== expected) {
        killChild(record, 'hello 报的会话与已核实的子会话不一致');
        return failure(record, 'GUEST_NOT_GUEST_SESSION', `hello 报的会话 ${announcedSession} 不是已核实的来宾会话 ${expected}：不接收写任务`, { detail: 'wrong-session', killed: true });
      }

      // ② 身份：pid 必须是我们起的那个进程，且至少两项可核。
      const live = await readIdentityOf(Number(hello.pid));
      const problem = judgeIdentity({ hello, childPid: record.pid, exe: TEXT(exe), live });
      if (problem !== null) {
        killChild(record, '身份不符');
        return failure(record, 'GUEST_IDENTITY_MISMATCH', problem.reason, {
          detail: problem.code,
          evidence: { helloPid: Number(hello.pid), childPid: record.pid, live: live === null ? null : { ...live } },
        });
      }
      record.identity = { ...live };

      // ③ 版本：不同就是不兼容，没有"按低版本将就"这一档。
      const version = compareProtocolVersion(hello.protocolVersion);
      if (version.ok !== true) {
        killChild(record, '协议版本不符');
        return failure(record, 'GUEST_PROTOCOL_MISMATCH', version.reason, { announced: hello.protocolVersion });
      }

      record.state = 'ready';
      record.connectionHealthy = true;
      record.readyAt = clock();
      const ack = writeFrame(record, { kind: 'hello-ack', id: hello.id, protocolVersion: GUEST_PROTOCOL_VERSION, sessionId: expected, hostSessionId: host });
      if (ack.sent !== true) {
        killChild(record, '握手确认写不出去');
        return failure(record, 'GUEST_SPAWN_FAILED', `进程起来了但确认帧写不进去（${ack.reason}）：这不是一条可用通道`, { detail: 'ack-write-failed' });
      }
      note(record, 'ready', `会话 ${announcedSession}，pid ${record.pid}`);
      return {
        ok: true,
        code: 'GUEST_READY',
        connectionId: record.connectionId,
        hello: { ...hello },
        identity: { ...live },
        reason: '',
        socketSession: announcedSession,
      };
    };

    try {
      return await handshake();
    } catch (error) {
      // 内部异常也要有一个码：没有码的拒绝，调用方只能当成"不知道发生什么"。
      killChild(record, '握手抛错');
      return failure(record, 'GUEST_SPAWN_FAILED', `握手过程中抛错：${TEXT(error?.message ?? error)}`, { detail: 'handshake-threw' });
    } finally {
      if (record.helloTimer !== null) {
        unschedule(record.helloTimer);
        record.helloTimer = null;
      }
    }
  }

  /* ── 请求 ───────────────────────────────────────────────────────────── */

  /** 通道能不能收下一条新请求（`busy` 也收：它进队列）。 */
  function channelRefusal(record) {
    if (record.state === 'connecting') return '握手还没完成：此刻发出去的请求没有归属';
    if (record.state === 'closing' || record.state === 'closed') return '连接已经关闭：不再写出任何帧';
    if (record.state === 'lost' || record.connectionHealthy !== true) return `连接${TEXT(record.lossReason?.reason) === '' ? '不健康' : `已断线（${record.lossReason.reason}）`}`;
    return '';
  }

  /**
   * 一条请求。超时 / 取消 / 断线各有独立码，**绝不**把"没回音"当成"做完了"。
   *
   * 单连接同一时刻只有一个在途请求（guest 是单线程执行体）：第二条进队列并计入 `queued`。
   *
   * @returns Promise<`{ ok, code, id, result, reason, actionSent, outcomeConfirmed }`>；`code` 是
   *   `GUEST_OK | GUEST_TIMEOUT | GUEST_CANCELLED | GUEST_DISCONNECTED | GUEST_REMOTE_ERROR`，
   *   另有两个本端拒绝（一帧都没发，`actionSent:false`）：`GUEST_BAD_REQUEST`（帧不该发出去）、
   *   `GUEST_BUSY`（排队已满）。
   */
  function request({ connectionId, method, params, timeoutMs, signal, priority = 'normal' } = {}) {
    const record = recordOf(connectionId);
    if (record === undefined) {
      return Promise.resolve({ id: null, method: TEXT(method), ok: false, code: 'GUEST_DISCONNECTED', reason: `没有连接 ${TEXT(connectionId)}：也没有可重连的通道（不自动重连）`, actionSent: false, outcomeConfirmed: true });
    }
    if (typeof method !== 'string' || method.trim() === '') {
      return Promise.resolve({ id: null, method: '', ok: false, code: 'GUEST_BAD_REQUEST', reason: '没有方法名：一条没有 method 的请求，来宾只能猜', actionSent: false, outcomeConfirmed: true });
    }
    if (signal !== null && signal !== undefined && signal.aborted === true) {
      return Promise.resolve({ id: null, method, ok: false, code: 'GUEST_CANCELLED', reason: '取消信号在发送前就已经触发：一帧都没发，可以安全重试', actionSent: false, outcomeConfirmed: true });
    }
    const refusal = channelRefusal(record);
    if (refusal !== '') {
      return Promise.resolve({ id: null, method, ok: false, code: 'GUEST_DISCONNECTED', reason: refusal, actionSent: false, outcomeConfirmed: true });
    }
    const high = priority === 'high';
    return new Promise((resolve) => {
      if (record.inFlight !== null) {
        if (record.queue.length >= caps.maxQueued) {
          if (high) {
            const evictIdx = record.queue.findLastIndex((one) => one.priority !== 'high');
            if (evictIdx >= 0) {
              const [evicted] = record.queue.splice(evictIdx, 1);
              evicted.resolve({ id: null, method: evicted.method, ok: false, code: 'GUEST_CANCELLED', reason: '高优先级请求抢占了排队中的后台请求：一帧都没发出去', actionSent: false, outcomeConfirmed: true });
            } else {
              resolve({ id: null, method, ok: false, code: 'GUEST_BUSY', reason: `这条连接已排 ${record.queue.length} 条（上限 ${caps.maxQueued}）：来宾是单线程执行体，堆更多只会让等待更长`, actionSent: false, outcomeConfirmed: true });
              return;
            }
          } else {
            resolve({ id: null, method, ok: false, code: 'GUEST_BUSY', reason: `这条连接已排 ${record.queue.length} 条（上限 ${caps.maxQueued}）：来宾是单线程执行体，堆更多只会让等待更长`, actionSent: false, outcomeConfirmed: true });
            return;
          }
        }
        record.counters.queued += 1;
        const entry = { method, params, timeoutMs, signal, priority, resolve };
        if (high) {
          let insertAt = 0;
          while (insertAt < record.queue.length && record.queue[insertAt].priority === 'high') insertAt += 1;
          record.queue.splice(insertAt, 0, entry);
        } else if (priority === 'low') {
          record.queue.push(entry);
        } else {
          const low = record.queue.findIndex(one => one.priority === 'low');
          if (low < 0) record.queue.push(entry);
          else record.queue.splice(low, 0, entry);
        }
        note(record, 'queued', `${method}${high ? '[high]' : ''}（前面还有 ${record.inFlight.id}，队列 ${record.queue.length}）`);
        return;
      }
      runNow(record, { method, params, timeoutMs, signal, resolve });
    });
  }

  /**
   * 丢弃尚未发出的排队请求（如接管时清理尚未发送的观察截帧），不触碰已经在途的帧。
   * @returns `{ ok, dropped }`
   */
  function dropQueued({ connectionId, methods = [] } = {}) {
    const record = recordOf(connectionId);
    if (record === undefined) return { ok: false, dropped: 0 };
    const filter = Array.isArray(methods) && methods.length > 0 ? new Set(methods.map((one) => TEXT(one))) : null;
    let dropped = 0;
    for (let i = record.queue.length - 1; i >= 0; i -= 1) {
      const item = record.queue[i];
      if (filter !== null && !filter.has(item.method)) continue;
      record.queue.splice(i, 1);
      dropped += 1;
      item.resolve({
        id: null,
        method: item.method,
        ok: false,
        code: 'GUEST_CANCELLED',
        reason: '高优先级操作取消了排队中的请求：一帧都没发出去',
        actionSent: false,
        outcomeConfirmed: true,
      });
    }
    return { ok: true, dropped };
  }

  /**
   * 一批里的**一步**。桌面 v5 的能力表是 `stepGate:false`，所以严格来宾批次一次只发一可独立确认的
   * 一步；把整批塞进一条请求"省一次往返"等于把"哪一步没做"这件事一起省掉了。
   *
   * 线上形状：`{ kind:'request', method:'step', params:{ step } }`。方法名 `step` 是**本层选的**，
   * 契约第 2 节没点名它；`native/guest-agent`（owner: guest-agent-native）必须实现同一个名字。
   * 名字要改，改这一处 + 它的实现即可，别在两边各留一个别名。
   *
   * @returns 与 `request` 同形。
   */
  function sendStep({ connectionId, step, timeoutMs, signal } = {}) {
    if (!isPlainObject(step) || Array.isArray(step?.steps)) {
      return Promise.resolve({
        id: null,
        method: 'step',
        ok: false,
        code: 'GUEST_BAD_REQUEST',
        reason: '一次只发一步：收到的是数组或带 steps 的批次，拆开是调用方的事（拆了才知道哪一步可独立确认）',
        actionSent: false,
        outcomeConfirmed: true,
      });
    }
    // 载荷**摊平**：契约为 `{"method":"step","params":{"action":…}}`，来宾按这个形状读。
    // 曾经包成 `{ step: … }`，结果端到端一跑就与 C# 端对不上（`step.params.action 必填`）。
    return request({ connectionId, method: 'step', params: { ...step }, timeoutMs, signal });
  }

  /**
   * 取消一条在途请求：写一帧 `cancel`，并把这条请求按"已取消、结果未知"收尾。
   *
   * @returns `{ ok, code }`：`GUEST_CANCEL_SENT` / `GUEST_DISCONNECTED` / `GUEST_BAD_REQUEST`。
   */
  function cancel({ connectionId, id } = {}) {
    const record = recordOf(connectionId);
    if (record === undefined) return { ok: false, code: 'GUEST_DISCONNECTED', reason: `没有连接 ${TEXT(connectionId)}` };
    if (TEXT(id).trim() === '') return { ok: false, code: 'GUEST_BAD_REQUEST', reason: '取消必须点名一条请求 id：不知道取消谁，等于取消整条通道' };
    const refusal = channelRefusal(record);
    if (refusal !== '') return { ok: false, code: 'GUEST_DISCONNECTED', reason: refusal };
    const written = writeFrame(record, { kind: 'cancel', id: TEXT(id), reason: '宿主主动取消' });
    if (written.sent !== true) return { ok: false, code: 'GUEST_DISCONNECTED', reason: `cancel 帧没写出去：${written.reason}` };
    record.counters.cancels += 1;
    const flight = record.inFlight;
    if (flight !== null && flight.id === TEXT(id)) {
      flight.cancelRequested = true;
      settleInFlight(record, {
        ok: false,
        code: 'GUEST_CANCELLED',
        reason: '宿主取消：cancel 帧已发出，来宾按取消边界收尾；这条请求的结果未知，不重放',
        outcomeConfirmed: false,
      });
    }
    return { ok: true, code: 'GUEST_CANCEL_SENT', id: TEXT(id), reason: '' };
  }

  /**
   * 释放来宾侧输入。停止的第三件事（第 0 节第 4 条）：释放**状态**必须如实——
   * 回不来的释放是"待确认"，不是"已释放"。
   *
   * @returns `{ ok, code, released, releaseConfirmed, releaseState }`，
   *   `releaseState ∈ confirmed | pending | not-required`（沿用 execution-mode 的三档口径）。
   */
  async function release({ connectionId, reason = '' } = {}) {
    const record = recordOf(connectionId);
    if (record === undefined) {
      return { ok: false, code: 'GUEST_DISCONNECTED', reason: `没有连接 ${TEXT(connectionId)}：释放状态未知`, released: [], releaseConfirmed: false, releaseState: 'pending' };
    }
    const refusal = channelRefusal(record);
    if (refusal !== '') {
      return { ok: false, code: 'GUEST_DISCONNECTED', reason: `${refusal}；无法证明来宾释放了输入，按"待确认"记账`, released: [], releaseConfirmed: false, releaseState: 'pending' };
    }
    const answer = await request({ connectionId, method: 'release', params: { reason: TEXT(reason) }, timeoutMs: caps.releaseTimeoutMs });
    if (answer.ok !== true) {
      return {
        ok: false,
        code: answer.code,
        reason: answer.reason,
        released: [],
        releaseConfirmed: false,
        releaseState: 'pending',
        actionSent: answer.actionSent === true,
      };
    }
    const released = Array.isArray(answer.result?.released) ? answer.result.released.map((one) => TEXT(one)) : [];
    return {
      ok: true,
      code: 'GUEST_RELEASED',
      reason: '',
      released,
      releaseConfirmed: true,
      // 它说没有可释放的，那就是"无需释放"；不是"释放成功"。这两件事在停止回执里必须分开。
      releaseState: released.length > 0 ? 'confirmed' : 'not-required',
      note: TEXT(answer.result?.note),
      actionSent: true,
    };
  }

  /* ── 状态 ───────────────────────────────────────────────────────────── */

  function status({ connectionId } = {}) {
    const record = recordOf(connectionId);
    if (record === undefined) {
      return { state: 'lost', connectionHealthy: false, outcomeConfirmed: false, inFlight: null, queued: 0, reason: `没有连接 ${TEXT(connectionId)}` };
    }
    const live = record.state === 'ready' || record.state === 'busy';
    const flight = record.inFlight;
    return {
      connectionId: record.connectionId,
      backend: record.backend,
      state: record.state === 'ready' ? 'idle' : (record.state === 'busy' || record.state === 'connecting' ? 'busy' : 'lost'),
      connectionHealthy: record.connectionHealthy === true && live,
      // 两个独立事实：连接健康说管道，outcomeConfirmed 说账本里还有没有"发出去了但不知道结果"的请求。
      outcomeConfirmed: flight === null && record.unconfirmed.size === 0,
      inFlight: flight === null ? null : { id: flight.id, method: flight.method, sentAt: flight.sentAt, actionSent: flight.actionSent === true, cancelRequested: flight.cancelRequested === true },
      queued: record.queue.length,
      handshaking: record.state === 'connecting',
      unconfirmed: [...record.unconfirmed.values()].map((one) => ({ ...one })),
      sessionId: record.hello === null ? null : record.hello.sessionId,
      pid: record.pid,
      readyAt: record.readyAt,
      closedAt: record.closedAt,
      lastAnswer: record.lastAnswer === null ? null : { ...record.lastAnswer },
      lastLate: record.lastLate === null ? null : { ...record.lastLate },
      lastError: record.lastError === null ? null : { ...record.lastError },
      lossReason: record.lossReason === null ? null : { ...record.lossReason },
      counters: { ...record.counters },
      events: record.events.map((one) => ({ ...one })),
    };
  }

  /* ── 关闭 ───────────────────────────────────────────────────────────── */

  /**
   * 关闭一条连接：先停"新派发"，再尽最后一次叫她走（`bye`），然后**锁写**、杀句柄、等退出。
   *
   * 顺序是有讲究的：`bye` 之后写锁立刻落下，所以"关闭之后不再写出任何帧"是一条可以数出来的事实
   * （注入的 write 计数器停在那里），而不是一句承诺。
   *
   * @returns `{ ok, closed, processExited, evidence:{ exit, waitedMs, writes, byeWritten, pid } }`。
   *   `closed:true` 的意思是"我们不再说话了"；`processExited` 才是"进程真的没了"。
   */
  async function close({ connectionId, reason = '' } = {}) {
    const record = recordOf(connectionId);
    if (record === undefined) {
      return { ok: false, closed: false, processExited: false, evidence: { exit: 'absent', waitedMs: 0, writes: 0, reason: `没有连接 ${TEXT(connectionId)}` } };
    }
    if (record.state === 'closed' && record.writesLocked === true) {
      return { ok: true, closed: true, processExited: true, evidence: { exit: 'already-closed', waitedMs: 0, writes: record.counters.sent, pid: record.pid } };
    }
    const wasHealthy = record.state === 'ready' || record.state === 'busy';
    record.state = 'closing';
    // 在途与排队的请求：这条通道马上没有回音了，如实收尾（不猜它们做没做）。
    if (record.inFlight !== null) {
      settleInFlight(record, { ok: false, code: 'GUEST_DISCONNECTED', reason: '宿主关闭连接：在途请求不会再有回音，结果未知，不重放', outcomeConfirmed: false });
    }
    for (const item of record.queue.splice(0)) {
      item.resolve({ id: null, method: item.method, ok: false, code: 'GUEST_DISCONNECTED', reason: '宿主关闭连接：排队中的请求一帧都没发出去', actionSent: false, outcomeConfirmed: true });
    }
    const startedAt = clock();
    let byeWritten = false;
    if (wasHealthy) {
      const bye = writeFrame(record, { kind: 'bye', reason: TEXT(reason) });
      byeWritten = bye.sent === true;
    }
    // 从这里开始不再写出任何帧。
    record.writesLocked = true;
    record.connectionHealthy = false;
    if (typeof record.unsubscribe === 'function') {
      record.unsubscribe();
      record.unsubscribe = null;
    }
    const killed = killChild(record, `close${TEXT(reason) === '' ? '' : `：${reason}`}`);
    const exit = record.child === null ? 'absent' : await exitWaiter.waitForExit(record.child);
    record.closedAt = clock();
    const processExited = exit === 'exited' || exit === 'absent';
    record.state = processExited ? 'closed' : 'lost';
    if (processExited !== true) {
      record.lossReason = { code: 'GUEST_DISCONNECTED', reason: `关闭时进程没有在预算内退出（${exit}）：留待人工核对，不按名字回收`, at: record.closedAt };
    }
    note(record, 'closed', `exit=${exit}, bye=${byeWritten}`);
    return {
      ok: processExited,
      closed: true,
      processExited,
      evidence: {
        exit,
        waitedMs: clock() - startedAt,
        writes: record.counters.sent,
        byeWritten,
        killSent: killed.sent === true,
        pid: record.pid,
        connectionId: record.connectionId,
        writeLocked: record.writesLocked,
        counters: { ...record.counters },
      },
    };
  }

  /* ── 台账 ───────────────────────────────────────────────────────────── */

  function summary(record) {
    return {
      connectionId: record.connectionId,
      backend: record.backend,
      state: record.state === 'ready' ? 'idle' : (record.state === 'busy' || record.state === 'connecting' ? 'busy' : 'lost'),
      internalState: record.state,
      connectionHealthy: record.connectionHealthy === true,
      pid: record.pid,
      sessionId: record.hello === null ? null : record.hello.sessionId,
      createdAt: record.createdAt,
      readyAt: record.readyAt,
      closedAt: record.closedAt,
      inFlight: record.inFlight === null ? null : record.inFlight.id,
      queued: record.queue.length,
      unconfirmed: record.unconfirmed.size,
    };
  }

  return {
    connect,
    request,
    dropQueued,
    sendStep,
    cancel,
    release,
    status,
    close,
    list() {
      return [...records.values()].map(summary);
    },
    get(connectionId) {
      const record = recordOf(connectionId);
      if (record === undefined) return null;
      return { ...summary(record), hello: record.hello === null ? null : { ...record.hello }, identity: record.identity === null ? null : { ...record.identity }, events: record.events.map((one) => ({ ...one })) };
    },
    /** 生效的预算（调用方不该再自己猜一份）。 */
    limits: { ...caps },
  };
}
