/**
 * `computer_app_session` 的工具层（方案第二阶段「进程边界与接口」那张表的第一行）。
 *
 * 这一层只做三件事，别的不做：
 *
 *   · **归属**：会话与代次从可信上下文（`exec`）取，不从参数取。用户参数里出现"指定会话/远端地址"
 *     一律交给 `app-session.mjs` 拒掉，这里只负责先把 `ownerSession` / `generation` 填对。
 *   · **说法**：`open` / `state` / `close` 三个 op 的结论都翻成一句人能读的话，且**做不到就说做不到**
 *     （`status: 'unsupported'` + 原因），绝不用"主桌面先顶上"。
 *   · **不关掉有未保存内容的应用**：`close` 带 `unsaved:true` 时返回 `kept_open` 与恢复入口。
 *
 * 真正的子会话/VM 连接不在这一层（那是 native 侧）；这一层保证"没有它的时候也答得诚实"。
 */

import { APP_OPEN_TIMEOUT_MS } from './child-session-provisioner.mjs';
import { childSessionError } from './child-session-readiness.mjs';

/** 工具名（注册与分类共用一处，避免两处字符串漂移）。 */
export const APP_SESSION_TOOL_NAME = 'computer_app_session';

/** 七个 op，顺序即面板展示顺序。 */
export const APP_SESSION_OPS = Object.freeze(['open', 'state', 'watch', 'step', 'release', 'deliver', 'close']);

/** 首版公布的后端；其它值一律拒，不猜。 */
export const APP_SESSION_BACKENDS = Object.freeze(['child-session', 'vm', 'private-desktop', 'native-sidebar']);

function openBackend(args) {
  if (args?.backend) return args.backend;
  return /^chatgpt(?:\.exe)?$/i.test(String(args?.app ?? '').trim()) ? 'native-sidebar' : 'child-session';
}

/**
 * op 的分类（读 / 写 / 破坏性）。和 `confirm-policy.mjs` 的口径必须一致：
 * `state` / `watch` 只读，`open` / `release` / `deliver` 是写，`close` 可能关掉用户的东西。
 * @param op - 未归一化的 op。
 * @returns `'read' | 'write' | 'destructive'`。
 */
export function classifyAppSession(op, args = {}) {
  switch (String(op ?? 'state')) {
    case 'close': return 'destructive';
    case 'state': return 'read';
    // 观察只读：它不改页面、不注入输入，也不转发宿主键鼠（方案第 61 行）。
    case 'watch': return args.save_path === undefined ? 'read' : 'write';
    case 'open': return 'write';
    case 'release': return 'write';
    // 派发一步来宾动作：真的会动别人的桌面，是写。
    case 'step': return 'write';
    case 'deliver': return 'write';
    default: return 'write';
  }
}

/**
 * 一段话能读懂的结论。
 * @param input.status - 语义状态。
 * @param input.note - 附注（原因/下一步）。
 * @param input.environmentId - 不透明环境 id。
 * @returns 一句中文。
 */
function sentenceFor({ status, note, environmentId, backend }) {
  const env = environmentId === undefined || environmentId === null || environmentId === '' ? '' : `（environmentId ${environmentId}）`;
  switch (String(status ?? '')) {
    case 'opened': return `已在 ${backend} 里为这个任务打开独立环境${env}。用 computer_app_session 的 watch/step 继续操作，并传入该 environmentId。`;
    case 'state': return `环境${env} 的当前状态见上；连接与"动作结果已确认"是两件独立的事。`;
    case 'closed': return `环境${env} 已关闭，任务目录里的产物不受影响。`;
    case 'kept_open': return `没有关闭环境${env}：里面还有未保存的内容。任务与恢复入口都保留着，处理完再关（或传 force:true 放弃未保存内容直接关闭）。`;
    case 'foreground_mode': return String(note || '当前会话处于「主桌面」模式，请直接使用 computer_launch、computer_windows、computer_ui 或 computer_actions 操作主桌面应用，无需调用 computer_app_session。');
    case 'unsupported': return `后台应用未打开：${note}。后续操作需要已核验的独立环境，或在当前对话获得主桌面许可。`;
    case 'busy': return `这台机器上的子会话已经被另一个任务占用：${note}。同一时刻只允许一个活动子会话。`;
    case 'not_found': return `这个会话没有可用的环境${env}：${note}。先用 op=open 打开，或换用仍然活着的 environmentId。`;
    // 观察/释放/交接三条：成功也要说清"它是只读的 / 松开了什么 / 发布了什么"。
    case 'ok': return `这一步完成了。${note}`;
    case 'refused': return `这一步被拒，什么都没有执行：${note}`;
    default: return String(note ?? '没有更多信息。');
  }
}

