/**
 * 主桌面前台许可（方案「在当前 agent 对话中批准使用主桌面」）。
 *
 * 这条流程的存在理由只有一句：**只有宿主收到的真实用户选择才能建立许可**。所以这个模块把
 * "问" 与 "答" 分开，把"答"与"用"再分开，每一层都留下可核对的绑定：
 *
 *   - `request` 只产出**问题**（动作/目标/原因/影响 + 三选一），不产生任何许可；
 *   - `decide` 只认 `source === 'host'`：`auto`、模型生成的文字、查看画面一律 `FOREGROUND_BAD_REQUEST`，
 *     而且拒绝时**不会**留下半张票或许可；
 *   - `once` 是一张**单次票据**：绑定 actionHash + targetFingerprint + generation + sessionId + taskId，
 *     `authorize` 处同步 check-and-set 消费，两个并发呈现者不可能都成功；
 *   - `always` 是一个**许可**：绑定 sessionId + taskId + generation，同任务后续前台步骤直接通过
 *     （`via: 'always-grant'`），撤回/代次变化/任务结束即刻作废；
 *   - 未答、过期、拒绝都等于**保持暂停**，不是批准；拒绝还会**粘住**：同一任务/代次/动作再次
 *     `authorize` 直接 `FOREGROUND_DENIED`，直到用户撤回、代次变化，或被显式再问一次。
 *   - 同一 `pendingActionId` 的第二次回调是 `FOREGROUND_DUPLICATE_CALLBACK`，不产生第二张票、
 *     不产生第二个许可；
 *   - 表全部有上限，键鼠输入与动作参数**不落表**：只留展示文案与调用方给的哈希/指纹。
 */

import { randomBytes } from 'node:crypto';

export const FOREGROUND_CHOICES = Object.freeze(['once', 'always', 'deny']);
/** 只有宿主回调是合法来源；`auto` / `model` / `view` 不是"用户选择"。 */
export const FOREGROUND_SOURCES = Object.freeze(['host']);

export const FOREGROUND_CODES = Object.freeze([
  'FOREGROUND_PENDING', 'FOREGROUND_APPROVED', 'FOREGROUND_DENIED', 'FOREGROUND_EXPIRED',
  'FOREGROUND_REVOKED', 'FOREGROUND_GENERATION_CHANGED', 'FOREGROUND_TARGET_CHANGED',
  'FOREGROUND_ACTION_CHANGED', 'FOREGROUND_DUPLICATE_CALLBACK', 'FOREGROUND_NOT_OWNER',
  'FOREGROUND_BAD_REQUEST', 'FOREGROUND_STALE_TASK',
]);

/** 对话里直接给出的三个选项。文案是用户可见的，改它等于改产品。 */
const OPTION_TEMPLATES = Object.freeze([
  { value: 'once', label: '批准此动作一次', note: '只执行问题里这一步；下次需要主桌面时重新询问' },
  { value: 'always', label: '一直批准', note: '仅本任务，可随时撤回' },
  { value: 'deny', label: '拒绝', note: '本步骤及依赖它的后续步骤保持暂停' },
]);

/** 看着像凭据的片段在展示文案里隐去：这里存的是给用户看的话，不是动作参数。 */
const SECRET_PATTERN = /((?:password|passwd|pwd|secret|token|密码|口令|密钥)\s*[:=：]\s*)(\S+)/gi;

const cloneOptions = () => OPTION_TEMPLATES.map((one) => ({ ...one }));

