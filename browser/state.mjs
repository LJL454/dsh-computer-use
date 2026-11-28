/**
 * What a page looks like to this plugin, and what a reference into one means (8.txt §11).
 *
 * The shape of a node is the same shape the desktop reader uses — role, name, value, states
 * and a reference — because the model should not have to learn a second vocabulary to read a
 * browser. What is different is where the reference points: a browser node is identified by
 * the session, the connection generation, the target, the frame, the document generation and
 * the backend node id, and a navigation invalidates all of them even though the page looks
 * similar (§11). "SPA did not navigate" is why the node is also re-checked before it is acted
 * on, but that check belongs to the action layer.
 *
 * Budgets are the §11 engineering values: `max_nodes` 200 (up to 1000), `max_chars` 6000 (up
 * to 20000), `timeout_ms` 5000 (up to 30000), 4000 references and 64 snapshots per session.
 */

import { CdpError, listTargets } from './connection.mjs';
import { formatBrowserNode } from './contracts.mjs';
import { createRecoveryStack } from '../internal/recovery-stack.mjs';
export { formatBrowserNode } from './contracts.mjs';

/** The starting budgets (§11), with the caps the plan names. */
export const BROWSER_BUDGETS = Object.freeze({
  maxNodes: { default: 200, max: 1000 },
  maxChars: { default: 6000, max: 20000 },
  timeoutMs: { default: 5000, max: 30000 },
  refsPerSession: 4000,
  snapshotsPerSession: 64,
});

/** Clamp one requested number into a budget's range. */
function clampBudget(value, spec) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return spec.default;
  return Math.min(spec.max, Math.max(1, Math.round(requested)));
}

/** The states worth carrying out of an accessibility node. */
const STATE_PROPERTIES = new Set(['focused', 'disabled', 'expanded', 'selected', 'checked', 'required', 'readonly', 'invalid', 'modal', 'busy']);

/** A node's states, as flat strings, in a stable order. */
function statesOf(axNode) {
  const states = [];
  for (const property of Array.isArray(axNode?.properties) ? axNode.properties : []) {
    const name = String(property?.name ?? '');
    if (!STATE_PROPERTIES.has(name)) continue;
    const value = property?.value?.value;
    if (value === true) states.push(name);
    else if (typeof value === 'string' && value !== '' && value !== 'false') states.push(`${name}:${value}`);
  }
  return states;
}

/** One line of a node, the way the desktop reader writes them. */

/* ------------------------------------------------------- the optional read scope (§5.1) --- */

/**
 * `rootRef` / `root_ref`, trimmed; `''` means "the whole page", exactly as if it had been omitted.
 *
 * Both spellings are accepted on purpose. The tool schema, the model and the JSON call all say
 * `root_ref`; the plugin's own option objects are camelCase. A caller that normalises in the
 * wrong place must not silently get a whole-page read where it asked for one element — that is
 * the failure this argument exists to prevent, so the name is resolved once, here.
 */
function rootRefOf(args) {
  for (const candidate of [args?.rootRef, args?.root_ref]) {
    if (candidate === undefined || candidate === null) continue;
    const ref = String(candidate).trim();
    if (ref !== '') return ref;
  }
  return '';
}

/** The failures that are about the channel rather than about one element: they keep their meaning. */
const CHANNEL_FAILURE_CODES = new Set(['CDP_CANCELLED', 'CDP_TIMEOUT', 'CDP_DISCONNECTED', 'CDP_UNAVAILABLE', 'CDP_CLOSED', 'CDP_AUTHORITY_MISMATCH', 'ENDPOINT_NOT_LOCAL', 'BAD_ENDPOINT']);

/** Whether an error means "the browser went away" instead of "the element went away". */
function isChannelFailure(error) {
  return error instanceof CdpError && CHANNEL_FAILURE_CODES.has(String(error.code ?? ''));
}

/**
 * What a `root_ref` means right now, or a refusal that names what changed.
 *
 * The same two checks the action layer makes before it touches a node (`actions.mjs`
 * `resolveRef`): the reference must belong to the tab this read is running in, and the session's
 * own invalidation must not have tombstoned it. Nothing is re-derived here — a stale reference,
 * a cross-frame one, a navigation and a replaced document all come out as the one reason the
 * registry already recorded, so a small read and an action refuse for the same stated cause
 * (§5.1: 不靠同 URL 复用旧元素).
 *
 * @throws {CdpError} `BROWSER_WRONG_TARGET` or `BROWSER_STALE_REF`, both carrying the code inside
 *   the message as `(browser_state_code=…)` so a wrapper that only keeps `message` keeps it too.
 */
function resolveRootRef(session, ref, targetId) {
  const identity = session.refs.get(String(ref));
  if (identity !== undefined && targetId !== '' && String(identity.targetId) !== String(targetId)) {
    throw new CdpError(
      `the reference ${ref} was read from tab ${identity.targetId}, and this read is running in tab ${targetId}. Read that tab first (\`browser_state\` with \`tab\`: ${targetId}) and use a reference from that answer. (browser_state_code=BROWSER_WRONG_TARGET)`,
      'BROWSER_WRONG_TARGET',
    );
  }
  const reason = session.rejectReason(ref);
  if (reason !== '') {
    throw new CdpError(
      `root_ref ${ref} cannot be used: ${reason}. Observe the page again (\`browser_state\` without \`root_ref\`) and use the reference that answer returns. (browser_state_code=BROWSER_STALE_REF)`,
      'BROWSER_STALE_REF',
    );
  }
  return identity;
}

/**
 * Run one fixed reading function against a resolved element, and release the object it made.
 *
 * The node id never becomes part of a script string (§5.1): `DOM.resolveNode` turns the id into
 * a protocol object handle, `Runtime.callFunctionOn` binds that handle to `this`, and the numbers
 * the reader needs arrive as serialised arguments. The handle is released in a `finally` — without
 * it, every scoped read would leave one browser object behind for as long as the document lives
 * (§6: 浏览器远程对象未显式释放).
 *
 * @returns `{ ok: true, value }` when the reader ran, or `{ ok: false, reason }` when the element
 *   is not there to read any more. Channel failures (cancelled, timed out, disconnected) are
 *   thrown unchanged: "the browser went away" and "the element went away" call for different next
 *   steps, and a scoped read must not report the first as the second.
 */
async function readThroughRoot(session, sessionId, backendNodeId, functionDeclaration, callArguments, options) {
  const sendOptions = { sessionId, timeoutMs: options.timeoutMs, signal: options.signal };
  let objectId = '';
  try {
    const resolved = await session.connection.send('DOM.resolveNode', { backendNodeId }, sendOptions);
    objectId = String(resolved?.object?.objectId ?? '');
    if (objectId === '') return { ok: false, reason: 'the browser returned no JavaScript object for this element, so it has been replaced or removed' };
    const called = await session.connection.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: callArguments,
      returnByValue: true,
      awaitPromise: false,
    }, sendOptions);
    if (called?.exceptionDetails !== undefined) {
      return { ok: false, reason: `reading inside this element threw: ${called.exceptionDetails.text ?? 'an exception the page did not describe'}` };
    }
    return { ok: true, value: called?.result?.value };
  } catch (error) {
    if (isChannelFailure(error)) throw error;
    return { ok: false, reason: `the element can no longer be resolved (${error?.message ?? error})` };
  } finally {
    // Best effort and deliberately without the call's signal, like the action layer: a cancelled
    // scoped read still cleans up after itself, and a page that has navigated away has already
    // dropped the object together with the document it belonged to.
    if (objectId !== '') {
      try {
        await session.connection.send('Runtime.releaseObject', { objectId }, { sessionId, timeoutMs: 2000 });
      } catch { /* the object went with its document, or the channel is gone */ }
    }
  }
}

