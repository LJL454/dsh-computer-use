/**
 * 提交幂等（契约 r5 §21；方案第 14 行最后一句「若上次提交已发送且结果未知，先读回，避免重复提交」）。
 *
 * 这一层只回答一个问题：**这一次提交，现在能不能发？** 它不管"怎么发"，也不管"发到哪"；
 * 它管的是"同一件事被发第二遍"。这个错在本插件里其实已经以零散口径存在过
 * （`actionSent:true && outcome:'unknown'` 不自动重放），但零散口径的毛病是：每一条新的派发路径
 * 都要自己记一遍，漏一条就是一次重复提交。所以这里把它做成一张**按动作键记名的表**：
 *
 *   · `before` 在派发**前**占一个位子，拿到 `submissionId`（没有它，`after` 就没有地方登记）；
 *   · `after` 把这一次的结局登记回去：`ok` / `failed` / `unknown` / `refused`；
 *   · `resolve` 在读回之后结案：**只有读回能证明"没发生"（`proved:'not-applied'`）才放开重发**。
 *
 * 四条刻意的规则：
 *
 *   1. **未知不等于失败。** `outcome:'unknown'`、读回 `inconclusive`、以及"读回根本没做"都只说明
 *      "看不出来"，而看不出来不代表没发生。它们一律继续占位并 `retryAllowed:false`
 *      （`SUBMIT_STILL_UNKNOWN`）。能放开重发的只有 `proved:'not-applied'`——那时已有证据说
 *      "目标上什么都没变"。
 *   2. **`refused` 不占位。** 它的意思是"这一笔在派发前就被拒了，什么都没发出去"，所以一登记就把
 *      位子退掉，让人可以立刻重试，而不是白等一个 TTL。
 *   3. **`failed` 也占位。** 传输层失败不能证明"没发生"：命令可能已经在路上、页面可能已经提交。
 *      它和 `unknown` 的唯一区别是措辞，占位与"先读回"的待遇相同。
 *   4. **不存明文。** 表里只有：会话/任务标识、工具名、调用方给的 `actionHash`、目标指纹的**摘要**、
 *      读回证据的**摘要**。动作参数（输入的文字、文件路径、口令）根本不进这张表——`pending()` 是给
 *      面板与诊断看的，那种内容迟早被复制粘贴进聊天窗口。
 *
 * 失败的默认方向统一是"发不了"：表满时拒绝新提交（`SUBMIT_LIMIT`），而不是淘汰一条**结果未知**的
 * 记录（淘汰它等于立刻开一次重发窗口，正是本模块要防的事）。能提前淘汰的只有已经**证明生效**的记录。
 *
 * 接线点（给 lead 备查；本模块不 import 任何人，可单独单测）：
 *   · 网页：`browser/actions.mjs` 里真正会提交的步骤（`click` 命中提交按钮 / `press` Enter /
 *     `fill` 之后的提交），在 `Input.dispatch*` 之前 `before`，在回执成型处 `after`，
 *     页面状态尾读（`state:true` 或后续 `wait_for` + 读取）之后 `resolve`；
 *   · 桌面/来宾：`internal/guest-chain.mjs` 的 `step` 派发与 `internal/guest-bridge.mjs` 的
 *     `actionSent/outcomeConfirmed` 组合处（`actionSent:true & outcomeConfirmed:false` 正是
 *     `after({outcome:'unknown'})`），读回由下一次观察（UIA/截图/控件值）给出 `resolve`；
 *   · 回执层：`internal/receipt.mjs` 的 `RECOVERY.observe` 分支，`mayRetry()` 为 false 时不要自行
 *     重试，先问 `before`。
 */

import { randomBytes } from 'node:crypto';
import { hashCanonical } from './action-decision.mjs';

