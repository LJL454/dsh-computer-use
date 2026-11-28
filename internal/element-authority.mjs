import { buildElementV2, validateElementDescriptorV2 } from './registry-dtos.mjs';
import { revalidateWindow } from './app-resolver.mjs';

// --- Writer identity ---
/**
 * Writer-side identity verification contract（方案 P1-4.6 第 3 步）.
 *
 * This module is the **contract** the native writer half will have to satisfy, written in JS first so
 * the rules are testable before any C++ exists. The plan is precise about what must not happen:
 *
 *   * `path` / `automationId` may be used to **find candidates**, never to prove the element is the
 *     original one;
 *   * the descriptor records the path **from the original provider view** — a path taken from a
 *     pruned or filtered display row is not the same path;
 *   * a missing `runtimeId` needs an explicit substitute check, otherwise no actionable ref is issued;
 *   * "not found", "several found" and "identity differs" are three different refusals.
 *
 * Everything below is a refusal by default: an incomplete descriptor cannot pass by omission.
 */
export const WRITER_CODES = [
  'OK',
  'WRITER_NO_RUNTIME_ID',
  'WRITER_RUNTIME_ID_MISMATCH',
  'WRITER_VIEW_MISMATCH',
  'WRITER_TARGET_CHANGED',
  'WRITER_PRUNED_DESCRIPTOR',
  'WRITER_AMBIGUOUS',
  'WRITER_FALLBACK_INCOMPLETE',
  'WRITER_NOT_FOUND',
];

const same = (left, right) => String(left ?? '') === String(right ?? '') && String(left ?? '') !== '';

/**
 * @param descriptor - the committed record: `{ runtimeId?, automationId?, controlType, windowHwnd,
 *   processId, path?, providerView, identityFallback?, prunedFromDisplay? }`.
 * @param observed - what the writer found in-process: the same fields plus `view` and `instanceCount`.
 */