/**
 * The answer a scoped read gives when the element it was pointed at is not there any more.
 *
 * It deliberately does not widen to the whole page. A read the caller narrowed must not become a
 * bigger one behind its back: the caller would be looking at a page it did not ask for while
 * believing it was looking at one element, which is worse than being told to look again (§5.1:
 * 根失效只返回需要重新观察，不自动扩大到整个网页).
 *
 * @param extra - the view's own empty result fields (nodes/text/collected …).
 */
function rootGoneAnswer(rootRef, backendNodeId, reason, extra) {
  return {
    ...extra,
    status: 'root_gone',
    observeAgain: true,
    root: { ref: rootRef, backendNodeId, status: 'gone' },
    note: `the element root_ref ${rootRef} named is gone: ${reason}. Nothing was read from the rest of the page — a scoped read does not widen into a whole-page one. Observe the page again (\`browser_state\` for this tab without \`root_ref\`) and use the reference that answer returns. (browser_state_code=BROWSER_ROOT_REF_GONE)`,
  };
}

/* ------------------------------------- 严格后台的读路径（方案附录"代码改动顺序"第 4 项） --- */

/**
 * 严格后台描述符是否自洽。
 *
 * 这里只回答一个问题：**这个 `strict` 声明本身有没有和后台承诺打架**。`mode` 与 `generation`
 * 是"这条端点、这份引用、这次批准属于哪一代"的凭据，缺一个就没法核对，所以缺了就是拒绝，而不是
 * 默认成某个代次。`allowActivateTarget:true` 与严格后台"不激活标签页"的承诺直接冲突，因此整条
 * 声明被拒——一个自相矛盾的承诺比没有承诺更危险。
 *
 * @param raw - 调用方给的 `strict`（未传 / null = 走原有路径）。
 * @returns `{ strict, problem }`；`strict === null` 时 `problem` 为空表示"没有要求严格"，
 *   非空表示"要求了严格但声明不成立"。
 */
export function parseStrictDescriptor(raw) {
  if (raw === undefined || raw === null || raw === false) return { strict: null, problem: '' };
  if (raw === true) return { strict: null, problem: 'strict 需要的是描述符（模式 + 代次），不是 true：只写 true 就没有可核对的代次。' };
  if (typeof raw !== 'object') return { strict: null, problem: `strict 必须是一个对象（收到 ${typeof raw}）；没有描述符就没有可核对的模式与代次。` };
  const mode = String(raw.mode ?? '').trim();
  if (mode === '') return { strict: null, problem: 'strict 缺少它所属的执行模式（mode）：没有模式，端点与记录归属于谁就无从核对。' };
  if (mode !== 'web-background') {
    return { strict: null, problem: `strict 只在 web-background 下有意义（收到 ${JSON.stringify(mode)}）：其它模式有不同的归属与前台规则，把它们的执行当成"严格网页后台"会给出一个没人验证过的承诺。` };
  }
  const generation = Number(raw.generation);
  if (!Number.isFinite(generation)) return { strict: null, problem: 'strict 缺少数字代次（generation）：代次是"这条端点/引用/批准属于哪一代"的唯一凭据。' };
  if (raw.allowActivateTarget === true) {
    return {
      strict: null,
      problem: '严格后台承诺不发送 Target.activateTarget（不把标签页带到前台），而 strict.allowActivateTarget:true 要的正是那件事。两者不能同时成立，因此这次调用整体被拒绝，而不是挑一条悄悄违反。',
    };
  }
  const documentGeneration = raw.documentGeneration === undefined || raw.documentGeneration === null
    ? null
    : String(raw.documentGeneration);
  return {
    strict: Object.freeze({
      mode,
      generation,
      sessionId: String(raw.sessionId ?? ''),
      allowActivateTarget: false,
      documentGeneration,
    }),
    problem: '',
  };
}

/**
 * 严格后台的**读**路径绑定：读之前核对实例与现场许可，读之后核对文档代次。
 *
 * 读本身不改变页面，所以这里不逐条拦 `send`（那是 `browser/actions.mjs` 的事）；它拦的是两件
 * 更早的事：
 *   1. **实例归属**——这条会话连的端点是不是本会话自己的那个（`expectedEndpoint`）。读不是"随便
 *      连一个浏览器"：连错实例会把别人的页面当成自己的页面来报告。
 *   2. **现场许可**——`assertDispatch` 抛错就一个命令都不发（连 `Target.attachToTarget` 也不发）。
 * 读之后再看文档代次：调用方以为在读文档 A，读到的却是 B，这份结果不能按 A 行事。
 *
 * 没有 `strict` 时 `active === false`，`before`/`after` 都是空操作——默认路径逐字节不变。
 *
 * @param hooks - `{ strict, assertDispatch, expectedEndpoint, expectedProfileDir, signal }`。
 */
export function createStrictReadBinding(hooks = {}) {
  const options = hooks !== null && typeof hooks === 'object' ? hooks : {};
  const { strict, problem } = parseStrictDescriptor(options.strict);
  const assertDispatch = typeof options.assertDispatch === 'function' ? options.assertDispatch : null;
  const expectedEndpoint = String(options.expectedEndpoint ?? '');
  const expectedProfileDir = String(options.expectedProfileDir ?? '');
  const active = strict !== null;
  const mismatch = (detail) => new CdpError(detail, 'BROWSER_STRICT_INSTANCE_MISMATCH');
  return {
    active,
    strict,
    problem,
    /**
     * 读之前的核对。抛错 = 这次读一个命令都不发。
     * @param input - `{ session, targetId, kind }`。
     * @returns 这次读的绑定标签（未启用严格时为 null）。
     */
    async before({ session, targetId, kind = 'read' } = {}) {
      if (problem !== '') throw new CdpError(problem, 'BROWSER_STRICT_BAD_DESCRIPTOR');
      if (!active) return null;
      const endpoint = String(session?.connection?.endpoint ?? '');
      if (expectedEndpoint !== '' && endpoint !== expectedEndpoint) {
        throw mismatch(`严格后台只读本会话自己的实例：期望端点是 ${expectedEndpoint}，这条会话指向 ${endpoint}。这里不回退到全局端点或别的会话的实例。`);
      }
      const profileDir = String(session?.profileDir ?? '');
      if (expectedProfileDir !== '' && profileDir !== '' && profileDir !== expectedProfileDir) {
        throw mismatch(`严格后台只读本会话自己的 profile：期望 ${expectedProfileDir}，这条会话是 ${profileDir}。`);
      }
      const label = {
        mode: strict.mode,
        generation: strict.generation,
        sessionId: strict.sessionId,
        targetId: String(targetId ?? ''),
        endpoint,
        kind,
      };
      if (assertDispatch !== null) {
        try {
          await assertDispatch({ kind, method: 'Target.attachToTarget', targetId: String(targetId ?? ''), signal: options.signal, strict, label });
        } catch (refusal) {
          const error = refusal instanceof Error ? refusal : new Error(String(refusal));
          error.dispatchRefused = true;
          throw error;
        }
      }
      return label;
    },
    /**
     * 读之后的核对：调用方以为的文档代次和读到的代次是否同一个。
     * @param input - `{ label, documentGeneration }`。
     * @returns 可直接放进读结果的 `strict` 标签（未启用严格时是传进来的标签）。
     */
    after({ label, documentGeneration } = {}) {
      if (!active) return label ?? null;
      const actual = String(documentGeneration ?? '');
      const expected = strict.documentGeneration;
      if (expected !== null && expected !== '' && expected !== actual) {
        throw new CdpError(`严格后台读到的文档是 ${actual}，调用方以为还是 ${expected}：页面在两次读之间导航了，这份结果不能按旧文档行事。`, 'BROWSER_STRICT_DOCUMENT_CHANGED');
      }
      return { ...label, documentGeneration: actual };
    },
  };
}

