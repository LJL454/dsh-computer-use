/**
 * 后台模式的前台闸门（lead 接线层，方案「共用的会话接口」第 2 条 + 「在当前 agent 对话中批准」整节）。
 *
 * 这个模块只回答一个问题：**这一次派发，在严格后台模式下，到底会不会碰主桌面？**
 * 会碰，就要求当前任务已有一份有效的前台许可；没有，就返回一个可以直接放进对话的三选一问题，
 * 并且**什么都不发**（调用方据此抛出 `FOREGROUND_REQUIRED`，delivery = `not_sent`）。
 *
 * 三条刻意的设计：
 *
 *   · **默认「桌面」**：工具名不在已知的网页/应用/宿主集合里时一律按主桌面处理。新工具忘了登记
 *     也只是多问一次，而不是悄悄绕过隔离——这是唯一安全的默认方向。
 *   · **读不提问**：截图/观察/列举窗口不注入输入、不抢焦点，所以后台任务读主桌面不需要许可；
 *     写入（含破坏性）才需要。这与方案「后台步骤不在主桌面弹窗、切换前台、移动指针、注入键鼠」
 *     的措辞一致：被禁止的是"注入"，不是"看一眼"。
 *   · **依赖注入**：modes 与 approvals 从外面传进来，本模块不 import 它们。于是它能在没有
 *     worker、没有宿主、没有桌面的机器上被单元测试测穿，也不会和那两个模块的实现绑死。
 */

/** 工具落在哪个"表面"上。 */
export const SURFACES = Object.freeze(['host', 'web', 'app', 'desktop']);

/** 只读即可、不涉及任何注入的工具：停止与帮助永远可用。 */
const HOST_TOOLS = new Set(['computer_help', 'computer_stop', 'app_env_audit']);

/** 绑定在某个页面上的工具（严格后台模式下操作的是绑定页，不是主桌面）。 */
const WEB_TOOLS = new Set(['browser_state', 'browser_actions', 'computer_browser']);

/** 绑定在隔离环境里的工具（来宾桌面，不是主桌面）。 */
const APP_TOOLS = new Set(['computer_app_session']);

/**
 * 网页批次里会碰到**操作系统窗口**的步骤：观察窗口的最小化/还原走 `browserWindowOp`，
 * 那是主桌面上的窗口操作，不能当成"页面内动作"放过去（方案原文点名了这一处）。
 */
const WINDOW_STEP_ACTIONS = new Set(['window']);
const WINDOW_OPS = new Set(['window']);

/**
 * 这个工具属于哪个表面。
 * @param toolName - 注册名（`computer_click` 等）。
 * @returns `'host' | 'web' | 'app' | 'desktop'`；未知工具一律 `'desktop'`。
 */
export function surfaceFor(toolName) {
  const name = String(toolName ?? '');
  if (HOST_TOOLS.has(name)) return 'host';
  if (WEB_TOOLS.has(name)) return 'web';
  if (APP_TOOLS.has(name)) return 'app';
  // 未登记 = 主桌面。fail-closed：多问一次好过悄悄绕过隔离。
  return 'desktop';
}

/**
 * 网页这一笔里有没有"操作系统窗口"动作。
 * @param args - 调用参数。
 * @returns 是否含窗口动作。
 */
function hasWindowStep(args) {
  if (WINDOW_OPS.has(String(args?.op ?? ''))) return true;
  const steps = Array.isArray(args?.steps) ? args.steps : [];
  if (steps.some((step) => WINDOW_STEP_ACTIONS.has(String(step?.action ?? '')))) return true;
  return WINDOW_STEP_ACTIONS.has(String(args?.action ?? ''));
}

/**
 * `computer_browser` 的哪一种 op 会碰主桌面。
 *
 * 这个工具同时管两件不同的事：**页面里的动作**（不碰桌面）与**实例/窗口**（起一个可见窗口、关它、
 * 把它最小化/还原）。严格后台下后者要前台许可，前者不要——把两者混成一句"网页工具"就会在后台会话里
 * 悄悄弹出一个窗口（方案：后台步骤不在主桌面弹窗）。
 *
 * @param args - 调用参数（`op` / `mode`）。
 * @returns `{ required, why }`。
 */
