/**
 * Worker protocol adapters and negotiation（方案 P1-3 第 1–4 步）.
 *
 * The document's point is a compatibility one: a new host must keep running an older v2 worker
 * **without** deleting the strict contract check. So the adapter layer does not relax anything —
 * it *explains* what the worker announced, and the negotiation refuses a worker it cannot interpret
 * instead of guessing.
 *
 *   * **v2** — one complete JSON result line per request. No event type; `progressStreaming: false`.
 *     This is what the shipped worker speaks, so behaviour here is unchanged by construction.
 *   * **v3** — `ready | event | result | error`, each carrying `requestId`, `generation` and `seq`;
 *     events are progress, never results, so they can never resolve a pending request.
 *
 * Anything unreadable is `noise` (a stray line from the shell is not a response), and anything that
 * claims to be a result without a request id is refused rather than matched to "whatever is pending".
 */

export const PROTOCOL_CAPABILITIES = {
  2: { progressStreaming: false, hostRegistry: false, events: false },
  3: { progressStreaming: true, hostRegistry: false, events: true },
  4: { progressStreaming: true, hostRegistry: true, events: true, twoPhaseCommit: true },
  // 方案 P1-4/R7 拟议的 protocol 5。**声明**它不等于 worker 已经实现它：4 与 5 的差别全部由能力位描述，
  // 请求方必须逐项要求（见 `requireCapabilities`），缺一项就 FEATURE_UNSUPPORTED，而不是悄悄降级还报成功。
  // `captureProducer` 故意留在 false：第二阶段的并发生产者不在这条通道上。
  // 2.91.1 已移除逐步审计及 host 应答者；协议版本不变，但不再提供 stepGate。
  5: { progressStreaming: true, hostRegistry: true, events: true, twoPhaseCommit: true, stepGate: false, patternState: true, frameTransactions: true, captureProducer: false },
};

/** 握手报的名字（与 C# 侧 capability 表逐条对应，便于两侧比对而不是互相猜）。 */
export const CAPABILITY_NAMES = Object.freeze({
  hostRegistry: 'registry.host-frame.v2',
  twoPhaseCommit: 'writer.frame-transaction.v1',
  stepGate: 'batch.step-gate.v1',
  patternState: 'audit.pattern-state.v1',
  captureProducer: 'capture.producer.v1',
  progressStreaming: 'progress.events',
  events: 'batch.events',
});

/** Classify one line from the worker's stdout. */
export function classifyWorkerLine(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return { kind: 'noise', payload: null, reason: 'empty line' };
  if (text.length > 1024 * 1024) return { kind: 'noise', payload: null, reason: 'line larger than 1 MiB is not protocol' };
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { kind: 'noise', payload: null, reason: 'not JSON' };
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return { kind: 'noise', payload: null, reason: 'not an object' };
  if (payload.ready === true) return { kind: 'ready', payload, reason: '' };
  if (payload.type === 'event') {
    if (typeof payload.requestId !== 'string' && typeof payload.requestId !== 'number') {
      return { kind: 'noise', payload, reason: 'an event without a request id cannot be attributed' };
    }
    return { kind: 'event', payload, reason: '' };
  }
  if (payload.type === 'error') {
    return { kind: 'error', payload, reason: typeof payload.error === 'string' ? '' : 'an error without a message' };
  }
  if (payload.type !== undefined && payload.type !== 'result' && payload.type !== 'ready') {
    return { kind: 'noise', payload, reason: `unknown type "${String(payload.type)}"` };
  }
  return { kind: 'result', payload, reason: '' };
}

/**
 * Route one already-classified line to its consumer（方案 P1-3 第 4 步）.
 *
 * Separated from the bridge so the "an event never resolves a request" rule is testable without a
 * worker: the router has no access to pending requests at all — it can only call the handlers it was
 * given, and `onResult` is the only one a bridge may use to settle a promise.
 *
 * @returns the kind that was routed.
 */
