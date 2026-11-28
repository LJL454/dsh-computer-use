import { isWebBackground } from './execution-mode.mjs';

/**
 * 严格网页后台的**派发许可**（方案附录第 4 条：`assertDispatch` 在发送每个有关命令前再检查
 * 运行模式、授权代次、目标、取消及 ref）。
 *
 * 这个模块只做一件事：把"这一笔到底还能不能发给这个页面"变成一次可抛错的检查，并且**每一笔都查**。
 * 它不读页面、不发命令、不猜端点——那些是 `browser/*.mjs` 与宿主的事。
 *
 * 四条判定，各自对应一种真实的错发：
 *
 *   · **模式**：只有 `web-background` 才有严格语义。别的模式拿着 strict 描述符进来，说明调用方把
 *     "严格后台"安到了一个没有后台承诺的会话上——拒绝，而不是挑一条悄悄违反。
 *   · **代次**：切模式/停止会推进代次。旧代次的描述符等于"上一世界的许可"，必须失效。
 *   · **取消**：`signal.aborted` 之后发出去的命令没有接收者。
 *   · **绑定**：端点/实例在调用过程中被换掉（重启、被别的会话抢走）时，继续发就是发给另一台浏览器。
 *
 * 另外两个"不许发生"也在这里挡住：`allowActivateTarget:true`（把标签页带到前台，与严格后台承诺冲突）
 * 与"拿不到自己的端点却硬发"（没有自己端点的严格派发不是严格派发）。
 */

/** 严格派发自己的错误码。 */
export const STRICT_DISPATCH_CODES = Object.freeze([
  'STRICT_OK',
  'STRICT_NOT_STRICT',
  'STRICT_MODE_MISMATCH',
  'STRICT_GENERATION_CHANGED',
  'STRICT_CANCELLED',
  'STRICT_ACTIVATE_REFUSED',
  'STRICT_BINDING_CHANGED',
  'STRICT_ENDPOINT_UNKNOWN',
  'BROWSER_MANUAL_CONTROL',
]);

/** 造一个带稳定 code 的错误：调用方按码分支，不靠正则读人话。 */
function refusal(code, message, extra = {}) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  error.delivery = 'not_sent';
  Object.assign(error, extra);
  return error;
}

/**
 * @param input.modes - `execution-mode` 实例（`resolve` / `generation` / `checkDispatch`）。
 * @param input.endpointOf - `(exec) => string`：这个会话**自己的**调试端点；'' 表示还没有。
 * @param input.manualOf - 可选，`(exec) => boolean`：用户当前是否正在接管本会话的后台浏览器。
 * @param input.taskOf - 可选，`(exec) => string`，只用于诊断信息。
 */