function browserOpTouchesDesktop(args) {
  const op = String(args?.op ?? 'launch');
  const headless = String(args?.mode ?? '') === 'headless';
  if (op === 'state' || op === 'tabs' || op === '') return { required: false, why: '只是读实例状态或列标签页' };
  if (op === 'launch') {
    return headless === true
      ? { required: false, why: '无头启动不创建也不触碰窗口' }
      : { required: true, why: '启动一个有窗口的浏览器会占用主桌面（严格后台请用 mode=headless）' };
  }
  if (op === 'close') return { required: true, why: '关闭实例要关掉那个窗口' };
  return { required: true, why: `${op} 会改变窗口的显示状态` };
}

/**
 * 这次派发会不会用主桌面（于是严格后台模式下需要前台许可）。
 *
 * @param input.tool - 工具名。
 * @param input.args - 调用参数。
 * @param input.kind - `classifyCall` 的结论（`read | write | destructive`）。
 * @returns `{ required, surface, why }`。
 */
export function needsMainDesktop({ tool, args, kind } = {}) {
  const surface = surfaceFor(tool);
  if (surface === 'host') return { required: false, surface, why: '停止与帮助不需要任何桌面' };
  if (kind === 'read') return { required: false, surface, why: '读不改动主桌面，也不注入输入' };
  if (surface === 'app') return { required: false, surface, why: '动作落在任务的隔离环境里' };
  if (surface === 'web') {
    if (String(tool) === 'computer_browser') {
      const verdict = browserOpTouchesDesktop(args);
      return verdict.required === true
        ? { required: true, surface: 'desktop', why: verdict.why }
        : { required: false, surface, why: verdict.why };
    }
    if (hasWindowStep(args)) {
      return { required: true, surface: 'desktop', why: '批次里含窗口显示/最小化动作，它作用于观察窗口本身' };
    }
    return { required: false, surface, why: '动作绑定在本任务的那个页面上' };
  }
  return { required: true, surface: 'desktop', why: tool === 'computer_ui_action'
    ? '该 UI Automation 调用的目标是主桌面窗口'
    : '当前工具调用的目标是主桌面' };
}

/** 动作的人类说法（中文），用于问题里的"具体动作"。 */
function actionWords({ tool, args }) {
  const name = String(tool ?? '');
  const steps = Array.isArray(args?.steps) ? args.steps : [];
  const first = steps.length > 0 ? String(steps[0]?.action ?? '') : String(args?.action ?? '');
  const point = Number.isFinite(Number(args?.x)) && Number.isFinite(Number(args?.y))
    ? `(${Number(args.x)}, ${Number(args.y)})`
    : '';
  switch (name) {
    case 'computer_click': return `点击${point === '' ? '目标控件' : `屏幕坐标 ${point}`}`;
    case 'computer_actions': return `连续执行 ${steps.length} 个动作（第一步：${first === '' ? '未知' : first}）`;
    case 'computer_drag': return '按住并拖动';
    case 'computer_scroll': return '滚动滚轮';
    case 'computer_type': return `输入 ${String(args?.text ?? '').length} 个字符`;
    case 'computer_paste': return `粘贴 ${String(args?.text ?? '').length} 个字符`;
    case 'computer_key': return `按键 ${String(args?.keys ?? '')}`;
    case 'computer_ui_action': return `对控件执行 ${String(args?.action ?? '')}`;
    case 'computer_launch': return `启动应用 ${String(args?.target ?? '')}`;
    case 'app_launch': return `启动应用 ${String(args?.target ?? '')}`;
    case 'computer_clipboard': return `改写共享剪贴板（${String(args?.op ?? 'get')}）`;
    case 'computer_windows': return `切换窗口焦点（${String(args?.focus_hwnd ?? '')}）`;
    case 'computer_browser': return `管理浏览器实例（${String(args?.op ?? 'launch')}）`;
    default: return `执行 ${name}`;
  }
}

/**
 * 把"为什么必须前台"写成一句用户能判断的话。
 * @param input - 与 `needsMainDesktop` 相同，另加 `why`。
 * @returns `{ question, action, target, reason, impact }`。
 */