/**
 * One session's view of one browser: its references, its snapshots, and the document
 * generation each reference was minted against.
 */
export class BrowserSession {
  lastPointer = new Map();
  /**
   * @param options - `{ connection, sessionKey, budgets }`.
   */
  constructor(options) {
    this.connection = options.connection;
    this.sessionKey = String(options.sessionKey ?? '');
    this.budgets = options.budgets ?? BROWSER_BUDGETS;
    /** ref -> identity. Registered per session; never shared between sessions (§14). */
    this.refs = new Map();
    /** The last N snapshots, oldest first. */
    this.snapshots = [];
    this.snapshotSeq = 0;
    /** targetId -> the loader id of the document the refs were minted against. */
    this.documentGenerations = new Map();
    /** targetId -> the main frame the last read of that target came from (§5.10). */
    this.currentFrames = new Map();
    this.frameGenerations = new Map();
    /** Which protocol domains a target has already had enabled. */
    this.enabled = new Set();
    /** Remove the event subscriptions when the session ends. */
    this.disposers = [];
    /**
     * 方案 P2-1：AX 基线。键是"同一次提问"（target/文档/框架/filter/预算）；值是该次读到的
     * 节点身份 → 行。有它才能说"和上次相比哪些变了"，也才能让未变化节点的 ref 继续有效。
     * 作用域里带上 filter 与预算，是因为查询范围一变，"消失的节点"就不再是删除。
     */
    this.axBaselines = new Map();
    this.axBaselineLimit = 8;
    /** 方案 P2-5：本会话设置的视口覆盖；只有它才能被复位，别人的覆盖看不见也不冒充已恢复。 */
    this.viewportOverride = null;
    /**
     * 方案 P2-5 的恢复栈：会话改过、但活得比调用更久的东西（视口覆盖、隐藏的窗口……）。
     *
     * 之前"设了 viewport 之后会话结束"会让页面永远停在那个宽度上——没有任何一处记得该由谁收回。
     * `dispose()` 会把它还回去（LIFO、幂等、失败只记录不抛）。
     */
    this.recovery = options.recovery ?? createRecoveryStack({ onError: typeof options.onRecoveryError === 'function' ? options.onRecoveryError : null });
    this.documentGenerationFor = this.documentGenerationFor.bind(this);
    this.disposers.push(this.connection.on('Page.frameNavigated', this.documentGenerationFor));
    this.disposers.push(this.connection.on('Page.navigatedWithinDocument', this.documentGenerationFor));
    this.disposers.push(this.connection.on('Page.frameDetached', (params) => this.invalidateFrame(String(params?.frameId ?? ''))));
    this.disposers.push(this.connection.on('Target.targetDestroyed', (params) => {
      const targetId = String(params?.targetId ?? '');
      if (targetId !== '') this.invalidateTarget(targetId);
    }));
  }

  /** A navigation replaces the document; everything minted against the old one is stale. */
  documentGenerationFor(params, sessionId) {
    const frame = params?.frame ?? {};
    const parentId = frame.parentId;
    if (parentId !== undefined && parentId !== null && `${parentId}` !== '') {
      this.invalidateFrame(String(frame.id ?? ''));
      this.frameGenerations.set(String(frame.id), String(frame.loaderId ?? ''));
      while (this.frameGenerations.size > 512) this.frameGenerations.delete(this.frameGenerations.keys().next().value);
      return;
    }
    const targetId = this.targetForSession(sessionId);
    if (targetId === '') return;
    this.documentGenerations.set(targetId, String(frame.loaderId ?? ''));
    this.invalidateTarget(targetId, 'the page navigated, so the document these references were read from is gone');
  }

  /** Which target a flat session id belongs to. */
  targetForSession(sessionId) {
    for (const [targetId, entry] of this.connection.sessions) {
      if (entry.sessionId === String(sessionId)) return targetId;
    }
    return '';
  }

  invalidateFrame(frameId) {
    if (!frameId) return;
    for (const identity of this.refs.values()) if (identity.frameId === frameId) identity.invalidated = 'the child frame navigated or detached';
    this.frameGenerations.delete(frameId);
    this.axBaselines.clear();
  }

  /**
   * Every reference against one target becomes unusable, and remembers *why*.
   *
   * The entries are tombstoned rather than deleted: "this reference was read before the page
   * navigated" and "this reference was never mine" call for different next steps, and a
   * registry that forgot the difference could only say the second one (§13).
   */
  invalidateTarget(targetId, reason = 'the target is gone') {
    const key = String(targetId);
    let dropped = 0;
    for (const [, identity] of this.refs) {
      if (identity.targetId !== key) continue;
      if (identity.invalidated === undefined) {
        identity.invalidated = reason;
        dropped += 1;
      }
    }
    if (dropped > 0) this.lastInvalidation = { targetId: key, dropped, reason };
    return dropped;
  }

  /** How the plugin describes a browser when it is not attached (§13's failure table). */
  detachedNote(error) {
    const code = error instanceof CdpError ? error.code : '';
    if (code === 'BROWSER_DIALOG_OPEN') return { status: 'dialog_open', note: error.message };
    if (code === 'ENDPOINT_NOT_LOCAL') return { status: 'not_local', note: String(error.message) };
    if (code === 'BAD_ENDPOINT') return { status: 'bad_endpoint', note: String(error.message) };
    if (code === 'CDP_MESSAGE_TOO_LARGE') return { status: 'protocol_error', note: String(error.message) };
    return {
      status: 'unavailable',
      note: `${error?.message ?? error} Nothing was read. The desktop tools are unaffected: this only means the browser channel is not usable right now.`,
    };
  }

  /** The tabs of the browser, straight from its target list. */
  async tabs(options = {}) {
    const listed = await listTargets(this.connection.endpoint, { timeoutMs: options.timeoutMs ?? 2000 });
    return listed
      .filter((one) => one.type === 'page')
      .map((one) => ({ id: one.id, title: one.title, url: one.url }));
  }

  /** Attach to a target and enable the domains this session needs for one kind of read. */
  async prepare(targetId, domains, options = {}) {
    const sessionId = await this.connection.attach(targetId, { timeoutMs: options.timeoutMs });
    for (const domain of domains) {
      const key = `${sessionId}|${domain}`;
      if (this.enabled.has(key)) continue;
      await this.connection.send(`${domain}.enable`, {}, { sessionId, timeoutMs: options.timeoutMs, signal: options.signal });
      this.enabled.add(key);
    }
    return sessionId;
  }

