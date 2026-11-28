/**
 * 父桌面状态探针的 JS 客户端（契约 14.2，owner: parent-state）。
 *
 * 这一层只做三件事：问 helper 在不在、把进程跑起来收那一个 JSON、把读数翻成码。
 * 判定层（锁屏该不该写、注销该不该停）在 `internal/environment-policy.mjs` 的 `decide()` 里，
 * 本模块**不重复判定**：`facts()` 只把契约 14.1 那一个 JSON 映射成 `decide()` 要的形状。
 *
 * 四个刻意的取舍：
 *
 *   · **helper 缺失是一个码，不是一个异常**：`PARENT_HELPER_MISSING` 带期望路径与"先跑 build.mjs"，
 *     并且**不起进程**（`stat` 都不成的时候去 spawn 只会得到 ENOENT 噪音）。缺失时不猜任何默认值：
 *     `report` 是 `null`，`facts()` 会映射出 `locked:null`（不是 `false`）。
 *   · **输出不合法就不是读数**：stdout 解不出 JSON、字段缺失/类型不对、退出码非 0、超时——
 *     一律 `PARENT_PROBE_FAILED` 并带原文片段（`snippet`）。宁可报失败，也不把"看起来像 active"
 *     当没锁。
 *   · **合法但不可判定的读数也不冒充 `PARENT_OK`**：`sessionState:'unknown'`、或
 *     `lockedKnown:false`（输入桌面打不开、SessionFlags 也不可用）时回 `PARENT_PROBE_FAILED`，
 *     理由里写清"读数合法但状态不可判定"。`locked:false` 在这个组合里只是占位，
 *     调用方因此不会被诱导去写。
 *   · **失败不进 TTL 缓存**：缓存只存成功读数（`report !== null`）。helper 缺失、坏输出、
 *     超时都立刻重试能看见——把一次坏输出在 5 秒内反复回放等于把故障藏起来。
 *
 * 码表（封闭）：
 *   `PARENT_OK`             父桌面活着、没锁（`locked:false` 且 `sessionState` 是 active/connected）
 *   `PARENT_LOCKED`         父桌面锁屏（输入桌面是 Winlogon 系，或 SessionFlags 兜底判出）
 *   `PARENT_LOGGED_OFF`     父会话已注销（会话管理器里查不到这个会话 / WinStation 处于 WTSIdle）
 *   `PARENT_DISCONNECTED`   会话还在但客户端断开（WTSDisconnected）——按"中断"处理，**不是**注销
 *   `PARENT_HELPER_MISSING` helper 不在磁盘上/读不了；本次没有起进程
 *   `PARENT_PROBE_FAILED`   helper 跑挂了、输出不合法、超时，或者读数合法但状态不可判定
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';

/** 本模块自己产出的码（封闭枚举）。 */
export const PARENT_CODES = Object.freeze([
  'PARENT_OK',
  'PARENT_LOCKED',
  'PARENT_LOGGED_OFF',
  'PARENT_DISCONNECTED',
  'PARENT_HELPER_MISSING',
  'PARENT_PROBE_FAILED',
]);

/** 契约 14.1 的 `sessionState` 词表（封闭）。 */
export const PARENT_STATES = Object.freeze(['active', 'connected', 'disconnected', 'loggedoff', 'locked', 'unknown']);

/** 父桌面状态读数的默认可用期（毫秒）：TTL 5 秒（契约 14.2）。 */
export const DEFAULT_TTL_MS = 5000;

/** 一次探针的默认超时：本机只读调用，8 秒已经非常宽。 */
export const DEFAULT_TIMEOUT_MS = 8000;

/** stdout/stderr 各自最多留这么多字符（helper 只回一行 JSON）。 */
const OUTPUT_CAP = 64 * 1024;

/** 原文片段长度。 */
const SNIPPET_CAP = 400;

/**
 * helper 的绝对路径（不检查是否存在）。
 * @returns `native/parent-state/build/parent-state.exe` 的绝对路径。
 */
export function resolveParentStateExecutable() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, '..', 'native', 'parent-state', 'build', 'parent-state.exe');
}

/** 一段能看懂的原文片段（单行、截断）。 */
function snippetOf(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat === '') return '';
  return flat.length <= SNIPPET_CAP ? flat : `${flat.slice(0, SNIPPET_CAP)}…`;
}

