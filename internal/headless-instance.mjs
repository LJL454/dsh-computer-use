/**
 * 无头（严格后台）浏览器实例的生命周期 —— 契约 `outputs/phase2-contract-20261120.md` 第 1 节。
 *
 * 这一段要回答的不是"怎么起一个 headless Chrome"，而是三个更难的问题：
 *
 *   1. **这是谁的进程？** 端口能连、`/json/version` 有回包，只说明"有一个浏览器在听"，不说明
 *      它是这次启动的那个。所以 ready 要**三件证据齐全**：进程创建身份（pid + 启动时间或
 *      镜像路径之一）可核、CDP 端点可连、**首个自有页面可读**。缺一件就是 `HEADLESS_NOT_READY`
 *      并写清缺哪一件；进程没了是 `HEADLESS_EXITED`；身份对不上是
 *      `HEADLESS_IDENTITY_MISMATCH`——不许"连上就算自己的"。
 *   2. **关闭失败说明了什么？** `Browser.close` 的回包丢失有两种完全不同的含义：进程已经不在了
 *      （可以记 closed），或者"不知道它还在不在"（不能碰，留待人工）。所以回包丢失时**先查
 *      进程**：pid 与创建身份都能对上才终止并等退出；对不上就给 `HEADLESS_CLOSE_UNKNOWN` +
 *      `keepRecord:true` + 一条写清待清理内容的记录。**永不按进程名回收**——名字不是身份。
 *   3. **同一任务并发启动会怎样？** 两个 `start` 同时到，只起一个进程（同一个 key：会话 + 代次 +
 *      profile 模式 + profile 目录），第二个拿到同一个结果；**不同 key 不许共用同一个 profile
 *      目录**，否则两个实例写同一份配置（`SingletonLock` 争夺，或第二个静默并入第一个）。
 *
 * 所有外部效果都是注入的（`spawn` / `readEndpoint` / `probeCdp` / `removeDir` / `now` / `sleep`，
 * 另有可选的 `ensureDir` / `readIdentity` / `kill`），所以"启动超时""CDP 连不上""首个自有页面
 * 读不到""关闭回包丢失""进程身份不符"都能在没有真浏览器的机器上被测穿。
 *
 * 状态机单调：`starting → ready → closing → closed`；任何一步失败是 `failed` / `unknown`，
 * **不回退到 ready**。`invalidGeneration` 只把实例标 stale（旧引用失效、停止新派发），
 * **不替用户关进程**。
 */

import { createExitWaiter } from './generation.mjs';
import { planStrictHeadlessLaunch, resolveStrictEndpoint } from './browser-instance.mjs';

/** 实例状态。单调：不允许从 ready 回到 starting，也不允许从 closed 回到任何活动状态。 */
export const INSTANCE_STATES = Object.freeze(['starting', 'ready', 'closing', 'closed', 'failed', 'unknown']);

/** 启动回执码。 */
export const HEADLESS_START_CODES = Object.freeze(['HEADLESS_OK', 'HEADLESS_BUSY', 'HEADLESS_PLAN_REFUSED', 'HEADLESS_START_FAILED']);

/** 就绪判定码。 */
export const HEADLESS_READY_CODES = Object.freeze(['HEADLESS_READY', 'HEADLESS_NOT_READY', 'HEADLESS_IDENTITY_MISMATCH', 'HEADLESS_EXITED']);

/** 关闭回执码。 */
export const HEADLESS_CLOSE_CODES = Object.freeze(['HEADLESS_CLOSED', 'HEADLESS_CLOSE_UNKNOWN', 'HEADLESS_UNKNOWN', 'HEADLESS_NOT_OWNER']);

/** 这条记录还占着进程或目录。 */
const ACTIVE_STATES = Object.freeze(['starting', 'ready', 'closing']);
const ACTIVE = new Set(ACTIVE_STATES);

/** `records` 默认上限。`maxInstances` 只数"还占着东西"的记录：`closed` 的记录等 `recycle`，不占位。 */
export const DEFAULT_LIMITS = Object.freeze({
  maxInstances: 8,
  readyTimeoutMs: 15_000,
  closeTimeoutMs: 5_000,
  exitTimeoutMs: 2_000,
  pollMs: 50,
  events: 24,
  history: 16,
});

/** 允许的状态迁移。表里没有的一律拒绝，并留一条 `state:refused` 事件。 */
const TRANSITIONS = Object.freeze({
  starting: ['ready', 'closing', 'failed', 'unknown'],
  ready: ['ready', 'closing', 'failed', 'unknown'],
  closing: ['closed', 'unknown'],
  failed: ['failed', 'closing', 'unknown'],
  unknown: ['unknown', 'closing', 'closed'],
  closed: ['closed'],
});

const TEXT = (value) => (value === null || value === undefined ? '' : String(value));

