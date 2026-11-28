/**
 * 来宾 step 的派发编排（契约 r6 §24）：`environment-policy` / `submit-guard` / `guest-bridge.sendStep`
 * 之间缺的那层"**先问再发**"。这是唯一入口——将来任何调用方发 step 都走它。
 *
 * 为什么要这一层：这三件事分别是三个人写的，每个都只说对了一部分话。
 * `bridge.sendStep` 会老实告诉你 `actionSent` 与 `outcomeConfirmed`，但它**已经发出去了**才说；
 * `submit-guard` 会拦住"同一动作发第二遍"，但它不知道环境是否允许写；
 * `environment-policy` 会拦住"父桌面锁屏/来宾断线/画面过期/上一步结果未知"，但它不知道提交幂等。
 * 谁都没有义务把三者按"判定 → 占位 → 发送 → 登记"的次序串起来。这一层就是那个次序本身。
 *
 * 硬规则（契约 §24，顺序**不可换**）：
 *
 *   1. `policy.decide({parent, guest, action:'write'})` 不是 `ENV_ALLOWED` → 直接拒，`actionSent:false`，
 *      码原样透传（`ENV_PARENT_LOCKED_SUSPEND` / `ENV_FRAME_STALE` / `ENV_GUEST_DISCONNECTED` …）。
 *   2. `guard.before(...)` 拒（`SUBMIT_IN_FLIGHT` / `SUBMIT_ALREADY_SENT` / `SUBMIT_LIMIT`）→ 直接拒，
 *      `actionSent:false`。
 *   3. 只有到这里才 `bridge.sendStep(...)`——**这是整条链上唯一一处"可能已经发出去"**。
 *   4. `guard.after(...)`：`actionSent === true && outcomeConfirmed !== true` → `'unknown'`；
 *      `actionSent === false` → `'refused'`（不占位）；其余 `'ok'`。
 *   5. 回执同时给 `actionSent` 与 `outcomeConfirmed` 两个独立事实，**不许**合并成一句话。
 *
 * 第 4 条的 `'ok'` 说的是"结局已确定、这一笔不必再读回"，不是"动作成功了"：来宾明确报错的
 * （`GUEST_REMOTE_ERROR`，`actionSent:true & outcomeConfirmed:true`）也走这里——它确实发出去过，
 * 而且来宾给了明确答复，所以这一笔继续占位到 TTL，不重发。成功/失败由 `ok` 与 `code` 说。
 *
 * 这一层不读页面、不猜端点、不重放：它只把"能不能发"变成有码的拒绝，把"发没发出去"变成两个
 * 各自独立的事实，并保证 `resolve` 之前那笔记录一直占着位子。
 *
 * 不 import 任何人（`submit-guard` / `environment-policy` / `guest-bridge` 全是注入项），可单独单测。
 */

/**
 * 本层自己造出来的码。
 *
 * `ENV_*` / `SUBMIT_*` / `GUEST_*` 一律**原样透传**（契约 §24 第 1 条与 §24 的码表口径），
 * 不在这一层重造一个同义词——重造同义词的后果是面板上出现两个码指同一件事，而判定层只有一个。
 */
export const STEP_CODES = Object.freeze([
  'STEP_DEPS_MISSING',
  'STEP_BAD_REQUEST',
  'STEP_POLICY_THREW',
  'STEP_GUARD_THREW',
  'STEP_BRIDGE_THREW',
  'STEP_BAD_RECEIPT',
  'STEP_NO_SUBMISSION',
]);

/**
 * 默认工具名。
 *
 * 来宾 step 目前只从 `computer_app_session` 的 `op=step` 进来，所以默认就用它的名字：守卫的表键
 * 含 `tool`，同一个动作如果两次派发报了不同的工具名，就会被当成两个动作，重复提交的防线当场破掉。
 * 从别的工具派发来宾 step 时请**显式**传 `tool`，并且整条路径用同一个值。
 */
export const DEFAULT_STEP_TOOL = 'computer_app_session';

/** 索引条目活多久：与 `submit-guard` 的默认 TTL 一致（30 分钟）。 */
const INDEX_TTL_MS = 30 * 60_000;

/**
 * 同一个（会话/任务/动作）留几个候选。
 *
 * 正常情况只有一个活着的：守卫允许了两笔同键提交，本身就说明第一笔已经"证明没发生"或"被拒"，
 * 那两条记录守卫已经删掉了。留几个只是为了让 TTL 边界上 `resolve` 还能找到人，而不是对着一条
 * 刚过期的 id 说"没有这条记录"。
 */