/**
 * 把工具参数裁成 `app-session.mjs` 的三个白名单形状（见其 `APP_SESSION_PARAM_WHITELIST`）：
 * 多递一个键就是一整笔 `ENV_BAD_REQUEST`，所以这里按名单逐键挑，不做"整个 args 直接传下去"。
 */
function openArgsFor(args) {
  const out = {};
  for (const key of ['app', 'profile', 'note', 'diagnostics']) {
    if (args?.[key] !== undefined) out[key] = args[key];
  }
  if (args?.profile_mode !== undefined) out.profile = args.profile_mode;
  return out;
}
function stateArgsFor(args) {
  const out = {};
  for (const key of ['observe', 'diagnostics']) {
    if (args?.[key] !== undefined) out[key] = args[key];
  }
  return out;
}
function toLosslessJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : toLosslessJson(item)));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toLosslessJson(v);
    }
    return out;
  }
  return undefined;
}

function closeArgsFor(args) {
  const out = {};
  for (const key of ['unsaved', 'reason', 'force']) {
    if (args?.[key] !== undefined) out[key] = args[key];
  }
  return out;
}

/**
 * 生成工具描述符（`execute` 由 index.js 用 `defineGatedTracedTool` 包一层）。
 *
 * @param input.appSessions - `createAppSessions(...)` 的实例。
 * @param input.modes - `createExecutionModes(...)` 的实例（只读 `generation`）。
 * @param input.taskIdOf - `(exec) => string`，由宿主侧给出"当前任务"的稳定标识。
 * @returns 工具描述符 `{ name, description, parameters, output, execute }`。
 */
