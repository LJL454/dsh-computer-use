/**
 * `browser_state` / `browser_actions` 的注册体，以及读、写、批准三处共用的选页解析
 * （方案 §5 的第一刀：只抽注册与选页，不改回执、不改说明、不动生命周期）。
 *
 * 搬出来以后：
 *   · 根入口（index.js）只回答"注册不注册、按什么顺序注册"，并把现有服务显式传进来——
 *     `browser_state` 仍然先于 `browser_actions` 注册；
 *   · 选页只有一个实现（`resolveBrowserTab`）：精确 id 优先，只有规范正整数串才按 1 基序号；
 *   · 本模块不持有单例：会话、事件窗口、标签快照表、执行登记、准入检查、截图与活动提示全部由
 *     `deps` 传入（见 `registerBrowserTools` 的说明），所以卸载、取消、会话隔离的归属没变。
 *
 * 无状态的东西仍走静态 import（schema、节点格式化、标签页采集计划、预算对象、diff 选项、
 * 回执 schema）：它们没有会话状态，串一层依赖只会让调用点更难读。
 */
import { browserStepParameterSchema, validateBrowserSteps } from './actions/schemas.mjs';
import { formatBrowserNode, effectiveActionBudget } from '../browser/contracts.mjs';
import { isExclusiveWrite } from './parallel-reads.mjs';
import { resolveDiffOption } from './browser-diff-options.mjs';
import { planTabCollection } from './tab-collection.mjs';
import { createReturnBudget } from './return-budget.mjs';
import { applyBrowserReceiptContract, BROWSER_STATE_SCHEMA } from './tool-contracts.mjs';

/**
 * 选页：读（`browser_state`）与写（`browser_actions`）共用同一套解析。
 *
 * 旧实现里两条路径各自写了一遍 `tabs.find(...) ?? parseInt(...)`，`parseInt` 于是成了后门：
 * 一个已经失效、开头恰好是有效小序号的 id（`3abc`）会被解析成 3，把调用落到另一个页面上。
 * 这里按顺序只认两种写法：
 *   1. 精确 id —— 唯一没有歧义的写法；
 *   2. 规范的正整数串（`/^[1-9][0-9]*$/`）且 `allowIndex` —— 1 基序号，只代表"这一次选哪个"。
 * 其余（`3abc`、` 3`、`0`、超出范围的 `99`、空串）一律不猜：调用方拿到 `no_target`，派发数是 0。
 *
 * @param {{ tabs?: Array<object>, wanted?: any, allowIndex?: boolean }} request
 *   `tabs` 是这一次枚举到的页签；`wanted` 是显式参数或会话已绑定的值；`allowIndex` 为 false 时只
 *   接受精确 id —— 已绑定的值永远是解析后的真实 id，不该再被当成位置。
 * @returns `{ target, reason }`：`target` 为 `null` 表示没有命中；`reason` 是 `'id'` / `'index'` /
 *   `'unbound'`（没给值）/ `'no_match'`（给了值但对不上）。
 */
export function resolveBrowserTab({ tabs, wanted, allowIndex = true } = {}) {
  const list = Array.isArray(tabs) ? tabs : [];
  const text = wanted === undefined || wanted === null ? '' : String(wanted);
  if (text === '') return { target: null, reason: 'unbound' };
  const exact = list.find((one) => String(one?.id ?? '') === text);
  if (exact !== undefined) return { target: exact, reason: 'id' };
  if (allowIndex === true && /^[1-9][0-9]*$/.test(text)) {
    const index = Number(text);
    if (Number.isSafeInteger(index) && index <= list.length) return { target: list[index - 1], reason: 'index' };
  }
  return { target: null, reason: 'no_match' };
}

/* ---------------------------- 严格后台的调用点接线（契约第 2 节，owner: browser-hooks） --- */

/**
 * 严格路径里"这次调用被拒绝"的码。
 *
 * 它们表达的是同一件事：**什么都没发出去**（或者读到的结果不能按调用方以为的那份行事）。
 * 与 `CDP_TIMEOUT` 这类"发出去了、没成功"的码分开，是因为两者的下一步完全不同：一个该去改条件，
 * 一个该去重读页面。`error.dispatchRefused === true` 是 `browser/state.mjs` 与 `browser/actions.mjs`
 * 给钩子拒绝打的标记，这里与码表取并集，任何一侧新增码都不会被漏掉。
 */
export const STRICT_REFUSAL_CODES = Object.freeze([
  'BROWSER_STRICT_BAD_DESCRIPTOR',
  'BROWSER_STRICT_HOOKS_MISSING',
  'BROWSER_STRICT_INSTANCE_MISMATCH',
  'BROWSER_STRICT_DOCUMENT_CHANGED',
  'BROWSER_DISPATCH_REFUSED',
  'BROWSER_BINDING_CHANGED',
  'BROWSER_BINDING_RECHECK_FAILED',
  'NOT_AUTHORIZED',
  'ABORTED',
  'DEADLINE_EXCEEDED',
  'BROWSER_TARGET_CHANGED',
  'BROWSER_STALE_REF',
  'BROWSER_DIALOG_CHANGED',
  'BROWSER_MANUAL_CONTROL',
]);

/** 这次失败算不算"被拒绝"（而不是"发出去了但没成"）。 */
export function isStrictRefusal(error) {
  if (error === null || typeof error !== 'object') return false;
  if (error.dispatchRefused === true) return true;
  return STRICT_REFUSAL_CODES.includes(String(error.code ?? ''));
}

/** 拒绝回执里的 `code`：钩子/底层给的码优先，其次是一个说得清的兜底。 */
function refusalCodeOf(error, fallback = 'BROWSER_DISPATCH_REFUSED') {
  const code = String(error?.code ?? '');
  return code === '' ? fallback : code;
}

/**
 * 把注入的 `strictFor` 变成这一次调用要不要走严格路径的结论。
 *
 * 三件必须分开的事：
 *   1. **没有要求严格**——没注入、返回 `null`/`undefined`/`false`，或者描述符解析出 `strict === null`。
 *      此时返回 `null`，调用点**不传 hooks**，既有行为逐字节不变（这是本轮最硬的一条）。
 *   2. **要求了严格却不成立**——返回 `{ ok:false, code, problem }`。调用点据此在**建立任何连接之前**
 *      给出带 `code` 的拒绝回执；**不**退回"不用 hooks 的老路"，那等于假装核对过。
 *   3. **成立**——返回 `{ ok:true, strict, assertDispatch, recheckBinding, expectedEndpoint, expectedProfileDir }`。
 *
 * 为了不让 lead 的注入被我的解析卡住，两种返回形状都收：
 *   · 描述符本身：`{ mode, generation, sessionId?, allowActivateTarget?, documentGeneration?,
 *     assertDispatch, recheckBinding?, expectedEndpoint?, expectedProfileDir? }`；
 *   · 包装：`{ strict, assertDispatch?, recheckBinding? }`。
 * 钩子先看包装层，再看描述符层。
 *
 * @param input.strictFor - 注入的 `(exec, tool, args) => strict|null`。
 * @param input.parseStrictDescriptor - `browser/state.mjs` 的解析器（惰性注入：启动时不必加载浏览器层）。
 * @param input.needRecheck - 这个调用点会不会真的用 `recheckBinding`（只有批次用）。缺它就是拒绝，不降级。
 */
export function resolveStrictPlan({ strictFor, parseStrictDescriptor, exec, tool, args, needRecheck = false } = {}) {
  if (typeof strictFor !== 'function') return null;
  let raw;
  try {
    raw = strictFor(exec, tool, args);
  } catch (error) {
    return Object.freeze({
      ok: false,
      code: 'BROWSER_STRICT_BAD_DESCRIPTOR',
      problem: `strictFor 自己抛了错（${error?.message ?? error}）：拿不到描述符就不猜该不该进严格路径，所以这次调用被拒绝，而不是退回没有 hooks 的老路。`,
    });
  }
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof parseStrictDescriptor !== 'function') {
    return Object.freeze({
      ok: false,
      code: 'BROWSER_STRICT_HOOKS_MISSING',
      problem: '严格路径要用 browser/state.mjs 的 parseStrictDescriptor 核对描述符，而它没有被加载出来：这次调用被拒绝，而不是拿一个没人核对过的描述符继续读/写。',
    });
  }
  const wrapped = typeof raw === 'object' && 'strict' in raw;
  const descriptor = wrapped ? raw.strict : raw;
  // `{ strict: null }` 与"没要求严格"是同一件事：包装层显式说了这次不用严格。
  if (wrapped && (descriptor === undefined || descriptor === null)) return null;
  const { strict, problem } = parseStrictDescriptor(descriptor);
  if (problem !== '') return Object.freeze({ ok: false, code: 'BROWSER_STRICT_BAD_DESCRIPTOR', problem });
  if (strict === null) return null;
  const holders = wrapped ? [raw, descriptor] : [descriptor];
  const holderOf = (name) => {
    for (const holder of holders) {
      if (holder !== null && typeof holder === 'object' && typeof holder[name] === 'function') return holder[name];
    }
    return null;
  };
  const textOf = (name) => {
    for (const holder of holders) {
      if (holder === null || typeof holder !== 'object') continue;
      const value = holder[name];
      if (value !== undefined && value !== null && String(value) !== '') return String(value);
    }
    return '';
  };
  const assertDispatch = holderOf('assertDispatch');
  const recheckBinding = holderOf('recheckBinding');
  if (assertDispatch === null) {
    return Object.freeze({
      ok: false,
      code: 'BROWSER_STRICT_HOOKS_MISSING',
      problem: '严格描述符没有带 assertDispatch：没有它，读/写在发出去之前就没有人核对模式、代次与现场许可——那就是悄悄退回"不用 hooks 的老路"。这次调用被拒绝，而不是降级。',
    });
  }
  if (needRecheck === true && recheckBinding === null) {
    return Object.freeze({
      ok: false,
      code: 'BROWSER_STRICT_HOOKS_MISSING',
      problem: '严格批次在导航或换标签之后要重核绑定（recheckBinding），描述符里没有它：与其先发命令再假装核对过，这次调用整批拒绝。',
    });
  }
  return Object.freeze({
    ok: true,
    strict,
    assertDispatch,
    recheckBinding,
    expectedEndpoint: textOf('expectedEndpoint'),
    expectedProfileDir: textOf('expectedProfileDir'),
  });
}

/**
 * 严格**读**路径的 hooks：本地守卫（会话还活着、授权代次、取消）先跑，再跑注入的严格钩子。
 *
 * 两段的意义不同，所以不合并：本地守卫守的是"这次调用还属于这个会话"，注入钩子守的是"这条端点/
 * 这一代/这次现场许可还成立"。注入钩子抛错就打 `dispatchRefused`，让 `browser/state.mjs` 的
 * `createStrictReadBinding` 把它当成"一个命令都没发出去"——连 `Target.attachToTarget` 都不发。
 *
 * @param plan - `resolveStrictPlan` 的 `{ ok:true, … }` 结论。
 * @param context - `{ exec, sessionKey, sessions, callContextOf, requireGrant, signal }`。
 */