/** 本模块会返回的全部判定码（面板/帮助文案的单一来源）。 */
export const SUBMIT_CODES = Object.freeze([
  'SUBMIT_ALLOWED',
  'SUBMIT_IN_FLIGHT',
  'SUBMIT_ALREADY_SENT',
  'SUBMIT_RECORDED',
  'SUBMIT_ALREADY_RECORDED',
  'SUBMIT_RESOLVED_APPLIED',
  'SUBMIT_RESOLVED_NOT_APPLIED',
  'SUBMIT_STILL_UNKNOWN',
  'SUBMIT_ALREADY_RESOLVED',
  'SUBMIT_EXPIRED',
  'SUBMIT_LIMIT',
  'SUBMIT_UNKNOWN',
  'SUBMIT_BAD_REQUEST',
]);

/**
 * `after` 的四个结局。
 * `ok` 已经生效、`failed` 派发过但报错（未必没发生）、`unknown` 派发过但没回音、
 * `refused` **什么都没发出去**（唯一一个可以立刻重试的）。
 */
export const SUBMIT_OUTCOMES = Object.freeze(['ok', 'failed', 'unknown', 'refused']);

/** 读回能给出的三种结论。只有 `not-applied` 允许重发。 */
export const SUBMIT_READBACK_PROOFS = Object.freeze(['applied', 'not-applied', 'inconclusive']);

/** 摘要在表里的长度：够区分，短到不占用面板宽度，也短到不会被误认为原文。 */
const DIGEST_CHARS = 16;

/** 已经下过结论的那两种读回结果：不能被后来的读回反转。 */
const SETTLED_VERDICTS = new Set(['applied', 'not-applied']);

const text = (value) => (value === undefined || value === null ? '' : String(value));

/**
 * 任意值的稳定摘要。
 *
 * 用 `action-decision.hashCanonical`（键排序后的 JSON 再 SHA-256）而不是 `JSON.stringify`：
 * 同一个目标指纹换了键序必须得到同一个摘要，否则"同一个目标"会被判成两个。
 */
function digestOf(value) {
  try {
    return hashCanonical(value === undefined ? null : value).slice(0, DIGEST_CHARS);
  } catch {
    // 循环引用之类拿不出规范 JSON 的值：退成字符串摘要。摘要永远只是摘要，不会因此泄露原文。
    return hashCanonical(text(value)).slice(0, DIGEST_CHARS);
  }
}

/**
 * 这个结局意味着"可能已经发出去了"吗。
 *
 * `refused` 是唯一可以确定"什么都没发"的结局；`failed` 不是——传输层失败说明不了页面有没有动。
 * @param outcome - `SUBMIT_OUTCOMES` 之一。
 * @returns 布尔值；未知结局按"可能发过"处理（fail-closed）。
 */
export function sendMaybeHappened(outcome) {
  return text(outcome) !== 'refused';
}

/**
 * 动作键：`sessionId + taskId + tool + actionHash + targetFingerprint`（契约 §21 第 2 条）。
 *
 * 目标指纹在这里就被压成摘要——键里放原文，等于把窗口标题/路径/用户名顺手存进了一张诊断表。
 * @returns 内部用的键字符串（含会话/任务/工具标识，不含任何动作参数）。
 */
export function submitKey({ sessionId, taskId, tool, actionHash, targetFingerprint } = {}) {
  return [
    text(sessionId),
    text(taskId),
    text(tool),
    text(actionHash),
    digestOf(targetFingerprint),
  ].join('\u0000');
}

/**
 * @param options.now - 可注入时钟（测试用）。
 * @param options.ttlMs - 一条提交记录活多久；`limits.ttlMs` 优先。
 * @param options.limits - `{ entries, ttlMs }`；`entries` 是表的上限（默认 256，最小 4）。
 */
