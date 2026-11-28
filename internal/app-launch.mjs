import { APP_OPEN_TIMEOUT_MS } from './child-session-provisioner.mjs';

/**
 * Launching a GUI application from inside a DSH session.
 *
 * The root cause this module exists for: the agent runtime exports
 * `ELECTRON_RUN_AS_NODE=1` into every command it runs. Electron treats that variable
 * as "act as a plain Node interpreter", so any Electron application started from the
 * session — a chat client, an editor, the DSH desktop app itself — starts, finds no window to
 * show, and exits 0 without ever reaching its GUI. Double-clicking the same icon works
 * because explorer.exe is the parent there and its environment is clean.
 *
 * So the fix is not "run it differently", it is "hand it a clean environment": spawn the
 * target with the Electron/Node-injection variables removed. This module does that and
 * then answers the only question that matters — did a window actually appear, and whose
 * is it (single-instance apps hand off to a sibling process).
 */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareNativeExecutable } from './native-runtime.mjs';
const NATIVE_INSPECTOR = fileURLToPath(new URL('../backend/dsh-worker.exe', import.meta.url));
import { existsSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';

/**
 * Variables the agent runtime (or a Node/Electron parent) may carry that change how an
 * Electron binary behaves. Removing them is what makes the launcher work.
 *
 * `ELECTRON_RUN_AS_NODE`  — the one that causes the reported failure.
 * `ELECTRON_NO_ASAR`      — app launches but its bundled asar entries are unreadable.
 * `ELECTRON_NO_ATTACH_CONSOLE` / `ELECTRON_FORCE_WINDOW_MENU_BAR` — GUI-shape overrides.
 * `NODE_OPTIONS`          — Electron's main process honours a subset of it; a stray
 *                           `--require`/`--inspect` changes startup or breaks it.
 * `NODE_REPL_EXTERNAL_MODULE` — same class: a Node-side injection point.
 */
export const ELECTRON_SENSITIVE_VARS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_FORCE_WINDOW_MENU_BAR',
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
];

/** Suffixes Windows treats as "let the shell decide" rather than "execute this binary". */
const SHELL_KINDS = new Set(['.lnk', '.url', '.pdf', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.txt', '.md', '.png', '.jpg', '.jpeg', '.mp4', '.mkv']);

/**
 * Copy `source` without the sensitive variables.
 *
 * Windows environment names are case-insensitive, so the match is too — a session that
 * exports `electron_run_as_node` must be cleaned just the same.
 *
 * @param {Record<string, string|undefined>} source environment to copy
 * @param {string[]} extra additional names to remove
 * @returns {{ env: Record<string, string>, stripped: string[] }}
 */
export function sanitizeEnv(source, extra = []) {
  const env = {};
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value === undefined) continue;
    env[key] = String(value);
  }
  const wanted = new Set([...ELECTRON_SENSITIVE_VARS, ...extra].map((name) => name.toUpperCase()));
  const stripped = [];
  for (const key of Object.keys(env)) {
    if (wanted.has(key.toUpperCase())) {
      stripped.push(key);
      delete env[key];
    }
  }
  return { env, stripped };
}

/** Which sensitive variables the *current* process carries — the diagnosis half. */
export function auditEnvironment(source = process.env, extra = []) {
  const present = [];
  const wanted = new Set([...ELECTRON_SENSITIVE_VARS, ...extra].map((name) => name.toUpperCase()));
  for (const [key, value] of Object.entries(source ?? {})) {
    if (wanted.has(key.toUpperCase())) present.push({ name: key, value: String(value) });
  }
  return {
    sessionIsPolluted: present.some((row) => row.name.toUpperCase() === 'ELECTRON_RUN_AS_NODE'),
    present,
    wouldStrip: present.map((row) => row.name),
  };
}

/**
 * Validate an HTTP(S) target and return the href the shell should be given.
 *
 * §4.3 of the plan: the URL branch of the launcher is a *boundary*, so it is expressed in one
 * place instead of being spread over callers. What is refused here is refused before anything is
 * handed to Windows: a newline (a smuggled second command line), a scheme that is not http/https
 * (a local file or a `file:` handler is a different, explicit tool call), and userinfo in the URL
 * (credentials do not belong in a launch receipt or in a process command line).
 *
 * This says nothing about whether the page will load — that is the browser's answer, not ours.
 *
 * @param raw - the target as the caller gave it.
 * @returns the normalised href.
 * @throws `INVALID_WEB_URL` when the target is not a plain http(s) URL.
 */
