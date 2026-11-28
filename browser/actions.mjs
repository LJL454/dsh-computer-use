/**
 * The browser's action layer (8.txt §12): the minimum closed loop — go somewhere, put text
 * in a field, press a thing, and come back with something that says whether it worked.
 *
 * Three rules shape every function here:
 *
 *   - **One deadline for the call.** Every step spends what is left of `timeoutMs`, so a call
 *     bounded to 15 s cannot become eight 15-second waits. A step that runs out of budget is
 *     reported as its own outcome rather than as a browser that hung.
 *   - **An action is sent once.** A write that has been dispatched is never replayed: if the
 *     connection drops after the click went out, the receipt says `actionSent: true` and
 *     `outcome: 'unknown'` — the one answer that stops a caller from clicking twice (§13).
 *   - **A reference is checked before it is used.** The identity a reference carries is
 *     verified against the current connection, target, frame and document, and the refusal
 *     says which of those changed (§11).
 *
 * Waiting for a navigation is an event, not a poll: `Page.loadEventFired` with the deadline
 * as its bound.
 */

import { CdpError, dialogOpenError } from './connection.mjs';
import { BROWSER_ACTIONS, browserWaitMs, effectiveActionBudget } from './contracts.mjs';
import { BrowserWindowError } from '../internal/browser-window.mjs';
import { parseStrictDescriptor } from './state.mjs';
import { statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { cursorTrack, generateHumanTrajectory } from '../internal/mouse-trajectory.mjs';
export { ACTION_BUDGET, clampActionBudget, BROWSER_ACTIONS, effectiveActionBudget } from './contracts.mjs';

/** The call-level budget (§12): 15 s by default, 60 s at most. */

/** Clamp a requested call budget into its range. */

/** The steps this layer understands today. */

/**
 * 会改变页面或发出输入的命令：`assertDispatch` 的拦截范围与"这次派发算不算写"共用这一张表。
 *
 * 读命令（`Accessibility.*`、`Page.getFrameTree`、`Runtime.evaluate` 读页面状态……）不在表里：
 * 它们不该被"取消后不许再派发"拦成一次假失败。`Runtime.callFunctionOn` 在表里，因为它同样能把
 * 值写进页面（fill / select / 上传后的读回都走它）。
 */
const WRITE_COMMAND = /^(Input\.|Page\.(navigate|reload|handleJavaScriptDialog|setInterceptFileChooserDialog)|Target\.(createTarget|closeTarget|activateTarget)|DOM\.(focus|setFileInputFiles|scrollIntoViewIfNeeded)|Runtime\.callFunctionOn|Emulation\.(setDeviceMetricsOverride|clearDeviceMetricsOverride))/;
const NON_SUBMIT_ROLES = new Set(['link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
  'treeitem', 'listitem', 'heading', 'img', 'statictext', 'checkbox', 'radio', 'switch', 'combobox', 'slider', 'scrollbar']);

/**
 * 提交探针的标记串（契约 r6 §25）。
 *
 * 它唯一的用途是让**测试夹具**能从 `Runtime.callFunctionOn` 的源码里认出"这一次是在问
 * '这个控件是不是提交控件'"，而不是猜。它不改变任何判定，也不出现在回执里。
 */
const SUBMIT_PROBE_MARK = '/* dsh-submit-probe */';

/**
 * 一次提交的动作键：同一个页面、同一个控件、同一个动作、同一个键 → 同一个串。
 *
 * 键里不放**动作参数**（输入的文字、口令）：守卫要用它判"这是不是同一件事被发第二遍"，
 * 而"填了什么"不属于这个判断，也不该进入一张会被面板读走的表。
 *
 * @param intent - `submitIntentOf` 给出的提交描述。
 * @returns 键字符串（守卫会再把它当作 `actionHash` 记账）。
 */
function submitActionHashOf(intent, targetId) {
  return [
    'browser-submit',
    String(targetId ?? ''),
    String(intent?.backendNodeId ?? 0),
    String(intent?.action ?? ''),
    String(intent?.key ?? ''),
  ].join(':');
}

/**
 * Register the wait for one navigation, *before* the navigation is sent (§5.11).
 *
 * The listener has to exist before `Page.navigate` goes out: a cache-served or
 * same-origin navigation can fire `Page.loadEventFired` before the answer to the command
 * that caused it comes back, and a wait registered afterwards would sit there until its
 * budget ran out and report "the wait ran out" for a page that had already loaded.
 *
 * The wait also ends when the connection goes away (nothing that page does will be heard
 * again) and when the call is cancelled, rather than spending the rest of its budget on a
 * channel that is gone.
 * @param session - the BrowserSession holding the connection.
 * @param sessionId - the flat session id of the target being navigated.
 * @param args - `{ budgetMs, signal }`.
 * @returns `{ promise, cancel }`; the promise resolves to 'loaded' | 'timeout' | 'cancelled' | 'disconnected'.
 */
function startLoadWait(session, sessionId, args) {
  let disposeLoad = () => {};
  let disposeDialog = () => {};
  let cancel;
  let timer = null;
  let poll = null;
  const promise = new Promise((resolve) => {
    let settled = false;
    const done = (how) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (poll !== null) clearInterval(poll);
      if (args.signal !== undefined && args.signal !== null) {
        try { args.signal.removeEventListener('abort', onAbort); } catch { /* nothing to remove */ }
      }
      disposeLoad();
      disposeDialog();
      resolve(how);
    };
    cancel = () => done('cancelled');
    const onAbort = () => done('cancelled');
    timer = setTimeout(() => done('timeout'), Math.max(250, Number(args.budgetMs ?? 0)));
    // The connection is the authority on whether the page can still be heard from; a wait that
    // outlives it would otherwise report a timeout for a channel that is simply gone.
    poll = setInterval(() => {
      if (session.connection.connected !== true) done('disconnected');
    }, 200);
    if (typeof poll?.unref === 'function') poll.unref();
    disposeLoad = session.connection.on('Page.loadEventFired', (_params, eventSession) => {
      if (String(eventSession) === String(sessionId)) done('loaded');
    });
    disposeDialog = session.connection.on('Page.javascriptDialogOpening', (params, eventSession) => {
      if (eventSession === sessionId) done(dialogOpenError(params, true));
    });
    if (args.signal !== undefined && args.signal !== null) {
      if (args.signal.aborted === true) done('cancelled');
      else args.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return { promise, cancel };
}

/** How a navigation wait ended, in the words the receipt uses. */
function loadWaitNote(how) {
  if (how === 'loaded') return 'load event fired';
  if (how === 'cancelled') return 'the call was cancelled while waiting';
  if (how === 'disconnected') return 'the connection went away';
  return 'the wait ran out';
}

/** The box of a node, in CSS pixels, or null when the browser cannot produce one. */
async function boxOf(session, sessionId, backendNodeId, options) {
  try {
    const model = await session.connection.send('DOM.getBoxModel', { backendNodeId }, { sessionId, timeoutMs: options.timeoutMs, signal: options.signal });
    const quad = model?.model?.border;
    if (!Array.isArray(quad) || quad.length < 8) return null;
    const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
    const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  } catch {
    return null;
  }
}

/** Run one JavaScript expression against a node and return its value. */
async function callOnNode(session, sessionId, backendNodeId, functionDeclaration, args, options) {
  const resolved = await session.connection.send('DOM.resolveNode', { backendNodeId }, { sessionId, timeoutMs: options.timeoutMs, signal: options.signal });
  const objectId = String(resolved?.object?.objectId ?? '');
  if (objectId === '') throw new CdpError('the node could not be resolved to a JavaScript object', 'CDP_PROTOCOL_ERROR');
  try {
    const called = await session.connection.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: args ?? [],
      returnByValue: true,
      awaitPromise: true,
    }, { sessionId, timeoutMs: options.timeoutMs, signal: options.signal });
    if (called?.exceptionDetails !== undefined) {
      throw new CdpError(`the page threw while the action ran: ${called.exceptionDetails.text ?? 'unknown exception'}`, 'CDP_PROTOCOL_ERROR');
    }
    return called?.result?.value;
  } finally {
    // Fire-and-forget remote object release so DOM reads/writes don't pay an extra blocking CDP RTT.
    try {
      void session.connection.send('Runtime.releaseObject', { objectId }, { sessionId, timeoutMs: 1500 }).catch(() => {});
    } catch { /* channel already closed */ }
  }
}

/**
 * 上传之后读回文件名（方案附录第 4 项：上传后读回文件名或业务回执）。
 *
 * 文件名的唯一来源是 input 自己的 `files`：可达性树里没有文件名。读不回来时两种模式的**答案
 * 不一样**，而这个差别正是"诚实"所在：
 *   - 默认路径：把错误原样抛出去（与改动前逐字节一致）；
 *   - 严格后台：文件已经交给页面了，读不回来只说明**结果未知**，所以抛一个带
 *     `actionSent:true, outcomeUnknown:true` 的错误——它不会让调用方误以为"没上传成功"而重放。
 */
async function uploadNamesOf(session, sessionId, backendNodeId, options, strict) {
  try {
    const attached = await callOnNode(session, sessionId, backendNodeId, 'function () { return Array.from(this.files ?? []).map((one) => one.name); }', [], options);
    return Array.isArray(attached) ? attached.map((one) => String(one)) : [];
  } catch (failure) {
    if (strict === null) throw failure;
    throw new CdpError(
      `the files were set, and the input's own file list could not be read back (${failure?.message ?? failure}), so whether the upload took is unknown. Strict background does not report an upload it could not read back.`,
      'BROWSER_UPLOAD_UNVERIFIED',
      { actionSent: true, outcomeUnknown: true },
    );
  }
}

/**
 * What a reference means right now, or a refusal that names what changed.
 *
 * The target the step is acting on is part of the check (§5.10): a reference read from tab A
 * can otherwise be passed to a step that is running in tab B, and the node id would resolve
 * to whatever happens to carry that id in the other document. That is a wrong element being
 * clicked, which is the one failure a check like this exists to prevent.
 * @param session - the BrowserSession holding the references.
 * @param ref - the reference from a previous read.
 * @param targetId - the target this call is acting on right now.
 */
function resolveRef(session, ref, targetId) {
  const identity = session.refs.get(String(ref));
  if (identity !== undefined && targetId !== undefined && targetId !== null && `${targetId}` !== ''
    && String(identity.targetId) !== String(targetId)) {
    throw new CdpError(`the reference ${ref} was read from tab ${identity.targetId}, and this call is running in tab ${targetId}. Read that tab first (browser_state with \`tab\`: ${targetId}) and use the reference it returns.`, 'BROWSER_WRONG_TARGET');
  }
  const reason = session.rejectReason(ref);
  if (reason !== '') throw new CdpError(`the reference ${ref} cannot be used: ${reason}`, 'BROWSER_STALE_REF');
  return session.refs.get(String(ref));
}

/**
 * The value the accessibility tree reports for one node.
 *
 * 方案 §7.1：单节点读取走 `session.readAxNode()`（`getPartialAXTree` + `fetchRelatives: false`），
 * 不再为"这个元素现在是什么"收集整棵树。这里只是把会话方法的返回值翻成调用点用的形状。
 */
async function axValueOf(session, sessionId, backendNodeId, options) {
  const node = await session.readAxNode({ backendNodeId }, { sessionId, timeoutMs: options.timeoutMs, signal: options.signal });
  if (node.found !== true) return { found: false, role: '', name: '', value: '' };
  return { found: true, role: node.role, name: node.name, value: node.value };
}

/**
 * The control's *own* value, read back from the DOM (`方案 4.3 / PR03`).
 *
 * The accessibility tree is a second, differently-updated view of the same control: it can lag a
 * `change` handler, and for a `<select>` it sometimes reports the label where the DOM holds the
 * code. Comparing a DOM write against an AX read mixes two sources of truth, so verification
 * reads the DOM and the AX value is only ever carried along as auxiliary evidence.
 *
 * @returns `{ ok: true, value }` or `{ ok: false, reason }`.
 */
async function domValueOf(session, sessionId, backendNodeId, options) {
  try {
    const value = await callOnNode(session, sessionId, backendNodeId, 'function () { return typeof this.value === "string" ? this.value : String(this.value ?? ""); }', [], options);
    return { ok: true, value: String(value ?? '') };
  } catch (failure) {
    return { ok: false, reason: failure instanceof Error ? failure.message : String(failure) };
  }
}

/**
 * Re-read the control until the value settles, inside what is left of the call's budget.
 *
 * A `change` handler that puts the old value back runs on the same task as the dispatch, but a
 * framework that re-renders may put it back a tick later. One read taken immediately would call
 * that a success; the short poll is what makes "the page reverted it" observable without making
 * every select pay a fixed sleep.
 *
 * @returns `{ ok: true, value, settled }` or `{ ok: false, reason }`.
 */
async function settledDomValueOf(session, sessionId, backendNodeId, options, expectedValue = undefined) {
  let last = await domValueOf(session, sessionId, backendNodeId, options);
  if (!last.ok) return last;
  // Fast path: value already matches expected immediately after synchronous input/change events.
  if (expectedValue !== undefined && last.value === expectedValue) {
    return { ok: true, value: last.value, settled: true };
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const budget = Number(options().timeoutMs);
    if (!Number.isFinite(budget) || budget < 60) break;
    await new Promise((resolve) => setTimeout(resolve, 35));
    const again = await domValueOf(session, sessionId, backendNodeId, options);
    if (!again.ok) return again;
    const settled = again.value === last.value;
    last = again;
    if (settled) return { ok: true, value: last.value, settled: true };
  }
  return { ok: true, value: last.value, settled: false };
}

/**
 * Whether a `state` step's read already answers the trailing read a caller was going to make.
 *
 * 方案 §6：`browser_actions({ state: true })` 的收尾读与批次里最后一个 `state` 步骤常常是同一个
 * 问题。这个判定只回答"那一次读算不算这次收尾的答案"，规则窄到可以逐条读懂：
 *
 *   - 它必须是**最后一步**：`state` 后面还有 `wait_for` 或点击时，那次读发生在动作之前，
 *     不是动作之后的状态，复用它等于把旧状态当新状态；
 *   - 同一个目标：`tabs create` 会把调用带到一个新页面，旧页面的树不是新页面的答案；
 *   - 同一个规范化查询（filter + 两个预算 + 是否 diff）：`axQueryKey` 用的是 `readAx` 真正
 *     执行的钳制规则，所以"看起来差不多"的两次读不会被当成同一次；
 *   - 同一个文档代次：导航换了文档就重新读，不靠"应该没变"。
 *
 * 任何一条不满足都返回 false，让调用方按原流程重新读——重读一次是花一次采集，用错一次是
 * 一个错误结论。
 *
 * @param lastRead - the receipt's `state` (the read plus `stepIndex`/`targetId`/`queryKey`).
 * @param options - `{ stepCount, targetId, queryKey, documentGeneration }`.
 * @returns whether that read can stand in for the trailing read.
 */
export function isTrailingStateReusable(lastRead, options = {}) {
  if (lastRead === null || typeof lastRead !== 'object') return false;
  const stepCount = Number(options.stepCount);
  if (!Number.isFinite(stepCount) || Number(lastRead.stepIndex) !== stepCount - 1) return false;
  if (String(lastRead.targetId ?? '') !== String(options.targetId ?? '')) return false;
  if (String(lastRead.queryKey ?? '') !== String(options.queryKey ?? '')) return false;
  if (String(lastRead.documentGeneration ?? '') !== String(options.documentGeneration ?? '')) return false;
  return Array.isArray(lastRead.nodes);
}

/**
 * 整批预检：在发出第一条命令之前，把整批步骤看一遍。
 *
 * 没有这一步时，"第 5 步写错了"要等前 4 步已经在页面上发生之后才知道——那时页面已经不是干净
 * 状态，而调用方以为这次调用"没做什么"。严格后台的批次因此先整体检查形状：未知动作、缺必填
 * 字段、未知的 tabs/window 子操作，都在**一个命令都没发**的时候就拒绝。
 *
 * 它不预判页面会不会接受这次点击，只回答"这批步骤本身能不能被理解"。
 *
 * @param steps - `browser_actions` 的 `steps`。
 * @param options.strict - 严格后台描述符（可选）；严格模式额外拒绝它承诺不了的东西（窗口显隐）。
 * @returns `{ ok, code, index, reason }`；`ok:false` 时整批拒绝，`index` 是出问题那一步。
 */
export function precheckBrowserSteps(steps, { strict = null } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const refuse = (index, reason) => ({ ok: false, code: 'BROWSER_BATCH_REFUSED', index, reason });
  for (const [index, step] of list.entries()) {
    const action = String(step?.action ?? '').toLowerCase();
    if (!BROWSER_ACTIONS.includes(action)) {
      return refuse(index, `第 ${index} 步的动作名是 ${JSON.stringify(action)}，这一版不认识（它认识：${BROWSER_ACTIONS.join(', ')}）。整批预检先做，所以一个命令都没有发出去。`);
    }
    if (action === 'dialog' && typeof step.accept !== 'boolean') {
      return refuse(index, `第 ${index} 步是 dialog，却没有说 accept: true 还是 false。整批预检先做，一个命令都没有发出去。`);
    }
    if (action === 'navigate' && String(step.url ?? '') === '') {
      return refuse(index, `第 ${index} 步是 navigate，却没有 url。整批预检先做，一个命令都没有发出去。`);
    }
    if (action === 'wait' && !browserWaitMs(step)) {
      return refuse(index, `Step ${index} (wait) needs exactly one of seconds (0.05–30) or ms (integer 50–30000).`);
    }
    if (action === 'upload' && !(Array.isArray(step.files) && step.files.some((one) => String(one) !== ''))) {
      return refuse(index, `第 ${index} 步是 upload，却没有给出任何一个文件路径。整批预检先做，一个命令都没有发出去。`);
    }
    if (action === 'press' && String(step.key ?? '') === '') {
      return refuse(index, `第 ${index} 步是 press，却没有 key（例如 "Enter"、"Tab"）。整批预检先做，一个命令都没有发出去。`);
    }
    if (action === 'tabs') {
      const operation = String(step.operation ?? 'list').toLowerCase();
      if (!['list', 'create', 'activate', 'close'].includes(operation)) {
        return refuse(index, `第 ${index} 步的 tabs 操作是 ${JSON.stringify(operation)}，这一版认识的是 list / create / activate / close。整批预检先做，一个命令都没有发出去。`);
      }
    }
    if (action === 'window') {
      const operation = String(step.op ?? 'state').toLowerCase();
      if (!['state', 'minimize', 'restore', 'map'].includes(operation)) {
        return refuse(index, `第 ${index} 步的 window 操作是 ${JSON.stringify(operation)}，这一版认识的是 state / minimize / restore / map。整批预检先做，一个命令都没有发出去。`);
      }
      if (strict !== null && operation !== 'state') {
        return refuse(index, `第 ${index} 步要 ${operation} 窗口，而严格后台的无头实例没有可显隐的窗口：这个承诺给不出来，整批在发出任何命令之前被拒绝。`);
      }
    }
  }
  return { ok: true, code: 'BATCH_OK', index: -1, reason: '' };
}

/**
 * Run a sequence of browser actions in one call.
 *
 * @param session - the BrowserSession holding the references.
 * @param args - `{ targetId, steps, timeoutMs, signal }`.
 * @returns the receipt: what ran, what was sent, what was verified, and where to continue.
 */
export async function runActions(session, args, hooks = {}) {
  const startedAt = Date.now();
  // 方案 P2-5 的显隐：宿主注入一个窗口控制函数（它知道本会话启动的是哪个浏览器）；没有注入时
  // `window` 动作明确报"这个宿主不提供"，而不是假装成功。
  const windowControl = hooks !== null && typeof hooks === 'object' && typeof hooks.window === 'function' ? hooks.window : null;
  // 严格后台（方案附录第 4 项）：只有显式传入 `strict` 才走新路径；未传 / null 时下面每一处
  // 都与原来逐字节一致。描述符自相矛盾（例如 allowActivateTarget:true）在这里就是一次拒绝。
  const { strict, problem: strictProblem } = parseStrictDescriptor(hooks !== null && typeof hooks === 'object' ? hooks.strict : null);
  const steps = Array.isArray(args.steps) ? args.steps : [];
  const totalMs = effectiveActionBudget(args.timeoutMs, steps);
  const deadline = Math.min(startedAt + totalMs, args.deadlineAt ?? Infinity);
  const assertWaitLive = () => {
    if (args.signal?.reason?.code === 'DEADLINE_EXCEEDED')
      throw new CdpError('the call budget ran out while waiting', 'DEADLINE_EXCEEDED', { deadlineExceeded: true });
    if (args.signal?.aborted) throw new CdpError('the call was cancelled while waiting', 'CDP_CANCELLED', { canceled: true });
  };
  const pause = async ms => {
    if (ms > 0) {
      try { await delay(ms, undefined, { signal: args.signal ?? undefined }); }
      catch (error) { assertWaitLive(); throw error; }
    }
    assertWaitLive();
  };
  const performed = [];
  const verification = [];
  /**
   * 提交守卫的接线（契约 r6 §25）。**它是注入项，不是新依赖**：
   *
   *   · 没有 `hooks.guard` 时，下面每一个提交点都走接线前的代码路径——不探针、不记账、回执不多
   *     一个字段，`browser-actions-test.mjs` 的既有用例逐条不变；
   *   · `hooks.submit` 是可选的动作身份（`sessionId` / `taskId` / `tool` / `actionHash` /
   *     `readBack`）。缺省时用会话自己的 key 与"这次提交本身"算出来的键：守卫问的是"同一个提交
   *     是不是发过第二遍"，不是调用方给的编号。
   */
  const guardHooks = hooks !== null && typeof hooks === 'object' ? hooks : {};
  const submitGuard = guardHooks.guard !== null && typeof guardHooks.guard === 'object'
    && typeof guardHooks.guard.before === 'function'
    ? guardHooks.guard
    : null;
  const submitHook = guardHooks.submit !== null && typeof guardHooks.submit === 'object' ? guardHooks.submit : {};
  /** 这次调用里每一次被识别的提交，连同它的两个独立事实（发没发出去 / 结果确不确认）。 */
  const submissions = [];
  /** 守卫在派发之前拒绝的那一笔：回执据此给出 `delivery:'not_sent'` + `outcomeConfirmed:true`。 */
  let submitRefused = null;
  /** 已经拿到 `submissionId`、还没登记结局的那一笔（异常路径用它补登记）。 */
  let inFlightSubmission = null;
  /** 这一笔提交有没有真的碰过页面：在第一条写命令**发出去之前**置真，之后出错都算"可能已发生"。 */
  let submitDispatched = false;
  /** 本批填过字段（"填完之后的提交"这一形态的旁证，不参与判定）。 */
  let filledInBatch = false;
  /**
   * 提交探针用的**原样连接**（在 `assertDispatch` 的代理之前取到）。
   *
   * 探针只是读这个控件"是不是提交控件"（`tagName` / `type` / `form`），不发输入、也不改页面；
   * 走代理会让它被记成一条写命令（`Runtime.callFunctionOn`），而 `dispatchedWrites` 决定
   * "这次失败是没发出去还是可能已经发出去"——一条只读探针不该把一次被拒的派发记成"可能已发生"。
   */
  const submitProbeConnection = session.connection;
  /**
   * 验证阶段花了多少毫秒（方案 4.9 的 `verifyMs`）。
   *
   * 只累计**验证性读取**：`:hover`、DOM 最终值、wait_for 的条件轮询。派发本身不算 ——
   * "点完又读了 12 ms 才敢说成功"与"点击本身 12 ms"是两件事，混在一起就没人能定位慢在哪。
   */
  let verifyMs = 0;
  const measuredVerify = async (fn) => {
    const beganAt = performance.now();
    try {
      return await fn();
    } finally {
      verifyMs += performance.now() - beganAt;
    }
  };
  let failedAt = -1;
  let actionSent = false;
  let dispatchedWrites = 0;
  let stepWritesBefore = 0;
  let stepSentBefore = false;
  let currentStep = null;
  let currentIndex = -1;
  // Per-call facade: never replace the shared connection's send method during concurrent reads.
  if (typeof hooks.assertDispatch === 'function') {
    const originalSession = session;
    const connection = session.connection;
    const guardedConnection = new Proxy(connection, {
      get(target, key) {
        // 严格后台在 attach 之前也过一遍断言：拒绝时连一条 CDP 会话都不会建立（要的是"没发出去"，
        // 不是"发了但没效果"）。默认路径不进这条分支，钩子调用次数与原来完全一致。
        if (strict !== null && key === 'attach' && typeof target.attach === 'function') {
          const attach = target.attach.bind(target);
          return async (targetId, attachOptions = {}) => {
            try {
              await hooks.assertDispatch({
                method: 'Target.attachToTarget',
                params: { targetId },
                targetId: String(targetId ?? boundTarget),
                signal: args.signal,
                step: currentStep,
                action: String(currentStep?.action ?? ''),
                index: currentIndex,
                mutating: false,
                strict,
              });
            } catch (refusal) {
              const error = refusal instanceof Error ? refusal : new Error(String(refusal));
              error.dispatchRefused = true;
              throw error;
            }
            return attach(targetId, attachOptions);
          };
        }
        if (key !== 'send') {
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (method, params = {}, sendOptions = {}) => {
          // Release of an already held button is cleanup, even after cancellation/revocation.
          const cleanup = method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased'
            || method === 'Input.dispatchKeyEvent' && params.type === 'keyUp'
            || method === 'Runtime.releaseObject'
            || method === 'Page.setInterceptFileChooserDialog' && params.enabled === false;
          const mutating = !cleanup && WRITE_COMMAND.test(method);
          const pass = async () => {
            if (!cleanup) {
              // 派发那一刻再问一次：模式、代次、目标、取消、ref。它抛错（同步或异步）就**不发送**。
              try {
                await hooks.assertDispatch({
                  method,
                  params,
                  targetId: boundTarget,
                  signal: args.signal,
                  step: currentStep,
                  action: String(currentStep?.action ?? ''),
                  index: currentIndex,
                  mutating,
                  strict,
                });
              } catch (refusal) {
                const error = refusal instanceof Error ? refusal : new Error(String(refusal));
                error.dispatchRefused = true;
                throw error;
              }
            }
            if (mutating) dispatchedWrites++;
            return connection.send(method, params, sendOptions);
          };
          return pass();
        };
      },
    });
    session = new Proxy(originalSession, { get(target, key, receiver) { return key === 'connection' ? guardedConnection : Reflect.get(target, key, receiver); } });
  }
  let outcome = 'completed';
  let status;
  let error = '';
  /** 严格后台的失败码：默认路径不写这个字段，回执逐字节保持原样。 */
  let failedCode = '';
  /** A press that has gone out and not been answered by a release yet, so it can be unwound. */
  let held = null;
  const baseReceipt = () => ({
    performed: [...performed],
    verification: [...verification],
    verifyMs: Math.round(verifyMs),
    failedAt,
    actionSent,
    outcome,
    error,
  });
  let boundTarget = String(args.targetId);
  let sessionId;
  /** The last `state` step's read, so a receipt can carry it without a second call. */
  let lastStateRead = null;
  /**
   * 整批 / 描述符级的拒绝回执：一个命令都没有发出去，而且要能说清是哪一步、为什么。
   * 只有严格路径会用到（默认路径不会在任何命令前整批拒绝）。
   */
  const refusedReceipt = (code, reason, index) => ({
    ...baseReceipt(),
    outcome: 'failed',
    actionSent: false,
    failedAt: index,
    error: reason,
    code,
    refused: true,
    state: null,
    nextStep: index < 0 ? 0 : index,
    budgetMs: totalMs,
    elapsedMs: Date.now() - startedAt,
  });
  const options = () => ({ timeoutMs: Math.max(250, deadline - Date.now()), signal: args.signal });
  const resolveCachedBounds = async (layout) => {
    const view = layout?.cssLayoutViewport ?? layout?.layoutViewport;
    if (view?.clientWidth > 0 && view?.clientHeight > 0) {
      const next = { targetId: boundTarget, width: view.clientWidth, height: view.clientHeight, at: performance.now() };
      session._viewportBounds = next;
      return next;
    }
    const cached = session._viewportBounds;
    if (cached && cached.targetId === boundTarget && performance.now() - cached.at < 3000) return cached;
    try {
      const metrics = await session.connection.send('Page.getLayoutMetrics', {}, { sessionId, ...options() });
      const v = metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
      if (v?.clientWidth > 0 && v?.clientHeight > 0) {
        const next = { targetId: boundTarget, width: v.clientWidth, height: v.clientHeight, at: performance.now() };
        session._viewportBounds = next;
        return next;
      }
    } catch { /* ignore */ }
    return null;
  };
  const movePointer = async (point, kind, button, layout, dy) => {
    const send = ({ x, y }) => session.connection.send('Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, buttons: 0 }, { sessionId, ...options() });
    const preferences = hooks.mousePreferences;
    if (!preferences) {
      await send(point);
      session.lastPointer.set(boundTarget, point);
      return;
    }
    const bounds = await resolveCachedBounds(layout);
    if (!bounds) {
      await send(point);
      session.lastPointer.set(boundTarget, point);
      return;
    }
    const clampedEnd = {
      x: Math.max(0, Math.min(bounds.width - 1, Math.round(point.x))),
      y: Math.max(0, Math.min(bounds.height - 1, Math.round(point.y))),
    };
    const from = session.lastPointer.get(boundTarget) ?? { x: Math.round(bounds.width / 2), y: Math.round(bounds.height / 2) };
    // Fast non-blocking mode (default): jump straight to target in 0ms; send only endpoints for frontend Bezier tweening.
    if (preferences.humanMouseMode === 'off' || preferences.reducedMotion) {
      if (preferences.backgroundVirtualCursor !== false) {
        const track = cursorTrack(kind, button, from, { durationMs: 0, points: [{ ...clampedEnd, dtMs: 0 }] }, bounds);
        hooks.onCursorTrack?.({
          ...track,
          tween: !preferences.reducedMotion,
          targetId: boundTarget,
          reducedMotion: preferences.reducedMotion === true,
          ...(dy === undefined ? {} : { dy }),
        });
      }
      await send(clampedEnd);
      session.lastPointer.set(boundTarget, clampedEnd);
      return;
    }
    const trajectory = generateHumanTrajectory({
      fromX: from.x, fromY: from.y, toX: clampedEnd.x, toY: clampedEnd.y, speed: preferences.humanMouseMode,
      reducedMotion: preferences.reducedMotion, stepIntervalMs: 28, maxDurationMs: Math.max(0, deadline - Date.now() - 100),
    });
    trajectory.points = trajectory.points.map(p => ({ ...p,
      x: Math.max(0, Math.min(bounds.width - 1, p.x)), y: Math.max(0, Math.min(bounds.height - 1, p.y)),
    }));
    const started = performance.now();
    if (preferences.backgroundVirtualCursor) hooks.onCursorTrack?.({ ...cursorTrack(kind, button, from, trajectory, bounds),
      targetId: boundTarget, reducedMotion: preferences.reducedMotion, ...(dy === undefined ? {} : { dy }) });
    let due = 0;
    for (const stepPt of trajectory.points) {
      due += stepPt.dtMs;
      const wait = due - (performance.now() - started);
      if (wait > 0) await delay(wait, undefined, { signal: args.signal });
      if (Date.now() >= deadline) throw new CdpError('pointer motion exceeded the action budget', 'DEADLINE_EXCEEDED');
      await send(stepPt);
      session.lastPointer.set(boundTarget, stepPt);
    }
  };
  /** Release anything this call is still holding, on a channel that is not being cancelled. */
  const releaseHeld = async () => {
    const heldNow = held;
    held = null;
    if (heldNow === null) return;
    try {
      await session.connection.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: heldNow.x,
        y: heldNow.y,
        button: heldNow.button,
        clickCount: 1,
        // CDP's `buttons` is the set of buttons *still* down: a release clears its bit (§5.11).
        buttons: 0,
      }, { sessionId: heldNow.sessionId, timeoutMs: 750 });
    } catch { /* the page is gone; the receipt already says the click was not completed */ }
  };

  /* ------------------------------------------------- 提交守卫（契约 r6 §25） ---- */

  /**
   * 这一次动作算不算"网页提交"（§25 那个"真正会提交的那一步"）。
   *
   * 三种形态在这里汇成同一件事：`click` 命中提交控件、`press` 的 Enter、以及"填完之后的那次提交"
   * ——后者就是同一个 click/press，`afterFill` 只是旁证。识别**只在注入守卫时发生**：不注入时这里
   * 立刻返回 null，一条探针命令都不会发。
   *
   * 探针读不出来时按"这是提交"处理：把一次真提交当成普通点击放过去，正是这一层要防的事；
   * 而多拦一次普通点击的代价只是"同一个点击不许连发两遍"。
   *
   * @param identity - 已经解析过的引用（`press` 没给 ref 时是 null）。
   * @param action - `click` / `press`。
   * @param step - 这一步的原始描述。
   * @returns `{ action, kind, backendNodeId, role, name, afterFill, key }` 或 null。
   */
  const submitIntentOf = async (identity, action, step) => {
    if (submitGuard === null) return null;
    const base = {
      action,
      backendNodeId: Number(identity?.backendNodeId ?? 0),
      role: String(identity?.role ?? ''),
      name: String(identity?.name ?? ''),
      afterFill: filledInBatch === true,
      key: '',
    };
    if (action === 'press') {
      const key = String(step?.key ?? '');
      if (key !== 'Enter' && key !== 'NumpadEnter') return null;
      if (!base.afterFill) {
        try {
          const result = base.backendNodeId > 0
            ? await callOnNode({ connection: submitProbeConnection }, sessionId, base.backendNodeId,
              'function () { return Boolean(this.form || this.closest?.("form")); }', [], options())
            : (await submitProbeConnection.send('Runtime.evaluate', {
              expression: 'Boolean(document.activeElement?.form || document.activeElement?.closest?.("form"))',
              returnByValue: true,
            }, { sessionId, ...options() }))?.result?.value;
          if (result === false) return null;
        } catch { /* An unavailable read cannot rule out a real form submission. */ }
      }
      return { ...base, kind: 'form-enter', key };
    }
    if (action !== 'click' || base.backendNodeId <= 0) return null;
    const role = base.role.toLowerCase();
    if (NON_SUBMIT_ROLES.has(role) || (!base.afterFill && role !== '' && role !== 'button' && role !== 'generic')) return null;
    let probed = null;
    try {
      probed = await callOnNode({ connection: submitProbeConnection }, sessionId, base.backendNodeId, `function () { ${SUBMIT_PROBE_MARK}
        const el = this;
        const tag = String(el.tagName || '').toLowerCase();
        const declared = String((el.getAttribute ? el.getAttribute('type') : el.type) || '').toLowerCase();
        const form = el.form ?? (el.closest ? el.closest('form') : null);
        const submit = (tag === 'input' && (declared === 'submit' || declared === 'image'))
          || (tag === 'button' && (declared === '' || declared === 'submit') && form !== null);
        return { submit: submit === true, form: form !== null };
      }`, [], options());
    } catch {
      probed = { unprobed: true };
    }
    if (probed !== null && probed !== undefined && probed.unprobed !== true && probed.submit !== true) return null;
    return {
      ...base,
      kind: probed?.unprobed === true ? 'unprobed' : probed.form === true ? 'form-submit' : 'submit-control',
    };
  };

  /**
   * 问一次"这一次提交现在能不能发"（§25 第 1 条：**先问再发**）。
   *
   * 守卫说不行时返回 `ok:false`，调用方立刻 break —— `Input.dispatch*` 一次都不会被调用。
   * 注意这里**不**替被拒的那一笔调 `after`：`before` 的拒绝属于别人一条还占位的记录，
   * 拿它的 `submissionId` 去登记 `refused` 会当场把那个位子退掉，等于自己解开要防的那把锁。
   */
  const submitBefore = async (intent, index) => {
    const actionHash = String(submitHook.actionHash ?? submitActionHashOf(intent, boundTarget));
    const submission = {
      step: index,
      action: intent.action,
      kind: intent.kind,
      // "填完之后的那次提交"：同一个 click/press，`afterFill` 只是旁证，不参与判定。
      afterFill: intent.afterFill === true,
      actionHash,
      submissionId: null,
      code: '',
      actionSent: false,
      outcomeConfirmed: false,
      outcome: null,
      afterCode: '',
      readBackRequired: false,
      readBack: null,
      resolveCode: '',
      verdict: null,
      retryAllowed: false,
      note: '',
    };
    submissions.push(submission);
    let decision;
    try {
      decision = await submitGuard.before({
        sessionId: String(submitHook.sessionId ?? session?.sessionKey ?? ''),
        taskId: String(submitHook.taskId ?? ''),
        tool: String(submitHook.tool ?? 'browser_actions'),
        actionHash,
        targetFingerprint: {
          targetId: String(boundTarget),
          documentGeneration: String(session.documentGenerations?.get(String(boundTarget)) ?? ''),
          backendNodeId: Number(intent.backendNodeId ?? 0),
          role: String(intent.role ?? ''),
        },
      });
    } catch (failure) {
      decision = { ok: false, code: 'SUBMIT_BEFORE_FAILED', reason: `the submit guard threw before dispatch (${failure?.message ?? failure}): nothing was sent` };
    }
    submission.code = String(decision?.code ?? '');
    submission.note = String(decision?.reason ?? '');
    if (decision?.ok !== true) {
      // 被拒 = 这一次提交什么都没发出去，结果是确定的：`actionSent:false` + `outcomeConfirmed:true`。
      submission.outcome = 'refused';
      submission.outcomeConfirmed = true;
      submitRefused = submission;
      return { ok: false, submission };
    }
    submission.submissionId = String(decision?.submissionId ?? '');
    inFlightSubmission = submission;
    return { ok: true, submission };
  };

  /**
   * 派发之后登记结局（`after`）。
   *
   * `ok` 要的是"结果已被确认"，而命令刚发出去时还没有任何页面证据——所以这里登记的是 `unknown`，
   * 由随后的尾读用 `resolve` 定案。把"发出去了"写成 `ok` 就是替页面说话。
   */
  const submitAfter = async (submission, outcomeName) => {
    if (submitGuard === null || submission === null || typeof submission !== 'object') return null;
    if (submission.submissionId === null || submission.submissionId === '') return null;
    // 已经登记过结局的一笔不再登记第二次：守卫会（正确地）拒绝，而回执里那句"第二次登记"只会
    // 盖掉第一次的真结局。
    if (submission.outcome !== null) return null;
    submission.outcome = outcomeName;
    submission.actionSent = outcomeName !== 'refused';
    if (typeof submitGuard.after !== 'function') return null;
    let recorded;
    try {
      recorded = await submitGuard.after({ submissionId: submission.submissionId, outcome: outcomeName });
    } catch (failure) {
      recorded = { ok: false, code: 'SUBMIT_AFTER_FAILED', readBackRequired: true, reason: String(failure?.message ?? failure) };
    }
    submission.afterCode = String(recorded?.code ?? '');
    submission.readBackRequired = recorded?.readBackRequired === true;
    // `refused`（命令没发出去）是唯一"结果确定"的结局；`failed` / `unknown` 都还占着位子。
    if (outcomeName === 'refused') submission.outcomeConfirmed = true;
    return recorded;
  };

  /**
   * 尾读之后结案（`resolve`）。**只有读回能证明"没发生"（`proved:'not-applied'`）才放开重发**；
   * `inconclusive` 与"根本没做读回"一律保留 `SUBMIT_STILL_UNKNOWN`。
   */
  const submitResolve = async (submission, readBack) => {
    if (submitGuard === null || submission === null || typeof submission !== 'object') return null;
    if (submission.submissionId === null || submission.submissionId === '') return null;
    const proof = readBack !== null && typeof readBack === 'object' ? readBack : { attempted: false, proved: null };
    submission.readBack = proof.attempted === true ? String(proof.proved ?? '') : 'none';
    if (typeof submitGuard.resolve !== 'function') {
      submission.resolveCode = 'SUBMIT_RESOLVE_UNAVAILABLE';
      submission.verdict = proof.attempted === true && String(proof.proved) === 'applied' ? 'applied' : 'unknown';
      submission.outcomeConfirmed = submission.verdict === 'applied';
      return null;
    }
    let settled;
    try {
      settled = await submitGuard.resolve({ submissionId: submission.submissionId, readBack: proof });
    } catch (failure) {
      settled = { ok: false, code: 'SUBMIT_RESOLVE_FAILED', verdict: 'unknown', retryAllowed: false, reason: String(failure?.message ?? failure) };
    }
    submission.resolveCode = String(settled?.code ?? '');
    submission.verdict = String(settled?.verdict ?? 'unknown');
    submission.retryAllowed = settled?.retryAllowed === true;
    submission.outcomeConfirmed = submission.verdict === 'applied';
    if (typeof settled?.reason === 'string' && settled.reason !== '') submission.note = settled.reason;
    return settled;
  };

  /**
   * 这一次提交之后的"读回"。两个来源，优先级从高到低：
   *
   *   1. 注入的 `submit.readBack`：比本批更晚的一次观察（可能跨调用），它说 `not-applied` 才算证据；
   *   2. 本批自己的 `verify` 读：**找到**那段文本就是"生效"的证据；**没找到**只说明没找到——
   *      证明不了"没发生"，所以是 `inconclusive`，而不是 `not-applied`。
   */
  const submitReadBackOf = async (submission, verified) => {
    if (typeof submitHook.readBack === 'function') {
      try {
        const provided = await submitHook.readBack({
          submissionId: submission?.submissionId ?? null,
          step: submission?.step ?? -1,
          action: String(submission?.action ?? ''),
          targetId: String(boundTarget),
          verified: verified === undefined ? null : verified,
        });
        if (provided !== null && typeof provided === 'object') return provided;
      } catch (failure) {
        return { attempted: false, proved: null, evidence: `the injected read-back threw: ${String(failure?.message ?? failure)}` };
      }
      return { attempted: false, proved: null };
    }
    if (verified === true) {
      return { attempted: true, proved: 'applied', evidence: 'the step\'s own verify read found what it was told to look for' };
    }
    if (verified === false) {
      return { attempted: true, proved: 'inconclusive', evidence: 'the step\'s verify read did not find its text, which is not proof the submission did not happen' };
    }
    return { attempted: false, proved: null };
  };

  /**
   * 守卫拒绝的收尾：把这一步记成"什么都没发出去"，并把码与原因写进回执。
   * 回执成型处（末尾）按 `submitRefused` 给出 `delivery:'not_sent'` + `outcomeConfirmed:true`。
   */
  const refuseSubmit = (submission, index) => {
    const code = String(submission?.code ?? 'SUBMIT_ALREADY_SENT');
    const reason = String(submission?.note ?? '');
    failedAt = index;
    outcome = 'failed';
    error = `the submission was not sent (${code})${reason === '' ? '' : `: ${reason}`}`;
    performed.push(`step ${index} was a submission, and it was not sent (${code})`);
    verification.push({ step: index, kind: 'submission', status: 'not_sent', note: `${code}${reason === '' ? '' : `: ${reason}`}` });
  };

  /**
   * §25 的两个独立事实，不合并成一句话：
   * `delivery` 说"有没有命令到达页面"，`outcomeConfirmed` 说"这一笔提交的结果确不确定"。
   */
  const submitFacts = () => {
    if (submissions.length === 0) {
      // 这次调用里没有一次可识别的提交：没发任何命令是确定的，发了就说不出来。
      return { delivery: actionSent ? 'dispatched' : 'not_sent', outcomeConfirmed: actionSent !== true };
    }
    const sent = submissions.filter((one) => one.actionSent === true);
    // 一笔都没发出去（被守卫拒了，或发出去之前就抛了）也是确定的事实。
    const nothingSent = sent.length === 0;
    const allApplied = sent.length > 0 && sent.every((one) => one.verdict === 'applied');
    return {
      delivery: actionSent !== true ? 'not_sent' : allApplied ? 'executed' : 'unknown',
      outcomeConfirmed: nothingSent || allApplied,
    };
  };

  try {
      // 严格后台的两次"发出去之前"：描述符先自洽，整批再预检。两者都在 attach 之前。
      if (strictProblem !== '') return refusedReceipt('BROWSER_STRICT_BAD_DESCRIPTOR', strictProblem, 0);
      if (strict !== null) {
        const precheck = precheckBrowserSteps(steps, { strict });
        if (!precheck.ok) return refusedReceipt(precheck.code, precheck.reason, precheck.index);
      }
      try {
        sessionId = await session.prepare(boundTarget, ['Page'], options());
      } catch (attachFailure) {
        // 派发检查在 attach / Page.enable 之前就能拒绝：那时一个命令都没发出去，不该被记成"半路
        // 失败"的一步，而应是整次调用被拒绝。默认路径保持原来的抛错语义。
        if (strict !== null && attachFailure?.dispatchRefused === true) {
          return refusedReceipt('BROWSER_DISPATCH_REFUSED', `派发前的检查拒绝了这次调用（${attachFailure.message}）：连 attach 与 Page.enable 都没有发出去。`, 0);
        }
        throw attachFailure;
      }
      for (const [index, step] of steps.entries()) {
        currentStep = step;
        currentIndex = index;
        stepWritesBefore = dispatchedWrites;
        stepSentBefore = actionSent;
        // 每一笔提交各自记"有没有碰过页面"：上一笔的结果不能替这一笔说话。
        submitDispatched = false;
        const action = String(step?.action ?? '').toLowerCase();
        /**
         * 导航或新 target 出现之后重核：实例（CDP 会话还映射到这个 target 吗）、文档（代次变了
         * 没有）、引用（旧引用在 `invalidateTarget` 里已作废）。核对不上就停在这里，不继续发。
         */
        const recheckBinding = async (reason) => {
          if (hooks !== null && typeof hooks === 'object' && typeof hooks.recheckBinding === 'function') {
            try {
              await hooks.recheckBinding({
                reason,
                targetId: String(boundTarget),
                cdpSessionId: String(sessionId ?? ''),
                documentGeneration: String(session.documentGenerations?.get(String(boundTarget)) ?? ''),
                stepIndex: index,
                step,
                strict,
              });
            } catch (bindFailure) {
              throw new CdpError(`the binding could not be re-checked after ${reason}: ${bindFailure?.message ?? bindFailure}. No further step was sent.`, 'BROWSER_BINDING_RECHECK_FAILED');
            }
          }
          if (strict === null) return;
          const mapped = typeof session.targetForSession === 'function'
            ? String(session.targetForSession(String(sessionId ?? '')) ?? '')
            : '';
          if (mapped !== '' && mapped !== String(boundTarget)) {
            throw new CdpError(`严格后台在这个 target 上操作，而 CDP 会话现在映射到 ${mapped}：页面已经被换掉了，旧引用与旧文档都不算数。No further step was sent.`, 'BROWSER_BINDING_CHANGED');
          }
        };
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          failedAt = index;
          outcome = 'deadline';
          error = `the call's ${totalMs} ms budget ran out before step ${index}; the steps before it did run`;
          break;
        }
        // A cancelled call starts no further step: the signal is what the session revoke, the
        // chip's off switch and the caller's own timeout all arrive on (§5.1).
        if (args.signal !== undefined && args.signal !== null && args.signal.aborted === true) {
          failedAt = index;
          outcome = 'cancelled';
          error = `the call was cancelled before step ${index}${actionSent ? '; the steps before it did run' : ''}`;
          break;
        }
        try {
          if (!BROWSER_ACTIONS.includes(action)) {
            throw new CdpError(`unknown action "${action}" (this build understands: ${BROWSER_ACTIONS.join(', ')})`, 'BAD_REQUEST');
          }
          if (action === 'wait') {
            const requestedMs = browserWaitMs(step);
            const waitStarted = Date.now();
            const available = Math.max(0, deadline - waitStarted);
            if (!requestedMs) throw new CdpError('wait needs exactly one of seconds or ms within range', 'BAD_REQUEST');
            let truncated = requestedMs > available;
            try { await pause(Math.min(requestedMs, available)); }
            catch (error) {
              if (!error.deadlineExceeded) throw error;
              truncated = true;
            }
            const waitedMs = Date.now() - waitStarted;
            performed.push(`wait ${waitedMs}ms`);
            verification.push({ step: index, kind: 'wait', status: truncated ? 'timeout' : 'ok', note: `paused ${waitedMs}ms` });
            if (truncated) throw new CdpError('the call budget ran out before the wait completed', 'DEADLINE_EXCEEDED', { deadlineExceeded: true });
            continue;
          }
          const dialog = session.connection.dialogs?.get(sessionId);
          if (action === 'dialog') {
            if (dialog === undefined) throw new CdpError('No native dialog is open in this tab. Read the page again.', 'BROWSER_NO_DIALOG');
            if (typeof step.accept !== 'boolean') throw new CdpError('dialog requires accept: true or false', 'BAD_REQUEST');
            if (step.prompt_text !== undefined && (dialog.type !== 'prompt' || !step.accept)) {
              throw new CdpError('prompt_text is only used when accepting a JavaScript prompt', 'BAD_REQUEST');
            }
            actionSent = true;
            await session.connection.send('Page.handleJavaScriptDialog', {
              accept: step.accept,
              ...(step.prompt_text === undefined ? {} : { promptText: step.prompt_text }),
            }, { sessionId, ...options() });
            performed.push(`${step.accept ? 'accepted' : 'dismissed'} the ${dialog.type} dialog`);
            continue;
          }
          if (dialog !== undefined) throw dialogOpenError(dialog);
          await session.prepare(boundTarget, ['DOM', 'Runtime', 'Accessibility'], options());
          if (action === 'navigate') {
            const url = String(step.url ?? '');
            if (url === '') throw new CdpError('navigate needs a url', 'BAD_REQUEST');
            actionSent = true;
            // Registered before the navigation is sent, so a load that happens while the command
            // is still in flight is not missed (§5.11).
            const load = startLoadWait(session, sessionId, { budgetMs: Math.min(remaining, 8000), signal: args.signal });
            let navigated;
            try {
              navigated = await session.connection.send('Page.navigate', { url }, { sessionId, ...options() });
            } catch (sendFailure) {
              load.cancel();
              throw sendFailure;
            }
            const how = await load.promise;
            if (how instanceof CdpError) throw how;
            if (how === 'cancelled') {
              throw new CdpError(`the navigation to ${url} was sent, and the call was cancelled while waiting for it to load`, 'CDP_CANCELLED', { canceled: true, actionSent: true, outcomeUnknown: true });
            }
            if (how === 'disconnected') {
              throw new CdpError(`the navigation to ${url} was sent, and the connection went away before it loaded`, 'CDP_DISCONNECTED', { actionSent: true, outcomeUnknown: true });
            }
            // A navigate whose document was replaced invalidates the references minted before it;
            // the loader id of the new document is what the next read will bind to.
            session.invalidateTarget(String(boundTarget), 'the page navigated');
            // 严格后台：导航之后先重核实例与文档，再决定后面还能不能继续发命令。
            await recheckBinding('navigation');
            performed.push(`navigate ${url} (${loadWaitNote(how)})`);
            verification.push({ step: index, kind: 'navigation', status: navigated?.errorText === undefined ? (how === 'loaded' ? 'ok' : 'unconfirmed') : 'failed', note: String(navigated?.errorText ?? (how === 'loaded' ? '' : loadWaitNote(how))) });
            if (navigated?.errorText !== undefined && String(navigated.errorText) !== '') {
              failedAt = index;
              outcome = 'failed';
              error = `the browser refused the navigation: ${navigated.errorText}`;
              break;
            }
            continue;
          }
        if (action === 'state') {
          const query = { filter: step.filter, maxNodes: step.max_nodes, maxChars: step.max_chars };
          const read = await session.readAx({ targetId: boundTarget, ...query, timeoutMs: Math.max(250, deadline - Date.now()), signal: args.signal });
          // 方案 §6：这次读不只是"回执里带着的树"，它还带着**自己在哪一步、问的是哪个问题**。
          // 调用方（index.js 的收尾读）据此判断它是否已经回答了 `state: true` 要问的那一个问题；
          // 没有这层信息，同样的读会被再做一遍，而两次读之间页面可能已经变了。
          // 只活在一次 execute 的生命周期里：不跨调用、不跨会话、不做缓存。
          lastStateRead = {
            ...read,
            stepIndex: index,
            targetId: String(boundTarget),
            queryKey: session.axQueryKey(query),
            readAt: Date.now(),
          };
          performed.push(`state: ${read.returned} of ${read.collected} node(s)${read.truncated ? ', truncated' : ''}`);
          verification.push({ step: index, kind: 'state', status: 'ok', note: `${read.returned} node(s)` });
          continue;
        }
        // click / fill both need a usable reference and a node the protocol can address.
        if (action === 'tabs') {
          // Tab management is page-level work: it goes to the browser, not to a page's session.
          // Closing the tab a call was working in is the one operation that invalidates
          // everything after it, so it is said out loud rather than left to fail obscurely.
          const operation = String(step.operation ?? 'list').toLowerCase();
          const listed = await session.tabs({ timeoutMs: Math.max(500, deadline - Date.now()) });
          if (operation === 'list') {
            performed.push(`tabs: ${listed.map((one) => `${one.id} "${one.title}"`).join('; ') || '(none)'}`);
            verification.push({ step: index, kind: 'target', status: 'ok', note: `${listed.length} page(s) open` });
            continue;
          }
          if (operation === 'create') {
            actionSent = true;
            const url = String(step.url ?? 'about:blank');
            // 严格后台不把新页面带到前台：`background:true` 是同一件事里"界面兼容"的那一半。
            const created = await session.connection.send('Target.createTarget', { url, background: strict !== null }, options());
            const newId = String(created?.targetId ?? '');
            if (newId === '') throw new CdpError(`the browser created no target for ${url}`, 'CDP_PROTOCOL_ERROR');
            // Later steps in this call act on the new tab: a `tabs create` is usually followed by
            // reading or filling the thing it opened.
            session.boundTargetId = newId;
            boundTarget = newId;
            sessionId = await session.prepare(newId, ['Page', 'DOM', 'Runtime', 'Accessibility'], { timeoutMs: Math.max(500, deadline - Date.now()), signal: args.signal });
            await recheckBinding('new-target');
            performed.push(`tabs create ${url} -> ${newId}`);
            verification.push({ step: index, kind: 'target', status: 'ok', note: `bound this call to the new tab ${newId}` });
            continue;
          }
          if (operation === 'activate') {
            const wanted = String(step.tab ?? boundTarget);
            // 严格后台不发送 `Target.activateTarget`：把标签页带到前台正是它承诺不做的事。
            // 这一步退化为"只把这个调用绑定到该页面"，并且如实说它没有把页面提到前台。
            if (strict === null) {
              await session.connection.send('Target.activateTarget', { targetId: wanted }, options());
            }
            session.boundTargetId = wanted;
            boundTarget = wanted;
            sessionId = await session.prepare(wanted, ['Page', 'DOM', 'Runtime', 'Accessibility'], { timeoutMs: Math.max(500, deadline - Date.now()), signal: args.signal });
            await recheckBinding('target-bound');
            performed.push(strict === null ? `tabs activate ${wanted}` : `tabs bind ${wanted} (Target.activateTarget not sent: strict background)`);
            verification.push(strict === null
              ? { step: index, kind: 'target', status: 'not_verified', note: 'the tab was asked to come forward; whether it is on screen is not something this protocol reports' }
              : { step: index, kind: 'target', status: 'not_verified', note: '严格后台只把这次调用绑定到这个标签页，没有发送 Target.activateTarget：页面没有被带到前台，后续步骤也不会激活窗口或抢输入' });
            continue;
          }
          if (operation === 'close') {
            const wanted = String(step.tab ?? boundTarget);
            actionSent = true;
            const closed = await session.connection.send('Target.closeTarget', { targetId: wanted }, options());
            session.connection.detachSession(wanted);
            performed.push(`tabs close ${wanted}${closed?.success === false ? ' (the browser refused)' : ''}`);
            verification.push({ step: index, kind: 'target', status: closed?.success === false ? 'failed' : 'ok', note: closed?.success === false ? 'the browser did not close it' : 'the tab is closed' });
            if (wanted === boundTarget) {
              session.boundTargetId = undefined;
              if (index + 1 < steps.length) {
                failedAt = index;
                outcome = 'failed';
                error = 'that was the tab this call was working in, so the steps after it have no page. Pass another tab and continue.';
                break;
              }
            }
            continue;
          }
          throw new CdpError(`unknown tabs operation "${operation}" (this build understands: list, create, activate, close)`, 'BAD_REQUEST');
        }
        if (action === 'wait_for') {
          // A wait is a *condition*, not a sleep (§12): it re-checks, spends what is left of the
          // call budget, and answers `ok` or `timeout` with what it last saw. A page that never
          // satisfies it fails its step instead of quietly continuing into the next one.
          const condition = step.condition ?? {};
          const wanted = String(condition.name ?? condition.text ?? '');
          const wantedUrl = String(condition.url ?? '');
          if (wanted === '' && wantedUrl === '') {
            throw new CdpError('wait_for needs a condition: a name/text to appear, or a url substring', 'BAD_REQUEST');
          }
          // 方案 §7.2：条件若点名了一个 ref，问题就是"那个节点现在满足吗"——读它一个，而不是每次都
          // 重新收集整棵树再在里面找。没给 ref 的宽泛条件（"页面里有没有这句话"）保持原来的完整语义：
          // 悄悄把它收窄成"某个节点里有"，会让本来就该报 ok 的等待变成 timeout。
          const wantedRef = String(step.ref ?? '');
          const identity = wantedRef === '' ? null : resolveRef(session, wantedRef, boundTarget);
          const haystackOf = (row) => `${row.role} ${row.name} ${row.value}`.toLowerCase();
          const stepLimit = Number.isInteger(step.timeout_ms) ? Date.now() + step.timeout_ms : Infinity;
          const stepDeadline = Math.min(deadline, stepLimit);
          let satisfied = false;
          let lastNote = 'nothing was checked yet';
          while (Date.now() < stepDeadline) {
            assertWaitLive();
            const readOptions = { timeoutMs: Math.max(1, Math.ceil(stepDeadline - Date.now())), signal: args.signal };
            try {
              if (wantedUrl !== '') {
                const evaluated = await session.connection.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, { sessionId, ...readOptions });
                const href = String(evaluated?.result?.value ?? '');
                lastNote = `location.href is ${href}`;
                if (href.includes(wantedUrl)) { satisfied = true; break; }
              } else if (identity !== null) {
                const row = await measuredVerify(() => session.readAxNode(identity, { sessionId, ...readOptions }));
                const matches = row.found === true && (wanted === '' || haystackOf(row).includes(wanted.toLowerCase()));
                lastNote = row.found !== true
                  ? `the node ${wantedRef} is gone (${row.reason ?? 'the browser has no row for it'})`
                  : matches ? `node ${wantedRef} (${row.role} "${row.name}") matches ${JSON.stringify(wanted)}` : `node ${wantedRef} is still ${row.role} "${row.name}", which does not match ${JSON.stringify(wanted)}`;
                if (matches) { satisfied = true; break; }
              } else {
                const read = await measuredVerify(() => session.readAx({ targetId: boundTarget, filter: wanted, maxNodes: 5, detectModal: true, ...readOptions }));
                lastNote = read.nodes.length > 0 ? `${read.nodes.length} node(s) match ${JSON.stringify(wanted)}` : `nothing in the tree matches ${JSON.stringify(wanted)} yet`;
                if (read.nodes.length > 0) { satisfied = true; break; }
                if (read.modal !== undefined) {
                  const name = read.modal === '' ? '' : ` ${JSON.stringify(read.modal)}`;
                  throw new CdpError(`A page dialog${name} is open. Use browser_state to read its controls and decide routine choices. Ask the user first if the choice has significant consequences.`, 'BROWSER_PAGE_MODAL');
                }
              }
            } catch (error) {
              assertWaitLive();
              if (error.code !== 'CDP_TIMEOUT') throw error;
              lastNote = error.message;
              break;
            }
            await pause(Math.min(200, stepDeadline - Date.now()));
          }
          assertWaitLive();
          performed.push(`wait_for ${wanted !== '' ? JSON.stringify(wanted) : wantedUrl}${wantedRef === '' ? '' : ` on ${wantedRef}`} — ${satisfied ? 'satisfied' : 'timed out'}`);
          verification.push({ step: index, kind: 'condition', status: satisfied ? 'ok' : 'timeout', note: lastNote });
          if (!satisfied) {
            failedAt = index;
            outcome = 'failed';
            const limit = stepLimit < deadline ? `the step's timeout_ms (${step.timeout_ms} ms)` : "the call's budget";
            error = `the condition (${wanted !== '' ? JSON.stringify(wanted) : wantedUrl}) did not hold before ${limit} ran out`;
            break;
          }
          continue;
        }
        if (action === 'upload') {
          // The file paths are paths on the machine the browser runs on — which, since the
          // endpoint is loopback only, is this machine. There is no upload over the network here.
          const files = Array.isArray(step.files) ? step.files.map((one) => String(one)).filter((one) => one !== '') : [];
          if (files.length === 0) throw new CdpError('upload needs at least one file path', 'BAD_REQUEST');
          // 路径是**这台机器上**的路径（endpoint 只允许回环，所以浏览器就在这台机器上）。点之前先确认它们
          // 真的存在：一个打错的路径若被送到页面，只会变成"input 里没有那个名字"的困惑，而真正的原因是
          // 调用方写错了路径——在派发之前说清楚，比事后比对强。
          const missing = files.filter((one) => {
            try {
              return statSync(one).isFile() !== true;
            } catch {
              return true;
            }
          });
          if (missing.length > 0) {
            throw new CdpError(`upload cannot use ${missing.length === 1 ? 'this path' : 'these paths'} because nothing is there: ${missing.join(', ')}. The browser reads the file from this machine, so the path has to exist here before the step runs; nothing was sent to the page.`, 'BROWSER_FILE_MISSING', { actionSent: false });
          }
          const identity = resolveRef(session, step?.ref, boundTarget);
          if (String(step.mode ?? 'input') === 'chooser') {
            // 方案 P2-4：有些上传按钮点开之前根本没有 input。顺序不能反——先登记监听、再开拦截、
            // 最后点击；点完才等事件，是为了不把"先点后听"的竞态留给用户。
            const openWaitMs = Math.max(250, Math.min(
              Number.isFinite(Number(step.timeout_ms)) ? Number(step.timeout_ms) : 5000,
              Math.max(250, deadline - Date.now()),
            ));
            let chooser = null;
            const waiters = [];
            const settle = (value) => {
              for (const waiter of waiters.splice(0)) waiter(value);
            };
            const off = session.connection.on('Page.fileChooserOpened', (params, eventSessionId) => {
              if (String(eventSessionId ?? '') !== String(sessionId)) return;
              const frameId = String(params?.frameId ?? '');
              const currentFrame = identity.frameId || session.currentFrames?.get(String(boundTarget)) || '';
              // A chooser opened by another frame is not the one this step asked for.
              if (frameId !== '' && currentFrame !== '' && frameId !== currentFrame) return;
              chooser = {
                frameId,
                mode: String(params?.mode ?? ''),
                backendNodeId: Number(params?.backendNodeId ?? 0),
                // CDP uses mode; older adapters may supply an explicit boolean.
                // Absence is unknown, not a single-file declaration.
                enableMultiple: typeof params?.enableMultiple === 'boolean' ? params.enableMultiple
                  : params?.mode === 'selectMultiple' ? true : params?.mode === 'selectSingle' ? false : null,
              };
              settle(chooser);
            });
            const waitForChooser = (ms) => new Promise((resolve) => {
              if (chooser !== null) { resolve(chooser); return; }
              // 不 unref：这是一次真实等待，调用方在等它的答案；unref 的定时器在进程没有别的句柄时
              // 会让等待永远不结算（测试与嵌入式宿主都会遇到）。清理由 clearTimeout 负责。
              const timer = setTimeout(() => resolve(null), ms);
              waiters.push((value) => { clearTimeout(timer); resolve(value); });
            });
            try {
              await session.connection.send('Page.setInterceptFileChooserDialog', { enabled: true }, { sessionId, ...options() });
              const box = await boxOf(session, sessionId, identity.backendNodeId, options());
              actionSent = true;
              if (box !== null) {
                const point = { x: box.x, y: box.y, button: 'left', clickCount: 1 };
                held = { sessionId, x: box.x, y: box.y, button: 'left' };
                await movePointer(box, 'click', 'left');
                await session.connection.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, buttons: 1 }, { sessionId, ...options() });
                await session.connection.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, buttons: 0 }, { sessionId, ...options() });
                held = null;
              } else {
                await callOnNode(session, sessionId, identity.backendNodeId, 'function () { this.click(); return true; }', [], options());
              }
              const opened = await waitForChooser(openWaitMs);
              if (opened === null) {
                throw new CdpError(
                  `the click on ${identity.role} "${identity.name}" was sent, but no file chooser opened within ${openWaitMs} ms. Either the element does not open one, or it needs a different gesture; nothing was uploaded.`,
                  'BROWSER_CHOOSER_TIMEOUT',
                  { actionSent: true, outcomeUnknown: true },
                );
              }
              if (!(opened.backendNodeId > 0)) {
                throw new CdpError(
                  'the browser opened a file chooser that carries no input element this protocol can address, so the files were not set. This is a native chooser, not an input: use mode input with the input\'s own reference if the page has one, or ask the user to pick the file.',
                  'BROWSER_CHOOSER_UNSUPPORTED',
                  { actionSent: true },
                );
              }
              // 单文件 chooser 与多文件不是同一件事：协议会把多余的文件丢掉（或整条命令失败），而回执若只
              // 说"input 没拿到这些文件"，读的人会去怀疑页面。说清楚是哪一边的限制。
              if (opened.enableMultiple === null) {
                opened.enableMultiple = await callOnNode(session, sessionId, opened.backendNodeId,
                  'function () { return this instanceof HTMLInputElement && this.type === "file" ? this.multiple : null; }', [], options());
                if (typeof opened.enableMultiple !== 'boolean') throw new CdpError(
                  'the chooser does not declare a selection mode and its input cannot be inspected; no files were set',
                  'BROWSER_CHOOSER_UNSUPPORTED', { actionSent: true });
              }
              if (opened.enableMultiple === false && files.length > 1) {
                throw new CdpError(
                  `the file chooser this element opened accepts a single file, and ${files.length} were given. Nothing was set: choose one file, or use an element whose input is declared multiple.`,
                  'BROWSER_CHOOSER_SINGLE_FILE',
                  { actionSent: true },
                );
              }
              // 授权与规则在上一步已经发生；这里才真正把文件放进 input——顺序就是"先答应，再落地"。
              await session.connection.send('DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId }, { sessionId, ...options() });
              const names = await uploadNamesOf(session, sessionId, opened.backendNodeId, options(), strict);
              // 逐个 `includes` 会把"两个同名文件只挂上一个"判成通过：两个期望都等于同一个名字。
              // 按**多重集**比：名字集合相同、个数也相同，才算真的都挂上了。
              const expectedNames = files.map((one) => String(one).split(/[\\/]/).pop()).sort();
              const attachedNames = names.map((one) => String(one)).sort();
              const ok = expectedNames.length === attachedNames.length && expectedNames.every((one, at) => one === attachedNames[at]);
              performed.push(`upload ${files.length} file(s) through the chooser opened by ${identity.role} "${identity.name}"`);
              verification.push({
                step: index,
                kind: 'files',
                status: ok ? 'ok' : 'mismatch',
                note: ok ? `the intercepted input now holds ${JSON.stringify(names)}` : `the intercepted input reports ${JSON.stringify(names)}, not the files that were sent (${JSON.stringify(expectedNames)})`,
              });
              if (!ok) {
                failedAt = index;
                outcome = 'failed';
                error = `the intercepted input did not take the files (it holds ${JSON.stringify(names)})`;
                break;
              }
            } finally {
              // 拦截是全局状态：无论成功、超时还是取消，都必须关掉，否则下一次上传会被吞掉。
              off();
              try {
                await session.connection.send('Page.setInterceptFileChooserDialog', { enabled: false }, { sessionId, timeoutMs: 750 });
              } catch {
                /* the page or the channel is gone; the session teardown clears the rest */
              }
            }
            continue;
          }
          actionSent = true;
          await session.connection.send('DOM.setFileInputFiles', { files, backendNodeId: identity.backendNodeId }, { sessionId, ...options() });
          // The input's own file list is the page's answer — the accessibility tree does not carry
          // file names, so asking the element is the only real verification available.
          const names = await uploadNamesOf(session, sessionId, identity.backendNodeId, options(), strict);
          // 同上：按多重集比，两个同名文件只挂上一个时不能判成通过。
          const expectedNames = files.map((one) => String(one).split(/[\\/]/).pop()).sort();
          const attachedNames = names.map((one) => String(one)).sort();
          const ok = expectedNames.length === attachedNames.length && expectedNames.every((one, at) => one === attachedNames[at]);
          performed.push(`upload ${files.length} file(s) into ${identity.role} "${identity.name}"`);
          verification.push({
            step: index,
            kind: 'files',
            status: ok ? 'ok' : 'mismatch',
            note: ok ? `the input now holds ${JSON.stringify(names)}` : `the input reports ${JSON.stringify(names)}, not the files that were sent (${JSON.stringify(expectedNames)})`,
          });
          if (!ok) {
            failedAt = index;
            outcome = 'failed';
            error = `the input did not take the files (it holds ${JSON.stringify(names)})`;
            break;
          }
          continue;
        }
        if (action === 'hover') {
          const identity = resolveRef(session, step?.ref, boundTarget);
          const box = await boxOf(session, sessionId, identity.backendNodeId, options());
          if (box === null) throw new CdpError('this element has no layout box, so there is nothing to move the pointer onto', 'BROWSER_NO_NODE');
          actionSent = true;
          await movePointer(box, 'move');
          // A hover is verifiable after all: the page itself knows whether the pointer is over
          // the element. "Moved the mouse" is not evidence; `:hover` is.
          const hovered = await measuredVerify(() => callOnNode(session, sessionId, identity.backendNodeId, 'function () { return this.matches(":hover") === true; }', [], options()));
          performed.push(`hover ${identity.role} "${identity.name}"`);
          verification.push({
            step: index,
            kind: 'hover',
            status: hovered === true ? 'ok' : 'unconfirmed',
            note: hovered === true
              ? 'the element reports :hover'
              : 'the pointer was moved onto it, but the element does not report :hover — it may be overlapped, or the hover styles may belong to a parent',
          });
          continue;
        }
        if (action === 'press') {
          const key = String(step.key ?? '');
          if (key === '') throw new CdpError('press needs a key (e.g. "Enter", "Tab", "Escape")', 'BAD_REQUEST');
          const pressRef = typeof step.ref === 'string' && step.ref !== '' ? resolveRef(session, step.ref, boundTarget) : null;
          // 契约 r6 §25：回车是那个会提交的键 —— 守卫在 `DOM.focus` 与 `Input.dispatchKeyEvent` **之前**问。
          // 问不过就一步都不发（被拒的那一次提交 `actionSent` 仍是 false）。
          let pressSubmission = null;
          const pressIntent = await submitIntentOf(pressRef, 'press', step);
          if (pressIntent !== null) {
            const checked = await submitBefore(pressIntent, index);
            if (!checked.ok) {
              refuseSubmit(checked.submission, index);
              break;
            }
            pressSubmission = checked.submission;
          }
          if (pressRef !== null) {
            await session.connection.send('DOM.focus', { backendNodeId: pressRef.backendNodeId }, { sessionId, ...options() });
          }
          actionSent = true;
          const code = String(step.code ?? key);
          if (pressSubmission !== null) submitDispatched = true;
          await session.connection.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code }, { sessionId, ...options() });
          await session.connection.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code }, { sessionId, ...options() });
          performed.push(`press ${key}`);
          // 派发之后才登记：这一刻还只能说"发出去了"，结果是尾读的事。
          if (pressSubmission !== null) await submitAfter(pressSubmission, 'unknown');
          if (step.verify !== undefined && step.verify !== null) {
            const wanted = String(step.verify.name ?? step.verify.text ?? '');
            const read = await session.readAx({ targetId: boundTarget, filter: wanted, maxNodes: 25, timeoutMs: Math.max(250, deadline - Date.now()), signal: args.signal });
            const found = read.nodes.length > 0;
            verification.push({ step: index, kind: 'presence', status: found ? 'ok' : 'missing', note: found ? `${read.nodes.length} match(es) for ${JSON.stringify(wanted)}` : `nothing in the tree matches ${JSON.stringify(wanted)}` });
            if (pressSubmission !== null) {
              await submitResolve(pressSubmission, await submitReadBackOf(pressSubmission, found === true));
              inFlightSubmission = null;
            }
            if (!found) {
              failedAt = index;
              outcome = 'failed';
              error = `the key was delivered, but ${JSON.stringify(wanted)} is not in the page`;
              break;
            }
          } else {
            verification.push({ step: index, kind: 'key', status: 'not_verified', note: 'the key was delivered; nothing was read back, so give the step a `verify` or follow it with a `state` step' });
            if (pressSubmission !== null) {
              await submitResolve(pressSubmission, await submitReadBackOf(pressSubmission, null));
              inFlightSubmission = null;
            }
          }
          continue;
        }
        if (action === 'select') {
          // 方案 4.3 / PR03：选完要**比对控制器的最终值**，而不是"找到了一个 option"。
          // 旧实现在这里读 `chosen.ok`：只要页面里有一个同名选项就算成功，哪怕 change 回调把
          // 值改了回来（请求"上海"、最终停在 bj，回执仍写 verification=ok）。现在的四步是：
          //   ① 先只解析、不改值：精确 value 优先，label/text 只作退路，命中多项即拒绝歧义；
          //   ② 记住 expectedValue，再设值并发出 input/change；
          //   ③ 在剩余预算内重读 DOM value（不拿 AX 的值来比），必要时等它稳定；
          //   ④ 比对 actualValue 与 expectedValue：相等 ok，不等 mismatch，读不到 unavailable。
          const value = String(step.value ?? '');
          const identity = resolveRef(session, step?.ref, boundTarget);
          if (identity.backendNodeId === 0) throw new CdpError('this reference names a node the browser did not give a backend id for', 'BROWSER_NO_NODE');
          const choice = await callOnNode(session, sessionId, identity.backendNodeId, `function (value) {
            const el = this;
            const options = Array.from(el.options ?? []);
            const byValue = options.filter((one) => String(one.value) === value);
            const byLabel = options.filter((one) => one.label === value || one.text === value);
            const matches = byValue.length > 0 ? byValue : byLabel;
            const offered = options.map((one) => one.value);
            if (matches.length === 0) return { status: 'missing', offered };
            if (matches.length > 1) return { status: 'ambiguous', matches: matches.map((one) => one.value), offered };
            return { status: 'ok', expectedValue: String(matches[0].value), label: String(matches[0].label ?? matches[0].text ?? ''), offered };
          }`, [{ value }], options());
          if (choice?.status !== 'ok') {
            const offered = JSON.stringify(choice?.offered ?? []);
            const why = choice?.status === 'ambiguous'
              ? `${JSON.stringify(value)} matches more than one option (${JSON.stringify(choice?.matches ?? [])}); refusing to guess which one was meant`
              : `no option matched ${JSON.stringify(value)}; the control offers ${offered}`;
            performed.push(`select ${JSON.stringify(value)} in ${identity.role} "${identity.name}" — refused before changing anything`);
            verification.push({ step: index, kind: 'value', status: 'mismatch', note: why });
            // 什么都没写出去：这仍是"未派发"，不是 unknown。
            failedAt = index;
            outcome = 'failed';
            error = why;
            break;
          }
          const expectedValue = String(choice.expectedValue);
          actionSent = true;
          await callOnNode(session, sessionId, identity.backendNodeId, `function (expected) {
            const el = this;
            const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
            if (setter) setter.call(el, expected); else el.value = expected;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return typeof el.value === 'string' ? el.value : String(el.value ?? '');
          }`, [{ value: expectedValue }], options());
          const actual = await measuredVerify(() => settledDomValueOf(session, sessionId, identity.backendNodeId, options, expectedValue));
          performed.push(`select ${JSON.stringify(value)} in ${identity.role} "${identity.name}" (expected ${JSON.stringify(expectedValue)})`);
          if (!actual.ok) {
            verification.push({
              step: index,
              kind: 'value',
              status: 'unavailable',
              note: `the value was set to ${JSON.stringify(expectedValue)}, but it could not be read back (${actual.reason})`,
            });
            failedAt = index;
            // 写已经派出去了，结果读不回来：unknown 才是诚实的状态，不能记成失败（那会诱发重放）。
            outcome = 'unknown';
            error = `the select was set to ${JSON.stringify(expectedValue)} and could not be read back, so whether it took is unknown`;
            break;
          }
          const matched = actual.value === expectedValue;
          verification.push({
            step: index,
            kind: 'value',
            status: matched ? 'ok' : 'mismatch',
            note: matched
              ? `the control's value is ${JSON.stringify(actual.value)}`
              : `the control was set to ${JSON.stringify(expectedValue)}, and its final value is ${JSON.stringify(actual.value)}${actual.settled === false ? ' (still moving when it was read)' : ''} — a change handler may have put it back`,
          });
          if (!matched) {
            failedAt = index;
            outcome = 'failed';
            error = `the control did not take ${JSON.stringify(expectedValue)}: it reports ${JSON.stringify(actual.value)}`;
            break;
          }
          continue;
        }
        // click / fill / type all need a usable reference and a node the protocol can address.
        if (action === 'type') {
          const value = String(step.value ?? '');
          const identity = resolveRef(session, step?.ref, boundTarget);
          if (identity.backendNodeId === 0) throw new CdpError('this reference names a node the browser did not give a backend id for, so it cannot be focused', 'BROWSER_NO_NODE');
          actionSent = true;
          // The text goes in as *text*: focus first, then one `Input.insertText`, so the page
          // receives the characters the way a keyboard would deliver them rather than as a value
          // assignment a framework would never hear about. Typing appends, it does not replace.
          await session.connection.send('DOM.focus', { backendNodeId: identity.backendNodeId }, { sessionId, ...options() });
          await session.connection.send('Input.insertText', { text: value }, { sessionId, ...options() });
          const after = await axValueOf(session, sessionId, identity.backendNodeId, options());
          const ok = after.found && after.value.includes(value);
          performed.push(`type ${JSON.stringify(value)} into ${identity.role} "${identity.name}"`);
          verification.push({ step: index, kind: 'value', status: ok ? 'ok' : 'mismatch', note: ok ? 'the field reports the typed text' : `the field reports ${JSON.stringify(after.value)}` });
          if (!ok) {
            failedAt = index;
            outcome = 'failed';
            error = `the typed text did not arrive (the field reports ${JSON.stringify(after.value)})`;
            break;
          }
          continue;
        }
        if (action === 'scroll') {
          const dy = Number(step.dy ?? 0) || 0;
          const dx = Number(step.dx ?? 0) || 0;
          actionSent = true;
          const offset = () => session.connection.send('Runtime.evaluate', { expression: '({ x: window.scrollX, y: window.scrollY })', returnByValue: true }, { sessionId, ...options() });
          const from = (await offset())?.result?.value ?? { x: 0, y: 0 };
          if (typeof step.ref === 'string' && step.ref !== '') {
            const identity = resolveRef(session, step.ref, boundTarget);
            await session.connection.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: identity.backendNodeId }, { sessionId, ...options() });
          } else {
            // A wheel event is what a person produces, and it is what a page's own scroll
            // listener sees; `window.scrollTo` would be a different thing that often does not
            // fire the handler the page depends on.
            const metrics = await session.connection.send('Page.getLayoutMetrics', {}, { sessionId, ...options() });
            const view = metrics?.cssLayoutViewport ?? {};
            const point = {
              x: Number.isFinite(step.x) ? step.x : Math.round(Number(view.clientWidth ?? 800) / 2),
              y: Number.isFinite(step.y) ? step.y : Math.round(Number(view.clientHeight ?? 600) / 2),
            };
            if (hooks.mousePreferences) await movePointer(point, 'scroll', undefined, metrics, -dy);
            await session.connection.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              ...point,
              deltaX: dx,
              deltaY: dy,
              button: 'none',
            }, { sessionId, ...options() });
          }
          await new Promise((resolve) => setTimeout(resolve, 45));
          const to = (await offset())?.result?.value ?? from;
          const moved = Number(to.y) !== Number(from.y) || Number(to.x) !== Number(from.x);
          performed.push(`scroll ${typeof step.ref === 'string' && step.ref !== '' ? `to ${step.ref}` : `by (${dx},${dy})`} — page offset ${from.x},${from.y} -> ${to.x},${to.y}`);
          // "It did not move" is an answer, not a failure: the page may already be at the end, or
          // may not scroll at all, and the two are worth telling apart from "the scroll broke".
          verification.push({ step: index, kind: 'scroll', status: moved ? 'ok' : 'unchanged', note: moved ? `the page is now at ${to.x},${to.y}` : `the page offset did not change (still ${to.x},${to.y}) — it may already have been at the end, or this page does not scroll` });
          continue;
        }
        if (action === 'window') {
          // 方案 P2-5：窗口显隐由宿主注入的控制函数完成（它知道本会话启动的是哪个浏览器、pid 是多少）。
          // 没有注入就明说这个宿主不提供，而不是假装按下了窗口按钮。
          if (windowControl === null) {
            throw new CdpError('this host provides no window control, so the managed browser window cannot be minimised or restored here. The page actions still work.', 'BROWSER_WINDOW_UNSUPPORTED');
          }
          const operation = String(step.op ?? 'state').toLowerCase();
          if (!['state', 'minimize', 'restore', 'map'].includes(operation)) {
            throw new CdpError(`unknown window operation "${operation}" (this build understands: state, minimize, restore, map)`, 'BAD_REQUEST');
          }
          if (operation !== 'state') actionSent = true;
          let result;
          try {
            let mapRequest = {};
            if (operation === 'map') {
              // 方案 P2-5：先问浏览器"这个 target 在哪个窗口里"，再把那块矩形对到桌面句柄。
              const got = await session.connection.send('Browser.getWindowForTarget', { targetId: boundTarget }, { sessionId, ...options() });
              mapRequest = { bounds: got?.bounds ?? null, cdpWindowId: Number(got?.windowId ?? 0) };
            }
            result = await windowControl({ op: operation, hwnd: Number(step.hwnd ?? 0), allowForeign: step.allow_foreign === true, ...mapRequest });
          } catch (windowFailure) {
            if (windowFailure instanceof BrowserWindowError) throw new CdpError(windowFailure.message, windowFailure.code);
            throw windowFailure;
          }
          performed.push(`window ${operation}${Number(result?.hwnd) > 0 ? ` hwnd=${result.hwnd}` : ''}${result?.hidden === true ? ' (hidden by the plugin)' : ''}`);
          verification.push({ step: index, kind: 'window', status: result?.verified === false ? 'not_verified' : 'ok', note: String(result?.note ?? '') });
          continue;
        }
        if (action === 'viewport') {
          // 方案 P2-5：只有**本会话知道自己设过什么**时才谈得上"恢复"。协议没有查询接口，所以别人
          // 设置的覆盖不会被假装还原——不假装，才不会被信任成一次恢复。
          if (step.reset === true) {
            if (session.viewportOverride === null || session.viewportOverride === undefined) {
              performed.push('viewport reset skipped (this session set no override)');
              verification.push({
                step: index,
                kind: 'viewport',
                status: 'not_verified',
                note: 'this session set no viewport override, so there is nothing it can restore. A viewport set by something else is not visible over this protocol, and clearing it blind would change a state nobody asked this call to change.',
              });
              continue;
            }
            actionSent = true;
            await session.connection.send('Emulation.clearDeviceMetricsOverride', {}, { sessionId, ...options() });
            const previous = session.viewportOverride;
            session.viewportOverride = null;
            // 已经还过了：把它从恢复栈里弹出，否则会话结束时会再清一遍（清一个别人设的覆盖是改变状态，
            // 不是恢复）。
            session.recovery?.pop(`viewport|${session.sessionKey}|${sessionId}`);
            session.dropAxBaselines?.();
            performed.push(`viewport reset (was ${previous.width}x${previous.height})`);
            verification.push({ step: index, kind: 'viewport', status: 'ok', note: `the override this session set (${previous.width}x${previous.height}) is cleared` });
            continue;
          }
          const width = Math.round(Number(step.width));
          const height = Math.round(Number(step.height));
          if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || width > 10_000 || height < 200 || height > 10_000) {
            throw new CdpError('viewport needs width and height in CSS pixels, each between 200 and 10000', 'BAD_REQUEST');
          }
          const requestedScale = Number(step.device_scale_factor);
          const deviceScaleFactor = Number.isFinite(requestedScale) && requestedScale > 0 ? Math.min(4, Math.max(0.1, requestedScale)) : undefined;
          const mobile = step.mobile === true;
          actionSent = true;
          await session.connection.send('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: deviceScaleFactor ?? 1,
            mobile,
          }, { sessionId, ...options() });
          session.viewportOverride = { width, height, deviceScaleFactor: deviceScaleFactor ?? null, mobile, at: Date.now() };
          // 方案 P2-5 的恢复栈：这个覆盖活得比这次调用久，所以记下"该由谁收回"。键里带会话与 CDP 会话，
          // 因为同一个页面上两个会话各自的覆盖是两件事。
          session.recovery?.push({
            kind: 'viewport',
            key: `viewport|${session.sessionKey}|${sessionId}`,
            label: `${width}x${height}`,
            undo: async () => {
              await session.connection.send('Emulation.clearDeviceMetricsOverride', {}, { sessionId, timeoutMs: 2000 });
              session.viewportOverride = null;
              session.dropAxBaselines?.();
            },
          });
          // 布局变了，之前那份 AX 基线就不再是同一个"页面"：下一次 diff 应该重新建立基线。
          session.dropAxBaselines?.();
          performed.push(`viewport ${width}x${height}${deviceScaleFactor === undefined ? '' : ` @${deviceScaleFactor}x`}${mobile ? ' mobile' : ''}`);
          verification.push({ step: index, kind: 'viewport', status: 'ok', note: `the page lays out in a ${width}x${height} CSS-pixel viewport; a screenshot taken now reports this geometry` });
          continue;
        }
        const identity = resolveRef(session, step?.ref, boundTarget);
        if (identity.backendNodeId === 0) {
          throw new CdpError('this reference names a node the browser did not give a backend id for, so it cannot be addressed', 'BROWSER_NO_NODE');
        }
        if (action === 'fill') {
          const value = String(step.value ?? '');
          // "填完之后的提交"这一形态的旁证：同一个 click/press 之后才发生的提交，不参与判定。
          if (submitGuard !== null) filledInBatch = true;
          actionSent = true;
          // The value goes in through the page's own events: React and friends ignore a plain
          // `el.value = x`, and a caller that sees "filled" while the framework still holds the
          // old state is a caller that submits the wrong thing.
          await callOnNode(session, sessionId, identity.backendNodeId, `function (value) {
            const el = this;
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            el.focus();
            if (setter) setter.call(el, value); else el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return el.value;
          }`, [{ value }], options());
          const after = await axValueOf(session, sessionId, identity.backendNodeId, options());
          const ok = after.found && after.value === value;
          performed.push(`fill ${identity.role} "${identity.name}" = ${JSON.stringify(value)}`);
          verification.push({ step: index, kind: 'value', status: ok ? 'ok' : 'mismatch', note: ok ? 'the field reports the value that was written' : `the field reports ${JSON.stringify(after.value)}` });
          if (!ok) {
            failedAt = index;
            outcome = 'failed';
            error = `the field did not take the value (it reports ${JSON.stringify(after.value)})`;
            break;
          }
          continue;
        }
        // click
        // 契约 r6 §25：`click` 命中提交控件时，守卫在 `Input.dispatch*` **之前**问一次。
        // 问不过就一步都不发——不会再有一次点击落到页面上。
        let clickSubmission = null;
        const clickIntent = await submitIntentOf(identity, 'click', step);
        if (clickIntent !== null) {
          const checked = await submitBefore(clickIntent, index);
          if (!checked.ok) {
            refuseSubmit(checked.submission, index);
            break;
          }
          clickSubmission = checked.submission;
        }
        actionSent = true;
        const box = await boxOf(session, sessionId, identity.backendNodeId, options());
        let clicked = 'protocol-input';
        if (box !== null) {
          // `buttons` is the CDP bitmask of the buttons that are *still down* when the event is
          // produced (Input domain), not "which button this event is about": a release that
          // keeps `buttons: 1` tells the page the left button is still held, which is how a
          // click becomes a drag or a selection (§5.11).
          const point = { x: box.x, y: box.y, button: 'left', clickCount: 1 };
          await movePointer(box, 'click', 'left');
          held = { sessionId, x: box.x, y: box.y, button: 'left' };
          if (clickSubmission !== null) submitDispatched = true;
          await session.connection.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, buttons: 1 }, { sessionId, ...options() });
          await session.connection.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, buttons: 0 }, { sessionId, ...options() });
          held = null;
        } else {
          // No box means the node has no layout the browser will give us (hidden, or a provider
          // that does not answer): the element's own click is the honest fallback, and the
          // receipt says which one happened.
          if (clickSubmission !== null) submitDispatched = true;
          await callOnNode(session, sessionId, identity.backendNodeId, 'function () { this.click(); return true; }', [], options());
          clicked = 'element-click';
        }
        performed.push(`click ${identity.role} "${identity.name}" (${clicked})`);
        // 派发之后才登记：这一刻还只能说"发出去了"，结果是尾读的事。
        if (clickSubmission !== null) await submitAfter(clickSubmission, 'unknown');
        // §12's verification: an action is not "done" because the events were sent. When the
        // caller named something to look for, look; otherwise say plainly that nothing was
        // verified rather than implying the click worked.
        if (step.verify !== undefined && step.verify !== null) {
          const wanted = String(step.verify.name ?? step.verify.text ?? '');
          const read = await session.readAx({ targetId: boundTarget, filter: wanted, maxNodes: 25, timeoutMs: Math.max(250, deadline - Date.now()), signal: args.signal });
          const found = read.nodes.length > 0;
          verification.push({ step: index, kind: 'presence', status: found ? 'ok' : 'missing', note: found ? `${read.nodes.length} match(es) for ${JSON.stringify(wanted)}` : `nothing in the tree matches ${JSON.stringify(wanted)}` });
          // §25：页面尾读能证明什么就说什么。找到了 = 生效；没找到证明不了没发生 = inconclusive。
          if (clickSubmission !== null) {
            await submitResolve(clickSubmission, await submitReadBackOf(clickSubmission, found === true));
            inFlightSubmission = null;
          }
          if (!found) {
            failedAt = index;
            outcome = 'failed';
            error = `the click was sent, but ${JSON.stringify(wanted)} is not in the page`;
            break;
          }
        } else {
          verification.push({ step: index, kind: 'presence', status: 'not_verified', note: 'the click was dispatched; nothing was read back, so this step is not confirmed' });
          if (clickSubmission !== null) {
            await submitResolve(clickSubmission, await submitReadBackOf(clickSubmission, null));
            inFlightSubmission = null;
          }
        }
      } catch (error_) {
        if ((error_?.dispatchRefused || error_?.actionSent === false) && dispatchedWrites === stepWritesBefore) { actionSent = stepSentBefore; held = null; }
        failedAt = index;
        error = error_ instanceof CdpError ? error_.message : String(error_);
        if ((strict !== null || error_?.code === 'CDP_CANCELLED') && typeof error_?.code === 'string' && error_.code !== '') failedCode = error_.code;
        if (error_?.code === 'BROWSER_DIALOG_OPEN') status = 'dialog_open';
        if (error_?.code === 'BROWSER_PAGE_MODAL') status = 'page_modal_open';
        // A write that was already dispatched leaves the page in an unknown state: saying so is
        // the only honest answer, and it is what stops the caller from repeating it (§13).
        outcome = error_?.canceled === true || error_?.cancelled === true ? 'cancelled' : error_?.deadlineExceeded === true ? 'deadline' : (actionSent && (error_?.outcomeUnknown === true || error_?.dispatchRefused && dispatchedWrites > stepWritesBefore) ? 'unknown' : 'failed');
        if (outcome === 'failed' && error_?.code === 'BROWSER_STALE_REF') outcome = 'failed';
        // 契约 §25：这一笔提交的结局登记在异常路径上也不能丢。第一条写命令**已经在路上**就是
        // `failed`（可能已经发生，别重发）；一次都没轮到就是 `refused`（什么都没发，可以立刻重试）。
        if (inFlightSubmission !== null) {
          await submitAfter(inFlightSubmission, submitDispatched === true ? 'failed' : 'refused');
          inFlightSubmission = null;
        }
        // A press whose release never went out is unwound here, on a channel that is not the
        // cancelled one: leaving the page believing the button is still down turns the next
        // click into a drag (§5.11).
        await releaseHeld();
        break;
      }
    }
    return {
      performed,
      verification,
      // 方案 4.9 的 verifyMs：只算验证性读取，不含派发。
      verifyMs: Math.round(verifyMs),
      failedAt,
      actionSent,
      outcome,
      error,
      ...(status === undefined ? {} : { status }),
      ...(failedCode === '' ? {} : { code: failedCode }),
      // A `state` step already read the page; the caller should not have to pay a second call for
      // what this one saw.
      state: lastStateRead,
      // 严格后台把"这次调用结束时绑在哪个页面/文档上"一起交回去，调用方才能把它写进托管记录。
      ...(strict === null ? {} : {
        strict: {
          mode: strict.mode,
          generation: strict.generation,
          allowActivateTarget: false,
          binding: {
            targetId: String(boundTarget),
            cdpSessionId: String(sessionId ?? ''),
            mappedTargetId: typeof session.targetForSession === 'function' ? String(session.targetForSession(String(sessionId ?? '')) ?? '') : '',
            documentGeneration: String(session.documentGenerations?.get(String(boundTarget)) ?? ''),
          },
        },
      }),
      nextStep: failedAt >= 0 ? failedAt + 1 : steps.length,
      budgetMs: totalMs,
      // The time the call actually took. It used to be reported as `budget - remaining`,
      // which is exactly the budget whenever the call ran long: a call that took 40 s of a
      // 15 s budget reported 15 s, so the number that should have shown the overrun hid it
      // (§5.11).
      elapsedMs: Date.now() - startedAt,
      // 契约 r6 §25：注入守卫时，回执把"有没有命令到达页面"（`delivery`）与"这次提交的结果确不
      // 确认"（`outcomeConfirmed`）**分成两个独立事实**，并逐笔交代每一笔提交的判定。
      // 不注入时这一段不存在：默认回执与接线前逐字节相同。
      ...(submitGuard === null ? {} : {
        ...submitFacts(),
        submissions: submissions.map((one) => ({ ...one })),
        ...(submitRefused === null ? {} : { refused: true, code: submitRefused.code }),
      }),
    };
  } catch (failure) {
    // Anything thrown out of the loop (a failed attach, an enable that never answered) still
    // carries the receipt: "nothing was sent" is a fact, and it is a different fact from
    // "this call produced no record of what it did" (9.txt §5.2).
    if (failure !== null && typeof failure === 'object' && failure.receipt === undefined) {
      try {
        failure.receipt = { ...baseReceipt(), outcome: outcome === 'completed' ? 'failed' : outcome, error: error === '' ? String(failure?.message ?? failure) : error };
      } catch { /* a frozen error keeps its own message */ }
    }
    throw failure;
  }
}
