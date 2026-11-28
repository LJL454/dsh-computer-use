/**
 * Node-side bridge to the long-lived compiled desktop backend.
 *
 * The worker is spawned once on first use and then answers one JSON line per
 * request. The normal path starts dsh-worker.exe directly without a script host
 * or runtime source compilation. A crashed or exited
 * worker is discarded and respawned on the next request; requests that were in
 * flight when it died reject with a clear error instead of hanging.
 *
 * Three properties this file is responsible for, because nothing downstream can
 * restore them once they are lost:
 *
 *   1. **A cancelled call is not executed later.** Cancelling has to run through
 *      the queue as well as the running request. The worker speaks one request at
 *      a time, so anything still queued here has never been written to it: that
 *      request is dropped and rejected as "nothing was sent to the desktop". A
 *      request that *was* already written is cancelled in the worker (a marker
 *      file it polls between steps, see `cancelFilePath`) and, if the worker does
 *      not come back within `cancelGraceMs`, the process is stopped rather than
 *      left driving the desktop.
 *   2. **A failed startup is recoverable.** A readiness timeout used to leave the
 *      rejected readiness promise in place, so every later call failed instantly
 *      with the same stale error and the capability never came back. A timed-out
 *      start now tears the process down and resets the state, so the next call
 *      really is a fresh attempt.
 *   3. **The caller is never told an unknown outcome is a failed one.** A timeout
 *      on a request that was already dispatched is tagged `dispatched = true`,
 *      because replaying a click or a paste that may have happened is a different
 *      (and worse) mistake than not replaying one that did not.
 *
 * And three that the second review round added, all under "取消、截止时间与恢复":
 *
 *   4. **A call's budget covers waiting, not only answering.** A request that carries
 *      `deadlineAt` starts spending when it is *accepted*: waiting in the queue is on the
 *      same clock as the worker call, so a request that never got to the worker is refused
 *      as `DEADLINE_EXCEEDED` with `delivery: not_sent` instead of queueing forever behind
 *      someone else's slow call.
 *   5. **A timeout asks first, then kills.** The cooperative cancel marker is written for
 *      the stuck request *before* the stop protocol drains, so a worker that polls between
 *      steps can unwind and release held input; the process is still killed when the grace
 *      expires, and the report says which of the two happened.
 *   6. **Rebuilding is budgeted.** Automatic respawns are counted inside a window; past the
 *      budget the queued calls fail with `WORKER_RESTART_BUDGET_EXHAUSTED` and nothing is
 *      spawned, instead of a crash-loop paying a cold start per call. A terminal that really
 *      arrived resets the count — that is the only proof the process is more than "ready".
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { buildBlockedDiagnostic, classifySecurityBlock } from '../internal/security-block.mjs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createExitWaiter } from '../internal/generation.mjs';
// 方案 P1-8 / 复核第 1 条：晚到终态的记账规则在自己的模块里，可单独测。
import { createLateReplyTracker } from '../internal/late-replies.mjs';
import { DELIVERY, INTERRUPTION, annotateError, createReceipt } from '../internal/receipt.mjs';
import { Generation, STOP_BUDGETS, stopGeneration } from './supervisor.mjs';
import { prepareNativeExecutable } from '../internal/native-runtime.mjs';
import { negotiateProtocol, createProtocolAdapter, resolveConcurrency, PARALLEL_COMMANDS, NAMED_CAPABILITIES, LOCAL_MAX_ACTIVE } from '../internal/protocol-mux.mjs';
import { createControlWriter } from '../internal/worker-control-writer.mjs';

// 复核建议第 1 条：传输层也要能回答"预算用完了"，而不是每个调用方自己拼一个错误码。
import { boundedStage, stageBudget } from '../internal/bounded-stage.mjs';
import { DEADLINE_CODE } from '../internal/call-context.mjs';
// 复核建议第 2 条：v3 进度事件一直有人**解析**、没人**读**。账本让"第几步 / 共几步"变成一个能读的字段。
import { createProgressLedger } from '../internal/progress-ledger.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = join(HERE, 'dsh-worker.exe');
/** The independent release path a force-kill uses before the worker goes away (§6 item 4). */
const RELEASE_SCRIPT = join(HERE, 'release-input.ps1');
/** How long that path may take. It sends two events; anything slower is not helping. */
const RELEASE_TIMEOUT_MS = 4_000;

/**
 * 逐步屏障里，宿主最多花多久去拿一次 before 决策（方案 §8.2：每步预算 400 ms）。
 *
 * 与 worker 自己的等待（600 ms）配合：宿主先到点，先回一条 abort/continue，worker 不必等到自己超时。
 * 一个"等太久才到的 continue"比 abort 更差——那条屏障已经过期，放行等于假装这一步有过前态。
 */
const BEFORE_DECISION_MS = 450;

/**
 * Candidate PowerShell hosts live in `internal/powershell.mjs` so that a reader which only wants to
 * *know* where PowerShell is — the doctor — does not have to load this module, and with it the whole
 * backend: spawn, readline, temp files. Re-exported here because this is where the transport uses it.
 */
export { POWERSHELL_CANDIDATES, resolvePowerShell } from '../internal/powershell.mjs';
import { resolvePowerShell } from '../internal/powershell.mjs';

/** Raised when the backend cannot start or dies mid-request. */
export class ComputerUseBackendError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ComputerUseBackendError';
    this.code = code;
    /**
     * Whether the request had already been handed to the worker when this failed.
     *
     * The distinction is the whole value of this flag: a call that was never
     * written cannot have moved the desktop, so retrying it is free, while a call
     * that was dispatched may or may not have acted, and only an observation can
     * tell the difference. Deployments must not turn the second case into a blind
     * retry.
     */
    this.dispatched = false;
  }
}

/** A per-process path the worker polls for cancellation, so no two workers share one. */
function defaultCancelFilePath() {
  return join(tmpdir(), `dsh-computer-use-cancel-${process.pid}-${randomBytes(4).toString('hex')}.flag`);
}

/**
 * 明确的单槽状态。
 *
 * 这不是"`resolveConcurrency` 的默认值"，而是"还没人做过决定"的那个状态：判据和它给出的 code 都写在
 * `internal/protocol-mux.mjs` 里，这里只是它的初值。留着这个函数是为了让"重置回单槽"只有一处写法——
 * 一处错就只会错一次，而不是在 `#teardown`、构造、失败路径上各写一份手抄的字段表。
 *
 * @param reason - 为什么现在是单槽（会出现在 status 里，供人读）。
 * @returns 与 `resolveConcurrency` 同形的对象。
 */
function singleSlotState(reason) {
  return {
    ok: false,
    enabled: false,
    maxActive: 1,
    profile: 'single',
    parallelCommands: [],
    code: 'CONCURRENCY_NOT_ANNOUNCED',
    reason,
    announced: [],
    declared: null,
    localMax: LOCAL_MAX_ACTIVE,
  };
}

/**
 * 整数读取，按 C# 侧 `Int64.TryParse(Convert.ToString(x), …, out value)` 的语义。
 *
 * 派发分类必须与 worker 的 `Program.ClassifyRequest` **逐条同构**（方案 §四.3）：`maxCaptures` 与
 * `window`/`hwnd` 两处都是"整数字面量才算数"。`Number(true) === 1`、`Number('3x') === NaN` 这类
 * JS 转换会让两侧对同一次调用给出两种结论，而那种不一致只在真机上以"一条请求被派进了错误的槽"出现。
 *
 * @param value - 参数里的原始值。
 * @returns 整数，或 null（缺失/布尔/浮点/带单位都不是整数）。
 */