export function createAppSessionTool({ appSessions, modes, taskIdOf = () => '', ops = null, stepRunner = null, resolveGuest = null, readiness = null } = {}) {
  return {
    name: APP_SESSION_TOOL_NAME,
    timeoutMs: APP_OPEN_TIMEOUT_MS,
    description:
      '后台 Windows 应用使用 op=open 和 app（如哔哩哔哩），省略 diagnostics。打开后用同一 environmentId 调用 watch/step。未取得已核验的独立环境时，报告后台未完成。需要 电脑操作。',
    parameters: {
      op: { type: 'string', enum: [...APP_SESSION_OPS], description: 'open 打开；state 读现状；watch 取一帧；step 派发动作；release 释放输入；deliver 交接产物；close 关闭。缺省 state。' },
      backend: { type: 'string', enum: [...APP_SESSION_BACKENDS], description: 'child-session（默认，支持 Agent 自动化 step/watch/deliver，适用于画图/记事本/IDLE 等）。native-sidebar 在本机 DSH 侧栏内嵌原版窗口供人工直接操作（ChatGPT 默认使用）。private-desktop 在独立桌面运行，支持 ChatGPT 草稿输入。' },
      app: { type: 'string', description: '已安装应用的开始菜单名称或本地 .exe 绝对路径。内置标识为 paint、notepad、idle。' },
      diagnostics: { type: 'boolean', description: '仅在用户要求核验已存在的子会话时传 true。实际打开应用时省略。' },
      environment_id: { type: 'string', description: '要点名的环境。' },
      connection_id: { type: 'string', description: '来宾连接 id。' },
      step: { type: 'object', additionalProperties: true, description: 'IDLE 支持 type/save。普通 Windows GUI 应用支持 move/click/drag/scroll/key/type/wait：坐标动作直接用 watch 截图像素坐标（1:1 对应桌面）并带 frame_id；按键用 {action:"key", keys:"enter"|"esc"|"ctrl+a"}（兼容 key 字段）；文本用 {action:"type", text:"..."}（含 \\n 自动回车）；等待用 {action:"wait", durationMs}（兼容 seconds）。' },
      steps: { type: 'array', items: { type: 'object', additionalProperties: true },
        description: '按序派发最多 16 步，失败或接管时停止。与 step 二选一。带坐标的步骤直接用 watch 图像像素坐标并引用 frame_id，每帧最多连续用 16 步。' },
      watch: { type: 'boolean', description: 'step：动作结束后短暂等待并附带返回最新一帧与新 frame_id，省去再调一次 watch。' },
      timeout_ms: { type: 'integer', description: 'step：等回执毫秒；超时按"已发出、未知"记账。' },
      frame: { type: 'object', additionalProperties: true, description: '兼容旧调用。宿主从已绑定的来宾取帧，忽略调用方提供的图片。' },
      save_path: { type: 'string', description: 'watch：将此次后台截图保存到工作区下的 .jpg 或 .jpeg。可填相对路径或工作区中的绝对路径。' },
      name: { type: 'string' },
      task_id: { type: 'string' },
      bytes: { type: 'integer' },
      sha256: { type: 'string' },
      expected_sha256: { type: 'string' },
      reason: { type: 'string' },
      unsaved: { type: 'boolean', description: 'close：有未保存内容时保留任务状态。' },
      force: { type: 'boolean', description: 'close：忽略未保存内容提示并强制关闭后台应用环境。' },
      profile_mode: { type: 'string', enum: ['temporary', 'persistent'], description: '默认保留应用资料。已接入独立资料目录的应用可显式选择 temporary。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          op: { type: 'string', required: true },
          status: { type: 'string', required: true, description: 'opened/state/closed/kept_open/ok/refused/unsupported/busy/not_found/bad_request' },
          code: { type: 'string', description: '本次的码（GUEST_*/ENV_*/STEP_*/SUBMIT_*）。' },
          environmentId: { type: 'string' },
          backend: { type: 'string' },
          verified: { type: 'boolean', description: '后端是否在目标机验证过；false 不能当"能跑"的依据。' },
          connection: { type: 'string', description: 'connected/lost/reconnecting/unknown。' },
          capabilities: { type: 'object', additionalProperties: true },
          recoverable: { type: 'boolean', description: '任务状态是否保留。' },
          readOnly: { type: 'boolean', description: '观察且没有写入工作区文件时为 true。' },
          releaseConfirmed: { type: 'boolean', description: 'release：输入是否确认释放。' },
          released: { type: 'array', items: { type: 'string' }, description: 'release：真正松开的输入。' },
          url: { type: 'string' },
          sha256: { type: 'string' },
          bytes: { type: 'integer' },
          deliverableId: { type: 'string', description: 'deliver：发布成功后的 id。' },
          actionSent: { type: 'boolean', description: 'step：发出去了没有（deliver 恒 false）。' },
          outcomeConfirmed: { type: 'boolean', description: 'step：结果确认了没有；false 先读回，不要重放。' },
          submissionId: { type: 'string', description: 'step：幂等表里的 id。' },
          readBackRequired: { type: 'boolean', description: 'step：必须先读回再决定能否重发。' },
          stage: { type: 'string', description: 'step：停在哪一层。' },
          image: { type: 'object', additionalProperties: true },
          result: { type: 'object', additionalProperties: true, description: '来宾回执或观察坐标。' },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const result = value.result || {};
        const receipt = {
          operation: result.operation ?? (result.id && result.status ? { id: result.id, status: result.status, written: result.written } : undefined),
          submissionId: value.submissionId, readBackRequired: value.readBackRequired,
          dirty: result.dirty, recoveryPath: result.recoveryPath,
          parentSessionId:result.parentSessionId, childSessionId:result.childSessionId, pid:result.pid,
          profileMode:result.profileMode, startup:result.startup, viewer:result.viewer, manual:result.manual,
          savedPath:result.savedPath, bytes: value.bytes ?? result.bytes, sha256: value.sha256 ?? result.sha256,
          completed: result.completed, failedAt: result.failedAt,
        };
        const fields = [value.note || sentenceFor(value), value.environmentId, value.url];
        if (Object.values(receipt).some(x => x !== undefined)) fields.push(JSON.stringify(receipt));
        if (result.frame_id || (result.width > 0 && result.height > 0)) fields.push(JSON.stringify(result));
        return [{ type: 'text', text: fields.filter(Boolean).join('\n') }, ...(value.image ? [{type:'image',attachment:value.image}] : [])];
      },
    },
    async execute(args, exec) {
      const sessionId = String(exec?.agent?.session?.id ?? '');
      const taskId = String(taskIdOf(exec) ?? '');
      const generation = typeof modes?.generation === 'function' ? Number(modes.generation(sessionId)) : 0;
      const op = String(args?.op ?? 'state');
      const base = { op, status: 'bad_request', note: '', recoverable: false };
      if (!APP_SESSION_OPS.includes(op)) {
        return { ...base, note: `op 只能是 ${APP_SESSION_OPS.join(' / ')}，收到的是「${op}」` };
      }
      if (resolveGuest && ['watch', 'release', 'step', 'deliver'].includes(op)) {
        const bound = resolveGuest({ sessionId, generation, environmentId: String(args?.environment_id ?? '') });
        if (!bound.ok || (args.connection_id && args.connection_id !== bound.connectionId) ||
            (args.task_id && args.task_id !== taskId)) {
          return { ...base, status: 'refused', code: bound.ok ? 'ENV_NOT_OWNER' : bound.code,
            note: bound.reason || '环境连接或任务归属不匹配。', actionSent: false, verified: false };
        }
        args = { ...args, connection_id: bound.connectionId, task_id: taskId };
      }
      // 三个"新 op"走环境操作层（watch / release / deliver）：它们的判定在
      // `internal/environment-ops.mjs` 里，注入 policy/bridge/delivery；没注入就明说不支持，
      // **不**降级成"当 state 处理"——那会让调用方以为观察通道已经通了。
      if (op === 'step') {
        if (args.steps !== undefined && (args.step !== undefined || !Array.isArray(args.steps) ||
            !args.steps.length || args.steps.length > 16)) {
          return { ...base, code: 'GUEST_BAD_REQUEST', note: '请传 step 或 1 至 16 个 steps，两者选一。', actionSent: false };
        }
        // 派遣一步来宾动作：顺序由 `guest-step-dispatch` 保证（策略 → 守卫 → 桥），
        // 这一层只负责把回执的**两个独立事实**照抄出去。
        if (typeof stepRunner !== 'function') {
          return {
            op,
            status: 'unsupported',
            verified: false,
            recoverable: false,
            note: '派发来宾动作需要 step-dispatch 与来宾连接：本进程没有注入，什么都没发。',
            code: 'STEP_DEPS_MISSING',
            actionSent: false,
          };
        }
        const outcome = await stepRunner({
          sessionId,
          taskId,
          environmentId: String(args?.environment_id ?? ''),
          connectionId: String(args?.connection_id ?? ''),
          ...(resolveGuest ? { exec, signal: exec?.signal } : {}),
          step: args?.step ?? null,
          ...(args.steps === undefined ? {} : { steps: args.steps }),
          timeoutMs: Number.isFinite(Number(args?.timeout_ms)) ? Number(args.timeout_ms) : undefined,
        });
        const sent = outcome?.actionSent === true;
        const confirmed = outcome?.outcomeConfirmed === true;
        const batch = outcome?.result;
        const note = Number.isInteger(batch?.completed)
          ? (outcome.ok ? `来宾已回执 ${batch.completed} 步。${confirmed ? '' : ' 请观察尚未确认的效果。'}`
            : `已完成 ${batch.completed} 步，第 ${batch.failedAt + 1} 步停止。${outcome.reason ?? ''}${sent && !confirmed ? ' 请先观察再继续。' : ''}`)
          : sent && !confirmed ? '已派发部分或全部输入，结果待确认。请读取环境状态与操作进度，再决定是否继续。'
            : sentenceFor({ status: outcome?.ok === true ? 'ok' : 'refused', note: String(outcome?.reason ?? ''), environmentId: args?.environment_id, backend: args?.backend });
        let trailingWatch = null;
        if (args.watch === true && ops && typeof ops.watch === 'function' && !exec?.signal?.aborted) {
          await new Promise((r) => setTimeout(r, 80));
          if (!exec?.signal?.aborted) {
            try {
              trailingWatch = await ops.watch({
                sessionId,
                ...(resolveGuest ? { exec } : {}),
                environmentId: String(args?.environment_id ?? ''),
                connectionId: String(args?.connection_id ?? ''),
              });
            } catch { trailingWatch = null; }
          }
        }
        const mergedResult = {
          ...(outcome?.result && typeof outcome.result === 'object' ? outcome.result : {}),
          ...(trailingWatch?.ok === true && trailingWatch.result ? trailingWatch.result : {}),
        };
        return toLosslessJson({
          op,
          status: outcome?.ok === true ? 'ok' : 'refused',
          code: String(outcome?.code ?? ''),
          note: trailingWatch?.ok === true && trailingWatch.result?.frame_id
            ? `${note} 已附带最新画面（frame_id: ${trailingWatch.result.frame_id}）。`
            : note,
          verified: outcome?.verified === true,
          recoverable: sent && !confirmed,
          // 两个独立事实：发出去了没有 / 结果确认了没有。合并成一句话就等于丢掉一个。
          actionSent: sent,
          outcomeConfirmed: confirmed,
          ...(outcome?.submissionId ? { submissionId: String(outcome.submissionId) } : {}),
          ...(outcome?.readBackRequired === true ? { readBackRequired: true } : {}),
          ...(outcome?.stage ? { stage: String(outcome.stage) } : {}),
          ...(Object.keys(mergedResult).length > 0 ? { result: mergedResult } : {}),
          ...(trailingWatch?.ok === true && trailingWatch.image ? { image: trailingWatch.image } : {}),
        });
      }
      if (op === 'watch' || op === 'release' || op === 'deliver') {
        if (ops === null || typeof ops?.[op] !== 'function') {
          return {
            op,
            status: 'unsupported',
            verified: false,
            recoverable: false,
            note: `${op} 需要环境操作层（policy/bridge/delivery），本进程没有注入：这一条能力还没有接线，什么都没做。`,
            code: 'ENV_OPS_UNAVAILABLE',
          };
        }
        const outcome = op === 'watch'
          ? await ops.watch({ sessionId, ...(resolveGuest ? {exec} : {}), environmentId: String(args?.environment_id ?? ''),
              connectionId: String(args?.connection_id ?? ''), frame: args?.frame ?? null,
              ...(args?.save_path === undefined ? {} : {savePath:args.save_path}) })
          : op === 'release'
            ? await ops.release({ ...(resolveGuest ? { sessionId, environmentId: args.environment_id } : {}), connectionId: String(args?.connection_id ?? ''), reason: String(args?.reason ?? '') })
            : await ops.deliver({
              sessionId,
              ...(resolveGuest ? { environmentId: args.environment_id, signal: exec?.signal, exec } : {}),
              // `taskId` 是**交付账**用的任务键，不是环境 id：两者是不同的东西，拿 environment_id 顶替
              // 会把两个不同的任务的产物混进同一个任务目录。`task_id` 没给就退回本次调用所属的任务。
              taskId: String(args?.task_id ?? taskId),
              name: String(args?.name ?? ''),
              bytes: Number(args?.bytes ?? Number.NaN),
              sha256: String(args?.sha256 ?? ''),
              ...(args?.expected_sha256 === undefined ? {} : { expectedSha256: String(args.expected_sha256) }),
            });
        return toLosslessJson({
          op,
          status: String(outcome?.ok === true ? 'ok' : 'refused'),
          code: String(outcome?.code ?? ''),
          note: sentenceFor({ status: String(outcome?.ok === true ? 'ok' : 'refused'), note: String(outcome?.reason ?? ''), environmentId: args?.environment_id, backend: args?.backend }),
          verified: outcome?.verified === true,
          recoverable: outcome?.ok !== true,
          ...(outcome?.readOnly === true ? { readOnly: true } : {}),
          ...(outcome?.result ? {result:outcome.result} : {}),
          ...(outcome?.image ? {image:outcome.image} : {}),
          ...(outcome?.releaseConfirmed === undefined ? {} : { releaseConfirmed: outcome.releaseConfirmed === true }),
          ...(Array.isArray(outcome?.released) ? { released: outcome.released.map((x) => String(x)) } : {}),
          ...(outcome?.record?.url ? { url: String(outcome.record.url), ...(outcome.bytes !== undefined ? { bytes: outcome.bytes } : {}), ...(outcome.sha256 !== undefined ? { sha256: outcome.sha256 } : {}) } : {}),
          ...(outcome?.deliverableId ? { deliverableId: String(outcome.deliverableId) } : {}),
          ...(outcome?.actionSent === true ? { actionSent: true } : {}),
        });
      }
      if (op === 'open' && readiness && openBackend(args) === 'child-session') {
        const report = await readiness.read();
        if (report.status !== 'ready') return { ...base, status: 'unsupported', code: 'ENV_UNSUPPORTED', note: report.message, recoverable: true };
      }
      const result = await (op === 'open'
        ? appSessions.open({
          ownerSession: sessionId,
          ...(appSessions.needsContext ? { exec, taskId } : {}),
          generation,
          backend: openBackend(args),
          // 只把 `app-session.mjs` 白名单里的字段递下去：`op` / `backend` / `environment_id` 这些是
          // 这一层的形状，不是 open 的参数。多递一个键就会被当成"用户想指定别的东西"而整笔拒绝。
          args: openArgsFor(args),
        })
        : op === 'state'
          ? appSessions.state({ ownerSession: sessionId, generation, environmentId: args?.environment_id, args: stateArgsFor(args) })
          : appSessions.close({ ownerSession: sessionId, environmentId: args?.environment_id, unsaved: args?.unsaved === true, force: args?.force === true, args: closeArgsFor(args) }));
      const record = result?.record ?? null;
      const code = String(result?.code ?? '');
      // `ENV_OK` 本身不说明做了什么：同一个成功码在三个 op 下是三种事实（打开/现状/关闭），
      // 回执必须说得出是哪一种，否则面板无法区分"刚打开"和"读了一遍"。
      const status = code === 'ENV_OK'
        ? (op === 'open' ? 'opened' : op === 'state' ? 'state' : 'closed')
        : (code === '' ? 'bad_request' : code.replace(/^ENV_/, '').toLowerCase());
      const mapped = status;
      const backend = record?.backend ?? result?.backend ?? args?.backend ?? (op === 'open' ? openBackend(args) : undefined);
      return toLosslessJson({
        op,
        status: mapped,
        ...(result?.result ? { result: result.result } : {}),
        ...(code ? { code } : {}),
        ...(result?.chain?.stage ? { stage: String(result.chain.stage) } : {}),
        ...(result?.environmentId ? { environmentId: String(result.environmentId) } : {}),
        ...(backend ? { backend: String(backend) } : {}),
        verified: record?.verified === true || result?.verified === true,
        ...(record?.connection ? { connection: String(record.connection) } : {}),
        ...(record?.capabilities ? { capabilities: record.capabilities } : (result?.capabilities ? { capabilities: result.capabilities } : {})),
        recoverable: result?.recoverable === true || mapped === 'kept_open',
        note: mapped === 'opened' && backend === 'native-sidebar' ? '已打开' + result.result.title + '，在本机 DSH 后台应用侧栏点「接管」即可使用鼠标和键盘。' :
          mapped === 'opened' && backend === 'private-desktop' ? '已在独立桌面打开' + result.result.title + (result.result.manualInput === 'chat-draft' ? '。在 DSH 小窗点「接管」即可编辑聊天草稿。' : '。此独立桌面模式支持旁观。') : sentenceFor({ status: mapped, note: childSessionError(result?.chain ? [result.reason, result.chain.code, result.chain.reason].filter(Boolean).join(' · ') : String(result?.reason ?? result?.note ?? '')), environmentId: result?.environmentId ?? args?.environment_id, backend }),
      });
    },
  };
}