export function foregroundQuestion({ tool, args, why } = {}) {
  const action = actionWords({ tool, args });
  const target = String(args?.target ?? args?.window ?? args?.hwnd ?? '') === ''
    ? '当前主桌面上的目标窗口'
    : `主桌面上的 ${String(args?.target ?? args?.window ?? args?.hwnd)}`;
  const reason = String(why ?? '这一步只能在主桌面上完成');
  return {
    question: `${reason}：需要在主桌面${action}。允许使用主桌面吗？`,
    action,
    target,
    reason,
    impact: '此动作会作用于主桌面上的应用。涉及窗口激活或键鼠输入时，可能影响当前输入焦点。回执会标为「前台执行」。',
  };
}

/**
 * 派发前的闸门。
 *
 * @param input.modes - `execution-mode` 实例（`resolve`）。
 * @param input.approvals - `foreground-approval` 实例（`authorize` / `request` / `pendingFor`）。
 * @param input.sessionId, input.taskId, input.generation - 这一次派发的归属。
 * @param input.tool, input.args, input.kind - 这一次派发的内容。
 * @param input.actionHash, input.targetFingerprint - 动作与目标的绑定（来自 action-decision）。
 * @returns
 *   `{ ok:true, code:'BACKGROUND_OK'|'FOREGROUND_NOT_REQUIRED' }` —— 直接派发；
 *   `{ ok:true, code:'FOREGROUND_APPROVED', via }` —— 已有许可，派发并标记前台执行；
 *   `{ ok:false, code:'FOREGROUND_REQUIRED'|'FOREGROUND_DENIED'|…, … }` —— 保持暂停，什么都不发。
 */
export function gateForeground({
  modes, approvals, sessionId = '', taskId = '', generation = 0,
  tool = '', args = null, kind = 'write', actionHash = '', targetFingerprint = null, forceBackground = false,
  backgroundFailure = '', foregroundReason = '', sourceLabel = '',
} = {}) {
  const need = needsMainDesktop({ tool, args, kind });
  if (need.required !== true) {
    return { ok: true, code: 'BACKGROUND_OK', surface: need.surface, why: need.why, foreground: false };
  }
  const resolved = typeof modes?.resolve === 'function' ? modes.resolve(sessionId) : null;
  const strict = forceBackground || resolved?.strictBackground === true;
  if (!strict) {
    // 原有前台/托管行为：没有后台承诺，就不新增任何提问。
    return { ok: true, code: 'FOREGROUND_NOT_REQUIRED', surface: need.surface, foreground: false };
  }
  const authorize = typeof approvals?.authorize === 'function'
    ? approvals.authorize({ sessionId, taskId, generation, actionHash, targetFingerprint })
    : { ok: false, code: 'FOREGROUND_PENDING' };
  if (authorize.ok === true) {
    return {
      ok: true,
      code: 'FOREGROUND_APPROVED',
      surface: 'desktop',
      foreground: true,
      via: String(authorize.via ?? ''),
      ticketId: authorize.ticketId ?? null,
    };
  }
  if (authorize.code === 'FOREGROUND_DENIED') {
    return { ok: false, code: 'FOREGROUND_DENIED', surface: 'desktop', foreground: true, reason: '用户在对话里选择了「拒绝」，这一步及依赖它的后续步骤保持暂停' };
  }
  if (authorize.code === 'FOREGROUND_NOT_OWNER' || authorize.code === 'FOREGROUND_BAD_REQUEST') {
    return { ok: false, code: String(authorize.code), surface: 'desktop', foreground: true, reason: String(authorize.reason ?? '这份许可不属于这个会话或任务') };
  }
  // 其余（PENDING / EXPIRED / REVOKED / GENERATION_CHANGED / ACTION_CHANGED / TARGET_CHANGED）
  // 都是"没有有效许可"：提问，但同一个动作不重复建单。
  const content = foregroundQuestion({ tool, args, why: backgroundFailure
    ? `后台启动受限（${backgroundFailure}）。${need.why}`
    : foregroundReason || need.why });
  if (sourceLabel) {
    content.action = sourceLabel + ' · ' + content.action;
    content.reason = sourceLabel + '。' + content.reason;
  }
  if (targetFingerprint?.hwnd > 0 && targetFingerprint?.process) {
    content.target = targetFingerprint.process + ' · 窗口 ' + targetFingerprint.hwnd;
  }
  const existing = approvals?.pendingFor?.({ sessionId, taskId, generation, actionHash, targetFingerprint });
  const asked = existing ? { ...existing, ok: true } : typeof approvals?.request === 'function' ? approvals.request({
      sessionId,
      taskId,
      generation,
      actionHash,
      targetFingerprint,
      action: content.action,
      target: content.target,
      reason: content.reason,
      impact: content.impact,
      question: content.question,
    }) : null;
  if (asked === null || asked?.ok !== true) {
    return { ok: false, code: 'FOREGROUND_REQUIRED', surface: 'desktop', foreground: true, reason: '需要主桌面前台许可，但当前无法登记这个问题（审批存储不可用）' };
  }
  return {
    ok: false,
    code: 'FOREGROUND_REQUIRED',
    surface: 'desktop',
    foreground: true,
    pendingActionId: String(asked.pendingActionId ?? ''),
    question: String(asked.question ?? content.question),
    options: Array.isArray(asked.options) ? asked.options : [
      { value: 'once', label: '批准此动作一次' },
      { value: 'always', label: '一直批准', note: '仅本任务，可随时撤回' },
      { value: 'deny', label: '拒绝' },
    ],
    action: content.action,
    target: content.target,
    reason: content.reason,
    impact: content.impact,
    expiresAt: asked.expiresAt ?? null,
  };
}