function integerOf(value) {
  if (value === undefined || value === null) return null;
  // Convert.ToString(12.0) 是 "12"，所以这里用 String() 而不是 typeof 判定。
  const text = String(value).trim();
  if (/^[+-]?\d+$/.test(text) !== true) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * C# `R.Bool` 的 JS 对照（`native/worker/Runtime.cs:56`）。
 *
 * 派发分类里 `deliverable` 这一条必须与 worker 同结论，否则同一次调用会被派进两个不同的槽：
 *
 *   * `null`/缺失 → false；`boolean` → 原值；
 *   * `string` → **长度 > 0**。注意 `'false'` 是**真**——R.Bool 不看内容，而"两侧一致"比"看起来像假"重要；
 *   * 数组 → 长度 1 时看那一个元素，否则长度 > 0；
 *   * 数字 → `!= 0`（`NaN != 0` 也是真，与 `Convert.ToDouble` 一致）；
 *   * 其余（对象等）→ true。
 *
 * @param value - 参数里的原始值。
 * @returns 布尔。
 */
function truthyOf(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length === 1 ? truthyOf(value[0]) : value.length > 0;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  return true;
}

/**
 * One long-lived native worker conversation. The historical class name remains
 * an API alias; only explicit developer fixtures select a PowerShell host.
 *
 * Timeout invariant: `#defaultTimeoutMs` must stay longer than the worker's
 * longest single blocking operation, otherwise a legitimate slow command would be
 * killed by the transport instead of answering. The worker's worst case is a key
 * hold, capped at 10 s, plus process scheduling — comfortably inside the 20 s
 * default. Commands that can run longer than that (UI Automation walks, deep
 * window trees) pass an explicit `timeoutMs`.
 */
export class PowerShellBackend {
  #script;
  #command;
  #legacyFixture = false;
  #child = null;
  /**
   * 控制通道（方案 §8.1）：ACK 必须绕开正在阻塞的普通请求队列，所以它有自己的写端与独立 id 号段。
   * 每个 child 一份，换代即重建 —— 旧代对象的 stdin 已经不属于这一代了。
   */
  #control = null;
  #controlChild = null;
  /** 进程创建的注入点（方案 4.1：把 spawn 放在边界适配器上，核心状态测试用可控驱动）。 */
  #spawn;
  /** 当前这一代 worker（方案 4.4 / PR06）：身份、状态与停止报告都挂在它上面。 */
  #generation = null;
  #nextGeneration = 1;
  /** 最近一次**经 supervisor 的**停止报告（超时、取消宽限到期、显式停止）。 */
  #lastStopReport = null;
  /** 停止预算，可由构造参数覆盖；报告里带每一步的实际耗时。 */
  #stopBudgets = STOP_BUDGETS;
  /** 正在重启的过程中，避免 #pump 反复触发。 */
  #restarting = false;
  /** 正在进行的停止（六步协议），让"重启新代"能先等旧的停完。 */
  #stopPromise = null;
  /** id -> entry for requests that have been written to the worker. */
  #pending = new Map();

  /** Requests accepted but not written yet: the part of the queue a cancel can still drop. */
  #queue = [];
  /**
   * 已经写进 worker、还没拿到终态的请求 id（就是 `#pending` 里"真的在跑"的那部分）。
   *
   * 方案 §8.2：旧的 `#runningId` 是个标量，也就是"同时只能有一条"。现在它是集合，因为这一代 worker
   * 可能宣布了 `request.concurrent-read.v1` 并给出 `concurrency{...}`——那时两个读可以同时在飞。
   * `#pending` 保持 Map（id → entry），因为它还负责"哪些 id 已经派发"这件事（回执、晚到终态、取消）。
   */
  #activeIds = new Set();
  /**
   * 当前独占整条通道的请求 id（null = 没有独占在跑）。
   *
   * 独占的含义是"通道里只有它"：写、batch、uiact、焦点/剪贴板、显式 save_path 的截图都算。
   * 它在飞时第二个槽不开；反过来，两条读在飞时队首的独占要等它们结束。
   */
  #exclusiveId = null;
  /** 已派发的截图写到的规范化路径 → 请求 id：两条并发绝不能写同一个文件。 */
  #activePaths = new Map();
  /**
   * 这一代 worker 的并发协商结论（`internal/protocol-mux.mjs` 的 `resolveConcurrency`）。
   *
   * 缺省是**明确的单槽**：没握手、握手没宣布、宣布得不完整、或本机上限更小，都只会得到 1。
   * 换代（`#teardown`）时重置回这里——新进程必须自己重新宣布，不能让上一代的能力留在这一代上。
   */
  #concurrency = singleSlotState('no handshake has been read yet on this worker generation');
  #nextId = 1;
  #ready = null;
  #info = null;
  #lines = null;
  #stderr = [];
  #defaultTimeoutMs;
  #startTimeoutMs;
  /**
   * Long-tail counters for the transport.
   *
   * An average hides every one of these and each is a cost a caller really pays at the
   * tail: a queued request waited behind another one (the worker is single-threaded, so a
   * five-second capture delays everything after it), a timeout also costs a restart, and a
   * restart costs the next request the worker's whole cold start. Read by tests and by the
   * host's diagnostics; nothing here changes behaviour.
   */
  #stats = { requests: 0, dispatched: 0, timeouts: 0, cancelled: 0, spawns: 0, queuedMs: 0, workerMs: 0, queueDeadlineHits: 0, restartRefusals: 0 };
  /**
   * 有限重建（复核建议第 1 条）：自动重启的时间戳，只在窗口内计数。
   *
   * 旧行为里"超时 → 杀掉 → 下一条请求立刻拉起"没有上限：一个每次都会卡住的窗口
   * （UIA 挂死、显卡设备丢失）于是让每条调用各付一次冷启动，看起来像"插件很慢"，而不是
   * "这台机器上有一个窗口正在让 worker 卡住"。计数只影响**自动**重启；显式 start() 不受限。
   */
  #restarts = [];
  /** 窗口与次数；构造参数可覆盖，测试因此不用等 30 秒。 */
  #restartBudget;
  /**
   * 方案 P1-3 第 4 步：协商出来的 adapter。协商**之前**它是 null，因为那时唯一的合法行是 ready。
   * 协商失败时它保持 null 且 worker 被拒绝——不是"先 ready 再试"。
   */
  #adapter = null;
  /** 协议层的少量诊断：条数与原因都有界，不能因为一条噪声就无限增长。 */
  #protocolDiagnostics = [];
  #protocolCounts = { events: 0, strays: 0, terminals: 0, late: 0 };
  /** 晚到终态的记账（方案 P1-8）：哪些 id 已经结算过、丢了几条、最近几条是什么。 */
  #lateReplies = createLateReplyTracker();
  /** v3 进度事件的读者（复核第 2 条）：每个请求最多一条记录，有界。 */
  #progress = createProgressLedger();
  #disposed = false;
  #cancelFilePath;
  #cancelGraceMs;
  /**
   * Where this backend is in its own lifecycle (9.txt §5.12).
   *
   * `starting` and `ready` are the two states a request may bind to; `stopping` means a
   * worker was killed (a timeout, a cancel that would not unwind) and its process is still
   * on its way out, so a new request waits for it instead of writing into a dying pipe.
   */
  #state = 'idle';
  /** 等待"被停掉的那一代真的退出了"（按 child 识别，见 internal/generation.mjs）。 */
  #exitWaiter = createExitWaiter();
  /** Where the worker mirrors held input, so a force-kill can release it (§6 item 4). */
  #heldFilePath;
  /** 方案 P1-4 的 R6：这个后端被要求以什么角色启动（'host' 或 'observer'）。 */
  #requestedRole;
  /** What the last force-kill's independent release said. */
  #lastRelease = null;
  /** `dispose()` 发起的那一次独立释放（松手 + 清镜像），供调用方等待（§6 后半）。 */
  #disposeRelease = null;
  /**
   * 独立释放用的启动器。默认就是 `spawn`；测试可以换掉它，这样"释放到底起没起一个新进程"
   * 才是可断言的，而不是"跑一次真机看看键卡不卡"。
   */
  #releaseSpawn;
  /** 正在进行的一次释放（单飞）。两条并发的释放会互相删掉对方要读的快照。 */
  #releaseInFlight = null;
  constructor(options = {}) {
    this.#script = options.executablePath ?? options.scriptPath ?? DEFAULT_SCRIPT;
    // Explicit legacy fixtures remain usable by developer tests; production always uses the EXE.
    this.#legacyFixture = options.powerShell != null || /\.ps1$/i.test(this.#script);
    this.#spawn = typeof options.spawn === 'function' ? options.spawn : spawn;
    this.#requestedRole = String(options.role ?? 'host').toLowerCase() === 'observer' ? 'observer' : 'host';
    this.#stopBudgets = { ...STOP_BUDGETS, ...(options.stopBudgets ?? {}) };
    this.#command = this.#legacyFixture ? (options.powerShell ?? resolvePowerShell()) : this.#script;
    this.#defaultTimeoutMs = options.timeoutMs ?? 30_000;
    // Startup includes CLR initialization and security scanning, so it gets its
    // own budget. It is a real option rather than a constant because
    // the timeout path is exactly the one that has to be exercised by a test, and a test
    // cannot wait thirty seconds to watch a failure recover.
    this.#startTimeoutMs = Number.isFinite(options.startTimeoutMs)
      ? Math.max(1, options.startTimeoutMs)
      : Math.max(this.#defaultTimeoutMs, 30_000);
    this.#cancelFilePath = options.cancelFilePath ?? defaultCancelFilePath();
    this.#cancelGraceMs = Number.isFinite(options.cancelGraceMs) ? Math.max(100, options.cancelGraceMs) : 2_000;
    this.#restartBudget = {
      max: Number.isFinite(options.restartBudget?.max) ? Math.max(0, Math.floor(options.restartBudget.max)) : 3,
      windowMs: Number.isFinite(options.restartBudget?.windowMs) ? Math.max(1, Number(options.restartBudget.windowMs)) : 30_000,
    };
    // §6 item 4: where the worker mirrors what it is holding, and what the last independent
    // release managed to do. The file name rides on the same per-instance identity as the
    // cancel file, so two backends in one process can never release each other's input (§6 ⑧).
    this.#heldFilePath = options.heldFilePath ?? `${this.#cancelFilePath}.held.json`;
    // 释放进程的启动器：只给测试注入，生产就是 node:child_process 的 spawn。
    this.#releaseSpawn = typeof options.releaseSpawn === 'function' ? options.releaseSpawn : spawn;
  }

  /** Metadata reported by the worker at startup (DPI mode, monitors, pid, generation). */
  get info() {
    return this.#info;
  }

  /** Whether a live worker is currently answering. */
  /** 这个后端被要求的角色；worker 的 ready 报了角色就以它为准。 */
  get role() {
    const reported = String(this.info?.role ?? '').toLowerCase();
    if (reported === 'observer' || reported === 'host') return reported;
    return this.#requestedRole ?? 'unknown';
  }

  get alive() {
    return this.#child !== null && this.#child.exitCode === null && !this.#disposed;
  }

  /** The lifecycle state, for diagnostics and for the tests that exercise it. */
  get state() {
    return this.#state;
  }

  /** How many requests are waiting for the worker, including the one it is running. */
  get outstanding() {
    return this.#queue.length + this.#pending.size;
  }

  /**
   * 这一代允许几个请求同时占用 worker（1 = 单槽，2 = 两槽）。
   *
   * 上限永远是**取小**：本机 2、worker 的 `concurrency.maxActiveRequests`、profile 的上限，三者取 min。
   * 所以"worker 宣布 4"得到的仍然是 2。
   */
  get maxActive() {
    const declared = Number(this.#concurrency?.maxActive ?? 1);
    return Number.isFinite(declared) && declared >= 2 ? Math.min(LOCAL_MAX_ACTIVE, Math.floor(declared)) : 1;
  }

  /** 现在有几个请求真的占着 worker，以及独占的是谁。 */
  get activeCount() {
    return this.#activeIds.size;
  }

  /**
   * 并发协商的完整结论，供 `/status`、诊断和测试读**而不是猜**。
   *
   * `enabled === false` 是正常状态：今天发布的 worker 还没宣布那两条命名能力。这个字段存在的意义
   * 就是让"为什么还是单槽"有一个可读的答案（`code` + `reason`），而不是让人去看代码推断。
   */
  get concurrency() {
    return {
      ...this.#concurrency,
      maxActive: this.maxActive,
      active: [...this.#activeIds],
      exclusive: this.#exclusiveId,
      activePaths: [...this.#activePaths.keys()],
      localMax: LOCAL_MAX_ACTIVE,
      requiredCapabilities: [NAMED_CAPABILITIES.concurrentRead, NAMED_CAPABILITIES.cancel],
    };
  }

  /** The marker file the worker watches; the host reports it in diagnostics. */
  get cancelFilePath() {
    return this.#cancelFilePath;
  }

  /** The transport's long-tail counters (see the field's comment), as a copy. */
  get stats() {
    const allowance = this.#restartAllowance();
    return {
      ...this.#stats,
      // 这一代之后还能自动重建几次、窗口里已经用掉几次：拒绝时调用方看到的 `retryInMs` 就是从这里来的。
      restarts: allowance.used,
      restartBudget: { max: this.#restartBudget.max, windowMs: this.#restartBudget.windowMs, used: allowance.used, exhausted: allowance.allowed !== true },
      // 方案 P1-3：协议层自己的账。`events` 是**真的转发给订阅者**的进度条数；`strays` 是被丢弃的
      // 行（噪声、重复/倒退 seq、终态之后的事件、v2 通道上的事件）。两者分开，才能回答"没有进度
      // 是因为没有事件，还是因为事件都被丢了"。
      protocol: this.#adapter === null ? null : this.#adapter.protocol,
      capabilities: this.#adapter === null ? null : { ...this.#adapter.capabilities },
      /**
       * 方案 §8.1：并发这一代到底几点槽，以及为什么。
       *
       * 放进 `stats`（而不是新开一个路由）是因为它属于传输层的事实，而 `/status` 已经在报 `stats`。
       * `active`/`exclusive` 两个字段让"此刻真的在并发吗"可以被采样，而不是只看声明。
       */
      concurrency: {
        enabled: this.#concurrency?.enabled === true,
        maxActive: this.maxActive,
        profile: String(this.#concurrency?.profile ?? 'single'),
        code: String(this.#concurrency?.code ?? 'CONCURRENCY_NOT_ANNOUNCED'),
        parallelCommands: [...(this.#concurrency?.parallelCommands ?? [])],
        active: this.#activeIds.size,
        exclusive: this.#exclusiveId,
      },
      events: this.#protocolCounts.events,
      terminals: this.#protocolCounts.terminals,
      // 晚到的终态条数：它们被丢弃且没有结算任何请求（复核第 1 条要的证据）。
      lateTerminals: this.#lateReplies.stats().late,
      lateReplies: this.#lateReplies.stats(),
      // 进度账本的计数：`updated` 是**真的**被读进来的事件数，`ignored` 是没推进任何显示的那些
      // （未知请求、答案之后、seq 不前进）。后者不封顶，否则"进度卡住"会看起来像"没有事件"。
      progress: this.#progress.describe(),
      strays: this.#protocolCounts.strays,
      diagnostics: this.#protocolDiagnostics.slice(-8),
    };
  }

  /** Whether this worker streams progress events (v3) or answers once per request (v2). */
  get progressStreaming() {
    return this.#adapter?.streamsEvents === true;
  }

  /**
   * What a session's chip may show for the request that is running now, or `null`.
   *
   * `null` is the honest answer for "no events yet" as well as "nothing is running": a bar at 0 %
   * that nothing measured is worse than no bar. The numbers come from the worker's own events, so a
   * request that never emits one cannot produce progress here.
   */
  progressFor(sessionKey = '') {
    return this.#progress.forSession(typeof sessionKey === 'string' ? sessionKey : '');
  }

  /**
   * Start the worker if it is not running and wait for its readiness line.
   * @returns startup metadata.
   */
  async start(options = {}) {
    if (this.#disposed) throw new ComputerUseBackendError('the computer-use backend has been disposed', 'DISPOSED');
    // 被安全软件**确认**拦下之后，同一个文件不再拉起：每次重试都会再触发一次扫描，用户只会看到
    // "又失败了"。诊断随错误一起返回，等用户处理完（更新情报/复核版本）再显式清掉。
    if (this.#securityBlock !== null && this.#securityBlock.confidence === 'confirmed') {
      const error = new ComputerUseBackendError(
        `the computer-use worker was blocked by ${this.#securityBlock.vendor} (${this.#securityBlock.errorId || this.#securityBlock.signature})`,
        SECURITY_BLOCK_CODE,
      );
      error.diagnostic = this.#securityBlock;
      throw error;
    }
    if (this.#ready !== null && (this.#state === 'starting' || this.#state === 'ready')) return this.#ready;
    // 有限重建：**自动**再拉起一代要花预算。第一次启动不算重建（那时没有上一代可"重建"），
    // 之后的每一次都计数；`force` 留给用户的显式恢复动作，不留给"再试一次"的模型。
    const respawn = this.#nextGeneration > 1;
    if (respawn && options.force !== true) {
      const allowance = this.#restartAllowance();
      if (allowance.allowed !== true) {
        this.#stats.restartRefusals += 1;
        const error = new ComputerUseBackendError(
          `the computer-use worker was rebuilt ${allowance.used} time(s) within ${this.#restartBudget.windowMs} ms, which is the rebuild budget; it will not be started again for ${allowance.retryInMs} ms, and nothing was sent to the desktop`,
          'WORKER_RESTART_BUDGET_EXHAUSTED',
        );
        error.retryInMs = allowance.retryInMs;
        throw error;
      }
    }
    // A worker was killed to break a stuck call: wait for that process to be gone before
    // binding a new request to anything (§5.12: 超时后等待旧实例退出或隔离).
    if (this.#state === 'stopping') await this.#exited();
    if (this.#disposed) throw new ComputerUseBackendError('the computer-use backend has been disposed', 'DISPOSED');
    if (!existsSync(this.#script)) {
      throw new ComputerUseBackendError(`computer-use worker executable not found at ${this.#script}`, 'NO_WORKER_SCRIPT');
    }
    // A stale marker from an earlier worker would cancel this one's first request.
    if (!this.#legacyFixture) this.#command = prepareNativeExecutable(this.#script);
    this.#clearCancelFile();
    this.#state = 'starting';
    if (respawn && options.force !== true) this.#noteRestart();
    const child = this.#spawn(
      this.#command,
      this.#legacyFixture
        ? ['-NoProfile', '-NonInteractive', '-File', this.#script]
        : (this.#requestedRole === 'observer' ? ['--role', 'observer'] : []),
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          DSH_COMPUTER_USE_SETTLE_MS: '100',
          DSH_COMPUTER_USE_FRAME_VERIFY_MS: '8000',
          ...process.env,
          DSH_COMPUTER_USE_CANCEL_FILE: this.#cancelFilePath,
          DSH_COMPUTER_USE_HELD_FILE: this.#heldFilePath,
        },
      },
    );
    this.#child = child;
    // 每一代都有自己的身份：进程、取消文件、引用代次都跟着它走，旧代的事件不会被当成新代的。
    this.#generation = new Generation({ id: this.#nextGeneration, child, budgets: this.#stopBudgets });
    this.#nextGeneration += 1;
    this.#generation.markStarting();
    this.#stats.spawns += 1;
    this.#stderr = [];
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.#stderr.push(chunk);
      if (this.#stderr.length > 40) this.#stderr.shift();
    });
    // A broken pipe surfaces as an 'error' event on the stream, not as a throw
    // from write(); unhandled it would take the whole host process down.
    child.stdin.on('error', () => {
      /* the exit handler reports it; the caller is rejected there */
    });

    this.#ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new ComputerUseBackendError(
          `the computer-use worker did not start within ${this.#startTimeoutMs} ms: ${this.#stderrText()}`,
          'START_TIMEOUT',
        );
        // The one bug this block exists for: rejecting alone left the failed
        // readiness promise installed, so every later call failed instantly with
        // this same message and the capability never recovered.
        this.#failReady(error);
        this.#failOutstanding(new ComputerUseBackendError('the computer-use worker did not start', 'WORKER_EXITED'));
        this.#stopChild(child);
        this.#teardown();
      }, this.#startTimeoutMs);
      this.#readyTimer = timer;
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    // A synchronous spawn failure (missing executable) surfaces as an 'error' event.
    child.on('error', (error) => {
      if (this.#child !== child) return;
      this.#failReady(new ComputerUseBackendError(`could not spawn ${this.#command}: ${error.message}`, 'SPAWN_FAILED'));
      this.#failOutstanding(new ComputerUseBackendError(`could not spawn ${this.#command}`, 'SPAWN_FAILED'));
      this.#teardown();
    });

    this.#lines = createInterface({ input: child.stdout });
    this.#lines.on('line', (line) => this.#onLine(line));
    child.on('exit', (code, signal) => {
      // Only the worker that is still *this* backend's worker reports its own death.
      // A process killed for a timeout or a cancel is replaced immediately, and its
      // exit event arrives asynchronously — without this guard it would reject the fresh
      // attempt's readiness promise, which is the same "never recovers" bug in a new
      // disguise (the fault-injection test caught exactly that).
      if (this.#child !== child) return;
      const detail = `the computer-use worker exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`;
      // 计划内的停止（六步协议正在跑）与"进程自己死了"必须分开：前者里排队的请求**一次都没派发**，
      // 它们属于下一代；后者只能全部失败。方案 4.4 第 6 步就是这条。
      const planned = this.#stopPromise !== null || this.#state === 'stopping';
      this.#failReady(new ComputerUseBackendError(`${detail}: ${this.#stderrText()}`, 'WORKER_EXITED'));
      if (planned) {
        for (const entry of [...this.#pending.values()]) {
          // 已经进入停止路径的请求由那条路径自己结算（超时要报超时、取消要报取消），这里不能
          // 用"worker 退出了"覆盖它的原因。它占用的运行位会在那次停止的 `.then` 里清掉。
          if (entry.stopping === true) continue;
          this.#finish(entry, this.#copyFailure(entry, new ComputerUseBackendError(`${detail}: ${this.#stderrText()}`, 'WORKER_EXITED'), INTERRUPTION.driver_exit));
        }
      } else {
        this.#failOutstanding(new ComputerUseBackendError(`${detail}: ${this.#stderrText()}`, 'WORKER_EXITED'));
      }
      this.#teardown();
      // 方案 4.19.3：被安全软件拦下的同一个文件不再自动重启 —— 换一种 PowerShell 调用方式继续试
      // 同样不会通过，只会把"确定被拦"变成"反复被拦"。诊断留在 `lastSecurityBlock` 里给 status 用。
      this.#recordSecurityBlock({ phase: 'launch', exitCode: code, signal, stderr: this.#stderrText() });
      if (planned && !this.#disposed && this.#queue.length > 0 && this.#securityBlock === null) void this.#restartThenPump();
    });

    return this.#ready;
  }

  /** 最近一次被安全软件拦截的诊断（方案 4.19.3 的 `BackendBlockedBySecurity`）。 */
  #securityBlock = null;
  /** 驱动代次：每次成功拉起 worker 递增，诊断里用它对齐"哪一代被拦"。 */
  #driverGeneration = 0;
  /** 实际工作进程文件的 SHA256（读一次就缓存）：诊断里要能对上具体文件。 */
  #scriptHashCache = null;

  get generation() {
    return this.#driverGeneration;
  }

  get #scriptHash() {
    if (this.#scriptHashCache !== null) return this.#scriptHashCache;
    try {
      this.#scriptHashCache = createHash('sha256').update(readFileSync(this.#script)).digest('hex');
    } catch {
      this.#scriptHashCache = '';
    }
    return this.#scriptHashCache;
  }

  get lastSecurityBlock() {
    return this.#securityBlock;
  }

  /**
   * 显式清除"被拦"的诊断，让下一次启动重新尝试。
   *
   * 只给用户的明确动作调用（例如更新了安全情报并确认版本无误之后）；模型不能靠换一个会话
   * 或重试工具来绕开它。
   */
  clearSecurityBlock() {
    this.#securityBlock = null;
  }

  /**
   * 把这次退出归类：真的被拦才记诊断，并且**只有**在确认被拦时禁止自动重启。
   *
   * @param {object} detail - `{ phase, exitCode, signal, stderr, delivery }`。
   */
  #recordSecurityBlock(detail) {
    const stderr = typeof detail?.stderr === 'string' ? detail.stderr : '';
    if (classifySecurityBlock(stderr).blocked === false) return null;
    this.#securityBlock = buildBlockedDiagnostic({
      phase: detail?.phase ?? 'launch',
      stderr,
      exitCode: detail?.exitCode,
      driverGeneration: this.generation,
      delivery: detail?.delivery,
      scriptHash: this.#scriptHash,
    });
    return this.#securityBlock;
  }

  #readyTimer = null;
  #readyResolve = null;
  #readyReject = null;

  #stderrText() {
    const text = this.#stderr.join('').trim();
    return text === '' ? '(no stderr)' : text.slice(-800);
  }

  #failReady(error) {
    if (this.#readyReject !== null) {
      clearTimeout(this.#readyTimer);
      const reject = this.#readyReject;
      this.#readyReject = null;
      this.#readyResolve = null;
      reject(error);
    }
  }

  #teardown() {

    this.#lines?.close();
    this.#lines = null;
    this.#child = null;
    this.#ready = null;
    this.#readyReject = null;
    this.#readyResolve = null;
    this.#info = null;
    this.#activeIds.clear();
    this.#exclusiveId = null;
    this.#activePaths.clear();
    // 换代 = 重新协商：上一代宣布过的并发能力不能留到这一代（新进程还没说过自己会不会）。
    this.#concurrency = singleSlotState('the worker was replaced; the new generation has not announced anything yet');
    // 新进程要重新协商：旧代的 adapter 属于旧代的协议，留着只会把新 ready 当成 stray。
    this.#adapter = null;
    // A backend that has been disposed stays disposed; anything else is idle and will start
    // a fresh worker on the next request.
    this.#state = this.#disposed ? 'disposed' : 'idle';
  }

  /**
   * 方案 P1-3 第 4 条：ready 行是**协商点**，不是"可以开始用了"的广播。
   *
   * 旧实现调用 `negotiateProtocol` 之后无条件把状态置为 ready：协商失败的结果只是躺在
   * `this.negotiation` 里没人看，于是宿主照常把请求发给一个它读不懂的 worker。现在协商失败就是
   * 拒绝——reject ready、停掉这个进程、不派发任何一行。
   */
  #onReadyLine(payload) {
    this.#info = payload.info ?? {};
    const negotiation = negotiateProtocol(payload);
    this.negotiation = negotiation;
    if (negotiation.ok !== true) {
      const error = new ComputerUseBackendError(
        `the computer-use worker announced protocol ${negotiation.protocol}, which this host cannot interpret (${negotiation.reason}); nothing was sent`,
        'PROTOCOL_MISMATCH',
      );
      this.#adapter = null;
      this.#noteProtocol({ reason: error.message });
      this.#state = 'stopping';
      const child = this.#child;
      this.#failReady(error);
      if (child !== null) void this.#stopChild(child, { reason: 'the worker speaks a protocol this host cannot interpret' }).catch(() => {});
      return;
    }
    this.#adapter = createProtocolAdapter(negotiation, {
      onEvent: (event) => {
        // 复核第 2 条：这是 v3 事件唯一的读者。adapter 已经做了去重与"终态之后"的判断，账本再
        // 独立判断一次是因为它还要守住"计数不倒退"和"未知请求"这两条显示侧的规则。
        this.#progress.update(event);
        // 订阅者是观察者：它抛错不能弄坏通道（方案 P1-3 第 6 条）。adapter 已经兜了一层，
        // 这里再兜一层是因为宿主装的回调不受我们控制。
        try {
          this.onWorkerEvent?.(event);
        } catch {
          /* a listener must not break the channel */
        }
      },
      onStray: (entry) => this.#noteProtocol(entry),
    });
    // 方案 §8.1：并发**只从这一次握手读**。
    //
    // 不是"protocol 5 就并发"，也不是"宿主改好了就并发"：命名能力（`request.concurrent-read.v1`）、
    // 取消能力（`request.cancel.v1`）、`concurrency{profile,maxActiveRequests,parallelCommands}` 三项
    // 同时成立才启用第二个槽，上限取 min(本机 2, worker 宣布值)。缺任何一项都落回 1，`code` 说清原因。
    this.#concurrency = resolveConcurrency(payload, { localMax: LOCAL_MAX_ACTIVE });
    clearTimeout(this.#readyTimer);
    this.#state = 'ready';
    this.#driverGeneration += 1;
    this.#generation?.markReady();
    const resolve = this.#readyResolve;
    this.#readyReject = null;
    this.#readyResolve = null;
    if (resolve !== null) resolve(this.#info);
  }

  /** 记一条协议层的异常行。有界：只留最近 64 条，计数不封顶。 */
  #noteProtocol(entry) {    this.#protocolCounts.strays += 1;
    this.#protocolDiagnostics.push({
      at: Date.now(),
      reason: String(entry?.reason ?? 'unknown'),
      type: entry?.payload?.type ?? null,
      requestId: entry?.payload?.requestId ?? entry?.payload?.id ?? null,
    });
    while (this.#protocolDiagnostics.length > 64) this.#protocolDiagnostics.shift();
  }

  /**
   * Stop one worker generation through the six-step protocol (方案 4.4 / PR06).
   *
   * 旧实现是"发 shutdown，800 毫秒后 kill"：没有准入关闭、没有协作等待与强制终止的分界，
   * 也分不清"进程真的没了"与"按住的键真的松了"。现在顺序、预算与报告都在
   * `backend/supervisor.mjs` 里，这里只负责把本后端的钩子接上去：
   *
   *   closeAdmission → 拒绝新请求（并可选择把未派发请求记为取消）
   *   waitForDrain   → 协作预算内等在飞请求结束
   *   kill           → 终止受控旧进程
   *   waitForExit    → 按 child 等实际退出（internal/generation.mjs）
   *   release        → 独立释放程序（held-input 清单）
   *   cleanup        → 清取消标记
   *
   * @param child - the process to stop; defaults to the current one.
   * @param options - `{ reason, cancelQueued, cancelId }`。`cancelId` 是写进协作取消标记的请求 id：
   *   超时路径用它先**请** worker 停手，再在宽限到期时终止进程。
   * @returns 停止报告，或 null（没有进程可停）。
   */
  async #stopChild(child = this.#child, options = {}) {
    if (child === null || child === undefined) return null;
    if (!this.#disposed) this.#state = 'stopping';
    const generation = this.#generation !== null && this.#generation.child === child
      ? this.#generation
      : new Generation({ id: 0, child, budgets: this.#stopBudgets });
    // 同一代只跑一次停止；这里再记一个进程外的 promise，好让"重启新代"能先等旧的停完。
    const running = (async () => stopGeneration(generation, {
      reason: options.reason ?? 'the worker was stopped',
      closeAdmission: (reason) => {
        if (!this.#disposed) this.#state = 'stopping';
        if (options.cancelQueued !== true) return 0;
        const queued = this.#queue.splice(0);
        for (const entry of queued) {
          const failure = new ComputerUseBackendError(`${reason}; the request was dropped before dispatch, so nothing was sent to the desktop`, 'ABORTED');
          failure.interruption = INTERRUPTION.cancel;
          this.#settle(entry, failure, undefined);
        }
        return queued.length;
      },
      cancelInFlight: () => {
        // 复核第 1 条：停止协议里的"协作取消"必须真的发出信号。旧实现只 `return true`：超时路径
        // 从未写过取消标记，于是那 800 ms 的协作预算只是在等一个没人通知的进程。取消路径可能已经
        // 写过同一个 id，重复写没有副作用。
        // 两条在飞时先挑**还没被标记 stopping** 的那一条：目标通常是"正在卡住的那条"，而不是随便一条。
        const id = options.cancelId
          ?? [...this.#pending.values()].filter((one) => one.stopping !== true).at(-1)?.id
          ?? [...this.#pending.keys()].at(-1);
        if (id === undefined) return false;
        return this.#touchCancelFile(String(id));
      },
      waitForDrain: (ms) => this.#drainPending(ms),
      kill: () => {
        try {
          if (child.exitCode === null) child.kill();
        } catch {
          /* the process is already gone */
        }
      },
      waitForExit: () => this.#exitWaiter.waitForExit(child),
      // 六步里的"释放"必须读**停之前**抄下的快照，不能读那个正在退场的 worker 的账本：
      // 它退场时会把镜像清掉，于是释放进程拿到一份"什么都没按"的文件、报告 ok——键却还按着。
      // 这条竞态在真机上被实测到过（见 docs/phase1-baseline.md 第十五轮）。
      release: () => this.#releaseHeldInput(this.#snapshotHeldInput()),
      cleanup: () => this.#clearCancelFile(),
    }))();
    // 同一个身份陷阱（PR04 的教训）：`#stopPromise` 要存 finally 派生的那个 promise，比较的也必须
    // 是它自己，否则引用永远清不掉，"还在停"就会变成永久状态。
    const finalPromise = running.finally(() => {
      if (this.#stopPromise === finalPromise) this.#stopPromise = null;
    });
    this.#stopPromise = finalPromise;
    const report = await running;
    this.#lastStopReport = report;
    return report;
  }

  /**
   * 等旧代停完，再起一代新的，然后继续派发队列里的请求。
   *
   * 旧行为是"上一代停了，队列里所有请求一起以 WORKER_EXITED 失败"：一次超时会让别的会话
   * 排队的调用陪葬，而它们**一次都没写出去**。现在它们被放回队列，在新代上继续跑 —— 这正是
   * 回执里 `not_sent` 的含义（方案 4.5：只有能证明未派发时才允许记录 not_sent）。
   *
   * 失败路径不需要额外的重试风暴：`start()` 自己会在启动失败时把队列判掉。
   */
  async #restartThenPump() {
    if (this.#disposed || this.#restarting) return;
    const allowance = this.#restartAllowance();
    if (allowance.allowed !== true) {
      // 预算用完：**不**再拉进程。排队的请求一次都没写出去，所以它们拿到 not_sent 回执和一个
      // 具体等待时间；这比"每条调用各付一次冷启动、然后各自超时"更接近事实。
      this.#stats.restartRefusals += 1;
      const error = new ComputerUseBackendError(
        `the computer-use worker was rebuilt ${allowance.used} time(s) within ${this.#restartBudget.windowMs} ms, which is the rebuild budget; it will not be started again for ${allowance.retryInMs} ms, and the queued calls were never written to it (nothing was sent to the desktop)`,
        'WORKER_RESTART_BUDGET_EXHAUSTED',
      );
      error.interruption = INTERRUPTION.driver_exit;
      error.retryInMs = allowance.retryInMs;
      this.#failOutstanding(error, INTERRUPTION.driver_exit);
      return;
    }
    this.#restarting = true;
    try {
      if (this.#stopPromise !== null) await this.#stopPromise.catch(() => {});
      this.#teardown();
      if (this.#disposed) return;
      this.#state = 'idle';
      await this.start();
    } catch {
      /* start() 已经把队列判掉：这里的失败不再重复报告 */
    } finally {
      this.#restarting = false;
      this.#pump();
    }
  }

  /** 记一次自动重建，并把窗口外的旧记录丢掉（窗口是滑动窗口，不是"自进程启动以来"）。 */
  #noteRestart() {
    const now = performance.now();
    this.#restarts = this.#restarts.filter((at) => now - at < this.#restartBudget.windowMs);
    this.#restarts.push(now);
    return this.#restarts.length;
  }

  /** 这一代还允不允许自动重建；不允许时给出还要等多久。 */
  #restartAllowance() {
    const now = performance.now();
    this.#restarts = this.#restarts.filter((at) => now - at < this.#restartBudget.windowMs);
    if (this.#restarts.length < this.#restartBudget.max) {
      return { allowed: true, used: this.#restarts.length, retryInMs: 0 };
    }
    const oldest = this.#restarts[0] ?? now;
    return { allowed: false, used: this.#restarts.length, retryInMs: Math.max(0, Math.round(this.#restartBudget.windowMs - (now - oldest))) };
  }

  /**
   * 在协作预算内等在飞请求结束。
   * @param ms - 预算。
   * @returns 是否真的清空了。
   */
  async #drainPending(ms) {
    const deadline = Date.now() + Math.max(0, ms);
    const active = () => [...this.#pending.values()].filter((entry) => entry.stopping !== true).length;
    while (active() > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return active() === 0;
  }

  /**
   * 最近一次经 supervisor 的停止报告（超时、取消宽限到期、显式停止）。
   * `dispose()` 走的是宿主卸载时那条更短的路，不在其列。
   */
  get lastStopReport() {
    return this.#lastStopReport;
  }

  /**
   * Ask the independent release path to unwind what the worker recorded as held.
   *
   * Bounded and best effort by design: it runs before a kill, it never throws, and what it could
   * not do is reported rather than assumed away. A worker that recorded nothing held (the
   * ordinary case) costs one `Test-Path` in the child process.
   */
  /**
   * 把"我正按着什么"**先抄一份**出来（§6 后半）。
   *
   * 为什么不能直接让释放进程去读那个镜像文件：镜像的账是**那个正在被杀的 worker** 记的，它在退场时
   * 会自己清账。于是存在一个真实的竞态——worker 先把镜像清空/删掉，抬起事件还没发出去就退出了，
   * 释放进程读到的是一份"什么都没按"的镜像，报告 `ok`，键却留在按下状态（真机上就是这个症状）。
   * 抄一份快照在最前面，释放进程读快照，结论就不再依赖被停的那一方的退场顺序。
   *
   * @returns 快照路径，或 ""（没有镜像 / 读不出来）。
   */
  #snapshotHeldInput() {
    if (this.#heldFilePath === '') {
      if (process.env.DSH_RELEASE_DEBUG === '1') process.stderr.write('[release] no held-file path configured\n');
      return '';
    }
    try {
      if (!existsSync(this.#heldFilePath)) {
        if (process.env.DSH_RELEASE_DEBUG === '1') process.stderr.write(`[release] no mirror at ${this.#heldFilePath}\n`);
        return '';
      }
      const bytes = readFileSync(this.#heldFilePath, 'utf8');
      // 快照**不能**跟镜像放在同一个目录里：插件拆卸时会清掉自己那一份截图/实例目录，快照会被
      // 一起删掉，释放进程随后读到"没有任何被按下的输入"、报告成功，键却还按着（真机实测到的就是这个：
      // 子进程回答 `{"note":"no held input was recorded","ok":true}`——它连文件都没看见）。
      // 放到系统临时目录下的私有子目录里，让它比被停的那一方活得更久。
      const spool = join(tmpdir(), 'dsh-held-release');
      mkdirSync(spool, { recursive: true });
      const snapshot = join(spool, `${process.pid}-${randomBytes(6).toString('hex')}.json`);
      writeFileSync(snapshot, bytes, 'utf8');
      if (process.env.DSH_RELEASE_DEBUG === '1') process.stderr.write(`[release] snapshot ${snapshot} <- ${bytes.slice(0, 120)}\n`);
      return snapshot;
    } catch (error) {
      if (process.env.DSH_RELEASE_DEBUG === '1') process.stderr.write(`[release] snapshot failed: ${String(error?.message ?? error)}\n`);
      // 抄不出来时退回"读原文件"这条路：可能仍然有效，但不能因此就不释放。
      return this.#heldFilePath;
    }
  }

  async #releaseHeldInput(sourcePath = this.#heldFilePath) {
    // **单飞**：停流程与 `dispose()` 都会请求释放，两条并发的话会去读同一份快照，先跑的那条把它删掉，
    // 后跑的那条读到"没有文件"→ 报告 ok / released: []（真机上就是这个症状：报告成功，键还按着）。
    // 所以同一个后端的释放同一时刻只跑一条，后来的复用前一条的结果。
    if (this.#releaseInFlight !== null) return await this.#releaseInFlight;
    const running = this.#releaseOnce(sourcePath);
    this.#releaseInFlight = running;
    try {
      return await running;
    } finally {
      if (this.#releaseInFlight === running) this.#releaseInFlight = null;
    }
  }

  async #releaseOnce(sourcePath) {
    const file = sourcePath === '' ? this.#heldFilePath : sourcePath;
    if (this.#heldFilePath === '' && file === '') return this.#lastRelease;
    if (!existsSync(file)) {
      // Nothing was recorded, so nothing is held: no process needed for the common case.
      this.#lastRelease = { releaseConfirmed: true, released: [], releaseError: undefined };
      // 这一代已经不在、账本却是空的：现在磁盘上若还有一份镜像，它只可能是**退场途中的陈旧写入**。
      // 留着它，下一次启动会去"释放"一套它从没按下的键，所以顺手清掉。
      try { rmSync(this.#heldFilePath, { force: true }); } catch { /* best effort */ }
      return this.#lastRelease;
    }
    const started = Date.now();
    // 释放前先**数一遍**账本里记了几项。释放进程只回一句 `{ok, released}`，若它报告"一项都没松"
    // 而账本里明明有东西，那不是成功而是撒谎——必须报失败，不能因为 `ok:true` 就当没事。
    const expected = this.#countHeldInputs(file);
    const result = await new Promise((resolve) => {
      let child = null;
      let stdout = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try { child?.kill(); } catch { /* already gone */ }
        finish({ ok: false, released: [], error: `the release did not answer within ${RELEASE_TIMEOUT_MS} ms` });
      }, RELEASE_TIMEOUT_MS);
      timer.unref?.();
      try {
        child = (this.#releaseSpawn ?? spawn)(this.#command, this.#legacyFixture ? [
          '-NoProfile', '-NonInteractive', '-File', RELEASE_SCRIPT, '-StateFile', file,
        ] : ['--release-input', file], { windowsHide: true });
      } catch (error) {
        finish({ ok: false, released: [], error: String(error?.message ?? error) });
        return;
      }
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.on('error', (error) => finish({ ok: false, released: [], error: String(error?.message ?? error) }));
      child.on('close', () => {
        const line = stdout.trim().split('\n').filter((one) => one.trim() !== '').pop() ?? '';
        try {
          // 带上原始那一行：核账发现"一项都没松"时，它是唯一的现场。
          finish({ ...JSON.parse(line), answered: line });
        } catch {
          finish({ ok: false, released: [], error: `the release answered nothing that could be read (${line.slice(0, 120)})`, answered: line });
        }
      });
    });
    const releasedList = Array.isArray(result?.released) ? result.released.map(String) : [];
    // `ok:true` + 账本里 N 项 + 实际松了 0 项 = 释放没做成，却报告成功。这种"成功"最危险：
    // 用户以为键已经松开，键盘却还卡着。所以按账本核对，而不是只看 `ok`。
    const short = result?.ok === true && expected > 0 && releasedList.length < expected;
    this.#lastRelease = {
      releaseConfirmed: result?.ok === true && !short,
      released: releasedList,
      expected,
      releaseError: short
        ? `the release process was given ${expected} recorded input(s) but released ${releasedList.length}`
        : (result?.ok === true ? undefined : String(result?.error ?? 'the release failed')),
      // 失败时把子进程的原始回答留一句（有界）：没有它，"读到了什么"只能靠猜。
      ...(short || result?.ok !== true ? { answered: String(result?.answered ?? '').slice(0, 160) } : {}),
      how: 'independent-process',
      ms: Date.now() - started,
    };
    // 快照与镜像都清掉：快照是一次性的，镜像留着会让下一次启动去"释放"一套它从没按下的键。
    for (const path of new Set([file, this.#heldFilePath])) {
      if (path === '') continue;
      try { rmSync(path, { force: true }); } catch { /* best effort */ }
    }
    return this.#lastRelease;
  }

  /** What the last force-kill's independent release managed to do (§6 item 4). */
  get lastRelease() {
    return this.#lastRelease;
  }

  /**
   * 数一下账本里记了几项要松的输入。读不出来就报 0：那时"释放 0 项"与账本一致，
   * 不该把一个读不懂的文件算成"有东西没松"。
   */
  #countHeldInputs(path) {
    try {
      const state = JSON.parse(readFileSync(path, 'utf8'));
      const keys = Array.isArray(state?.keys) ? state.keys.length : 0;
      const buttons = Array.isArray(state?.buttons) ? state.buttons.length : 0;
      return keys + buttons;
    } catch {
      return 0;
    }
  }

  /**
   * Wait for the process this backend stopped to be really gone. A killed process still holds
   * its stdin for a moment, and writing a request into that window is how a fresh call lands
   * in a dying instance.
   *
   * 方案 4.4 / PR04：判定逻辑搬到 `internal/generation.mjs` 的等待器里，按 child 识别、同一个
   * child 只挂一份 Promise、结果显式区分 `exited`/`error`/`timeout`/`absent`。原来的写法把
   * `wait.finally(...)` 的返回值存进 `#exitPromise`，却在 finally 里拿 `wait` 去比较，引用永远
   * 清不掉 —— 下一次停止会拿到上一代那个已解析的 Promise，把"没退出"报告成"已退出"。
   *
   * @param child - the process to wait for; defaults to the current one.
   * @returns `'exited' | 'error' | 'timeout' | 'absent'`（2 秒预算用尽即 `timeout`，不等于已退出）。
   */
  #exited(child = this.#child) {
    return this.#exitWaiter.waitForExit(child);
  }

  /** @deprecated use #stopChild; kept for the internal call sites' readability. */
  #abortWorker() {
    this.#stopChild();
  }

  /**
   * Settle one request's caller exactly once, without removing it from `#pending`:
   * the worker's reply (or its death) is still needed to know when it is free again.
   * @param entry - the request.
   * @param error - the failure, or null for success.
   * @param value - the result payload on success.
   */
  #settle(entry, error, value) {
    if (entry === undefined || entry.settledCaller) return;
    entry.settledCaller = true;
    clearTimeout(entry.timer);
    entry.timer = null;
    // 排队计时器与派发计时器是两段：任何结局都要把两段都收掉，否则一条已经结算的请求还会
    // 在一个已经不需要的计时器上醒来一次。
    this.#stopQueueTimer(entry);
    if (entry.onAbort !== undefined && entry.signal !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    if (error === null) entry.resolve(value);
    else entry.reject(this.#annotate(entry, error));
  }

  /**
   * 给一个失败补上回执（方案 4.3 / PR05）。
   *
   * 回执在**离开传输层的那一刻**生成：那时 `entry.delivery` 已经是它最终的样子（没写过 /
   * 写进去了 / 收到了应答 / 不确定），不需要调用方再去猜。已经带 `receipt` 的错误原样返回，
   * 这样更精确的中断原因（超时、取消）不会被这里覆盖。
   *
   * @param entry - 请求。
   * @param error - 失败。
   * @returns 标注后的同一个错误。
   */
  #annotate(entry, error) {
    if (error === null || typeof error !== 'object') return error;
    if (error.receipt !== undefined) return error;
    const timings = {};
    if (Number.isFinite(entry?.queueMs)) timings.queueMs = Math.round(entry.queueMs);
    if (Number.isFinite(entry?.startMs)) timings.startMs = Math.round(entry.startMs);
    if (entry?.sentAt !== null && entry?.sentAt !== undefined) timings.workerMs = Math.round(performance.now() - entry.sentAt);
    return annotateError(error, createReceipt({
      requestId: entry?.id ?? null,
      delivery: entry?.delivery ?? DELIVERY.not_sent,
      interruption: error.interruption ?? INTERRUPTION.none,
      errorCode: error.code ?? null,
      timings,
    }));
  }

  /**
   * 复制一份失败，用于"同一个原因、不同请求"的场景。
   *
   * 旧实现把**同一个** Error 实例拒给所有请求，于是每个请求各自走到了哪一步无从表达（方案 1.2
   * 第四条）。复制时只搬既有语义字段，再按该请求自己的派发状态写回执。
   *
   * @param entry - 这个副本所属的请求。
   * @param error - 原始失败。
   * @param interruption - 该路径的中断原因。
   */
  #copyFailure(entry, error, interruption) {
    const copy = error instanceof ComputerUseBackendError
      ? new ComputerUseBackendError(error.message, error.code)
      : new Error(String(error?.message ?? error));
    for (const key of ['dispatched', 'canceled', 'performed', 'actionSent', 'partial', 'queueMs', 'releaseConfirmed', 'released', 'releaseError', 'stderrTail', 'retryInMs']) {
      if (error?.[key] !== undefined) copy[key] = error[key];
    }
    copy.interruption = interruption;
    return copy;
  }

  /**
   * Reject everything queued or in flight — used when the worker dies or is disposed.
   *
   * 每个请求拿到的是**独立**的副本：排队的那些还停在 `not_sent`（它们确实没出去），在飞的那一个
   * 可能已经是 `sent_to_driver` 或 `unknown`。这正是方案 4.3 要求"遍历 pending 逐条生成错误回执"
   * 的原因。
   *
   * @param error - the failure to report.
   * @param interruption - `driver_exit`（进程没了）或 `cancel`（主动 dispose）。
   */
  #failOutstanding(error, interruption = INTERRUPTION.driver_exit) {
    const queued = this.#queue.splice(0);
    for (const entry of queued) this.#settle(entry, this.#copyFailure(entry, error, interruption), undefined);
    // 正在走六步停止的那条请求由停止路径自己结算（它要带上超时/取消的原因和停止报告里的
    // 释放事实）。这里若也用"worker 退出了"去覆盖它，回执会把一次超时写成一次进程死亡。
    for (const entry of [...this.#pending.values()]) {
      if (entry.stopping === true) continue;
      this.#finish(entry, this.#copyFailure(entry, error, interruption));
    }
    this.#activeIds.clear();
    this.#exclusiveId = null;
    this.#activePaths.clear();
  }

  /**
   * The one way a request leaves this transport (9.txt §5.12).
   *
   * It settles the caller, forgets the entry, releases **its** slot and clears the cancel
   * grace timer, so no exit path can leave a request that still occupies a worker slot
   * — which is what used to happen when the arguments could not be serialized: the caller
   * was rejected while the run slot stayed set, and every later request queued behind it.
   * `#releaseActive` 释放的是**这一条**的槽位与独占标记：两条在飞时，A 的终态不能把 B 的位一起清掉
   * （那会让第三个请求挤进本该只属于 B 的通道）。
   * @param entry - the request.
   * @param error - the failure, or null for success.
   * @param value - the result payload on success.
   */
  #finish(entry, error, value) {
    if (entry === undefined || entry === null) return;
    this.#releaseActive(entry);
    this.#pending.delete(entry.id);
    // 进度记录随答案结束：它保留最后一次观察的短暂尾巴（一项仍在进行中的批次被点开后立刻开始读取
    // 状态是常态），之后就不再出现在任何一屏上。晚到的事件不能复活它。
    this.#progress.finish({
      requestId: entry.id,
      outcome: error === null || error === undefined
        ? (entry.cancelRequested === true ? 'cancelled' : 'ok')
        : (error.code === 'TIMEOUT' ? 'timeout' : 'failed'),
    });
    // 方案 P1-8：这个 id 已经结算过。晚到的终态若再来，就能被认成"晚到"而不是"胡说"。
    // 有界集合：只留最近 64 个，追问更早的 id 没有意义。
    this.#lateReplies.remember(entry.id);
    if (entry.graceTimer !== null && entry.graceTimer !== undefined) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    if (error === null || error === undefined) this.#settle(entry, null, value);
    else this.#settle(entry, error, undefined);
    // 取消标记属于"还在被读"的请求：这一条若曾被点名取消，它结束后若没有别人还靠着这份标记，
    // 就把文件清掉（否则下一个进程会去取消一个不存在的 id）。
    if (entry.cancelRequested === true) this.#clearCancelMarkerIfIdle();
  }

  /**
   * 让一个请求退出"活动集合"，并释放它占的独占标记与路径。
   *
   * 方案 §8.2 第 6 条：**写的失败、终态、取消真正结束**都要走这里再重新泵队列。三件事必须一起做，
   * 因为"通道里还有谁"是三个视图（集合、独占、路径）共同回答的：少清一个，第二个槽就会永远不开，
   * 或者两条并发会以为自己在同一个文件上互不干扰。
   *
   * @param entry - 要释放的请求。
   */
  #releaseActive(entry) {
    if (entry === undefined || entry === null) return;
    const id = entry.id;
    this.#activeIds.delete(id);
    if (this.#exclusiveId === id) this.#exclusiveId = null;
    const pathKey = entry.pathKey;
    if (typeof pathKey === 'string' && pathKey !== '' && this.#activePaths.get(pathKey) === id) this.#activePaths.delete(pathKey);
  }

  /**
   * 这一条请求现在能不能进通道。
   *
   * 判据顺序就是方案的六条里的第 ③ 条，而且**只看队首**——调用方（`#pump`）用它的返回值决定"停还是在
   * 这里填槽"，所以"后来的读不能绕过队首的独占"是结构保证，不是一次额外的比较。
   *
   * @param entry - 队首请求。
   * @returns 能进时为 true。
   */
  #slotAvailableFor(entry) {
    const limit = this.maxActive;
    const active = this.#activeIds.size;
    // 空通道：队首是谁就谁进（独占也好、读也好）——队列顺序决定，不做"读优先"。
    if (active === 0) return true;
    // 独占请求要整条通道：等已有请求全部结束。
    if (entry.parallelClass !== 'capture-read') return false;
    // 有独占在跑：读不能进（写屏障）。cancel/health/stop 不走这条路（取消是标记文件，stop 是带外）。
    if (this.#exclusiveId !== null) return false;
    // 槽位用完（单槽时这里恒成立，于是行为与旧的单槽闸门逐字等价）。
    if (active >= limit) return false;
    // 路径冲突：两条并发绝不能写同一个文件（显式 save_path 被 index.js 折进 path 后仍然有效）。
    const pathKey = entry.pathKey;
    if (typeof pathKey === 'string' && pathKey !== '' && this.#activePaths.has(pathKey)) return false;
    return true;
  }

  /**
   * 派发分类：这一条请求能不能与别人共享通道。
   *
   * 判据是**内部**的，不读任何调用方给的"我很安全"字段（`args.parallel` 之类在 `request()` 里直接
   * 拒掉）。两层：worker 宣布的 `parallelCommands` 是执行侧的边界（它说了不算的命令一律独占），
   * 这一层的参数判据是"这次调用的副作用真的不共享"。
   *
   * 方案 §四.3/§四.4：**逐条**与 C# 的 `Program.ClassifyRequest` 同构，顺序也一致——顺序在这里
   * 不是风格，是语义：`wgcfresh` 必须先返回（它只探帧池、不落盘），而 `wgcgrab`/`dxgigrab` 必须在
   * `display` 判定之前返回（它们采的是会话/显示输出，没有"整块虚拟桌面"这条限制）。
   *
   * @param cmd - worker 命令名。
   * @param args - 参数。
   * @returns `'capture-read' | 'exclusive'`。
   */
  #classifyDispatch(cmd, args) {
    const agreement = this.#concurrency;
    if (agreement?.enabled !== true) return 'exclusive';
    if (!Array.isArray(agreement.parallelCommands) || agreement.parallelCommands.includes(cmd) !== true) return 'exclusive';
    if (PARALLEL_COMMANDS.includes(cmd) !== true) return 'exclusive';
    const a = args ?? {};
    // ① wgcfresh：只消费帧池、维护 pending，不落盘、不交付，所以先于下面所有独占参数返回。
    if (cmd === 'wgcfresh') return 'capture-read';
    // ② 多帧、显式落盘、持久交付物：整条通道（对三条采集命令都生效，不只是 screenshot）。
    //    存在性判定（不是真值判定）与 C# 的 `map.Contains("save_path")` 对齐：`save_path: null` 也仍然
    //    是一次"调用方点了这个文件"的调用。
    if (a.save_path !== undefined || a.savePath !== undefined) return 'exclusive';
    // `deliverable` 走 C# `R.Bool` 的语义（见 `truthyOf`）：`'false'` 也算真，字符串非空即真。
    if (truthyOf(a.deliverable)) return 'exclusive';
    if (String(a.captures ?? '').toLowerCase() === 'related') return 'exclusive';
    const many = integerOf(a.maxCaptures);
    if (many !== null && many > 0) return 'exclusive';
    // ③ WGC/DXGI：采集对象是会话或显示输出，没有"必须给窗口句柄"这一条——不能把 screenshot 的限制套过去。
    if (cmd === 'wgcgrab' || cmd === 'dxgigrab') return 'capture-read';
    // ④ screenshot：整块虚拟桌面要整条通道，且必须点名一个具体窗口（`window` 优先，回退 `hwnd`）。
    if (cmd === 'screenshot' && String(a.display ?? '').toLowerCase() === 'all') return 'exclusive';
    const hwnd = integerOf(a.window ?? a.hwnd);
    return hwnd !== null && hwnd > 0 ? 'capture-read' : 'exclusive';
  }

  /**
   * 这次派发会写到哪个文件（规范化后），没有就是空串。
   *
   * 只在写文件的命令上返回东西。Windows 上大小写不敏感，所以键统一小写——`C:\a\X.png` 与
   * `c:\a\x.png` 是同一个文件，用两个不同的键去比冲突等于没比。
   *
   * 方案 §四.5：三个写图命令都要算（`wgcgrab`/`dxgigrab` 把图落到 `path`），而且要先**归一成绝对
   * 路径**再比：`shots\a.png` 与 `C:\work\shots\a.png` 是同一个文件，只比字符串会漏判冲突。C# 的
   * `Program.PathKeyOf` 同一处用 `Path.GetFullPath`，两侧必须对同一次派发得出同一个键。
   *
   * @param cmd - worker 命令名。
   * @param args - 参数。
   * @returns 规范化路径键，或 ''。
   */
  #pathKeyOf(cmd, args) {
    if (cmd !== 'screenshot' && cmd !== 'wgcgrab' && cmd !== 'dxgigrab') return '';
    const path = args?.save_path ?? args?.savePath ?? args?.path;
    if (typeof path !== 'string' || path.trim() === '') return '';
    let full;
    try {
      full = resolve(path);
    } catch {
      // 归一失败（非法字符、超长路径）就退回原字符串：宁可多一次串行，也不把两条写当成不冲突。
      full = path;
    }
    return process.platform === 'win32' ? full.toLowerCase() : full;
  }

  /**
   * 派发前清取消标记 —— 只在没有别的在飞请求还靠着它的时候。
   *
   * 单槽时代 `#pump` 无条件 `#clearCancelFile()`：那时前一条的终态已经到了，没人还需要那份标记。
   * 两个槽同时开着时，A 的标记可能还没被 worker 在步骤边界读到，派发 B 就把它删掉等于**吞掉 A 的
   * 协作取消**——A 只剩超时/宽限之后杀进程那一条硬路径，而 B 的解释里完全看不出这件事。
   */
  #clearCancelMarkerIfIdle() {
    for (const id of this.#activeIds) {
      const active = this.#pending.get(id);
      if (active?.cancelRequested === true) return;
    }
    this.#clearCancelFile();
  }

  /** Reject everything queued or in flight — the body lives in #failOutstanding above. */

  #onLine(line) {
    const text = line.trim();
    if (text === '') return;
    // 方案 P1-3 第 4 步：协商**之前**，唯一合法的行是 ready。
    if (this.#adapter === null) {
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        this.#noteProtocol({ reason: 'a line that is not JSON arrived before the ready handshake' });
        return;
      }
      if (payload !== null && typeof payload === 'object' && payload.ready === true) {
        this.#onReadyLine(payload);
        return;
      }
      this.#noteProtocol({ reason: 'a line arrived before the ready handshake', payload });
      return;
    }
    // 协商之后每一行都先过 adapter：事件只进订阅者，噪声只进诊断，终态才可能结算请求。
    const routed = this.#adapter.accept(text);
    if (routed.kind === 'event') {
      this.#protocolCounts.events += 1;
      return;
    }
    if (routed.kind === 'noise') return;
    if (routed.kind === 'ready') {
      // 同一个进程再发一次 ready 不是重启信号：adapter 已经建立，按 stray 处理过了。
      return;
    }
    const payload = routed.payload;
    this.#protocolCounts.terminals += 1;
    const entry = this.#pending.get(payload.id);
    if (entry === undefined) {
      // 方案 P1-8 / 复核第 1 条：这一行可能属于一个**已经超时或已取消**的请求。它绝不能结算任何东西，
      // 但"晚到"和"胡说一个 id"是两件不同的事，所以要分别记账——否则"结果被丢了"和"结果没到"分不清。
      if (this.#lateReplies.classify(payload.id) === 'late') {
        this.#protocolDiagnostics.push({
          at: Date.now(),
          reason: `a late terminal for request ${String(payload.id)} was discarded: that request had already been settled`,
          payload: { ok: payload.ok === true, id: payload.id },
        });
        if (this.#protocolDiagnostics.length > 32) this.#protocolDiagnostics.splice(0, this.#protocolDiagnostics.length - 32);
        return;
      }
      this.#noteProtocol({ reason: `a terminal line for unknown request ${String(payload.id)}`, payload });
      return;
    }
    // 一个**真的**终态（成功或失败）证明这一代不只是"说自己 ready"：它答了一条请求。有限重建的
    // 计数在这里归零，于是"每代都能答一条"的会话不会因为历史超时越用越紧。
    this.#restarts = [];
    if (payload.ok === true) {
      // Transport bookkeeping, attached as a non-enumerable property: a tool's returned
      // value has to survive its declared output schema, and `additionalProperties: false`
      // would reject anything enumerable that the schema does not name. The host reads this
      // explicitly where it reports where a call spent its time.
      const timing = {
        queueMs: Math.round(entry.queueMs ?? 0),
        startMs: Math.round(entry.startMs ?? 0),
        workerMs: Math.round(performance.now() - (entry.sentAt ?? entry.queuedAt)),
        cmd: entry.cmd,
        generation: this.info?.generation,
        /**
         * 方案 §8.3：这一条是**独占跑**还是与别人同时跑，以及它实际的执行起止。
         *
         * `slot` 0 表示它进场时通道是空的（单槽时代的每一条都是 0），1 表示与另一条同时占用。
         * 两个时间戳是 `performance.now()` 时间基的**实测点**（写进 stdin 的时刻、终态行到达的时刻），
         * 不是估出来的：两条请求的 `[sentAt, answeredAt]` 区间真的重叠，才说明这一代在并发执行；
         * 否则"两槽"只是一句声明。
         */
        slot: Number(entry.slot ?? 0),
        parallelClass: String(entry.parallelClass ?? 'exclusive'),
        maxActive: this.maxActive,
        sentAt: entry.sentAt === null || entry.sentAt === undefined ? null : Math.round(entry.sentAt),
        answeredAt: Math.round(performance.now()),
      };
      this.#stats.workerMs += timing.workerMs;
      if (payload.result !== null && typeof payload.result === 'object') {
        try {
          Object.defineProperty(payload.result, '__bridgeTiming', { value: timing, enumerable: false, configurable: true });
        } catch {
          /* a frozen payload loses only the timing, not the result */
        }
      }
      this.#finish(entry, null, payload.result);
    } else {
      // `canceled` is how the worker reports a request it stopped between steps:
      // the caller asked for that stop, so it is reported as a cancellation and
      // not as a failed action.
      const code = payload.canceled === true ? 'CANCELLED' : 'WORKER_ERROR';
      const error = new ComputerUseBackendError(`${entry.cmd} failed: ${payload.error ?? 'unknown error'}`, code);
      error.dispatched = true;
      error.canceled = payload.canceled === true;
      // 收到应答是唯一能证明"驱动确实处理过这条请求"的证据，所以回执在这一刻升到 driver_ack。
      entry.delivery = DELIVERY.driver_ack;
      error.interruption = payload.canceled === true ? INTERRUPTION.cancel : INTERRUPTION.none;
      if (payload.performed !== undefined) error.performed = payload.performed;
      if (payload.actionSent !== undefined) error.actionSent = payload.actionSent === true;
      if (payload.partial !== undefined) error.partial = payload.partial === true;
      this.#finish(entry, error);
    }
    this.#pump();
  }

  /**
   * Fill the free slots with the requests at the head of the queue.
   *
   * 方案 §8.2 / §3.2：这里从"单槽闸门"改成"活动集合 + 独占标记"。三条不变量没变，只是从"一条"放宽到
   * "至多 `maxActive` 条**只读**请求"：
   *
   *   1. **队首优先**：只看 `#queue[0]`。它进不去就整条队列停下——后来的读不能绕过队首的独占请求。
   *   2. **独占是屏障**：独占请求要整条通道（`#activeIds` 为空才进），它跑着时任何读都不进；
   *      两条读跑着时，队首的独占要等它们结束。
   *   3. **排队的内容还没上桌面**：留在 `#queue` 里的请求一次都没写进 worker，所以取消它们不需要
   *      任何桌面侧的清理（这条和以前完全一样）。
   *
   * 槽数只来自**这一代 worker 自己宣布的能力**（`#concurrency`，见 `#onReadyLine`）。没宣布、宣布得不
   * 完整、或本机上限更小，都只得到 1 个槽：缺省行为与旧实现等价。
   */
  #pump() {
    if (this.#disposed) return;
    for (;;) {
      const entry = this.#queue[0];
      if (entry === undefined) return;
      // 已经结算的请求不占位置（旧实现在这里 shift 之后再 pump 一次）。
      if (entry.settledCaller) {
        this.#queue.shift();
        continue;
      }
      // ③ 槽位、写屏障、路径冲突：不满足就留队，并且**不跳过**队首。
      if (this.#slotAvailableFor(entry) !== true) return;
      const child = this.#child;
      if (child === null || child.exitCode !== null) {
        // 方案 4.4 / PR06 第 6 步：未派发的请求属于**下一**代，不该因为上一代被停就一起失败。
        // 请求留在队首，先把旧的停完、再起一个新 worker，然后继续派发。
        void this.#restartThenPump();
        return;
      }
      if (this.#state === 'stopping') {
        // 正在停止的进程**一行都不再写**（复核第 1 条：Stop 之后零后续写）。请求留在队首，等新代。
        void this.#restartThenPump();
        return;
      }
      if (entry.expectedGeneration !== undefined && String(this.info?.generation ?? '') !== String(entry.expectedGeneration)) {
        this.#queue.shift();
        this.#finish(entry, new ComputerUseBackendError('the worker generation changed; the old capture session cannot be used in this process', 'WORKER_GENERATION_CHANGED'));
        continue;
      }
      // ① 预算：排队也在花预算（复核第 1 条）。`timeoutMs` 是"worker 最多答多久"，截止时间是
      // "整次调用最多花多久"，两者取小——绝不再给 `Math.max(...)` 式的补足。
      const fromDeadline = entry.deadlineAt === null ? Number.POSITIVE_INFINITY : entry.deadlineAt - performance.now();
      if (fromDeadline <= 0) {
        // 时间在排队期间用完：这条请求一次都没写进 worker。
        this.#queue.shift();
        this.#stats.queueDeadlineHits += 1;
        this.#finish(entry, this.#deadlineError(entry, 'while it was waiting for the worker'));
        continue;
      }
      // ④ 整行先建好（序列化失败就当场拒，绝不占着槽位把队列卡死，§5.12），再登记 pending 与计时。
      let line;
      try {
        line = `${JSON.stringify({ id: entry.id, cmd: entry.cmd, args: entry.args })}\n`;
      } catch (error) {
        this.#queue.shift();
        this.#finish(entry, new ComputerUseBackendError(`the arguments of ${entry.cmd} could not be serialized to send to the worker (${error?.message ?? error}); nothing was sent to the desktop`, 'BAD_REQUEST'));
        continue;
      }
      const dispatchTimeoutMs = Math.max(1, Math.min(entry.timeoutMs, fromDeadline));
      // 取消标记只在没有别的在飞请求还靠它的时候才清：两条在飞时，A 的标记还没被 worker 读到就派发 B，
      // 把文件删掉等于把 A 的协作取消吞了（它会只剩超时/宽限那一条硬路径）。
      this.#clearCancelMarkerIfIdle();
      this.#stopQueueTimer(entry);
      entry.written = true;
      entry.sentAt = performance.now();
      entry.queueMs = Math.max(0, entry.sentAt - entry.queuedAt);
      entry.effectiveTimeoutMs = dispatchTimeoutMs;
      // 0 表示它进场时通道是空的（独占，或两条读里的第一条），1 表示与别人同时占用。
      entry.slot = this.#activeIds.size;
      this.#stats.dispatched += 1;
      this.#stats.queuedMs += Math.round(entry.queueMs);
      this.#queue.shift();
      this.#activeIds.add(entry.id);
      if (entry.parallelClass !== 'capture-read') this.#exclusiveId = entry.id;
      if (typeof entry.pathKey === 'string' && entry.pathKey !== '') this.#activePaths.set(entry.pathKey, entry.id);
      this.#pending.set(entry.id, entry);
      // 进度从"写进 worker 的那一刻"开始记：之前的排队时间不属于这条命令。真正的事件可能一条都没有
      // （读类命令不报进度），那时 `forSession` 返回 null，而不是一个 0%。
      this.#progress.begin({ requestId: entry.id, tool: entry.cmd, sessionId: entry.sessionKey });
      entry.timer = setTimeout(() => {
        // A blocking Win32 or UI Automation call inside the worker cannot be
        // interrupted from here, and it would otherwise queue every later request
        // behind it. Drop the process; the next request respawns a clean one.
        this.#stats.timeouts += 1;
        const error = new ComputerUseBackendError(`${entry.cmd} did not answer within ${dispatchTimeoutMs} ms; the backend was restarted`, 'TIMEOUT');
        // Dispatched: the action may or may not have happened. The caller must
        // observe before deciding, never replay blindly.
        error.dispatched = true;
        error.queueMs = Math.round(entry.queueMs);
        // 超时：`sent_to_driver` 说明写入已 flush，`unknown` 说明连这一步都没能确认 —— 两者都不能
        // 记成 not_sent，也都不能重放。中断原因是 timeout，恢复建议因此是 stop（先停再看）。
        error.interruption = INTERRUPTION.timeout;
        // §6 item 4 / 方案 4.4：超时之后走完整的六步停止协议 —— 关闭准入、协作等待、终止、
        // 等实际退出、独立释放、清理，再把**停止报告**里的事实挂到这次失败上。调用方因此能分别
        // 读出"worker 被停了"（stopReport.exitConfirmed）与"按住的键松了"（releaseConfirmed）。
        // 这条请求自己已经被判超时，先标 stopping，让协作等待不必再等它。
        entry.stopping = true;
        void this.#stopChild(child, {
          reason: `${entry.cmd} did not answer within ${dispatchTimeoutMs} ms`,
          cancelId: entry.id,
        }).then((report) => {
          if (report !== null) {
            error.releaseConfirmed = report.releaseConfirmed === true;
            error.released = Array.isArray(report.released) ? report.released : [];
            if (report.releaseError !== undefined) error.releaseError = String(report.releaseError);
            error.stopReport = report;
          }
          this.#finish(entry, error);
          // 停止完成、运行位已清：队列里的下一条要去新一代上跑（#pump 会触发重启）。
          this.#pump();
        });
      }, dispatchTimeoutMs);
      try {
        // 写入回调是"这行字节真的出了本进程"的唯一证据：返回 true 只表示还排在内存缓冲里。
        // 因此在回调成功之前，回执停在 sent_to_driver 之前的状态；回调报错则记为 unknown ——
        // 已经写过就说不清落没落地（方案 4.3：只有能证明未派发时才允许记录 not_sent）。
        const buffered = child.stdin.write(line, (writeError) => {
          if (writeError) {
            entry.delivery = DELIVERY.unknown;
            return;
          }
          if (entry.delivery === DELIVERY.not_sent) entry.delivery = DELIVERY.sent_to_driver;
        });
        // ⑤ 内核缓冲满了（`write` 返回 false）：这一行还在内存里。**不再**往同一个 stdin 塞第二行，
        // 等 drain 再填下一个槽。已经在跑的请求不受影响——drain 只决定"能不能再写一条"。
        if (buffered === false) {
          child.stdin.once('drain', () => {
            // 旧代的 drain 不许驱动新代（与 exit 处理同一条纪律）。
            if (this.#child !== child) return;
            this.#pump();
          });
          return;
        }
      } catch (error) {
        const failure = new ComputerUseBackendError(`could not write to the computer-use worker: ${error.message}`, 'WRITE_FAILED');
        failure.interruption = INTERRUPTION.none;
        this.#finish(entry, failure);
        continue;
      }
      // ⑥ 写成功：继续填下一个空槽（两槽模式下第二条读在这里进场；单槽模式下 `#slotAvailableFor`
      // 立刻返回，行为与旧的单槽闸门一致）。
    }
  }

  /**
   * The failure a request gets when its budget runs out **before** the worker was asked.
   *
   * `not_sent` is not a detail here: it is the only thing that makes the caller's next move obvious.
   * A request that timed out in the queue provably never reached the desktop, so observing first and
   * then retrying is safe — that is the opposite of a dispatched timeout.
   */
  #deadlineError(entry, phase) {
    const error = new ComputerUseBackendError(
      `${entry.cmd} was never dispatched ${phase}: the call's budget was spent (${Math.round(performance.now() - entry.queuedAt)} ms of waiting), so it was dropped before dispatch and nothing was sent to the desktop; give the next call a larger budget, or run it when the worker is free`,
      DEADLINE_CODE,
    );
    error.dispatched = false;
    error.deadlineExceeded = true;
    error.interruption = INTERRUPTION.timeout;
    error.queuedMs = Math.round(performance.now() - entry.queuedAt);
    return error;
  }

  /** Drop the queue-phase timer once a request has either been dispatched or settled. */
  #stopQueueTimer(entry) {
    if (entry === undefined || entry === null) return;
    if (entry.queueTimer !== null && entry.queueTimer !== undefined) {
      clearTimeout(entry.queueTimer);
      entry.queueTimer = null;
    }
  }

  /**
   * The queue-phase deadline fired: the worker never got this line.
   *
   * This is the half of "one budget" that used to be missing. The dispatch timer only starts when the
   * line is written, so a call queued behind a stuck capture could wait far past its own budget and
   * then be told "the worker did not answer" — about a worker that had never been asked.
   */
  #queueExpired(entry) {
    if (entry === undefined || entry.settledCaller) return;
    if (entry.written === true) return; // dispatched: the dispatch timer owns the rest of the budget
    const at = this.#queue.indexOf(entry);
    if (at >= 0) this.#queue.splice(at, 1);
    entry.queueTimer = null;
    this.#stats.queueDeadlineHits += 1;
    this.#settle(entry, this.#deadlineError(entry, 'while it was waiting for the worker'), undefined);
  }

  /**
   * Cancel one request: drop it if it was never written, stop it in the worker if
   * it was.
   * @param entry - the request to cancel.
   * @param reason - text for the caller.
   */
  #cancelEntry(entry, reason) {
    if (entry === undefined || entry.settledCaller) return;
    if (entry.written !== true) {
      const at = this.#queue.indexOf(entry);
      if (at >= 0) this.#queue.splice(at, 1);
      // The important half of "cancel": this action never reached the desktop, and
      // it never will — not even after the cancel, which is what a caller assumes.
      const error = new ComputerUseBackendError(`${reason}; the request was dropped before dispatch, so nothing was sent to the desktop`, 'ABORTED');
      error.interruption = INTERRUPTION.cancel;
      this.#settle(entry, error, undefined);
      return;
    }
    this.#stats.cancelled += 1;
    entry.cancelRequested = true;
    this.#touchCancelFile(String(entry.id));
    const error = new ComputerUseBackendError(`${reason}; ${entry.cmd} had already been dispatched, so the worker was told to stop at the next step boundary`, 'CANCELLED');
    error.dispatched = true;
    error.interruption = INTERRUPTION.cancel;
    this.#settle(entry, error, undefined);
    // The worker is single-threaded: a blocking Win32 or UI Automation call inside
    // it can only be stopped by stopping it. Give it the grace period to finish
    // unwinding (it releases held input on the way out) and then end the process.
    entry.graceTimer = setTimeout(() => {
      if (this.#pending.has(entry.id)) {
        this.#stderr.push(`\ncancel: ${entry.cmd} (id ${entry.id}) did not stop within ${this.#cancelGraceMs} ms; stopping the worker\n`);
        // 宽限到期：走六步停止协议，并把这条请求标成 stopping，让协作等待不再等它。
        entry.stopping = true;
        void this.#stopChild(this.#child, { reason: `${entry.cmd} did not stop within ${this.#cancelGraceMs} ms` }).then(() => {
          // 调用方早已收到 CANCELLED；这里只清掉它占用的运行位，好让队列继续（通常是在新一代上）。
          this.#finish(entry, null);
          this.#pump();
        });
      }
    }, this.#cancelGraceMs);
  }

  /**
   * Cancel everything this backend is doing, queued or in flight.
   * @param reason - text for the callers.
   * @returns how many requests it actually cancelled.
   */
  cancelAll(reason = 'the capability was turned off') {
    const entries = [...this.#queue, ...this.#pending.values()];
    let cancelled = 0;
    for (const entry of entries) {
      const settledBefore = entry.settledCaller;
      this.#cancelEntry(entry, reason);
      if (!settledBefore && entry.settledCaller) cancelled += 1;
    }
    return cancelled;
  }

  /**
   * Cancel one session's requests, queued or in flight, and leave every other session alone.
   *
   * 方案 4.5 / PR07：撤销一个会话时旧实现调用的是 `cancelAll` —— 一个宿主进程只有一个 worker，
   * 于是"关掉会话 A"会把会话 B 正在跑的那次调用一起取消，B 看到的是自己无法解释的中断。
   * 取消是**按会话**的事实，不是按进程的事实。
   *
   * @param sessionKey - 要取消的会话（`''` 是匿名会话；`undefined` 表示不匹配任何会话）。
   * @param reason - text for the callers.
   * @returns how many requests it actually cancelled.
   */
  cancelSession(sessionKey, reason = 'the capability was turned off') {
    if (typeof sessionKey !== 'string') return 0;
    const entries = [...this.#queue, ...this.#pending.values()].filter((entry) => (entry.sessionKey ?? '') === sessionKey);
    let cancelled = 0;
    for (const entry of entries) {
      const settledBefore = entry.settledCaller;
      this.#cancelEntry(entry, reason);
      if (!settledBefore && entry.settledCaller) cancelled += 1;
    }
    return cancelled;
  }

  #touchCancelFile(id) {
    try {
      writeFileSync(this.#cancelFilePath, `${id}\n`, 'utf8');
      return true;
    } catch {
      // 标记是尽力而为：写不进去还有超时/宽限之后的强制终止。
      return false;
    }
  }

  #clearCancelFile() {
    try {
      rmSync(this.#cancelFilePath, { force: true });
    } catch {
      /* nothing to clear */
    }
  }

  /**
   * Run one backend command.
   * @param cmd - worker command name.
   * @param args - command arguments (JSON-serializable).
   * @param options - `timeoutMs` override, an optional abort signal, and an optional absolute
   *   `deadlineAt` (a `performance.now()` timestamp). When a deadline is given it is the **whole**
   *   budget: start, queue wait and the worker's answer all spend from it, and the answer's timer is
   *   `min(timeoutMs, time left)` rather than a second budget started at dispatch.
   * @returns the command's `result` payload.
   */
  async request(cmd, args = {}, options = {}) {
    // §7.5: waiting for the worker to be ready and waiting behind another call are different
    // waits, and only one of them says anything about the command. They are measured apart so
    // a slow *start* cannot be read as a slow UI Automation call.
    const acceptedAt = performance.now();
    const nowMs = () => performance.now();
    const deadlineAt = Number.isFinite(Number(options.deadlineAt)) ? Number(options.deadlineAt) : null;
    // 方案 §8.2 第 7 条：**拒绝未知并发参数**。命令怎么分类是执行安全边界，不由调用方声明：
    // `args.parallel` / `args.concurrent` / `options.parallel` 这类字段一律当作"未知并发参数"拒掉，
    // 而不是忽略它——忽略会让"我以为我要求了并发"和"其实我什么都没要求"看起来一样。
    const claimed = [
      ['args.parallel', args?.parallel],
      ['args.concurrent', args?.concurrent],
      ['args.concurrency', args?.concurrency],
      ['args.capture_parallel', args?.capture_parallel],
      ['options.parallel', options?.parallel],
      ['options.concurrent', options?.concurrent],
    ].filter(([, value]) => value !== undefined);
    if (claimed.length > 0) {
      const error = new ComputerUseBackendError(
        `${cmd} was not sent: ${claimed.map(([name]) => name).join(', ')} is an unknown concurrency parameter. Whether a call may share the worker is decided here from the command and its arguments (and, for two slots, from what the worker itself announced), never by a caller's claim; nothing was sent to the desktop`,
        'CONCURRENCY_UNKNOWN_PARAMETER',
      );
      error.parallelClass = 'rejected';
      annotateError(error, createReceipt({ delivery: DELIVERY.not_sent, errorCode: 'CONCURRENCY_UNKNOWN_PARAMETER', interruption: INTERRUPTION.none }));
      throw error;
    }
    // 预算在**接受**这一刻就能判断：已经用光时连 worker 都不该拉起（拉起的代价是别人的一次冷启动）。
    if (deadlineAt !== null && deadlineAt - acceptedAt <= 0) {
      const error = new ComputerUseBackendError(
        `${cmd} was not started: the call's budget was already spent when it reached the backend, so no worker was launched and nothing was sent to the desktop`,
        DEADLINE_CODE,
      );
      error.deadlineExceeded = true;
      error.interruption = INTERRUPTION.timeout;
      annotateError(error, createReceipt({ delivery: DELIVERY.not_sent, interruption: INTERRUPTION.timeout, errorCode: DEADLINE_CODE }));
      throw error;
    }
    try {
      await boundedStage(() => this.start(), stageBudget(options));
    } catch (error) {
      // This request has no id or stdin write yet. Preserve that fact even when
      // the failing process is a real CreateProcess/handshake failure.
      annotateError(error, createReceipt({ delivery: DELIVERY.not_sent, errorCode: error?.code ?? 'START_FAILED', interruption: error?.interruption ?? INTERRUPTION.none }));
      error.dispatched = false;
      if (typeof error.message === 'string' && !error.message.includes('nothing was sent')) error.message += '; nothing was sent to the desktop';
      throw error;
    }
    const startMs = Math.max(0, nowMs() - acceptedAt);
    const signal = options.signal;
    if (signal?.aborted === true) {
      const error = new ComputerUseBackendError('the call was cancelled before it was dispatched; nothing was sent to the desktop', 'ABORTED');
      error.interruption = INTERRUPTION.cancel;
      annotateError(error, createReceipt({ delivery: DELIVERY.not_sent, interruption: INTERRUPTION.cancel, errorCode: 'ABORTED' }));
      throw error;
    }
    const id = this.#nextId;
    this.#nextId += 1;
    this.#stats.requests += 1;
    const entry = {
      id,
      cmd,
      args,
      signal,
      written: false,
      // 回执的起点：还没写进管道。`#pump` 在 flush 确认后升到 sent_to_driver，`#onLine` 在应答
      // 到达时升到 driver_ack；任何一步没被确认就停在原地或落到 unknown（方案 4.3）。
      delivery: DELIVERY.not_sent,
      settledCaller: false,
      timer: null,
      graceTimer: null,
      queueTimer: null,
      onAbort: undefined,
      timeoutMs: options.timeoutMs ?? this.#defaultTimeoutMs,
      /** 公开调用的绝对截止时间（performance.now 时间基）；null 表示"只按 timeoutMs 算"。 */
      deadlineAt,
      expectedGeneration: options.expectedGeneration,


      /** 派发时真正生效的 worker 超时：`min(timeoutMs, 截止时间剩余)`。 */
      effectiveTimeoutMs: null,
      /** 这次请求属于哪个会话（'' 是匿名）。按会话取消只认它，不再波及别的会话（方案 4.5）。 */
      sessionKey: typeof options.sessionKey === 'string' ? options.sessionKey : '',
      // Timestamps for the queue split: accepted here, written to the worker in #pump.
      // Measured with performance.now() rather than the wall clock, because the difference
      // between two of these is a duration and nothing else.
      queuedAt: nowMs(),
      sentAt: null,
      queueMs: 0,
      /**
       * 方案 §8.2：这一条请求的派发分类与它要写的文件。
       *
       * 在 `request()` 里算一次就固定下来：之后这一代的并发能力即使变了（理论上只会在换代时），
       * 一条已经在排队的请求也不会被重新归类——"同一个请求前后有两套分类"是没法解释的回执。
       */
      parallelClass: this.#classifyDispatch(cmd, args),
      pathKey: this.#pathKeyOf(cmd, args),
      /** 进场时通道里有几条（0 = 独占或第一条，1 = 与别人同时占用）；派发时再写一次实测值。 */
      slot: null,
      // How long `start()` took before this request was even in the queue.
      startMs,
      resolve: null,
      reject: null,
    };
    return new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      if (signal !== undefined && signal !== null) {
        entry.onAbort = () => this.#cancelEntry(entry, 'the call was cancelled');
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      if (deadlineAt !== null) {
        // 排队阶段也吃同一份预算：`setTimeout` 用剩余量，醒来时若还没写出去就以 DEADLINE 结算。
        const remaining = deadlineAt - performance.now();
        if (remaining <= 0) {
          this.#settle(entry, this.#deadlineError(entry, 'while it was waiting for the worker'), undefined);
          return;
        }
        entry.queueTimer = setTimeout(() => this.#queueExpired(entry), remaining);
        entry.queueTimer.unref?.();
      }
      this.#queue.push(entry);
      this.#pump();
    });
  }

  /** Stop the worker and reject anything still queued or pending. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#state = 'disposed';
    const child = this.#child;
    // A `start()` that is still waiting for its readiness line is a caller too: without this
    // it awaited a promise nothing would ever settle (§5.12).
    this.#failReady(new ComputerUseBackendError('the computer-use backend was disposed while starting', 'DISPOSED'));
    this.#failOutstanding(new ComputerUseBackendError('the computer-use backend was disposed', 'DISPOSED'), INTERRUPTION.cancel);
    // §6 后半（PR06）：**结束这一代之前先松手**。进程被杀不会替你抬起按住的键——那条 `keybd_event(up)`
    // 只有人（或另一个进程）能发。先抄一份"我正按着什么"的快照（那个 worker 退场时会自己清账，
    // 直接读镜像会与它的退场顺序赛跑），再让独立进程按快照释放——并且**不等**这一代退出。
    // 快照落在系统临时目录的私有 spool 里，**不能**放在插件自己的实例/截图目录：拆卸会清掉那个目录，
    // 释放进程随后连文件都看不见（真机上就是这么"报告成功、键还按着"的，见 docs/phase1-baseline.md 第十六轮）。
    const heldSnapshot = this.#snapshotHeldInput();
    if (process.env.DSH_RELEASE_DEBUG === '1') {
      process.stderr.write(`[release] dispose: snapshot=${heldSnapshot === '' ? '(none)' : heldSnapshot} mirrorExists=${existsSync(this.#heldFilePath)}\n`);
    }
    this.#disposeRelease = this.#releaseHeldInput(heldSnapshot)
      .then((report) => {
        this.#lastRelease = report;
        if (process.env.DSH_RELEASE_DEBUG === '1' || report?.releaseConfirmed !== true) {
          // 失败时总是留一句（不只是调试时）："键可能还按着"是用户能感觉到的事，不该只存在于 debug 开关后面。
          process.stderr.write(`[release] dispose ${report?.releaseConfirmed === true ? 'ok' : 'FAILED'}: ${JSON.stringify(report).slice(0, 200)}\n`);
        }
        return report;
      })
      .catch((error) => ({ releaseConfirmed: false, released: [], releaseError: String(error?.message ?? error) }));
    if (child !== null && child.exitCode === null) {
      try {
        child.stdin.write(`${JSON.stringify({ id: 0, cmd: 'shutdown', args: {} })}\n`);
      } catch {
        /* the pipe is already gone */
      }
      const killer = setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 800);
      killer.unref?.();
      child.once('exit', () => clearTimeout(killer));
    }
    this.#teardown();
    this.#clearCancelFile();
    this.#progress.clear();
  }

  /** 上一次独立释放的结果（`dispose` 之后可等）。 */
  get disposeRelease() {
    return this.#disposeRelease;
  }

  /** 最近一次独立释放说了什么；没有释放过就是 `null`。 */
  get lastRelease() {
    return this.#lastRelease;
  }
}

export { PowerShellBackend as NativeBackend };