export function verifyWriterIdentity({ descriptor, observed } = {}) {
  const deny = (code, reason) => ({ ok: false, code, reason });
  if (descriptor === null || typeof descriptor !== 'object' || observed === null || typeof observed !== 'object') {
    return deny('WRITER_FALLBACK_INCOMPLETE', 'a descriptor and an observed element are both required');
  }
  if (descriptor.prunedFromDisplay === true) {
    return deny('WRITER_PRUNED_DESCRIPTOR', 'the descriptor was recorded from a pruned display row; its path is not the original tree path');
  }
  if (String(observed.view ?? '') !== String(descriptor.providerView ?? '') || String(descriptor.providerView ?? '') === '') {
    return deny('WRITER_VIEW_MISMATCH', `the descriptor was recorded in view "${String(descriptor.providerView ?? '')}" and the writer sees "${String(observed.view ?? '')}"`);
  }
  // 目标比较只在**两边都知道**的时候做：'' 与 '0' 都表示"这一次没说"，不是"另一个窗口"。
  //
  // 旧实现把未知当值比：读侧来自 managed 引擎时 `window.pid` 可能是 0，而 writer 解析出来的元素带着真实
  // pid，于是两个都在说同一扇窗，却被判成 WRITER_TARGET_CHANGED。这正是模块头部那句"缺字段导致的失败是
  // 没比成，不是元素变了"要防的事——只是当时只写在 fallback 上，没有写在这里。
  const knownTarget = (value) => {
    const text = String(value ?? '').trim();
    return text === '' || text === '0' ? null : text;
  };
  const wantedHwnd = knownTarget(observed.windowHwnd);
  const descriptorHwnd = knownTarget(descriptor.windowHwnd);
  if (wantedHwnd !== null && descriptorHwnd !== null && wantedHwnd !== descriptorHwnd) {
    return deny('WRITER_TARGET_CHANGED', `the window or process is not the one the descriptor was committed for (the writer resolved hwnd ${wantedHwnd}, the descriptor names hwnd ${descriptorHwnd})`);
  }
  const wantedPid = knownTarget(observed.processId);
  const descriptorPid = knownTarget(descriptor.processId);
  if (wantedPid !== null && descriptorPid !== null && wantedPid !== descriptorPid) {
    return deny('WRITER_TARGET_CHANGED', `the window or process is not the one the descriptor was committed for (the writer resolved pid ${wantedPid}, the descriptor names pid ${descriptorPid})`);
  }
  if (Number(observed.instanceCount ?? 1) > 1) {
    return deny('WRITER_AMBIGUOUS', `${Number(observed.instanceCount)} candidates match the search fields, so none of them can be called the original element`);
  }
  if (Number(observed.instanceCount ?? 1) === 0) {
    return deny('WRITER_NOT_FOUND', 'the writer found no element matching the descriptor; re-observe instead of retrying the selector');
  }

  const wantedRuntime = String(descriptor.runtimeId ?? '');
  if (wantedRuntime !== '') {
    const foundRuntime = String(observed.runtimeId ?? '');
    if (foundRuntime === '') {
      return deny('WRITER_NO_RUNTIME_ID', 'the descriptor was committed with a runtime id but the writer reports none, so identity cannot be re-established');
    }
    if (foundRuntime !== wantedRuntime) {
      return deny('WRITER_RUNTIME_ID_MISMATCH', `the runtime id changed from ${wantedRuntime} to ${foundRuntime}; this is a different element`);
    }
    return { ok: true, code: 'OK', reason: 'runtime id, view, window and process all match' };
  }

  // No runtime id in the descriptor: only an explicitly declared substitute may stand in, and every
  // field of that substitute has to match — an automation id on its own is not identity.
  const fallback = Array.isArray(descriptor.identityFallback) ? descriptor.identityFallback : [];
  if (fallback.length === 0) {
    return deny('WRITER_NO_RUNTIME_ID', 'no runtime id and no declared substitute identity, so no actionable ref can be issued');
  }
  const checks = {
    automationId: () => same(descriptor.automationId, observed.automationId),
    controlType: () => same(descriptor.controlType, observed.controlType),
    path: () => Array.isArray(descriptor.path) && Array.isArray(observed.path) && descriptor.path.join('>') === observed.path.join('>'),
  };
  for (const field of fallback) {
    const check = checks[field];
    if (check === undefined) {
      return deny('WRITER_FALLBACK_INCOMPLETE', `the descriptor declares a substitute identity field "${String(field)}" that this host cannot evaluate`);
    }
    if (check() !== true) {
      return deny('WRITER_FALLBACK_INCOMPLETE', `the substitute identity check "${field}" does not match, so the element cannot be confirmed`);
    }
  }
  return { ok: true, code: 'OK', reason: `runtime id absent; declared substitute ${fallback.join(' + ')} all match` };
}

/**
 * The fields the writer must report for the checks above to be possible. Kept next to the verifier so
 * the native side has one place to read the contract from.
 */
export const WRITER_REQUIRED_FIELDS = [
  'view',
  'windowHwnd',
  'processId',
  'controlType',
  'instanceCount',
  'runtimeId',
  'automationId',
  'path',
];

// --- Pre-dispatch dry validation ---
/**
 * The writer's dry validation（方案 P1-4 的 R4）.
 *
 * The writer already re-resolves and compares (`WRITER_*` codes in `writer-identity.mjs`). What R4 adds is
 * the sentence in front of it: **dry-validate first, and check the internal ticket** — so a descriptor that
 * points at a *different* element than the one the user approved is refused before anything is dispatched.
 *
 * Two checks, in this order, because they answer different questions:
 *
 *   1. **is this still the same element?** — `verifyWriterIdentity` (runtime id / view / target / ambiguity /
 *      pruned row). A failure here means the world moved.
 *   2. **does the ticket cover the element it claims?** — session, action hash and target identity. A
 *      failure here means the *approval* does not match, even if the element is intact.
 *
 * The result always says `dispatched: false`. This module never calls a write command; that is what makes
 * it safe to run in production on the way to one.
 */