/**
 * 哪些模式**现在就能开**，哪些只是"声明了但还没有可交付的后端"。
 *
 * 方案第 14 行给了发布门槛：只有运行环境本身能限制动作范围、且通过目标机验证的路径，才能标为严格后台；
 * 无法确认隔离能力时不启动后台路径。所以这里按**证据**回答，不按"代码写完了"回答：
 *
 * Web 侧栏从已绑定目标取只读帧；应用写入仍等待独立会话验收。
 */
export const MODE_AVAILABILITY = Object.freeze({
  legacy: { available: true, limitations: [] },
  attached: { available: true, limitations: [] },
  'web-background': {
    available: true,
    limitations: [
      '从任务栏「后台浏览器」查看同一个后台页面，并可点击「接管」/「交回 agent」参与操作。最小化停止取帧，关闭查看器结束后台浏览器',
      '本机真实 Chromium 无头启动、抓帧与接管交互已验证',
      '主桌面写入必须有前台许可（已实现）：拒绝或未答时该步骤保持暂停，不会退回主桌面',
    ],
  },
  background: {
    available: true,
    limitations: [
      '浏览器默认无头运行，可从任务栏查看并接管操作。画图和 IDLE 使用独立 Windows 子会话。',
      '没有活动子会话时，应用后台返回具体原因。需要使用主桌面的步骤须在对话中获得批准。',
    ],
  },
  'app-background': {
    available: false,
    reason: '应用后台支持独立子会话中的 IDLE 和画图。启用时将检测本机子会话。',
    limitations: [],
  },
});

/**
 * 这个模式现在能不能开。
 * @param mode - 模式名。
 * @returns `{ ok, code, reason, limitations }`；`ok:false` 时调用方**不得**改状态。
 */
export function modeAvailability(mode, child = null) {
  if (mode === 'app-background' && child) return child.ok
    ? { ok: true, code: 'MODE_AVAILABLE', limitations: ['仅限独立 Windows 子会话中的 IDLE 和画图'] }
    : { ok: false, code: 'MODE_UNAVAILABLE', reason: child.reason, limitations: [] };
  const name = String(mode ?? '');
  const record = MODE_AVAILABILITY[name];
  if (record === undefined) {
    return { ok: false, code: 'MODE_UNKNOWN', reason: `不认识的模式「${name}」；可选 ${Object.keys(MODE_AVAILABILITY).join(' / ')}`, limitations: [] };
  }
  if (record.available !== true) {
    return { ok: false, code: 'MODE_UNAVAILABLE', reason: String(record.reason ?? '这个模式还不能开'), limitations: [] };
  }
  return { ok: true, code: 'MODE_AVAILABLE', reason: '', limitations: [...record.limitations] };
}

