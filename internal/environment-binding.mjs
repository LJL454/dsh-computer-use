/**
 * 隔离环境绑定（后台操作方案 · 第二阶段「独立应用在隔离桌面执行」的绑定记账层）。
 *
 * 这一层只回答三个问题，而且宁可拒绝也不猜：
 *
 *   1. **这个任务有没有一个已验证的来宾环境？** 没有 → `ENV_UNSUPPORTED` + 具体缺什么。
 *      主桌面不是"后台环境"，所以这里没有回退分支可写——回退不是被禁止，而是根本不存在。
 *   2. **现在还能不能用它？** `resolve` 按「别人的 → 旧的 → 断的 → 关掉的」逐层判，
 *      `ENV_NOT_OWNER` / `ENV_STALE_GENERATION` / `ENV_DISCONNECTED` / `ENV_CLOSED` 各有自己的码，
 *      调用方不必从一句话里猜原因。
 *   3. **关得掉吗？** 有未保存内容 → `ENV_KEPT_OPEN`：应用不关，任务状态与恢复入口留在
 *      `environmentId` 上，可读可恢复，但不再放行新写入。
 *
 * 两条硬边界：
 *
 *   * **身份来自宿主，不来自用户参数。** Windows 会话 id / VM 标识由调用方从可信上下文传入；
 *     本模块不做来源判断（`app-session.mjs` 负责拒绝用户指定会话或远端地址的字段），
 *     也不把 OS 会话 id 当作可操作句柄——对外只有不透明的 `environmentId`。
 *   * **连接健康 ≠ 动作结果已确认。** 两件事分别记账（`connection` 与 `outcome`），
 *     `facts` 里两条线各自可读；已发送且结果未知的动作只读回，不重发。
 *
 * 本模块**不**启动子会话、**不**连 VM、**不**碰 HWND/帧。那些是 native 侧的事；
 * 这一层保证的是"做不到时说得清楚、不假装"。
 */
import { sessionKey } from './sessions.mjs';

/** 后端只允许这两个。主桌面不是"后台环境"，`desktop` 在这里不是合法值。 */
export const ENV_BACKENDS = Object.freeze(['child-session', 'vm', 'private-desktop', 'native-sidebar']);

/** 能力项。`stepGate` 不在这里，因为它在桌面 v5 上恒为 false，不是一个可申请的能力。 */
export const ENV_CAPABILITY_NAMES = Object.freeze(['read', 'write', 'capture', 'clipboard', 'file']);

/** 连接状态三态。 */
export const ENV_CONNECTION_STATES = Object.freeze(['connected', 'lost', 'reconnecting']);

/** 绑定状态：开着 / 因未保存内容保留 / 已关闭。 */
export const ENV_STATUSES = Object.freeze(['open', 'kept-open', 'closed']);

/** 动作结果四态，与连接状态**正交**。 */
export const ENV_OUTCOMES = Object.freeze(['none', 'confirmed', 'unknown', 'failed']);

/** 本模块会出现的全部码。 */
export const ENV_CODES = Object.freeze([
  'ENV_OK',
  'ENV_BAD_REQUEST',
  'ENV_UNSUPPORTED',
  'ENV_NOT_VERIFIED',
  'ENV_BUSY',
  'ENV_UNKNOWN',
  'ENV_NOT_OWNER',
  'ENV_STALE_GENERATION',
  'ENV_DISCONNECTED',
  'ENV_CLOSED',
  'ENV_KEPT_OPEN',
]);

const BACKEND_LABELS = Object.freeze({
  'native-sidebar': '本机 DSH 侧栏中的原生窗口',
  'private-desktop': '同一登录会话的独立桌面',
  'child-session': 'Windows 子会话',
  vm: '已配置的 Windows 虚拟机',
});

/** 桌面 v5 的能力表事实：stepGate 恒为 false，任何传入的 true 都被忽略（不是被拒绝，是不存在）。 */
export const STEP_GATE_NOTE = '桌面 v5 的能力表 stepGate 恒为 false：原生 worker 无法在每一步复核环境绑定与取消，严格后台批次首版只下发可独立确认的一步，下一步重新检查后再发';