export const DRY_CODES = Object.freeze([
  'OK',
  'DRY_NO_TICKET',
  'DRY_TICKET_SESSION_MISMATCH',
  'DRY_TICKET_ACTION_MISMATCH',
  'DRY_TICKET_TARGET_MISMATCH',
  // 同一个 pid，不同的进程实例：批准时的进程已经不在了（方案 P1-4 的"PID 复用"）。
  'DRY_TICKET_INSTANCE_MISMATCH',
  'DRY_TICKET_EXPIRED',
]);

/**
 * The host records carry providerView; the writer answers with `view`. Normalising here keeps the two
 * halves comparable without changing `verifyWriterIdentity`, which other callers and tests rely on.
 */
function normaliseObserved(observed) {
  if (observed === null || observed === undefined) return null;
  return { ...observed, view: String(observed.view ?? observed.providerView ?? '') };
}

const text = (value) => (value === null || value === undefined ? '' : String(value));

/**
 * Does this ticket cover this descriptor?
 *
 * The ticket is the approval's own record: `{ ticketId, sessionId, actionHash, target, expiresAt }`, where
 * `target` is the pending action's target fingerprint. A ticket issued for "click at 10,20 on hwnd 4321" does
 * not cover "Invoke on the Save button of another window", and that is the check.
 *
 * @param input.ticket - the approval ticket + its pending action's target.
 * @param input.descriptor - the element the writer is about to act on.
 * @param input.sessionId - who is asking.
 * @param input.actionHash - the hash of the action the caller intends to perform, when it knows it.
 */
export function ticketCovers({ ticket = null, descriptor = null, sessionId = '', actionHash = '', now = Date.now() } = {}) {
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  if (ticket === null || ticket === undefined) {
    return { ok: false, code: 'DRY_NO_TICKET', reason: 'no approval ticket was offered; a dry validation is always about a specific approved action' };
  }
  if (Number.isFinite(Number(ticket.expiresAt)) && Number.isFinite(nowMs) && Number(ticket.expiresAt) <= nowMs) {
    return { ok: false, code: 'DRY_TICKET_EXPIRED', reason: 'the approval expired before the writer got here' };
  }
  if (text(ticket.sessionId) !== text(sessionId) || text(sessionId) === '') {
    return { ok: false, code: 'DRY_TICKET_SESSION_MISMATCH', reason: `the ticket belongs to session "${text(ticket.sessionId)}", not "${text(sessionId)}"` };
  }
  if (text(actionHash) !== '' && text(ticket.actionHash) !== '' && text(actionHash) !== text(ticket.actionHash)) {
    return { ok: false, code: 'DRY_TICKET_ACTION_MISMATCH', reason: 'the ticket was issued for a different action than the one about to run' };
  }
  const target = ticket.target ?? null;
  if (target === null) return { ok: true, code: 'OK', reason: 'the ticket names no target, so only session and action were checked' };
  const wantedHwnd = Number(target.hwnd ?? 0);
  const descriptorHwnd = Number(descriptor?.windowHwnd ?? 0);
  if (wantedHwnd > 0 && descriptorHwnd > 0 && wantedHwnd !== descriptorHwnd) {
    return { ok: false, code: 'DRY_TICKET_TARGET_MISMATCH', reason: `the ticket is for hwnd ${wantedHwnd} and the descriptor names hwnd ${descriptorHwnd}` };
  }
  // A strong ticket (it carries the process instance) must also match the descriptor's process, when known.
  const wantedPid = Number(target.pid ?? 0);
  const descriptorPid = Number(descriptor?.processId ?? 0);
  if (wantedPid > 0 && descriptorPid > 0 && wantedPid !== descriptorPid) {
    return { ok: false, code: 'DRY_TICKET_TARGET_MISMATCH', reason: `the ticket is for pid ${wantedPid} and the descriptor names pid ${descriptorPid}` };
  }
  // 强身份：两边都知道进程创建时间时，它必须一致。pid 相同但创建时间不同 = pid 被复用，批准的那个进程已经没了。
  const wantedCreated = text(target.processCreatedAt);
  const descriptorCreated = text(descriptor?.processCreatedAt ?? descriptor?.createdAt);
  if (wantedCreated !== '' && descriptorCreated !== '' && wantedCreated !== descriptorCreated) {
    return {
      ok: false,
      code: 'DRY_TICKET_INSTANCE_MISMATCH',
      reason: `the ticket was issued for the process instance created at ${wantedCreated}, and this one was created at ${descriptorCreated}: the pid was reused`,
    };
  }
  // 映像路径同理，但只做大小写不敏感比较（Windows）。
  const wantedImage = text(target.imagePath).toLowerCase();
  const descriptorImage = text(descriptor?.imagePath).toLowerCase();
  if (wantedImage !== '' && descriptorImage !== '' && wantedImage !== descriptorImage) {
    return { ok: false, code: 'DRY_TICKET_INSTANCE_MISMATCH', reason: `the ticket is for ${wantedImage} and this descriptor names ${descriptorImage}` };
  }
  return { ok: true, code: 'OK', reason: 'session, action and target all agree with the ticket' };
}