  /**
   * Register one node and hand back its reference.
   * @param identity - everything that would have to still be true for the reference to mean
   *   the same node: session, connection generation, target, frame, document generation and
   *   the backend node id.
   * @returns the reference.
   */
  registerRef(identity) {
    this.snapshotSeq += 1;
    const snapshot = `b${this.connection.generation}x${this.snapshotSeq}`;
    const ref = `${snapshot}.${this.refs.size}`;
    this.refs.set(ref, {
      ...identity,
      // The session is part of the identity, not just of the registry's own bookkeeping: a
      // reference is only ever meaningful for the conversation that read it (§5.10).
      sessionKey: this.sessionKey,
      snapshot,
      seq: this.snapshotSeq,
      connectionGeneration: this.connection.generation,
      mintedAt: Date.now(),
    });
    if (this.refs.size > this.budgets.refsPerSession) {
      const oldest = this.refs.keys().next().value;
      if (oldest !== undefined) this.refs.delete(oldest);
    }
    this.snapshots.push(snapshot);
    while (this.snapshots.length > this.budgets.snapshotsPerSession) this.snapshots.shift();
    return ref;
  }

  /**
   * Why a reference cannot be used, or '' when it can.
   *
   * The order matters: a reference from another connection generation is not "an element
   * that disappeared", and saying either of those things wrongly sends the caller down a
   * different path (§11, §13).
   */
  rejectReason(ref) {
    const identity = this.refs.get(String(ref));
    if (identity === undefined) return 'this reference is not in this session\'s registry (it belongs to another session, or to a read this session never made)';
    if (identity.sessionKey !== undefined && String(identity.sessionKey) !== this.sessionKey) return `this reference belongs to another conversation (session ${identity.sessionKey})`;
    if (identity.invalidated !== undefined) return String(identity.invalidated);
    if (identity.connectionGeneration !== this.connection.generation) return `this reference was minted over connection generation ${identity.connectionGeneration}, and the browser is now on generation ${this.connection.generation}`;
    const current = this.documentGenerations.get(identity.targetId);
    if (current !== undefined && identity.documentGeneration !== '' && current !== identity.documentGeneration) return `the page navigated since this reference was read (document ${identity.documentGeneration} -> ${current})`;
    // A frame the target no longer shows is the same kind of fact as a replaced document: the
    // node id belongs to a document that is not the one on screen any more (§5.10).
    const currentFrame = this.currentFrames.get(identity.targetId);
    if (identity.frameGeneration !== undefined) {
      if (this.frameGenerations.get(identity.frameId) !== identity.frameGeneration) return 'the child frame document has changed';
    } else if (currentFrame !== undefined && currentFrame !== '' && identity.frameId !== undefined && identity.frameId !== '' && currentFrame !== identity.frameId) return `the frame this reference was read from has been replaced (frame ${identity.frameId} -> ${currentFrame})`;
    return '';
  }

  /** Drop every subscription and reference this session holds. */
  dispose() {
    // 先把会话改过的外部状态还回去（视口覆盖等），再拆自己的东西：恢复要用的连接必须先活着。
    // `dispose` 是同步的，而恢复要发 CDP 命令，所以这里返回一个 promise，调用方可以等（也可以不等，
    // 恢复本身是幂等的）。失败被恢复栈记下来，不会从这里抛出去。
    const recovery = this.recovery?.runAll({ reason: 'session-dispose' }) ?? Promise.resolve(null);
    for (const dispose of this.disposers.splice(0)) {
      try { dispose(); } catch { /* nothing to undo */ }
    }
    this.refs.clear();
    this.snapshots.length = 0;
    this.documentGenerations.clear();
    this.currentFrames.clear();
    this.frameGenerations.clear();
    this.enabled.clear();
    return recovery;
  }

  /** Forget the AX baselines (a viewport change or a new document makes them a different page). */
  dropAxBaselines() {
    this.axBaselines.clear();
  }

  /**
   * The canonical key of one accessibility read: what `readAx` will actually ask for.
   *
   * Two reads answer the same question only when these parts agree — the filter, the node and
   * character budgets, and (for `diff`) whether the answer is a delta. A caller that wants to
   * reuse a read it already has compares keys instead of re-deriving the clamping rules, so
   * "same query" cannot drift away from what `readAx` does (§6 of the plan: one trailing read
   * per batch, not two).
   *
   * @param args - the same shape `readAx` takes: `{ filter, maxNodes, maxChars, diff, rootRef }`.
   * @returns a string that is equal exactly when the executed read is the same question.
   */
  axQueryKey(args = {}) {
    const maxNodes = clampBudget(args.maxNodes, this.budgets.maxNodes);
    const maxChars = clampBudget(args.maxChars, this.budgets.maxChars);
    const filter = String(args.filter ?? '').toLowerCase();
    const diff = args.diff === true ? 1 : 0;
    // A read scoped to one element is not the same question as a whole-page read with the same
    // budgets, so the scope is part of the identity. It is appended only when there is one, which
    // keeps the key of an ordinary read exactly what it was.
    const root = rootRefOf(args);
    return `nodes=${maxNodes}|chars=${maxChars}|filter=${filter}|diff=${diff}${root === '' ? '' : `|root=${root}`}`;
  }

  /**
   * Read one node's accessibility row by identity, without collecting the tree (§7.1).
   *
   * `Accessibility.getPartialAXTree` with `fetchRelatives: false` answers for one backend node.
   * It is deliberately *not* a subtree read: asking for relatives or assuming a subtree would
   * turn a one-node question into an unbounded walk the caller did not ask for. The node must
   * belong to the session handed in — a node inside an out-of-process iframe cannot be read
   * this way, and the caller falls back to the bounded tree read once rather than pretending
   * the partial answer is the whole page.
   *
   * The read is always fresh: pollers must not be served a cached row, or a wait would end on
   * a state that has already passed.
   *
   * @param identity - `{ backendNodeId }` from a reference this session minted.
   * @param options - `{ sessionId, timeoutMs, signal }`; the session must resolve the node.
   * @returns `{ found, role, name, value, states }` (never null: a missing node is `found: false`).
   */
  async readAxNode(identity, options = {}) {
    const backendNodeId = Number(identity?.backendNodeId ?? 0);
    if (!(backendNodeId > 0)) return { found: false, role: '', name: '', value: '', states: [], reason: 'this reference has no backend node id' };
    const sessionId = String(options.sessionId ?? '');
    if (sessionId === '') throw new CdpError('readAxNode needs the session the node belongs to', 'BAD_REQUEST');
    const result = await this.connection.send('Accessibility.getPartialAXTree', {
      backendNodeId,
      fetchRelatives: false,
    }, { sessionId, timeoutMs: options.timeoutMs, signal: options.signal });
    const nodes = Array.isArray(result?.nodes) ? result.nodes : [];
    const node = nodes.find((one) => Number(one?.backendDOMNodeId ?? 0) === backendNodeId) ?? null;
    if (node === null) return { found: false, role: '', name: '', value: '', states: [], reason: 'the browser returned no node for this id (it may have been replaced)' };
    return {
      found: true,
      role: String(node.role?.value ?? ''),
      name: String(node.name?.value ?? ''),
      value: node.value?.value === undefined ? '' : String(node.value.value),
      states: statesOf(node),
    };
  }

