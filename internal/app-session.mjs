/**
 * `computer_app_session` 的纯语义层（后台操作方案 · 第二阶段工具面）。
 *
 * 这一层管三件"说出真相"的事，不启动任何东西：
 *
 *   1. **分类。** `open` 归写、`state` 归读、`close` 按破坏性动作处理。分类是给确认门与
 *      `computer_stop` 用的，未知 op 直接给码，不猜一个最接近的。
 *   2. **参数白名单。** 只接受契约里列出的字段。`sessionId` / `address` / `host` / `port` /
 *      `targetSocket` 这类"用户指定任意会话或远端地址"的字段一律 `ENV_BAD_REQUEST`——
 *      来宾环境由宿主从可信上下文选定，工具参数不能挑。
 *   3. **诚实能力表。** 每个后端逐条写 `verified` / `unsupported`、`stepGate:false`
 *      与未验证项原因，面板与 `/state` 直接照抄。没真机验证过的后端，这里就是 `false`。
 *
 * 真正的子会话启动与 VM 连接在 native 侧，本次不做；所以 `open` 在拿不到宿主验证声明时
 * 一定返回 `ENV_UNSUPPORTED` + 具体缺什么，而不是假装打开了一个环境。
 *
 * 对外只有不透明的 `environmentId`：OS 会话 id、PID 不作为可操作句柄返回；
 * 诊断信息单独放在 `diagnostics` 里，且默认不包含系统会话 id。
 */
import {
  ENV_BACKENDS,
  ENV_CAPABILITY_NAMES,
  ENV_CODES,
  STEP_GATE_NOTE,
} from './environment-binding.mjs';

/** 三个 op。缺省不猜：`op` 缺失按未知处理，调用方必须显式传。 */
export const APP_SESSION_OPS = Object.freeze(['open', 'state', 'close']);

/** op → 动作类别。`kind` 决定确认门与停止语义。 */
export const APP_SESSION_KINDS = Object.freeze({
  open: 'write',
  state: 'read',
  close: 'destructive',
});