const INDEX_MAX = 8;

const text = (value) => (value === undefined || value === null ? '' : String(value));
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasFn = (target, name) => target !== null && target !== undefined && typeof target[name] === 'function';

/**
 * 契约 §24 第 4 条：把两个独立事实翻成一个结局。次序就是契约的次序，不另加"看起来像"的推断。
 *
 * @param input.actionSent - 帧到底有没有写出去（事实一）。
 * @param input.outcomeConfirmed - 结局到底确不确认（事实二）。
 * @returns `'unknown' | 'refused' | 'ok'`。
 */
export function stepOutcome({ actionSent, outcomeConfirmed } = {}) {
  if (actionSent === true && outcomeConfirmed !== true) return 'unknown';
  if (actionSent === false) return 'refused';
  return 'ok';
}

/**
 * @param options.bridge - `guest-bridge` 实例（只要 `sendStep`）。
 * @param options.guard - `submit-guard` 实例（要 `before` / `after` / `resolve` / `pending`）。
 * @param options.policy - `environment-policy` 实例（要 `decide`）。
 * @param options.now - 注入时钟（测试用）。
 */
export function createStepDispatch({ bridge, guard, policy, now = Date.now } = {}) {
  /** （会话/任务/动作）→ 最近的 submissionId 候选，新的在前。`resolve` 只拿三元组，靠这张表找人。 */
  const index = new Map();

  function clock() {
    try {
      const value = Number(now());
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  }

  const keyOf = ({ sessionId, taskId, actionHash }) => JSON.stringify([text(sessionId), text(taskId), text(actionHash)]);

  /** 过期即删：过期的候选除了占内存，只会让 `resolve` 拿到一条守卫早就不认识的 id。 */
  function pruneIndex(at = clock()) {
    for (const [key, rows] of index) {
      const live = rows.filter((row) => at - row.since <= INDEX_TTL_MS);
      if (live.length === 0) index.delete(key);
      else if (live.length !== rows.length) index.set(key, live);
    }
  }

  /** 按 `submissionId` 找索引行（显式给 id 的结案路径用）：找不到就是 null，不编一个 `actionSent` 出来。 */
  function rowOf(submissionId) {
    if (submissionId === '') return null;
    for (const rows of index.values()) {
      for (const row of rows) if (row.submissionId === submissionId) return row;
    }
    return null;
  }

  /** 统一回执形状：**每个字段恒在**，缺席用 null/''/false——调用方按字段分支，不用先判有没有。 */
  const receipt = (fields) => ({
    ok: false,
    code: '',
    actionSent: false,
    outcomeConfirmed: true,
    submissionId: null,
    step: null,
    result: null,
    reason: '',
    readBackRequired: false,
    stage: 'input',
    outcome: null,
    verdict: null,
    released: false,
    // `retryAllowed` 只在"读回之后能不能重发"这件事上有意义；派发路径上它只由守卫的结案回执给出。
    retryAllowed: false,
    guardRecorded: false,
    guardError: '',
    missing: [],
    at: clock(),
    ...fields,
  });

  /** 注入缺失时点名缺的是谁：一个都不缺时返回空数组。 */
  function missingLayers() {
    const missing = [];
    if (!hasFn(bridge, 'sendStep')) missing.push('bridge');
    if (!hasFn(guard, 'before') || !hasFn(guard, 'after')) missing.push('guard');
    if (!hasFn(policy, 'decide')) missing.push('policy');
    return missing;
  }

  /**
   * 派发一步。判定顺序见文件头，一步都不许提前。
   *
   * @param input.sessionId / taskId - 归属（守卫的表键）。
   * @param input.tool - 工具名，默认 `DEFAULT_STEP_TOOL`。
   * @param input.connectionId - 来宾连接（交给 `sendStep`）。
   * @param input.step - 一步（形状见契约 §8/§13）；数组或 `{steps:…}` 请调用方自己拆开。
   * @param input.parent / input.guest - 交给 `policy.decide` 的两份事实。
   * @param input.actionHash / targetFingerprint - 交给守卫的键。
   * @param input.timeoutMs / signal - 交给 `sendStep`（取消在发送前触发时桥会报 `actionSent:false`）。
   * @param input.readBack / evidence - 可选：这一次派发自己就带了读回，直接交给 `guard.after` 结案。
   * @returns `{ ok, code, actionSent, outcomeConfirmed, submissionId, step, result, reason,
   *   readBackRequired, stage, outcome, verdict, released, retryAllowed, guardRecorded, guardError,
   *   missing, at }`（字段恒在，缺席是 null / '' / false）。
   */
  async function dispatch(input = {}) {
    const source = isPlain(input) ? input : {};
    const sessionId = text(source.sessionId);
    const taskId = text(source.taskId);
    const tool = text(source.tool).trim() === '' ? DEFAULT_STEP_TOOL : text(source.tool).trim();
    const actionHash = text(source.actionHash);
    const step = source.step;

    /* ── 第 0 步：注入与形状。缺一个调用方就会拿到一条"什么都没发"的明确回执，而不是一个 TypeError。 ── */
    const missing = missingLayers();
    if (missing.length > 0) {
      return receipt({
        code: 'STEP_DEPS_MISSING',
        stage: 'deps',
        missing,
        reason: `派发器缺少注入：${missing.join(' / ')}。` + (missing.includes('policy')
          ? '没有环境策略就只能靠猜父桌面是否锁着、来宾是否还在——不猜，一步都不发。'
          : '没有它就是"先问再发"里的"问"少了半边，一步都不发。'),
      });
    }
    if (!isPlain(step) || Array.isArray(step.steps)) {
      return receipt({
        code: 'STEP_BAD_REQUEST',
        stage: 'input',
        reason: '一次只发一步：收到的是数组或带 steps 的批次。拆开是调用方的事——拆了才知道哪一步可独立确认，也才占得住守卫的位子。',
      });
    }
    const echoed = { ...step };

    /* ── 第 1 步：环境策略。不是 ENV_ALLOWED 就到此为止，码原样透传。 ── */
    let verdict;
    try {
      verdict = policy.decide({ parent: source.parent, guest: source.guest, action: 'write' });
    } catch (error) {
      return receipt({
        code: 'STEP_POLICY_THREW',
        stage: 'policy',
        step: echoed,
        reason: `环境策略自己抛错了（${text(error?.message ?? error)}）：没有判定就没有"可以发"，一步都不发。`,
      });
    }
    if (!isPlain(verdict) || verdict.ok !== true || verdict.code !== 'ENV_ALLOWED') {
      return receipt({
        code: text(verdict?.code) === '' ? 'ENV_ACTION_INVALID' : text(verdict.code),
        stage: 'policy',
        step: echoed,
        reason: text(verdict?.reason) === ''
          ? '环境策略没有给出 ENV_ALLOWED：没有明确许可就不写。'
          : text(verdict.reason),
      });
    }

    /* ── 第 2 步：提交幂等。位子没占到就到此为止，同样 actionSent:false。 ── */
    let reservation;
    try {
      reservation = guard.before({ sessionId, taskId, tool, actionHash, targetFingerprint: source.targetFingerprint });
    } catch (error) {
      return receipt({
        code: 'STEP_GUARD_THREW',
        stage: 'guard',
        step: echoed,
        reason: `守卫的 before 抛错了（${text(error?.message ?? error)}）：拿不到许可就不发，免得这一次成了没人记账的第二笔。`,
      });
    }
    if (!isPlain(reservation) || reservation.ok !== true) {
      return receipt({
        code: text(reservation?.code) === '' ? 'SUBMIT_BAD_REQUEST' : text(reservation.code),
        stage: 'guard',
        step: echoed,
        submissionId: text(reservation?.submissionId) === '' ? null : text(reservation.submissionId),
        readBackRequired: reservation?.mustReadBack === true,
        reason: text(reservation?.reason) === ''
          ? '守卫没有允许这一笔提交：先问清楚上一次发生了什么，别发第二次。'
          : text(reservation.reason),
      });
    }

    const submissionId = text(reservation.submissionId);

    /* ── 第 3 步：发送。到这里"可能已经发出去"才成为可能。 ── */
    let answer;
    try {
      answer = await bridge.sendStep({
        connectionId: source.connectionId,
        step: { ...step },
        timeoutMs: source.timeoutMs,
        signal: source.signal,
      });
    } catch (error) {
      // 抛错也是一次"可能已经发出去"：不知道帧写没写出去，就按发出去了但结果未知记账（fail-closed）。
      answer = {
        ok: false,
        code: 'STEP_BRIDGE_THREW',
        reason: `sendStep 抛错了（${text(error?.message ?? error)}）：不知道那一帧写没写出去，按"已经发出去、结果未知"记账`,
        actionSent: true,
        outcomeConfirmed: false,
      };
    }

    const shaped = isPlain(answer) && text(answer.code) !== '';
    // 形状不对（不是对象、或没有可透传的 code）也是"可能已经发出去"：没有 actionSent:false 的明文，
    // 就不能当"什么都没发"。
    const actionSent = shaped ? answer.actionSent === true : true;
    const outcomeConfirmed = shaped ? answer.outcomeConfirmed === true : false;
    const outcome = stepOutcome({ actionSent, outcomeConfirmed });

    // 记进索引：`resolve` 只拿三元组（外加可选的 submissionId），没有这张表就找不到当初那一笔。
    // `actionSent` 一起存，是为了结案回执能如实说"当初那一步到底发出去没有"，而不是替守卫编一个值。
    const key = keyOf({ sessionId, taskId, actionHash });
    const rows = index.get(key) ?? [];
    rows.unshift({ submissionId, tool, actionSent, since: clock() });
    while (rows.length > INDEX_MAX) rows.pop();
    index.set(key, rows);

    /* ── 第 4 步：登记结局。守卫怎么记账由它自己决定；这里只负责把事实交过去。 ── */
    let recorded = null;
    let guardError = '';
    try {
      const extra = {};
      if (source.readBack !== undefined && source.readBack !== null) extra.readBack = source.readBack;
      if (source.evidence !== undefined && source.evidence !== null) extra.evidence = source.evidence;
      recorded = guard.after({ submissionId, outcome, ...extra });
    } catch (error) {
      // 登记没做成的后果是"这一笔在守卫里仍算在途"——下一次会被 SUBMIT_IN_FLIGHT 拦住，不会重复提交。
      guardError = text(error?.message ?? error);
    }

    const parts = [];
    const baseReason = shaped ? text(answer.reason) : '';
    if (baseReason !== '') parts.push(baseReason);
    if (!shaped) parts.push('bridge 的回执没有对象、也没有可原样透传的 code：不知道这一帧写没写出去，按结果未知处理');
    if (outcome === 'refused' && recorded?.released === true) {
      parts.push('这一笔在派发前就没有发出去（actionSent:false）：守卫位子当场退掉，可以立刻重试');
    }
    if (recorded?.readBackRequired === true) {
      parts.push('守卫已按"结果未知"登记：先读回，证明没发生之前不重发');
    }
    if (guardError !== '') {
      parts.push(`结局没有登记进守卫（${guardError}）：守卫里这一笔仍算在途，下一次会被 SUBMIT_IN_FLIGHT 拦住`);
    }

    return receipt({
      ok: shaped && answer.ok === true,
      code: shaped ? text(answer.code) : 'STEP_BAD_RECEIPT',
      actionSent,
      outcomeConfirmed,
      submissionId: submissionId === '' ? null : submissionId,
      step: echoed,
      result: shaped && answer.result !== undefined ? answer.result : null,
      reason: parts.join('；'),
      readBackRequired: recorded?.readBackRequired === true,
      stage: 'bridge',
      outcome,
      verdict: text(recorded?.verdict) === '' ? null : text(recorded.verdict),
      released: recorded?.released === true,
      retryAllowed: recorded?.retryAllowed === true,
      guardRecorded: recorded !== null && recorded.ok === true,
      guardError,
    });
  }

  /**
   * 读回之后结案（把守卫里那笔 unknown 解除或保留）。**只有 `proved:'not-applied'` 允许重发。**
   *
   * 三元组找人：`submissionId` 省略时用（会话/任务/动作）查最近一次占到的 `submissionId`。显式给
   * `submissionId` 时以它为准。找不到（全被 TTL 清掉）就给 `STEP_NO_SUBMISSION`，不假装"结案成功"。
   *
   * @param input.sessionId / taskId / actionHash - 找那笔提交用的三元组。
   * @param input.submissionId - 可选，显式指定（面板/诊断路径用）。
   * @param input.readBack - `{ attempted:true, proved:'applied'|'not-applied'|'inconclusive', evidence }`。
   * @returns `{ ok, code, submissionId, verdict, retryAllowed, outcomeConfirmed, released, actionSent,
   *   reason, stage, at }`；`actionSent` 是"当初那一步发出去没有"（索引里那一行），本层找不到时给 `null`，
   *   不替守卫编一个值。`outcomeConfirmed` 说**这一次结案**有没有给出确定的结局：只有 `applied` /
   *   `not-applied` 是 `true`，`inconclusive` 与"没有这一笔"都是 `false`。
   */
  function resolve(input = {}) {
    const source = isPlain(input) ? input : {};
    const missing = missingLayers();
    if (missing.includes('guard')) {
      return receipt({
        code: 'STEP_DEPS_MISSING',
        stage: 'deps',
        missing,
        // 结案回执里的 `actionSent` 说"当初那一步发出去没有"；缺注入时连这一点都无从知道，给 null 而不是 false。
        actionSent: null,
        outcomeConfirmed: false,
        reason: '派发器缺少 guard 注入：读回结案这件事本身就在守卫里，没有守卫就无从结案。',
      });
    }
    pruneIndex();
    const explicit = text(source.submissionId);
    const candidates = explicit !== ''
      ? [{ submissionId: explicit, actionSent: (rowOf(explicit)?.actionSent ?? null) }]
      : (index.get(keyOf({ sessionId: source.sessionId, taskId: source.taskId, actionHash: source.actionHash })) ?? [])
        .map((row) => ({ submissionId: row.submissionId, actionSent: row.actionSent === true }));
    if (candidates.length === 0) {
      return receipt({
        code: 'STEP_NO_SUBMISSION',
        stage: 'resolve',
        actionSent: null,
        outcomeConfirmed: false,
        reason: `（会话 ${text(source.sessionId) || '(空)'} / 任务 ${text(source.taskId) || '(空)'} / 动作 ${text(source.actionHash) || '(空)'}）没有本层发过、且还在索引里的提交：先确认 id，或者它早就过了 TTL。`,
      });
    }

    let gone = null;
    for (const candidate of candidates) {
      const reply = guard.resolve({ submissionId: candidate.submissionId, readBack: source.readBack });
      const code = text(reply?.code);
      // 记录已经不在了（TTL 过期 / 被拒后当场退掉）：换下一个候选，而不是把"没有这条记录"当成结案结论。
      if (code === 'SUBMIT_UNKNOWN' || code === 'SUBMIT_EXPIRED') {
        gone = isPlain(reply) ? reply : gone;
        continue;
      }
      const settledVerdict = text(reply?.verdict);
      return receipt({
        ok: reply?.ok === true,
        code: code === '' ? 'STEP_NO_SUBMISSION' : code,
        submissionId: text(reply?.submissionId) === '' ? candidate.submissionId : text(reply.submissionId),
        verdict: settledVerdict === '' ? null : settledVerdict,
        // 这一笔当初在守卫里登记的结局（`ok`/`failed`/`unknown`/`refused`），原样带回。
        outcome: text(reply?.outcome) === '' ? null : text(reply.outcome),
        // 读回之后"结局确不确认"仍是一个独立事实：applied / not-applied 才是确认，inconclusive 不是。
        outcomeConfirmed: settledVerdict === 'applied' || settledVerdict === 'not-applied',
        released: reply?.released === true,
        retryAllowed: reply?.retryAllowed === true,
        // 这一次调用一个字节都没发；"当初发出去没有"由索引里那一行回答，找不到就是 null。
        actionSent: candidate.actionSent,
        stage: 'resolve',
        reason: text(reply?.reason),
      });
    }

    return receipt({
      ok: false,
      code: text(gone?.code) === '' ? 'STEP_NO_SUBMISSION' : text(gone.code),
      submissionId: null,
      actionSent: null,
      outcomeConfirmed: false,
      stage: 'resolve',
      retryAllowed: gone?.retryAllowed === true,
      reason: text(gone?.reason) === ''
        ? '索引里那几条提交守卫都不认识了：它们要么过了 TTL，要么从来没有真正占到位子。'
        : text(gone.reason),
    });
  }

  /**
   * 本会话还没结案的提交（**原样透传** `guard.pending`，一行都不改、一条都不吞）。
   *
   * 注入缺失时抛错而不是回一个空数组：空数组的意思是"没有待读回的提交"，那是一个结论；
   * 没有守卫时我们并没有这个结论，用 `[]` 冒充它等于对面板撒谎。
   *
   * @param input.sessionId - 只看这个会话；省略则返回全部会话。
   */
  function pending({ sessionId } = {}) {
    if (!hasFn(guard, 'pending')) {
      throw new Error('[STEP_DEPS_MISSING] 派发器缺少 guard 注入：pending() 没有地方可查，不能拿空数组冒充"没有待读回"。');
    }
    return guard.pending({ sessionId });
  }

  return { dispatch, resolve, pending };
}