  /**
   * Read the accessibility tree of one page, bounded.
   *
   * The whole tree is collected and then filtered locally, which is honest but not optimal:
   * the receipt reports `collected` separately from `returned` so the cost of a filtered read
   * is visible rather than hidden behind the host's own trimming (§11). A known target should
   * eventually query a subtree instead.
   *
   * With a `root_ref` this is one element's row through the existing single-node read
   * (`readAxNode` / `getPartialAXTree`, `fetchRelatives: false`), not a subtree and not a
   * smaller tree: the answer keeps the node/ref shape of a full read with exactly one node in
   * it (§5.1). `diff` is refused for a scoped read on purpose — a delta against the whole-page
   * baseline would report everything outside the scope as removed.
   *
   * @param args - `{ targetId, filter, maxNodes, maxChars, timeoutMs, signal, rootRef }`.
   * @param hooks - `{ strict, assertDispatch, expectedEndpoint, expectedProfileDir }`；未传 = 原有行为。
   * @returns the read, in the tool's shape.
   */
  async readAx(args, hooks = {}) {
    // 严格后台：先核对实例归属与现场许可，再谈"读什么"。任何一步不成立，这里一个命令都不发。
    const binding = createStrictReadBinding(hooks);
    const bindingLabel = await binding.before({ session: this, targetId: String(args.targetId ?? ''), kind: 'state' });
    const annotate = (read) => (binding.active
      ? { ...read, strict: binding.after({ label: bindingLabel, documentGeneration: read?.documentGeneration }) }
      : read);
    const rootRef = rootRefOf(args);
    if (rootRef !== '') {
      // 首版不接局部 diff（§5.1）：全页 baseline 与一次局部读混在一起，会把"范围之外"报成一堆
      // 并不存在的"删除"。明确拒绝，而不是给一个看起来像 diff 的错误结论。
      if (args.diff === true) {
        throw new CdpError(
          `\`root_ref\` and \`diff\` cannot be combined in this version: the baseline is collected for the whole page, so a scoped read would report every node outside the element as removed. Read the element with \`root_ref\` (no \`diff\`), or read the page with \`diff\` and no \`root_ref\`. (browser_state_code=BROWSER_ROOT_REF_DIFF_UNSUPPORTED)`,
          'BROWSER_ROOT_REF_DIFF_UNSUPPORTED',
        );
      }
      return annotate(await readAxRoot(this, args, rootRef));
    }
    const deadline = performance.now() + clampBudget(args.timeoutMs, this.budgets.timeoutMs);
    const options = () => {
      const left = deadline - performance.now();
      if (left <= 0) throw new CdpError('the accessibility read budget was spent', 'CDP_TIMEOUT');
      return { timeoutMs: Math.max(1, Math.ceil(left)), signal: args.signal };
    };
    const maxNodes = clampBudget(args.maxNodes, this.budgets.maxNodes);
    const maxChars = clampBudget(args.maxChars, this.budgets.maxChars);
    const sessionId = await this.prepare(String(args.targetId), ['Page', 'Accessibility'], options());
    const targetKey = String(args.targetId);
    // The document this read is *of*, before the tree is collected (§6 the collection/navigation
    // race): a page that navigates while its tree is being walked would otherwise hand back
    // nodes from one document with the generation of another, and every reference minted from
    // them would claim to belong to a document the caller is no longer looking at.
    const documentBefore = this.documentGenerations.get(targetKey) ?? '';
    const tree = await this.connection.send('Accessibility.getFullAXTree', {}, { sessionId, ...options() });
    const frameTree = await this.connection.send('Page.getFrameTree', {}, { sessionId, ...options() });
    const children = [];
    const gather = branch => { for (const child of branch?.childFrames ?? []) { children.push(child.frame); gather(child); } };
    gather(frameTree?.frameTree);
    const nodeFrames = new Map();
    // Bounded expansion. OOPIFs that cannot be queried on this session are disclosed.
    const omittedFrames = [];
    for (const child of children.slice(0, 8)) {
      const generation = String(child.loaderId ?? '');
      this.frameGenerations.set(String(child.id), generation);
      while (this.frameGenerations.size > 512) this.frameGenerations.delete(this.frameGenerations.keys().next().value);
      try {
        const sub = await this.connection.send('Accessibility.getFullAXTree', { frameId: child.id }, { sessionId, ...options() });
        if (this.frameGenerations.get(String(child.id)) !== generation) throw new CdpError('child frame navigated during read', 'BROWSER_NAVIGATED_DURING_READ');
        for (const node of sub?.nodes ?? []) { nodeFrames.set(node, { frameId: String(child.id), frameGeneration: generation }); tree.nodes.push(node); }
      } catch (error) {
        if (['BROWSER_NAVIGATED_DURING_READ', 'BROWSER_DIALOG_OPEN', 'CDP_TIMEOUT', 'CDP_DISCONNECTED', 'CDP_CANCELLED'].includes(error?.code) || args.signal?.aborted) throw error;
        omittedFrames.push(String(child.id));
      }
    }
    omittedFrames.push(...children.slice(8).map(child => String(child.id)));
    const documentAfter = this.documentGenerations.get(targetKey) ?? '';
    if (documentBefore !== '' && documentAfter !== documentBefore) {
      throw new CdpError(`the page navigated while its accessibility tree was being read (document ${documentBefore} -> ${documentAfter}), so the nodes in hand belong to neither of the two states in a way that could be acted on. Read it again — a second read of a page that has stopped navigating is exact. (element_lookup=discarded)`, 'BROWSER_NAVIGATED_DURING_READ');
    }
    const raw = Array.isArray(tree?.nodes) ? tree.nodes : [];
    const modal = args.detectModal === true ? raw.find((node) =>
      node?.ignored !== true && ['dialog', 'alertdialog'].includes(node?.role?.value)
      && node.properties?.some((property) => property.name === 'modal' && property.value?.value === true)) : undefined;
    const frameId = String(tree?.nodes?.[0]?.frameId ?? '');
    // What this target is showing *now*, so a reference read against an older frame is refused
    // rather than resolved against whatever carries that node id today (§5.10).
    if (frameId !== '') this.currentFrames.set(targetKey, frameId);
    const documentGeneration = documentAfter;
    const filter = String(args.filter ?? '').toLowerCase();
    const useDiff = args.diff === true;
    // 方案 P2-1：基线作用域除了目标/文档/框架/filter/预算，还要含会话与连接代次——重连后的
    // 树来自另一个浏览器实例，"和上次相比"就不再是同一个比较。
    const scope = `${this.sessionKey}|${this.connection.generation}|${targetKey}|${documentGeneration}|${frameId}|${filter}|${maxNodes}|${maxChars}`;
    const baseline = useDiff ? (this.axBaselines.get(scope) ?? null) : null;
    const identityCounts = new Map();
    const current = new Map();
    let chars = 0;
    let truncated = omittedFrames.length > 0;
    let returned = 0;
    for (const node of raw) {
      if (node?.ignored === true) continue;
      const role = String(node?.role?.value ?? '');
      const name = String(node?.name?.value ?? '');
      const value = node?.value?.value === undefined ? '' : String(node.value.value);
      if (filter !== '' && !`${role} ${name} ${value}`.toLowerCase().includes(filter)) continue;
      if (returned >= maxNodes) { truncated = true; break; }
      const states = statesOf(node);
      const lineLength = role.length + name.length + value.length + states.join(',').length;
      if (chars + lineLength > maxChars) { truncated = true; break; }
      chars += lineLength;
      returned += 1;
      const backendNodeId = Number(node?.backendDOMNodeId ?? 0);
      // 身份优先用 backendDOMNodeId（同一元素跨读稳定）；没有它时退回 role|name，并给同名节点
      // 一个出现序号，否则两个同名按钮会互相冒充。
      const baseIdentity = backendNodeId > 0 ? `n:${backendNodeId}` : `s:${role}|${name}`;
      const occurrence = identityCounts.get(baseIdentity) ?? 0;
      identityCounts.set(baseIdentity, occurrence + 1);
      const key = occurrence === 0 ? baseIdentity : `${baseIdentity}#${occurrence}`;
      const previous = baseline?.get(key);
      const unchangedFields = previous !== undefined
        && previous.role === (role === '' ? 'unknown' : role)
        && previous.name === name
        && previous.value === value
        && (previous.states ?? []).join(',') === states.join(',');
      const ref = unchangedFields ? previous.ref : this.registerRef({
        targetId: String(args.targetId),
        frameId,
        documentGeneration,
        backendNodeId,
        role,
        name,
        ...(nodeFrames.get(node) ?? {}),
      });
      current.set(key, {
        ref,
        role: role === '' ? 'unknown' : role,
        name,
        value,
        states,
        backendNodeId,
        unchanged: unchangedFields,
      });
    }
    const rows = [...current.entries()].map(([key, row]) => ({ key, ...row }));
    const rowValue = (row) => ({ ref: row.ref, role: row.role, name: row.name, value: row.value, states: row.states, backendNodeId: row.backendNodeId });
    let nodes = rows.map(rowValue);
    let delta;
    let unchanged = false;
    if (useDiff && baseline !== null) {
      const added = rows.filter((row) => !baseline.has(row.key));
      const changed = rows.filter((row) => baseline.has(row.key) && row.unchanged !== true);
      // 预算截断时"这次没看到的节点"不等于"被删掉了"：只报数量、不报删除。
      const removed = truncated ? [] : [...baseline.entries()].filter(([key]) => !current.has(key));
      const same = rows.length - added.length - changed.length;
      unchanged = added.length === 0 && changed.length === 0 && removed.length === 0;
      nodes = unchanged ? [] : [...added, ...changed].map(rowValue);
      delta = {
        base: true,
        added: added.length,
        changed: changed.length,
        removed: removed.length,
        same,
        ...(truncated ? { removedOmitted: true } : {}),
        ...(removed.length > 0 ? { removedRefs: removed.map(([, row]) => ({ ref: row.ref, role: row.role, name: row.name })) } : {}),
      };
    } else if (useDiff) {
      // 第一次带 diff 的读没有基线：整棵返回，并说明这是基线而不是"没有变化"。
      delta = { base: false, added: rows.length, changed: 0, removed: 0, same: 0 };
    }
    this.axBaselines.delete(scope);
    this.axBaselines.set(scope, new Map(rows.map((row) => [row.key, { ref: row.ref, role: row.role, name: row.name, value: row.value, states: row.states }])));
    while (this.axBaselines.size > this.axBaselineLimit) {
      const oldest = this.axBaselines.keys().next().value;
      if (oldest === undefined) break;
      this.axBaselines.delete(oldest);
    }
    return annotate({
      nodes,
      filter,
      collected: raw.length,
      returned: nodes.length,
      truncated,
      refs: this.refs.size,
      documentGeneration,
      budget: { max_nodes: maxNodes, max_chars: maxChars },
      ...(modal === undefined ? {} : { modal: String(modal.name?.value ?? '').slice(0, 200) }),
      ...(omittedFrames.length ? { omittedFrames } : {}),
      ...(useDiff ? { diff: true, unchanged, delta } : {}),
    });
  }