export function createSubmitGuard({ now = Date.now, ttlMs = 0, limits = {} } = {}) {
  const entryLimit = Math.max(4, Number(limits.entries) || 256);
  const defaultTtl = Math.max(1, Number(limits.ttlMs ?? ttlMs) || 30 * 60_000);

  /** submissionId → 记录。表里永远没有明文动作参数。 */
  const entries = new Map();

  const stamp = () => `sub-${randomBytes(15).toString('base64url')}`;

  /** 过期即删：TTL 到点的记录既不再占位，也不再占内存。 */
  function prune() {
    const at = now();
    for (const [id, record] of entries) {
      if (record.expiresAt <= at) entries.delete(id);
    }
  }

  /** 这条记录还活着吗（TTL 未到）。 */
  const isLive = (record) => record.expiresAt > now();

  /**
   * 这条记录现在拦不拦同键的下一次提交。
   *
   * 拦的条件是"可能已经发出去了、而且还没有证据说没发生"。`refused` 与"已证明没发生"的都不拦；
   * 判"可能已经发出去"用的是 `sendMaybeHappened`，免得这条口径在本文件里写第二遍。
   */
  const occupies = (record) => isLive(record)
    && sendMaybeHappened(record.outcome === null ? 'unknown' : record.outcome)
    && record.verdict !== 'not-applied';

  /** 面板不该看到已经结案的那几条（已证明生效 / 已证明没发生）。 */
  const needsAttention = (record) => {
    if (record.verdict === 'applied' || record.verdict === 'not-applied') return false;
    // `ok` 是派发层自己的确认：它已经生效，不需要谁再来看一眼。
    return record.outcome !== 'ok';
  };

  /** 同键、还占位的记录（正常情况最多一条；多条时取最新的那条回答）。 */
  function blockerFor(key) {
    let found = null;
    for (const record of entries.values()) {
      if (record.key !== key) continue;
      if (!occupies(record)) continue;
      if (found === null || record.since >= found.since) found = record;
    }
    return found;
  }

  /** 表满时腾位子：**只**淘汰已经证明生效的记录，绝不淘汰"结果未知"的那一笔。 */
  function evictSettled() {
    let evicted = 0;
    while (entries.size >= entryLimit) {
      let victim = null;
      for (const record of entries.values()) {
        if (record.verdict !== 'applied') continue;
        if (victim === null || record.since < victim.since) victim = record;
      }
      if (victim === null) break;
      entries.delete(victim.submissionId);
      evicted += 1;
    }
    return evicted;
  }

  /** 对外形状：只有标识、哈希、摘要与状态，没有动作参数。 */
  function viewOf(record) {
    return {
      submissionId: record.submissionId,
      sessionId: record.sessionId,
      taskId: record.taskId,
      tool: record.tool,
      actionHash: record.actionHash,
      targetFingerprintDigest: record.targetFingerprintDigest,
      since: record.since,
      expiresAt: record.expiresAt,
      outcome: record.outcome,
      outcomeAt: record.outcomeAt,
      readBackRequired: record.readBackRequired,
      verdict: record.verdict,
      verdictAt: record.verdictAt,
      evidenceDigest: record.evidenceDigest,
      inFlight: record.outcome === null,
    };
  }

  /**
   * 读回之后结案（`after` 的 `readBack` 与 `resolve` 共用这一处，免得两条路给出不同的口径）。
   *
   * @returns `{ ok, code, verdict, retryAllowed, reason }`；`ok:false` 一律**不改**记录。
   */
  function settleWith(record, readBack) {
    if (readBack === null || typeof readBack !== 'object' || Array.isArray(readBack)) {
      return {
        ok: false,
        code: 'SUBMIT_BAD_REQUEST',
        reason: 'readBack 必须是对象：{ attempted:true, proved:"applied"|"not-applied"|"inconclusive", evidence }',
      };
    }
    if (SETTLED_VERDICTS.has(text(record.verdict))) {
      // 已经下过结论的读回不被后来的读回反转：一份"证明生效"的证据被一句"没看出来"推回可重发，
      // 就是这条路最危险的一步。要改主意得由人来看，不是再调一次 resolve。
      return {
        ok: false,
        code: 'SUBMIT_ALREADY_RESOLVED',
        verdict: record.verdict,
        retryAllowed: record.verdict === 'not-applied',
        reason: `这一次提交已经按读回结案（verdict=${record.verdict}）：结案结论不会被后来的读回推翻`,
      };
    }
    if (readBack.attempted !== true) {
      record.verdict = 'unknown';
      record.verdictAt = now();
      record.readBack = { attempted: false, proved: null, evidenceDigest: null, at: record.verdictAt };
      return {
        ok: true,
        code: 'SUBMIT_STILL_UNKNOWN',
        verdict: 'unknown',
        retryAllowed: false,
        reason: '没有做读回（attempted 不是 true）：没有新事实，就仍然是"结果未知"，不重发',
      };
    }
    const proved = text(readBack.proved).trim();
    if (!SUBMIT_READBACK_PROOFS.includes(proved)) {
      return {
        ok: false,
        code: 'SUBMIT_BAD_REQUEST',
        reason: `未知的读回结论 ${JSON.stringify(proved)}：只能是 ${SUBMIT_READBACK_PROOFS.join(' / ')}`,
      };
    }
    const evidenceDigest = readBack.evidence === undefined || readBack.evidence === null
      ? record.evidenceDigest
      : digestOf(readBack.evidence);
    record.verdictAt = now();
    record.evidenceDigest = evidenceDigest;
    record.readBack = { attempted: true, proved, evidenceDigest, at: record.verdictAt };
    if (proved === 'applied') {
      record.verdict = 'applied';
      return {
        ok: true,
        code: 'SUBMIT_RESOLVED_APPLIED',
        verdict: 'applied',
        retryAllowed: false,
        reason: '读回证明这次提交已经生效：同一动作不再发第二次',
      };
    }
    if (proved === 'not-applied') {
      record.verdict = 'not-applied';
      return {
        ok: true,
        code: 'SUBMIT_RESOLVED_NOT_APPLIED',
        verdict: 'not-applied',
        retryAllowed: true,
        reason: '读回证明这次提交没有发生：这是唯一允许重发的情形',
      };
    }
    record.verdict = 'unknown';
    return {
      ok: true,
      code: 'SUBMIT_STILL_UNKNOWN',
      verdict: 'unknown',
      retryAllowed: false,
      reason: '读回没有结论（inconclusive）：看不出来不等于没发生，仍然不重发',
    };
  }

  /** 记录在结案回执里的公共部分。 */
  const settleFields = (record) => ({
    submissionId: record.submissionId,
    ...(record.verdict === null ? {} : { verdict: record.verdict }),
    ...(record.evidenceDigest === null ? {} : { evidenceDigest: record.evidenceDigest }),
    ...(record.verdictAt === null ? {} : { resolvedAt: record.verdictAt }),
    ...(record.outcome === null ? {} : { outcome: record.outcome }),
  });

  /**
   * 派发前问一次：这一次能不能发。
   *
   * @param input.sessionId - 归属会话（必填）。
   * @param input.taskId - 归属任务（可空，但它和 sessionId 一起决定"同一个动作"）。
   * @param input.tool - 注册的工具名（必填）。
   * @param input.actionHash - 动作参数的哈希（必填，来自 `action-decision.normalizeIntent`）。
   * @param input.targetFingerprint - 目标指纹（可空；只以摘要入库）。
   * @returns
   *   `{ ok:true, code:'SUBMIT_ALLOWED', submissionId, since, expiresAt, … }` —— 可以发，发完记得 `after`；
   *   `{ ok:false, code:'SUBMIT_IN_FLIGHT'|'SUBMIT_ALREADY_SENT', submissionId, since, reason, mustReadBack:true }`
   *   —— 同键还有一笔没结案，先读回，**不要发**。
   */
  function before({ sessionId, taskId, tool, actionHash, targetFingerprint } = {}) {
    const owner = text(sessionId);
    const task = text(taskId);
    const name = text(tool);
    const hash = text(actionHash);
    const missing = [];
    if (owner === '') missing.push('sessionId');
    if (name === '') missing.push('tool');
    if (hash === '') missing.push('actionHash');
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'SUBMIT_BAD_REQUEST',
        missing,
        reason: `提交幂等判定缺少 ${missing.join(' / ')}：没有动作哈希就无法判断"这一次"是不是上一次那一次`,
      };
    }

    prune();
    const key = submitKey({ sessionId: owner, taskId: task, tool: name, actionHash: hash, targetFingerprint });
    const blocker = blockerFor(key);
    if (blocker !== null) {
      const registered = blocker.outcome !== null;
      const since = blocker.since;
      // 未登记结果 / 已登记但没结案，是两种"不能发"；差别只在于调用方该看哪句话。
      if (registered === false) {
        return {
          ok: false,
          code: 'SUBMIT_IN_FLIGHT',
          submissionId: blocker.submissionId,
          since,
          expiresAt: blocker.expiresAt,
          tool: name,
          sessionId: owner,
          taskId: task,
          outcome: null,
          mustReadBack: true,
          reason: '同一动作上有一笔提交还没有登记结果：先读回，别发第二次',
        };
      }
      let reason = '同一动作上已经有一笔提交，而且还没有证据说它没发生：先读回，证明没发生才能重发';
      if (blocker.outcome === 'ok' || blocker.verdict === 'applied') {
        reason = '同一动作上已经有一笔提交被确认生效：不再发第二次';
      } else if (blocker.outcome === 'failed') {
        reason = '同一动作上的上一笔提交报了失败：失败不等于"没发生"（命令可能已经在路上），先读回';
      } else if (blocker.verdict === 'unknown') {
        reason = '同一动作上的上一笔提交读过但没结论（inconclusive）：看不出来不等于没发生，仍然不重发';
      }
      return {
        ok: false,
        code: 'SUBMIT_ALREADY_SENT',
        submissionId: blocker.submissionId,
        since,
        expiresAt: blocker.expiresAt,
        tool: name,
        sessionId: owner,
        taskId: task,
        outcome: blocker.outcome,
        verdict: blocker.verdict,
        mustReadBack: true,
        stillUnknown: blocker.verdict === 'unknown',
        reason,
      };
    }

    // 表满了先淘汰已经证明生效的记录；仍然不够就拒绝新提交——绝不淘汰"结果未知"的那一笔。
    if (entries.size >= entryLimit) {
      const evicted = evictSettled();
      if (entries.size >= entryLimit) {
        return {
          ok: false,
          code: 'SUBMIT_LIMIT',
          limit: entryLimit,
          size: entries.size,
          retryAllowed: false,
          reason: `提交表已满（上限 ${entryLimit} 条未结案的提交）${evicted > 0 ? `，已回收 ${evicted} 条已生效记录后仍不够` : ''}：不再登记新提交，免得靠淘汰"结果未知"的记录换来一次重复提交`,
        };
      }
    }

    const at = now();
    const record = {
      submissionId: stamp(),
      key,
      sessionId: owner,
      taskId: task,
      tool: name,
      actionHash: hash,
      targetFingerprintDigest: digestOf(targetFingerprint),
      since: at,
      expiresAt: at + defaultTtl,
      outcome: null,
      outcomeAt: null,
      readBackRequired: false,
      verdict: null,
      verdictAt: null,
      evidenceDigest: null,
      readBack: null,
    };
    entries.set(record.submissionId, record);
    return {
      ok: true,
      code: 'SUBMIT_ALLOWED',
      submissionId: record.submissionId,
      sessionId: owner,
      taskId: task,
      tool: name,
      actionHash: hash,
      targetFingerprintDigest: record.targetFingerprintDigest,
      since: record.since,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * 发出去之后登记结局。
   *
   * @param input.submissionId - `before` 给的那一个。
   * @param input.outcome - `ok` / `failed` / `unknown` / `refused`。
   * @param input.readBack - 若这一次派发自己就带了读回（例如回执里已有后置状态），按 `resolve` 的口径结案。
   * @param input.evidence - 读回证据（只留摘要）。
   * @returns `{ ok:true, code:'SUBMIT_RECORDED', submission, readBackRequired }`；
   *   `refused` 时 `released:true`（位子当场退掉，可以立刻重试）。
   */
  function after({ submissionId, outcome, readBack, evidence } = {}) {
    const id = text(submissionId);
    const record = entries.get(id);
    if (record === undefined) {
      prune();
      return {
        ok: false,
        code: 'SUBMIT_UNKNOWN',
        submissionId: id === '' ? null : id,
        reason: '没有这条提交记录：要么 id 不对，要么它的 TTL 已经过去（过期的记录不再接受结果登记）',
      };
    }
    if (!isLive(record)) {
      entries.delete(id);
      return {
        ok: false,
        code: 'SUBMIT_EXPIRED',
        submissionId: id,
        expiresAt: record.expiresAt,
        reason: '这条提交已经过期：它的键早就不拦新派发了，把结果补记到一条死记录上只会误导下一步',
      };
    }
    if (SETTLED_VERDICTS.has(text(record.verdict))) {
      return {
        ok: false,
        code: 'SUBMIT_ALREADY_RESOLVED',
        submissionId: id,
        verdict: record.verdict,
        retryAllowed: record.verdict === 'not-applied',
        reason: `这条提交已经按读回结案（verdict=${record.verdict}）：不再接受新的结局登记`,
      };
    }
    if (!SUBMIT_OUTCOMES.includes(text(outcome))) {
      return {
        ok: false,
        code: 'SUBMIT_BAD_REQUEST',
        submissionId: id,
        reason: `未知的结局 ${JSON.stringify(text(outcome))}：只能是 ${SUBMIT_OUTCOMES.join(' / ')}`,
      };
    }
    if (record.outcome !== null) {
      return {
        ok: false,
        code: 'SUBMIT_ALREADY_RECORDED',
        submission: viewOf(record),
        reason: `这条提交已经登记过结局（${record.outcome}）：第二次登记不覆盖第一次，否则"未知"能被一句"失败"抹掉`,
      };
    }

    const chosen = text(outcome);
    record.outcome = chosen;
    record.outcomeAt = now();
    record.evidenceDigest = evidence === undefined || evidence === null ? record.evidenceDigest : digestOf(evidence);

    if (chosen === 'refused') {
      // 什么都没发出去：位子当场退掉，可以立刻重试。留一条"拒绝"的记录只会让别人白等一个 TTL。
      record.readBackRequired = false;
      const submission = { ...viewOf(record), released: true, retryAllowed: true };
      entries.delete(id);
      return {
        ok: true,
        code: 'SUBMIT_RECORDED',
        submission,
        readBackRequired: false,
        released: true,
        retryAllowed: true,
        reason: '这一笔在派发前就没有发出去（refused）：不占位，可以立刻重试',
      };
    }

    // `failed` 与 `unknown` 一样要先读回：传输层失败证明不了页面没动。
    record.readBackRequired = chosen !== 'ok';
    const settled = readBack === undefined || readBack === null ? null : settleWith(record, readBack);
    if (settled !== null && settled.ok === false && settled.code === 'SUBMIT_BAD_REQUEST') {
      // 结局已经登记（那是事实），读回形状不对只是没结案——两者分开报告。
      return {
        ok: true,
        code: 'SUBMIT_RECORDED',
        submission: viewOf(record),
        // 读回形状不对不改变"这一笔本来就需不需要读回"：`ok` 仍然不需要，`failed`/`unknown` 仍然需要。
        readBackRequired: record.readBackRequired,
        resolved: false,
        retryAllowed: false,
        reason: `结局已登记（${chosen}），但随附的读回没有被接受：${settled.reason}`,
      };
    }
    if (settled !== null && record.verdict === 'not-applied') {
      const submission = { ...viewOf(record), released: true };
      entries.delete(id);
      return {
        ok: true,
        code: 'SUBMIT_RECORDED',
        submission,
        readBackRequired: false,
        resolved: true,
        verdict: 'not-applied',
        retryAllowed: true,
        released: true,
        reason: `${settled.reason}（随附读回已一并结案）`,
      };
    }
    return {
      ok: true,
      code: 'SUBMIT_RECORDED',
      submission: viewOf(record),
      readBackRequired: record.readBackRequired,
      // "结案"只指下过结论：`inconclusive` 不是结案，它仍然是"结果未知"。
      resolved: settled !== null && settled.ok === true && settled.verdict !== 'unknown',
      retryAllowed: settled !== null && settled.ok === true ? settled.retryAllowed === true : false,
      ...(settled !== null && settled.ok === true ? { verdict: settled.verdict } : {}),
      reason: chosen === 'ok'
        ? '结局已登记（ok）：这一笔不再需要读回，但它仍然占位到 TTL，避免同一动作被再发一次'
        : `结局已登记（${chosen}）：${settled?.reason ?? '先读回，别重发'}`,
    };
  }

  /**
   * 读回之后结案：**只有 `proved:'not-applied'` 允许重发**。
   *
   * @param input.submissionId - `before` 给的那一个。
   * @param input.readBack - `{ attempted:true, proved:'applied'|'not-applied'|'inconclusive', evidence }`。
   * @returns `{ ok, code, retryAllowed, verdict, … }`；`inconclusive`/未读回一律 `SUBMIT_STILL_UNKNOWN`
   *   且 `retryAllowed:false`。
   */
  function resolve({ submissionId, readBack } = {}) {
    const id = text(submissionId);
    const record = entries.get(id);
    if (record === undefined) {
      prune();
      return {
        ok: false,
        code: 'SUBMIT_UNKNOWN',
        submissionId: id === '' ? null : id,
        retryAllowed: false,
        reason: '没有这条提交记录：要么 id 不对，要么它的 TTL 已经过去',
      };
    }
    if (!isLive(record)) {
      entries.delete(id);
      return {
        ok: false,
        code: 'SUBMIT_EXPIRED',
        submissionId: id,
        retryAllowed: false,
        expiresAt: record.expiresAt,
        reason: '这条提交已经过期：它的键不再拦新派发，读回也改变不了任何派发决定',
      };
    }
    const settled = settleWith(record, readBack);
    if (settled.ok !== true) {
      return { ...settled, ...settleFields(record), retryAllowed: settled.retryAllowed === true };
    }
    if (record.verdict === 'not-applied') {
      const view = viewOf(record);
      entries.delete(id);
      return { ...settled, ...settleFields(record), submissionId: id, submission: view, released: true };
    }
    return { ...settled, ...settleFields(record), submissionId: id };
  }

  /**
   * 面板/诊断用：本会话还没结案的提交。
   *
   * 只列"还等着被判定"的那几条：已经证明生效、已经证明没发生、已经 `ok` 的都不在这里面。
   * @param input.sessionId - 只看这个会话；省略则返回全部会话。
   * @returns 数组，按 `since` 倒序；每行只有标识、工具名、时间、结局与目标摘要。
   */
  function pending({ sessionId } = {}) {
    prune();
    const only = sessionId === undefined || sessionId === null ? null : text(sessionId);
    return [...entries.values()]
      .filter((record) => isLive(record))
      .filter((record) => only === null || record.sessionId === only)
      .filter((record) => needsAttention(record))
      .sort((left, right) => right.since - left.since)
      .map((record) => ({
        submissionId: record.submissionId,
        tool: record.tool,
        since: record.since,
        outcome: record.outcome,
        targetFingerprintDigest: record.targetFingerprintDigest,
        // 契约 §21 那五个字段之外，面板判断"要不要读回"还需要这三样。
        taskId: record.taskId,
        verdict: record.verdict,
        mustReadBack: record.readBackRequired === true || record.outcome === null,
        expiresAt: record.expiresAt,
      }));
  }

  /**
   * 会话（或任务）结束时的卫生动作：把该归属的记录全部作废。
   *
   * 不产出 `SUBMIT_` 码：它是收尾，不是一次判定。
   * @param input.sessionId - 必填；空值拒绝，免得一次接线失误把**所有**会话的表都清了。
   * @param input.taskId - 可选，只清这个任务。
   */
  function clear({ sessionId, taskId } = {}) {
    const owner = text(sessionId);
    if (owner === '') {
      return {
        ok: false,
        code: 'SUBMIT_BAD_REQUEST',
        cleared: 0,
        reason: 'clear 必须点名 sessionId：不带会话的 clear 会把其他会话的提交记录一起作废',
      };
    }
    const task = taskId === undefined || taskId === null ? null : text(taskId);
    prune();
    let cleared = 0;
    for (const [id, record] of [...entries]) {
      if (record.sessionId !== owner) continue;
      if (task !== null && record.taskId !== task) continue;
      entries.delete(id);
      cleared += 1;
    }
    return { ok: true, sessionId: owner, taskId: task, cleared, remaining: entries.size };
  }

  return { before, after, resolve, pending, clear };
}
