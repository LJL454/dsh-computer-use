/**
 * 子会话能力探针（契约第 4.2 节，owner: session-probe）。
 *
 * 这一层**不提供**子会话执行能力，只把"这台机器到底有没有子会话能力"从一句断言变成一份
 * 可核对的证据，并把"为什么这个后端仍然不可用"写成能被 `internal/environment-binding.mjs`
 * 消费的形状（`{backend, verified, reason, requires, evidence}`）。
 *
 * 硬事实（本阶段不改）：
 *   - 来宾执行器不存在——没有子会话代理、没有本机 IPC 握手、没有 RunEx 注入；
 *   - 因此 `backend().verified` **恒为 false**，即使探针报告说"本机支持子会话"也不变。
 *     `environment-binding.open()` 只有在调用方传 `verified:true` 时才继续，这条能力不存在
 *     时它就是不存在，探针只负责说明差在哪。
 *
 * 探针本体是 `native/session-probe`（只读 C# 控制台，输出一个 JSON）。这一层只做四件事：
 * 跑、解析、缓存（TTL）、解释。外部效果全部注入：`runProbe` 由调用方给，测试用假实现。
 *
 *   const probe = createChildSessionProbe({ runProbe: createNativeProbeRunner() });
 *   await probe.read({ force: true });   // → { ok, code:'PROBE_OK'|…, report, reason, at, cached }
 *   probe.backend();                      // → { backend:'child-session', verified:false, … }
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 本后端在所有输出里用的名字。 */
export const PROBE_BACKEND = 'child-session';

/** 四种结论码。`PROBE_OK` 只表示"探针跑通并给出可解析的报告"，不表示"这个后端可用"。 */
export const PROBE_CODES = Object.freeze(['PROBE_OK', 'PROBE_UNAVAILABLE', 'PROBE_FAILED', 'PROBE_NOT_BUILT']);

/**
 * 从"探针跑了"到"这个后端能开"之间还差什么。
 *
 * 与 `internal/environment-binding.mjs` 里私有的 `BACKEND_REQUIREMENTS['child-session']` 同义
 * （那份表没导出，也不归本模块改）。第一条正是探针负责产出的那份记录。
 */
export const CHILD_SESSION_REQUIRES = Object.freeze([
  '目标机记录 Windows 构建与 SKU、账号与登录方式、Child Sessions 启用状态、远程桌面策略与允许的安装权限（native/session-probe 的 JSON 就是这份记录）',
  '用 WTSEnableChildSessions 在有权者的安装期启用子会话，并在父交互会话里用 WTSGetChildSessionId 确认实际子会话 id；该 id 由宿主注入 environment-binding，用户参数不能指定',
  '来宾连接辅助程序与代理握手通过：本机 IPC 校验对端 PID、实际会话与已安装二进制的关系，失配时不接收写任务',
  '目标应用在该子会话内可捕获、可输入，且保存产物能被宿主取回并校验摘要',
]);

const DEFAULT_TTL_MS = 60_000;

const isoOf = (ms) => (Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null);

const nonEmpty = (value, fallback = '') => {
  if (value === undefined || value === null) return fallback;
  const str = String(value).trim();
  return str === '' ? fallback : str;
};

const clip = (value, limit = 400) => {
  const str = String(value ?? '');
  return str.length <= limit ? str : `${str.slice(0, limit)}…`;
};

/**
 * 解析探针报告。
 *
 * 只认 `schema === 1`：不认识的报告不能被当成结论，否则"字段变了"会被读成"能力有了"。
 * 字符串先 JSON.parse，解析失败就是 `PROBE_FAILED`（跑了但输出不是合法 JSON）。
 */