/**
 * The whole dry validation: identity first, then the ticket. Always `dispatched: false`.
 *
 * @returns `{ ok, code, reason, dispatched, identity: {ok, code, reason}, ticket: {ok, code, reason} }`.
 */
export function dryValidate({ descriptor = null, observed = null, ticket = null, sessionId = '', actionHash = '', now = Date.now, requireTicket = true } = {}) {
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const identity = verifyWriterIdentity({ descriptor, observed: normaliseObserved(observed) });
  // 没要求票据时（actionDecision=auto 的调用）只做身份那一半，但要说清为什么——那不是跳过检查。
  const ticketVerdict = requireTicket === false && ticket === null
    ? { ok: true, code: 'OK', reason: 'this action needs no approval ticket, so only the element identity was checked' }
    : ticketCovers({ ticket, descriptor, sessionId, actionHash, now: nowMs });
  const ok = identity.ok === true && ticketVerdict.ok === true;
  return {
    ok,
    code: identity.ok === true ? ticketVerdict.code : identity.code,
    reason: identity.ok === true ? ticketVerdict.reason : identity.reason,
    dispatched: false,
    identity: { ok: identity.ok === true, code: identity.code, reason: identity.reason },
    ticket: { ok: ticketVerdict.ok === true, code: ticketVerdict.code, reason: ticketVerdict.reason },
    note: ok
      ? 'dry validation passed; nothing was dispatched — this only says the element and the approval still agree'
      : 'refused before dispatch: no input was sent',
  };
}

// --- Host element authority ---
/**
 * 宿主侧的 element 权威（方案 §4.2 / §4.5 的 `ui / observe.tree / text` 一行）.
 *
 * 帧那边的问题是"这张图还能不能据以落点"；元素这边的问题是"这个 runtimeId 还是不是同一个控件"。
 * 三次观察之间，PID 会被复用、runtimeId 会被复用、控件的 provider 视图也可能换（raw / control / content），
 * 所以一个 node id 不能自己当权威——它只是**这一代观察里**的一个句柄。
 *
 * 这一层做三件事，每件都能被拒绝：
 *
 *   * **把一次树观察登记成元素 token**：每个节点先过 `buildElementV2`（身份、视图、定位提示、区间、到期），
 *     拒绝的节点**逐条**报出来，而不是整棵树一起失败；
 *   * **token 绑定**：owner 会话、host boot、producer 代次、目标窗口、actionability —— 与帧同一组规则；
 *   * **不把查找提示当身份**：`locatorHint` 只写进 descriptor 供下次更快找到它；`authorize` 比的是 token 与代次，
 *     不是 automationId 撞没撞。
 *
 * 它不做的事：不读 COM、不派发输入、不判断批准。所以这一层能脱离 worker 单独测。
 */