/** 压成一行、截断：问题要能塞进一条对话消息。 */
function clipText(value, max = 200) {
  if (value === undefined || value === null) return '';
  let text = String(value).replace(/\s+/g, ' ').trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

/** 展示文案：隐去凭据形状的片段，再截断。 */
function describeText(value, max) {
  return clipText(clipText(value, max * 2).replace(SECRET_PATTERN, (_all, head) => `${head}[已隐去]`), max);
}

/** 问题必须同时说清：具体动作、目标、原因、影响。缺哪一项都补一句诚实的默认描述。 */
function buildQuestion({ action, target, reason, impact }) {
  const actionText = describeText(action, 120) || '这一步只能在主桌面完成';
  const targetText = describeText(target, 120) || '主桌面上当前的窗口';
  const reasonText = describeText(reason, 160) || '后台路径覆盖不到这一步';
  const impactText = describeText(impact, 200) || '执行期间可能切换前台窗口、移动指针或注入键鼠；其余步骤仍在后台执行';
  return `这一步需要在主桌面上操作「${actionText}」（目标：${targetText}）。原因：${reasonText} 影响：${impactText} 允许使用主桌面吗？`;
}

/** 目标指纹可以是一个对象：比较用规范化串，存的是调用方给的原值。 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const field of Object.keys(value).sort()) out[field] = canonical(value[field]);
    return out;
  }
  return value;
}

function fingerprintKey(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  try {
    return JSON.stringify(canonical(value));
  } catch {
    return String(value);
  }
}

const normalizeGeneration = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
};

/**
 * @param options.now - 可注入时钟（测试用）。
 * @param options.ttlMs - 一条提问活多久（超过即 FOREGROUND_EXPIRED，保持暂停）。
 * @param options.limits - `{ pending, tickets, grants }`，每张表都有上限。
 */
export function createForegroundApprovals({ now = Date.now, ttlMs = 120_000, limits = {} } = {}) {
  const pendingLimit = Math.max(8, Number(limits.pending) || 64);
  const ticketLimit = Math.max(8, Number(limits.tickets) || 256);
  const grantLimit = Math.max(8, Number(limits.grants) || 64);
  const denialLimit = Math.max(8, Number(limits.denials) || 64);
  const defaultTtl = Math.max(1, Number(ttlMs) || 120_000);

  /** pendingActionId → 待办提问（含已决记录：重复回调要靠它认出"这是第二次"）。 */
  const pending = new Map();
  /** ticketId → 单次票据。 */
  const tickets = new Map();
  /** `sessionId\0taskId` → 一直批准。 */
  const grants = new Map();
  /** `sessionId\0taskId` → 撤回标记（撤回之后的下一次前台动作要重新询问）。 */
  const revokedTasks = new Map();
  /** sessionId → 会话级撤回标记。 */
  const revokedSessions = new Map();
  /** `sessionId\0taskId` → 任务已结束（旧任务上的待办/票据/许可都不再成立）。 */
  const staleTasks = new Map();
  /**
   * `sessionId\0taskId\0actionHash\0generation` → 拒绝记录。
   *
   * 拒绝必须"粘住"：用户在对话里点了「拒绝」，模型每重试一次就再问一遍，等于把用户的答案丢掉。
   * 所以 deny 落一条有期限的记录，同一个动作在同一任务/代次上直接回答 DENIED，直到用户撤回、
   * 代次变化，或用户被显式地再问一次（`request` 清掉同键）。
   */
  const denials = new Map();

  let sequence = 0;
  const stamp = () => `${(sequence += 1).toString(36)}-${Math.floor(now()).toString(36)}`;
  const keyOf = (value) => (value === undefined || value === null ? '' : String(value));
  const taskKey = ({ sessionId, taskId }) => `${keyOf(sessionId)}\u0000${keyOf(taskId)}`;
  const denialKey = ({ sessionId, taskId }, actionHash, generation) => `${keyOf(sessionId)}\u0000${keyOf(taskId)}\u0000${actionHash}\u0000${generation}`;

  const trim = (map, limit) => {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  /** 一条提问还活着吗（未决、未过期、任务没结束）。 */
  const isLivePending = (record) => record.decision === null
    && record.expiresAt > now()
    && !staleTasks.has(taskKey(record));
  const isLiveTicket = (ticket) => ticket.consumedAt === null && ticket.expiresAt > now();

  function pendingResult(record, extra = {}) {
    return {
      ok: true,
      code: 'FOREGROUND_PENDING',
      pendingActionId: record.pendingActionId,
      question: record.question,
      options: cloneOptions(),
      expiresAt: record.expiresAt,
      sessionId: record.sessionId,
      taskId: record.taskId,
      generation: record.generation,
      actionHash: record.actionHash,
      ...extra,
    };
  }

  /**
   * 同一会话、同一动作哈希上已经活着的提问（幂等建单：模型连点两步不该问成两条待办）。
   * @returns 活着的提问记录，或 `null`。
   */
  function pendingFor({ sessionId, taskId, generation, actionHash, targetFingerprint } = {}) {
    const owner = keyOf(sessionId);
    const hash = typeof actionHash === 'string' ? actionHash.trim() : '';
    if (hash === '') return null;
    for (const record of pending.values()) {
      if (record.sessionId !== owner) continue;
      if (taskId !== undefined && record.taskId !== keyOf(taskId)) continue;
      if (generation !== undefined && record.generation !== normalizeGeneration(generation)) continue;
      if (targetFingerprint !== undefined && record.targetKey !== fingerprintKey(targetFingerprint)) continue;
      if (record.actionHash !== hash) continue;
      if (!isLivePending(record)) continue;
      return {
        pendingActionId: record.pendingActionId,
        sessionId: record.sessionId,
        taskId: record.taskId,
        generation: record.generation,
        actionHash: record.actionHash,
        targetFingerprint: record.targetFingerprint,
        question: record.question,
        options: cloneOptions(),
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      };
    }
    return null;
  }

  /** 派发前提问。**不产生任何许可**，只产生一条待办。 */
  function request({ sessionId, taskId, generation, actionHash, targetFingerprint, action, target, reason, impact, ttl } = {}) {
    const owner = { sessionId: keyOf(sessionId), taskId: keyOf(taskId) };
    const hash = typeof actionHash === 'string' ? actionHash.trim() : '';
    if (hash === '') {
      return { ok: false, code: 'FOREGROUND_BAD_REQUEST', reason: '前台许可提问需要 actionHash（动作参数的哈希），否则票据无法绑定到这一步' };
    }
    if (staleTasks.has(taskKey(owner))) {
      return { ok: false, code: 'FOREGROUND_STALE_TASK', reason: '该任务已经结束：旧任务上不再建立前台许可', sessionId: owner.sessionId, taskId: owner.taskId };
    }
    const gen = normalizeGeneration(generation);
    const targetKey = fingerprintKey(targetFingerprint);
    // 用户被显式地再问一次：同键的旧拒绝作废（拒绝是粘的，但不是不能改主意）。
    denials.delete(denialKey(owner, hash, gen));

    // 同一步重复来问：复用同一条待办，用户不会看到同一个问题被问两次。
    for (const record of pending.values()) {
      if (!isLivePending(record)) continue;
      if (record.sessionId !== owner.sessionId || record.taskId !== owner.taskId) continue;
      if (record.generation !== gen || record.actionHash !== hash) continue;
      if (record.targetKey !== targetKey) continue;
      return pendingResult(record, { reused: true });
    }

    const lifetime = ttl !== undefined && ttl !== null && Number.isFinite(Number(ttl))
      ? Math.max(1, Math.trunc(Number(ttl)))
      : defaultTtl;
    const pendingActionId = `fg-pa-${stamp()}`;
    const record = {
      pendingActionId,
      sessionId: owner.sessionId,
      taskId: owner.taskId,
      generation: gen,
      actionHash: hash,
      targetFingerprint: targetFingerprint === undefined ? null : targetFingerprint,
      targetKey,
      // 只留展示文案：动作参数（params / text / password）根本不读也不存。
      action: describeText(action, 120),
      target: describeText(target, 120),
      reason: describeText(reason, 160),
      impact: describeText(impact, 200),
      question: buildQuestion({ action, target, reason, impact }),
      createdAt: now(),
      expiresAt: now() + lifetime,
      decision: null,
      decidedAt: null,
      decisionSource: null,
      ticketId: null,
    };
    pending.set(pendingActionId, record);
    trim(pending, pendingLimit);
    return pendingResult(record);
  }

  /** 宿主回调：`source` 必须是 host，`choice` 必须是三选一。重复回调不再产生任何东西。 */
  function decide({ pendingActionId, choice, sessionId, source = 'host' } = {}) {
    if (String(source ?? '') !== 'host') {
      return {
        ok: false,
        code: 'FOREGROUND_BAD_REQUEST',
        reason: '前台许可只能由宿主收到的真实用户选择建立；auto / 模型生成的文字 / 查看画面一律不接受',
        source: String(source ?? ''),
      };
    }
    if (!FOREGROUND_CHOICES.includes(choice)) {
      return { ok: false, code: 'FOREGROUND_BAD_REQUEST', reason: `未知的选择 ${JSON.stringify(String(choice))}；只能是 ${FOREGROUND_CHOICES.join(' / ')}` };
    }
    const record = pending.get(keyOf(pendingActionId));
    if (record === undefined) {
      return { ok: false, code: 'FOREGROUND_BAD_REQUEST', reason: `没有待办的前台动作 ${String(pendingActionId)}` };
    }
    if (sessionId !== undefined && sessionId !== null && record.sessionId !== keyOf(sessionId)) {
      return { ok: false, code: 'FOREGROUND_NOT_OWNER', reason: '这条待办属于另一个会话' };
    }
    if (staleTasks.has(taskKey(record))) {
      return { ok: false, code: 'FOREGROUND_STALE_TASK', reason: '该任务已经结束：这条待办的答复不再生效' };
    }
    if (record.decision !== null) {
      return {
        ok: false,
        code: 'FOREGROUND_DUPLICATE_CALLBACK',
        duplicate: true,
        pendingActionId: record.pendingActionId,
        decidedAt: record.decidedAt,
        previous: record.decision,
        reason: '这条待办已经答复过：重复回调不产生第二张票、不产生第二个许可',
      };
    }
    if (record.expiresAt <= now()) {
      record.decision = 'expired';
      record.decidedAt = now();
      return { ok: false, code: 'FOREGROUND_EXPIRED', pendingActionId: record.pendingActionId, expiresAt: record.expiresAt, reason: '这条提问已经过期：当前步骤保持暂停' };
    }

    record.decision = choice;
    record.decidedAt = now();
    record.decisionSource = 'host';
    // 用户这次的真实选择覆盖旧的撤回标记：撤回之后的重新询问是一次新的授权。
    revokedTasks.delete(taskKey(record));
    revokedSessions.delete(record.sessionId);

    if (choice === 'deny') {
      // 拒绝要粘住：同一任务/代次/动作再 authorize 直接 DENIED，不再建第二张待办。
      const denial = {
        sessionId: record.sessionId,
        taskId: record.taskId,
        actionHash: record.actionHash,
        generation: record.generation,
        targetFingerprint: record.targetFingerprint,
        pendingActionId: record.pendingActionId,
        since: now(),
        // 有期限：拒绝不是无限期的禁令，它跟着一次提问的生命周期走（按默认 TTL 计）。
        expiresAt: now() + defaultTtl,
      };
      denials.set(denialKey(record, record.actionHash, record.generation), denial);
      trim(denials, denialLimit);
      return {
        ok: true,
        code: 'FOREGROUND_DENIED',
        effective: 'deny',
        pendingActionId: record.pendingActionId,
        sessionId: record.sessionId,
        taskId: record.taskId,
        reason: '用户拒绝：本步骤及依赖它的后续步骤保持暂停',
        denial: { taskId: denial.taskId, actionHash: denial.actionHash, generation: denial.generation, since: denial.since, expiresAt: denial.expiresAt },
      };
    }
    if (choice === 'once') {
      const ticketId = `fg-tk-${randomBytes(18).toString('base64url')}`;
      const ticket = {
        ticketId,
        kind: 'foreground-once',
        pendingActionId: record.pendingActionId,
        sessionId: record.sessionId,
        taskId: record.taskId,
        generation: record.generation,
        actionHash: record.actionHash,
        targetFingerprint: record.targetFingerprint,
        targetKey: record.targetKey,
        issuedAt: now(),
        expiresAt: Math.min(record.expiresAt, now() + defaultTtl),
        consumedAt: null,
      };
      tickets.set(ticketId, ticket);
      record.ticketId = ticketId;
      trim(tickets, ticketLimit);
      return {
        ok: true,
        code: 'FOREGROUND_APPROVED',
        effective: 'once',
        pendingActionId: record.pendingActionId,
        ticket: { ...ticket },
      };
    }
    const grant = {
      sessionId: record.sessionId,
      taskId: record.taskId,
      generation: record.generation,
      since: now(),
      note: '仅本任务，可随时撤回',
      fromPending: record.pendingActionId,
    };
    grants.set(taskKey(record), grant);
    trim(grants, grantLimit);
    return {
      ok: true,
      code: 'FOREGROUND_APPROVED',
      effective: 'always',
      pendingActionId: record.pendingActionId,
      grant: { ...grant },
    };
  }

  /**
   * 派发前核对：代次 / 任务 / 动作哈希 / 目标指纹四项绑定。
   * 只在 `once` 票据上做一次同步 check-and-set。
   */
  function authorize({ sessionId, taskId, generation, actionHash, targetFingerprint } = {}) {
    const owner = { sessionId: keyOf(sessionId), taskId: keyOf(taskId) };
    const hash = typeof actionHash === 'string' ? actionHash.trim() : '';
    const targetKey = fingerprintKey(targetFingerprint);
    const gen = normalizeGeneration(generation);
    if (hash === '') {
      return { ok: false, code: 'FOREGROUND_BAD_REQUEST', reason: '核对前台许可需要 actionHash：没有它无法判断"这一步"是不是被批准的那一步' };
    }
    if (staleTasks.has(taskKey(owner))) {
      return { ok: false, code: 'FOREGROUND_STALE_TASK', reason: '该任务已经结束：旧任务上的前台许可不再成立', sessionId: owner.sessionId, taskId: owner.taskId };
    }

    const waiting = [];
    const staleGeneration = [];
    const changedAction = [];
    const changedTarget = [];
    const expired = [];
    const consumed = [];
    const denied = [];

    const grant = grants.get(taskKey(owner));
    if (grant !== undefined) {
      if (grant.generation === gen) {
        return { ok: true, code: 'FOREGROUND_APPROVED', via: 'always-grant', grant: { ...grant } };
      }
      staleGeneration.push({ kind: 'grant', generation: grant.generation });
    }

    for (const ticket of tickets.values()) {
      if (ticket.sessionId !== owner.sessionId || ticket.taskId !== owner.taskId) continue;
      const sameAction = ticket.actionHash === hash;
      const sameTarget = ticket.targetKey === targetKey;
      const sameGeneration = ticket.generation === gen;
      if (sameAction && sameTarget && sameGeneration) {
        if (ticket.consumedAt !== null) {
          consumed.push(ticket);
          continue;
        }
        if (ticket.expiresAt <= now()) {
          expired.push(ticket);
          continue;
        }
        // 单次消费：这一行是同步的 check-and-set，两个并发呈现者不可能都成功。
        ticket.consumedAt = now();
        return {
          ok: true,
          code: 'FOREGROUND_APPROVED',
          via: 'once-ticket',
          ticketId: ticket.ticketId,
          consumedAt: ticket.consumedAt,
          expiresAt: ticket.expiresAt,
        };
      }
      // 只把"还活着、还没用过"的票当作不一致的证据；用掉的票不是这次派发的许可。
      if (!isLiveTicket(ticket)) continue;
      if (!sameGeneration) {
        staleGeneration.push({ kind: 'ticket', generation: ticket.generation, ticketId: ticket.ticketId });
        continue;
      }
      if (!sameAction) {
        changedAction.push({ kind: 'ticket', ticketId: ticket.ticketId });
        continue;
      }
      if (!sameTarget) changedTarget.push({ kind: 'ticket', ticketId: ticket.ticketId });
    }

    // 拒绝记录：命中就保持暂停，不再建新待办（用户答过的问题不该每试一遍就问一遍）。
    const dispatchDenialKey = denialKey(owner, hash, gen);
    const denial = denials.get(dispatchDenialKey);
    if (denial !== undefined) {
      if (denial.expiresAt > now()) {
        return {
          ok: false,
          code: 'FOREGROUND_DENIED',
          pendingActionId: denial.pendingActionId,
          denial: {
            taskId: denial.taskId,
            actionHash: denial.actionHash,
            generation: denial.generation,
            since: denial.since,
            expiresAt: denial.expiresAt,
          },
          reason: '用户在对话里拒绝了这一步：本步骤及依赖它的后续步骤保持暂停',
        };
      }
      denials.delete(dispatchDenialKey);
    }

    for (const record of pending.values()) {
      if (record.sessionId !== owner.sessionId || record.taskId !== owner.taskId) continue;
      if (record.decision !== null) {
        if (record.decision === 'deny' && record.actionHash === hash && record.targetKey === targetKey) denied.push(record);
        continue;
      }
      const sameAction = record.actionHash === hash;
      const sameTarget = record.targetKey === targetKey;
      const sameGeneration = record.generation === gen;
      if (sameAction && sameTarget && sameGeneration) {
        if (record.expiresAt <= now()) {
          expired.push(record);
          continue;
        }
        waiting.push(record);
        continue;
      }
      if (record.expiresAt <= now()) continue;
      if (!sameGeneration) {
        staleGeneration.push({ kind: 'pending', generation: record.generation, pendingActionId: record.pendingActionId });
        continue;
      }
      if (!sameAction) {
        changedAction.push({ kind: 'pending', pendingActionId: record.pendingActionId });
        continue;
      }
      if (!sameTarget) changedTarget.push({ kind: 'pending', pendingActionId: record.pendingActionId });
    }

    if (waiting.length > 0) {
      return {
        ok: false,
        code: 'FOREGROUND_PENDING',
        pendingActionId: waiting[0].pendingActionId,
        question: waiting[0].question,
        expiresAt: waiting[0].expiresAt,
        reason: '已经问过用户、还没答复：当前步骤保持暂停',
      };
    }
    if (staleGeneration.length > 0) {
      return {
        ok: false,
        code: 'FOREGROUND_GENERATION_CHANGED',
        approvedGeneration: staleGeneration[0].generation,
        generation: gen,
        reason: '这次派发的代次与批准的代次不同：旧批准不能跨代使用，需要重新询问',
      };
    }
    if (changedAction.length > 0) {
      return {
        ok: false,
        code: 'FOREGROUND_ACTION_CHANGED',
        reason: '被批准的动作参数与这次要派发的动作不同：单次票据只对这一动作有效',
      };
    }
    if (changedTarget.length > 0) {
      return {
        ok: false,
        code: 'FOREGROUND_TARGET_CHANGED',
        reason: '批准时的目标与现在的目标不同：目标变了就要重新询问',
      };
    }
    if (revokedTasks.has(taskKey(owner)) || revokedSessions.has(owner.sessionId)) {
      return {
        ok: false,
        code: 'FOREGROUND_REVOKED',
        reason: '用户撤回了一直批准（或会话被停止）：新的前台派发停止，需要重新询问',
      };
    }
    if (expired.length > 0) {
      return { ok: false, code: 'FOREGROUND_EXPIRED', reason: '前台许可已经过期：当前步骤保持暂停，需要重新询问' };
    }
    if (denied.length > 0) {
      return {
        ok: false,
        code: 'FOREGROUND_PENDING',
        denied: true,
        reask: true,
        reason: '用户拒绝了这一步：保持暂停；要再试必须先重新询问',
      };
    }
    if (consumed.length > 0) {
      return {
        ok: false,
        code: 'FOREGROUND_PENDING',
        consumed: true,
        reask: true,
        reason: '这张单次票据已经用于该动作：同一动作再次执行需要重新询问',
      };
    }

    // 同一动作 + 同一目标上的活许可属于别的会话/任务：不是"没批准"，而是"不是你的"。
    for (const ticket of tickets.values()) {
      if (ticket.sessionId === owner.sessionId && ticket.taskId === owner.taskId) continue;
      if (!isLiveTicket(ticket)) continue;
      if (ticket.actionHash !== hash || ticket.targetKey !== targetKey) continue;
      return {
        ok: false,
        code: 'FOREGROUND_NOT_OWNER',
        reason: `这个动作的许可属于会话 ${ticket.sessionId} 的任务 ${ticket.taskId}`,
        owner: { sessionId: ticket.sessionId, taskId: ticket.taskId },
      };
    }
    for (const record of pending.values()) {
      if (record.sessionId === owner.sessionId && record.taskId === owner.taskId) continue;
      if (!isLivePending(record)) continue;
      if (record.actionHash !== hash || record.targetKey !== targetKey) continue;
      return {
        ok: false,
        code: 'FOREGROUND_NOT_OWNER',
        reason: `这个动作的提问属于会话 ${record.sessionId} 的任务 ${record.taskId}`,
        owner: { sessionId: record.sessionId, taskId: record.taskId },
      };
    }
    return {
      ok: false,
      code: 'FOREGROUND_PENDING',
      reask: true,
      reason: '本会话在这个任务上没有有效的前台许可：先提问并取得用户选择',
    };
  }

  /**
   * 清掉一个 owner 名下的待办/票据/许可/拒绝记录。
   * @param decision - 未决待办被记成什么（`revoked` / `stale`），不会变成"已批准"。
   */
  function clearOwner(owner, decision) {
    let pendingCount = 0;
    let ticketCount = 0;
    let grantCount = 0;
    let denialCount = 0;
    for (const record of pending.values()) {
      if (record.sessionId !== owner.sessionId || record.taskId !== owner.taskId) continue;
      if (record.decision !== null) continue;
      record.decision = decision;
      record.decidedAt = now();
      pendingCount += 1;
    }
    for (const [ticketId, ticket] of [...tickets]) {
      if (ticket.sessionId !== owner.sessionId || ticket.taskId !== owner.taskId) continue;
      if (ticket.consumedAt !== null) continue;
      tickets.delete(ticketId);
      ticketCount += 1;
    }
    if (grants.delete(taskKey(owner))) grantCount += 1;
    for (const [key, denial] of [...denials]) {
      if (denial.sessionId !== owner.sessionId || denial.taskId !== owner.taskId) continue;
      denials.delete(key);
      denialCount += 1;
    }
    return { pending: pendingCount, tickets: ticketCount, grants: grantCount, denials: denialCount };
  }

  /** 用户说「撤回一直批准」：立即停新前台派发，返回被作废的东西。 */
  function revoke({ sessionId, taskId, reason = '' } = {}) {
    const owner = { sessionId: keyOf(sessionId), taskId: keyOf(taskId) };
    const cleared = clearOwner(owner, 'revoked');
    // 只有真的作废了东西才留"撤回"标记：撤回一条只存在过的拒绝，不该让下一次 authorize 变成
    // REVOKED——那会让"用户改主意、重新问"看起来像"批准被夺走"。真正被夺走的许可是 grant/票/待办。
    const withdrawn = cleared.pending + cleared.tickets + cleared.grants;
    if (withdrawn > 0) revokedTasks.set(taskKey(owner), { at: now(), reason: String(reason ?? ''), withdrawn });
    return {
      ok: true,
      code: 'FOREGROUND_REVOKED',
      revokedPending: cleared.pending,
      revokedTickets: cleared.tickets,
      revokedGrants: cleared.grants,
      revokedDenials: cleared.denials,
      sessionId: owner.sessionId,
      taskId: owner.taskId,
      reason: String(reason ?? ''),
      at: now(),
    };
  }

  /** 会话被关/停止：清该会话全部待办、票据、许可、拒绝记录。 */
  function revokeSession(sessionId) {
    const sid = keyOf(sessionId);
    let revokedPending = 0;
    let revokedTickets = 0;
    let revokedGrants = 0;
    let revokedDenials = 0;
    const owners = new Set();
    for (const record of pending.values()) {
      if (record.sessionId === sid) owners.add(taskKey(record));
    }
    for (const ticket of tickets.values()) {
      if (ticket.sessionId === sid) owners.add(taskKey(ticket));
    }
    for (const denial of denials.values()) {
      if (denial.sessionId === sid) owners.add(taskKey(denial));
    }
    for (const key of grants.keys()) {
      if (key.startsWith(`${sid}\u0000`)) owners.add(key);
    }
    for (const key of owners) {
      const [ownerSession, ownerTask] = key.split('\u0000');
      const cleared = clearOwner({ sessionId: ownerSession, taskId: ownerTask }, 'revoked');
      revokedPending += cleared.pending;
      revokedTickets += cleared.tickets;
      revokedGrants += cleared.grants;
      revokedDenials += cleared.denials;
    }
    // 同 revoke：只有真的作废了许可/票据/待办，才把这个会话标成"被撤回"。
    if (revokedPending + revokedTickets + revokedGrants > 0) revokedSessions.set(sid, { at: now() });
    return {
      ok: true,
      code: 'FOREGROUND_REVOKED',
      revokedPending,
      revokedTickets,
      revokedGrants,
      revokedDenials,
      sessionId: sid,
      at: now(),
    };
  }

  /** 任务结束：清掉该任务的东西并打上"已结束"，旧任务不会再被复用。 */
  function endTask({ sessionId, taskId, reason = '' } = {}) {
    const owner = { sessionId: keyOf(sessionId), taskId: keyOf(taskId) };
    const cleared = clearOwner(owner, 'stale');
    staleTasks.set(taskKey(owner), { at: now(), reason: String(reason ?? '') });
    trim(staleTasks, pendingLimit);
    return {
      ok: true,
      code: 'FOREGROUND_STALE_TASK',
      sessionId: owner.sessionId,
      taskId: owner.taskId,
      cleared,
      reason: String(reason ?? ''),
      at: now(),
    };
  }

  /** 代次变化：清该会话全部待办/票据/许可（旧代次的东西一律不能再用）。 */
  function clearGeneration({ sessionId } = {}) {
    const sid = keyOf(sessionId);
    let clearedPending = 0;
    let clearedTickets = 0;
    let clearedGrants = 0;
    let clearedDenials = 0;
    for (const [id, record] of [...pending]) {
      if (record.sessionId !== sid) continue;
      pending.delete(id);
      clearedPending += 1;
    }
    for (const [id, ticket] of [...tickets]) {
      if (ticket.sessionId !== sid) continue;
      tickets.delete(id);
      clearedTickets += 1;
    }
    for (const key of [...grants.keys()]) {
      if (!key.startsWith(`${sid}\u0000`)) continue;
      grants.delete(key);
      clearedGrants += 1;
    }
    for (const key of [...revokedTasks.keys()]) {
      if (key.startsWith(`${sid}\u0000`)) revokedTasks.delete(key);
    }
    for (const [key, denial] of [...denials]) {
      if (denial.sessionId !== sid) continue;
      denials.delete(key);
      clearedDenials += 1;
    }
    revokedSessions.delete(sid);
    return { ok: true, sessionId: sid, cleared: { pending: clearedPending, tickets: clearedTickets, grants: clearedGrants, denials: clearedDenials } };
  }

  /** 面板用：本会话现存的许可 / 待办 / 票据计数。 */
  function summary(sessionId) {
    const sid = keyOf(sessionId);
    const liveGrants = [];
    for (const [key, grant] of grants) {
      if (grant.sessionId !== sid) continue;
      liveGrants.push({ taskId: grant.taskId, generation: grant.generation, since: grant.since, note: grant.note, key });
    }
    const livePending = [];
    for (const record of pending.values()) {
      if (record.sessionId !== sid) continue;
      if (!isLivePending(record)) continue;
      livePending.push({
        pendingActionId: record.pendingActionId,
        // 面板要用它把问题与具体步骤对上。
        actionHash: record.actionHash,
        taskId: record.taskId,
        generation: record.generation,
        question: record.question,
        // 面板只显示宿主给的标签：两处各写一份文案迟早会漂（面板写「批准一次」、后端当「一直批准」）。
        options: cloneOptions(),
        expiresAt: record.expiresAt,
        targetFingerprint: record.targetFingerprint,
      });
    }
    let live = 0;
    let consumed = 0;
    for (const ticket of tickets.values()) {
      if (ticket.sessionId !== sid) continue;
      if (ticket.consumedAt !== null) consumed += 1;
      else if (ticket.expiresAt > now()) live += 1;
    }
    // 面板要能看到"这一步被拒过"：拒绝是粘的，不在待办里，也不能看起来像"从没问过"。
    const liveDenials = [];
    for (const denial of denials.values()) {
      if (denial.sessionId !== sid) continue;
      if (denial.expiresAt <= now()) continue;
      liveDenials.push({
        taskId: denial.taskId,
        actionHash: denial.actionHash,
        generation: denial.generation,
        since: denial.since,
        expiresAt: denial.expiresAt,
        pendingActionId: denial.pendingActionId,
      });
    }
    return { sessionId: sid, grants: liveGrants, pending: livePending, denials: liveDenials, tickets: { live, consumed } };
  }

  /** 全量（诊断）。 */
  function list() {
    return {
      pending: [...pending.values()].map((record) => ({
        pendingActionId: record.pendingActionId,
        sessionId: record.sessionId,
        taskId: record.taskId,
        generation: record.generation,
        actionHash: record.actionHash,
        question: record.question,
        decision: record.decision,
        decidedAt: record.decidedAt,
        expiresAt: record.expiresAt,
      })),
      tickets: [...tickets.values()].map((ticket) => ({
        ticketId: ticket.ticketId,
        sessionId: ticket.sessionId,
        taskId: ticket.taskId,
        generation: ticket.generation,
        actionHash: ticket.actionHash,
        issuedAt: ticket.issuedAt,
        expiresAt: ticket.expiresAt,
        consumedAt: ticket.consumedAt,
      })),
      grants: [...grants.values()].map((grant) => ({ ...grant })),
      denials: [...denials.values()].map((denial) => ({
        sessionId: denial.sessionId,
        taskId: denial.taskId,
        actionHash: denial.actionHash,
        generation: denial.generation,
        since: denial.since,
        expiresAt: denial.expiresAt,
        pendingActionId: denial.pendingActionId,
      })),
      counts: { pending: pending.size, tickets: tickets.size, grants: grants.size, denials: denials.size },
    };
  }

  return {
    request,
    decide,
    authorize,
    pendingFor,
    revoke,
    revokeSession,
    endTask,
    clearGeneration,
    summary,
    list,
  };
}