export function createStrictDispatch({ modes, endpointOf, manualOf = () => false, taskOf = () => '' } = {}) {
  const sessionOf = (exec) => String(exec?.agent?.session?.id ?? '');

  /**
   * 这一次调用要不要按严格模式派发（`null` = 不要，走原有路径）。
   * @returns strict 描述符（`browser/state.mjs` 的 `parseStrictDescriptor` 接受的那个形状）或 null。
   */
  function strictFor(exec, tool, args) {
    const sessionId = sessionOf(exec);
    const resolved = typeof modes?.resolve === 'function' ? modes.resolve(sessionId) : null;
    if (resolved === null || resolved.strictBackground !== true) return null;
    if (!isWebBackground(resolved.mode)) {
      // app-background 的动作走来宾环境，不走 CDP；给浏览器工具一个 strict 描述符只会误导。
      return null;
    }
    return Object.freeze({
      mode: 'web-background',
      generation: Number(resolved.generation ?? 0),
      sessionId,
      allowActivateTarget: false,
      documentGeneration: args?.document_generation === undefined ? null : String(args.document_generation),
    });
  }

  /**
   * 一条会改变页面或发出输入的命令的许可检查。抛错即"一个字节都不许发"。
   * @param input.strict - `strictFor` 给的描述符。
   * @param input.exec - 工具执行上下文（取会话、signal）。
   * @param input.method/params - 即将发送的 CDP 命令（用于诊断与 activate 判定）。
   */
  function assertDispatch({ strict, exec, method = '', kind = '', params = null, write = false } = {}) {
    if (strict === null || strict === undefined) {
      throw refusal('STRICT_NOT_STRICT', '严格派发被调用时没有描述符：这笔动作不属于任何一代严格后台，拒绝发送。');
    }
    const sessionId = sessionOf(exec);
    if (String(strict.sessionId ?? '') !== '' && String(strict.sessionId) !== sessionId) {
      throw refusal('STRICT_BINDING_CHANGED', `严格描述符属于另一个会话（${String(strict.sessionId)}），当前是 ${sessionId}：不发送。`);
    }
    if (String(strict.mode ?? '') !== 'web-background') {
      throw refusal('STRICT_MODE_MISMATCH', `严格描述符的模式是 ${String(strict.mode)}，只有 web-background 有严格语义：不发送。`);
    }
    if (strict.allowActivateTarget === true) {
      throw refusal('STRICT_ACTIVATE_REFUSED', '严格后台不发送 Target.activateTarget（不把标签页带到前台），描述符却要求允许它：不发送。');
    }
    // `browser/actions.mjs` 传的是 CDP 方法名，读路径传的是动作类别；两种都要挡住"把页面带到前台"。
    const command = String(method ?? '') !== '' ? String(method) : String(kind ?? '');
    if (command === 'Target.activateTarget' || command === 'activate') {
      throw refusal('STRICT_ACTIVATE_REFUSED', '严格后台不允许把标签页/窗口带到前台（Target.activateTarget）：改用 tabs 绑定目标，不要激活它。');
    }
    const signal = exec?.signal;
    if (signal !== undefined && signal !== null && signal.aborted === true) {
      throw refusal('STRICT_CANCELLED', '这次调用已经被取消：命令不再发出。');
    }
    if (write === true && typeof manualOf === 'function' && manualOf(exec) === true) {
      throw refusal('BROWSER_MANUAL_CONTROL', '用户正在接管后台浏览器，等待用户点击「交回 agent」后再继续执行网页动作。');
    }
    const generationNow = typeof modes?.generation === 'function' ? Number(modes.generation(sessionId)) : Number(strict.generation);
    if (Number(strict.generation) !== generationNow) {
      throw refusal('STRICT_GENERATION_CHANGED', `严格描述符是第 ${Number(strict.generation)} 代，现在是第 ${generationNow} 代：旧代次的许可不能用于新代次。`);
    }
    const check = typeof modes?.checkDispatch === 'function' ? modes.checkDispatch({ sessionId, generation: generationNow }) : { ok: true };
    if (check?.ok !== true) {
      throw refusal(String(check?.code ?? 'STRICT_NOT_STRICT'), `这一代已经不能再派发（${String(check?.code ?? 'unknown')}）：命令没有发出。`);
    }
    const expected = typeof endpointOf === 'function' ? String(endpointOf(exec) ?? '') : '';
    if (expected === '') {
      throw refusal('STRICT_ENDPOINT_UNKNOWN', '这个会话还没有自己的调试端点：严格派发不能连"随便一个"浏览器。');
    }
    return { ok: true, code: 'STRICT_OK', endpoint: expected, generation: generationNow };
  }

  /**
   * 导航/新 target 之后的重核：端点必须还是同一个。换了就停，不许"继续在新的那个上做"。
   * @returns `{ ok, code, endpoint }`；`ok:false` 时调用方必须停止后续步骤。
   */
  function recheckBinding({ strict, exec, reason = '' } = {}) {
    const sessionId = sessionOf(exec);
    const expected = typeof endpointOf === 'function' ? String(endpointOf(exec) ?? '') : '';
    const bound = String(strict?.endpoint ?? strict?.expectedEndpoint ?? '');
    if (bound !== '' && expected !== bound) {
      return {
        ok: false,
        code: 'STRICT_BINDING_CHANGED',
        reason: `绑定的端点是 ${bound}，现在这个会话的端点是 ${expected || '(没有)'}${reason === '' ? '' : `（${reason}）`}：目标已经换了，后续步骤停止。`,
        endpoint: expected,
      };
    }
    const generationNow = typeof modes?.generation === 'function' ? Number(modes.generation(sessionId)) : Number(strict?.generation ?? 0);
    if (strict !== null && strict !== undefined && Number(strict.generation) !== generationNow) {
      return {
        ok: false,
        code: 'STRICT_GENERATION_CHANGED',
        reason: `绑定发生在第 ${Number(strict.generation)} 代，现在是第 ${generationNow} 代：后续步骤停止。`,
        endpoint: expected,
      };
    }
    return { ok: true, code: 'STRICT_OK', endpoint: expected };
  }

  /**
   * 给 `browser/*.mjs` 用的整包钩子（读与写共用同一份判定）。
   * @returns `{ strict, assertDispatch, recheckBinding, expectedEndpoint }` 或 null（不严格）。
   */
  function hooksFor(exec, tool, args) {
    const strict = strictFor(exec, tool, args);
    if (strict === null) return null;
    const expectedEndpoint = typeof endpointOf === 'function' ? String(endpointOf(exec) ?? '') : '';
    const isWriteTool = String(tool ?? '') === 'browser_actions';
    return {
      strict: { ...strict, endpoint: expectedEndpoint },
      expectedEndpoint,
      // `browser/actions.mjs` 传 `{method,...}`，读路径传 `{kind,...}`；两种都收。
      assertDispatch: (step) => assertDispatch({
        strict,
        exec,
        method: String(step?.method ?? ''),
        kind: String(step?.kind ?? ''),
        params: step?.params ?? null,
        write: isWriteTool,
      }),
      // 调用方传对象（`{reason, targetId, ...}`）或字符串都收：理由只是给人看的，不能因为形状不同就静默跳过。
      recheckBinding: (input) => recheckBinding({
        strict: { ...strict, endpoint: expectedEndpoint },
        exec,
        reason: typeof input === 'string' ? input : String(input?.reason ?? ''),
      }),
    };
  }

  return { strictFor, hooksFor, assertDispatch, recheckBinding };
}