  /**
   * Read the visible text of one page, bounded at the page end.
   *
   * The slice happens inside the page, so a 2 MB document does not cross the protocol before
   * being trimmed (§11: 文本在页面端或协议读取阶段尽量限制范围).
   *
   * With a `root_ref` the read starts at that element instead of `document.body`, which is what
   * makes it cheap when the caller already knows where the text is (§5.1). The visible-text
   * semantics stay the same — `innerText`, so hidden text is not smuggled into the answer and
   * there is no second "raw text" mode to choose between.
   *
   * `max_chars` bounds *what comes back*, not what the page does to produce it: `innerText` is a
   * layout-dependent read and the slice happens after it, so a large scoped subtree can still cost
   * a page-side layout pass before the limit ever applies. Starting at the right element is what
   * saves the work; the limit is not a hard bound on the whole read.
   */
  async readText(args, hooks = {}) {
    const binding = createStrictReadBinding(hooks);
    const bindingLabel = await binding.before({ session: this, targetId: String(args.targetId ?? ''), kind: 'text' });
    const annotate = (read) => (binding.active
      ? { ...read, strict: binding.after({ label: bindingLabel, documentGeneration: read?.documentGeneration }) }
      : read);
    const rootRef = rootRefOf(args);
    if (rootRef !== '') return annotate(await readTextRoot(this, args, rootRef));
    const maxChars = clampBudget(args.maxChars, this.budgets.maxChars);
    const sessionId = await this.prepare(String(args.targetId), ['Page', 'Runtime'], args);
    const expression = `(() => { const body = document.body; const full = body ? (body.innerText || '') : ''; return { total: full.length, text: full.slice(0, ${maxChars}) }; })()`;
    const evaluated = await this.connection.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }, { sessionId, timeoutMs: args.timeoutMs, signal: args.signal });
    if (evaluated?.exceptionDetails !== undefined) {
      throw new CdpError(`reading the page text failed: ${evaluated.exceptionDetails.text ?? 'the page threw while the text was read'}`, 'CDP_PROTOCOL_ERROR');
    }
    const value = evaluated?.result?.value ?? {};
    const text = String(value.text ?? '');
    const total = Number(value.total ?? text.length);
    const documentGeneration = this.documentGenerations.get(String(args.targetId)) ?? '';
    return annotate({
      text,
      total,
      truncated: total > text.length,
      returned_chars: text.length,
      documentGeneration,
      budget: { max_chars: maxChars },
    });
  }

  /**
   * Bounded diagnostic outline, assembled in the renderer before transmission.
   *
   * With a `root_ref` the same walker starts at that element instead of `document.body` (§5.1).
   * It is the same walker on purpose: the outline already bounds the node and output count inside
   * the page, so the only thing a scope changes is the node the stack begins with — a second,
   * "scoped" walker would be a second set of limits to keep in step.
   */
  async readDom(args, hooks = {}) {
    const binding = createStrictReadBinding(hooks);
    const bindingLabel = await binding.before({ session: this, targetId: String(args.targetId ?? ''), kind: 'dom' });
    const annotate = (read) => (binding.active
      ? { ...read, strict: binding.after({ label: bindingLabel, documentGeneration: read?.documentGeneration }) }
      : read);
    const rootRef = rootRefOf(args);
    if (rootRef !== '') return annotate(await readDomRoot(this, args, rootRef));
    const maxNodes = clampBudget(args.maxNodes, this.budgets.maxNodes);
    const maxChars = clampBudget(args.maxChars, this.budgets.maxChars);
    const sessionId = await this.prepare(String(args.targetId), ['Page', 'Runtime'], args);
    const before = this.documentGenerations.get(String(args.targetId)) ?? '';
    const expression = `(() => {
      const limit=${maxNodes}, cap=${maxChars}, stack=document.body?[{el:document.body,depth:0}]:[];
      ${DOM_OUTLINE_BODY}
    })()`;
    const evaluated = await this.connection.send('Runtime.evaluate', {expression,returnByValue:true}, {sessionId,timeoutMs:args.timeoutMs,signal:args.signal});
    if(evaluated.exceptionDetails)throw new CdpError('DOM outline evaluation failed','CDP_PROTOCOL_ERROR');
    if(before !== (this.documentGenerations.get(String(args.targetId)) ?? ''))throw new CdpError('page navigated during DOM read','BROWSER_NAVIGATED_DURING_READ');
    return annotate({...evaluated.result.value,documentGeneration:before,budget:{max_nodes:maxNodes,max_chars:maxChars}});
  }

  /**
   * Capture the page as the browser itself renders it（方案 P2-1）.
   *
   * Deliberately not a Windows screenshot with the browser in it: this is the page's own pixels,
   * in the page's own coordinate space. The reply therefore carries `coordinateSpace: 'css'` and
   * the viewport/content metrics, so a point read off this image is meaningful *as a CSS pixel*
   * and is never mistaken for a desktop frame coordinate.
   *
   * @param args - `{ targetId, format, quality, timeoutMs, signal }`.
   * @param hooks - `{ strict, assertDispatch, expectedEndpoint, expectedProfileDir }`；未传 = 原有行为。
   * @returns `{ base64, format, metrics, deviceScaleFactor, documentGeneration }`.
   */
  async captureScreenshot(args = {}, hooks = {}) {
    const binding = createStrictReadBinding(hooks);
    const bindingLabel = await binding.before({ session: this, targetId: String(args.targetId ?? ''), kind: 'screenshot' });
    const sessionId = await this.prepare(String(args.targetId), ['Page', 'Runtime'], args);
    const format = args.format === 'jpeg' ? 'jpeg' : 'png';
    const params = {
      format,
      fromSurface: true,
      captureBeyondViewport: false,
      ...(format === 'jpeg' && Number.isFinite(Number(args.quality)) ? { quality: Math.min(100, Math.max(1, Number(args.quality))) } : {}),
    };
    const shot = await this.connection.send('Page.captureScreenshot', params, { sessionId, timeoutMs: args.timeoutMs, signal: args.signal });
    const base64 = String(shot?.data ?? '');
    if (base64 === '') throw new CdpError('the browser returned no screenshot data for this page', 'CDP_PROTOCOL_ERROR');
    let metrics = null;
    try {
      metrics = await this.connection.send('Page.getLayoutMetrics', {}, { sessionId, timeoutMs: args.timeoutMs, signal: args.signal });
    } catch {
      metrics = null;
    }
    let deviceScaleFactor = null;
    try {
      const evaluated = await this.connection.send('Runtime.evaluate', { expression: 'window.devicePixelRatio', returnByValue: true, awaitPromise: false }, { sessionId, timeoutMs: args.timeoutMs, signal: args.signal });
      const value = Number(evaluated?.result?.value);
      if (Number.isFinite(value) && value > 0) deviceScaleFactor = value;
    } catch {
      // Reported as unknown rather than assumed to be 1: a wrong scale is a wrong click.
      deviceScaleFactor = null;
    }
    const capture = {
      base64,
      format,
      metrics,
      deviceScaleFactor,
      documentGeneration: this.documentGenerations.get(String(args.targetId)) ?? '',
    };
    if (!binding.active) return capture;
    return { ...capture, strict: binding.after({ label: bindingLabel, documentGeneration: capture.documentGeneration }) };
  }
}