export function normalizeWebUrl(raw) {
  if (typeof raw !== 'string' || /[\r\n]/.test(raw)) throw new Error('INVALID_WEB_URL');
  const text = raw.trim();
  if (text === '') throw new Error('INVALID_WEB_URL');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('INVALID_WEB_URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '') {
    throw new Error('INVALID_WEB_URL');
  }
  return url.href;
}

/** Whether a target is meant as a plain web address (the branch `normalizeWebUrl` validates). */
export function isWebTarget(target) {
  return typeof target === 'string' && /^\s*https?:\/\//i.test(target);
}

/**
 * Decide how a target gets started.
 *
 * `exe` targets are spawned directly; everything else (documents, URLs, `.lnk`, and
 * anything the caller marks as a packaged/Store app) goes through `explorer.exe`, whose
 * own environment is clean and which is the only thing that can perform shell
 * activation. That mirrors what a double-click does.
 *
 * An HTTP(S) address takes the same shell route with one addition: it is validated by
 * `normalizeWebUrl` first, so the target handed to the shell is a normalised href and an
 * unusable address fails here rather than opening a blank window.
 */
export function resolveTarget(target, { kind = '' } = {}) {
  const text = String(target ?? '').trim();
  if (!text) throw new Error('target is required');
  const lower = text.toLowerCase();
  if (kind === 'store' || lower.startsWith('shell:')) {
    return { kind: kind || 'shell', file: 'explorer.exe', target: text, viaExplorer: true };
  }
  if (isWebTarget(text)) {
    // Throws INVALID_WEB_URL — the caller gets "that address cannot be opened", not a
    // process that started and showed nothing.
    return { kind: 'web', file: 'explorer.exe', target: normalizeWebUrl(text), viaExplorer: true };
  }
  if (/^[a-z]+:\/\//i.test(text)) {
    return { kind: 'shell', file: 'explorer.exe', target: text, viaExplorer: true };
  }
  const extension = extname(text).toLowerCase();
  if (SHELL_KINDS.has(extension)) {
    return { kind: 'shell', file: 'explorer.exe', target: text, viaExplorer: true };
  }
  return { kind: 'exe', file: text, target: text, viaExplorer: false };
}

function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Ask Windows what the launched process turned into.
 *
 * A single-instance app (most chat clients, most browsers) exits immediately and focuses the
 * window of the instance that is already running, so the pid we spawned is useless as
 * an identity. This therefore looks up, by pid first and by image name second, the
 * processes that are alive and own a visible window.
 */