/** 各后端"要满足什么才算验证通过"——拒绝时原样交回去，让人知道差哪一步。 */
const BACKEND_REQUIREMENTS = Object.freeze({
  'native-sidebar': Object.freeze(['核对插件独立启动的本机进程及其窗口，人工接管时绑定当前 DSH 侧栏']),
  'private-desktop': Object.freeze(['由插件创建独立桌面，核对原版应用进程和该桌面上的窗口']),
  'child-session': Object.freeze([
    '目标机记录 Windows 构建与 SKU、账号与登录方式、Child Sessions 启用状态、远程桌面策略与允许的安装权限',
    '用 WTSGetChildSessionId 确认实际子会话，并由宿主把该会话 id 注入本层（用户参数不能指定）',
    '来宾连接辅助程序与代理握手通过：本机 IPC 校验对端 PID、实际会话与已安装二进制的关系，失配时不接收写任务',
    '目标应用在该子会话内可捕获、可输入，且保存产物能被宿主取回并校验摘要',
  ]),
  vm: Object.freeze([
    '已配置且经授权的 Windows VM，明确由谁提供与维护、使用的虚拟化平台',
    '已认证的宿客通道（不把来宾路径直接交给宿主读取，图像与文件由通道传回）',
    '来宾 worker 可在该 VM 内启动并管理 stdio、取消标记、持键记录与释放',
    '断连检测、文件交接目录与停止隔离在该 VM 上实测通过',
  ]),
});