export const ELEMENT_AUTHORITY_CODES = Object.freeze([
  'OK',
  'SESSION_REQUIRED',
  'GENERATION_REQUIRED',
  'TREE_EMPTY',
  'TOKEN_UNKNOWN',
  'PREVIEW_ONLY',
  'STALE_ELEMENT',
  'TARGET_CHANGED',
]);

/** 一次观察最多登记多少个元素：方案给 2,048 张 element descriptor，这里默认收得更紧。 */
const DEFAULT_MAX_NODES = 512;

const isPositive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;

/**
 * @param options.registry - `createHostRegistry(...)`
 * @param options.now - 注入时钟（与注册表同一个域）。
 * @param options.defaultTtlMs - 元素寿命。比帧短：控件树比一帧图变得快得多。
 * @param options.mappings - nodeId → token 的有界映射。
 * @param options.maxNodes - 一次观察最多登记多少节点。
 */
export function createHostElementAuthority({ registry, now = () => Date.now(), defaultTtlMs = 10_000, mappings = 512, maxNodes = DEFAULT_MAX_NODES } = {}) {
  if (registry === null || typeof registry?.commit !== 'function') throw new Error('createHostElementAuthority needs a host registry');
  const byNode = new Map();
  const byReference = new Map();
  const counters = { observations: 0, committed: 0, refused: 0, authorized: 0, denied: 0 };

  const remember = (nodeId, entry) => {
    byNode.set(String(nodeId), entry);
    while (byNode.size > mappings) byNode.delete(byNode.keys().next().value);
  };

  /**
   * 把一次树观察的节点登记成元素 token。
   *
   * @param input.nodes - `uitree` 回来的节点数组（每项至少要有 `runtimeId` 与 `controlType`）。
   * @param input.session / input.generation - 谁看的、哪一代生产者。
   * @param input.target - `{ hwnd, pid, processCreatedAt }`；hwnd 为 0 时整棵树都不登记（没有目标的元素没有权威）。
   * @param input.providerView - `raw` / `control` / `content`，缺省 `control`（与 uitree 的默认视图一致）。
   * @param input.ttlMs - 覆盖默认寿命。
   * @returns `{ ok, code, observationId, tokens, refused, counts }`；逐节点拒绝不会让整次观察失败。
   */
  function noteFromTree({ nodes = [], session = '', generation = '', target = null, providerView = 'control', ttlMs = defaultTtlMs } = {}) {
    const refuse = (code, reason) => { counters.refused += 1; return { ok: false, code, reason, observationId: '', tokens: {}, refused: [], counts: { asked: 0, committed: 0, refused: 0 } }; };
    if (typeof session !== 'string' || session === '') return refuse('SESSION_REQUIRED', 'an element observation needs the session that owns it');
    if (typeof generation !== 'string' || generation === '') return refuse('GENERATION_REQUIRED', 'an element observation needs the producer generation');
    if (!Array.isArray(nodes) || nodes.length === 0) return refuse('TREE_EMPTY', 'there is no node to stand behind');
    const hwnd = Number(target?.hwnd ?? 0);
    if (!isPositive(hwnd)) return refuse('TARGET_CHANGED', 'an element observation needs a positive HWND; a node without a window has no target to be checked against');

    const captured = registry.capture({
      kind: 'tree',
      session,
      producerGeneration: generation,
      target: { hwnd: String(Math.trunc(hwnd)), ...(isPositive(target?.pid) ? { pid: Number(target.pid) } : {}), ...(target?.processCreatedAt === undefined || target?.processCreatedAt === null ? {} : { processCreatedAt: String(target.processCreatedAt) }) },
      ttlMs: Math.max(1_000, Number(ttlMs) || defaultTtlMs),
    });
    if (captured.ok !== true) {
      counters.refused += 1;
      return { ok: false, code: captured.code, reason: captured.reason, observationId: '', tokens: {}, refused: [], counts: { asked: nodes.length, committed: 0, refused: nodes.length } };
    }
    counters.observations += 1;
    const expiresAt = now() + Math.max(1_000, Number(ttlMs) || defaultTtlMs);
    const tokens = {};
    const refused = [];
    const limited = nodes.slice(0, Math.max(1, maxNodes));
    for (const node of limited) {
      const nodeId = typeof node?.runtimeId === 'string' ? node.runtimeId : '';
      if (nodeId === '') {
        refused.push({ nodeId: '', code: 'IDENTITY_REQUIRED', reason: 'this row carries no runtimeId, so there is no element identity to keep' });
        continue;
      }
      const sampledFrom = Number.isFinite(Number(node?.observedAt)) ? Number(node.observedAt) : now();
      const built = buildElementV2({
        observationId: captured.observationId,
        ownerSession: session,
        hostBootId: registry.bootId,
        producerGeneration: generation,
        target: {
          hwnd: String(Math.trunc(hwnd)),
          pid: Number(target?.pid ?? 0) > 0 ? Number(target.pid) : 0,
          ...(target?.processCreatedAt === undefined || target?.processCreatedAt === null ? {} : { processCreatedAt: String(target.processCreatedAt) }),
          runtimeId: nodeId,
          providerView,
          controlType: String(node?.controlType ?? ''),
        },
        locatorHint: {
          runtimeId: nodeId,
          ...(typeof node?.automationId === 'string' && node.automationId !== '' ? { automationId: node.automationId } : {}),
        },
        revisions: Number.isFinite(Number(node?.revision)) ? { layout: Number(node.revision) } : {},
        sampledFrom,
        sampledTo: now(),
        expiresAt,
        now: now(),
      });
      if (built.ok !== true) {
        counters.refused += 1;
        refused.push({ nodeId, code: built.code, reason: built.reason });
        continue;
      }
      const committed = registry.commit({ observationId: captured.observationId, session, kind: 'element', descriptor: built.dto });
      if (committed.ok !== true) {
        counters.refused += 1;
        refused.push({ nodeId, code: committed.code, reason: committed.reason });
        continue;
      }
      counters.committed += 1;
      tokens[nodeId] = committed.token;
      if(node.ref){byReference.set(JSON.stringify([session,node.ref]),committed.token);while(byReference.size>mappings)byReference.delete(byReference.keys().next().value);}
      remember(nodeId, { token: committed.token, state: built.dto.actionability, at: now(), descriptor: built.dto });
    }
    return {
      ok: true,
      code: 'OK',
      observationId: captured.observationId,
      tokens,
      refused,
      counts: { asked: nodes.length, committed: Object.keys(tokens).length, refused: refused.length, truncated: Math.max(0, nodes.length - limited.length) },
    };
  }

  /** nodeId → token（有界）。 */
  function tokenFor(nodeId, session, reference) {
    if(session!==undefined)return byReference.get(JSON.stringify([session,reference]))??'';
    const entry = byNode.get(String(nodeId));
    return entry === undefined ? '' : entry.token;
  }

  /** nodeId → 这一代观察记下的 descriptor（只读副本，供调用方构造 payload）。 */
  function descriptorFor(nodeId) {
    const entry = byNode.get(String(nodeId));
    return entry === undefined ? null : { ...entry.descriptor };
  }

  /**
   * 动作前的联合检查：token + 会话 + 代次 + 目标窗口 + actionability。
   *
   * 与帧同一个方向：**没有 token 就没有动作**，不回退到 automationId/name 去找一个"差不多的控件"。
   * 方案要的正是这一点——强身份不能回退成弱 selector。
   */
  function authorize({ token = '', session = '', generation = '', hwnd = 0, forAction = true } = {}) {
    const deny = (code, reason) => { counters.denied += 1; return { ok: false, code, reason }; };
    if (typeof token !== 'string' || token === '') return deny('TOKEN_UNKNOWN', 'an element action needs a committed host element token, not a node id');
    const resolved = registry.resolve(token, { session, producerGeneration: generation, kind: 'element', forAction });
    if (resolved.ok !== true) {
      // 过期元素对调用方的意思不是"登记表里过期了"，而是"这个控件的那次观察已经过期，重新观察"。
      // 用同一个码说这件事，调用方才能区分"这张 token 从没存在过"和"它过时了"。
      const code = resolved.code === 'REGISTRY_EXPIRED' ? 'STALE_ELEMENT' : resolved.code;
      return deny(code, resolved.reason);
    }
    const descriptor = resolved.descriptor ?? null;
    const wants = Number(hwnd ?? 0);
    if (wants > 0) {
      const actual = Number(descriptor?.target?.hwnd ?? 0);
      if (actual > 0 && actual !== wants) return deny('TARGET_CHANGED', `that token was committed for hwnd ${actual}, the call names ${wants}`);
    }
    if (forAction === true && descriptor?.actionability !== 'actionable') return deny('PREVIEW_ONLY', 'that element token is preview: it has no locator hint to act on');
    // 结构可能已经变了：descriptor 自己再过一遍不变量（到期、区间、视图），而不是信 commit 时的结论。
    const revalidated = validateElementDescriptorV2(descriptor, { now: now() });
    if (revalidated.ok !== true) return deny(revalidated.code === 'EXPIRED' ? 'STALE_ELEMENT' : revalidated.code, revalidated.reason);
    counters.authorized += 1;
    return { ok: true, code: 'OK', token, tokenDigest: resolved.tokenDigest, descriptor };
  }

  function forget(nodeId) {
    return byNode.delete(String(nodeId));
  }

  function stats() {
    return {
      authority: 'host element (v2 descriptor)',
      mappedNodes: byNode.size,
      limits: { mappings, maxNodes, defaultTtlMs },
      counters: { ...counters },
      registry: registry.stats(),
    };
  }

  return { noteFromTree, tokenFor, descriptorFor, authorize, forget, stats };
}