/**
 * 从 helper 的 stdout 里取出那一个 JSON。
 *
 * 正常是"整段 trim 之后是一个 JSON"；退一步再从最后一行以 `{` 开头的行里取，免得 helper 前面
 * 的一句废话毁掉整次调用。取不到回 null（调用方报 `PARENT_PROBE_FAILED`）。
 * @param text - helper 的 stdout 原文。
 * @returns 解析出的对象，或 null。
 */
export function parseParentReport(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // 落到"最后一行"策略。
  }
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index].trim());
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // 继续往上翻。
    }
  }
  return null;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 校验契约 14.1 的读数。
 *
 * 只查"这个 JSON 能不能当读数用"：字段在不在、类型对不对、`sessionState` 是不是词表里的词。
 * 未知的额外字段一律放过（探针自己会加 `integrityLevel`、`lockedKnown` 这类诊断字段）。
 * @param parsed - 解析出的对象。
 * @returns 违规清单（空数组 = 合规）。
 */
export function validateParentReport(parsed) {
  const problems = [];
  if (!isObject(parsed)) return ['不是一个 JSON 对象'];
  if (parsed.schema !== 1) problems.push(`schema 必须是 1（收到 ${JSON.stringify(parsed.schema)}）`);
  if (typeof parsed.at !== 'string' || !Number.isFinite(Date.parse(parsed.at))) {
    problems.push(`at 必须是可解析的 ISO 字符串（收到 ${JSON.stringify(parsed.at)}）`);
  }
  if (!Number.isInteger(parsed.sessionId)) problems.push(`sessionId 必须是整数（收到 ${JSON.stringify(parsed.sessionId)}）`);
  if (typeof parsed.desktopName !== 'string') problems.push(`desktopName 必须是字符串（收到 ${JSON.stringify(parsed.desktopName)}）`);
  if (!isObject(parsed.inputDesktop)) {
    problems.push('inputDesktop 必须是对象');
  } else {
    if (typeof parsed.inputDesktop.opened !== 'boolean') problems.push(`inputDesktop.opened 必须是布尔（收到 ${JSON.stringify(parsed.inputDesktop.opened)}）`);
    if (typeof parsed.inputDesktop.name !== 'string') problems.push(`inputDesktop.name 必须是字符串（收到 ${JSON.stringify(parsed.inputDesktop.name)}）`);
    if (typeof parsed.inputDesktop.writable !== 'boolean') problems.push(`inputDesktop.writable 必须是布尔（收到 ${JSON.stringify(parsed.inputDesktop.writable)}）`);
  }
  if (!PARENT_STATES.includes(parsed.sessionState)) {
    problems.push(`sessionState 必须是 ${PARENT_STATES.join('|')} 之一（收到 ${JSON.stringify(parsed.sessionState)}）`);
  }
  if (typeof parsed.locked !== 'boolean') problems.push(`locked 必须是布尔（收到 ${JSON.stringify(parsed.locked)}）`);
  if (typeof parsed.sessionEnded !== 'boolean') problems.push(`sessionEnded 必须是布尔（收到 ${JSON.stringify(parsed.sessionEnded)}）`);
  if (!Number.isInteger(parsed.consoleSessionId)) problems.push(`consoleSessionId 必须是整数（收到 ${JSON.stringify(parsed.consoleSessionId)}）`);
  if (!Array.isArray(parsed.evidence) || parsed.evidence.some((line) => typeof line !== 'string')) {
    problems.push('evidence 必须是字符串数组');
  }
  if (parsed.limits !== undefined && (!Array.isArray(parsed.limits) || parsed.limits.some((line) => typeof line !== 'string'))) {
    problems.push('limits 存在时必须是字符串数组');
  }
  return problems;
}

/** 起一次 helper 进程，把 stdout/stderr 收齐。只等 close（exit 会丢掉管道里最后一段）。 */
function spawnOnce(spawnFn, file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({ ...value, stdout, stderr, timedOut });
    };

    let child;
    try {
      child = spawnFn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ error, exitCode: null, signal: null });
      return;
    }

    const collect = (target) => (chunk) => {
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (target === 'out') {
        if (stdout.length < OUTPUT_CAP) stdout += text.slice(0, OUTPUT_CAP - stdout.length);
      } else if (stderr.length < OUTPUT_CAP) {
        stderr += text.slice(0, OUTPUT_CAP - stderr.length);
      }
    };
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', collect('out'));
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', collect('err'));

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // 已经退出了。
        }
        finish({ error: null, exitCode: null, signal: null });
      }, timeoutMs);
    }

    if (typeof child.on === 'function') {
      child.on('error', (error) => finish({ error, exitCode: null, signal: null }));
      child.on('close', (exitCode, signal) => finish({ error: null, exitCode: exitCode === undefined ? null : exitCode, signal: signal ?? null }));
    } else {
      finish({ error: new Error('spawn 没有返回可以监听的对象'), exitCode: null, signal: null });
    }
  });
}