const iso = (ms) => (Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 默认的不透明环境 id：不含会话 id、不含 OS 会话号，序号 + 随机后缀。 */
function defaultNewId(sequence) {
  const seq = Number(sequence ?? 0).toString(36).padStart(3, '0');
  return `env_${seq}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 归一化调用方给的来宾身份。
 *
 * `identity` 由调用方（宿主）从可信上下文构造，本模块只校验形状：
 * 拿不到确定的身份就拒绝，绝不"先用主桌面顶一下"。
 */
function normalizeIdentity(backend, identity) {
  const source = identity !== null && typeof identity === 'object' ? identity : {};
  if (backend === 'native-sidebar') {
    if (source.desktopName !== 'Default' || !Number.isInteger(source.pid) || source.pid <= 0 ||
        !Number.isInteger(source.sessionId) || source.sessionId <= 0) return { ok: false, code: 'ENV_BAD_REQUEST', reason: '缺少侧栏应用的窗口进程身份' };
    return { ok: true, identity: { kind: backend, key: 'sidebar:' + source.sessionId + ':' + source.pid, label: '本机应用窗口', sessionId: source.sessionId, pid: source.pid } };
  }
  if (backend === 'private-desktop') {
    if (!/^DSH-App-[a-f0-9]{32}$/.test(source.desktopName) || !Number.isInteger(source.pid) || source.pid < 1 ||
        !Number.isInteger(source.sessionId) || source.sessionId < 1) return { ok: false, code: 'ENV_BAD_REQUEST', reason: '缺少独立桌面或应用窗口身份' };
    return { ok: true, identity: { kind: 'private-desktop', key: source.desktopName, label: '独立应用桌面', sessionId: source.sessionId, pid: source.pid } };
  }
  if (backend === 'child-session') {
    const raw = source.sessionId ?? source.windowsSessionId ?? source.id;
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      return {
        ok: false,
        code: 'ENV_BAD_REQUEST',
        reason: 'child-session 需要调用方提供的 Windows 会话 id（identity.sessionId，通常来自 WTSGetChildSessionId）；用户参数不能决定它，本层也不会猜',
      };
    }
    const parent = Number(source.parentSession);
    return {
      ok: true,
      identity: {
        kind: 'windows-session',
        connectionId: typeof source.connectionId === 'string' ? source.connectionId : null,
        key: `child-session:${id}`,
        sessionId: id,
        parentSession: Number.isInteger(parent) && parent > 0 ? parent : null,
        user: String(source.user ?? ''),
        wtsConfirmed: source.wtsConfirmed === true,
        label: `windows-session:${id}`,
      },
    };
  }
  const vmId = String(source.vmId ?? source.id ?? source.name ?? '').trim();
  if (vmId === '') {
    return {
      ok: false,
      code: 'ENV_BAD_REQUEST',
      reason: 'vm 需要调用方提供的已配置 VM 标识（identity.vmId）；用户参数不能指定任何远端地址',
    };
  }
  return {
    ok: true,
    identity: {
      kind: 'vm',
      key: `vm:${vmId.toLowerCase()}`,
      vmId,
      provider: String(source.provider ?? ''),
      channel: String(source.channel ?? ''),
      label: `vm:${vmId}`,
    },
  };
}

/**
 * 归一化申请的能力。
 *
 * 只声明"调用方已经在该环境验证过"的能力；没声明的留在 `unverified` 里逐条给原因，
 * 面板和 /state 直接照抄，不许把"没验证"写成"支持"。
 */
function normalizeCapabilities(requested) {
  const names = ENV_CAPABILITY_NAMES;
  const notes = [];
  const capabilities = { read: false, write: false, capture: false, clipboard: false, file: false, stepGate: false };
  const detail = {};
  const unverified = [];

  let wants = () => false;
  let noteOf = () => '';

  if (requested === undefined || requested === null) {
    wants = () => false;
  } else if (Array.isArray(requested)) {
    const given = requested.map((one) => String(one));
    const unknown = given.filter((one) => !names.includes(one));
    if (unknown.length > 0) {
      return { ok: false, code: 'ENV_BAD_REQUEST', reason: `不认识的能力名：${unknown.join(', ')}；只允许 ${names.join('/')}` };
    }
    wants = (name) => given.includes(name);
  } else if (typeof requested === 'object') {
    const keys = Object.keys(requested).filter((key) => key !== 'stepGate');
    const unknown = keys.filter((key) => !names.includes(key));
    if (unknown.length > 0) {
      return { ok: false, code: 'ENV_BAD_REQUEST', reason: `不认识的能力名：${unknown.join(', ')}；只允许 ${names.join('/')}` };
    }
    if (requested.stepGate === true) {
      notes.push(`capabilities.stepGate:true 被忽略——${STEP_GATE_NOTE}`);
    }
    wants = (name) => {
      const value = requested[name];
      if (value === true) return true;
      if (value !== null && typeof value === 'object') return value.verified === true || value.supported === true;
      return false;
    };
    noteOf = (name) => {
      const value = requested[name];
      return value !== null && typeof value === 'object' ? String(value.note ?? '') : '';
    };
  } else {
    return { ok: false, code: 'ENV_BAD_REQUEST', reason: 'capabilities 必须是能力名数组，或 { read, write, capture, clipboard, file } 对象' };
  }

  for (const name of names) {
    const wanted = wants(name);
    capabilities[name] = wanted;
    const note = noteOf(name);
    if (wanted) {
      detail[name] = { verified: true, note: note === '' ? '调用方声明该能力已在此环境验证' : note };
    } else {
      const why = note === '' ? '调用方没有为该环境声明这项能力（未验证的不当作可用）' : note;
      detail[name] = { verified: false, note: why };
      unverified.push({ capability: name, reason: why });
    }
  }
  return { ok: true, capabilities, detail, unverified, notes };
}

/** 一条记录的事实线：连接健康与动作结果各自独立，写权限由两者共同决定，但仍分开报告。 */
function factsFor(record) {
  const closed = record.status === 'closed';
  const keptOpen = record.status === 'kept-open';
  const connected = record.connection.state === 'connected';
  const connectionHealthy = !closed && connected;
  const outcomeConfirmed = record.outcome.status === 'confirmed';
  const actionSent = record.outcome.actionSent === true;
  const outcomeUnknown = record.outcome.status === 'unknown';
  const refsValid = record.refs !== null && record.refs.issuedGeneration === record.generation && record.status === 'open';

  let blockedBy = '';
  if (closed) blockedBy = 'ENV_CLOSED';
  else if (keptOpen) blockedBy = 'ENV_KEPT_OPEN';
  else if (!connected) blockedBy = 'ENV_DISCONNECTED';
  else if (outcomeUnknown) blockedBy = 'OUTCOME_UNKNOWN';

  return {
    /** 事实线一：连接是否健康（与动作结果无关）。 */
    connectionHealthy,
    connectionState: record.connection.state,
    /** 事实线二：动作结果是否已确认（与连接健康无关）。 */
    outcomeConfirmed,
    outcomeStatus: record.outcome.status,
    actionSent,
    refsValid,
    independent: true,
    note: '连接健康与动作结果已确认是两个独立事实：连接正常时上一步仍可能结果未知',
    writes: { allowed: blockedBy === '', blockedBy },
    replayAllowed: false,
    replayNote: '已发送且结果未知的动作只读回，不自动重发',
  };
}

function recoverableFor(record) {
  if (record.status !== 'kept-open' || record.keptOpen === null) return null;
  return {
    environmentId: record.environmentId,
    ownerSession: record.ownerSession,
    backend: record.backend,
    generation: record.generation,
    keptOpenAt: iso(record.keptOpen.at),
    taskStatePreserved: true,
    writesBlocked: true,
    resume: {
      tool: 'computer_app_session',
      op: 'state',
      environmentId: record.environmentId,
      note: '用同一 environmentId 读取任务状态；保存完成后再 close（不带 unsaved）结束绑定',
    },
    note: '有未保存内容：应用没有被关闭，任务状态与恢复入口保留在 environmentId 上',
  };
}

/**
 * 建立环境绑定表。
 *
 * @param options.now - 注入时钟（测试用）。
 * @param options.limits - `{ maxBindings, maxClosed }` 上界。
 * @param options.newId - 注入 id 生成器（默认序号 + 随机后缀，绝不编码会话 id）。
 */
export function createEnvironmentBindings({ now = Date.now, limits = {}, newId = defaultNewId } = {}) {
  const maxBindings = Math.max(1, Number(limits.maxBindings) || 32);
  const maxClosed = Math.max(0, Number(limits.maxClosed) || 8);
  /** environmentId → 记录（活表，不直接交给调用方，用 snapshot 复制）。 */
  const records = new Map();
  let sequence = 0;
  let droppedClosed = 0;

  const recordFor = (environmentId) => {
    const key = environmentId === undefined || environmentId === null ? '' : String(environmentId);
    if (key === '') return null;
    return records.get(key) ?? null;
  };

  const pruneClosed = () => {
    const closed = [...records.values()].filter((one) => one.status === 'closed').sort((left, right) => (left.closedAt ?? 0) - (right.closedAt ?? 0));
    while (closed.length > maxClosed) {
      const victim = closed.shift();
      if (victim === undefined) break;
      records.delete(victim.environmentId);
      droppedClosed += 1;
    }
  };

  /** 记录 → 可 JSON 化的快照（调用方拿到的永远是副本）。 */
  function snapshot(record) {
    if (record === null || record === undefined) return null;
    const facts = factsFor(record);
    return {
      environmentId: record.environmentId,
      ownerSession: record.ownerSession,
      generation: record.generation,
      generationAtOpen: record.generationAtOpen,
      backend: record.backend,
      backendLabel: BACKEND_LABELS[record.backend] ?? record.backend,
      identity: { ...record.identity },
      status: record.status,
      capabilities: { ...record.capabilities, stepGate: false },
      capabilityDetail: Object.fromEntries(Object.entries(record.capabilityDetail).map(([name, one]) => [name, { ...one }])),
      unverified: record.unverified.map((one) => ({ ...one })),
      stepGate: false,
      stepGateNote: STEP_GATE_NOTE,
      connection: {
        state: record.connection.state,
        since: iso(record.connection.since),
        at: iso(record.connection.at),
        transitions: record.connection.transitions,
        healthy: facts.connectionHealthy,
      },
      outcome: {
        status: record.outcome.status,
        confirmed: facts.outcomeConfirmed,
        actionSent: facts.actionSent,
        requestId: record.outcome.requestId,
        at: iso(record.outcome.at),
        lastCompletedStep: record.outcome.lastCompletedStep,
        evidence: record.outcome.evidence === null ? null : { ...record.outcome.evidence },
      },
      facts,
      refs: record.refs === null
        ? { attached: false, valid: false, issuedGeneration: null, kinds: [] }
        : { attached: true, valid: facts.refsValid, issuedGeneration: record.refs.issuedGeneration, kinds: Object.keys(record.refs.values), attachedAt: iso(record.refs.attachedAt) },
      keptOpen: record.keptOpen === null ? null : { reason: record.keptOpen.reason, at: iso(record.keptOpen.at) },
      recoverable: recoverableFor(record),
      createdAt: iso(record.createdAt),
      closedAt: iso(record.closedAt),
      closeReason: record.closeReason,
      invalidations: record.invalidations,
      requiresRefresh: record.requiresRefresh === true,
      notes: [...record.notes],
    };
  }

  const bad = (reason) => ({ ok: false, code: 'ENV_BAD_REQUEST', reason });

  /**
   * 打开一个来宾环境绑定。
   *
   * 拒绝顺序是刻意的，而且顺序本身就是语义的一部分：
   *
   *   1. **真正的调用错误**——ownerSession / backend / generation。这三项错了，补参数就能用。
   *   2. **有没有已验证的来宾路径**——最外层事实。没有就 `ENV_UNSUPPORTED` + 缺什么，
   *      **不**先抱怨 identity 缺字段：那会让人以为"补个会话 id 就能开"，而事实上这条能力不存在。
   *   3. 之后才 identity / capabilities 的归一化（参数细节），最后是占用（一次一个任务）。
   */
  function open({ ownerSession, generation, backend, identity = {}, capabilities = {}, target = null, verified, verification = null, refs = null } = {}) {
    if (ownerSession === undefined || ownerSession === null) {
      return bad('缺少 ownerSession：会话归属必须由宿主从可信上下文注入，不能由用户参数决定');
    }
    if (!ENV_BACKENDS.includes(backend)) {
      return bad(`backend 只允许 ${ENV_BACKENDS.join(' | ')}；主桌面不是后台环境，不能用它顶替`);
    }
    const gen = Number(generation);
    if (!Number.isInteger(gen) || gen < 0) return bad('generation 必须由宿主传入一个非负整数（代次变化会让旧引用失效）');

    // 显式布尔优先：`verified:false` 不能被一个过期的验证对象覆盖成 true。
    const attestationObject = verification !== null && typeof verification === 'object' ? verification : null;
    const attested = typeof verified === 'boolean' ? verified === true : attestationObject?.verified === true;
    const explicitlyNegative = (typeof verified === 'boolean' && verified === false)
      || attestationObject?.verified === false;

    if (!attested) {
      return {
        ok: false,
        code: 'ENV_UNSUPPORTED',
        backend,
        backendLabel: BACKEND_LABELS[backend],
        verifiedState: explicitlyNegative ? 'explicitly-false' : 'missing',
        reason: `没有已验证的来宾辅助程序：调用方没有把 ${backend} 标记为 verified:true，本层不启动来宾、不连 VM，也不回退主桌面`,
        requires: [...BACKEND_REQUIREMENTS[backend]],
        fallback: null,
        note: '主桌面不是后台环境：这里没有静默回退分支；这不是参数问题，补参数不会让它可用',
      };
    }

    const resolvedIdentity = normalizeIdentity(backend, identity);
    if (resolvedIdentity.ok !== true) return resolvedIdentity;

    const normalizedCaps = normalizeCapabilities(capabilities);
    if (normalizedCaps.ok !== true) return normalizedCaps;

    const occupied = [...records.values()].find((one) => one.identity.key === resolvedIdentity.identity.key && one.status !== 'closed');
    if (occupied !== undefined) {
      return {
        ok: false,
        code: 'ENV_BUSY',
        backend,
        backendLabel: BACKEND_LABELS[backend],
        reason: `${BACKEND_LABELS[backend]} 已有一个活动任务占用（同一来宾环境一次只允许一个任务）`,
        existing: { status: occupied.status, sameOwner: occupied.ownerSession === sessionKey(ownerSession), openedAt: iso(occupied.createdAt) },
      };
    }

    const live = [...records.values()].filter((one) => one.status !== 'closed');
    if (live.length >= maxBindings) {
      return { ok: false, code: 'ENV_BUSY', backend, reason: `环境绑定表已满（上限 ${maxBindings} 个活动绑定）`, existing: { status: 'limit' } };
    }

    sequence += 1;
    const at = now();
    const environmentId = String(newId(sequence));
    const record = {
      environmentId,
      ownerSession: sessionKey(ownerSession),
      generation: gen,
      generationAtOpen: gen,
      backend,
      identity: resolvedIdentity.identity,
      capabilities: normalizedCaps.capabilities,
      capabilityDetail: normalizedCaps.detail,
      unverified: normalizedCaps.unverified,
      target: target === null ? null : target,
      verification: verification === null ? null : { ...verification },
      status: 'open',
      connection: { state: 'connected', since: at, at, transitions: 0 },
      outcome: { status: 'none', actionSent: false, requestId: null, at: null, lastCompletedStep: null, evidence: null },
      refs: null,
      keptOpen: null,
      invalidations: 0,
      requiresRefresh: false,
      createdAt: at,
      closedAt: null,
      closeReason: '',
      notes: [...normalizedCaps.notes],
    };
    if (refs !== null && typeof refs === 'object') {
      record.refs = { issuedGeneration: gen, values: { ...refs }, attachedAt: at };
    }
    records.set(environmentId, record);
    return { ok: true, code: 'ENV_OK', environmentId, backend, record: snapshot(record), notes: [...record.notes] };
  }

  /**
   * 解析一个环境绑定，按「别人的 → 旧的 → 断的 → 关掉的」顺序给码。
   *
   * `generation` 省略时不做代次比较（读路径需要），但结果里 `generationChecked:false`，
   * 且 `facts.writes.allowed` 一律为 false——没核对代次就没有写权限。
   */
  function resolve({ environmentId, ownerSession, generation } = {}) {
    const record = recordFor(environmentId);
    if (record === null) {
      return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录（从未打开、已被清理，或属于另一个宿主实例）', record: null };
    }
    if (record.ownerSession !== sessionKey(ownerSession)) {
      return { ok: false, code: 'ENV_NOT_OWNER', reason: '该环境绑定属于另一个会话；来宾环境不跨会话共用', record: null };
    }
    if (record.status === 'closed') {
      return { ok: false, code: 'ENV_CLOSED', reason: '该环境绑定已关闭：旧 HWND/元素/帧/批准全部作废，需要重新 open', record: snapshot(record) };
    }

    let generationChecked = false;
    if (generation !== undefined && generation !== null) {
      generationChecked = true;
      const gen = Number(generation);
      if (!Number.isInteger(gen) || gen !== record.generation) {
        return {
          ok: false,
          code: 'ENV_STALE_GENERATION',
          reason: `代次不匹配：调用方 ${String(generation)}，绑定当前 ${record.generation}；代次变化已令旧 HWND/元素/帧/批准失效`,
          record: snapshot(record),
          generationChecked: true,
        };
      }
    }

    if (record.connection.state !== 'connected') {
      return {
        ok: false,
        code: 'ENV_DISCONNECTED',
        reason: record.connection.state === 'lost'
          ? '来宾连接已断开：停止新写入，重连后再复核目标与动作后置状态；已发送的动作只读回'
          : '来宾连接正在重连：重连完成前不派发新写入',
        reconnecting: record.connection.state === 'reconnecting',
        record: snapshot(record),
        generationChecked,
      };
    }

    const facts = factsFor(record);
    const writesAllowed = facts.writes.allowed && generationChecked;
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      generation: record.generation,
      generationChecked,
      keptOpen: record.status === 'kept-open',
      requiresRefresh: record.requiresRefresh === true,
      refsValid: facts.refsValid,
      facts: {
        ...facts,
        writes: { allowed: writesAllowed, blockedBy: generationChecked ? facts.writes.blockedBy : 'GENERATION_NOT_CHECKED' },
      },
      record: snapshot(record),
    };
  }

  /** 更新连接状态。只动连接这一条线，绝不顺手清 `outcome`。 */
  function setConnection(environmentId, { state, at } = {}) {
    const record = recordFor(environmentId);
    if (record === null) return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录' };
    if (!ENV_CONNECTION_STATES.includes(state)) {
      return bad(`连接状态只允许 ${ENV_CONNECTION_STATES.join(' | ')}`);
    }
    if (record.status === 'closed') {
      return { ok: false, code: 'ENV_CLOSED', reason: '绑定已关闭，连接状态不再更新' };
    }
    const when = Number.isFinite(Number(at)) ? Number(at) : now();
    const previous = record.connection.state;
    if (previous !== state) {
      record.connection.transitions += 1;
      record.connection.since = when;
      record.notes.push(`连接状态 ${previous} → ${state}（${iso(when)}）；动作结果状态不受影响`);
    }
    record.connection.state = state;
    record.connection.at = when;
    const facts = factsFor(record);
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      previous,
      connection: snapshot(record).connection,
      facts,
      outcomeUnaffected: true,
      note: '连接状态与动作结果分开记账：这里只改连接线',
    };
  }

  /** 记录一次动作结果。与连接状态独立：断线期间也可能收到上一动作的回执。 */
  function noteOutcome({ environmentId, requestId = null, outcome, at, actionSent, lastCompletedStep = null, evidence = null } = {}) {
    const record = recordFor(environmentId);
    if (record === null) return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录' };
    if (!ENV_OUTCOMES.includes(outcome)) {
      return bad(`outcome 只允许 ${ENV_OUTCOMES.join(' | ')}`);
    }
    if (record.status === 'closed') {
      return { ok: false, code: 'ENV_CLOSED', reason: '绑定已关闭，不再记录动作结果' };
    }
    const when = Number.isFinite(Number(at)) ? Number(at) : now();
    record.outcome = {
      status: outcome,
      actionSent: typeof actionSent === 'boolean' ? actionSent : outcome !== 'none',
      requestId: requestId === null ? null : String(requestId),
      at: when,
      lastCompletedStep: lastCompletedStep === null ? null : String(lastCompletedStep),
      evidence: evidence === null || typeof evidence !== 'object' ? null : { ...evidence },
    };
    const facts = factsFor(record);
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      outcome: snapshot(record).outcome,
      facts,
      note: outcome === 'unknown' ? '结果未知：只读回，不自动重发' : '',
    };
  }

  /** 面板与 /state 用的能力表。给了 ownerSession 就核对归属。 */
  function state({ environmentId, ownerSession } = {}) {
    const record = recordFor(environmentId);
    if (record === null) return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录', record: null };
    if (ownerSession !== undefined && ownerSession !== null && record.ownerSession !== sessionKey(ownerSession)) {
      return { ok: false, code: 'ENV_NOT_OWNER', reason: '该环境绑定属于另一个会话', record: null };
    }
    if (record.status === 'closed') {
      return { ok: false, code: 'ENV_CLOSED', reason: '该环境绑定已关闭', record: snapshot(record) };
    }
    const snapshotOfRecord = snapshot(record);
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      status: record.status,
      backend: record.backend,
      capabilities: snapshotOfRecord.capabilities,
      capabilityDetail: snapshotOfRecord.capabilityDetail,
      unverified: snapshotOfRecord.unverified,
      stepGate: false,
      stepGateNote: STEP_GATE_NOTE,
      connection: snapshotOfRecord.connection,
      outcome: snapshotOfRecord.outcome,
      facts: snapshotOfRecord.facts,
      refs: snapshotOfRecord.refs,
      recoverable: snapshotOfRecord.recoverable,
      record: snapshotOfRecord,
    };
  }

  /**
   * 记下本代次发出的引用（HWND/元素/帧/批准 id）。
   *
   * 引用只在这一代次内有效：`invalidateGeneration` 会把它们整批清掉，所以调用方不需要
   * 自己记账"这个 hwnd 是哪一代的"。关闭或保留未保存内容同样清引用。
   */
  function noteRefs({ environmentId, refs } = {}) {
    const record = recordFor(environmentId);
    if (record === null) return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录' };
    if (record.status === 'closed') return { ok: false, code: 'ENV_CLOSED', reason: '绑定已关闭，引用不再登记' };
    if (refs === undefined || refs === null) {
      record.refs = null;
      return { ok: true, code: 'ENV_OK', environmentId: record.environmentId, refs: { attached: false, valid: false, issuedGeneration: record.generation, kinds: [] } };
    }
    if (!isPlainObject(refs)) return bad('refs 必须是对象（hwnd/element/frame/approvals 任选）');
    const at = now();
    record.refs = { issuedGeneration: record.generation, values: { ...refs }, attachedAt: at };
    const snapshotOfRecord = snapshot(record);
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      generation: record.generation,
      refs: snapshotOfRecord.refs,
      note: '引用绑定在当前代次上：代次一变即失效',
    };
  }

  /**
   * 代次变化：旧 HWND/元素/帧/批准全部失效。
   *
   * 记录里的引用**清掉**（不是留着让调用方自己判断），于是拿旧代次来 `resolve` 的调用方
   * 一定得到 `ENV_STALE_GENERATION`。
   *
   * 代次以调用方（模式表）为准：给了 `generation` 就采用它，没给才 +1 兜底。这样模式表与
   * 绑定不会各数各的代次。批准不在本模块里，返回 `invalidated.approvals:true` 让调用方去清。
   */
  function invalidateGeneration({ environmentId, generation } = {}) {
    const record = recordFor(environmentId);
    if (record === null) return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录' };
    if (record.status === 'closed') return { ok: false, code: 'ENV_CLOSED', reason: '绑定已关闭，无需再失效代次' };
    const previousGeneration = record.generation;
    const hadRefs = record.refs !== null;

    let next = previousGeneration + 1;
    let source = 'incremented';
    if (generation !== undefined && generation !== null) {
      const value = Number(generation);
      if (!Number.isInteger(value) || value < previousGeneration) {
        return bad(`新代次必须是不小于当前 ${previousGeneration} 的整数；代次回退不是"变化"`);
      }
      if (value === previousGeneration) {
        return {
          ok: true,
          code: 'ENV_OK',
          environmentId: record.environmentId,
          changed: false,
          generation: previousGeneration,
          previousGeneration,
          generationSource: 'host',
          invalidated: { refs: false, approvals: false },
          requiresRefresh: record.requiresRefresh === true,
          note: '代次未变化：旧引用仍然有效，没有作废任何东西',
        };
      }
      next = value;
      source = 'host';
    }

    record.generation = next;
    record.refs = null;
    record.invalidations += 1;
    record.requiresRefresh = true;
    record.notes.push(`代次 ${previousGeneration} → ${record.generation}：旧引用与批准失效`);
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      changed: true,
      generation: record.generation,
      previousGeneration,
      generationSource: source,
      invalidated: { refs: hadRefs, approvals: true },
      requiresRefresh: true,
      note: '旧 HWND/元素/帧/批准失效：先重新枚举目标并重取批准，再派发',
    };
  }

  /**
   * 关闭绑定。
   *
   * `unsaved:true` → 不关：应用保留，任务状态与恢复入口留在记录上。这不是失败，但也不是关闭，
   * 所以 `ok:false` + `ENV_KEPT_OPEN`，调用方不能把环境当成已结束。
   */
  function close({ environmentId, ownerSession, unsaved = false, reason = '' } = {}) {
    const record = recordFor(environmentId);
    if (record === null) return { ok: false, code: 'ENV_UNKNOWN', reason: '没有这个 environmentId 的绑定记录' };
    if (record.ownerSession !== sessionKey(ownerSession)) {
      return { ok: false, code: 'ENV_NOT_OWNER', reason: '该环境绑定属于另一个会话；只有属主能关闭它' };
    }
    if (record.status === 'closed') {
      return { ok: false, code: 'ENV_CLOSED', alreadyClosed: true, environmentId: record.environmentId, note: '该绑定此前已关闭', record: snapshot(record) };
    }

    const at = now();
    if (unsaved === true) {
      if (record.status !== 'kept-open') {
        record.status = 'kept-open';
        record.keptOpen = { at, reason: String(reason ?? '') };
        record.notes.push('有未保存内容：保留任务状态与恢复入口，不关闭应用');
      }
      return {
        ok: false,
        code: 'ENV_KEPT_OPEN',
        environmentId: record.environmentId,
        closed: false,
        keptOpen: true,
        note: '有未保存内容：应用没有被关闭，任务状态与恢复入口保留在 environmentId 上；保存完成后再 close（不带 unsaved）',
        recoverable: recoverableFor(record),
        record: snapshot(record),
      };
    }

    record.status = 'closed';
    record.closedAt = at;
    record.closeReason = String(reason ?? '');
    record.refs = null;
    record.requiresRefresh = false;
    record.notes.push(`已关闭（${iso(at)}）：引用与批准作废`);
    pruneClosed();
    return {
      ok: true,
      code: 'ENV_CLOSED',
      environmentId: record.environmentId,
      closed: true,
      note: '环境绑定已关闭：来宾引用全部作废，后续动作需要重新 open',
      record: snapshot(record),
    };
  }

  /** 绑定清单（诊断用；只给身份标签，不给可操作句柄）。 */
  function list() {
    const items = [...records.values()]
      .map((record) => ({
        environmentId: record.environmentId,
        ownerSession: record.ownerSession,
        backend: record.backend,
        generation: record.generation,
        status: record.status,
        identityLabel: record.identity.label,
        connection: record.connection.state,
        connectionHealthy: factsFor(record).connectionHealthy,
        outcome: record.outcome.status,
        outcomeConfirmed: factsFor(record).outcomeConfirmed,
        keptOpen: record.status === 'kept-open',
        createdAt: iso(record.createdAt),
        closedAt: iso(record.closedAt),
      }))
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    return { ok: true, code: 'ENV_OK', total: items.length, live: items.filter((one) => one.status !== 'closed').length, items };
  }

  function counts() {
    let live = 0;
    let keptOpen = 0;
    let closed = 0;
    for (const record of records.values()) {
      if (record.status === 'closed') closed += 1;
      else live += 1;
      if (record.status === 'kept-open') keptOpen += 1;
    }
    return { live, keptOpen, closed, total: records.size, droppedClosed, maxBindings, maxClosed };
  }

  return { open, resolve, setConnection, noteOutcome, noteRefs, state, invalidateGeneration, close, list, counts };
}