// --- Window guard ---
/**
 * Re-checking a window before anything is dispatched（方案 P0-5 第 5 步）.
 *
 * A handle is not an identity. Between the moment a caller read a window and the moment a write is
 * dispatched, that window can close and Windows can hand the same numeric handle to a different
 * process. Sending a click, a key or a UIA action into the recycled handle is the quiet version of
 * "the model acted on the wrong window": everything succeeds, and the wrong application changed.
 *
 * The defence has two halves:
 *
 *   1. **Remember what was seen.** Every enumeration the host performs records `hwnd → {pid,
 *      startedAt, title}` for that session. Only what this plugin actually observed is remembered;
 *      nothing is inferred.
 *   2. **Compare at dispatch.** Before a call that names a handle, look it up again. A different pid
 *      or a different process start time means the handle was recycled → refuse. A handle we never
 *      saw is allowed through with `verified: false`, because refusing everything a caller did not
 *      read first would break legitimate flows; the receipt says it was not verified.
 *
 * The memory is bounded and expires: a window seen ten minutes ago is not evidence about the window
 * that carries that handle now.
 */


const DEFAULT_LIMIT = 256;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * Build one window-identity memory.
 * @param options.limit - how many handles per session are remembered.
 * @param options.ttlMs - how long a remembered handle stays evidence.
 * @param options.now - injectable clock (tests).
 */