/**
 * 读数 → 码。**只做映射**，不重新判定（重判在 environment-policy.decide）。
 *
 * 次序是刻意的：注销 → 断连 → 锁屏 → 活着。断连排在锁屏前面，因为方案把"断连"定为中断；
 * 注销排在最先，因为会话都没了就别再谈桌面锁没锁。
 * @returns `{ ok, code, reason }`
 */
function classify(report) {
  const state = report.sessionState;
  const locked = report.locked === true;
  const ended = report.sessionEnded === true;

  if (ended || state === 'loggedoff') {
    return {
      ok: false,
      code: 'PARENT_LOGGED_OFF',
      reason: `父会话已注销（sessionState=${JSON.stringify(state)}、sessionEnded=${JSON.stringify(report.sessionEnded)}）：`
        + '子会话/来宾随之结束，写入停下并保留任务状态与恢复入口，不假装动作成功了',
    };
  }
  if (state === 'disconnected') {
    return {
      ok: false,
      code: 'PARENT_DISCONNECTED',
      reason: `父会话还在但客户端已断开（sessionState="disconnected"、sessionEnded=${JSON.stringify(report.sessionEnded)}）：`
        + '按"中断"处理，不按注销处理——会话对象还在，恢复连接后可以续做',
    };
  }
  if (locked || state === 'locked') {
    return {
      ok: false,
      code: 'PARENT_LOCKED',
      reason: `父桌面已锁屏（locked=${JSON.stringify(report.locked)}、sessionState=${JSON.stringify(state)}、`
        + `输入桌面=${JSON.stringify(isObject(report.inputDesktop) ? report.inputDesktop.name : null)}）：`
        + '未经"锁屏组合"验收时暂停视觉写入',
    };
  }
  if (state === 'active' || state === 'connected') {
    if (report.lockedKnown === false) {
      return {
        ok: false,
        code: 'PARENT_PROBE_FAILED',
        reason: '读数合法但锁屏状态不可判定（lockedKnown=false）：输入桌面没打开、也没有可用的 SessionFlags 兜底，'
          + 'locked=false 只是占位，不能当成"没锁"',
      };
    }
    if (report.sessionEndedKnown === false) {
      return {
        ok: false,
        code: 'PARENT_PROBE_FAILED',
        reason: '读数合法但注销状态不可判定（sessionEndedKnown=false）：sessionEnded=false 只是占位，不能当成"会话还在"',
      };
    }
    return {
      ok: true,
      code: 'PARENT_OK',
      reason: `父桌面活着、没锁（sessionState=${JSON.stringify(state)}、locked=false、`
        + `输入桌面=${JSON.stringify(isObject(report.inputDesktop) ? report.inputDesktop.name : null)}）`,
    };
  }
  return {
    ok: false,
    code: 'PARENT_PROBE_FAILED',
    reason: `读数合法但状态不可判定（sessionState=${JSON.stringify(state)}）：只有 active/connected/locked/disconnected/loggedoff 能翻成码，`
      + 'unknown 一律按"探针没给出可用读数"处理',
  };
}

/**
 * 造一个父桌面状态客户端。
 *
 * @param options.exe - helper 路径；不给就用 {@link resolveParentStateExecutable}。
 * @param options.spawn - 注入 `child_process.spawn` 形状的函数（测试用）；默认真 spawn。
 * @param options.now - 时钟（毫秒），用于 TTL 与 `ageMs`。
 * @param options.ttlMs - 读数可用期（毫秒），默认 5000；非正数退回默认值。
 * @param options.timeoutMs - 单次进程超时（毫秒），默认 8000。
 */