export function routeWorkerLine(classified, { onReady = () => {}, onEvent = () => {}, onResult = () => {}, onError = () => {}, onNoise = () => {} } = {}) {
  const kind = String(classified?.kind ?? 'noise');
  switch (kind) {
    case 'ready': onReady(classified.payload); break;
    case 'event': onEvent(classified.payload); break;
    case 'result': onResult(classified.payload); break;
    case 'error': onError(classified.payload); break;
    default: onNoise(classified); break;
  }
  return kind;
}

/**
 * Pick the adapter a worker's `ready` handshake calls for.
 *
 * @param handshake - the parsed ready payload.
 * @returns `{ ok, protocol, capabilities, adapter, reason }`.
 */
export function negotiateProtocol(handshake) {
  const announced = Number(handshake?.protocol ?? handshake?.info?.protocol ?? 2);
  if (!Number.isFinite(announced)) {
    return { ok: false, protocol: 0, capabilities: {}, adapter: null, reason: 'the worker did not announce a protocol version' };
  }
  const supported = PROTOCOL_CAPABILITIES[announced];
  if (supported === undefined) {
    return {
      ok: false,
      protocol: announced,
      capabilities: {},
      adapter: null,
      reason: `this host speaks protocol ${Object.keys(PROTOCOL_CAPABILITIES).join(' and ')}; the worker announced ${announced}`,
    };
  }
  return {
    ok: true,
    protocol: announced,
    capabilities: { ...supported },
    adapter: announced >= 3 ? 'v3' : 'v2',
    reason: announced >= 3
      ? 'the worker streams events; results and events are separated before any pending request is touched'
      : 'the worker returns one result line per request; there are no events to route',
  };
}

/**
 * A small adapter that keeps the difference between the two protocols in one place.
 * `onEvent` receives progress only; `settle` answers "is this line a result for a pending request".
 *
 * 方案 P1-3 第 4 条的三条丢弃规则都在这里，而不是散在 bridge 里：
 *
 *   * v2 协商出的通道**没有**事件流：一条 `type:"event"` 只能算 stray，不能当进度转发；
 *   * 同一个 request 的 `seq` 必须严格递增：重复或倒退的事件丢掉（记录，不抛）；
 *   * 一个 request 的**终态之后**再来事件同样丢掉——那说明发送侧的两个写入者没有共用一个闩。
 *
 * `MAX_TRACKED_REQUESTS` 是必要的：一个长期运行的宿主会处理成千上万个请求，而"哪些 request
 * 已经结束"的集合如果无界增长，最后就成了内存泄漏。淘汰最旧的，并且淘汰本身也算一次 stray。
 */
export const MAX_TRACKED_REQUESTS = 256;