export function inspectWindows(pid, imageName, powershell = 'powershell.exe', since = 0) {
  const inspectorArgs = ['--inspect-windows', String(Number(pid) || 0), String(imageName ?? ''), String(Number(since) || 0)];
  const result = spawnSync(prepareNativeExecutable(NATIVE_INSPECTOR), inspectorArgs,
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  return parseWindowReport(result);
}

/**
 * The same inspection, without blocking the event loop (§8.2).
 *
 * `inspectWindows` used `spawnSync`, whose wait stops everything else in the host: cancellation,
 * status updates and every other tool response queue behind it for as long as the shell takes
 * (up to the 30 s timeout). The launch path answers with this one; the synchronous export stays
 * for callers that are already synchronous.
 *
 * @returns a promise for the same report `inspectWindows` returns.
 */
export function inspectWindowsAsync(pid, imageName, powershell = 'powershell.exe', since = 0, timeoutMs = 30000) {
  const budgetMs = Math.max(1, Math.min(30000, Number(timeoutMs) || 1));
  const inspectorArgs = ['--inspect-windows', String(Number(pid) || 0), String(imageName ?? ''), String(Number(since) || 0)];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(prepareNativeExecutable(NATIVE_INSPECTOR), inspectorArgs, { windowsHide: true });
    } catch (error) {
      resolve({ error: `${error?.message ?? error}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (report) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(report);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ error: `the window inspection did not answer within ${Math.ceil(budgetMs)} ms` });
    }, budgetMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ error: `${error?.message ?? error}` }));
    child.on('close', () => finish(parseWindowReport({ stdout, stderr })));
  });
}

/** Turn one inspection's output into a report, or into a sentence saying why there is none. */
function parseWindowReport(result) {
  if (result?.error) return { error: String(result.error) };
  const text = (result?.stdout || '').trim();
  if (!text) return { error: `empty window report (stderr: ${(result?.stderr || '').slice(0, 200)})` };
  try {
    return JSON.parse(text);
  } catch (error) {
    return { error: `could not parse window report: ${String(error)}`, raw: text.slice(0, 500) };
  }
}

/**
 * Start a target with a clean environment and report what happened.
 *
 * @param {object} options
 * @param {string} options.target exe path, document, URL or `shell:` target
 * @param {string[]} [options.arguments]
 * @param {string} [options.cwd]
 * @param {number} [options.waitMs] how long to watch before answering (default 6000)
 * @param {boolean} [options.detach] leave the child running (default true)
 * @param {boolean} [options.verifyWindow] look for a window before answering (default true)
 * @param {string} [options.kind] `store` for packaged apps
 * @param {string[]} [options.extraStrip] extra variables to remove
 * @param {Record<string,string>} [options.env] environment override (tests use this)
 * @param {boolean} [options.dryRun] resolve and sanitize without starting anything
 */
export async function launchApp(options = {}) {
  const started = Date.now();
  const resolved = resolveTarget(options.target, { kind: options.kind });
  /** Set only for the HTTP(S) branch: what the shell was actually handed. */
  const webUrl = resolved.kind === 'web' ? resolved.target : undefined;
  const stripAll = options.stripEnvironment !== false;
  const { env, stripped } = stripAll
    ? sanitizeEnv(options.env ?? process.env, options.extraStrip ?? [])
    : { env: { ...(options.env ?? process.env) }, stripped: [] };

  const waitMs = Math.max(0, Math.min(60000, Number(options.waitMs ?? 6000)));
  const detached = options.detach !== false;
  const shouldVerify = options.verifyWindow !== false;
  const cwd = options.cwd && existsSync(options.cwd) ? options.cwd : undefined;

  if (options.dryRun) {
    return { ok: true, dryRun: true, target: resolved.target, resolved: resolved.kind, viaExplorer: resolved.viaExplorer,
             ...(webUrl === undefined ? {} : { webUrl }),
             stripped, command: resolved.file, arguments: options.arguments ?? [] };
  }

  if (!resolved.viaExplorer) {
    if (!isAbsolute(resolved.file)) throw new Error(`target must be an absolute path: ${resolved.file}`);
    if (!existsSync(resolved.file)) throw new Error(`target does not exist: ${resolved.file}`);
    const info = statSync(resolved.file);
    if (info.isDirectory()) throw new Error(`target is a directory, not an application: ${resolved.file}`);
  }

  const args = resolved.viaExplorer
    ? [resolved.target, ...(options.arguments ?? [])]
    : [...(options.arguments ?? [])];

  let child = null;
  let spawnError = null;
  try {
    child = spawn(resolved.file, args, {
      cwd,
      env,
      detached,
      windowsHide: false,
      stdio: 'ignore',
      shell: false,
    });
  } catch (error) {
    // A launch that never started is a *state*, not an exception: the caller asked "start
    // this", and "it could not be started, here is why" is an answer it can act on (§6: 应用
    // 启动错误事件被吞掉). The error event below covers the same ground for failures that
    // arrive asynchronously.
    return launchFailedReport({ error, resolved, stripped, started });
  }
  const pid = child.pid ?? 0;
  const launchedAt = Date.now();
  const imageName = resolved.viaExplorer ? '' : basename(resolved.file, extname(resolved.file));
  // The error event used to be swallowed by an empty handler, so a spawn that failed after
  // `spawn()` returned looked exactly like an application that started and produced no window.
  child.on('error', (error) => { spawnError = error; });
  if (detached) child.unref();

  // Waiting for the window, with a deadline (§8.2): the launch used to sleep the whole
  // `waitMs` and then look once, so an application that was ready in 300 ms still cost the
  // caller six seconds. The wait is still bounded by `waitMs` — that is what the argument
  // means — but a confirmed window ends it early.
  const verify = shouldVerify;
  let windows = [];
  let inspection = null;
  let waited = 0;
  const pollMs = Math.max(150, Math.min(500, waitMs));
  const watchStarted = performance.now();
  const deadline = watchStarted + waitMs;
  // Yield once for a failed spawn, then inspect immediately. Inspection time is
  // part of the deadline; counting only sleeps turned a 6 s watch into 28 s.
  await new Promise((resolve) => setImmediate(resolve));
  while (spawnError === null && performance.now() < deadline) {
    if (verify) {
      inspection = await inspectWindowsAsync(pid, imageName, options.powershell, launchedAt, deadline - performance.now());
      windows = windowsFromInspection(inspection);
    }
    if (spawnError !== null) break;
    if (verify && windows.length > 0) break;
    // A launch that has already failed cannot get better by waiting: an exited process with no
    // image name to look for is a failure, not a slow start.
    if (!verify && child.exitCode !== null) break;
    const slice = Math.min(pollMs, Math.max(0, deadline - performance.now()));
    if (slice > 0) await new Promise((resolve) => setTimeout(resolve, slice));
  }
  waited = Math.round(performance.now() - watchStarted);

  let exited = null;
  let exitCode = null;
  try {
    exited = child.exitCode !== null;
    exitCode = child.exitCode;
  } catch { /* the handle may be gone after unref */ }

  const state = spawnError !== null
    ? 'launch-failed'
    : windows.length > 0
      ? 'window'
      : webUrl !== undefined
        // A shell activation of a URL has no process of its own worth watching: explorer.exe
        // hands the address over and exits, and the browser that opens it may be an instance
        // that was already running. "Handed over" is the honest answer, not "failed".
        ? 'handed-to-system'
        : exited === true
          ? 'exited-without-window'
          : verify ? 'running-no-window' : 'running';
  const ok = webUrl !== undefined ? spawnError === null : state === 'window' || state === 'running';
  const hint = state === 'launch-failed'
    ? `the target could not be started: ${spawnError.message}. Check that it is a runnable program (a document and a URL go through the shell — pass kind: 'store' for a packaged app).`
    : webUrl !== undefined
      ? 'the URL was handed to the system opener — that is a request, not a confirmed page load. If no window appeared, look for an existing browser window (computer_windows) before opening it again; a site login or challenge is a separate step.'
      : state === 'exited-without-window'
        ? 'the process exited without opening a window — check the target path, or that an instance is not already running with a modal dialog open.'
        : state === 'running-no-window'
          ? `the process is running but no window appeared within ${waited} ms; a slow application can still open one, so check again (computer_windows) before launching it a second time.`
          : undefined;
  return {
    ok,
    state,
    target: resolved.target,
    resolved: resolved.kind,
    viaExplorer: resolved.viaExplorer,
    ...(webUrl === undefined ? {} : { webUrl }),
    pid,
    imageName,
    exited,
    exitCode,
    stripped,
    windows,
    // Whether the window(s) below are the launched process itself or only "a window that
    // appeared around the same time" (§6: 应用窗口匹配可能误认无关新窗口).
    windowMatch: windows.length === 0 ? 'none' : windows.some((one) => one.matchedBy !== 'started') ? 'target' : 'started-window',
    fuzzyMatch: windows.length > 0 && windows.every((one) => one.matchedBy === 'started'),
    waitedMs: waited,
    durationMs: Date.now() - started,
    ...(spawnError !== null ? { error: String(spawnError.message ?? spawnError) } : {}),
    ...(inspection?.error !== undefined && windows.length === 0 ? { inspectionError: String(inspection.error) } : {}),
    ...(hint === undefined ? {} : { hint }),
  };
}

/** The report for a launch that never started. */
function launchFailedReport({ error, resolved, stripped, started }) {
  return {
    ok: false,
    state: 'launch-failed',
    target: resolved.target,
    resolved: resolved.kind,
    viaExplorer: resolved.viaExplorer,
    ...(resolved.kind === 'web' ? { webUrl: resolved.target } : {}),
    pid: 0,
    imageName: '',
    exited: null,
    exitCode: null,
    stripped,
    windows: [],
    windowMatch: 'none',
    fuzzyMatch: false,
    waitedMs: 0,
    durationMs: Date.now() - started,
    error: String(error?.message ?? error),
    hint: `the target could not be started: ${error?.message ?? error}. Check that it is a runnable program (a document and a URL go through the shell — pass kind: 'store' for a packaged app).`,
  };
}

/**
 * The windows an inspection found, each saying what evidence put it there.
 * @param inspection - the report from `inspectWindowsAsync`.
 * @returns `{ pid, title, matchedBy, fuzzy }[]`.
 */
function windowsFromInspection(inspection) {
  return (inspection?.windows ?? []).map((row) => ({
    pid: row.pid,
    title: row.title,
    matchedBy: String(row.source ?? 'unknown'),
    fuzzy: String(row.source ?? '') === 'started',
  }));
}

/** Convenience for callers that only want to answer *why* it failed before. */
export function envReport(extra = []) {
  const audit = auditEnvironment(process.env, extra);
  return {
    ...audit,
    explanation: audit.sessionIsPolluted
      ? 'This session exports ELECTRON_RUN_AS_NODE=1, so an Electron app started from it runs as Node: no window, silent exit 0. Launch through app_launch (or tools/launch-clean.ps1) to strip it.'
      : 'No Electron/Node-injection variables found in this session; launching an Electron app directly should work.',
  };
}

// --- Cordis tool registration ---

/**
 * app-launch —— 用干净的环境启动 GUI 应用。
 *
 * 原本是独立插件 `@local/dsh-app-launch`，现已并入本插件；工具名、参数、输出与行为保持不变。
 *
 * 为什么需要它：DSH 会话导出的环境里带着 `ELECTRON_RUN_AS_NODE=1`，Electron 程序会因此
 * 退化成普通 Node 解释器 —— 没有窗口、退出码 0，表现为"启动了但什么都没出现"。
 * 两个工具：
 *   app_launch     —— 启动目标（exe / 文档 / URL / Store 应用），先摘掉 Electron/Node 注入变量，
 *                     再报出真正出现的窗口与被摘掉的每一个变量。
 *   app_env_audit  —— 只回答"本会话是否受影响、启动器会摘掉什么"，什么都不启动。
 *
 * 所有实际工作都在 ./app-launch.js 里，便于脱离 Cordis 单测。
 */

const DEFAULTS = {
  /** 总开关：false 时两个工具都不注册。 */
  enabled: true,
  /** 与模块默认一致；放在配置里以便 profile 扩展。 */
  stripVars: ELECTRON_SENSITIVE_VARS,
  /** 等窗口出现多久才回话（毫秒）。 */
  defaultWaitMs: 6000,
  /** 启动后不把应用挂在会话下。 */
  detach: true,
};

/**
 * 挂上两个启动工具。
 *
 * @param ctx - 插件上下文；需要 `ctx.tools.register`。
 * @param config - 合并后插件配置里的 `appLaunch` 段。
 * @param options - `{ defineTool }`：默认用普通 `defineTool`；传入主插件的 traced 版本即可与
 *                  其它工具一样出现在 trace 里（合并后 index.js 就是这么做的）。
 * @returns 生效的设置，未启用时返回 undefined。
 */
export function applyAppLaunch(ctx, config = {}, options = {}) {
  const settings = { ...DEFAULTS, ...(config ?? {}) };
  if (!settings.enabled) {
    ctx.logger?.info?.('computer-use/app-launch: disabled by config');
    return undefined;
  }
  // `defineTool` 不再从宿主包里静态 import：`link:` 安装时 Node 从插件目录往上找，
  // 找不到应用里的那份，整个模块图会在加载阶段就失败（见 internal/host-packages.mjs）。
  // 主插件解析好之后通过 options 传进来；没有就不挂这两个工具，而不是把整行拖垮。
  const define = options.defineTool;
  if (typeof define !== 'function') {
    ctx.logger?.warn?.('computer-use/app-launch: no defineTool was supplied; app_launch and app_env_audit stay off');
    return undefined;
  }
  const extraStrip = (settings.stripVars ?? []).filter((name) => !ELECTRON_SENSITIVE_VARS.includes(name));
  const audit = auditEnvironment(process.env, extraStrip);
  if (audit.sessionIsPolluted) {
    ctx.logger?.info?.('computer-use/app-launch: this session carries %s — GUI launches go through app_launch to strip it',
      audit.wouldStrip.join(', '));
  }

  ctx.tools.register(define({
    name: 'app_launch',
    timeoutMs: APP_OPEN_TIMEOUT_MS,
    description:
      '用干净环境启动应用（或打开文档/链接）——目标可能是 Electron 应用时用它代替 shell 命令：本会话导出 ELECTRON_RUN_AS_NODE=1，Electron 程序会退化成纯 Node（没窗口、退出码 0）。它清掉这些变量、分离启动，并回报真正出现的窗口标题与 pid，包括交给单实例进程的情况。HTTP(S) 地址交给系统打开器（不经终端、不需要按 Enter）；`state: \'handed-to-system\'` 只表示请求已交出，不表示页面已加载。',
    parameters: {
      foreground: { type: 'boolean', description: 'Request approval in the agent chat for a main-desktop launch.' },
      target: { type: 'string', required: true, description: 'Absolute path to an .exe, or a document/URL/`shell:` target to open through the shell.' },
      arguments: { type: 'array', items: { type: 'string' }, description: 'Command-line arguments passed to the target.' },
      cwd: { type: 'string', description: 'Working directory for the child process.' },
      waitMs: { type: 'integer', description: 'How long to wait for a window before answering (default 6000, max 60000).' },
      detach: { type: 'boolean', description: 'Leave the application running after the call (default true).' },
      verifyWindow: { type: 'boolean', description: 'Look for a window before answering (default true). Set false for a pure fire-and-forget launch.' },
      kind: { type: 'string', description: '`store` to launch a packaged (Store/MSIX) app through the shell instead of spawning a binary.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          environmentId: { type: 'string', description: 'Use computer_app_session for this child session.' },
          target: { type: 'string', required: true },
          resolved: { type: 'string', required: true },
          viaExplorer: { type: 'boolean', required: true },
          pid: { type: 'integer', required: true },
          imageName: { type: 'string' },
          // 进程还活着时 exited/exitCode 的取值就是 null（launchApp 的"未知"档）。声明里必须可空，
          // 否则 host 会以 "value.exitCode must be an integer" 拒掉这次调用 —— 而"直接启动一个常驻
          // GUI 应用"正是本工具的主场景（顺带：undefined 才会被 host 跳过，null 会被当成真实值检查）。
          exited: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          stripped: { type: 'array', items: { type: 'string' }, required: true },
          // HTTP(S) 用了系统打开路径时，这里是真正交给 shell 的 href（`normalizeWebUrl` 规范化后的）。
          // 它的存在本身就说明：这次是"请求已交出"，不是"页面已加载"。
          webUrl: { type: 'string', description: 'Set when the target was a plain HTTP(S) address: the normalised URL the system opener was handed. Its presence means "the request left", not "the page loaded" — a site login or challenge is a separate step.' },
          state: { type: 'string', required: true, enum: ['window', 'running', 'running-no-window', 'exited-without-window', 'handed-to-system', 'launch-failed'], description: "How the launch actually ended up: 'window' (a window of the launched process is there), 'running' (the process is alive and no window was looked for), 'running-no-window' (alive, but nothing appeared inside the wait), 'exited-without-window' (it exited and never showed one), 'handed-to-system' (an HTTP(S) URL was passed to the system opener; the browser that opens it may already have been running) or 'launch-failed' (it never started — see `error`)." },
          error: { type: 'string', description: 'Why the target could not be started at all. Separate from a target that started and then exited: those are different problems with different fixes.' },
          windowMatch: { type: 'string', description: "What evidence the windows below rest on: 'target' (the pid or the image name matched), 'started-window' (only \"a window appeared around the same time\"), or 'none'." },
          fuzzyMatch: { type: 'boolean', description: 'True when the only evidence is the start time, so the window listed may belong to something else that started at the same moment. Verify before acting on it.' },
          waitedMs: { type: 'integer', description: 'How long the launch actually waited. The wait ends early once a window is confirmed, so this is usually smaller than waitMs.' },
          inspectionError: { type: 'string', description: 'Present when the window inspection itself failed, which is not the same as "no window appeared".' },
          windows: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                pid: { type: 'integer', required: true },
                title: { type: 'string', required: true },
                matchedBy: { type: 'string', description: "Which lookup found it: 'pid', 'name' or 'started'." },
                fuzzy: { type: 'boolean', description: 'This row rests on the start time alone.' },
              },
            },
          },
          durationMs: { type: 'integer', required: true },
          hint: { type: 'string' },
        },
      },
      // host 把 render 的产出当作"模型实际收到的内容"，所以值里每一档都要在这里说清楚：
      // 声明了 output.schema 就必须有 render —— 缺了它，host 会报
      // "output.render failed: userRender is not a function"（defineTool 无条件包了这一层）。
      render: (args, value) => {
        if (value.environmentId) return [{type:'text',text:[value.hint,value.environmentId].join('\n')}];
        const lines = [];
        // The first line is the *state*, not a boolean: "it never started", "it started and
        // exited", "it is running with nothing on screen" and "it has a window" are four
        // different answers, and the old line called three of them "no window and the process
        // is gone" (§6: 应用启动错误事件被吞掉).
        const headline = value.state === 'window'
          ? 'launched'
          : value.state === 'handed-to-system'
            ? 'handed to the system opener'
            : value.state === 'launch-failed'
              ? 'could not be started'
              : value.state === 'exited-without-window'
                ? 'exited without opening a window'
                : value.state === 'running-no-window'
                  ? 'running, but no window appeared'
                  : 'started';
        lines.push(`${headline}: ${value.target}${value.viaExplorer ? ' (through the shell)' : ''}${value.pid > 0 ? ` — pid ${value.pid}` : ''}`);
        if (value.error !== undefined) lines.push(`  ${value.error}`);
        // 打开网页与"网页已经加载"是两件事：这一行把它说清楚，省得模型用"窗口没出现"推断"打不开"。
        if (value.webUrl !== undefined) lines.push(`  url handed over: ${value.webUrl} — opening a page is a request, not a confirmed load`);
        if (value.exited === true) lines.push(`  the process already exited (code ${value.exitCode === null ? 'unknown' : value.exitCode})`);
        else if (value.exited === false) lines.push(`  the process is still running ${value.durationMs} ms after the launch`);
        if (value.windows.length > 0) {
          lines.push(`  ${value.windows.length} window(s)${value.fuzzyMatch === true ? ' — matched by start time only, so check that these belong to the target' : ''}:`);
          for (const window of value.windows) lines.push(`    pid ${window.pid}: "${window.title}" (matched by ${window.matchedBy ?? 'unknown'})`);
        } else if (args?.verifyWindow === false) {
          lines.push('  window verification was skipped (verifyWindow: false)');
        } else if (value.inspectionError !== undefined) {
          lines.push(`  the window inspection failed, so "no window" is not established: ${value.inspectionError}`);
        } else {
          lines.push(`  no window was found within ${value.waitedMs ?? value.durationMs} ms`);
        }
        lines.push(value.stripped.length > 0
          ? `stripped from the child environment: ${value.stripped.join(', ')}`
          : 'nothing needed stripping: the child environment was already clean');
        if (value.hint !== undefined) lines.push(value.hint);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      try {
        return await launchApp({
          ...args,
          extraStrip,
          waitMs: args.waitMs ?? settings.defaultWaitMs,
          detach: args.detach ?? settings.detach,
          powershell: settings.powershell,
        });
      } catch (error) {
        // 方案 §4.3：URL 分支的边界错误在这里变成宿主认得的形状。`normalizeWebUrl` 只抛一个码，
        // 到了工具边界要带上"什么都没启动"——否则调用方会去查一个根本没发生的启动。
        if (String(error?.message ?? error) === 'INVALID_WEB_URL') {
          throw new Error('[INVALID_WEB_URL] the target is not a plain http(s) URL (no newline, no credentials, no other scheme). Nothing was started; pass a normal https:// address, or a path/`shell:` target for anything else.');
        }
        throw error;
      }
    },
  }));

  ctx.tools.register(define({
    name: 'app_env_audit',
    description:
      'Report whether this session carries Electron/Node-injection environment variables (ELECTRON_RUN_AS_NODE et al.) and which of them `app_launch` would strip. Read-only; starts nothing. Use it when an application "does not open" with no window and exit code 0.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionIsPolluted: { type: 'boolean', required: true },
          present: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                value: { type: 'string', required: true },
              },
            },
          },
          wouldStrip: { type: 'array', items: { type: 'string' }, required: true },
          explanation: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const lines = [
          value.sessionIsPolluted
            ? 'this session is polluted — launch GUI apps through app_launch, not a bare shell.'
            : 'this session is clean: no Electron/Node-injection variables are set.',
        ];
        if (value.present.length > 0) {
          lines.push('present:');
          for (const row of value.present) lines.push(`  ${row.name}=${row.value}`);
        }
        lines.push(value.wouldStrip.length > 0
          ? `app_launch would strip: ${value.wouldStrip.join(', ')}`
          : 'app_launch would strip nothing');
        lines.push(value.explanation);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute() {
      return envReport(extraStrip);
    },
  }));

  return settings;
}

export const appLaunchDefaults = DEFAULTS;