export function createWindowMemory({ limit = DEFAULT_LIMIT, ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
  const sessions = new Map(); // sessionKey -> Map(hwnd -> {pid, startedAt, title, at})
  const capacity = Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT));

  const tableFor = (sessionKey, create = false) => {
    const key = String(sessionKey ?? '');
    let table = sessions.get(key);
    if (table === undefined && create) {
      table = new Map();
      sessions.set(key, table);
    }
    return table;
  };

  return {
    /** Record what an enumeration saw. Called with the raw worker rows. */
    note(sessionKey, rows = []) {
      const table = tableFor(sessionKey, true);
      for (const row of Array.isArray(rows) ? rows : []) {
        const hwnd = Number(row?.hwnd ?? 0);
        if (!(hwnd > 0)) continue;
        table.set(hwnd, {
          pid: Number(row.pid ?? 0),
          startedAt: String(row.startedAt ?? ''),
          title: String(row.title ?? ''),
          at: now(),
        });
      }
      // Oldest first, and expired entries go entirely: a stale handle is worse than none.
      const at = now();
      for (const [hwnd, entry] of table) {
        if (at - entry.at > ttlMs || table.size > capacity) table.delete(hwnd);
      }
      return table.size;
    },
    /** What was remembered for one handle, or null. */
    get(sessionKey, hwnd) {
      const table = tableFor(sessionKey);
      const entry = table?.get(Number(hwnd));
      if (entry === undefined) return null;
      if (now() - entry.at > ttlMs) {
        table.delete(Number(hwnd));
        return null;
      }
      return { ...entry };
    },
    /** Forget one handle (it closed, or it was refused). */
    forget(sessionKey, hwnd) {
      tableFor(sessionKey)?.delete(Number(hwnd));
    },
    /**
     * Forget everything remembered for one session: the whole table goes, not one handle.
     * Called when the session is gone (`session/disposed`); repeated calls release nothing more.
     * @returns how many handles that session had remembered.
     */
    forgetSession(sessionKey) {
      const key = String(sessionKey ?? '');
      const table = sessions.get(key);
      if (table === undefined) return 0;
      const released = table.size;
      sessions.delete(key);
      return released;
    },
    /** The memory's size for one session, for status. */
    describe(sessionKey) {
      return { remembered: tableFor(sessionKey)?.size ?? 0, limit: capacity, ttlMs };
    },
  };
}