export function createProtocolAdapter(negotiation, { onEvent = () => {}, onStray = () => {} } = {}) {
  if (negotiation === null || negotiation?.ok !== true) {
    throw new Error(`cannot adapt an un-negotiated protocol: ${negotiation?.reason ?? 'no negotiation'}`);
  }
  const seenSeq = new Map();
  const terminal = new Set();
  const rememberTerminal = (requestId) => {
    terminal.delete(requestId);
    terminal.add(requestId);
    while (terminal.size > MAX_TRACKED_REQUESTS) {
      const oldest = terminal.keys().next().value;
      if (oldest === undefined) break;
      terminal.delete(oldest);
    }
  };
  return {
    protocol: negotiation.protocol,
    capabilities: { ...negotiation.capabilities },
    /** Whether this adapter's channel carries progress events at all. */
    get streamsEvents() {
      return negotiation.capabilities?.events === true;
    },
    /** Whether a request id has already been answered (so any later event is a stray). */
    isSettled(requestId) {
      return terminal.has(String(requestId ?? ''));
    },
    /** @returns `{ kind, payload }` after side effects: events go to the subscriber, strays to the reporter. */
    accept(line) {
      const classified = classifyWorkerLine(line);
      if (classified.kind === 'event') {
        // A v2 worker never sends events; if one arrives, it is a stray line and must not be
        // mistaken for progress of anything.
        if (negotiation.capabilities?.events !== true) {
          onStray({ reason: 'an event line from a worker that negotiated no event stream', payload: classified.payload });
          return { kind: 'noise', payload: classified.payload };
        }
        const requestId = String(classified.payload.requestId);
        if (terminal.has(requestId)) {
          onStray({ reason: `an event for ${requestId} arrived after its terminal line`, payload: classified.payload });
          return { kind: 'noise', payload: classified.payload };
        }
        const seq = Number(classified.payload.seq);
        const previous = seenSeq.get(requestId) ?? -1;
        if (Number.isFinite(seq) && seq <= previous) {
          onStray({ reason: `duplicate or out-of-order event seq ${seq} for ${requestId}`, payload: classified.payload });
          return { kind: 'noise', payload: classified.payload };
        }
        if (Number.isFinite(seq)) seenSeq.set(requestId, seq);
        try {
          onEvent(classified.payload);
        } catch {
          // 订阅者自己的错误不能弄坏通道：它是观察者，不是协议的一部分。
          onStray({ reason: 'an event subscriber threw', payload: classified.payload });
        }
        return { kind: 'event', payload: classified.payload };
      }
      if (classified.kind === 'noise') onStray({ reason: classified.reason, payload: classified.payload });
      if (classified.kind === 'result' || classified.kind === 'error') {
        const requestId = String(classified.payload.requestId ?? classified.payload.id ?? '');
        seenSeq.delete(requestId);
        rememberTerminal(requestId);
      }
      return { kind: classified.kind, payload: classified.payload };
    },
  };
}

/* ─────────────────── 能力协商（方案 P1-4 / §3.2） ─────────────────── */

/**
 * 一个请求需要哪些能力位。用**请求的意图**作键，而不是协议版本号：版本只是"这一版有哪些位"，
 * 真正决定能不能做的是那一位在不在。
 */
export const FEATURE_REQUIREMENTS = Object.freeze({
  /** host 模式的 frame 权威：token、v2 descriptor。 */
  strictHostFrame: ['hostRegistry'],
  /** frame 两段提交（prepare/commit/abort）。 */
  frameTransaction: ['twoPhaseCommit', 'frameTransactions'],
  /** batch 每一步的 before 屏障。 */
  batchStepGate: ['stepGate'],
  /** 真实 pattern 状态的只读读取。 */
  patternState: ['patternState'],
  /** 并发采集生产者（第二阶段）。 */
  captureProducer: ['captureProducer'],
});

/**
 * 这个通道能不能满足某个请求。
 *
 * @returns `{ok, code, missing, reason}`；缺能力时是 `FEATURE_UNSUPPORTED`，**不是**"按低版本将就"。
 */
export function requireCapabilities(negotiation, feature, { capabilities = null } = {}) {
  const need = FEATURE_REQUIREMENTS[String(feature ?? '')];
  if (need === undefined) return { ok: false, code: 'FEATURE_UNKNOWN', missing: [], reason: `no such feature: ${String(feature)}` };
  if (negotiation === null || negotiation?.ok !== true) {
    return { ok: false, code: 'FEATURE_UNSUPPORTED', missing: [...need], reason: `the channel was not negotiated: ${String(negotiation?.reason ?? 'no handshake')}` };
  }
  const table = capabilities ?? negotiation.capabilities ?? {};
  const missing = need.filter((key) => table[key] !== true);
  if (missing.length > 0) {
    const names = missing.map((key) => CAPABILITY_NAMES[key] ?? key).join(', ');
    return {
      ok: false,
      code: 'FEATURE_UNSUPPORTED',
      missing,
      reason: `protocol ${negotiation.protocol} does not offer ${names}; this request needs it rather than a silent downgrade`,
    };
  }
  return { ok: true, code: 'OK', missing: [], reason: `protocol ${negotiation.protocol} offers ${need.map((key) => CAPABILITY_NAMES[key] ?? key).join(', ')}` };
}