export function createStrictReadHooks(plan, { exec, sessionKey, sessions, callContextOf, requireGrant, signal } = {}) {
  const callContext = typeof callContextOf === 'function' ? callContextOf(exec) : null;
  const assertDispatch = async (input = {}) => {
    callContext?.assertLive();
    if (typeof requireGrant === 'function') requireGrant(exec);
    if (callContext !== null && callContext !== undefined && typeof sessions?.epoch === 'function'
        && sessions.epoch(sessionKey) !== callContext.authEpoch) {
      throw Object.assign(new Error('browser authorization epoch changed before the read'), { code: 'NOT_AUTHORIZED' });
    }
    if (exec?.signal?.aborted === true || input?.signal?.aborted === true) {
      throw Object.assign(new Error('browser call cancelled before the read'), { code: 'ABORTED', cancelled: true });
    }
    try {
      await plan.assertDispatch(input);
    } catch (refusal) {
      const error = refusal instanceof Error ? refusal : new Error(String(refusal));
      error.dispatchRefused = true;
      throw error;
    }
  };
  return Object.freeze({
    strict: plan.strict,
    assertDispatch,
    ...(plan.expectedEndpoint === '' ? {} : { expectedEndpoint: plan.expectedEndpoint }),
    ...(plan.expectedProfileDir === '' ? {} : { expectedProfileDir: plan.expectedProfileDir }),
    signal,
  });
}

/**
 * 读调用点的实参：默认路径是 `[request]`（一个实参，与接线前一字不差），严格路径是 `[request, hooks]`。
 *
 * 之所以连"多传一个空对象"都不做：`strictFor` 返回 null 时 `hooks` **从未被传**，既有的
 * `readDom`/`readAx`/`readText` 收到的调用与今天完全相同，回执也就逐字节相同。
 */
export function strictReadArgs(request, plan, context = {}) {
  if (plan === null || plan === undefined) return [request];
  return [request, createStrictReadHooks(plan, { ...context, signal: request?.signal })];
}

/* ----------------- 契约 r6 §25：真浏览器路径的提交守卫（owner: browser-guard-wiring） --- */

/**
 * 这一次调用的提交守卫从哪来。
 *
 * 三种"没有守卫"都走同一条路——返回 `null`，于是 `runSteps` 的 hooks **一个键都不多**，
 * 既有回执与调用序列逐字节不变（`browser-actions-test.mjs` 的 50 条用例就是这条的回归证据）：
 *
 *   1. 没注入（`deps.submitGuard` 与 `deps.submitGuardFor` 都没有）；
 *   2. 注入了但不是一个带 `before` 的对象——不完整的注入等于没注入，绝不"半开"；
 *   3. `submitGuardFor` 明确返回 `null`（这一次不需要守）。
 *
 * 与 `strictFor` 的唯一差别：`submitGuardFor` **抛错时整批拒绝**（返回 `{ok:false, code, problem}`）。
 * 严格路径拒绝是因为"一次严格会话不能悄悄退回非严格"；这里同理——"这次提交没有人守"恰恰是这一层要防的
 * 事，悄悄按没接线跑，等于把一次重复提交的可能性留给运气。
 *
 * @param input.submitGuard - 注入的守卫实例（`createSubmitGuard()` 的返回值）。
 * @param input.submitGuardFor - 按调用取守卫：`(exec, tool, args) => guard|null`。
 * @param input.taskIdOf - `(exec) => string`；缺省空串（键只是判定范围宽一点，不会把两笔判成一笔）。
 * @param input.sessionKey - 本会话 id（守卫的必填项之一）。
 * @returns `null`（没接线）或 `{ ok:true, guard, submit }` 或 `{ ok:false, code, problem }`。
 */
export function resolveSubmitWiring({ submitGuard = null, submitGuardFor = null, taskIdOf = null, exec = null, tool = 'browser_actions', args = null, sessionKey = '' } = {}) {
  let candidate = submitGuard;
  if (candidate === null || candidate === undefined) {
    if (typeof submitGuardFor !== 'function') return null;
    try {
      candidate = submitGuardFor(exec, tool, args);
    } catch (failure) {
      return {
        ok: false,
        code: 'SUBMIT_GUARD_UNAVAILABLE',
        problem: `取提交守卫时自己抛了错（${failure?.message ?? failure}）：这一次提交没有任何人守，所以整批在发出命令之前被拒绝——不是退回"没有守卫"的老路。`,
      };
    }
  }
  if (candidate === null || candidate === undefined) return null;
  if (typeof candidate !== 'object' || typeof candidate.before !== 'function') return null;
  const owner = String(sessionKey ?? '');
  const task = typeof taskIdOf === 'function' ? String(taskIdOf(exec) ?? '') : '';
  return {
    ok: true,
    guard: candidate,
    submit: {
      sessionId: owner,
      taskId: task,
      tool: String(tool ?? 'browser_actions'),
      // 读回通道：这一步自己的 `verify` 读到了什么，就报什么；没有 `verify` 就如实说"还没读"。
      // 真正的"更晚的观察"是本模块的 `state:true` 尾读（见 `settleTrailingSubmissions`）——
      // 它比这一步晚，也才知道点击之后页面到底变成了什么样。
      readBack: async ({ verified } = {}) => {
        if (verified === true) {
          return { attempted: true, proved: 'applied', evidence: "this step's own verify read found what it was told to look for" };
        }
        if (verified === false) {
          // 没找到**不**等于没发生：异步提交、跳转中、或者那一行还没渲染出来。所以是 inconclusive。
          return { attempted: true, proved: 'inconclusive', evidence: "this step's verify read did not find its text, which is not proof the submission did not happen" };
        }
        return { attempted: false, proved: null, evidence: 'no read after this submission yet: ask for `state: true` so the trailing read can settle it' };
      },
    },
  };
}

/**
 * 一次提交的尾读**能证明什么**（契约 r6 §25 第 2 条）。
 *
 * 只回答三件事之一，而且是照着"错在哪边更危险"排的优先级：
 *
 *   · `applied`（证明已发生）——需要：尾读真的读到了页面，并且（`verify` 要找的东西现在在树里）
 *     或者（页面自己换了文档：同一 target 的文档代次变了）。这两种都会让守卫继续占位，代价只是
 *     "少发一次"；万一判错，方向是安全的。
 *   · `not-applied`（证明没发生，**这是唯一允许重发的结论**）——要求最严：尾读必须读到页面、
 *     读的就是提交发生的那一页、文档代次**已知且没变**（"页面没变"）、这一步点名过要找什么
 *     （`verify`）、那个东西**确实不在**树里、树没被预算截断、而且它必须是最后一步（后面还有
 *     别的步骤时，页面现在这个样子不能全记在它头上）。少一条都只到 `inconclusive`——
 *     因为一次错误的"没发生"会换来第二次真实提交，那正是这一层存在的理由。
 *   · `inconclusive`（看不出来）——其余全部。守卫保持 `SUBMIT_STILL_UNKNOWN`，`retryAllowed:false`。
 *
 * @param input.submission - `browser/actions.mjs` 回执里的一笔提交（用它的 `step`）。
 * @param input.steps - 这一批的步骤（取 `verify` 要找的文本）。
 * @param input.observation - `{ observed, nodes, truncated, sameTarget, generationBefore, generationAfter }`。
 *   `observed:false` 表示这一次**没有**尾读（或尾读失败）：那连"看不出来"都算不上，`attempted:false`。
 * @returns `{ attempted, proved, evidence }` —— `browser/actions.mjs` 与守卫共用的读回形状。
 */
export function trailingSubmitProof({ submission = null, steps = [], observation = null } = {}) {
  const seen = observation !== null && typeof observation === 'object' ? observation : {};
  if (seen.observed !== true) {
    return { attempted: false, proved: null, evidence: 'no trailing read happened after this submission, so there is no new fact: still unknown' };
  }
  const nodes = Array.isArray(seen.nodes) ? seen.nodes : [];
  const step = Array.isArray(steps) && Number.isInteger(submission?.step) ? steps[submission.step] : null;
  const verify = step !== null && step !== undefined && step.verify !== null && typeof step.verify === 'object' ? step.verify : null;
  const wanted = verify === null ? '' : String(verify.name ?? verify.text ?? '');
  if (wanted !== '') {
    // 与 `browser/state.mjs` 的 filter 同一个口径（role/name/value 的大小写不敏感子串），
    // 否则"尾读找到了"和"verify 找到了"会用两种标准回答同一个问题。
    const needle = wanted.toLowerCase();
    const found = nodes.some((one) => `${one?.role ?? ''} ${one?.name ?? ''} ${one?.value ?? ''}`.toLowerCase().includes(needle));
    if (found) {
      return { attempted: true, proved: 'applied', evidence: `the trailing read found ${JSON.stringify(wanted)} on the page, which the step's own verify read had not seen yet` };
    }
  }
  if (seen.sameTarget !== true) {
    return { attempted: true, proved: 'inconclusive', evidence: 'the trailing read was of a different page than the one the submission was dispatched to, so it says nothing about it' };
  }
  const before = String(seen.generationBefore ?? '');
  const after = String(seen.generationAfter ?? '');
  const generationKnown = before !== '' && after !== '';
  if (generationKnown && before !== after) {
    // 页面自己换了文档：提交之后发生了导航。判错的方向是"少发一次"，可以接受。
    return { attempted: true, proved: 'applied', evidence: `the page replaced its document after the submission (${JSON.stringify(before)} -> ${JSON.stringify(after)})` };
  }
  if (wanted === '') {
    return { attempted: true, proved: 'inconclusive', evidence: 'the trailing read succeeded, but this step named nothing to look for, so "nothing changed" cannot be told apart from "it happened without repainting"' };
  }
  if (seen.truncated === true) {
    return { attempted: true, proved: 'inconclusive', evidence: `the trailing read was cut at its node budget, so ${JSON.stringify(wanted)} being absent is not proof it is absent` };
  }
  if (submission?.step !== (Array.isArray(steps) ? steps.length - 1 : -1)) {
    return { attempted: true, proved: 'inconclusive', evidence: 'this submission was not the last step, so what the page looks like now cannot be put on its account' };
  }
  if (!generationKnown) {
    return { attempted: true, proved: 'inconclusive', evidence: 'the document generation was not known before the submission, so "the page did not change" cannot be shown' };
  }
  return { attempted: true, proved: 'not-applied', evidence: `the page is still the same document and ${JSON.stringify(wanted)} is still absent: this submission did not take effect` };
}

/**
 * 尾读之后结案（`guard.resolve`）。只处理**还悬着**的那几笔：`actionSent:true` 且结局仍是
 * `unknown`/未登记。已经按读回结案的（`applied` / `not-applied`）不碰——守卫本来也不会推翻自己的结论
 * （`SUBMIT_ALREADY_RESOLVED`），少发一次调用就少一次让两份口径打架的机会。
 *
 * @param input.guard - 注入的守卫（没有 `resolve` 时返回 `null`：什么都没做）。
 * @param input.submissions - 回执里的 `submissions`（会被就地更新：`verdict` / `retryAllowed` /
 *   `resolveCode` / `readBack` / `outcomeConfirmed`）。
 * @param input.steps - 这一批的步骤。
 * @param input.observation - 见 `trailingSubmitProof`。
 * @returns `null`（没有要结案的）或 `{ settled, applied, notApplied, unknown }`。
 */