/** 本模块会出现的码（含 environment-binding 的码，工具面用同一套说辞）。 */
export const APP_SESSION_CODES = Object.freeze([
  'ENV_OK',
  'ENV_UNKNOWN_OP',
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

/**
 * 每个 op 允许的参数字段。
 *
 * `open.args` 是**要启动的应用自己的参数**（argv），不是本工具的会话参数；
 * 它会被原样交给来宾里的应用，不参与环境选择。
 */
export const APP_SESSION_PARAM_WHITELIST = Object.freeze({
  open: Object.freeze(['app', 'args', 'profile', 'note', 'diagnostics']),
  state: Object.freeze(['observe', 'diagnostics']),
  close: Object.freeze(['unsaved', 'reason', 'force']),
});

/** 明令拒绝的字段：用户参数不能指定任意 Windows 会话、远端地址或系统句柄。 */
export const APP_SESSION_FORBIDDEN_ARGS = Object.freeze([
  'sessionId', 'session', 'sessionKey', 'winSessionId', 'windowsSessionId', 'childSessionId', 'targetSession',
  'address', 'host', 'hostname', 'port', 'targetSocket', 'socket', 'socketPath', 'endpoint', 'url', 'uri',
  'remote', 'remoteHost', 'ip', 'server', 'machine', 'computerName', 'vm', 'vmId', 'vmHost', 'rdp', 'pipe', 'namedPipe',
  'pid', 'hwnd', 'handle', 'token', 'credential', 'password', 'user', 'username',
]);

/** 兜不住的变体（`session_id`、`sessionID`、`WinSession`、`hostName`…）用形状再挡一次。 */
const FORBIDDEN_ARG_SHAPE = /^((session|sess)[_-]?|(win|windows|child|target)[_-]?(session|sess)|address|addr|host|port|socket|endpoint|remote|ip([_-]|$)|url|uri|pipe|machine|computer|rdp|vm([_-]|$)|pid([_-]|$)|hwnd|handle|token|credential|password|user)/i;

const KINDS_NOTE = 'open=write、state=read、close=destructive；computer_stop 独立于关闭应用';

/**
 * 分类一个 op。纯函数，不依赖任何状态。
 * @returns `{ ok, code, op, kind, mutates, destructive, needsConfirmation, stepGate:false, reason? }`
 */
export function classify(op) {
  const key = typeof op === 'string' ? op.trim().toLowerCase() : '';
  const kind = Object.hasOwn(APP_SESSION_KINDS, key) ? APP_SESSION_KINDS[key] : undefined;
  if (kind === undefined) {
    return {
      ok: false,
      code: 'ENV_UNKNOWN_OP',
      op: op === undefined || op === null ? '' : String(op),
      kind: null,
      mutates: true,
      destructive: false,
      needsConfirmation: true,
      stepGate: false,
      reason: `未知 op：只接受 ${APP_SESSION_OPS.join(' | ')}；缺省不猜（没有默认 op）`,
      known: [...APP_SESSION_OPS],
    };
  }
  return {
    ok: true,
    code: 'ENV_OK',
    op: key,
    kind,
    mutates: kind !== 'read',
    destructive: kind === 'destructive',
    needsConfirmation: kind !== 'read',
    stepGate: false,
    note: KINDS_NOTE,
  };
}

/** 一个后端的能力行；每次调用都新建对象，调用方改不坏模板。 */
function backendAbility({ backend, label, reason, requires, notes, extraUnverified = [] }) {
  const capabilities = {};
  const unverified = [];
  for (const name of ENV_CAPABILITY_NAMES) {
    const note = String(notes[name] ?? '');
    capabilities[name] = { supported: false, verified: false, note };
    unverified.push({ item: name, why: note });
  }
  return {
    backend,
    label,
    verified: false,
    status: 'unsupported',
    isolated: false,
    reason,
    requires: [...requires],
    capabilities,
    unverified: [...unverified, ...extraUnverified],
  };
}

/** 逐条写清楚的诚实能力表：两个后端都还没验证过，这里就不许写 `true`。 */
function buildAbilities() {
  return {
    ok: true,
    code: 'ENV_OK',
    tool: 'computer_app_session',
    backendsAllowed: [...ENV_BACKENDS],
    ops: Object.fromEntries(APP_SESSION_OPS.map((op) => [op, { kind: APP_SESSION_KINDS[op], mutates: APP_SESSION_KINDS[op] !== 'read', destructive: APP_SESSION_KINDS[op] === 'destructive' }])),
    note: KINDS_NOTE,
    stepGate: false,
    stepGateNote: STEP_GATE_NOTE,
    backends: [
      backendAbility({
        backend: 'native-sidebar', label: '本机 DSH 侧栏中的原生窗口',
        reason: '插件持有单独启动的进程和窗口', requires: ['本机 Windows DSH 侧栏', '应用能启动独立的新窗口'],
        notes: { read: '观看该应用窗口', capture: '截取该窗口', write: '人工在侧栏直接使用原生鼠标和键盘' },
      }),
      backendAbility({
        backend: 'private-desktop', label: '同一登录会话的独立桌面',
        reason: '应用打开后核对独立桌面上的原版窗口',
        requires: ['已解锁的本机 Windows 登录会话', 'DSH 侧边栏应用小窗'],
        notes: { read: '观察已打开的应用窗口', capture: '仅截取独立窗口', write: 'ChatGPT 支持人工输入草稿，画图仅支持旁观',
          clipboard: '插件不提供系统剪贴板操作', file: '此后端不提供文件交接' },
      }),
      backendAbility({
        backend: 'child-session',
        label: 'Windows 子会话（首选隔离路径）',
        reason: '已有来宾代理和 RunEx 辅助程序；跨会话连接、实时观看及端到端业务操作尚待验收，本层不会回退主桌面',
        requires: [
          '记录目标机 Windows 构建与 SKU、账号与登录方式、Child Sessions 启用状态、远程桌面策略与允许的安装权限',
          '以 WTSGetChildSessionId 确认实际子会话，并由宿主注入该会话 id（用户参数不能指定）',
          '来宾连接辅助程序与代理握手通过：本机 IPC 校验对端 PID、实际会话与已安装二进制的关系',
          '目标应用在该子会话内可捕获、可输入，且保存产物能被宿主取回并校验摘要',
        ],
        notes: {
          read: '已有可选的同机子会话只读诊断。未经验证的环境不能通过应用工具读取窗口或画面',
          write: 'IDLE 已接通定向文本输入及逐段回读；WTS 正向运行需目标机验证',
          capture: 'IDLE 可抓取指定编辑器窗口，在长输入期间向只读查看器提供更新；生产子会话中的画面需实测',
          clipboard: '部署必须关闭共享剪贴板重定向，并通过父端剪贴板不变的实测',
          file: 'IDLE 保存的文本文件通过绑定通道传输，宿主核对字节数和 SHA-256 后发布',
        },
        extraUnverified: [
          { item: '父会话锁屏/注销', why: '未验收：锁屏时来宾是否仍连接、画面是否更新、动作是否可验证；父会话注销会结束子会话' },
          { item: '单实例/data 目录', why: '未核对两款目标应用是否会把启动请求转发到父桌面或父实例' },
        ],
      }),
      backendAbility({
        backend: 'vm',
        label: '已配置的 Windows 虚拟机（备选隔离路径）',
        reason: '未配置经授权的 Windows VM 与已认证宿客通道：本层不建立 VM 连接，也不把来宾路径直接交给宿主读取',
        requires: [
          '已配置且经授权的 Windows VM，明确提供方、维护方与虚拟化平台',
          '已认证的宿客通道：图像与文件由通道传回，不共享宿主剪贴板',
          '来宾 worker 可在该 VM 内启动并管理 stdio、取消标记、持键记录与释放辅助进程',
          '断连检测、文件交接目录、停止隔离在该 VM 上实测通过；任务运行中不得自行换机器',
        ],
        notes: {
          read: '未实现 VM 侧观察器接入，也没有已认证的宿客通道',
          write: '未实现来宾输入通道；无逐步复核能力（stepGate:false）',
          capture: '未验证 VM 内的捕获路径，也没有跨通道传回图像字节的实现',
          clipboard: '按要求关闭剪贴板重定向，未验证实际配置',
          file: 'VM 传回文件字节并落到宿主暂存、再校验摘要的链路未实现',
        },
        extraUnverified: [
          { item: '身份与归属', why: '未实现来宾代理对端 PID/会话/安装二进制的握手校验，失配时必须不接收写任务' },
          { item: '恢复', why: '未验收断连重连后不沿用旧引用、不重复提交、不丢弃未保存内容' },
        ],
      }),
    ],
    desktop: {
      backend: 'desktop',
      label: '主桌面',
      isolated: false,
      selectable: false,
      note: '主桌面不是后台环境：不会静默回退；需要前台操作时走共用前台许可流程（单次/本任务/拒绝）',
    },
    implementation: {
      startsGuest: false,
      connectsVm: false,
      verifiedBackends: [],
      note: '本层只做绑定记账与拒绝语义；启动子会话、连接 VM、抓帧与派发输入属 native 侧，本次不做',
    },
    codes: [...ENV_CODES],
    allowedParams: Object.fromEntries(APP_SESSION_OPS.map((op) => [op, [...APP_SESSION_PARAM_WHITELIST[op]]])),
  };
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 参数白名单校验。
 *
 * 先挡"指定会话/远端"的字段（给的是用户参数不能决定环境），再挡不认识的字段（白名单语义：
 * 没列出来就是不接受，不是"忽略"）。
 */
function validateParams(op, args) {
  if (args === undefined || args === null) return { ok: true, code: 'ENV_OK', accepted: {} };
  if (!isPlainObject(args)) {
    return { ok: false, code: 'ENV_BAD_REQUEST', reason: 'args 必须是一个对象；数组或标量不接受' };
  }
  const allowed = new Set(APP_SESSION_PARAM_WHITELIST[op] ?? []);
  const accepted = {};
  const forbidden = [];
  const unknown = [];
  for (const [key, value] of Object.entries(args)) {
    if (APP_SESSION_FORBIDDEN_ARGS.includes(key) || FORBIDDEN_ARG_SHAPE.test(key)) {
      forbidden.push(key);
      continue;
    }
    if (!allowed.has(key)) {
      unknown.push(key);
      continue;
    }
    accepted[key] = value;
  }
  if (forbidden.length > 0) {
    return {
      ok: false,
      code: 'ENV_BAD_REQUEST',
      reason: `用户参数不能指定会话或远端地址：${forbidden.join(', ')}；来宾环境由宿主从可信上下文选定，pid/hwnd 这类句柄也不是参数`,
      forbidden,
      unknown,
    };
  }
  if (unknown.length > 0) {
    return {
      ok: false,
      code: 'ENV_BAD_REQUEST',
      reason: `不认识的参数：${unknown.join(', ')}；${op} 只接受 ${[...allowed].join(' | ') || '（无）'}`,
      forbidden,
      unknown,
    };
  }
  return { ok: true, code: 'ENV_OK', accepted, forbidden, unknown };
}

/** open 的业务字段校验：字段名对还不够，类型也要对。 */
function validateOpenFields(accepted) {
  const app = String(accepted.app ?? '').trim();
  if (app === '') {
    return { ok: false, code: 'ENV_BAD_REQUEST', reason: 'open 需要 app：应用名或可执行文件路径；本层不猜要打开哪个应用' };
  }
  let argv = [];
  if (accepted.args !== undefined && accepted.args !== null) {
    if (!Array.isArray(accepted.args) || accepted.args.some((one) => typeof one !== 'string')) {
      return { ok: false, code: 'ENV_BAD_REQUEST', reason: 'args 必须是字符串数组：它原样交给来宾里的应用，不参与环境选择' };
    }
    argv = [...accepted.args];
  }
  let profile = null;
  if (accepted.profile !== undefined && accepted.profile !== null) {
    const value = String(accepted.profile);
    if (value !== 'temporary' && value !== 'persistent') {
      return { ok: false, code: 'ENV_BAD_REQUEST', reason: 'profile 只接受 temporary | persistent（同一目录不得被两个活动实例同时写入）' };
    }
    profile = value;
  }
  return { ok: true, code: 'ENV_OK', app, argv, profile, note: String(accepted.note ?? ''), diagnostics: accepted.diagnostics === true };
}

/**
 * 建立 `computer_app_session` 的语义对象。
 *
 * @param options.bindings - `createEnvironmentBindings()` 的结果（必需；缺了就明确拒绝，不假装可用）。
 * @param options.modes - 可选的模式表：`generation(sessionId)` 用来补 generation。
 * @param options.now - 注入时钟。
 */
export function createAppSessions({ bindings, modes = null, now = Date.now } = {}) {
  const enabled = bindings !== null && typeof bindings === 'object'
    && typeof bindings.open === 'function' && typeof bindings.resolve === 'function' && typeof bindings.close === 'function';

  const notWired = (op) => ({
    ok: false,
    code: 'ENV_BAD_REQUEST',
    op,
    reason: 'app-session 未注入 bindings：宿主装配缺了 createEnvironmentBindings()，这一层不假装能用',
  });

  /** generation 可以由调用方显式给，也可以从模式表读；都没有就留给 bindings 拒绝。 */
  const generationFor = (sessionId, provided) => {
    if (provided !== undefined && provided !== null) return provided;
    if (modes !== null && typeof modes === 'object' && typeof modes.generation === 'function') {
      try {
        return modes.generation(sessionId);
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  /** 把 bindings 的失败结果包成工具面：不加戏、不改码，unsupported 时补能力表。 */
  const failure = (result) => {
    const envelope = { ok: false, code: result.code, reason: result.reason ?? '' };
    if (result.backend !== undefined) envelope.backend = result.backend;
    if (result.code === 'ENV_UNSUPPORTED' || result.code === 'ENV_NOT_VERIFIED') {
      envelope.verifiedState = result.verifiedState ?? 'missing';
      envelope.requires = Array.isArray(result.requires) ? result.requires : [];
      envelope.fallback = null;
      envelope.abilities = buildAbilities();
    }
    if (result.code === 'ENV_BUSY') {
      envelope.busy = result.existing ?? null;
      envelope.note = '同一来宾环境一次只允许一个任务；另一个任务正在用它';
    }
    return envelope;
  };

  /**
   * 打开一个来宾环境。
   *
   * `args` 全部来自用户；`host` 全部来自宿主（可信上下文）：`host.identity` 是来宾身份，
   * `host.attestation` 是"这个后端已验证可用"的声明。工具参数永远碰不到这两样。
   */
  function open({ ownerSession, generation, backend, args, host = {}, diagnostics } = {}) {
    if (!enabled) return notWired('open');
    const params = validateParams('open', args);
    if (params.ok !== true) return params;

    const hostContext = isPlainObject(host) ? host : {};
    const attestation = isPlainObject(hostContext.attestation) ? hostContext.attestation : (isPlainObject(hostContext.verification) ? hostContext.verification : null);
    const verified = attestation !== null && attestation.verified === true;

    // 能力缺失优先于参数缺失：这台机器根本没有已验证的来宾路径时，缺 `app` 不是要害，
    // "补个参数就能用"是假象。反过来，参数齐了也不能让它通过（下面的字段校验只在已验证后跑）。
    if (!verified) {
      return failure(bindings.open({
        ownerSession,
        generation: generationFor(ownerSession, generation),
        backend,
        identity: hostContext.identity ?? {},
        capabilities: {},
        target: null,
        verified: false,
        verification: attestation,
      }));
    }

    const fields = validateOpenFields(params.accepted);
    if (fields.ok !== true) return fields;

    const result = bindings.open({
      ownerSession,
      generation: generationFor(ownerSession, generation),
      backend,
      identity: hostContext.identity ?? {},
      capabilities: attestation.capabilities !== undefined ? attestation.capabilities : {},
      target: { app: fields.app, argv: fields.argv, profile: fields.profile, note: fields.note },
      verified,
      verification: attestation,
      refs: hostContext.initialRefs ?? null,
    });
    if (result.ok !== true) return failure(result);

    const record = result.record;
    const wantDiagnostics = fields.diagnostics || diagnostics === true;
    const envelope = {
      ok: true,
      code: 'ENV_OK',
      // 不透明句柄：只是本插件表里的键，不是 OS 会话 id 或 PID。
      environmentId: result.environmentId,
      backend: record.backend,
      backendLabel: record.backendLabel,
      status: record.status,
      environment: { opaque: true, note: 'environmentId 是不透明句柄：系统会话 id 与 PID 不作为可操作句柄返回，也不能由用户参数指定' },
      app: { name: fields.app, argv: fields.argv, profile: fields.profile },
      capabilities: record.capabilities,
      capabilityDetail: record.capabilityDetail,
      unverified: record.unverified,
      stepGate: false,
      connection: { state: record.connection.state, healthy: record.facts.connectionHealthy },
      facts: record.facts,
      diagnostics: wantDiagnostics
        ? { generation: record.generation, identityLabel: record.identity.label, backend: record.backend, boundAt: record.createdAt, note: '仅诊断：这些字段不能被当作参数传回来指定环境' }
        : { generation: record.generation, backend: record.backend, boundAt: record.createdAt, identityOmitted: '系统会话 id / PID 默认不返回；需要排查时用 diagnostics:true 读取诊断副本' },
    };
    if (record.notes.length > 0) envelope.notes = [...record.notes];
    return envelope;
  }

  /** 读环境状态。连接断开时也能读到（写明断开），这不等于放行写入。 */
  function state({ ownerSession, environmentId, generation, args } = {}) {
    if (!enabled) return notWired('state');
    const params = validateParams('state', args);
    if (params.ok !== true) return params;
    const result = bindings.state({ environmentId, ownerSession });
    if (result.ok !== true) {
      const envelope = { ok: false, code: result.code, reason: result.reason ?? '' };
      if (result.record !== null && result.record !== undefined) {
        envelope.environmentId = result.record.environmentId;
        envelope.status = result.record.status;
        envelope.closedAt = result.record.closedAt;
      }
      return envelope;
    }
    const record = result.record;
    const wantDiagnostics = params.accepted.diagnostics === true;
    const generationChecked = generation !== undefined && generation !== null;
    const staleGeneration = generationChecked && Number(generation) !== record.generation;
    const writes = staleGeneration
      ? { allowed: false, blockedBy: 'ENV_STALE_GENERATION' }
      : (record.facts.writes.allowed && generationChecked ? record.facts.writes : { allowed: false, blockedBy: generationChecked ? record.facts.writes.blockedBy : 'GENERATION_NOT_CHECKED' });
    return {
      ok: true,
      code: 'ENV_OK',
      environmentId: record.environmentId,
      backend: record.backend,
      backendLabel: record.backendLabel,
      status: record.status,
      generation: record.generation,
      capabilities: record.capabilities,
      capabilityDetail: record.capabilityDetail,
      unverified: record.unverified,
      stepGate: false,
      stepGateNote: STEP_GATE_NOTE,
      connection: record.connection,
      outcome: record.outcome,
      facts: record.facts,
      writes,
      refs: record.refs,
      recoverable: record.recoverable,
      diagnostics: wantDiagnostics
        ? { generation: record.generation, identityLabel: record.identity.label, invalidations: record.invalidations }
        : { generation: record.generation, invalidations: record.invalidations },
    };
  }

  /**
   * 关闭环境。
   *
   * `unsaved:true` → `ENV_KEPT_OPEN`：`ok:false` 且 `closed:false`，因为"要求关闭"这件事没有发生；
   * 应用与恢复入口保留，调用方不能把环境当成已结束。
   */
  function close({ ownerSession, environmentId, unsaved, args } = {}) {
    if (!enabled) return notWired('close');
    const params = validateParams('close', args);
    if (params.ok !== true) return params;
    const flag = params.accepted.unsaved === true || unsaved === true;
    const reason = String(params.accepted.reason ?? '');
    const result = bindings.close({ environmentId, ownerSession, unsaved: flag, reason });
    const envelope = {
      ok: result.ok === true,
      code: result.code,
      environmentId: result.environmentId ?? (typeof environmentId === 'string' ? environmentId : null),
      closed: result.code === 'ENV_CLOSED',
      note: result.note ?? '',
    };
    if (result.reason !== undefined) envelope.reason = result.reason;
    if (result.code === 'ENV_KEPT_OPEN') {
      envelope.keptOpen = true;
      envelope.closed = false;
      envelope.recoverable = result.recoverable ?? null;
    }
    if (result.code === 'ENV_CLOSED' && result.alreadyClosed === true) envelope.alreadyClosed = true;
    return envelope;
  }

  return {
    classify,
    /** 派发前的解析：不核对代次就没有写权限（`generation` 省略时 `writes.allowed` 恒为 false）。 */
    resolve({ ownerSession, environmentId, generation } = {}) {
      if (!enabled) return notWired('resolve');
      const result = bindings.resolve({ ownerSession, environmentId, generation: generationFor(ownerSession, generation) });
      if (result.ok !== true) {
        const envelope = { ok: false, code: result.code, reason: result.reason ?? '' };
        if (result.record !== null && result.record !== undefined) {
          envelope.environmentId = result.record.environmentId;
          envelope.status = result.record.status;
          envelope.generation = result.record.generation;
          envelope.generationChecked = result.generationChecked === true;
        }
        if (result.reconnecting === true) envelope.reconnecting = true;
        return envelope;
      }
      return {
        ok: true,
        code: 'ENV_OK',
        environmentId: result.environmentId,
        generation: result.generation,
        generationChecked: result.generationChecked,
        keptOpen: result.keptOpen,
        requiresRefresh: result.requiresRefresh,
        refsValid: result.refsValid,
        facts: result.facts,
        writes: result.facts.writes,
      };
    },
    open,
    state,
    close,
    /** 诚实能力表：每个后端的 verified/unsupported、stepGate:false、未验证项逐条。 */
    abilities: buildAbilities,
    /** 契约名，与 abilities() 同一张表。 */
    capabilities: buildAbilities,
    /** 诊断计数（面板用）。 */
    counts() {
      if (!enabled || typeof bindings.counts !== 'function') return { ok: false, code: 'ENV_BAD_REQUEST', reason: '未注入 bindings' };
      return { ok: true, code: 'ENV_OK', ...bindings.counts(), now: now() };
    },
    enabled,
  };
}