/**
 * 混装构建必须拒。JS 与 EXE 来自两次构建时，协议号可能相同而行为不同——那是"看起来协商成功"的最坏情形。
 *
 * @param input.hostBuild / input.workerBuild - 两侧自报的构建号。
 * @param input.allowUnknown - 只在显式诊断时打开；默认拒绝未知构建。
 */
export function assertSameBuild({ hostBuild = '', workerBuild = '', allowUnknown = false } = {}) {
  const host = String(hostBuild ?? '');
  const worker = String(workerBuild ?? '');
  if (host === '' || worker === '') {
    if (allowUnknown === true) return { ok: true, code: 'OK', reason: 'unknown build accepted by explicit diagnostic opt-in' };
    return { ok: false, code: 'BUILD_UNKNOWN', reason: 'one side did not report a build id; a mixed or unknown build is refused' };
  }
  if (host !== worker) {
    return { ok: false, code: 'BUILD_MISMATCH', reason: `host build ${host} and worker build ${worker} come from different builds` };
  }
  return { ok: true, code: 'OK', reason: `both sides are build ${host}` };
}

/**
 * 一条请求在派发前该怎么做：需要哪些位、缺什么、给调用方的稳定 code。
 * 把"检查"和"拒绝"放在一起，避免每个调用点自己写一遍 if。
 */
export function gateFeature(negotiation, feature, { capabilities = null, hostBuild = '', workerBuild = '', allowUnknownBuild = false } = {}) {
  const build = assertSameBuild({ hostBuild, workerBuild, allowUnknown: allowUnknownBuild });
  if (build.ok !== true) return { ok: false, code: build.code, reason: build.reason, missing: [] };
  const support = requireCapabilities(negotiation, feature, { capabilities });
  if (support.ok !== true) return support;
  return { ok: true, code: 'OK', reason: support.reason, missing: [] };
}

/* ─────────────────── 并发读的两槽协商（方案 §8.1 / §8.2） ─────────────────── */

/**
 * worker 在 `ready.info.capabilities` 里**按名字**宣布的并发能力。
 *
 * 这两条是**行为能力**，不是版本号：`PROTOCOL_CAPABILITIES[5]` 说的是"protocol 5 这一版有哪些位"，
 * 而"这一台 worker 真的能同时跑两条读"是另一件事——C# 那半边今天还没有它。所以：
 *
 *   * 命名能力**不从版本表推**，只从实际握手读（`readAnnouncedCapabilities`）；
 *   * `PROTOCOL_CAPABILITIES[5].captureProducer` 保持 false 不动，也不会因为这两条被自动置 true；
 *   * 没宣布 = 单槽；宣布了但参数不合法 = 单槽 + 一条说得清的 code。
 */
export const NAMED_CAPABILITIES = Object.freeze({
  concurrentRead: 'request.concurrent-read.v1',
  cancel: 'request.cancel.v1',
});

/**
 * `concurrency.profile` 的**完整**取值表。
 *
 * 表外的 profile 不是"不认识就按 1 处理"，而是**整条协商作废**：那是两侧对同一个字段
 * 理解不同，按 1 处理等于把一次握手失败伪装成一次成功的单槽降级。
 */
export const CONCURRENCY_PROFILES = Object.freeze({ single: 1, dual: 2 });

/**
 * worker 可以在 `parallelCommands` 里点名的命令全集（= 两侧都认识的只读命令词汇）。
 *
 * `parallelCommands` 里出现表外的名字就是未知并发参数，整条协商作废：worker 点了一个本机 JS
 * 不认识的命令名，只可能是两侧版本不一致，那种"有一边以为自己在并发"的状态比单槽危险得多。
 */
export const PARALLEL_COMMANDS = Object.freeze([
  'screenshot',
  // 方案 §四.1：WGC/DXGI 采集接进同一套两个读槽，而不是各自再开一条执行流。
  // `wgcfresh` 必须一起进来：热会话的"探新鲜度 → 抓图"两步里，探测如果仍按独占派发，
  // 它会把另一条正在飞的抓图整条挡住，两个槽只剩一个在用。它消费帧池并维护 pending，
  // 因此 worker 侧仍用会话 Sync（那是 worker 的事，不是宿主分类的事）。
  'wgcgrab',
  'wgcfresh',
  'dxgigrab',
  'digest',
  'windows',
  'screens',
  'cursor',
  'uitree',
  'uitext',
  'uiaprops',
  'uiastate',
  'health',
  'pacing',
  'frameproject',
]);

