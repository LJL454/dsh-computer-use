/**
 * What an action **is**, and which of the four decisions it needs（方案 P0-4 的决策轴）.
 *
 * The document is emphatic that this is a *second axis*, not a renaming of the existing one:
 *
 *   | 既有 coverage 配置 | off / destructive / writes / all | 在哪些**类型**上加人工门禁 |
 *   | 本模块 actionDecision | auto / preapprovable / confirm / handoff | 对**这一个动作**作什么决定 |
 *
 * So nothing here decides "writes need approval" — the coverage axis already answers that. This
 * module answers a narrower question about one concrete action: *is this the action a ticket was
 * issued for, and what kind of permission does that action need?* For that it has to say what the
 * action is in a form that cannot be talked around:
 *
 *   - **canonical intent**: the tool, the action, the parameters that change the effect, and the
 *     target — normalised, key-sorted, hashed. Two calls that do the same thing hash the same; a call
 *     whose coordinates moved by one pixel does not;
 *   - **no secret in the hash input**: typed text and pasted content enter as length + SHA-256, never
 *     as text. The hash still binds the exact content, and the store never holds a password;
 *   - **unknown semantics are named as unknown**: a click on a window nobody classified is not
 *     silently "probably fine". The basis is recorded so a decision can be explained later.
 */
import { createHash } from 'node:crypto';

/** The four decisions, in the order the plan lists them. */
export const ACTION_DECISIONS = ['auto', 'preapprovable', 'confirm', 'handoff'];

/** Parameters whose *content* must never be stored, only bound. */
const SECRET_ARGS = ['text', 'keys', 'content', 'clipboard', 'value'];

/** Parameters that change what an action does, per tool family. Everything else is ignored. */
const EFFECT_ARGS = [
  'window', 'hwnd', 'x', 'y', 'from_frame', 'from_x', 'from_y', 'to_x', 'to_y', 'path', 'clicks',
  'button', 'modifiers', 'direction', 'amount', 'duration_ms', 'action', 'target', 'app', 'title',
  'name', 'control_type', 'automation_id', 'class_name', 'index', 'ref', 'op', 'sleep_after_ms',
  'steps', 'url', 'step', 'value', 'seconds', 'ms', 'timeout_ms', 'poll_ms', 'kind', 'condition',
  // 内容是**效果**的一部分，只是不以原文入库：一条"在这一点输入这几个字"的批准，如果绑不到文字，
  // 就等于批准"在这一点输入任何东西"。它们由 SECRET_ARGS 归约成"长度 + 指纹"。
  'text', 'keys', 'clipboard', 'content',
];