function parseReport(source) {
  if (source === undefined || source === null) return { ok: false, reason: '探针没有输出任何内容（stdout 为空）' };
  if (typeof source === 'object' && !Array.isArray(source)) {
    if (source.schema !== 1) {
      return { ok: false, reason: `探针报告的 schema 不是 1（实际 ${JSON.stringify(source.schema)}），拒绝把不认识的报告当成能力结论` };
    }
    return { ok: true, report: source };
  }
  const body = typeof source === 'string' ? source : String(source);
  if (body.trim() === '') return { ok: false, reason: '探针输出为空字符串，没有 JSON' };
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return { ok: false, reason: `探针输出不是合法 JSON（${error.message}）：${clip(body.trim(), 200)}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: `探针输出的 JSON 顶层不是对象（实际 ${Array.isArray(parsed) ? 'array' : typeof parsed}）` };
  }
  if (parsed.schema !== 1) {
    return { ok: false, reason: `探针报告的 schema 不是 1（实际 ${JSON.stringify(parsed.schema)}），拒绝把不认识的报告当成能力结论` };
  }
  return { ok: true, report: parsed };
}

/**
 * 把 `runProbe` 的返回归一化成四种码之一。
 *
 * `runProbe` 允许三种形态：
 *   1. `{ ok:true, report }` / `{ ok:true, stdout }` —— 跑了；
 *   2. `{ ok:false, code, reason }` —— 没跑成，`code` 优先（`PROBE_NOT_BUILT` / `ENOENT` /
 *      `PROBE_UNAVAILABLE` / 其他 → `PROBE_FAILED`）；
 *   3. 直接抛错 —— `code === 'ENOENT'` 记 `PROBE_NOT_BUILT`（产物缺失），其余记 `PROBE_FAILED`。
 */
function normalizeRun(raw, atMs) {
  const at = isoOf(atMs);
  const failed = (code, reason) => ({ ok: false, code, report: null, reason: nonEmpty(reason, '探针没有给出原因'), at, cached: false });

  if (raw === undefined || raw === null) return failed('PROBE_FAILED', 'runProbe 没有返回任何结果（既没有 code 也没有 stdout）');
  if (typeof raw === 'string') {
    const parsed = parseReport(raw);
    return parsed.ok
      ? { ok: true, code: 'PROBE_OK', report: parsed.report, reason: '探针跑通并给出可解析的报告', at, cached: false }
      : failed('PROBE_FAILED', parsed.reason);
  }
  if (typeof raw !== 'object') return failed('PROBE_FAILED', `runProbe 返回了无法解释的 ${typeof raw}`);

  if (raw.ok === false) {
    const code = nonEmpty(raw.code, '');
    if (code === 'PROBE_NOT_BUILT' || code === 'ENOENT') {
      return failed('PROBE_NOT_BUILT', nonEmpty(raw.reason, '构建产物缺失：native/session-probe/build/session-probe.exe 不存在（先跑 node native/session-probe/build.mjs）'));
    }
    if (code === 'PROBE_UNAVAILABLE') {
      return failed('PROBE_UNAVAILABLE', nonEmpty(raw.reason, '本机没有可用的子会话探针（没有注入 runProbe，或平台不是 Windows）'));
    }
    return failed('PROBE_FAILED', nonEmpty(raw.reason, `探针执行失败，但没有说明原因（code=${code === '' ? '未给' : code}）`));
  }

  if (raw.exitCode !== undefined && raw.exitCode !== null && Number(raw.exitCode) !== 0) {
    const stderr = nonEmpty(raw.stderr, '');
    return failed('PROBE_FAILED', `探针退出码 ${raw.exitCode}${stderr === '' ? '' : `，stderr：${clip(stderr, 300)}`}`);
  }

  const source = raw.report ?? raw.json ?? raw.stdout;
  const parsed = parseReport(source);
  if (!parsed.ok) return failed('PROBE_FAILED', parsed.reason);
  return { ok: true, code: 'PROBE_OK', report: parsed.report, reason: '探针跑通并给出可解析的报告', at, cached: false };
}

/** 从报告里挑事实，供 `backend().reason` 引用；报告缺失时返回 null。 */
function factsOf(report) {
  if (report === null || typeof report !== 'object') return null;
  const windows = report.windows !== null && typeof report.windows === 'object' ? report.windows : {};
  const childSessions = report.childSessions !== null && typeof report.childSessions === 'object' ? report.childSessions : {};
  const activeId = Number(childSessions.activeChildSessionId);
  return {
    build: Number.isFinite(Number(windows.build)) ? Number(windows.build) : null,
    productName: nonEmpty(windows.productName, ''),
    sku: Number.isFinite(Number(windows.sku)) ? Number(windows.sku) : null,
    registryConfigured: childSessions.registryConfigured === true,
    supportedByBuild: childSessions.supportedByBuild === true,
    wtsAvailable: childSessions.wtsGetChildSessionIdAvailable === true,
    activeChildSessionId: Number.isInteger(activeId) && activeId > 0 ? activeId : null,
    error: nonEmpty(childSessions.error, ''),
  };
}

/**
 * `backend().reason`：必须引用探针证据，不能只是一句"没有辅助程序"。
 *
 * 结论都是 `verified:false`，区别只在"差在哪一步"：没有报告 / 探针没构建 / 探针失败 /
 * 导出不可用 / 导出可用但取不到子会话 id / 系统看起来能开但来宾执行器仍然不存在。
 */
function reasonOf(last) {
  const missing = '来宾执行器与代理握手在本阶段不存在，所以这个后端仍然不可用';

  if (last === null) {
    return `没有探针报告：${missing}；read() 还没跑过，这次也没有任何机器证据（先调用 read() 取 native/session-probe 的输出）`;
  }
  if (last.code === 'PROBE_UNAVAILABLE') {
    return `探针不可用（${last.reason}）：没有能力证据；${missing}`;
  }
  if (last.code === 'PROBE_NOT_BUILT') {
    return `探针未构建（${last.reason}）：本机子会话能力未经核对；${missing}`;
  }
  if (last.code === 'PROBE_FAILED') {
    return `探针执行失败（${last.reason}）：结论不能成立；${missing}`;
  }

  const facts = factsOf(last.report);
  if (facts === null) return `探针报告不可读（PROBE_OK 但没有 report）：${missing}`;

  const machine = `build=${facts.build === null ? '未知' : facts.build}${facts.productName === '' ? '' : `、${facts.productName}`}、registryConfigured=${facts.registryConfigured}、supportedByBuild=${facts.supportedByBuild}`;

  if (!facts.wtsAvailable) {
    return `探针证据：WTSGetChildSessionId 不可用（${facts.error === '' ? '探针未给出原因' : facts.error}），${machine}；取不到子会话 id，${missing}`;
  }
  if (facts.activeChildSessionId === null) {
    return `探针证据：WTSGetChildSessionId 导出可用但取不到子会话 id（${facts.error === '' ? '探针未给出原因' : facts.error}），${machine}；没有可信的来宾会话 id，${missing}`;
  }
  return `探针证据：本机看起来具备子会话能力（活动子会话 id=${facts.activeChildSessionId}，${machine}），但${missing}；探针说"能"不等于这个后端已经验证`;
}

/** `backend().evidence[]`：探针原文 + 缺什么，逐条带来源。 */
function evidenceOf(last) {
  const items = [];
  const push = (value) => {
    if (items.length >= 24) return;
    const line = nonEmpty(value, '');
    if (line !== '') items.push(clip(line));
  };

  if (last === null) {
    push('还没有探针报告：read() 未运行过，本层没有能力证据');
  } else {
    push(`探针状态：${last.code}${last.at === null ? '' : `（at=${last.at}${last.cached ? '，来自缓存' : ''}）`}`);
    if (last.code !== 'PROBE_OK') push(`探针原因：${last.reason}`);
    const report = last.report;
    if (report !== null && typeof report === 'object') {
      for (const line of Array.isArray(report.evidence) ? report.evidence : []) push(line);
      for (const line of Array.isArray(report.limits) ? report.limits : []) push(`未验证：${line}`);
    }
  }

  push('没有来宾执行器：native/ 里只有只读探针，没有子会话代理、没有本机 IPC 握手、没有 RunEx 注入');
  push('environment-binding.open() 只有在调用方传入 verified:true 时才继续；本模块永不提供该标记');
  return items;
}

/**
 * 探针客户端。
 *
 * @param {object} options
 * @param {Function} options.runProbe 执行 `native/session-probe` 并交出 JSON；不传则 `read()` 恒 `PROBE_UNAVAILABLE`。
 * @param {Function} [options.now] 时钟，测试注入。
 * @param {number} [options.ttlMs] 缓存寿命，默认 60s；`0` 表示不缓存。
 * @param {string} [options.platform] 平台判断，默认 `process.platform`；探针是 Windows 程序。
 */
export function createChildSessionProbe({ runProbe, now = Date.now, ttlMs = DEFAULT_TTL_MS, platform = process.platform } = {}) {
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
  const clock = typeof now === 'function' ? now : Date.now;
  const readsWithRunner = typeof runProbe === 'function' ? runProbe : null;

  /** 最近一次归一化结果（含失败），用于缓存与 `backend()` 的同步解释。 */
  let last = null;
  let lastAtMs = 0;
  let inFlight = null;
  let clearEpoch = 0;
  let runnerCalls = 0;
  let hits = 0;
  let misses = 0;
  let runs = 0;

  const cachedAge = (atMs) => Math.max(0, Number(clock()) - Number(atMs));

  /**
   * 跑一次并缓存；TTL 内直接回缓存（`cached:true`），`force` 绕过。
   * 非强制并发读复用同一条在途探针，避免同时起多个子进程。
   *
   * 失败也缓存：产物缺失或探针崩了，没必要每次读状态都再起一个进程；
   * 真要重试就 `read({ force:true })`。
   */
  async function read({ force = false } = {}) {
    const nowMs = Number(clock());
    if (last !== null && force !== true && ttl > 0 && cachedAge(lastAtMs) < ttl) {
      hits += 1;
      return { ...last, cached: true };
    }
    if (force !== true && inFlight !== null) {
      hits += 1;
      const shared = await inFlight;
      return { ...shared, cached: true };
    }

    misses += 1;
    const epoch = clearEpoch;
    const task = (async () => {
      let next;
      if (platform !== 'win32') {
        next = normalizeRun({
          ok: false,
          code: 'PROBE_UNAVAILABLE',
          reason: `子会话探针是 Windows 程序，当前平台是 ${String(platform)}：本机没有可跑的 session-probe.exe`,
        }, nowMs);
      } else if (readsWithRunner === null) {
        next = normalizeRun({
          ok: false,
          code: 'PROBE_UNAVAILABLE',
          reason: '没有注入 runProbe：宿主没有把"执行 native/session-probe 并解析 JSON"接上，因此没有能力证据',
        }, nowMs);
      } else {
        runnerCalls += 1;
        try {
          const raw = await readsWithRunner();
          next = normalizeRun(raw, Number(clock()));
        } catch (error) {
          const code = error?.code ?? '';
          next = normalizeRun({
            ok: false,
            code: code === 'ENOENT' ? 'PROBE_NOT_BUILT' : 'PROBE_FAILED',
            reason: `探针调用抛错：${error?.message ?? String(error)}`,
          }, Number(clock()));
        }
      }
      runs += 1;
      if (epoch === clearEpoch) {
        last = next;
        lastAtMs = Number(clock());
      }
      return next;
    })();
    if (force !== true) {
      inFlight = task;
    }
    try {
      const done = await task;
      return { ...done, cached: false };
    } finally {
      if (inFlight === task) inFlight = null;
    }
  }

  /**
   * 给 environment-binding / app-session 用的结论。
   *
   * 同步：只解释最近一次 `read()` 的结果，不在这里起进程。`verified` 恒为 `false`。
   * 形状固定为 `{ backend, verified, reason, requires, evidence }`——不加额外字段，
   * 免得消费方要跟着改；探针状态码在 `snapshot()` 里。
   */
  function backend() {
    return {
      backend: PROBE_BACKEND,
      verified: false,
      reason: reasonOf(last),
      requires: [...CHILD_SESSION_REQUIRES],
      evidence: evidenceOf(last),
    };
  }

  /** 丢掉缓存（下次 `read()` 一定重跑）。 */
  function clear() {
    const had = last !== null;
    clearEpoch += 1;
    last = null;
    lastAtMs = 0;
    inFlight = null;
    return { ok: true, cleared: had };
  }

  function snapshot() {
    return {
      backend: PROBE_BACKEND,
      ttlMs: ttl,
      platform: String(platform),
      hasRunner: readsWithRunner !== null,
      cached: last !== null,
      at: last === null ? null : last.at,
      ageMs: last === null ? null : cachedAge(lastAtMs),
      code: last === null ? null : last.code,
      ok: last === null ? null : last.ok,
      reason: last === null ? null : last.reason,
      counts: { runs, hits, misses, runnerCalls },
      verified: false,
      probe: last === null ? null : { code: last.code, at: last.at, cached: last.cached === true },
    };
  }

  return { read, backend, clear, snapshot };
}

/**
 * 默认的 `runProbe`：跑 `native/session-probe/build/session-probe.exe` 并回 stdout。
 *
 * 三种结果直接对应本模块的码：找不到 exe → `PROBE_NOT_BUILT`；退出码非 0 → `PROBE_FAILED`；
 * 正常 → `{ ok:true, stdout }`（JSON 解析留在 `read()` 里做，失败就是 `PROBE_FAILED`）。
 */
export function createNativeProbeRunner({ exePath, executable, timeoutMs = 20_000 } = {}) {
  const target = exePath ?? executable ?? resolveProbeExecutable();
  return function runProbe() {
    return new Promise((resolve) => {
      execFile(
        target,
        [],
        { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            if (error.code === 'ENOENT') {
              resolve({ ok: false, code: 'PROBE_NOT_BUILT', reason: `执行 ${target} 失败：${error.message}` });
              return;
            }
            if (typeof error.code === 'number') {
              resolve({
                ok: false,
                code: 'PROBE_FAILED',
                reason: `探针退出码 ${error.code}`,
                stdout: stdout ?? '',
                stderr: stderr ?? '',
                exitCode: error.code,
              });
              return;
            }
            resolve({
              ok: false,
              code: 'PROBE_FAILED',
              reason: `执行 ${target} 失败：${error.message}`,
              stdout: stdout ?? '',
              stderr: stderr ?? '',
            });
            return;
          }
          resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' });
        },
      );
    });
  };
}

/** `native/session-probe/build/session-probe.exe` 的绝对路径（不检查是否存在）。 */
export function resolveProbeExecutable() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, '..', 'native', 'session-probe', 'build', 'session-probe.exe');
}