export async function settleTrailingSubmissions({ guard = null, submissions = [], steps = [], observation = null } = {}) {
  if (guard === null || typeof guard !== 'object' || typeof guard.resolve !== 'function') return null;
  const list = Array.isArray(submissions) ? submissions : [];
  const pending = list.filter((one) => one !== null && typeof one === 'object'
    && typeof one.submissionId === 'string' && one.submissionId !== ''
    && one.actionSent === true
    && (one.verdict === null || one.verdict === undefined || one.verdict === 'unknown'));
  if (pending.length === 0) return null;
  const settled = [];
  let applied = 0;
  let notApplied = 0;
  let unknown = 0;
  for (const submission of pending) {
    const readBack = trailingSubmitProof({ submission, steps, observation });
    let answer;
    try {
      // eslint-disable-next-line no-await-in-loop
      answer = await guard.resolve({ submissionId: submission.submissionId, readBack });
    } catch (failure) {
      // 守卫自己炸了也是一种"没有新事实"：绝不把它读成"可以重发"。
      answer = { ok: false, code: 'SUBMIT_RESOLVE_FAILED', verdict: 'unknown', retryAllowed: false, reason: String(failure?.message ?? failure) };
    }
    submission.readBack = readBack.attempted === true ? String(readBack.proved ?? '') : 'none';
    submission.resolveCode = String(answer?.code ?? '');
    submission.verdict = String(answer?.verdict ?? 'unknown');
    submission.retryAllowed = answer?.retryAllowed === true;
    submission.outcomeConfirmed = submission.verdict === 'applied';
    if (typeof answer?.reason === 'string' && answer.reason !== '') submission.note = answer.reason;
    if (submission.verdict === 'applied') applied += 1;
    else if (submission.verdict === 'not-applied') notApplied += 1;
    else unknown += 1;
    settled.push({
      submissionId: submission.submissionId,
      step: submission.step,
      code: submission.resolveCode,
      verdict: submission.verdict,
      retryAllowed: submission.retryAllowed,
      proved: readBack.proved,
    });
  }
  return { settled, applied, notApplied, unknown };
}

/**
 * 回执顶上那两个独立事实（`delivery` / `outcomeConfirmed`），口径与 `browser/actions.mjs` 的
 * `submitFacts` 是同一条——尾读结案之后要按结案后的那几笔重算，不能让回执停在"结案前"的说法上。
 *
 * `delivery` 说"有没有命令到了页面"，`outcomeConfirmed` 说"这一笔的结果确不确定"。
 * 一笔都没发出去（被守卫拒了、或还没轮到）也是确定的事实，所以那时 `outcomeConfirmed:true`。
 *
 * @param submissions - 回执里的 `submissions`（结案后就地更新过的那一份）。
 * @param actionSent - 这批动作有没有往页面发过命令。
 */
export function submitFactsOf(submissions = [], actionSent = false) {
  const list = Array.isArray(submissions) ? submissions : [];
  const sentFlag = actionSent === true;
  if (list.length === 0) return { delivery: sentFlag ? 'dispatched' : 'not_sent', outcomeConfirmed: sentFlag !== true };
  const sent = list.filter((one) => one?.actionSent === true);
  const allApplied = sent.length > 0 && sent.every((one) => one.verdict === 'applied');
  return {
    delivery: sentFlag !== true ? 'not_sent' : allApplied ? 'executed' : 'unknown',
    outcomeConfirmed: sent.length === 0 || allApplied,
  };
}

/**
 * 注册 `browser_state` 与 `browser_actions`（顺序与抽取前一致）。
 *
 * @param deps.safeRegister - 根入口的注册包装（trace + 门禁 + 描述压缩都在它里面）。
 * @param deps.defineGatedTracedTool - 根入口的工具包装（trace 在外、门禁在内）。
 * @param deps.config - 本插件行的配置（`tabCollectionLimit`、`browserDiffDefault` 等）。
 * @param deps.sessions - 会话授权表（`epoch()` 用来在派发前比授权代次）。
 * @param deps.execution - 执行登记表（`runSessionCall`，取消与超时都走它）。
 * @param deps.callContextOf - 取公开调用上下文（剩余预算、assertLive）。
 * @param deps.requireGrant - 会话授权检查。
 * @param deps.approvedBrowserDialogs - 已批准对话框的弱映射。
 * @param deps.browserEvents - 本会话的浏览器事件窗口。
 * @param deps.tabSnapshots - 标签页快照表（分页读）。
 * @param deps.browserSessionFor - 取/建立到某个端点的会话。
 * @param deps.loadBrowserRuntime - 惰性加载 browser/connection|state|actions 的入口。
 * @param deps.captureBrowserScreenshot - 页面像素截图（走浏览器协议）。
 * @param deps.resolveBrowserEndpoint - 本会话的端点解析（配置或插件自己启动的浏览器）。
 * @param deps.browserWindowOp - 浏览器窗口操作（交给 actions 的 `window` 钩子）。
 * @param deps.noteActivity - 视觉/活动提示。
 * @param deps.browserActivityKind - 从第一步推活动类别。
 * @param deps.rootRefReply - `root_ref` 读取的补充回执字段。
 * @param deps.BROWSER_CAPABLE - 本构建能不能说 CDP。
 * @param deps.BROWSER_CAPABILITY_NOTE - 不能时的原因文案。
 * @param deps.strictFor - **可选**注入：`(exec, tool, args) => strict|null`。返回 `null`/`undefined` 时
 *   两条路径与接线前逐字节相同；返回描述符时五个调用点（DOM 大纲、AX 读、文本读、`browser_actions`
 *   批次、批次后的状态读）把 `{ strict, assertDispatch, recheckBinding }` 传下去。见
 *   `outputs/phase2-contract-20261120.md` 第 2 节。
 * @param deps.webPolicy - **可选**注入：`internal/web-policy.mjs` 的策略实例（`createWebPolicy(...)`）。
 *   注入时，`browser_actions` 在**建立任何连接之前**先跑一次 `evaluateSteps({ steps })`，被拒就整批
 *   拒绝（方案第 144 行「网页自己的副作用」）；**不注入时这一整段不存在**，行为与接线前逐字节相同。
 * @param deps.submitGuard - **可选**注入：`internal/submit-guard.mjs` 的 `createSubmitGuard()` 实例
 *   （`before` / `after` / `resolve`）。注入时 `browser_actions` 的批次钩子多两个键——`guard` 与
 *   `submit`——于是真正会提交的那一步在 `Input.dispatch*` **之前**先问"这次能不能发"，尾读之后再结案
 *   （契约 r6 §25）。**不注入时不加这两个键**，回执也不多一个字段：行为与接线前逐字节相同。
 * @param deps.submitGuardFor - **可选**注入：`(exec, tool, args) => guard|null`，按调用取守卫（与
 *   `strictFor` 同一个形状）。它自己抛错时**整批拒绝**（`SUBMIT_GUARD_UNAVAILABLE`），不退回"没接线"——
 *   "这次提交没有人守"正是这一层要防的事。
 * @param deps.taskIdOf - **可选**注入：`(exec) => string`，提交幂等判定用的任务键（与 `index.js` 的
 *   `taskIdOf` 同源）。缺省是空串：`before` 只要求 `sessionId` / `tool` / `actionHash`，
 *   差别只是"同一个动作"的判定范围更宽（跨任务共用一张键），不会把两笔不同的提交判成一笔。
 */