/** 本机（JS 侧）允许的上限。worker 宣布得更高也只取 min，永远不取 max。 */
export const LOCAL_MAX_ACTIVE = 2;

/** 两槽协商的全部结局。前两个是"可以并发"，其余一律单槽。 */
export const CONCURRENCY_CODES = Object.freeze([
  'CONCURRENCY_OK',
  'CONCURRENCY_SINGLE',
  'CONCURRENCY_NOT_ANNOUNCED',
  'CONCURRENCY_CANCEL_MISSING',
  'CONCURRENCY_PARAMETER_MISSING',
  'CONCURRENCY_UNKNOWN_PARAMETER',
  'CONCURRENCY_UNKNOWN_PROFILE',
  'CONCURRENCY_BAD_LIMIT',
  'CONCURRENCY_UNKNOWN_COMMAND',
  'CONCURRENCY_NO_COMMANDS',
]);

/**
 * 把握手里的"能力"读成一组名字。
 *
 * 实际 worker 的形状是 `info.capabilities: ['frame.v2', 'batch.events', ...]`（字符串数组）；
 * 指示器那条通道用的是 `{visualActivity: true}` 这种布尔对象。两种都认，因为这份解析要能被
 * 单独测试，而不是只能对着真进程跑。对象形式里 `false` 不算宣布。
 *
 * @param handshake - 解析后的 ready 载荷。
 * @returns 宣布过的能力名集合（可能为空）。
 */
export function readAnnouncedCapabilities(handshake) {
  const out = new Set();
  const absorb = (value) => {
    if (Array.isArray(value)) {
      for (const one of value) {
        if (typeof one === 'string' && one !== '') out.add(one);
        else if (one !== null && typeof one === 'object' && typeof one.name === 'string') out.add(one.name);
      }
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [name, on] of Object.entries(value)) {
        if (on === true) out.add(name);
      }
    }
  };
  absorb(handshake?.info?.capabilities);
  absorb(handshake?.capabilities);
  return out;
}

/**
 * 这一代 worker 到底让不让两个读同时跑。
 *
 * 四个条件**同时**成立才启用两个槽（方案 §8.1 第 3 条）：
 *
 *   1. 命名能力 `request.concurrent-read.v1`；
 *   2. 命名能力 `request.cancel.v1`——两条在飞时取消必须能点名到具体请求，否则"取消 A"会波及 B；
 *   3. `concurrency` 对象存在，且 `profile` 是已知值；
 *   4. `maxActiveRequests` 是正整数、`parallelCommands` 是全集内的非空数组，且没有未知键。
 *
 * 上限取 `min(localMax, profile 上限, worker 宣布值)`。任何一条不成立都是**单槽**，并给出
 * 一个稳定 code——不是静默降级。
 *
 * @param handshake - 解析后的 ready 载荷。
 * @param options.localMax - 本机上限（默认 2；测试用 1 可以强制单槽）。
 * @returns `{ok, enabled, maxActive, profile, parallelCommands, code, reason, announced, declared}`。
 */