/**
 * Decide whether a write may be dispatched at one handle.
 *
 * @param input.memory - the memory built above.
 * @param input.sessionKey - whose memory to consult.
 * @param input.hwnd - the handle the call names.
 * @param input.rows - a *fresh* enumeration.
 * @param input.workflow - a short label for the message ('action', 'ui action', 'batch step 3').
 * @returns `{ ok, verified, row?, reason? }` — `ok: false` means refuse before dispatch.
 */
export function checkDispatch({ memory, sessionKey = '', hwnd = 0, rows = [], workflow = 'call', remembered: rememberedInput, allowMinimized = false } = {}) {
  const wanted = Number(hwnd);
  if (!(wanted > 0)) return { ok: true, verified: false, reason: 'no handle was named, so there is nothing to re-check' };
  // The caller may hand the remembered identity in explicitly. That matters: the fresh enumeration
  // is also written to the memory, and comparing against a value this very call just rewrote would
  // always pass — the check would look present and prove nothing.
  const remembered = rememberedInput !== undefined ? rememberedInput : (memory?.get?.(sessionKey, wanted) ?? null);
  const checked = revalidateWindow({ target: { hwnd: wanted, pid: remembered?.pid ?? 0, startedAt: remembered?.startedAt ?? '' }, rows });
  if (checked.ok !== true) {
    const first = String(checked.reason ?? 'the window is not there any more');
    return {
      ok: false,
      code: checked.code,
      verified: true,
      reason: `${first}. Nothing was dispatched for this ${workflow}. Use computer_windows in this session, identify the intended window, then use its current hwnd.`,
    };
  }
  if (checked.row.minimized === true && !allowMinimized) {
    return {
      ok: false,
      code: 'WINDOW_MINIMIZED',
      verified: true,
      row: checked.row,
      reason: `hwnd ${wanted} (${JSON.stringify(checked.row.title)}) is minimized. Use a focus or restore step, computer_windows({ focus_hwnd: ${wanted} }), or computer_ui_action({ action: "restore", hwnd: ${wanted} }).`,
    };
  }
  if (remembered === null) {
    return {
      ok: true,
      verified: false,
      row: checked.row,
      reason: 'this handle was not read by this session first, so its identity could not be checked — only its existence was',
    };
  }
  return { ok: true, verified: true, row: checked.row };
}