/**
 * 派发前的"这一代还能不能发"检查，返回可直接抛的错误（不能发时）或 null（可以发）。
 *
 * 三个码都意味着"新派发已关闭"，所以都必须拒：`MODE_DRAINING` 正在切模式/等收尾、
 * `MODE_STOPPED` 已经停过、`MODE_STALE_GENERATION` 调用方拿着旧代次。**停止报告说关掉了、
 * 实际还能再发一笔**是最糟糕的竞态，所以这一支的默认方向是拒绝而不是放行。
 *
 * @param dispatch - `modes.checkDispatch(...)` 的返回值。
 * @returns 一个带 `code` / `delivery:'not_sent'` 的 Error，或 null。
 */
export function dispatchRefusal(dispatch) {
  if (dispatch === null || dispatch === undefined || dispatch.ok === true) return null;
  const code = String(dispatch.code ?? '');
  if (code === 'MODE_DRAINING') {
    const error = new Error('[MODE_DRAINING] 这个会话正在关闭旧代次的派发（切换执行模式或停止中），新的动作没有发出去（delivery=not_sent）。等切换结束后重试，或用 computer_stop 停止。');
    error.code = 'MODE_DRAINING';
    error.delivery = 'not_sent';
    return error;
  }
  if (code === 'MODE_STOPPED' || code === 'MODE_STALE_GENERATION') {
    const error = new Error(`[${code}] 这个会话的后台任务已经停止或代次已变，新的动作没有发出去（delivery=not_sent）。重新开启 电脑操作 后再试。`);
    error.code = code;
    error.delivery = 'not_sent';
    return error;
  }
  return null;
}

/**
 * 把闸门结论变成 index.js 可以直接抛的、带稳定 code 的错误。
 * `delivery: 'not_sent'` 是事实：闸门在派发之前，什么都没发出去。
 *
 * @param decision - `gateForeground` 的返回值。
 * @returns 一个 Error（含 code / delivery / 问题与选项）。
 */
export function foregroundRefusal(decision) {
  const code = String(decision?.code ?? 'FOREGROUND_REQUIRED');
  const question = String(decision?.question ?? decision?.reason ?? '这一步需要主桌面');
  const error = new Error(
    code === 'FOREGROUND_DENIED'
      ? `[FOREGROUND_DENIED] ${question} 你选择了「拒绝」，所以这一步和依赖它的后续步骤都没有执行（delivery=not_sent）。`
      : `[FOREGROUND_REQUIRED] ${question} 在得到你的选择之前，这一步没有派发（delivery=not_sent）。选项：批准此动作一次 / 一直批准（仅本任务，可随时撤回）/ 拒绝。`,
  );
  error.code = code;
  error.delivery = 'not_sent';
  error.foreground = true;
  if (decision?.pendingActionId) error.pendingActionId = String(decision.pendingActionId);
  if (Array.isArray(decision?.options)) error.options = decision.options;
  if (decision?.question) error.question = String(decision.question);
  if (decision?.impact) error.impact = String(decision.impact);
  if (decision?.target) error.target = String(decision.target);
  return error;
}

/**
 * 真正用了主桌面的步骤要在回执里标出来（方案：每个实际使用主桌面的步骤都标记「前台执行」）。
 *
 * @param value - 工具回执对象（会是 undefined / 非对象时原样返回）。
 * @param decision - 本次派发的闸门结论。
 * @returns 带 `foreground` 标记的回执（不就地改写，返回浅拷贝）。
 */
export function markForegroundReceipt(value, decision, field = 'foreground') {
  if (decision?.foreground !== true || decision?.ok !== true) return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return {
    ...value,
    [field]: {
      executed: true,
      surface: 'desktop',
      via: String(decision.via ?? 'legacy'),
      ...(decision.ticketId ? { ticketId: String(decision.ticketId) } : {}),
      note: '这一步在主桌面执行；能在后台完成的步骤仍走后台。',
    },
  };
}

/** Preserve e.g. computer_type.foreground (the receiving window name). */
export function foregroundOutput(definition) {
  const schema = definition.output?.schema;
  const field = schema?.properties?.foreground ? 'foregroundExecution' : 'foreground';
  if (schema?.type !== 'object') return { field, output: definition.output };
  const receipt = { type: 'object', additionalProperties: false, properties: {
    executed: { type: 'boolean' }, surface: { type: 'string' }, via: { type: 'string' },
    ticketId: { type: 'string' }, note: { type: 'string' },
  } };
  return { field, output: { ...definition.output, schema: { ...schema,
    properties: { ...schema.properties, [field]: receipt } } } };
}