/* ------------------------------------- the three scoped reads behind `root_ref` (§5.1) --- */

/**
 * The bounded DOM outline walker, shared by the whole-page read and the element-scoped one.
 *
 * The body starts after the `limit` / `cap` / `stack` declaration, so both callers keep their own
 * start node (`document.body` or `this`) while the walk, the limits and the truncated accounting
 * stay one piece of code. One walker, two entry points — not two outlines that would drift.
 */
const DOM_OUTLINE_BODY = `let text='',visited=0,truncated=false,frames=0;
      while(stack.length && visited<limit && text.length<cap) {
        const {el,depth}=stack.pop(); if(['SCRIPT','STYLE','TEMPLATE','NOSCRIPT'].includes(el.tagName))continue;
        visited++;
        const label=(el.getAttribute('aria-label')||'').slice(0,160);
        let own='',n=el.firstChild,scanned=0;for(;n&&scanned<32;n=n.nextSibling,scanned++){if(n.nodeType===3)own+=(n.nodeValue||'').slice(0,160-own.length);if(own.length>=160)break;}if(n)truncated=true;
        let line=' '.repeat(Math.min(depth,20))+'<'+el.tagName.toLowerCase()+(el.id?' id='+JSON.stringify(el.id.slice(0,80)):'')+(label?' label='+JSON.stringify(label):'')+'> '+own.replace(/\\s+/g,' ').trim()+'\\n';
        if(el.tagName==='IFRAME'){try{if(el.contentDocument?.body && frames++<8)stack.push({el:el.contentDocument.body,depth:depth+1});else {line+=' [frame omitted]\\n';truncated=true;}}catch{line+=' [cross-origin frame omitted]\\n';truncated=true;}}
        if(text.length+line.length>cap){text+=line.slice(0,cap-text.length);truncated=true;break;}text+=line;
        const kids=[];for(const parent of [el,...(el.shadowRoot?[el.shadowRoot]:[])]){let child=parent.firstElementChild;for(;child&&visited+stack.length+kids.length<limit;child=child.nextElementSibling)kids.push(child);if(child)truncated=true;}
        for(let i=kids.length-1;i>=0;i--)stack.push({el:kids[i],depth:depth+1});
      }
      return {text,collected:visited,truncated:truncated||stack.length>0,returned_chars:text.length};`;

/**
 * The fixed reader for a scoped text read: the element's own `innerText`, cut at the limit.
 *
 * Same `innerText` semantics as the whole-page read, so a scoped answer and a page answer never
 * disagree about what "visible text" means. `limit` arrives as an argument because the reading
 * function is a constant: the call's parameters are serialised into it, never spliced into it.
 */
const ROOT_TEXT_READER = `function (limit) {
      const element = this, full = element ? (element.innerText || '') : '';
      return { total: full.length, text: full.slice(0, Number(limit)) };
    }`;

/** The same DOM outline, starting at the element the reference names. */
const ROOT_DOM_READER = `function (limitArg, capArg) {
      const limit=Number(limitArg), cap=Number(capArg), stack=this?[{el:this,depth:0}]:[];
      ${DOM_OUTLINE_BODY}
    }`;

/**
 * `view: ax` with a `root_ref`: one element's row, through the single-node read the action layer
 * already waits on (`readAxNode` → `Accessibility.getPartialAXTree` with `fetchRelatives: false`).
 *
 * What comes back is the existing node/ref shape with exactly one node in it, and *not* a partial
 * AX tree dressed up as the full one: `readAxNode` returns a summary (role/name/value/states), and
 * this function must not turn that summary into something that looks like it carries child ids
 * (§5.1: 不能把 readAxNode 的摘要误当含 childIds 的原始 AX 树). No subtree is walked, so no recursion.
 *
 * `filter` is not applied: the reference already names one element, and a filter that excluded it
 * would answer "nothing" to a read the caller scoped on purpose. Field selectors are exactly what
 * the first version does not add (§5.1).
 */