const stableKey = (key) => String(key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Deterministic JSON: key order must not change the hash, or two identical actions differ. */
export function canonicalJson(value) {
  const walk = (one) => {
    if (one === null || one === undefined) return null;
    if (Array.isArray(one)) return one.map(walk);
    if (typeof one === 'object') {
      const out = {};
      for (const key of Object.keys(one).map(stableKey).sort()) {
        const entry = walk(one[key]);
        if (entry !== null) out[key] = entry;
      }
      return out;
    }
    if (typeof one === 'number') return Number.isFinite(one) ? one : null;
    if (typeof one === 'boolean' || typeof one === 'string') return one;
    return null;
  };
  return JSON.stringify(walk(value));
}

/** SHA-256 of a canonical value, hex. */
export function hashCanonical(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * The parameters of one call that change its effect, with secrets reduced to a binding.
 *
 * @param args - the tool arguments.
 * @returns a plain object, key-sorted later by `canonicalJson`.
 */
export function effectParameters(args = {}) {
  const out = {};
  for (const key of Object.keys(args ?? {})) {
    // Bind every supplied field. A new action parameter must not silently escape approval hashing.
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (SECRET_ARGS.includes(key)) {
      // 内容不进哈希输入，只进"长度 + 指纹"：哈希仍然绑定原文（改一个字就换票），但存储里没有原文。
      const text = typeof value === 'string' ? value : canonicalJson(value);
      out[key] = { chars: text.length, sha256: createHash('sha256').update(text).digest('hex').slice(0, 32) };
      continue;
    }
    if (Array.isArray(value) && value.every(item => item !== null && typeof item === 'object')) {
      // 一个批次的每一步都是这个动作的一部分：批次的票必须绑定整串步骤，不能只绑定第一步。
      out[key] = value.map((step) => effectParameters(step));
      continue;
    }
    out[key] = isPlainObject(value) ? effectParameters(value) : value;
  }
  return out;
}

/**
 * A target fingerprint from what this plugin actually knows *without* a new worker round trip.
 *
 * Strong identity (PID + process creation time + image path) belongs to the writer's re-check
 * (P1-4/R4). What is available here is the last window enumeration, and it is labelled as such:
 * `source: 'enumeration-cache'` means "this is what the list said a moment ago", `'args-only'` means
 * the caller gave a handle and nothing else is known. A ticket bound to `args-only` is weaker, and
 * saying so is the point — not pretending a handle is an identity.
 *
 * @param input.hwnd - the handle the action names, when it names one.
 * @param input.enumeration - the last `windows` reply rows, if any.
 * @param input.observedAt - when that enumeration was taken.
 * @param input.frame - the frame id the action cites, if any.
 */
export function targetFingerprint({ hwnd = 0, enumeration = null, observedAt = null, frame = '', identity = null } = {}) {
  const handle = Number(hwnd) || 0;
  const row = handle > 0 && Array.isArray(enumeration)
    ? enumeration.find((one) => Number(one?.hwnd) === handle) ?? null
    : null;
  const fingerprint = {
    hwnd: handle,
    pid: row === null ? null : Number(row.pid ?? 0),
    process: row === null ? null : String(row.process ?? ''),
    windowClass: row === null ? null : String(row.className ?? row.class ?? ''),
    frame: typeof frame === 'string' ? frame : '',
    source: row === null ? (handle > 0 ? 'args-only' : 'none') : 'enumeration-cache',
    observedAt: row === null ? null : (Number.isFinite(Number(observedAt)) ? Number(observedAt) : null),
  };
  // 方案 P0-5/P1-6：只有**完整**的进程实例身份（pid + 创建时间 + 映像路径）才把来源升级成
  // worker-identity；缺一项就保留原来的弱标签，不借强标签的光。
  if (identity !== null && identity !== undefined && identity.strong === true && Number(identity.pid) > 0) {
    return {
      ...fingerprint,
      pid: Number(identity.pid),
      processCreatedAt: String(identity.createdAt),
      imagePath: String(identity.imagePath),
      ...(identity.signed === true || identity.signed === false ? { signed: identity.signed } : {}),
      frame: fingerprint.frame,
      source: 'worker-identity',
      observedAt: Number.isFinite(Number(identity.sampledAt)) ? Number(identity.sampledAt) : fingerprint.observedAt,
    };
  }
  return fingerprint;
}

/** Two fingerprints name the same target for ticket purposes. */
export function sameTarget(left, right) {
  if (left === null || right === null || left === undefined || right === undefined) return false;
  const a = left;
  const b = right;
  if (Number(a.hwnd) !== Number(b.hwnd)) return false;
  if (String(a.frame ?? '') !== String(b.frame ?? '')) return false;
  // A pid that is known on both sides has to agree; an unknown one cannot be used to claim a match.
  if (a.pid !== null && b.pid !== null && Number(a.pid) !== Number(b.pid)) return false;
  if (a.pid !== null && b.pid === null && Number(a.hwnd) > 0) return false;
  for (const key of ['source', 'processCreatedAt', 'imagePath', 'signed', 'endpoint', 'browserId', 'targetId', 'documentGeneration', 'imageSha256', 'signerThumbprint']) {
    if (a[key] !== undefined || b[key] !== undefined) if (canonicalJson(a[key]) !== canonicalJson(b[key])) return false;
  }
  return true;
}

/**
 * Normalise one call into the intent a ticket binds to.
 *
 * @param input.tool - the registered tool name.
 * @param input.args - its arguments.
 * @param input.kind - `read` | `write` | `destructive` (from `confirm-policy.classifyCall`).
 * @param input.target - a `targetFingerprint(...)`.
 * @param input.basis - why this risk class was chosen (the classifier's own words).
 */
export function normalizeIntent({ tool = '', args = {}, kind = 'write', target = null, basis = '' } = {}) {
  const action = String(args?.action ?? args?.op ?? '');
  const intent = {
    tool: String(tool),
    action,
    kind: String(kind),
    params: effectParameters(args),
    target,
  };
  return {
    ...intent,
    actionHash: hashCanonical(intent),
    targetFingerprint: target,
    /** Whether the *business* meaning of this action is known. Nothing in this build classifies it. */
    semantics: 'unknown',
    basis: String(basis),
  };
}

/** Whether two normalised intents are the same action (hash identity, not a field comparison). */
export function sameIntent(left, right) {
  return left !== null && right !== null && typeof left?.actionHash === 'string' && left.actionHash === right?.actionHash;
}

/**
 * The decision for one action（方案 P0-4 第 2 步）.
 *
 * @param input.decision - `auto` | `preapprovable` | `confirm` | `handoff`.
 * @param input.kind - the risk class; a `read` never needs a ticket.
 * @param input.hasPreapproval - whether a live preapproval covers this action.
 * @param input.hasTicket - whether a one-shot ticket bound to this exact action was consumed.
 * @returns `{ proceed, needs, code, reason }`; `needs` is what the caller has to obtain first.
 */
export function decideAction({ decision = 'auto', kind = 'write', hasPreapproval = false, hasTicket = false } = {}) {
  const chosen = ACTION_DECISIONS.includes(String(decision)) ? String(decision) : 'auto';
  if (String(kind) === 'read') {
    // 读是观察，不是动作：给它发票只会让"看一眼"也变成申请流程。
    return { proceed: true, needs: 'none', code: 'ACTION_AUTO', reason: 'reads are observations; the four action decisions do not gate them' };
  }
  if (chosen === 'auto') {
    return { proceed: true, needs: 'none', code: 'ACTION_AUTO', reason: 'actionDecision is "auto": ordinary checks apply and no ticket is needed' };
  }
  if (chosen === 'confirm') {
    return hasTicket
      ? { proceed: true, needs: 'none', code: 'ACTION_TICKET_OK', reason: 'a one-shot ticket bound to this exact action was consumed' }
      : { proceed: false, needs: 'ticket', code: 'APPROVAL_PENDING', reason: 'actionDecision is "confirm": this exact action needs one approval before anything is dispatched' };
  }
  if (chosen === 'preapprovable') {
    if (hasTicket) return { proceed: true, needs: 'none', code: 'ACTION_TICKET_OK', reason: 'a one-shot ticket for this exact action was presented' };
    if (hasPreapproval) return { proceed: true, needs: 'none', code: 'ACTION_PREAPPROVED', reason: 'a live preapproval covers this action and scope' };
    return { proceed: false, needs: 'preapproval', code: 'APPROVAL_REQUIRED', reason: 'actionDecision is "preapprovable": ask for a scope approval (object, actions, expiry, count) before this runs' };
  }
  // handoff：模型不派发，由用户自己做，然后重新观察。这是四档里唯一"不是等待"的一档。
  return { proceed: false, needs: 'handoff', code: 'HANDOFF_REQUIRED', reason: 'actionDecision is "handoff": this action is the user\'s to perform; nothing is dispatched and the next step is to look again afterwards' };
}

/** The policy, as `computer_help` and the panel publish it. */
export function describeActionDecisions() {
  return [
    { decision: 'auto', gate: 'none', note: 'ordinary checks only; no ticket' },
    { decision: 'preapprovable', gate: 'scope preapproval', note: 'object + actions + expiry + count' },
    { decision: 'confirm', gate: 'one-shot ticket per exact action', note: 'bound to action hash, target, epochs' },
    { decision: 'handoff', gate: 'never dispatched', note: 'the user performs it; re-observe afterwards' },
  ];
}