export function createParentState({ exe, spawn, now = Date.now, ttlMs = DEFAULT_TTL_MS, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const exePath = typeof exe === 'string' && exe.trim() !== '' ? exe : resolveParentStateExecutable();
  const spawnFn = typeof spawn === 'function' ? spawn : nodeSpawn;
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;

  /** 最后一次成功读数：{ result, cachedAtMs }。失败不进这里。 */
  let cache = null;
  let inFlight = null;
  let readCount = 0;
  let spawnCount = 0;
  let lastCode = null;
  let lastReadAtIso = null;

  /**
   * helper 在不在（同步、只读）。不起进程。
   * `code` 只会是 `PARENT_HELPER_PRESENT` / `PARENT_HELPER_MISSING`——它不是 `read()` 的码表，
   * 这里只是在回答"文件在不在"，不回答"父桌面锁没锁"。
   * @returns `{ ok, code, exe, bytes, sha256, reason }`
   */
  function available() {
    let bytes = 0;
    try {
      const stat = statSync(exePath);
      if (!stat.isFile()) throw Object.assign(new Error('不是普通文件'), { code: 'ENOENT' });
      bytes = stat.size;
    } catch (error) {
      const why = error?.code === 'ENOENT' ? '不在磁盘上' : `读不到（${error?.code ?? error?.message}）`;
      return {
        ok: false,
        code: 'PARENT_HELPER_MISSING',
        exe: exePath,
        bytes: 0,
        sha256: null,
        reason: `父桌面状态 helper ${why}：${exePath}；先跑 node native/parent-state/build.mjs`,
      };
    }
    return { ok: true, code: 'PARENT_HELPER_PRESENT', exe: exePath, bytes, sha256: null, reason: '' };
  }

  /** 当前缓存的年龄（毫秒）；没有缓存回 null。 */
  const cacheAgeMs = () => (cache === null ? null : Math.max(0, now() - cache.cachedAtMs));

  /**
   * 读一次父桌面状态。
   *
   * @param request.force - `true` 绕过 TTL 缓存，强制起一次 helper。
   * @returns {Promise<{
   *   ok: boolean, code: string, report: object|null, reason: string, at: string|null, cached: boolean,
   *   ageMs: number|null, probeOk: boolean, exe: string, exitCode: number|null, snippet: string,
   *   violations: string[], ms: number
   * }>}
   */
  async function read({ force = false } = {}) {
    const startedAt = now();

    if (force !== true && cache !== null && cacheAgeMs() < ttl) {
      return { ...cache.result, cached: true, ageMs: cacheAgeMs(), ms: 0 };
    }
    if (force !== true && inFlight !== null) {
      const shared = await inFlight;
      return { ...shared, cached: shared.probeOk === true, ageMs: cacheAgeMs() ?? shared.ageMs };
    }

    const executeRead = async () => {
      readCount += 1;
      const at = new Date(startedAt).toISOString();
      const present = available();
      if (present.ok !== true) {
        lastCode = 'PARENT_HELPER_MISSING';
        lastReadAtIso = at;
        return {
          ok: false,
          code: 'PARENT_HELPER_MISSING',
          report: null,
          reason: present.reason,
          at,
          cached: false,
          ageMs: null,
          probeOk: false,
          exe: exePath,
          exitCode: null,
          snippet: '',
          violations: [],
          ms: Math.max(0, now() - startedAt),
        };
      }

      spawnCount += 1;
      const finished = await spawnOnce(spawnFn, exePath, [], budget);

      const fail = (value) => {
        lastCode = 'PARENT_PROBE_FAILED';
        lastReadAtIso = at;
        return {
          ok: false,
          code: 'PARENT_PROBE_FAILED',
          report: null,
          reason: value.reason,
          at,
          cached: false,
          ageMs: null,
          probeOk: false,
          exe: exePath,
          exitCode: finished.exitCode,
          snippet: value.snippet ?? '',
          violations: value.violations ?? [],
          ms: Math.max(0, now() - startedAt),
        };
      };

      if (finished.error) {
        if (finished.error.code === 'ENOENT') {
          lastCode = 'PARENT_HELPER_MISSING';
          lastReadAtIso = at;
          return {
            ok: false,
            code: 'PARENT_HELPER_MISSING',
            report: null,
            reason: `起不了父桌面状态 helper：${exePath} 不在（ENOENT）；先跑 node native/parent-state/build.mjs`,
            at,
            cached: false,
            ageMs: null,
            probeOk: false,
            exe: exePath,
            exitCode: null,
            snippet: '',
            violations: [],
            ms: Math.max(0, now() - startedAt),
          };
        }
        return fail({ reason: `起父桌面状态 helper 失败：${finished.error.message ?? String(finished.error)}` });
      }
      if (finished.timedOut) {
        return fail({ reason: `父桌面状态 helper 在 ${budget}ms 内没有退出：已请求终止，这一次不当作读数`, snippet: snippetOf(finished.stdout) });
      }

      const parsed = parseParentReport(finished.stdout);
      if (parsed === null) {
        return fail({
          reason: '父桌面状态 helper 的 stdout 不是 JSON（认不出它到底说了什么，所以不当作读数）',
          snippet: snippetOf(`${finished.stdout}${finished.stderr === '' ? '' : ` | stderr: ${finished.stderr}`}`),
        });
      }
      const violations = validateParentReport(parsed);
      if (violations.length > 0) {
        return fail({
          reason: `父桌面状态 helper 的 JSON 不合约（${violations.join('；')}）`,
          snippet: snippetOf(finished.stdout),
          violations,
        });
      }
      if (finished.exitCode !== 0) {
        return fail({
          reason: `父桌面状态 helper 退出码是 ${String(finished.exitCode)}：读数不当作可用（JSON 解析成功也不改写退出码这个事实）`,
          snippet: snippetOf(finished.stdout),
        });
      }

      const verdict = classify(parsed);
      const result = {
        ok: verdict.ok,
        code: verdict.code,
        report: parsed,
        reason: verdict.reason,
        at: typeof parsed.at === 'string' ? parsed.at : at,
        cached: false,
        ageMs: 0,
        probeOk: true,
        exe: exePath,
        exitCode: finished.exitCode,
        snippet: '',
        violations: [],
        ms: Math.max(0, now() - startedAt),
      };
      cache = { result, cachedAtMs: now() };
      lastCode = verdict.code;
      lastReadAtIso = result.at;
      return { ...result };
    };

    const task = executeRead();
    if (force !== true) inFlight = task;
    try {
      return await task;
    } finally {
      if (inFlight === task) inFlight = null;
    }
  }

  /**
   * 契约 14.1 的读数 → `environment-policy.decide({ parent })` 要的形状。
   *
   * **只映射，不重新判定**：`locked`/`sessionEnded` 原样搬过去（没有就 `null`，不是 `false`），
   * `state` 原样搬 `sessionState`，`evidence` 原样搬（拷贝一份，改返回值不会改到 report）。
   * `at` 保持 report 里的 ISO 原文；另给一个 `atMs`（毫秒纪元），
   * 需要 `decide()` 算读数年龄时用 `{ ...facts, at: facts.atMs }`——`decide` 只认数字年龄。
   *
   * @param request.report - `read()` 返回的 `report`；也可以直接传整个回执（会自动取它的 `.report`）。
   * @returns `{ locked: boolean|null, sessionEnded: boolean|null, at: string|null, state: string, evidence: string[], atMs: number|null }`
   */
  function facts({ report } = {}) {
    const outer = isObject(report) ? report : {};
    // 整个回执传进来时取里面的 report；真读数本身没有 report 键，所以这个拆包不会误伤。
    const source = isObject(outer.report) ? outer.report : outer;
    const declaredAt = typeof source.at === 'string' ? source.at : null;
    const parsedAt = declaredAt === null ? NaN : Date.parse(declaredAt);
    // at 只在能被 Date.parse 时保留：`at` 是"这份读数什么时候取的"，认不出来的字符串不是时间戳，
    // 留着它会让人以为拿到了读数时刻。锁屏/注销那两个布尔则一律原样搬，绝不参与判定。
    const at = Number.isFinite(parsedAt) ? declaredAt : null;
    return {
      locked: typeof source.locked === 'boolean' ? source.locked : null,
      sessionEnded: typeof source.sessionEnded === 'boolean' ? source.sessionEnded : null,
      at,
      state: typeof source.sessionState === 'string' ? source.sessionState : 'unknown',
      evidence: Array.isArray(source.evidence) ? source.evidence.filter((line) => typeof line === 'string') : [],
      atMs: Number.isFinite(parsedAt) ? parsedAt : null,
    };
  }

  /**
   * 现状（不读、不起进程）。
   * @returns `{ exe, present, ttlMs, timeoutMs, cached, cachedAt, cacheAgeMs, lastCode, lastReadAt, readCount, spawnCount, report }`
   */
  function snapshot() {
    const present = available();
    return {
      exe: exePath,
      present: present.ok === true,
      bytes: present.bytes,
      ttlMs: ttl,
      timeoutMs: budget,
      cached: cache !== null && cacheAgeMs() < ttl,
      cachedAt: cache === null ? null : cache.result.at,
      cacheAgeMs: cacheAgeMs(),
      lastCode,
      lastReadAt: lastReadAtIso,
      readCount,
      spawnCount,
      report: cache === null ? null : cache.result.report,
    };
  }

  return { read, facts, snapshot, available };
}