export function resolveConcurrency(handshake, { localMax = LOCAL_MAX_ACTIVE } = {}) {
  const announced = [...readAnnouncedCapabilities(handshake)];
  const declared = handshake?.info?.concurrency ?? handshake?.concurrency ?? null;
  const local = Number.isFinite(Number(localMax)) ? Math.max(1, Math.floor(Number(localMax))) : LOCAL_MAX_ACTIVE;
  const single = (code, reason, extra = {}) => ({
    ok: code === 'CONCURRENCY_SINGLE',
    enabled: false,
    maxActive: 1,
    profile: 'single',
    parallelCommands: [],
    code,
    reason,
    announced,
    declared: declared !== null && typeof declared === 'object' && !Array.isArray(declared) ? { ...declared } : null,
    localMax: local,
    ...extra,
  });
  if (!announced.includes(NAMED_CAPABILITIES.concurrentRead)) {
    return single('CONCURRENCY_NOT_ANNOUNCED', `the worker did not announce ${NAMED_CAPABILITIES.concurrentRead}, so one request at a time is all that is agreed`);
  }
  if (!announced.includes(NAMED_CAPABILITIES.cancel)) {
    // 没有按 id 取消的能力，两条在飞时"取消 A"只能靠"停掉整个 worker"——那会连带杀掉 B。
    return single('CONCURRENCY_CANCEL_MISSING', `the worker announced ${NAMED_CAPABILITIES.concurrentRead} but not ${NAMED_CAPABILITIES.cancel}; with two requests active a cancel could not name the one it means`);
  }
  if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) {
    return single('CONCURRENCY_PARAMETER_MISSING', `the worker announced ${NAMED_CAPABILITIES.concurrentRead} without a concurrency object; the limit and the command list are what make two slots safe, so neither is guessed`);
  }
  const known = ['profile', 'maxActiveRequests', 'parallelCommands'];
  const unknown = Object.keys(declared).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    return single('CONCURRENCY_UNKNOWN_PARAMETER', `the concurrency object carries ${unknown.join(', ')}, which this host does not know; an unknown parameter in a concurrency decision is treated as no agreement at all`, { unknown });
  }
  const profile = String(declared.profile ?? '');
  const profileMax = CONCURRENCY_PROFILES[profile];
  if (profileMax === undefined) {
    return single('CONCURRENCY_UNKNOWN_PROFILE', `concurrency.profile is "${profile}", which this host does not know (it knows ${Object.keys(CONCURRENCY_PROFILES).join(', ')})`, { unknown: [profile] });
  }
  const wanted = Number(declared.maxActiveRequests);
  if (!Number.isInteger(wanted) || wanted < 1) {
    return single('CONCURRENCY_BAD_LIMIT', `concurrency.maxActiveRequests is ${JSON.stringify(declared.maxActiveRequests)}, which is not a positive integer; the limit is not guessed`);
  }
  if (!Array.isArray(declared.parallelCommands)) {
    return single('CONCURRENCY_PARAMETER_MISSING', 'concurrency.parallelCommands is missing, so the worker never said which commands it can run at the same time');
  }
  const commandNames = declared.parallelCommands.map((one) => String(one));
  const unknownCommands = commandNames.filter((one) => !PARALLEL_COMMANDS.includes(one));
  if (unknownCommands.length > 0) {
    return single('CONCURRENCY_UNKNOWN_COMMAND', `concurrency.parallelCommands names ${unknownCommands.join(', ')}, which this host does not classify as a parallel read; a command name is an execution boundary, not a hint`, { unknown: unknownCommands });
  }
  if (commandNames.length === 0) {
    return single('CONCURRENCY_NO_COMMANDS', 'concurrency.parallelCommands is empty, so no command may share a slot');
  }
  const maxActive = Math.min(local, profileMax, wanted);
  if (maxActive < 2) {
    return {
      ok: true,
      enabled: false,
      maxActive: 1,
      profile,
      parallelCommands: [...new Set(commandNames)],
      code: 'CONCURRENCY_SINGLE',
      reason: `the worker allows ${Math.min(profileMax, wanted)} active request(s) and this host allows ${local}; one slot is what is left, which is what it will use`,
      announced,
      declared: { ...declared },
      localMax: local,
    };
  }
  return {
    ok: true,
    enabled: true,
    maxActive,
    profile,
    parallelCommands: [...new Set(commandNames)],
    code: 'CONCURRENCY_OK',
    reason: `the worker announced ${NAMED_CAPABILITIES.concurrentRead} with profile "${profile}" and ${commandNames.length} parallel command(s); this host runs at most ${maxActive} of them at once`,
    announced,
    declared: { ...declared },
    localMax: local,
  };
}