async function readAxRoot(session, args, rootRef) {
  const deadline = performance.now() + clampBudget(args.timeoutMs, session.budgets.timeoutMs);
  const options = () => {
    const left = deadline - performance.now();
    if (left <= 0) throw new CdpError('the accessibility read budget was spent', 'CDP_TIMEOUT');
    return { timeoutMs: Math.max(1, Math.ceil(left)), signal: args.signal };
  };
  const maxNodes = clampBudget(args.maxNodes, session.budgets.maxNodes);
  const maxChars = clampBudget(args.maxChars, session.budgets.maxChars);
  const targetKey = String(args.targetId);
  const identity = resolveRootRef(session, rootRef, targetKey);
  const backendNodeId = Number(identity?.backendNodeId ?? 0);
  const empty = {
    nodes: [],
    filter: '',
    collected: 0,
    returned: 0,
    truncated: false,
    refs: session.refs.size,
    documentGeneration: session.documentGenerations.get(targetKey) ?? '',
    budget: { max_nodes: maxNodes, max_chars: maxChars },
    scope: { root_ref: rootRef, backendNodeId },
  };
  if (!(backendNodeId > 0)) return rootGoneAnswer(rootRef, backendNodeId, 'this reference has no backend node id, so there is no element to read', empty);
  const sessionId = await session.prepare(targetKey, ['Page', 'Accessibility'], options());
  const documentBefore = session.documentGenerations.get(targetKey) ?? '';
  let row;
  try {
    row = await session.readAxNode({ backendNodeId }, { sessionId, ...options() });
  } catch (error) {
    if (isChannelFailure(error)) throw error;
    row = { found: false, reason: String(error?.message ?? error) };
  }
  const documentGeneration = session.documentGenerations.get(targetKey) ?? '';
  if (documentBefore !== '' && documentGeneration !== documentBefore) {
    throw new CdpError(
      `the page navigated while this element was being read (document ${documentBefore} -> ${documentGeneration}), so the row in hand belongs to neither state. Read the element again once the page has stopped navigating. (browser_state_code=BROWSER_NAVIGATED_DURING_READ)`,
      'BROWSER_NAVIGATED_DURING_READ',
    );
  }
  if (row?.found !== true) return rootGoneAnswer(rootRef, backendNodeId, String(row?.reason ?? 'the browser returned no node for this id'), empty);
  const role = row.role === '' ? 'unknown' : row.role;
  const ref = session.registerRef({
    targetId: targetKey,
    frameId: String(identity.frameId ?? ''),
    documentGeneration,
    backendNodeId,
    role,
    name: row.name,
    // A child-frame reference keeps the loader id its document was read with, or the registry
    // would later accept it against a frame document that has been replaced (§5.10).
    ...(identity.frameGeneration !== undefined ? { frameGeneration: identity.frameGeneration } : {}),
  });
  return {
    nodes: [{ ref, role, name: row.name, value: row.value, states: row.states, backendNodeId }],
    filter: '',
    collected: 1,
    returned: 1,
    truncated: false,
    refs: session.refs.size,
    documentGeneration,
    budget: { max_nodes: maxNodes, max_chars: maxChars },
    scope: { root_ref: rootRef, backendNodeId },
  };
}

/** `view: text` with a `root_ref`: the element's visible text, cut at `max_chars`. */
async function readTextRoot(session, args, rootRef) {
  const maxChars = clampBudget(args.maxChars, session.budgets.maxChars);
  const targetKey = String(args.targetId);
  const identity = resolveRootRef(session, rootRef, targetKey);
  const backendNodeId = Number(identity?.backendNodeId ?? 0);
  const documentBefore = session.documentGenerations.get(targetKey) ?? '';
  const empty = {
    text: '',
    total: 0,
    truncated: false,
    returned_chars: 0,
    documentGeneration: session.documentGenerations.get(targetKey) ?? '',
    budget: { max_chars: maxChars },
    scope: { root_ref: rootRef, backendNodeId },
  };
  if (!(backendNodeId > 0)) return rootGoneAnswer(rootRef, backendNodeId, 'this reference has no backend node id, so there is no element to read', empty);
  // `DOM` joins the domains of the whole-page read because a scoped read resolves the element
  // first; the whole-page path is untouched.
  const sessionId = await session.prepare(targetKey, ['Page', 'DOM', 'Runtime'], args);
  const read = await readThroughRoot(session, sessionId, backendNodeId, ROOT_TEXT_READER, [{ value: maxChars }], args);
  if (documentBefore !== (session.documentGenerations.get(targetKey) ?? ''))
    throw new CdpError('page navigated during scoped text read', 'BROWSER_NAVIGATED_DURING_READ');
  if (read.ok !== true) return rootGoneAnswer(rootRef, backendNodeId, String(read.reason), empty);
  const value = read.value ?? {};
  const text = String(value.text ?? '');
  const total = Number(value.total ?? text.length);
  return {
    text,
    total,
    truncated: total > text.length,
    returned_chars: text.length,
    documentGeneration: session.documentGenerations.get(targetKey) ?? '',
    budget: { max_chars: maxChars },
    scope: { root_ref: rootRef, backendNodeId },
  };
}

/** `view: dom` with a `root_ref`: the same bounded outline, collected from that element down. */
async function readDomRoot(session, args, rootRef) {
  const maxNodes = clampBudget(args.maxNodes, session.budgets.maxNodes);
  const maxChars = clampBudget(args.maxChars, session.budgets.maxChars);
  const targetKey = String(args.targetId);
  const identity = resolveRootRef(session, rootRef, targetKey);
  const backendNodeId = Number(identity?.backendNodeId ?? 0);
  const before = session.documentGenerations.get(targetKey) ?? '';
  const empty = {
    text: '',
    collected: 0,
    truncated: false,
    returned_chars: 0,
    documentGeneration: before,
    budget: { max_nodes: maxNodes, max_chars: maxChars },
    scope: { root_ref: rootRef, backendNodeId },
  };
  if (!(backendNodeId > 0)) return rootGoneAnswer(rootRef, backendNodeId, 'this reference has no backend node id, so there is no element to read', empty);
  const sessionId = await session.prepare(targetKey, ['Page', 'DOM', 'Runtime'], args);
  const read = await readThroughRoot(session, sessionId, backendNodeId, ROOT_DOM_READER, [{ value: maxNodes }, { value: maxChars }], args);
  // A navigation is reported as a navigation, not as "the element disappeared": the outline in
  // hand would be from a document that is no longer on screen (same rule as the whole-page read).
  if (before !== (session.documentGenerations.get(targetKey) ?? '')) throw new CdpError('page navigated during DOM read', 'BROWSER_NAVIGATED_DURING_READ');
  if (read.ok !== true) return rootGoneAnswer(rootRef, backendNodeId, String(read.reason), empty);
  return {
    ...read.value,
    documentGeneration: before,
    budget: { max_nodes: maxNodes, max_chars: maxChars },
    scope: { root_ref: rootRef, backendNodeId },
  };
}