export function registerBrowserTools(deps = {}) {
  const {
    safeRegister, defineGatedTracedTool, config, sessions, execution, callContextOf,
    requireGrant, approvedBrowserDialogs, browserEvents, tabSnapshots, browserSessionFor,
    loadBrowserRuntime, captureBrowserScreenshot, resolveBrowserEndpoint, browserWindowOp,
    noteActivity, browserActivityKind, rootRefReply, BROWSER_CAPABLE, BROWSER_CAPABILITY_NOTE,
    strictFor, webPolicy, submitGuard, submitGuardFor, taskIdOf, manualControl,
  } = deps;
  const isUserManual = (sessionId) => typeof manualControl?.isManual === 'function' && manualControl.isManual(sessionId) === true;
  const manualReadNote = (sessionId, existingNote) => {
    if (!isUserManual(sessionId)) return existingNote;
    const hint = '用户正在接管后台浏览器，网页写入动作将暂停，待用户点击「交回 agent」后可继续操作。';
    return existingNote ? `${existingNote} ${hint}` : hint;
  };
  /**
   * 这一次注册有没有可能接上提交守卫。
   *
   * 它决定的只有一件事：`browser_actions` 的回执 schema 要不要多声明那三个**只在守卫注入时**出现的
   * 字段（`delivery` / `outcomeConfirmed` / `submissions`）。回执是 `additionalProperties:false` 的严格
   * 形状，少声明一个，宿主会在校验阶段把整份回执拒掉（工具执行成功却被判"返回非法输出"）；而没接线时
   * 一个字段都不多声明，schema 与接线前逐字节相同。
   */
  const submitWiringConfigured = (submitGuard !== null && submitGuard !== undefined)
    || typeof submitGuardFor === 'function';
  // `applyBrowserReceiptContract` 把严格回执的四个可选字段（strict / binding / code / refused）与
  // 对应文案补上——字段定义只在 internal/tool-contracts.mjs 一份，这里不抄第二遍。默认路径的回执
  // 形状与渲染都不变（没有 strict/refused 时它什么都不加）。
  safeRegister(applyBrowserReceiptContract(defineGatedTracedTool({
    name: 'browser_state',
  description:
    '走浏览器自己的协议（CDP）读页面，而不是读像素：打开的标签、带 `ref` 的无障碍树、页面文本——浏览器给辅助技术建的那棵树，比截图加点击再截图便宜得多。端点来自 `browserEndpoint` 或本插件启动的浏览器：不猜、不扫，不在本机就拒绝。需要 电脑操作。',
  parameters: {
    view: { type: 'string', enum: ['tabs', 'ax', 'text', 'dom'], description: "'tabs'（无绑定标签时的默认）、'ax'（无障碍树，已绑定标签时的默认）、'text'（可见文本，按页截断）、'dom'（诊断大纲）。" },
    tab: { type: 'string', description: '要读的页面：`view: tabs` 给的 target id，或它在该列表里的序号。读一次就绑定到本会话，后续可以省略。' },
    filter: { type: 'string', description: '对 role/name/value 的大小写不敏感子串过滤。整棵树仍然会收集——回复里 `collected` 与 `returned` 分开报——但只回匹配项。' },
    max_nodes: { type: 'integer', description: 'Node budget for `view: ax` (default 200, maximum 1000).' },
    max_chars: { type: 'integer', description: 'Character budget for `view: text`, applied inside the page (default 6000, maximum 20000). 带 `root_ref` 时只限返回量，不限页内读取成本。' },
    // 方案 v2.1 §5.1：唯一的局部读取入口。首版只加这一个参数——不加 depth、不加字段选择器、
    // 不加 raw-text 第二语义。省掉它就与今天的整页行为逐字节相同。
    root_ref: {
      type: 'string',
      description: "Read this element instead of the page: a still-valid `ref` from a previous reply in this session. `ax` reads that one node; `text`/`dom` start there. Omit for the old whole-page read. A stale or replaced ref asks you to observe again, and it cannot be combined with `diff`.",
    },
    timeout_ms: { type: 'integer', description: 'Deadline for the protocol calls of this read (default 5000, maximum 30000).' },
    events_since: { type: 'integer', description: '返回本会话连接在这个序号之后的事件（导航、对话框、console、异常）；以 eventsCursor 续读。事件可能并发发生，不代表由本次动作造成。' },
    events_generation: { type: 'integer', description: 'With `events_since`: pass the previous `eventsGeneration`. A reconnect reports a stale cursor and no events.' },
    representation: {
      type: 'string',
      enum: ['state', 'screenshot', 'both'],
      description: '`state`（默认，页面自己的结构）、`screenshot`（页面的像素，走浏览器协议）或 `both`。浏览器截图是 CSS 像素（`coordinateSpace: \'css\'`），不是桌面像素。',
    },
    diff: {
      type: 'boolean',
      description: "With `view: ax`: return only what changed since the last read of the same query, reusing unchanged refs. `unchanged: true` means nothing moved; budget-dropped nodes are never reported as removed. Default off; `browserDiffDefault: 'auto'` enables it. 不能与 `root_ref` 同用。",
    },
    disable_diffing: {
      type: 'boolean',
      description: 'The older spelling of `diff`, phrased the other way round: `true` means the full tree every time. Passing both is fine when they agree and refused when they do not.',
    },
    format: { type: 'string', enum: ['jpeg', 'png'], description: "With `representation: screenshot`/`both`: image format (default 'png')." },
    quality: { type: 'integer', description: 'With `format: jpeg`: encoder quality, 1–100.' },
    limit: { type: 'integer', description: '标签页采集上限（默认 `tabCollectionLimit`）。截断时 `collected`/`collectionTruncated` 会说明并给出续读办法。' },
    max_bytes: { type: 'integer', description: '`view: tabs` 的字节预算（默认 4096），其余用 `snapshot`+`cursor` 续读。' },
    snapshot: { type: 'string', description: '`view: tabs` 上一页返回的 `snapshot`（绑定会话与查询）。' },
    cursor: { type: 'integer', description: '`view: tabs` 在快照内的续读位置，需与 `snapshot` 一起给。' },
  },
  output: {
    schema: BROWSER_STATE_SCHEMA,
    render: (_args, value) => {
      const lines = [];
      if (value.status !== undefined && value.status !== '' && value.status !== 'ok') {
        lines.push(`browser: ${value.status}${value.note === undefined ? '' : ` — ${value.note}`}`);
        return [{ type: 'text', text: lines.join('\n') }];
      }
      if (Array.isArray(value.tabs) && value.tabs.length > 0) {
        const ofTotal = value.collected !== undefined && value.collected !== value.tabs.length ? ` of ${value.collected}` : '';
        lines.push(`${value.tabs.length}${ofTotal} page(s) in ${value.browser.endpoint}:`);
        value.tabs.forEach((tab, index) => {
          lines.push(`  ${index + 1}. ${tab.id} "${tab.title}" — ${tab.url}`);
        });
        if (value.hasMore === true) lines.push(`… more available: pass \`snapshot: "${value.snapshot}"\` with \`cursor: ${value.cursor}\``);
        else if (value.collectionTruncated === true) lines.push('(the collection cap stopped here — raise `limit` or page with `max_bytes` for the rest)');
        lines.push('(pass one of these ids — or its number — as `tab` to read it)');
        return [{ type: 'text', text: lines.join('\n') }];
      }
      if (value.tab !== undefined) {
        lines.push(`tab ${value.tab.id} "${value.tab.title}" — ${value.tab.url}${value.tab.bound === true ? ' (bound to this session)' : ''}`);
      }
      if (Array.isArray(value.nodes)) {
        lines.push(`${value.nodes.length} of ${value.collected} node(s)${value.truncated === true ? ', truncated' : ''}:`);
        for (const node of value.nodes) lines.push(`  ${formatBrowserNode(node)}`);
      }
      if (typeof value.text === 'string') {
        lines.push(`${value.returnedChars} of ${value.total} character(s)${value.truncated === true ? ' (cut at the budget)' : ''}:`);
        lines.push(value.text);
      }
      if (Array.isArray(value.events)) {
        lines.push(value.events.length === 0 ? 'no browser events since that cursor' : `${value.events.length} event(s) since the cursor:`);
        for (const event of value.events) {
          const detail = event?.params?.url ?? event?.params?.message ?? (Array.isArray(event?.params?.args) ? event.params.args.join(' ') : '');
          lines.push(`  ${event?.method ?? 'event'}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`);
        }
      }
      if (value.eventsNote !== undefined) lines.push(value.eventsNote);
      if (value.screenshot !== undefined) {
        const shot = value.screenshot;
        lines.push(`page screenshot: ${shot.width}x${shot.height} CSS px${shot.contentWidth ? ` (content ${shot.contentWidth}x${shot.contentHeight})` : ''}${shot.deviceScaleFactor === undefined ? ', device scale unknown' : ` @${shot.deviceScaleFactor}x`} ${shot.mediaType}, ${shot.bytes} bytes`);
      }
      if (value.unchanged === true) lines.push('unchanged since the previous read of this query (nodes omitted on purpose)');
      if (value.delta !== undefined) {
        const delta = value.delta;
        lines.push(`delta: +${delta.added} added, ${delta.changed} changed, -${delta.removed} removed, ${delta.same} same${delta.base === false ? ' (first read: this is the baseline)' : ''}${delta.removedOmitted === true ? '; removals not reported because the budget truncated this read' : ''}`);
      }
      if (value.note !== undefined) lines.push(value.note);
      const blocks = [{ type: 'text', text: lines.join('\n') }];
      if (value.image !== undefined) blocks.push({ type: 'image', attachment: value.image });
      return blocks;
    },
  },
  async execute(args, exec) {
    requireGrant(exec);
    const sessionKey = String(exec?.agent?.session?.id ?? '');
    const requestedView = String(args.view ?? '').toLowerCase();
    const endpoint = resolveBrowserEndpoint(sessionKey);
    const base = {
      path: 'cdp',
      view: ['tabs', 'ax', 'text', 'dom'].includes(requestedView) ? requestedView : 'tabs',
      browser: { endpoint, generation: 0 },
    };
    if (!BROWSER_CAPABLE) {
      // 方案 P2-2：拒绝也要回答「游标在哪」——否则调用方下一次的 events_since 只能靠猜。
      return { ...base, eventsCursor: browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` }).latestSeq, view: 'tabs', status: 'capability_unavailable', truncated: false, refs: 0, snapshots: 0, note: BROWSER_CAPABILITY_NOTE };
    }
    if (endpoint === '') {
      return {
        ...base,
        eventsCursor: browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` }).latestSeq,
        view: 'tabs',
        status: 'unavailable',
        truncated: false,
        refs: 0,
        snapshots: 0,
        note: 'no browser endpoint is configured. Either pass the endpoint directly (`browserEndpoint`, e.g. http://127.0.0.1:9222) for a browser started with --remote-debugging-port, or point `browserUserDataDir` at a Chromium profile directory so the port is read from the DevToolsActivePort file that browser writes. Nothing is scanned for and no browser is restarted: an endpoint is either configured or absent.',
      };
    }
    const runtime = await loadBrowserRuntime();
    const { BrowserSession } = runtime;
    // 严格后台（契约第 2 节）：描述符与钩子在**建立任何连接之前**核对。缺钩子、描述符自相矛盾时
    // 这次读被拒绝；这里既不 `browserSessionFor`、也不 attach，更不会退回"不用 hooks 的老路"。
    const strictPlan = resolveStrictPlan({
      strictFor, parseStrictDescriptor: runtime.parseStrictDescriptor, exec, tool: 'browser_state', args,
    });
    const strictReadContext = { exec, sessionKey, sessions, callContextOf, requireGrant };
    const eventsSnapshot = () => browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` });
    /**
     * 严格路径的读拒绝回执：带 `code` 与 `refused`，并且**不含**任何"读到了什么"的字段——被拒绝的
     * 读没有 nodes/text，调用方不该从一份 refusal 里读出内容来。`refs`/`snapshots` 是 schema 的必填，
     * 这里如实报当前会话持有多少（被拒绝的读一个新引用也不会建）。
     */
    const strictReadRefusal = ({ code, reason, session }) => ({
      ...base,
      eventsCursor: eventsSnapshot().latestSeq,
      status: 'strict_refused',
      refused: true,
      code,
      note: reason,
      truncated: false,
      refs: Number(session?.refs?.size ?? 0),
      snapshots: Number(session?.snapshots?.length ?? 0),
    });
    if (strictPlan !== null && strictPlan.ok === false) {
      return { ...base, eventsCursor: eventsSnapshot().latestSeq, status: 'strict_refused', refused: true, code: strictPlan.code, note: strictPlan.problem, truncated: false, refs: 0, snapshots: 0 };
    }
    let browser;
    try {
      browser = await browserSessionFor(sessionKey, endpoint, exec, 'read');
    } catch (error) {
      const detached = new BrowserSession({ connection: { on: () => () => {}, sessions: new Map() }, sessionKey }).detachedNote(error);
      return { ...base, status: detached.status, truncated: false, refs: 0, snapshots: 0, note: detached.note };
    }
    const { connection, session } = browser;
    base.browser = {
      endpoint,
      generation: connection.generation,
      ...(connection.negotiated?.browser ? { browser: connection.negotiated.browser } : {}),
      ...(connection.negotiated?.protocolVersion ? { protocolVersion: connection.negotiated.protocolVersion } : {}),
    };
    // 方案 P2-2：游标总是给出（调用方据此决定下一次从哪读），事件列表只在点名要看时返回。
    base.eventsCursor = browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` }).latestSeq;
    base.eventsGeneration = browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` }).generation;
    if (args.events_since !== undefined) {
      const eventRead = browserEvents.read({
        label: `${sessionKey}|${endpoint}`,
        cursor: args.events_since,
        limit: 200,
        generation: args.events_generation === undefined ? undefined : Number(args.events_generation),
      });
      base.events = eventRead.events;
      base.eventsCursor = eventRead.cursor;
      base.eventsTruncated = eventRead.truncated;
      if (eventRead.staleCursor === true) base.eventsNote = String(eventRead.note ?? '');
    }
    try {
      // Target selection (§11): an explicit tab first, then this session's bound tab, and
      // otherwise the list of candidates — a read never guesses which page was meant.
      // 解析只有一份（`resolveBrowserTab`，见模块顶部）：精确 id 优先，只有规范正整数串才按 1 基
      // 序号选。会话绑定的是**解析后的真实 id**——给了序号也记 id，页签开合不会把下一次调用悄悄
      // 挪到另一个页面；绑定过的页面消失时先松掉绑定，再按"没说要看哪一页"回候选列表。
      const named = args.tab !== undefined && args.tab !== null && `${args.tab}` !== '';
      const tabs = await session.tabs({ timeoutMs: args.timeout_ms });
      const wanted = named ? `${args.tab}` : (session.boundTargetId === undefined ? '' : `${session.boundTargetId}`);
      // 已绑定的值不该再被当成位置：它要么是真实 id，要么什么都不算。
      const { target, reason } = resolveBrowserTab({ tabs, wanted, allowIndex: named });
      if (target !== null) {
        if (session.boundTargetId !== target.id) session.boundTargetId = target.id;
        session._lastBoundTab = { id: target.id, title: target.title, url: target.url };
      } else if (named) {
        return {
          ...base,
          status: 'no_target',
          tabs,
          truncated: false,
          refs: session.refs.size,
          snapshots: session.snapshots.length,
          note: `no page matches "${wanted}". The list above is what this browser has open.`,
        };
      } else if (reason === 'no_match') {
        session.boundTargetId = undefined;
      }
      const view = requestedView === '' ? (target === null ? 'tabs' : 'ax') : base.view;
      // 方案 P1-9：标签页列表与窗口列表同一套规则——采集上限可见、分页读的是**这一次**枚举到的
      // 那份数组（重新枚举会漏读或重读），游标绑定会话与查询。
      const tabList = async (extra = {}) => {
        const plan = planTabCollection({
          tabs,
          limit: args.limit,
          configuredLimit: config?.tabCollectionLimit,
          maxBytes: args.max_bytes,
          snapshot: args.snapshot,
          cursor: args.cursor,
        });
        const { visible, collected, truncatedByCap } = plan;
        if (!plan.wantsPaging) {
          const value = { ...base, ...extra, view: 'tabs', tabs: visible, truncated: false, collected, refs: session.refs.size, snapshots: session.snapshots.length };
          if (truncatedByCap) {
            value.collectionTruncated = true;
            value.note = plan.note;
          }
          return value;
        }
        const sessionId = String(exec?.agent?.session?.id ?? '');
        const query = { kind: 'tabs' };
        let snapshotId = typeof args.snapshot === 'string' && args.snapshot !== '' ? args.snapshot : '';
        if (snapshotId === '') {
          snapshotId = tabSnapshots.put({ sessionId, query, target: null, generation: String(session.connection?.generation ?? ''), items: visible }).snapshotId;
        }
        const page = tabSnapshots.page({ snapshotId, cursor: Number(args.cursor ?? 0), sessionId, query, budget: createReturnBudget({ maxBytes: plan.maxBytes }) });
        const value = {
          ...base,
          ...extra,
          view: 'tabs',
          tabs: page.items,
          truncated: false,
          collected,
          snapshot: page.snapshotId,
          cursor: page.cursor,
          total: page.total,
          hasMore: page.hasMore === true,
          expiresAt: page.expiresAt,
          budget: { bytes: Number(page.budget?.bytes ?? 0), maxBytes: plan.maxBytes, truncated: page.budget?.truncated === true },
          refs: session.refs.size,
          snapshots: session.snapshots.length,
          ...(truncatedByCap ? { collectionTruncated: true } : {}),
        };
        if (page.blocked === true) value.note = String(page.note ?? '');
        return value;
      };
      if (target === null) {
        // Several candidates and none named: return them rather than picking one (§11).
        return await tabList();
      }
      if (view === 'tabs') {
        return await tabList();
      }
      const tabValue = { id: target.id, title: target.title, url: target.url };
      if (view === 'dom') {
        const read = await execution.runSessionCall(exec, {timeoutMs:30_000,label:'the DOM outline'}, ({signal}) => session.readDom(...strictReadArgs({targetId:target.id,maxNodes:args.max_nodes,maxChars:args.max_chars,
          // 方案 v2.1 §5.1：给了 `root_ref` 就从那个元素开始走同一份 DOM walker（只换起点）。
          rootRef: args.root_ref,
          timeoutMs:args.timeout_ms,signal}, strictPlan, strictReadContext)));
        const manualNote = manualReadNote(sessionKey, undefined);
        return {...base,view,text:read.text,collected:read.collected,returnedChars:read.returned_chars,truncated:read.truncated,documentGeneration:read.documentGeneration,budget:read.budget,tab:{...tabValue,bound:true},refs:session.refs.size,snapshots:session.snapshots.length, ...rootRefReply(read), ...(manualNote ? { note: manualNote } : {})};
      }
      // 方案 P2-1：页面自己的像素。representation='both' 时截图与 AX/文本并行采集，省去近一半延迟。
      const representation = args.representation === 'screenshot' ? 'screenshot' : args.representation === 'both' ? 'both' : 'state';
      const screenshotTask = representation !== 'state'
        ? execution.runSessionCall(exec, { timeoutMs: 30_000, label: 'the browser screenshot' }, ({ signal }) => captureBrowserScreenshot(exec, session, target.id, { ...args, signal }))
        : null;
      if (representation === 'screenshot') {
        const captured = await screenshotTask;
        base.screenshot = captured.value;
        if (captured.image !== undefined) base.image = captured.image;
        const manualNote = manualReadNote(sessionKey, undefined);
        return {
          ...base,
          view: 'screenshot',
          tab: { ...tabValue, bound: session.boundTargetId === target.id },
          truncated: false,
          refs: session.refs.size,
          snapshots: session.snapshots.length,
          ...(manualNote ? { note: manualNote } : {}),
        };
      }
      if (view === 'ax') {
        let readDiff;
        try {
          readDiff = resolveDiffOption({
            diff: args.diff,
            disableDiffing: args.disable_diffing,
            defaultAuto: config?.browserDiffDefault !== 'off',
          });
        } catch (optionError) {
          screenshotTask?.catch(() => {});
          throw new Error(`[BAD_REQUEST] ${optionError?.message ?? optionError}`);
        }
        const axTask = execution.runSessionCall(exec, { timeoutMs: 30_000, label: 'the accessibility read' }, ({ signal }) => session.readAx(...strictReadArgs({
          targetId: target.id,
          filter: args.filter,
          maxNodes: args.max_nodes,
          maxChars: args.max_chars,
          rootRef: args.root_ref,
          diff: readDiff.useDiff,
          timeoutMs: Number.isFinite(Number(args.timeout_ms)) ? Number(args.timeout_ms) : undefined,
          signal,
        }, strictPlan, strictReadContext)));
        const [read, captured] = screenshotTask ? await Promise.all([axTask, screenshotTask]) : [await axTask, null];
        if (captured) {
          base.screenshot = captured.value;
          if (captured.image !== undefined) base.image = captured.image;
        }
        const manualNote = manualReadNote(sessionKey, undefined);
        return {
          ...base,
          view,
          tab: { ...tabValue, bound: session.boundTargetId === target.id },
          nodes: read.nodes,
          collected: read.collected,
          returned: read.returned,
          truncated: read.truncated,
          refs: read.refs,
          snapshots: session.snapshots.length,
          documentGeneration: read.documentGeneration,
          budget: { max_nodes: read.budget.max_nodes, max_chars: read.budget.max_chars },
          ...(read.omittedFrames?.length ? {omittedFrames:read.omittedFrames} : {}),
          ...(read.diff === true ? { unchanged: read.unchanged === true, delta: read.delta } : {}),
          ...rootRefReply(read),
          ...(manualNote ? { note: manualNote } : {}),
        };
      }
      const textTask = execution.runSessionCall(exec, { timeoutMs: 30_000, label: 'the text read' }, ({ signal }) => session.readText(...strictReadArgs({
        targetId: target.id,
        maxChars: args.max_chars,
        rootRef: args.root_ref,
        timeoutMs: Number.isFinite(Number(args.timeout_ms)) ? Number(args.timeout_ms) : undefined,
        signal,
      }, strictPlan, strictReadContext)));
      const [read, captured] = screenshotTask ? await Promise.all([textTask, screenshotTask]) : [await textTask, null];
      if (captured) {
        base.screenshot = captured.value;
        if (captured.image !== undefined) base.image = captured.image;
      }
      const manualNote = manualReadNote(sessionKey, undefined);
      return {
        ...base,
        view,
        tab: { ...tabValue, bound: session.boundTargetId === target.id },
        text: read.text,
        total: read.total,
        returnedChars: read.returned_chars,
        truncated: read.truncated,
        refs: session.refs.size,
        snapshots: session.snapshots.length,
        documentGeneration: read.documentGeneration,
        budget: { max_chars: read.budget.max_chars },
        ...rootRefReply(read),
        ...(manualNote ? { note: manualNote } : {}),
      };
    } catch (error) {
      // 严格路径：被拒绝的读不能伪装成一次"通道不可用"的读——它必须带着自己的码与 `refused`，
      // 让调用方看得出是"条件不成立、什么都没发"，而不是"浏览器不在了"。
      if (strictPlan !== null && isStrictRefusal(error)) {
        return strictReadRefusal({ code: refusalCodeOf(error), reason: String(error?.message ?? error), session });
      }
      const detached = session.detachedNote(error);
      return {
        ...base,
        status: detached.status,
        truncated: false,
        refs: session.refs.size,
        snapshots: session.snapshots.length,
        note: detached.note,
      };
    }
  },
  })));
  safeRegister(applyBrowserReceiptContract(defineGatedTracedTool({
    name: 'browser_actions',
    description:
      "一次调用执行一小串已知道目标的页面动作；`state: true` 在同一次调用里观察结果。用本地 `wait_for` 代替反复轮询；导航或未知界面变化会让 ref 失效，那之前就停。所有步骤共用一个预算。写只发一次：`actionSent: true` 且 `outcome: 'unknown'` 时不要盲目重放；要求的验证会被回读。需要 电脑操作。",
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: 'Up to 20 steps. Use wait_for with a text or URL condition and optional step timeout_ms, or wait with seconds or ms.',
        items: browserStepParameterSchema(),
      },
      tab: { type: 'string', description: 'Which page: a target id from browser_state or its 1-based position.' },
      events_since: { type: 'integer', description: 'Return this conversation connection\'s events after this cursor. Events are concurrent observations, not proof of causation.' },
      events_generation: { type: 'integer', description: 'The previous eventsGeneration or eventsWindow.generation; stale cursors return no events.' },
      timeout_ms: { type: 'integer', description: 'Total budget for all steps, maximum 60000 ms. Default 15000 ms, extended for requested waits.' },
      state: { type: 'boolean', description: 'true returns the resulting AX state in this call; prefer over a separate browser_state.' },
      screenshot: { type: 'boolean', description: 'true returns a trailing page screenshot in this same call (parallel with state), saving one LLM round trip.' },
      format: { type: 'string', enum: ['jpeg', 'png'], description: "With screenshot: 'jpeg' (default) or 'png'." },
      quality: { type: 'integer', description: 'With screenshot format jpeg: quality 1-100.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          browser: { type: 'object', additionalProperties: false, required: true, properties: { endpoint: { type: 'string', required: true }, generation: { type: 'integer', required: true } } },
          tab: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, title: { type: 'string', required: true }, url: { type: 'string', required: true }, bound: { type: 'boolean' } } },
          performed: { type: 'array', required: true, items: { type: 'string' } },
          verification: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          failedAt: { type: 'integer', required: true },
          actionSent: { type: 'boolean', required: true, description: 'Whether anything was sent to the page. A failure with this true means the page may already have acted — do not repeat it blindly.' },
          outcome: { type: 'string', required: true, enum: ['completed', 'failed', 'unknown', 'cancelled', 'deadline'] },
          nextStep: { type: 'integer', required: true },
          error: { type: 'string' },
          elapsedMs: { type: 'integer', required: true },
          budgetMs: { type: 'integer', required: true },
          nodes: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { ref: { type: 'string', required: true }, role: { type: 'string', required: true }, name: { type: 'string', required: true }, value: { type: 'string', required: true }, states: { type: 'array', required: true, items: { type: 'string' } }, backendNodeId: { type: 'integer', required: true } } } },
          truncated: { type: 'boolean', required: true },
          collected: { type: 'integer' },
          returned: { type: 'integer' },
          status: { type: 'string' },
          stateSource: { type: 'string', enum: ['step', 'read'], description: "Where the nodes came from: 'step' or 'read'." },
          screenshot: { type: 'object', additionalProperties: true },
          image: { type: 'object', additionalProperties: true },
          note: { type: 'string' },
          verifyMs: { type: 'integer', description: '验证阶段的耗时（只算验证性读取，不含派发本身，见方案 4.9）。' },
          eventsCursor: { type: 'integer' },
          eventsGeneration: { type: 'integer' },
          eventsSince: { type: 'integer' },
          events: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { seq: { type: 'integer', required: true }, at: { type: 'number', required: true }, method: { type: 'string', required: true }, sessionId: { type: 'string' }, params: { type: 'object', additionalProperties: true, required: true } } } },
          eventsWindow: { type: 'object', additionalProperties: false, properties: { cursorBefore: { type: 'integer', required: true }, cursorAfter: { type: 'integer', required: true }, generation: { type: 'integer', required: true } } },
          eventsHasMore: { type: 'boolean' },
          eventsTruncated: { type: 'boolean' },
          eventsNote: { type: 'string' },
          before: { type: 'object', additionalProperties: false, properties: { available: { type: 'boolean' }, reason: { type: 'string' }, sampledAt: { type: 'number' }, ageMs: { type: 'number' }, source: { type: 'string' }, url: { type: 'string' }, nodes: { type: 'array', items: { type: 'object', additionalProperties: true } }, missing: { type: 'array', items: { type: 'string' } } } },
          beforeDifferences: { type: 'array', items: { type: 'string' } },
          // 提交守卫的三个字段（契约 r6 §25）。**只在守卫注入时声明**：回执是
          // `additionalProperties:false` 的严格形状，没接线的部署多一个字段都不该出现，
          // 接线的部署少声明一个字段就会被宿主整份拒掉。两个独立事实不合并成一句话：
          // `delivery` 说"有没有命令到达页面"，`outcomeConfirmed` 说"这一笔的结果确不确定"。
          ...(submitWiringConfigured ? {
            delivery: { type: 'string', enum: ['not_sent', 'dispatched', 'executed', 'unknown'], description: 'Whether a submission reached the page: `not_sent`（被守卫拒了或没轮到）/ `dispatched`（发出去了但没有可识别的提交）/ `executed`（提交被证明生效）/ `unknown`（发出去了，结果看不出来）。与 `outcomeConfirmed` 是两件事，不要合并读。' },
            outcomeConfirmed: { type: 'boolean', description: '这一笔提交的结果确定吗。`false` 时不要重发：先读回。`delivery:not_sent` 时它通常是 true —— 什么都没发，结果是确定的。' },
            submissions: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '这批里每一次被识别的提交，逐笔交代：`actionHash`、`submissionId`、`actionSent`、`outcome`、`verdict`（applied / not-applied / unknown）、`retryAllowed`、`resolveCode`。只有 `not-applied` 才允许重发。' },
          } : {}),
        },
      },
      render: (_args, value) => {
        if (value.status !== undefined && value.status !== '' && value.status !== 'ok' && value.performed === undefined) {
          return [{ type: 'text', text: `browser: ${value.status}${value.note === undefined ? '' : ` — ${value.note}`}` }];
        }
        const lines = [`${value.performed.length} step(s), outcome ${value.outcome}${value.actionSent ? ' (the page was touched)' : ' (nothing was sent)'}:`];
        value.performed.forEach((line, index) => lines.push(`  ${index + 1}. ${line}`));
        if (value.status === 'dialog_open' || value.status === 'page_modal_open') lines.push(value.note ?? value.error);
        else if (value.failedAt >= 0) lines.push(`step ${value.failedAt} failed: ${value.error ?? 'unknown error'} — look at the page, then resume from step ${value.nextStep}.`);
        for (const one of value.verification) {
          if (one.status === 'not_verified') lines.push(`step ${one.step} was not verified: ${one.note}`);
          else if (one.status !== 'ok') lines.push(`step ${one.step} verification ${one.status}: ${one.note}`);
        }
        // 契约 r6 §25：注入守卫时，两个独立事实必须同时出现在模型看得到的那一段里。
        // `delivery` 是"有没有命令到达页面"，`outcomeConfirmed` 是"这一笔的结果确不确定"——
        // 不合并成一句话，也不把"发出去了"写成"成功了"。不注入守卫时这里一个字都不多。
        if (value.delivery !== undefined) {
          lines.push(`submission: delivery ${value.delivery}; outcome ${value.outcomeConfirmed === true ? 'confirmed' : 'NOT confirmed — read the page back, do not resend'}`);
        }
        for (const one of Array.isArray(value.submissions) ? value.submissions : []) {
          lines.push(`  submission at step ${one.step} (${one.kind ?? 'unknown'}): ${one.actionSent === true ? 'sent' : 'not sent'}${one.code === undefined || one.code === '' ? '' : ` (${one.code})`} → ${one.verdict ?? 'unknown'}${one.retryAllowed === true ? ', retry allowed' : ', do not resend'}${one.resolveCode === undefined || one.resolveCode === '' ? '' : ` [${one.resolveCode}]`}`);
        }
        if (Array.isArray(value.nodes)) {
          lines.push(`${value.nodes.length} of ${value.collected ?? value.nodes.length} node(s)${value.truncated === true ? ', truncated' : ''}:`);
          for (const node of value.nodes) lines.push(`  ${formatBrowserNode(node)}`);
        }
        if (value.screenshot !== undefined) {
          const shot = value.screenshot;
          lines.push(`page screenshot: ${shot.width}x${shot.height} CSS px ${shot.mediaType}, ${shot.bytes} bytes`);
        }
        const blocks = [{ type: 'text', text: lines.join('\n') }];
        if (value.image !== undefined) blocks.push({ type: 'image', attachment: value.image });
        return blocks;
      },
    },
    // 方案 v2.1 §5.3：页面动作是**写通道**，永远独占。
    isConcurrencySafe: isExclusiveWrite,
    async execute(args, exec) {
      requireGrant(exec);
      // 输入契约（方案 4.2 / PR02）：整批在校验完之前不建立任何连接、不写任何通道。未知动作、
      // 缺字段、错类型、越界值都以既有的 BAD_REQUEST 失败；合法输入按 action 判别后原样到达
      // 处理器。字段清单与处理器消费的字段同源于 internal/actions/catalog.mjs。
      const steps = validateBrowserSteps(args.steps);
      const budgetMs = effectiveActionBudget(args.timeout_ms, steps);
      const sessionKey = String(exec?.agent?.session?.id ?? '');
      const endpoint = resolveBrowserEndpoint(sessionKey);
      const base = { path: 'cdp', browser: { endpoint, generation: 0 }, performed: [], verification: [], failedAt: -1, actionSent: false, outcome: 'completed', nextStep: 0, elapsedMs: 0, budgetMs, truncated: false };
      /**
       * 方案 P2-2：动作前后各一个游标。events_since 由调用方给；没给就从**这一步开始之前**读起，
       * events 是本会话连接在这段时间内的观察，不宣称和本次动作有因果关系。
       */
      const eventWindow = (() => {
        const before = browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` });
        return { before: Number(before.latestSeq ?? 0), generation: Number(before.generation ?? 0) };
      })();
      /** 方案 P2-3：动作预算从现在算起——before 采样也算在预算里，而不是免费赠送。 */
      const actionStartedAt = Date.now();
      const reportBrowserEvents = (value) => {
        try {
          const since = Number.isFinite(Number(args?.events_since)) ? Number(args.events_since) : eventWindow.before;
          const read = browserEvents.read({ label: `${sessionKey}|${endpoint}`, cursor: since, limit: 100, generation: args.events_generation === undefined ? eventWindow.generation : Number(args.events_generation) });
          value.eventsCursor = read.cursor;
          value.eventsGeneration = read.generation;
          value.events = read.events;
          value.eventsSince = since;
          value.eventsWindow = { cursorBefore: eventWindow.before, cursorAfter: read.cursor, generation: read.generation };
          if (read.hasMore === true) value.eventsHasMore = true;
          if (read.truncated === true) value.eventsTruncated = read.truncated;
          if (read.staleCursor === true) value.eventsNote = String(read.note ?? "");
          return value;
        } catch {
          // 事件窗口是回执的附加信息：读不到它不能让一个已经发生的动作变成「没发生」。
          return value;
        }
      };
      if (!BROWSER_CAPABLE) return reportBrowserEvents({ ...base, outcome: 'failed', status: 'capability_unavailable', note: BROWSER_CAPABILITY_NOTE });
      if (endpoint === '') {
        return reportBrowserEvents({ ...base, outcome: 'failed', status: 'unavailable', note: 'no browser endpoint is configured. Set `browserEndpoint` (e.g. http://127.0.0.1:9222) to a browser started with --remote-debugging-port.' });
      }
      // ── 网页自己的副作用（方案第 144 行）在下面、拿到 strict 计划之后才判：见 `webPolicyPlan` ──
      const runtime = await loadBrowserRuntime();
      const { BrowserSession, runActions, isTrailingStateReusable } = runtime;
      // 严格后台（契约第 2 节）：描述符、钩子、以及"批次会不会用到 recheckBinding"都在**建立任何
      // 连接之前**核对。缺一个就整批拒绝——不 attach、不发命令、更不退回"不用 hooks 的老路"。
      const strictPlan = resolveStrictPlan({
        strictFor, parseStrictDescriptor: runtime.parseStrictDescriptor, exec, tool: 'browser_actions', args, needRecheck: true,
      });
      const strictReadContext = { exec, sessionKey, sessions, callContextOf, requireGrant };
      /**
       * 契约 r6 §25：这一次调用的提交守卫。
       *
       * 在**建立任何连接之前**取（`submitGuardFor` 可能抛错）——取不到就整批拒绝，`actionSent:false`；
       * 没有注入时这里是 `null`，于是下面 `actionHooks` 一个键都不多、回执一个字段都不多。
       */
      const submitPlan = resolveSubmitWiring({
        submitGuard, submitGuardFor, taskIdOf, exec, tool: 'browser_actions', args, sessionKey,
      });
      if (submitPlan !== null && submitPlan.ok !== true) {
        return reportBrowserEvents({
          ...base,
          outcome: 'failed',
          actionSent: false,
          failedAt: 0,
          nextStep: 0,
          refused: true,
          code: String(submitPlan.code ?? 'SUBMIT_GUARD_UNAVAILABLE'),
          error: String(submitPlan.problem ?? ''),
          note: String(submitPlan.problem ?? ''),
        });
      }
      const submitWiring = submitPlan !== null && submitPlan.ok === true ? submitPlan : null;
      if (strictPlan !== null && strictPlan.ok === false) {
        return reportBrowserEvents({
          ...base,
          outcome: 'failed',
          actionSent: false,
          failedAt: 0,
          nextStep: 0,
          refused: true,
          code: strictPlan.code,
          status: 'strict_refused',
          error: strictPlan.problem,
          note: strictPlan.problem,
        });
      }
      if (isUserManual(sessionKey)) {
        const msg = '用户正在接管后台浏览器，等待用户点击「交回 agent」后再继续执行网页动作。';
        return reportBrowserEvents({
          ...base,
          outcome: 'failed',
          actionSent: false,
          failedAt: 0,
          nextStep: 0,
          refused: true,
          code: 'BROWSER_MANUAL_CONTROL',
          status: 'strict_refused',
          error: msg,
          note: msg,
        });
      }
      let browser;
      try {
        // ── 网页自己的副作用（方案第 144 行）：只在**严格后台**里判这批步骤的目标 URL ──
        //
        // 为什么只在这里判：策略是"后台承诺"的一部分——严格会话承诺不离开任务允许的来源；而
        // legacy/attached 是既有用法（本地 `data:` 夹具、用户自己附着的页面都在里面），升级不该
        // 让它们突然被拒。位置仍在 `browserSessionFor` 之前：任何 CDP 连接、任何 attach 都还没发生，
        // 被拒的批次一个命令也发不出去（`Page.navigate` 一发出去，页面就已经去过了）。
        //
        // 注入了却不能用（没有 `evaluateSteps`、或它自己抛错）按"不假装核对过"处理：整批拒绝，
        // 而不是静默退回"不检查"——与 `resolveStrictPlan` 对坏描述符的立场相同。
        if (strictPlan !== null) {
          const webPolicyPlan = (() => {
            if (webPolicy === undefined || webPolicy === null) return null;
            if (typeof webPolicy.evaluateSteps !== 'function') {
              return { ok: false, code: 'WEB_POLICY_UNAVAILABLE', blockedIndex: -1, blockedUrl: '', reason: '注入了 webPolicy，但它没有 evaluateSteps()：这批 URL 没有被判定过，所以整批拒绝，而不是当作"都放行"。' };
            }
            try {
              return webPolicy.evaluateSteps({ steps, purpose: 'batch' });
            } catch (error) {
              return { ok: false, code: 'WEB_POLICY_ERROR', blockedIndex: -1, blockedUrl: '', reason: `webPolicy.evaluateSteps 自己抛了错（${error?.message ?? error}）：这批 URL 的判定结果未知，所以整批拒绝。` };
            }
          })();
          if (webPolicyPlan !== null && webPolicyPlan.ok !== true) {
            const policyCode = String(webPolicyPlan.code ?? 'WEB_POLICY_ERROR');
            const blockedAt = Number(webPolicyPlan.blockedIndex);
            const where = Number.isInteger(blockedAt) && blockedAt > 0 ? `第 ${blockedAt} 步` : '这批步骤';
            const target = String(webPolicyPlan.blockedUrl ?? '') === '' ? '(空白 URL)' : `"${webPolicyPlan.blockedUrl}"`;
            const problem = `网页策略拒绝了这次调用（${policyCode}）：${where}的 ${target} 不能去 —— ${webPolicyPlan.reason} 一个命令都没有发出去。`;
            return reportBrowserEvents({
              ...base,
              outcome: 'failed',
              actionSent: false,
              failedAt: 0,
              nextStep: 0,
              refused: true,
              code: policyCode,
              status: 'strict_refused',
              error: problem,
              note: problem,
            });
          }
        }
        browser = await browserSessionFor(sessionKey, endpoint, exec, 'write');
      } catch (error) {
        const detached = new BrowserSession({ connection: { on: () => () => {}, sessions: new Map() }, sessionKey }).detachedNote(error);
        return reportBrowserEvents({ ...base, outcome: 'failed', status: detached.status, note: detached.note });
      }
      const { connection, session } = browser;
      const ownEvents = browserEvents.snapshot({ label: `${sessionKey}|${endpoint}` });
      eventWindow.before = ownEvents.latestSeq;
      eventWindow.generation = ownEvents.generation;
      base.browser = { endpoint, generation: connection.generation };
      /**
       * What the sequence managed to do, kept even when a later read fails.
       *
       * The trailing state read used to share the sequence's try block, so a read that failed
       * after a successful click made the whole call report `actionSent: false` with an empty
       * `performed` list — the one answer that makes a caller repeat a click that already
       * happened (§5.2, evidence HOST01).
       */
      const ran = { performed: [], verification: [], failedAt: -1, actionSent: false, outcome: 'completed', error: '', state: null, nextStep: 0 };
      try {
        // 选页和读路径共用 `resolveBrowserTab`（见模块顶部）：精确 id 优先，只有规范正整数串才按
        // 1 基序号选。一个已失效、开头恰是有效小序号的 id（`3abc`）不再被 parseInt 吃掉。
        const named = args.tab !== undefined && args.tab !== null && `${args.tab}` !== '';
        const hasTabsStep = steps.some((one) => String(one?.action ?? '').toLowerCase() === 'tabs');
        const cachedBound = !named && !hasTabsStep && session.boundTargetId && session._lastBoundTab?.id === session.boundTargetId
          ? session._lastBoundTab
          : null;
        let target = cachedBound;
        let tabs = null;
        let wanted = named ? `${args.tab}` : (session.boundTargetId === undefined ? '' : `${session.boundTargetId}`);
        if (target === null) {
          tabs = await session.tabs({ timeoutMs: 2000 });
          const resolved = resolveBrowserTab({ tabs, wanted, allowIndex: named });
          target = resolved.target;
          if (target !== null) {
            if (session.boundTargetId !== target.id) session.boundTargetId = target.id;
            session._lastBoundTab = { id: target.id, title: target.title, url: target.url };
          }
          if (target === null && resolved.reason === 'no_match') {
            session.boundTargetId = undefined;
            session._lastBoundTab = null;
          }
          if (target === null) {
            const firstAction = String(steps[0]?.action ?? '').toLowerCase();
            if (!named && firstAction === 'tabs' && tabs.length > 0) target = tabs[0];
          }
        }
        if (target === null) {
          const open = (tabs ?? []).map((one) => `${one.id} "${one.title}"`).join(', ') || '(none)';
          return reportBrowserEvents({
            ...base,
            outcome: 'failed',
            status: 'no_target',
            note: named
              ? `no page matches "${wanted}", so nothing was dispatched. Open tabs: ${open}.`
              : `no page is bound to this session and none was named. Open tabs: ${open}. Pass one as \`tab\`.`,
          });
        }
        base.tab = { id: target.id, title: target.title, url: target.url, bound: true };
        // 阶段 4 第 6 条：CDP 的点击/输入不会产生系统鼠标边沿，视觉只能由活动消息驱动。
        // 这里取**第一步**的类别（与桌面 batch 同口径），并把来源标成 cdp，便于诊断区分。
        const browserKind = browserActivityKind(Array.isArray(steps) ? steps[0] : null);
        if (browserKind !== '') noteActivity(browserKind, 'start', { source: 'cdp' });
        /**
         * 瘦身（P2-3）：浏览器动作的"两次采样 + compareBefore"已删除。
         *
         * 那两次采样各读一次可达性树，为了回答"这一页在采样的这段时间里变没变"。真正决定能不能发的
         * 检查——授权代次、目标、取消、预算、ref 新鲜度——仍然在 `assertBrowserDispatch` 里，并作为
         * `assertDispatch` 在**派发那一刻**再跑一次（见下面 runActions 的调用）。
         */
        const callContext = callContextOf(exec);
        const actionDeadline = performance.now() + Math.max(0, budgetMs - (Date.now() - actionStartedAt));
        const remainingActionMs = () => Math.min(actionDeadline - performance.now(), callContext?.remainingMs() ?? Infinity);
        const assertBrowserDispatch = ({ targetId = target.id, signal, step, method } = {}) => {
          callContext?.assertLive();
          requireGrant(exec);
          if (callContext && sessions.epoch(sessionKey) !== callContext.authEpoch) throw Object.assign(new Error('browser authorization epoch changed before dispatch'), { code: 'NOT_AUTHORIZED' });
          if (isUserManual(sessionKey)) throw Object.assign(new Error('用户正在接管后台浏览器，等待用户点击「交回 agent」后再继续执行网页动作。'), { code: 'BROWSER_MANUAL_CONTROL', dispatchRefused: true });
          if (exec?.signal?.aborted || signal?.aborted) throw Object.assign(new Error('browser call cancelled before dispatch'), { code: 'ABORTED', cancelled: true });
          if (remainingActionMs() <= 0) throw Object.assign(new Error('browser call deadline exceeded before dispatch'), { code: 'DEADLINE_EXCEEDED', deadlineExceeded: true });
          if (session.boundTargetId !== undefined && session.boundTargetId !== targetId) throw Object.assign(new Error('browser target changed before dispatch'), { code: 'BROWSER_TARGET_CHANGED' });
          if (step?.ref && session.rejectReason(String(step.ref))) throw Object.assign(new Error('browser reference became stale before dispatch'), { code: 'BROWSER_STALE_REF' });
          if (method === 'Page.handleJavaScriptDialog' && approvedBrowserDialogs.has(exec)
              && connection.dialogs.get(connection.sessions.get(targetId)?.sessionId) !== approvedBrowserDialogs.get(exec)) {
            throw Object.assign(new Error('the approved browser dialog changed; observe the current dialog before resolving it'), { code: 'BROWSER_DIALOG_CHANGED' });
          }
        };
        /**
         * 严格批次的派发前检查：本地守卫先跑（与默认路径同一个函数、同样的错误对象），再跑注入的
         * 严格钩子。钩子抛错就打上 `dispatchRefused`，让 `browser/actions.mjs` 把这次派发当成
         * "没发出去"——回执据此决定 `outcome`，而不是把一次被拒的写记成"可能已经发生"。
         */
        const strictBatchAssert = (plan) => async (input = {}) => {
          assertBrowserDispatch(input);
          try {
            await plan.assertDispatch(input);
          } catch (refusal) {
            const error = refusal instanceof Error ? refusal : new Error(String(refusal));
            error.dispatchRefused = true;
            throw error;
          }
        };
        let receipt;
        let takeoverAborted = false;
        /** 提交之前的观察基线（只在守卫注入时有值）：提交发生在哪一页、那一页的文档代次。 */
        let submitObservationBefore = null;
        try {
          try {
            assertBrowserDispatch();
          } catch (preDispatch) {
            // 默认路径原样抛出（下面的 catch 会把它变成既有那份回执）；严格路径要的是带 code 的拒绝。
            if (strictPlan === null) throw preDispatch;
            return reportBrowserEvents({
              ...base,
              outcome: 'failed',
              actionSent: false,
              failedAt: 0,
              nextStep: 0,
              refused: true,
              code: refusalCodeOf(preDispatch),
              status: 'strict_refused',
              error: `派发前的检查拒绝了这次调用（${preDispatch?.message ?? preDispatch}）：一个命令都没有发出去。`,
              note: `派发前的检查拒绝了这次调用（${preDispatch?.message ?? preDispatch}）：一个命令都没有发出去，页面没有被动过。`,
            });
          }
          // 默认路径：这个对象与接线前逐字节相同（只有 assertDispatch 与 window 两个键）。
          // 严格路径才追加 `strict` 与 `recheckBinding`，并把本地守卫与注入钩子合成一个 assertDispatch。
          const actionHooks = strictPlan === null
            ? { assertDispatch: assertBrowserDispatch, window: (request) => browserWindowOp(exec, request) }
            : {
              assertDispatch: strictBatchAssert(strictPlan),
              window: (request) => browserWindowOp(exec, request),
              strict: strictPlan.strict,
              recheckBinding: strictPlan.recheckBinding,
            };
          Object.assign(actionHooks, deps.backgroundPointerFor?.(sessionKey));
          // 契约 r6 §25：守卫是**注入项**。没有它时这两个键不会被写上去（`hooks` 的键集合与接线前
          // 一字不差），有它时 `browser/actions.mjs` 才在 `Input.dispatch*` 之前问、之后登记。
          if (submitWiring !== null) {
            actionHooks.guard = submitWiring.guard;
            actionHooks.submit = submitWiring.submit;
          }
          /**
           * 提交之前的观察基线：提交发生在哪一页、那一页的文档代次是多少。
           *
           * 尾读要靠它回答"页面变没变"：同一个 target 上文档代次没变，才有资格谈"没发生"
           * （见 `trailingSubmitProof`）。只记两个字符串，不探针、不读页面。
           */
          submitObservationBefore = submitWiring === null
            ? null
            : {
              targetId: String(target.id),
              generation: String(session.documentGenerations?.get(String(target.id)) ?? ''),
            };
          const takeoverAbort = typeof manualControl?.track === 'function' ? new AbortController() : null;
          const untrackManual = takeoverAbort ? manualControl.track(sessionKey, takeoverAbort) : null;
          try {
            await untrackManual?.ready;
            receipt = await execution.runSessionCall(exec, { timeoutMs: remainingActionMs(), label: 'browser_actions' }, ({ signal }) => {
              const runSignal = takeoverAbort ? AbortSignal.any([signal, takeoverAbort.signal]) : signal;
              return runActions(session, { targetId: target.id, steps, timeoutMs: budgetMs,
                deadlineAt: Date.now() + Math.max(0, remainingActionMs()), signal: runSignal }, actionHooks);
            });
          } finally {
            takeoverAborted = takeoverAbort?.signal.aborted === true;
            try { untrackManual?.(); } catch { /* ignore */ }
          }
          if (takeoverAborted) {
            const msg = '用户在动作期间接管了后台浏览器；已暂停后续步骤，待用户交回后请先调用 browser_state 重新观察页面。';
            receipt = {
              ...receipt,
              code: receipt?.code ?? 'BROWSER_MANUAL_CONTROL',
              ...(receipt?.actionSent !== true ? { refused: true, status: 'strict_refused' } : { outcome: 'cancelled' }),
              error: receipt?.error || msg,
              note: msg,
            };
          }
          if (browserKind !== '') noteActivity(browserKind, 'end', { source: 'cdp' });
        } catch (browserFailure) {
          if (browserKind !== '') noteActivity(browserKind, 'failed', { source: 'cdp' });
          throw browserFailure;
        }
        Object.assign(ran, receipt);
        // Where the call *ended* is what the trailing state should read: `tabs create` moves the
        // call to a new page, and a receipt that reported the old one, plus a state read of it,
        // would describe a page the steps are no longer about.
        let finalTab = { id: target.id, title: target.title, url: target.url };
        if (session.boundTargetId !== undefined && session.boundTargetId !== target.id) {
          const now = await session.tabs({ timeoutMs: 2000 });
          const found = now.find((one) => one.id === session.boundTargetId);
          if (found !== undefined) finalTab = { id: found.id, title: found.title, url: found.url };
        }
        const value = { ...base, ...(() => { const { state: _stepState, ...rest } = receipt; return rest; })(), tab: { ...finalTab, bound: true }, browser: base.browser, path: 'cdp', truncated: false };
        /**
         * 这一次调用到底有没有拿到"提交之后的一次页面观察"（契约 r6 §25 第 2 条）。
         *
         * 只有它够新才有资格结案：`state:true` 的那次尾读（复用的 `state` 步骤也是最后一步，同样在
         * 提交之后）。`observed:false` 时连"看不出来"都不算——那是"根本没看"，守卫保持原样。
         */
        let trailingObservation = null;
        const stepState = receipt.state ?? null;
        if (args.state !== true && stepState !== null && stepState !== undefined) {
          // A `state` step's read is already in hand: it becomes this call's view of the page,
          // the same fields the `state: true` flag would have produced.
          value.nodes = stepState.nodes;
          value.collected = stepState.collected;
          value.returned = stepState.returned;
          value.truncated = stepState.truncated;
        }
        const canTrailingObserve = receipt.outcome !== 'cancelled' && receipt.status !== 'dialog_open' && receipt.refused !== true;
        const trailingShotTask = args.screenshot === true && canTrailingObserve
          ? execution.runSessionCall(exec, { timeoutMs: 15_000, label: 'the trailing browser screenshot' }, ({ signal }) =>
            captureBrowserScreenshot(exec, session, finalTab.id, { format: args.format ?? 'jpeg', quality: args.quality ?? 80, signal }))
            .catch(() => null)
          : null;
        if (args.state === true && canTrailingObserve) {
          // 方案 §6：**一次批次只做一次必要的收尾读**。
          //
          // `browser/actions.mjs` 里的 `state` 步骤已经把它的读连同"第几步、哪个目标、哪个查询、
          // 哪个文档代次"一起放进了回执。当它恰好是最后一步、目标就是这次调用结束的页面、问题的
          // 规范化键与外层要问的一样、文档代次也没变，那它已经回答了收尾读要问的问题——再读一遍
          // 既多一次整树采集，又会把"两次读之间页面变了"变成一个看出来的差异。
          //
          // 复用条件刻意窄：同查询、同目标、同文档、且必须是最后一步（`state` 之后还有 `wait_for`
          // 或点击时，那次读不是点击后的状态，不能复用）。任何一条不满足就按原流程重新读。
          const trailingQuery = session.axQueryKey({ maxNodes: args.max_nodes, maxChars: args.max_chars });
          const trailingGeneration = String(session.documentGenerations?.get(String(finalTab.id)) ?? '');
          const reusable = isTrailingStateReusable(stepState, {
            stepCount: steps.length,
            targetId: finalTab.id,
            queryKey: trailingQuery,
            documentGeneration: trailingGeneration,
          });
          if (reusable) {
            value.nodes = stepState.nodes;
            value.collected = stepState.collected;
            value.returned = stepState.returned;
            value.truncated = stepState.truncated;
            // 回执说清楚这棵树是从哪来的：一次 `state` 步骤，还是为收尾补的那一次读。
            value.stateSource = 'step';
            trailingObservation = { observed: true, nodes: Array.isArray(stepState.nodes) ? stepState.nodes : [], truncated: stepState.truncated === true };
          } else {
            // The read is its own step: it may fail, and when it does the sequence's receipt is
            // still what this call returns (§5.2 — a failed observation is not an unexecuted
            // action).
            try {
              // 第五个调用点：批次之后的状态读。严格路径与其它三个读共用同一份 hooks 构造，
              // 所以它在 attach 之前也会被核对——被拒绝时这一条读什么都没发出去。
              const read = await execution.runSessionCall(exec, { timeoutMs: 20_000, label: 'the trailing state read' }, ({ signal }) => session.readAx(...strictReadArgs({ targetId: finalTab.id, maxNodes: args.max_nodes, maxChars: args.max_chars, timeoutMs: args.timeout_ms, signal }, strictPlan, strictReadContext)));
              value.nodes = read.nodes;
              value.collected = read.collected;
              value.returned = read.returned;
              value.truncated = read.truncated;
              value.stateSource = 'read';
              trailingObservation = { observed: true, nodes: Array.isArray(read.nodes) ? read.nodes : [], truncated: read.truncated === true };
            } catch (observation) {
              trailingObservation = { observed: false, nodes: [], truncated: false };
              if (observation?.code === 'BROWSER_DIALOG_OPEN') {
                value.status = 'dialog_open';
                value.note = observation.message;
              } else if (strictPlan !== null && isStrictRefusal(observation)) {
                // 严格路径下的收尾读被拒绝：步骤是真跑了的，所以不改 `outcome`；但这次*读*确实被拒，
                // 回执必须带着码说"页面现在什么样不知道"，而不是把它写成一次普通的读失败。
                // 批次自己已经有码时保留它（那才是这次调用失败的原因），别让收尾读的码把它盖掉。
                value.status = 'strict_refused';
                value.refused = true;
                value.code = value.code ?? refusalCodeOf(observation);
                value.note = `上面的步骤跑完了，收尾的状态读**被拒绝**（${refusalCodeOf(observation)}）：${observation?.message ?? observation} 页面现在什么样从这里看不出来——先确认模式与授权，再单独读一次（browser_state）。`;
              } else {
                value.note = `the steps above ran, and the read at the end did not: ${observation?.message ?? observation}. What the page looks like now is unknown from here — read it again (browser_state) before deciding anything else.`;
              }
            }
          }
        }
        if (trailingShotTask !== null) {
          const captured = await trailingShotTask;
          if (captured) {
            value.screenshot = captured.value;
            if (captured.image !== undefined) value.image = captured.image;
          }
        }
        // 契约 r6 §25 第 2 条：**尾读结案**。
        //
        // 只在这一批真的有一笔提交还悬着时才做（`settleTrailingSubmissions` 自己也会再筛一次）。
        // 三种结局的待遇不同，而且这个不对称是刻意的：
        //   · `applied`——守卫继续占位，同一动作不再发第二次；
        //   · `not-applied`——唯一的"允许重发"，守卫当场把位子退掉（`retryAllowed:true`）；
        //   · `inconclusive`——保持 `SUBMIT_STILL_UNKNOWN`：看不出来不等于没发生。
        // 一次错误的"已发生"只让人少发一次；一次错误的"没发生"会换来第二次真实提交。
        if (submitWiring !== null && trailingObservation !== null && trailingObservation.observed === true
            && Array.isArray(receipt.submissions) && receipt.submissions.length > 0) {
          const settled = await settleTrailingSubmissions({
            guard: submitWiring.guard,
            submissions: receipt.submissions,
            steps,
            observation: {
              ...trailingObservation,
              // 尾读读的是不是提交发生的那一页；以及那一页的文档换过没有（"页面变没变"）。
              sameTarget: submitObservationBefore !== null && String(finalTab.id) === submitObservationBefore.targetId,
              generationBefore: submitObservationBefore === null ? '' : submitObservationBefore.generation,
              generationAfter: String(session.documentGenerations?.get(String(finalTab.id)) ?? ''),
            },
          });
          if (settled !== null) {
            // 回执上的两个独立事实跟着结案结论重算，不让它停在"结案前"的说法上。
            const facts = submitFactsOf(receipt.submissions, receipt.actionSent === true);
            value.delivery = facts.delivery;
            value.outcomeConfirmed = facts.outcomeConfirmed;
          }
        }
        value.elapsedMs = Math.max(0, Date.now() - actionStartedAt);
        value.budgetMs = budgetMs;
        return reportBrowserEvents(value);
      } catch (error) {
        if (error?.receipt !== undefined) Object.assign(ran, error.receipt);
        // 严格路径：被拒绝的调用带自己的码与 `refused`，不落进"通道不可用"那张网里被抹平。
        if ((strictPlan !== null && isStrictRefusal(error)) || error?.code === 'BROWSER_MANUAL_CONTROL' || (takeoverAborted && ran.actionSent !== true)) {
          const code = takeoverAborted ? 'BROWSER_MANUAL_CONTROL' : refusalCodeOf(error);
          const msg = takeoverAborted
            ? '用户在动作期间接管了后台浏览器；已暂停后续步骤，待用户交回后请先调用 browser_state 重新观察页面。'
            : String(error?.message ?? error);
          return reportBrowserEvents({
            ...base,
            performed: ran.performed,
            verification: ran.verification,
            outcome: 'failed',
            actionSent: false,
            failedAt: 0,
            nextStep: 0,
            refused: true,
            code,
            status: 'strict_refused',
            error: msg,
            note: `这次调用被拒绝了（${code}）：${msg}`,
          });
        }
        if (takeoverAborted) {
          const msg = '用户在动作期间接管了后台浏览器；已有部分步骤发出，待用户交回后请先调用 browser_state 重新观察页面，不要盲目重放。';
          return reportBrowserEvents({
            ...base,
            performed: ran.performed,
            verification: ran.verification,
            ...(Number.isFinite(ran.verifyMs) ? { verifyMs: ran.verifyMs } : {}),
            failedAt: ran.failedAt,
            actionSent: ran.actionSent,
            outcome: 'cancelled',
            nextStep: ran.nextStep ?? (ran.failedAt >= 0 ? ran.failedAt + 1 : 0),
            code: 'BROWSER_MANUAL_CONTROL',
            error: msg,
            status: 'cancelled',
            note: msg,
          });
        }
        const detached = session.detachedNote(error);
        const failedAt = ran.failedAt;
        return reportBrowserEvents({
          ...base,
          performed: ran.performed,
          verification: ran.verification,
          // 验证阶段耗时（方案 4.9 的 verifyMs）：只算验证性读取，不算派发。
          ...(Number.isFinite(ran.verifyMs) ? { verifyMs: ran.verifyMs } : {}),
          failedAt,
          actionSent: ran.actionSent,
          // An action that was sent stays "unknown" rather than becoming "failed": the caller
          // must not repeat a click this call already delivered (§5.2).
          outcome: ran.outcome === 'completed' ? (ran.actionSent ? 'unknown' : 'failed') : ran.outcome,
          nextStep: ran.nextStep ?? (failedAt >= 0 ? failedAt + 1 : 0),
          error: ran.error === '' ? undefined : ran.error,
          status: detached.status,
          note: detached.note,
        });
      }
    },
  })));
}