function positive(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

/**
 * 一条进程身份记录的形状。
 *
 * 认同 `procident` 的写法（`createdAt` / `imagePath`），也接受 `startedAt` / `exePath`
 * （`resolveStrictEndpoint` 与 `process-identity.mjs` 用的名字）。**只有 pid 不算身份**：
 * pid 会被复用，所以至少还要启动时间或镜像路径之一，否则返回 null。
 *
 * @returns `{ pid, startedAt, exePath, source }` 或 null。
 */
export function identityOf(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const pid = Number(raw.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const startedAt = TEXT(raw.startedAt ?? raw.createdAt ?? raw.startTime).trim();
  const exePath = TEXT(raw.imagePath ?? raw.exePath ?? raw.path).trim();
  if (startedAt === '' && exePath === '') return null;
  return {
    pid,
    startedAt,
    exePath,
    source: TEXT(raw.source).trim() || 'readIdentity',
  };
}

/**
 * 两条身份是不是同一个进程实例。
 *
 * 启动时间比过且一致就是同一个（pid 复用一定改这个字段）；只有时间缺、路径两侧都在时用路径；
 * 两样都拼不出比较就是 `UNPROVEN`——"证明不了"不等于"是自己人"。
 *
 * @returns `{ same, code, differences }`。
 */
export function compareIdentities(recorded, live) {
  if (recorded === null || recorded === undefined || live === null || live === undefined) {
    return { same: false, code: 'UNPROVEN', differences: ['identity'] };
  }
  if (Number(recorded.pid) !== Number(live.pid)) return { same: false, code: 'DIFFERENT_PID', differences: ['pid'] };
  const timeKnown = TEXT(recorded.startedAt) !== '' && TEXT(live.startedAt) !== '';
  const pathKnown = TEXT(recorded.exePath) !== '' && TEXT(live.exePath) !== '';
  if (timeKnown && TEXT(recorded.startedAt) !== TEXT(live.startedAt)) {
    return { same: false, code: 'RECYCLED_PID', differences: ['startedAt'] };
  }
  if (pathKnown && TEXT(recorded.exePath).toLowerCase() !== TEXT(live.exePath).toLowerCase()) {
    return { same: false, code: 'DIFFERENT_IMAGE', differences: ['exePath'] };
  }
  if (timeKnown) return { same: true, code: 'OK', differences: [] };
  if (pathKnown) return { same: true, code: 'OK', differences: [] };
  return { same: false, code: 'UNPROVEN', differences: [timeKnown ? 'exePath' : 'startedAt'] };
}

/** `/devtools/browser/<id>` 这种"这次启动"的令牌；别的东西（版本串、产品名）不参与比较。 */
export function browserTokenOf(value) {
  const text = TEXT(value).trim();
  return text.startsWith('/devtools/browser/') ? text : '';
}

/**
 * 首个**自有**页面。
 *
 * 自己的页面 = 这条 CDP 端点报出来的页面 target，而且这次探测真的把它读回来了（`page.ok`，
 * 带 url）。只看到 target 列表不算读到了页面——那只是"有个页面存在"。
 *
 * @param targets - `Target.getTargets` 的行（`{ id, type, url, title }`）。
 * @param pageRead - 探测方对首个页面实际读取的结果（`{ ok, targetId, url, title }`）。
 * @returns `{ ok, reason, target, page }`。
 */
export function firstOwnPage(targets, pageRead) {
  const rows = Array.isArray(targets) ? targets : [];
  const pages = rows.filter((one) => one !== null && typeof one === 'object' && TEXT(one.type) === 'page');
  if (pages.length === 0) return { ok: false, reason: 'CDP 端点没有报出任何页面 target', target: null, page: null };
  const first = pages[0];
  const read = pageRead !== null && typeof pageRead === 'object' ? pageRead : null;
  const target = { id: TEXT(first.id), url: TEXT(first.url), title: TEXT(first.title) };
  if (read === null || read.ok !== true) {
    return { ok: false, reason: '首个自有页面没有被读回来（只看到 target，不等于读到了页面）', target, page: null };
  }
  const url = TEXT(read.url);
  if (url === '') return { ok: false, reason: '首个自有页面的读取结果没有 url：无法证明读到的是页面，而不是一条空回执', target, page: { ...read } };
  const readId = TEXT(read.targetId);
  const known = pages.map((one) => TEXT(one.id)).filter((one) => one !== '');
  if (readId !== '' && known.length > 0 && !known.includes(readId)) {
    return { ok: false, reason: `读到的页面（${readId}）不属于这条端点的页面 target（${known.join(', ')}）`, target, page: { targetId: readId, url } };
  }
  return { ok: true, reason: '', target, page: { targetId: readId, url, title: TEXT(read.title) } };
}

/** 默认关闭通道：没有通道就等于回包丢失，走"先查进程"那一条路，而不是假设关上了。 */
function defaultBrowserClose() {
  return { ok: false, error: '没有注入 sendBrowserClose：这条实例没有可用的 CDP 关闭通道，按"回包丢失"处理（先查进程）。' };
}

/** 默认终止方式：只对自己 spawn 出来的那个 child 调 kill，**不按进程名**。 */
function defaultKill(pid, child) {
  if (child !== null && child !== undefined && typeof child.kill === 'function') return child.kill() !== false;
  return false;
}

/**
 * 建立实例表。
 *
 * @param options.spawn - `(file, args, options) => child`，由 lead 注入 `node:child_process.spawn`。
 * @param options.readEndpoint - `({ profileDir, timeoutMs }) => { endpoint, browserPath? } | null`，复用 `readManagedEndpoint`。
 * @param options.probeCdp - `(endpoint, timeoutMs) => { ok, browser?, targets?, page? }`，真 CDP 探测。
 * @param options.removeDir - `(dir) => void`：**只在 closed 之后**删临时目录时调用。
 * @param options.now / options.sleep - 计时与等待（测试注入假时钟）。
 * @param options.limits - 上限与预算，见 {@link DEFAULT_LIMITS}。
 * @param options.ensureDir - 可选 `(dir) => void`：建 profile 目录（默认不碰文件系统，Chromium 自己会建）。
 * @param options.readIdentity - 可选 `(pid) => { pid, createdAt|startedAt, imagePath|exePath }`。
 *   **不注入就永远拿不到 ready**：只有 pid 不算身份。由 lead 用 `procident` 接上。
 * @param options.kill - 可选 `(pid, child) => boolean`：终止**已证明归属**的进程。
 */
export function createHeadlessInstances({
  spawn,
  readEndpoint,
  readPreviousEndpoint,
  probeCdp,
  removeDir,
  now = Date.now,
  sleep = (ms) => Promise.resolve(),
  limits = {},
  ensureDir,
  readIdentity,
  kill,
  sendBrowserClose: defaultClose = defaultBrowserClose,
  waitExit: defaultWait = (child, timeoutMs) => (child === null || child === undefined
    ? Promise.resolve('absent')
    : createExitWaiter({ timeoutMs }).waitForExit(child)),
} = {}) {
  const caps = {
    maxInstances: Math.max(1, Math.trunc(positive(limits.maxInstances, DEFAULT_LIMITS.maxInstances))),
    readyTimeoutMs: positive(limits.readyTimeoutMs, DEFAULT_LIMITS.readyTimeoutMs),
    closeTimeoutMs: positive(limits.closeTimeoutMs, DEFAULT_LIMITS.closeTimeoutMs),
    exitTimeoutMs: positive(limits.exitTimeoutMs, DEFAULT_LIMITS.exitTimeoutMs),
    pollMs: positive(limits.pollMs, DEFAULT_LIMITS.pollMs),
    events: Math.max(4, Math.trunc(positive(limits.events, DEFAULT_LIMITS.events))),
    history: Math.max(4, Math.trunc(positive(limits.history, DEFAULT_LIMITS.history))),
  };

  const spawnImpl = typeof spawn === 'function' ? spawn : () => {
    throw new Error('createHeadlessInstances 没有注入 spawn：没有启动器就不启动进程。');
  };
  const endpointImpl = typeof readEndpoint === 'function' ? readEndpoint : () => null;
  const probeImpl = typeof probeCdp === 'function' ? probeCdp : () => ({ ok: false, error: '没有注入 probeCdp：端口能连也不构成 ready。' });
  const removeImpl = typeof removeDir === 'function' ? removeDir : null;
  const ensureImpl = typeof ensureDir === 'function' ? ensureDir : null;
  const identityImpl = typeof readIdentity === 'function' ? readIdentity : () => null;
  const killImpl = typeof kill === 'function' ? kill : defaultKill;
  const closeChannel = typeof defaultClose === 'function' ? defaultClose : defaultBrowserClose;
  const exitWaiter = typeof defaultWait === 'function' ? defaultWait : null;

  /** instanceId → 记录（内部记录带 child / 计划，只在模块内用）。 */
  const instances = new Map();
  /** key → 记录：key = 会话 + 代次 + profile 模式 + profile 目录。 */
  const byKey = new Map();
  /** 正在跑的 start（同一 key 的并发调用合并到同一个 promise）。 */
  const startsByKey = new Map();
  /** 正在跑的 close（同一实例的并发关闭拿到同一个结果，不会发两次 Browser.close）。 */
  const closes = new Map();
  let counter = 0;

  /* ---------------------------------------------------------------- 记录 --- */

  function note(record, event, detail = '') {
    record.events.push({ at: now(), event, detail: TEXT(detail) });
    while (record.events.length > caps.events) record.events.shift();
  }

  function setState(record, next, detail = {}) {
    if (!INSTANCE_STATES.includes(next)) return false;
    if (record.state === next) {
      record.updatedAt = now();
      if (TEXT(detail.note) !== '') note(record, `state:${next}`, detail.note);
      return true;
    }
    const allowed = TRANSITIONS[record.state] ?? [];
    if (!allowed.includes(next)) {
      note(record, 'state:refused', `${record.state} → ${next}：状态机单调，不回退也不跳级`);
      return false;
    }
    const from = record.state;
    record.state = next;
    record.updatedAt = now();
    record.stateHistory.push({
      from,
      to: next,
      at: record.updatedAt,
      ...(detail.code === undefined ? {} : { code: String(detail.code) }),
    });
    while (record.stateHistory.length > caps.history) record.stateHistory.shift();
    note(record, `state:${next}`, detail.note ?? '');
    return true;
  }

  /** 回执里的记录：**快照**，拿它改不动实例表。要看此刻的状态用 `get(instanceId)`。 */
  function describeRecord(record) {
    if (record === null || record === undefined) return null;
    return {
      instanceId: record.instanceId,
      sessionId: record.sessionId,
      generation: record.generation,
      mode: record.mode,
      backend: record.backend,
      profileMode: record.profileMode,
      profileDir: record.profileDir,
      key: record.key,
      state: record.state,
      stale: record.stale === true,
      staleAt: record.staleAt,
      dispatchOpen: record.dispatchOpen === true,
      pid: record.pid,
      endpoint: record.endpoint,
      browserToken: record.browserToken,
      page: record.page === null ? null : { ...record.page },
      processIdentity: record.processIdentity === null ? null : { ...record.processIdentity },
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      launchedAt: record.launchedAt,
      readyAt: record.readyAt,
      closingAt: record.closingAt,
      closedAt: record.closedAt,
      closeReason: record.closeReason,
      failure: record.failure === null ? null : { ...record.failure },
      close: record.close === null ? null : { ...record.close },
      evidence: record.evidence === null ? null : {
        ...record.evidence,
        ...(record.evidence.cdp === null || record.evidence.cdp === undefined ? {} : { cdp: { ...record.evidence.cdp } }),
        ...(record.evidence.page === null || record.evidence.page === undefined ? {} : { page: { ...record.evidence.page } }),
      },
      keepRecord: record.keepRecord === true,
      pendingCleanup: record.pendingCleanup === null ? null : { ...record.pendingCleanup },
      tempRemoved: record.tempRemoved === true,
      tempDirPending: record.tempDirPending === true,
      stateHistory: record.stateHistory.map((one) => ({ ...one })),
      events: record.events.map((one) => ({ ...one })),
    };
  }

  function forget(record) {
    instances.delete(record.instanceId);
    if (byKey.get(record.key) === record) byKey.delete(record.key);
  }

  function hasExited(record) {
    const child = record.child;
    if (child === null || child === undefined) return false;
    if (child.exitCode !== null && child.exitCode !== undefined) return true;
    if (child.signalCode !== null && child.signalCode !== undefined) return true;
    return false;
  }

  function liveCount() {
    let total = 0;
    for (const record of instances.values()) if (record.state !== 'closed') total += 1;
    return total;
  }

  /** 这个 profile 目录是否已经被别的记录占着（活动，或"有 pid 但没定论"）。 */
  function claimOfDir(profileDir) {
    for (const record of instances.values()) {
      if (record.profileDir !== profileDir) continue;
      if (ACTIVE.has(record.state)) return record;
      if ((record.state === 'failed' || record.state === 'unknown') && Number(record.pid) > 0) return record;
    }
    return null;
  }

  async function safeReadIdentity(pid) {
    if (!(Number(pid) > 0)) return null;
    try {
      return await Promise.resolve(identityImpl(Number(pid)));
    } catch {
      return null;
    }
  }

  const startReject = (code, reasonCode, rejectReason, record = null) => ({
    ok: false,
    code,
    reasonCode,
    rejectReason,
    instanceId: record === null ? '' : record.instanceId,
    record: describeRecord(record),
  });

  /* ---------------------------------------------------------------- 启动 --- */

  /**
   * 登记 `starting` 并（同一 key 只）启动一个进程。
   *
   * 登记是**同步**完成的：所以同一 tick 里的第二个 `start` 看到的是同一个 key 上的记录，
   * 拿到的是同一个 promise（同一个结果），而不是第二个进程。
   *
   * @param input.sessionId - 归属会话（profile 目录与种子都从它派生）。
   * @param input.generation - 模式代次。
   * @param input.profileMode - `temporary`（按任务建、关闭后回收）或 `persistent`（插件专用身份）。
   * @param input.profileRoot - 插件可写的 profile 根。
   * @param input.browserPath - 已准入的浏览器可执行文件（绝对路径）。
   * @param input.extraArgs - 额外 Chromium 参数（改写受管语义或重复的一律拒绝）。
   * @param input.window - `{ visible }`；`visible:true` 与后台承诺冲突，plan 阶段就拒。
   * @param input.profileIdentity - `persistent` 用的插件专用身份（缺省取 sessionId）。
   * @param input.mode - 这次执行承诺的模式，默认 `web-background`（严格端点按它过滤）。
   */
  function start({
    sessionId,
    generation,
    profileMode = 'temporary',
    profileRoot,
    browserPath,
    extraArgs = [],
    window = { visible: false },
    profileIdentity = '',
    mode = 'web-background',
  } = {}) {
    const identity = TEXT(profileIdentity).trim() === '' ? TEXT(sessionId).trim() : TEXT(profileIdentity).trim();
    const plan = planStrictHeadlessLaunch({
      sessionId,
      generation,
      profileMode,
      profileRoot,
      browserPath,
      profileIdentity: identity,
      extraArgs,
      visible: window !== null && typeof window === 'object' && window.visible === true,
      // profile 占用由实例表判定（下面的 claimOfDir）：它才知道"活动"是什么意思。plan 只算目录。
      activeProfiles: [],
    });
    if (plan.ok !== true) {
      return Promise.resolve(startReject('HEADLESS_PLAN_REFUSED', plan.reasonCode, plan.rejectReason));
    }

    const key = `${plan.sessionId}|g${plan.generation}|${plan.profileMode}|${plan.profileDir}`;
    const existing = byKey.get(key);
    if (existing !== undefined) {
      if (existing.state === 'closed' || (existing.state === 'failed' && !(Number(existing.pid) > 0))) {
        forget(existing);
      } else if (existing.stale === true) {
        return Promise.resolve(startReject(
          'HEADLESS_BUSY',
          'STALE_INSTANCE',
          `同一个启动键上的实例（${existing.instanceId}）已被标成 stale（代次失效）：旧进程不关闭就不能重开，否则两个进程写同一个 profile 目录。`,
          existing,
        ));
      } else if (ACTIVE.has(existing.state)) {
        const inFlight = startsByKey.get(key);
        if (inFlight !== undefined) return inFlight;
        return Promise.resolve({
          ok: true,
          code: 'HEADLESS_OK',
          reasonCode: 'MERGED',
          rejectReason: '',
          instanceId: existing.instanceId,
          record: describeRecord(existing),
          reused: true,
        });
      } else {
        return Promise.resolve(startReject(
          'HEADLESS_BUSY',
          'UNRESOLVED_INSTANCE',
          `同一个启动键上的实例处于 ${existing.state}（pid ${existing.pid}）：先 close 或 recycle 它，再重开。`,
          existing,
        ));
      }
    }

    const claim = claimOfDir(plan.profileDir);
    if (claim !== null) {
      return Promise.resolve(startReject(
        'HEADLESS_BUSY',
        'PROFILE_BUSY',
        `目录 ${plan.profileDir} 已经有一个实例占着（${claim.instanceId}，状态 ${claim.state}）：两个活动实例不能共用同一个 profile 目录，否则端点归属无法区分。`,
        claim,
      ));
    }
    const live = liveCount();
    if (live >= caps.maxInstances) {
      return Promise.resolve(startReject(
        'HEADLESS_BUSY',
        'INSTANCES_FULL',
        `实例表已满（${live}/${caps.maxInstances}）：先 close 或 recycle，再启动新的无头实例。`,
      ));
    }

    counter += 1;
    const record = {
      instanceId: `hl-${counter}`,
      sessionId: plan.sessionId,
      generation: plan.generation,
      mode: TEXT(mode).trim() || 'web-background',
      backend: 'headless',
      profileMode: plan.profileMode,
      profileDir: plan.profileDir,
      key,
      plan,
      state: 'starting',
      stale: false,
      staleAt: null,
      dispatchOpen: false,
      pid: 0,
      endpoint: '',
      browserToken: '',
      page: null,
      child: null,
      processIdentity: null,
      createdAt: now(),
      updatedAt: now(),
      launchedAt: null,
      readyAt: null,
      closingAt: null,
      closedAt: null,
      closeReason: '',
      failure: null,
      close: null,
      evidence: null,
      keepRecord: false,
      pendingCleanup: null,
      tempRemoved: false,
      tempDirPending: false,
      abandonLaunch: false,
      stateHistory: [{ from: '', to: 'starting', at: now() }],
      events: [],
    };
    instances.set(record.instanceId, record);
    byKey.set(key, record);
    note(record, 'start', `plan 通过：${plan.argv.length} 个参数、profile ${plan.profileMode}；参数以数组交给 spawn、不经 shell`);

    const job = Promise.resolve()
      .then(() => launch(record))
      .catch((error) => failedStart(record, 'LAUNCH_THREW', `启动过程抛错：${TEXT(error?.message ?? error)}`));
    startsByKey.set(key, job);
    const settle = () => { if (startsByKey.get(key) === job) startsByKey.delete(key); };
    job.then(settle, settle);
    return job;
  }

  function failedStart(record, code, reason) {
    // 关闭先到、启动后到：记录已经 closed，这条只是"后到的启动被放弃"，不是这条实例的失败。
    if (record.state !== 'closed') {
      record.failure = { code, reason, at: now() };
      setState(record, 'failed', { code, note: reason });
    }
    return {
      ok: false,
      code: 'HEADLESS_START_FAILED',
      reasonCode: code,
      rejectReason: reason,
      instanceId: record.instanceId,
      record: describeRecord(record),
    };
  }

  async function launch(record) {
    const plan = record.plan;
    if (ensureImpl !== null) {
      try {
        await Promise.resolve(ensureImpl(plan.profileDir));
      } catch (error) {
        return failedStart(record, 'PROFILE_DIR', `profile 目录 ${plan.profileDir} 建不出来：${TEXT(error?.message ?? error)}`);
      }
    }
    if (plan.profileMode === 'persistent' && typeof readPreviousEndpoint === 'function') {
      record.previousBrowserPath = TEXT(await readPreviousEndpoint(plan.profileDir));
    }
    let child = null;
    try {
      child = await Promise.resolve(spawnImpl(plan.spawn.file, plan.spawn.args, {
        shell: false,
        windowsHide: true,
        detached: false,
        stdio: 'ignore',
      }));
    } catch (error) {
      return failedStart(record, 'SPAWN_THREW', `spawn 抛错：${TEXT(error?.message ?? error)}`);
    }
    if (child === null || typeof child !== 'object') {
      return failedStart(record, 'NO_CHILD', 'spawn 没有返回进程对象：没有进程就没有实例。');
    }
    record.child = child;
    const pid = Number(child.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return failedStart(record, 'NO_PID', '进程对象没有可用的 pid：没有 pid 就没有身份，这次启动不能算成功。');
    }
    record.pid = pid;
    record.launchedAt = now();
    note(record, 'spawn', `pid ${pid}：参数数组、shell:false、windowsHide:true`);

    // 关闭先到、进程后到：这个进程是我们创建的，属于我们，直接结束，别让它活过这次 close。
    if (record.abandonLaunch === true || record.state === 'closing' || record.state === 'closed') {
      let killed = false;
      try { killed = killImpl(pid, child) !== false; } catch { killed = false; }
      record.abandonLaunch = true;
      note(record, 'abandon', `关闭先到：后到的 pid ${pid} 已${killed ? '' : '未'}能结束`);
      return failedStart(record, 'CLOSED_DURING_START', `关闭在这次启动返回进程之前开始：pid ${pid} 被立刻结束（${killed ? '已发出终止' : '终止未生效，需要查进程'}），不返回可用实例。`);
    }

    const identity = identityOf(await safeReadIdentity(pid));
    if (identity !== null) {
      record.processIdentity = identity;
      note(record, 'identity', `pid ${pid} 的创建身份已记录（${identity.source}）`);
    } else {
      note(record, 'identity', '启动瞬间读不到进程创建身份：awaitReady 会再读；读不到就永远不 ready。');
    }
    return {
      ok: true,
      code: 'HEADLESS_OK',
      reasonCode: '',
      rejectReason: '',
      instanceId: record.instanceId,
      record: describeRecord(record),
      plan: {
        argv: [...plan.argv],
        profileDir: plan.profileDir,
        profileMode: plan.profileMode,
        endpointExpectation: { ...plan.endpointExpectation },
      },
    };
  }

  /* ---------------------------------------------------------------- 就绪 --- */

  const readyNo = (code, reasonCode, rejectReason, record, evidence = null) => ({
    ok: false,
    code,
    reasonCode,
    rejectReason,
    record: describeRecord(record),
    evidence,
  });

  /**
   * 三件证据齐全才 ready。
   *
   * 每轮都重新看：进程是否还在 → 进程创建身份是否还是同一个 → 端点读到了没有 →
   * CDP 是否回包且报的是同一个浏览器 → 首个自有页面是否真的读回来了。轮询期间被
   * `close` / `invalidateGeneration` 推进的状态会被如实反映，`ready` 不会再成立。
   */
  async function awaitReady({ instanceId, timeoutMs } = {}) {
    const record = instances.get(TEXT(instanceId));
    if (record === undefined) {
      return {
        ok: false,
        code: 'HEADLESS_NOT_READY',
        reasonCode: 'UNKNOWN_INSTANCE',
        rejectReason: '实例表里没有这个 instanceId：不从别的记录、全局端点或进程名猜一个实例出来。',
        record: null,
        evidence: { missing: ['instance'] },
      };
    }
    if (record.state === 'ready') {
      return {
        ok: true,
        code: 'HEADLESS_READY',
        reasonCode: 'ALREADY_READY',
        rejectReason: '',
        record: describeRecord(record),
        evidence: record.evidence === null ? null : { ...record.evidence },
      };
    }
    if (record.state === 'closed') {
      return readyNo('HEADLESS_EXITED', 'CLOSED', '实例已经关闭（退出已证实）：关闭的实例不会重新 ready。', record);
    }
    if (record.state === 'closing') {
      return readyNo('HEADLESS_NOT_READY', 'CLOSING', '实例正在关闭：等待期间被标记 closing，ready 不能再成立（状态机单调）。', record);
    }
    if (record.state === 'unknown') {
      return readyNo('HEADLESS_NOT_READY', 'CLOSE_UNKNOWN', '上一次关闭没能证明进程的结局：这条实例不能用来执行。', record);
    }
    if (record.state === 'failed') {
      return readyNo('HEADLESS_NOT_READY', record.failure?.code ?? 'FAILED', `这条实例已经失败（${record.failure?.code ?? 'FAILED'}）：${record.failure?.reason ?? ''}`, record);
    }

    const budget = positive(timeoutMs, caps.readyTimeoutMs);
    const pollMs = caps.pollMs;
    const attemptsCap = Math.ceil(budget / pollMs) + 2;
    const startedAt = now();
    const everMissing = new Set();
    let attempt = 0;
    let evidence = null;

    for (;;) {
      attempt += 1;

      // 轮询期间的状态推进先看一眼：关闭 / 失效 / 失败都不允许再落到 ready。
      if (record.state === 'closing') {
        return readyNo('HEADLESS_NOT_READY', 'CLOSING', '等待就绪期间实例被标记 closing：不再判定 ready。', record, evidence);
      }
      if (record.state === 'closed') {
        return readyNo('HEADLESS_EXITED', 'CLOSED', '等待就绪期间实例已关闭。', record, evidence);
      }
      if (record.state === 'unknown') {
        return readyNo('HEADLESS_NOT_READY', 'CLOSE_UNKNOWN', '等待就绪期间关闭没能证明进程结局。', record, evidence);
      }
      if (record.state === 'failed') {
        return readyNo('HEADLESS_NOT_READY', record.failure?.code ?? 'FAILED', `等待就绪期间实例失败：${record.failure?.reason ?? ''}`, record, evidence);
      }
      if (hasExited(record)) {
        record.failure = { code: 'PROCESS_EXITED', reason: `进程 ${record.pid} 在就绪前退出（exitCode ${record.child?.exitCode ?? 'null'}）：没有进程就没有可用的页面。`, at: now() };
        setState(record, 'failed', { code: 'PROCESS_EXITED', note: record.failure.reason });
        return readyNo('HEADLESS_EXITED', 'PROCESS_EXITED', record.failure.reason, record, evidence);
      }

      // 证据一：进程创建身份。只有 pid 不算身份——要么启动时记下了，要么现在读得到并核对一致。
      const live = identityOf(await safeReadIdentity(record.pid));
      if (live !== null && record.processIdentity === null) {
        record.processIdentity = live;
        note(record, 'identity', `pid ${record.pid} 的创建身份在就绪确认时记下（${live.source}）`);
      }
      let identityProven = false;
      if (live !== null && record.processIdentity !== null) {
        const verdict = compareIdentities(record.processIdentity, live);
        if (verdict.same !== true) {
          const reason = `现场进程与记录不是同一个（${verdict.code}；差异：${verdict.differences.join(', ')}）：这个端点不能当成自己的实例。`;
          record.failure = { code: 'IDENTITY_MISMATCH', reason, at: now() };
          setState(record, 'failed', { code: 'IDENTITY_MISMATCH', note: reason });
          return {
            ok: false,
            code: 'HEADLESS_IDENTITY_MISMATCH',
            reasonCode: verdict.code,
            rejectReason: reason,
            record: describeRecord(record),
            evidence: {
              attempts: attempt,
              recorded: record.processIdentity === null ? null : { ...record.processIdentity },
              live: { ...live },
              differences: verdict.differences,
            },
          };
        }
        identityProven = true;
      }

      // 证据二：端点。DevToolsActivePort 里还没写出来就是还没有；写出来了也要 CDP 真的回包。
      let endpoint = '';
      let endpointToken = '';
      try {
        const reply = await Promise.resolve(endpointImpl({
          profileDir: record.profileDir, timeoutMs: Math.min(pollMs * 4, budget),
          ...(record.previousBrowserPath ? {previousBrowserPath:record.previousBrowserPath} : {}),
        }));
        endpoint = TEXT(reply?.endpoint ?? (typeof reply === 'string' ? reply : '')).trim();
        endpointToken = browserTokenOf(reply?.browserPath);
      } catch {
        endpoint = '';
      }
      if (endpoint !== '' && endpointToken !== '') {
        if (record.browserToken === '') {
          record.browserToken = endpointToken;
        } else if (record.browserToken !== endpointToken) {
          const reason = `profile 里的浏览器令牌从 ${record.browserToken} 换成了 ${endpointToken}：这是另一次启动写下的端点，不是这一条实例的。`;
          record.failure = { code: 'IDENTITY_MISMATCH', reason, at: now() };
          setState(record, 'failed', { code: 'IDENTITY_MISMATCH', note: reason });
          return {
            ok: false,
            code: 'HEADLESS_IDENTITY_MISMATCH',
            reasonCode: 'BROWSER_REPLACED',
            rejectReason: reason,
            record: describeRecord(record),
            evidence: { attempts: attempt, endpoint, recordedToken: record.browserToken, liveToken: endpointToken },
          };
        }
      }

      let cdp = null;
      let cdpOk = false;
      let page = null;
      if (endpoint !== '') {
        try {
          cdp = await Promise.resolve(probeImpl(endpoint, Math.min(pollMs * 4, budget), {
            pid: record.pid, browserToken: record.browserToken, child: record.child,
          }));
        } catch (error) {
          cdp = { ok: false, error: TEXT(error?.message ?? error) };
        }
        cdpOk = cdp !== null && typeof cdp === 'object' && cdp.ok === true;
        if (cdpOk) {
          const probeToken = browserTokenOf(cdp.browser);
          if (probeToken !== '' && record.browserToken !== '' && probeToken !== record.browserToken) {
            const reason = `CDP 端点报的是 ${probeToken}，记录里是 ${record.browserToken}：同一条端口后面换了浏览器，不能当成自己的。`;
            record.failure = { code: 'IDENTITY_MISMATCH', reason, at: now() };
            setState(record, 'failed', { code: 'IDENTITY_MISMATCH', note: reason });
            return {
              ok: false,
              code: 'HEADLESS_IDENTITY_MISMATCH',
              reasonCode: 'BROWSER_REPLACED',
              rejectReason: reason,
              record: describeRecord(record),
              evidence: { attempts: attempt, endpoint, recordedToken: record.browserToken, liveToken: probeToken },
            };
          }
          page = firstOwnPage(cdp.targets, cdp.page);
        }
      }

      // 证据三：首个自有页面。清单按"缺哪一件"排，回执里直接能读出来。
      const missing = [];
      if (identityProven !== true) missing.push('processIdentity');
      if (endpoint === '') missing.push('endpoint');
      else if (cdpOk !== true) missing.push('cdp');
      if (cdpOk === true && (page === null || page.ok !== true)) missing.push('firstOwnPage');
      for (const one of missing) everMissing.add(one);

      evidence = {
        attempts: attempt,
        waitedMs: now() - startedAt,
        budgetMs: budget,
        pid: record.pid,
        processIdentity: record.processIdentity === null ? null : { ...record.processIdentity },
        identityProven,
        endpoint,
        cdp: cdpOk ? { ok: true, browser: TEXT(cdp.browser), targetCount: Array.isArray(cdp.targets) ? cdp.targets.length : 0 } : { ok: false, error: TEXT(cdp?.error) },
        page: page === null ? null : { ok: page.ok === true, reason: page.reason, target: page.target, read: page.page },
        missing,
      };

      if (missing.length === 0) {
        record.endpoint = endpoint;
        record.page = page.target === null ? null : { ...page.target, ...(page.page === null ? {} : { readUrl: page.page.url }) };
        record.readyAt = now();
        record.dispatchOpen = true;
        record.evidence = { ...evidence, verifiedAt: record.readyAt };
        setState(record, 'ready', { note: '进程创建身份 + CDP 可连 + 首个自有页面可读，三件齐全' });
        return {
          ok: true,
          code: 'HEADLESS_READY',
          reasonCode: '',
          rejectReason: '',
          record: describeRecord(record),
          evidence: { ...record.evidence },
        };
      }

      if (now() - startedAt >= budget || attempt >= attemptsCap) {
        const reason = `等待 ${Math.round(budget)}ms 仍未就绪（缺：${missing.join(', ')}）：端口能连不等于 ready，缺的证据不补上就不记 ready。`;
        record.failure = { code: 'READY_TIMEOUT', reason, missing, at: now() };
        setState(record, 'failed', { code: 'READY_TIMEOUT', note: reason });
        return {
          ok: false,
          code: 'HEADLESS_NOT_READY',
          reasonCode: 'READY_TIMEOUT',
          rejectReason: reason,
          record: describeRecord(record),
          evidence: { ...evidence, missing: [...missing], missingAny: [...everMissing] },
        };
      }
      await Promise.resolve(sleep(pollMs)).catch(() => {});
    }
  }

  /* ---------------------------------------------------------------- 关闭 --- */

  /** 身份证明：只有"启动时记下的身份"与"现在读到的身份"一致，才算这是我们的进程。 */
  function proveOwnership(record, live) {
    if (!(Number(record.pid) > 0)) {
      return { owned: false, code: 'NO_PID', reason: '记录里没有进程号：说不清是哪个进程，就不结束任何进程。' };
    }
    if (record.processIdentity === null) {
      return {
        owned: false,
        code: 'NO_RECORDED_IDENTITY',
        reason: '启动时没有拿到进程创建身份（没有注入 readIdentity，或当时读不到）：现在无法证明这个 pid 还是我们启动的那个进程。',
      };
    }
    if (live === null) {
      return {
        owned: false,
        code: 'PROCESS_NOT_VISIBLE',
        reason: `现在读不到 pid ${record.pid} 的创建身份（可能已退出或不可读）：没有证据就不结束进程。`,
      };
    }
    const verdict = compareIdentities(record.processIdentity, live);
    if (verdict.same !== true) {
      return {
        owned: false,
        code: verdict.code,
        reason: `现场进程与记录不是同一个（${verdict.code}；差异：${verdict.differences.join(', ')}）：pid 被复用或被替换，不能动它。`,
      };
    }
    return { owned: true, code: 'OK', reason: '' };
  }

  function finishClosed(record, detail) {
    record.dispatchOpen = false;
    record.close = detail;
    record.closedAt = now();
    record.keepRecord = false;
    record.pendingCleanup = null;
    setState(record, 'closed', { note: detail.note ?? '' });
    let tempRemoved = false;
    if (record.profileMode === 'persistent') {
      note(record, 'profile:kept', `persistent profile ${record.profileDir} 永不删除（下次续用登录态）`);
    } else if (removeImpl === null) {
      note(record, 'profile:pending', `没有注入 removeDir：临时目录 ${record.profileDir} 留到 recycle`);
      record.tempDirPending = true;
    } else {
      try {
        removeImpl(record.profileDir);
        tempRemoved = true;
        record.tempRemoved = true;
        note(record, 'profile:removed', `临时目录 ${record.profileDir} 已回收`);
      } catch (error) {
        record.tempDirPending = true;
        note(record, 'profile:pending', `临时目录 ${record.profileDir} 删不掉（${TEXT(error?.message ?? error)}），留待 recycle`);
      }
    }
    return {
      ok: true,
      code: 'HEADLESS_CLOSED',
      reasonCode: '',
      rejectReason: '',
      closed: true,
      tempRemoved,
      keepRecord: false,
      record: describeRecord(record),
    };
  }

  function finishUnknown(record, proof, detail) {
    record.dispatchOpen = false;
    record.keepRecord = true;
    record.close = detail;
    record.pendingCleanup = {
      at: now(),
      instanceId: record.instanceId,
      pid: record.pid,
      processIdentity: record.processIdentity === null ? null : { ...record.processIdentity },
      profileDir: record.profileDir,
      profileMode: record.profileMode,
      code: proof.code,
      reason: proof.reason,
      needs: '确认进程是否还在（按 pid + 创建身份核对，不按进程名），再决定 terminate / recycle',
    };
    setState(record, 'unknown', { code: proof.code, note: proof.reason });
    note(record, 'cleanup:pending', `待清理：pid ${record.pid}、目录 ${record.profileDir}（${proof.code}）`);
    return {
      ok: false,
      code: 'HEADLESS_CLOSE_UNKNOWN',
      reasonCode: proof.code,
      rejectReason: proof.reason,
      closed: false,
      tempRemoved: false,
      keepRecord: true,
      record: describeRecord(record),
      pendingCleanup: { ...record.pendingCleanup },
    };
  }

  /**
   * 关闭一条实例：先停新派发 → `Browser.close` → 等退出 → 断连 → 删记录 → 回收临时目录。
   *
   * 回包丢失时**先查进程**：能证明是自己的就终止并等退出（记 `closed`）；证明不了就
   * `HEADLESS_CLOSE_UNKNOWN` + `keepRecord:true` + 一条待清理证据。**不按进程名回收。**
   */
  function close({ instanceId, reason = '', sendBrowserClose, waitExit, sessionId, force = false } = {}) {
    const id = TEXT(instanceId);
    const record = instances.get(id);
    if (record === undefined) {
      return Promise.resolve({
        ok: false,
        code: 'HEADLESS_UNKNOWN',
        reasonCode: 'UNKNOWN_INSTANCE',
        rejectReason: '实例表里没有这个 instanceId：关闭只对自己登记过的进程生效，不按进程名回收。',
        closed: false,
        tempRemoved: false,
        keepRecord: false,
        record: null,
      });
    }
    if (TEXT(sessionId).trim() !== '' && TEXT(sessionId).trim() !== record.sessionId) {
      return Promise.resolve({
        ok: false,
        code: 'HEADLESS_NOT_OWNER',
        reasonCode: 'FOREIGN_SESSION',
        rejectReason: `这条实例属于会话 ${record.sessionId}，不是 ${TEXT(sessionId).trim()}：所有权决定谁可以清理。`,
        closed: false,
        tempRemoved: false,
        keepRecord: true,
        record: describeRecord(record),
      });
    }
    if (record.state === 'closed') {
      return Promise.resolve({
        ok: true,
        code: 'HEADLESS_CLOSED',
        reasonCode: 'ALREADY_CLOSED',
        rejectReason: '',
        closed: true,
        tempRemoved: record.tempRemoved === true,
        keepRecord: false,
        record: describeRecord(record),
      });
    }
    const inFlight = closes.get(id);
    if (inFlight !== undefined) return inFlight;
    const job = runClose(record, { reason, sendBrowserClose, waitExit, force: force === true })
      .catch((error) => {
        const proof = { code: 'CLOSE_THREW', reason: `关闭过程抛错：${TEXT(error?.message ?? error)}；进程结局未知。` };
        return finishUnknown(record, proof, { how: 'error', error: TEXT(error?.message ?? error) });
      });
    closes.set(id, job);
    const settle = () => { if (closes.get(id) === job) closes.delete(id); };
    job.then(settle, settle);
    return job;
  }

  async function runClose(record, { reason, sendBrowserClose, waitExit, force = false }) {
    const closer = typeof waitExit === 'function' ? waitExit : exitWaiter;
    record.closeReason = TEXT(reason);
    if (record.state !== 'closing') {
      record.closingAt = now();
      record.dispatchOpen = false;
      setState(record, 'closing', { note: '先停新派发，再向自有实例发 Browser.close' });
    }

    // 进程还没出现（启动还在路上，或根本没起）：没有任何进程可结束，也不去猜一个。
    if (record.child === null && !(Number(record.pid) > 0)) {
      record.abandonLaunch = true;
      note(record, 'close', '关闭时还没有进程：后到进程由 launch 立即结束（CLOSED_DURING_START）');
      return finishClosed(record, {
        how: 'no-process',
        note: '关闭到达时这条实例还没有进程（启动未返回或已失败）；不结束任何进程，也不按名字去找',
        abandonedLaunch: true,
      });
    }
    if (hasExited(record)) {
      return finishClosed(record, {
        how: 'already-exited',
        sentBrowserClose: false,
        replyOk: false,
        waitResult: 'exited',
        note: '关闭到达时进程已退出：退出已证实，记 closed',
      });
    }

    // 1) 向自有实例发 Browser.close。只有证明过端点才发：没有端点就没有关闭通道。
    const sender = typeof sendBrowserClose === 'function' ? sendBrowserClose : closeChannel;
    let sent = false;
    let reply = null;
    let replyOk = false;
    if (record.endpoint !== '') {
      sent = true;
      note(record, 'close', `向 ${record.endpoint} 发 Browser.close`);
      try {
        reply = await Promise.resolve(sender(record.endpoint, describeRecord(record)));
        replyOk = reply === true || (reply !== null && typeof reply === 'object' && reply.ok === true);
      } catch (error) {
        reply = { ok: false, error: TEXT(error?.message ?? error) };
        replyOk = false;
      }
    } else {
      note(record, 'close', '这条实例从未证明过端点：没有可发的 Browser.close，直接查进程');
    }

    // 2) 等退出。`exited` 是**结果**，不是"等够了"。
    const waiter = closer;
    const waitBudget = force ? Math.min(caps.closeTimeoutMs, 1500) : caps.closeTimeoutMs;
    let how = 'absent';
    if (hasExited(record)) {
      how = 'exited';
    } else if (typeof waiter === 'function') {
      try {
        how = await Promise.resolve(waiter(record.child, waitBudget));
      } catch {
        how = 'error';
      }
    }
    if (how === 'exited' || hasExited(record)) {
      return finishClosed(record, {
        how: 'browser-exit',
        sentBrowserClose: sent,
        replyOk,
        waitResult: how,
        note: '实例自己退出了：退出已证实，记 closed',
      });
    }

    // 3) 回包丢失 / 等不到退出：**先查进程**。
    const live = identityOf(await safeReadIdentity(record.pid));
    if (hasExited(record)) {
      return finishClosed(record, {
        how: 'browser-exit',
        sentBrowserClose: sent,
        replyOk,
        waitResult: 'exited',
        note: '核验进程身份期间实例已退出：退出已证实，记 closed',
      });
    }
    const proof = proveOwnership(record, live);
    record.close = {
      how: 'reply-lost',
      sentBrowserClose: sent,
      replyOk,
      waitResult: how,
      reply: reply !== null && typeof reply === 'object' && reply.error !== undefined ? { error: TEXT(reply.error) } : null,
      ownership: proof.code,
      waitMs: waitBudget,
    };
    if (proof.owned !== true) return finishUnknown(record, proof, { ...record.close });

    // 4) 能证明是自己的：终止并等退出。
    let terminated = false;
    try { terminated = killImpl(record.pid, record.child) !== false; } catch { terminated = false; }
    note(record, 'close', `已证明归属：对 pid ${record.pid} 发出终止（${terminated ? '已发出' : '未生效'}）`);
    let after = 'absent';
    if (typeof waiter === 'function') {
      try {
        after = await Promise.resolve(waiter(record.child, caps.exitTimeoutMs));
      } catch {
        after = 'error';
      }
    }
    if (after === 'exited' || hasExited(record)) {
      return finishClosed(record, {
        how: 'terminated',
        sentBrowserClose: sent,
        replyOk,
        waitResult: after,
        ownership: proof.code,
        note: '回包丢失但进程身份可核：终止后退出已证实，记 closed',
      });
    }
    return finishUnknown(record, {
      code: 'TERMINATE_TIMEOUT',
      reason: `已对 pid ${record.pid} 发出终止，但 ${caps.exitTimeoutMs}ms 内没有确认退出（等待结果 ${after}）：进程结局未知，留待人工。`,
    }, { ...record.close, how: 'terminate-timeout', waitResult: after, ownership: proof.code });
  }

  /* -------------------------------------------------------------- 端点 --- */

  function resolveAgainst({ sessionId, generation, mode, liveProcess = null, liveBrowserPath = '', reachable = null } = {}) {
    const owner = TEXT(sessionId).trim();
    const gen = Number(generation);
    const asked = TEXT(mode).trim() || 'web-background';
    const all = [...instances.values()];
    const own = all.filter((one) => one.sessionId === owner && Number(one.generation) === gen && one.mode === asked);
    // 关闭过的记录不能把同一代里还活着的实例顶掉；但一条都没有时仍然交全表，让判定方说清为什么。
    const candidates = own.filter((one) => one.state !== 'closed');
    return resolveStrictEndpoint({
      sessionId,
      generation,
      mode: asked,
      records: candidates.length > 0 ? candidates : (own.length > 0 ? own : all),
      liveProcess,
      liveBrowserPath,
      reachable,
    });
  }

  /**
   * 严格端点：只认**本会话 + 本模式 + 本代次 + ready** 的实例。
   * 缺就是 null——不回退全局端点、环境变量或别的会话的记录。
   *
   * @returns `{ endpoint, instanceId, record } | null`。
   */
  function strictEndpoint({ sessionId, generation, mode = 'web-background', liveProcess = null, liveBrowserPath = '', reachable = null } = {}) {
    const resolved = resolveAgainst({ sessionId, generation, mode, liveProcess, liveBrowserPath, reachable });
    if (resolved.ok !== true) return null;
    return {
      endpoint: resolved.endpoint,
      instanceId: TEXT(resolved.record?.instanceId),
      record: describeRecord(resolved.record),
    };
  }

  /** 同一判定的**带原因**版本，给回执用：为什么没端点，一次说清。 */
  function explainStrictEndpoint(input = {}) {
    const resolved = resolveAgainst(input);
    return {
      ok: resolved.ok === true,
      code: resolved.code,
      rejectReason: resolved.rejectReason,
      endpoint: resolved.ok === true ? resolved.endpoint : '',
      instanceId: resolved.ok === true ? TEXT(resolved.record?.instanceId) : '',
      record: resolved.record === null || resolved.record === undefined ? null : describeRecord(resolved.record),
    };
  }

  /* ---------------------------------------------------------- 代次 / 回收 --- */

  /**
   * 代次变化：把该会话的实例标成 stale（旧引用失效、停止新派发），**不替用户关进程**。
   * 进程留在原地，由用户（或 `close`）决定什么时候结束。
   */
  function invalidateGeneration({ sessionId } = {}) {
    const owner = TEXT(sessionId).trim();
    if (owner === '') {
      return { ok: false, marked: 0, instanceIds: [], rejectReason: '代次失效需要一个归属会话：没有会话就不知道要作废谁的实例。' };
    }
    const marked = [];
    for (const record of instances.values()) {
      if (record.sessionId !== owner) continue;
      if (record.state === 'closed') continue;
      if (record.stale === true) continue;
      record.stale = true;
      record.staleAt = now();
      record.dispatchOpen = false;
      note(record, 'stale', '代次失效：旧引用与旧端点作废；进程不替用户关');
      marked.push(record.instanceId);
    }
    return {
      ok: true,
      marked: marked.length,
      instanceIds: marked,
      note: '只把实例标成 stale：进程留给 close / recycle，不替用户结束它自己的浏览器。',
    };
  }

  /**
   * 宿主重启后的清理：本任务的临时目录回收，`persistent` 保留；身份不明的记录留待人工。
   *
   * 分类口径写在这里，测试与回执都按它：
   *   - `removed`：临时目录被删掉并释放了记录（`closed`，或 `failed` 且从未拿到 pid）；
   *   - `kept`：释放了记录但目录留着（`persistent`；临时目录删不掉）；
   *   - `unknown`：记录留着并写明待清理（`unknown` / `closing` / 有 pid 的 `failed` / keepRecord）。
   */
  function recycle({} = {}) {
    const report = { removed: 0, kept: 0, unknown: 0, dirsRemoved: [] };
    for (const record of [...instances.values()]) {
      const removableDir = record.profileMode === 'temporary';
      const settled = record.state === 'closed' || (record.state === 'failed' && !(Number(record.pid) > 0));
      if (settled === true) {
        if (removableDir !== true) {
          report.kept += 1;
          note(record, 'recycle', `persistent profile ${record.profileDir} 保留`);
          forget(record);
          continue;
        }
        if (removeImpl === null) {
          report.kept += 1;
          record.tempDirPending = true;
          note(record, 'recycle', `没有注入 removeDir：${record.profileDir} 留待人工`);
          continue;
        }
        try {
          removeImpl(record.profileDir);
          report.removed += 1;
          report.dirsRemoved.push(record.profileDir);
          forget(record);
        } catch (error) {
          report.kept += 1;
          record.tempDirPending = true;
          note(record, 'recycle', `临时目录 ${record.profileDir} 删不掉：${TEXT(error?.message ?? error)}`);
        }
        continue;
      }
      if (record.state === 'unknown' || record.keepRecord === true || record.state === 'closing'
        || (record.state === 'failed' && Number(record.pid) > 0)) {
        report.unknown += 1;
        if (record.pendingCleanup === null) {
          record.pendingCleanup = {
            at: now(),
            instanceId: record.instanceId,
            pid: record.pid,
            profileDir: record.profileDir,
            profileMode: record.profileMode,
            code: 'UNRESOLVED',
            reason: `状态 ${record.state} 没有定论：进程可能还在，目录不能先删。`,
            needs: '按 pid + 创建身份核对后再 terminate / recycle',
          };
        }
        note(record, 'recycle', `留待人工：pid ${record.pid}、目录 ${record.profileDir}`);
        continue;
      }
      // starting / ready：还在活动。宿主重启之后没人能证明它已退出，所以只报"保留"。
      report.kept += 1;
      note(record, 'recycle', `仍处于 ${record.state}：保留记录，不删目录`);
    }
    return report;
  }

  /* ---------------------------------------------------------------- 索引 --- */

  function get(instanceId) {
    return describeRecord(instances.get(TEXT(instanceId)));
  }

  function snapshot() {
    const counts = { starting: 0, ready: 0, closing: 0, closed: 0, failed: 0, unknown: 0 };
    const rows = [];
    for (const record of instances.values()) {
      rows.push(describeRecord(record));
      if (counts[record.state] !== undefined) counts[record.state] += 1;
    }
    return { instances: rows, counts };
  }

  return {
    start,
    awaitReady,
    close,
    strictEndpoint,
    explainStrictEndpoint,
    invalidateGeneration,
    recycle,
    snapshot,
    get,
  };
}
