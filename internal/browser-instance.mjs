/**
 * Launching a browser this plugin *owns*（方案 P2-5 的实例部分）.
 *
 * The difference between "a browser is running" and "a browser this plugin owns" is the whole
 * feature: only an instance it started can be hidden, restored, closed or counted on for the
 * endpoint. Ownership is decided here, once, and recorded — never inferred later from a title.
 *
 * What a managed launch has to get right:
 *
 *   * **Its own profile.** A second instance on the user's profile would either join the running
 *     browser (no separate endpoint) or fight over `SingletonLock`. Reuse a dedicated directory
 *     for each managed browser so Chromium keeps cookies and site data between launches.
 *   * **An endpoint it chose or can find.** `--remote-debugging-port=0` makes Chromium pick a port
 *     and write it into `DevToolsActivePort`; that file is the only place the answer appears.
 *   * **No flash on the desktop.** Chromium has no "start hidden" flag, so a hidden launch opens
 *     the window **off-screen** and minimises it as soon as it exists. The window is briefly a
 *     taskbar item, never a flash of content over whatever the user is doing.
 *   * **Bounded waiting.** Everything here polls with a deadline and returns what it saw; "it did
 *     not appear in 8 s" is an answer, not an exception.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';

/** Chromium flags a managed instance always gets: no first-run UI, no default-browser prompts. */
export const MANAGED_BROWSER_ARGS = Object.freeze([
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-mode',
  '--disable-features=Translate,MediaRouter',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--enable-gpu-rasterization',
  '--ignore-gpu-blocklist',
]);

/** Where a managed instance is parked when it should not be on the desktop. */
const OFFSCREEN_POSITION = '--window-position=-32000,-32000';
const DEFAULT_WINDOW_SIZE = '--window-size=1280,800';
/** 严格无头后台的默认视口尺寸：避免 Chromium 无头默认的 800x600 导致预览模糊与排版拥挤。 */
const STRICT_HEADLESS_WINDOW_SIZE = '--window-size=1600,900';

/**
 * The executables worth trying, in order, when nothing was configured. A short, documented list
 * rather than a filesystem walk: the plugin should be able to say where it looked.
 */
export function browserExecutableCandidates({ env = process.env, homedirPath = homedir(), os = platform() } = {}) {
  const configured = String(env.DSH_BROWSER_EXECUTABLE ?? '').trim();
  if (configured !== '') return [{ path: configured, source: 'DSH_BROWSER_EXECUTABLE' }];
  if (os !== 'win32') {
    return [
      { path: '/usr/bin/microsoft-edge', source: 'known path' },
      { path: '/usr/bin/google-chrome', source: 'known path' },
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', source: 'known path' },
    ];
  }
  const local = String(env.LOCALAPPDATA ?? join(homedirPath, 'AppData', 'Local'));
  const programFiles = String(env.ProgramFiles ?? 'C:\\Program Files');
  const programFilesX86 = String(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)');
  return [
    { path: join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), source: 'known path' },
    { path: join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), source: 'known path' },
    { path: join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'known path' },
    { path: join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'known path' },
    { path: join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'known path' },
  ];
}

/**
 * Pick an executable: the one asked for, else the first candidate that exists.
 * @returns `{ path, source }` or null.
 */
export function resolveBrowserExecutable({ requested = '', allowDiscovery = true, exists = existsSync, env, homedirPath, os } = {}) {
  const wanted = String(requested ?? '').trim();
  if (wanted !== '') return { path: wanted, source: 'requested' };
  if (allowDiscovery !== true) return null;
  for (const candidate of browserExecutableCandidates({ env, homedirPath, os })) {
    // An explicitly configured executable is used as given: a path the environment names may be a
    // launcher or on another drive, and refusing it here would replace the user's choice with a
    // guess. The launch itself reports a path that cannot start.
    if (candidate.source === 'DSH_BROWSER_EXECUTABLE') return candidate;
    try {
      if (exists(candidate.path)) return candidate;
    } catch { /* an unreadable candidate is simply not it */ }
  }
  return null;
}

/** Keep a profile directory inside its root: a caller-supplied name must not escape. */
export function isInside(root, candidate) {
  const base = resolve(String(root));
  const target = resolve(String(candidate));
  if (target === base) return true;
  return target.startsWith(base.endsWith('\\') || base.endsWith('/') ? base : `${base}${target.includes('\\') ? '\\' : '/'}`);
}

/**
 * Plan one managed launch. Pure: no directory is created and no process is started here.
 *
 * @param options.executable - the resolved browser path.
 * @param options.profileRoot - where managed profiles live.
 * @param options.profileName - a name for this profile (default: derived from the browser executable).
 * @param options.port - 0 lets Chromium choose and write `DevToolsActivePort`.
 * @param options.hidden - open off-screen and minimise as soon as the window exists.
 * @param options.extraArguments - additional Chromium flags.
 * @returns `{ executable, profileDir, arguments, endpoint, hidden, notes }`.
 */
export function planManagedLaunch({
  executable,
  profileRoot,
  profileName = '',
  port = 0,
  hidden = true,
  extraArguments = [],
} = {}) {
  if (typeof executable !== 'string' || executable.trim() === '') throw new Error('a managed launch needs an executable');
  if (typeof profileRoot !== 'string' || profileRoot.trim() === '') throw new Error('a managed launch needs a profile root');
  const chosenPort = Number.isFinite(Number(port)) ? Math.max(0, Math.min(65_535, Math.trunc(Number(port)))) : 0;
  const browserName = basename(executable, extname(executable)).toLowerCase();
  const name = String(profileName ?? '').trim() || `managed-${browserName}`;
  const profileDir = resolve(String(profileRoot), name);
  if (!isInside(profileRoot, profileDir)) throw new Error(`the profile "${name}" would land outside ${profileRoot}`);
  const flags = [
    ...MANAGED_BROWSER_ARGS,
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${chosenPort}`,
    ...(hidden === true ? [OFFSCREEN_POSITION, DEFAULT_WINDOW_SIZE] : []),
    ...(Array.isArray(extraArguments) ? extraArguments.map((one) => String(one)) : []),
  ];
  return {
    executable: String(executable),
    profileDir,
    arguments: flags,
    // A non-zero port is known immediately; 0 means "ask DevToolsActivePort afterwards".
    endpoint: chosenPort > 0 ? `http://127.0.0.1:${chosenPort}` : '',
    hidden: hidden === true,
    notes: hidden === true
      ? ['the window opens off-screen and is minimised as soon as it exists, so nothing flashes over the user\'s work']
      : ['the window is shown the browser\'s own way'],
  };
}

/** Create the profile root and the profile directory. Returns the directory. */
export function ensureProfileDir(profileDir) {
  mkdirSync(profileDir, { recursive: true });
  return profileDir;
}

/**
 * Wait for the window of one process to exist.
 *
 * @param input.listWindows - `() => Promise<{windows}>`.
 * @param input.pid - the process id the window must belong to.
 * @param input.hwnd - a specific handle, when one is already known.
 * @param input.timeoutMs - the bound; the last look is reported either way.
 * @param input.pollMs - how often to look.
 * @returns `{ row, waitedMs, looked }`.
 */
export async function waitForWindowRow({ listWindows, pid, hwnd = 0, timeoutMs = 8000, pollMs = 80, now = Date.now, sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)) } = {}) {
  const startedAt = now();
  const wantedPid = Number(pid);
  const wantedHwnd = Number(hwnd);
  let looked = 0;
  for (;;) {
    looked += 1;
    let rows = [];
    try {
      const reply = await listWindows();
      rows = Array.isArray(reply?.windows) ? reply.windows : [];
    } catch {
      rows = [];
    }
    const row = wantedHwnd > 0
      ? rows.find((one) => Number(one.hwnd) === wantedHwnd)
      : rows.find((one) => Number(one.pid) === wantedPid);
    if (row !== undefined) return { row, waitedMs: now() - startedAt, looked };
    if (now() - startedAt >= timeoutMs) return { row: null, waitedMs: now() - startedAt, looked };
    await sleep(Math.max(20, pollMs));
  }
}

/**
 * Read the endpoint a managed instance wrote into its profile.
 *
 * Chromium writes two lines: the port it chose, then the browser path. A partially written file
 * (the browser is still starting) is retried until the deadline rather than parsed into a wrong
 * endpoint.
 */
export async function readManagedEndpoint({ profileDir, timeoutMs = 8000, pollMs = 100, previousBrowserPath = '', now = Date.now, sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)), readFile }) {
  const startedAt = now();
  const read = readFile ?? (async (path) => {
    const { readFileSync } = await import('node:fs');
    return readFileSync(path, 'utf8');
  });
  let lastError = '';
  for (;;) {
    try {
      const text = String(await read(join(String(profileDir), 'DevToolsActivePort')));
      const [portLine, pathLine] = text.split(/\r?\n/);
      const port = Number(portLine);
      const browserPath = String(pathLine ?? '').trim();
      if (Number.isInteger(port) && port > 0 && port <= 65_535 && browserPath.startsWith('/devtools/browser/') && browserPath !== previousBrowserPath) {
        return { endpoint: `http://127.0.0.1:${port}`, port, browserPath, waitedMs: now() - startedAt, error: '' };
      }
      lastError = 'DevToolsActivePort does not contain a current browser endpoint yet';
    } catch (error) {
      lastError = String(error?.message ?? error);
    }
    if (now() - startedAt >= timeoutMs) return { endpoint: '', port: 0, waitedMs: now() - startedAt, error: lastError };
    await sleep(Math.max(20, pollMs));
  }
}

/* ------------------------------------------------ 严格后台（无头）的启动与端点归属 --- */

/**
 * 严格后台的无头启动与端点归属（方案附录"需要独立执行网页时的无头浏览器路径"）。
 *
 * 这一节只**算**：参数数组、profile 目录、种子、端点归属判定。它不创建目录、不启动进程、
 * 不写端口文件——真正 spawn / 监听 / 回收由 `index.js` 接线完成（本次范围外）。这样"该不该
 * 启动、启动成什么、能不能用这条记录"就都能在没有浏览器的情况下被测穿。
 *
 * 三条不能让步的规则，出自契约第 4 节：
 *   - 参数以**数组**交给 spawn，不经 shell；`windowsHide:true` 只抑制控制台窗口；
 *   - 与后台承诺冲突的东西（`visible:true`、改写 mode/profile/调试端点/扩展/外部程序的参数）
 *     在产生任何副作用**之前**拒绝，并说明原因；
 *   - 端点只认**本会话 + 本模式 + 本代次**的记录；缺记录即停止，不回退全局端点、环境变量或
 *     别的会话的记录。端口能连不等于实例 ready。
 */

export const STRICT_PROFILE_MODES = Object.freeze(['temporary', 'persistent']);

export const STRICT_LAUNCH_CODES = Object.freeze(['STRICT_LAUNCH_OK', 'STRICT_LAUNCH_REJECTED']);

export const STRICT_ENDPOINT_CODES = Object.freeze([
  'STRICT_ENDPOINT_OK',
  'STRICT_ENDPOINT_BAD_REQUEST',
  'STRICT_ENDPOINT_MISSING',
  'STRICT_ENDPOINT_FOREIGN_SESSION',
  'STRICT_ENDPOINT_WRONG_MODE',
  'STRICT_ENDPOINT_STALE_GENERATION',
  'STRICT_ENDPOINT_STALE',
  'STRICT_ENDPOINT_NOT_READY',
  'STRICT_ENDPOINT_BAD_ENDPOINT',
  'STRICT_ENDPOINT_PROFILE_BUSY',
  'STRICT_ENDPOINT_PROCESS_REPLACED',
]);

/**
 * 严格启动自己拥有的参数：出现一条就说明调用方想改写模式、profile、调试端点、扩展或外部程序。
 * 这些不是"额外选项"，是另一次启动——所以整条计划被拒绝，而不是替他挑一个。
 */
const STRICT_OWNED_FLAGS = Object.freeze([
  '--headless', '--headless=new', '--headless=old', '--headless=chrome',
  '--user-data-dir', '--profile-directory', '--incognito', '--guest', '--app',
  '--remote-debugging-port', '--remote-debugging-address', '--remote-debugging-pipe', '--remote-allow-origins',
  '--load-extension', '--disable-extensions-except', '--proxy-server', '--proxy-pac-url', '--proxy-bypass-list',
]);

/** 计划自己写进去的参数：extraArgs 里再来一次就是重复。 */
const STRICT_MANAGED_FLAGS = Object.freeze([
  ...MANAGED_BROWSER_ARGS.map((one) => one.split('=')[0].toLowerCase()),
  '--user-data-dir',
  '--remote-debugging-port',
]);

/** 一条参数的旗标名（小写，去掉 `=值`）；不是旗标返回 ''。 */
function strictFlagName(argument) {
  const text = String(argument ?? '');
  if (!text.startsWith('--')) return '';
  const at = text.indexOf('=');
  return (at === -1 ? text : text.slice(0, at)).toLowerCase();
}

/** 把会话/身份压成可以放在目录名里的片段：不允许分隔符，也不允许空。 */
function strictSegment(value, fallback = '') {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return cleaned === '' ? fallback : cleaned;
}

/** 同一个任务、同一个代次、同一个 profile 类别 → 同一个种子（纯函数，不含随机数）。 */
function strictSeedOf(text) {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function strictLaunchReject(reasonCode, rejectReason, extra = {}) {
  return {
    ok: false,
    code: 'STRICT_LAUNCH_REJECTED',
    reasonCode,
    rejectReason,
    argv: [],
    profileDir: '',
    profileMode: '',
    seed: '',
    ...extra,
  };
}

/**
 * 算一次严格无头启动。
 *
 * @param options.sessionId - 拥有这次启动的 DSH 会话（目录名与种子都从它派生，不接受空）。
 * @param options.generation - 模式代次；代次一变，旧目录就不再是这个任务的目录。
 * @param options.profileMode - `temporary`（按任务建、任务结束回收）或 `persistent`（插件专用身份）。
 * @param options.profileRoot - 插件可写的 profile 根；临时目录只能落在它下面。
 * @param options.browserPath - 已准入的浏览器可执行文件（绝对路径：启动不依赖当前目录）。
 * @param options.profileIdentity - persistent 时必须显式给出：插件专用的持久身份名。
 * @param options.extraArgs - 额外 Chromium 参数；改写受管语义的、重复的一律拒绝。
 * @param options.visible - 调用方是否要求可见窗口；`true` 与无头后台承诺冲突，先拒。
 * @param options.activeProfiles - 已知仍在活动的目录（字符串或 `{ profileDir, active }`）。
 * @returns `{ ok, code, argv, profileDir, profileMode, seed, ... }` 或带 `rejectReason` 的拒绝。
 */
export function planStrictHeadlessLaunch({
  sessionId,
  generation,
  profileMode = 'temporary',
  profileRoot,
  browserPath,
  profileIdentity = '',
  extraArgs = [],
  visible = false,
  activeProfiles = [],
} = {}) {
  const owner = String(sessionId ?? '').trim();
  if (owner === '') return strictLaunchReject('BAD_REQUEST', '严格启动没有归属会话：没有会话就无法把 profile、端点和记录绑在一起，因此不启动。');
  const gen = Number(generation);
  if (!Number.isFinite(gen)) return strictLaunchReject('BAD_REQUEST', '严格启动需要一个数字代次（generation）：代次是"这条端点/目录属于哪一代"的唯一凭据。');
  const mode = String(profileMode ?? '');
  if (!STRICT_PROFILE_MODES.includes(mode)) {
    return strictLaunchReject('BAD_PROFILE_MODE', `profile 类别只能是 ${STRICT_PROFILE_MODES.join(' / ')}，收到 ${JSON.stringify(mode)}；其它的类别会被当成"续用登录态"来理解，而这件事必须显式绑定。`);
  }
  const executable = String(browserPath ?? '').trim();
  if (executable === '') return strictLaunchReject('BAD_REQUEST', '严格启动没有被准入的浏览器可执行文件路径。');
  if (!isAbsolute(executable)) return strictLaunchReject('NOT_ABSOLUTE', `浏览器路径必须是绝对路径（收到 ${JSON.stringify(executable)}）：启动不能取决于当前工作目录，否则同一个计划在别处会启动另一个程序。`);
  const root = String(profileRoot ?? '').trim();
  if (root === '') return strictLaunchReject('BAD_REQUEST', '严格启动需要一个插件可写的 profile 根目录。');
  if (visible === true) {
    return strictLaunchReject('VISIBLE_CONFLICT', '无头后台承诺与 visible:true 冲突：这次启动要么不打开窗口，要么就不是后台模式。该请求在任何副作用之前被拒绝——没有创建目录，也没有启动进程。');
  }
  const identity = String(profileIdentity ?? '').trim();
  if (mode === 'persistent' && identity === '') {
    return strictLaunchReject('PERSISTENT_NEEDS_IDENTITY', 'persistent profile 必须显式绑定插件专用的持久身份（profileIdentity）：临时目录不能悄悄变成长期登录态，两个任务也不能共用一个目录。');
  }

  // 额外参数：一条一条看。改写受管语义的拒绝；重复的拒绝；位置参数（URL 或外部程序）拒绝。
  const extras = Array.isArray(extraArgs) ? extraArgs.map((one) => String(one)) : [];
  const seen = new Set(STRICT_MANAGED_FLAGS);
  for (const argument of extras) {
    const name = strictFlagName(argument);
    if (name === '') {
      return strictLaunchReject('EXTERNAL_ARGUMENT', `额外参数 ${JSON.stringify(argument)} 不是 Chromium 旗标：位置参数会被浏览器当成网址或要运行的外部程序，严格启动不接受这种"页面自己调用外部程序"的入口。`);
    }
    if (STRICT_OWNED_FLAGS.includes(name)) {
      return strictLaunchReject('REWRITES_OWNED_FLAG', `额外参数 ${JSON.stringify(argument)} 会改写严格启动自己拥有的东西（模式 / profile / 调试端点 / 扩展 / 外部程序），因此整条计划被拒绝，而不是被这条参数悄悄改写。`);
    }
    if (seen.has(name)) {
      return strictLaunchReject('DUPLICATE_ARGUMENT', `参数 ${name} 出现了不止一次（严格启动自己已经写了它，或 extraArgs 里写了两遍）。重复的旗标在 Chromium 里是"后者胜"，也就是一次没人看得见的改写，所以这里拒绝。`);
    }
    seen.add(name);
  }

  const resolvedRoot = resolve(root);
  const segment = strictSegment(owner, 'session');
  const seed = strictSeedOf(`${owner}|${Math.trunc(gen)}|${mode}|${identity}`);
  const profileDir = mode === 'persistent'
    ? resolve(resolvedRoot, 'strict', 'persistent', strictSegment(identity, ''))
    : resolve(resolvedRoot, 'strict', 'temporary', `${segment}-g${Math.trunc(gen)}-${seed}`);
  if (strictSegment(identity, '') === '' && mode === 'persistent') {
    return strictLaunchReject('PROFILE_ESCAPE', `持久身份 ${JSON.stringify(identity)} 不能构成一个目录名（它只剩分隔符或空白）。`);
  }
  if (!isInside(resolvedRoot, profileDir) || profileDir === resolvedRoot) {
    return strictLaunchReject('PROFILE_ESCAPE', `profile 目录 ${profileDir} 落在了 ${resolvedRoot} 之外：严格启动的目录只能在这个根下面。`);
  }

  // 两个活动实例写同一个目录 = SingletonLock 争夺，或第二个实例静默并入第一个。
  const claims = (Array.isArray(activeProfiles) ? activeProfiles : [])
    .map((one) => (typeof one === 'string' ? { profileDir: one, active: true } : one))
    .filter((one) => one !== null && typeof one === 'object' && one.active !== false)
    .map((one) => resolve(String(one.profileDir ?? '')))
    .filter((one) => one !== '');
  if (claims.includes(profileDir)) {
    return strictLaunchReject('PROFILE_BUSY', `目录 ${profileDir} 已经有一个活动实例在写：两个活动实例不能共用同一个 profile 目录。`, { profileDir, profileMode: mode, seed });
  }

  const argv = [
    // 从 Chrome 132 起 `--headless` 与 `--headless=new` 等效；这里写成方案表里的那一种。
    '--headless',
    ...MANAGED_BROWSER_ARGS,
    `--user-data-dir=${profileDir}`,
    // 0 = 让 Chromium 自己挑端口并写进 DevToolsActivePort：端口不会和别的实例撞，也不需要猜。
    '--remote-debugging-port=0',
    ...(seen.has('--window-size') ? [] : [STRICT_HEADLESS_WINDOW_SIZE]),
    ...extras,
  ];
  return {
    ok: true,
    code: 'STRICT_LAUNCH_OK',
    argv,
    profileDir,
    profileMode: mode,
    seed,
    sessionId: owner,
    generation: Math.trunc(gen),
    executable,
    /** 交给 `spawn` 的形状：数组、不经 shell；`windowsHide` 只压控制台窗口。 */
    spawn: { file: executable, args: argv, shell: false, windowsHide: true, detached: false },
    endpointExpectation: {
      port: 0,
      source: 'DevToolsActivePort',
      file: join(profileDir, 'DevToolsActivePort'),
    },
    headless: '--headless',
    notes: [
      '参数以数组交给 spawn（shell:false）：没有任何一位经过命令解释器，网页内容也不会出现在命令行里。',
      'windowsHide:true 只抑制控制台窗口，与页面是否可见无关；无头实例本来就没有可看见的窗口。',
      mode === 'persistent'
        ? `persistent profile 绑定的是插件专用身份 ${JSON.stringify(identity)}，同一身份同时只能有一个活动实例。`
        : 'temporary profile 按任务和代次创建，任务结束（或宿主重启）时由接线方回收。',
      '端点由 DevToolsActivePort 读回；端口能连不等于实例 ready——还要进程身份、CDP 和首个自有页面读取都通过。',
    ],
  };
}

/**
 * 这条记录能不能给这个会话、这个模式、这一代用。
 *
 * 只认 `sessionId` + `mode` + `generation` 三条都对上的那条托管记录；`records` 里只有别人的记录
 * 时**不借用**，一条记录都没有时**不回退**全局端点或环境变量——缺就停。端口能连（`reachable`）
 * 只是附加事实，不构成 ready；ready 是记录自己的状态。
 *
 * @param options.sessionId - 当前 DSH 会话。
 * @param options.generation - 当前模式代次。
 * @param options.records - 托管记录（`{ sessionId, mode, generation, state, endpoint, pid, profileDir, ... }`）。
 * @param options.mode - 期望的执行模式，默认 `web-background`。
 * @param options.liveProcess - 现场看到的进程身份 `{ pid, startedAt, exePath }`（可选）。
 * @param options.liveBrowserPath - 现场 CDP 报告的浏览器路径（可选；与记录不符即陈旧端点）。
 * @param options.reachable - 端口此刻是否能连（只写进说明，不改变判定）。
 * @returns `{ ok, code, endpoint, record, rejectReason }`。
 */
export function resolveStrictEndpoint({
  sessionId,
  generation,
  records = [],
  mode = 'web-background',
  liveProcess = null,
  liveBrowserPath = '',
  reachable = null,
} = {}) {
  const list = Array.isArray(records) ? records : [];
  const reject = (code, rejectReason, extra = {}) => ({ ok: false, code, endpoint: '', record: null, rejectReason, ...extra });
  const owner = String(sessionId ?? '').trim();
  if (owner === '') return reject('STRICT_ENDPOINT_BAD_REQUEST', '严格端点解析没有会话：没有归属就没有"这是谁的实例"这个问题，因此停止。');
  const gen = Number(generation);
  if (!Number.isFinite(gen)) return reject('STRICT_ENDPOINT_BAD_REQUEST', '严格端点解析需要一个数字代次：旧代次的端点不能代表现在。');

  const own = list.filter((one) => String(one?.sessionId ?? '') === owner);
  if (own.length === 0) {
    if (list.length === 0) {
      return reject('STRICT_ENDPOINT_MISSING', '本会话没有任何托管实例记录：严格后台不回退全局端点、环境变量或别的会话的首条记录，因此在这里停止。');
    }
    const owners = [...new Set(list.map((one) => String(one?.sessionId ?? '')))].slice(0, 4);
    return reject('STRICT_ENDPOINT_FOREIGN_SESSION', `记录里只有别的会话的实例（${owners.join(', ')}）：严格后台不借用别人的端点，也不把别人的页面当成自己的。`);
  }
  const sameGeneration = own.filter((one) => Number(one?.generation) === gen);
  if (sameGeneration.length === 0) {
    const seen = [...new Set(own.map((one) => String(one?.generation ?? '')))].slice(0, 4);
    return reject('STRICT_ENDPOINT_STALE_GENERATION', `本会话只有别的代次的实例记录（${seen.join(', ')}），代次 ${gen} 没有自己的端点：旧代次的页面、引用和批准都已作废。`);
  }
  const sameMode = sameGeneration.filter((one) => String(one?.mode ?? '') === String(mode));
  if (sameMode.length === 0) {
    const modes = [...new Set(sameGeneration.map((one) => String(one?.mode ?? '')))].slice(0, 4);
    return reject('STRICT_ENDPOINT_WRONG_MODE', `本会话这一代只有 ${modes.join(', ')} 模式的记录，没有 ${mode} 的实例：别的模式有自己的端点与承诺，不能互相顶替。`);
  }

  const record = sameMode[sameMode.length - 1];
  if (record.stale === true || record.superseded === true) {
    return reject('STRICT_ENDPOINT_STALE', '这条记录已被标记为陈旧（被替换或已过期）：它的端口可能还通，但那已经不是本任务现在的实例。');
  }
  const profileDir = String(record.profileDir ?? '');
  const activeStates = new Set(['starting', 'ready', 'closing']);
  if (profileDir !== '') {
    const sharing = list.filter((one) => one !== record
      && String(one?.profileDir ?? '') === profileDir
      && activeStates.has(String(one?.state ?? '')));
    if (sharing.length > 0) {
      return reject('STRICT_ENDPOINT_PROFILE_BUSY', `profile 目录 ${profileDir} 还有另一个活动实例（${sharing.map((one) => String(one?.sessionId ?? '')).join(', ')}）：两个活动实例写同一目录时，端点归属无法区分。`);
    }
  }
  if (liveProcess !== null && typeof liveProcess === 'object' && Number(record.pid) > 0) {
    const recordIdentity = record.processIdentity ?? {};
    const liveStarted = liveProcess.startedAt ?? liveProcess.startTime ?? '';
    const recordStarted = recordIdentity.startedAt ?? recordIdentity.startTime ?? '';
    if (Number(liveProcess.pid) !== Number(record.pid)) {
      return reject('STRICT_ENDPOINT_PROCESS_REPLACED', `记录里的进程 ${record.pid} 已经不在了，现场看到的是 ${liveProcess.pid}：这条端点属于一个被替换掉的进程。`);
    }
    if (String(recordStarted) !== '' && String(liveStarted) !== '' && String(recordStarted) !== String(liveStarted)) {
      return reject('STRICT_ENDPOINT_PROCESS_REPLACED', `进程号 ${record.pid} 被复用了：记录里的启动时间是 ${recordStarted}，现场是 ${liveStarted}。同号不同进程，端点因此不可信。`);
    }
    if (String(recordIdentity.exePath ?? '') !== '' && String(liveProcess.exePath ?? '') !== ''
      && String(recordIdentity.exePath) !== String(liveProcess.exePath)) {
      return reject('STRICT_ENDPOINT_PROCESS_REPLACED', `进程号 ${record.pid} 跑的是 ${liveProcess.exePath}，记录里是 ${recordIdentity.exePath}：被替换的进程不能代表这次启动。`);
    }
  }
  if (String(record.browserPath ?? '') !== '' && String(liveBrowserPath ?? '') !== ''
    && String(record.browserPath) !== String(liveBrowserPath)) {
    return reject('STRICT_ENDPOINT_STALE', `现场 CDP 报告的浏览器路径是 ${liveBrowserPath}，记录里是 ${record.browserPath}：这是另一次启动留下的端点。`);
  }
  const state = String(record.state ?? '');
  if (state !== 'ready') {
    return reject(
      'STRICT_ENDPOINT_NOT_READY',
      `记录状态是 ${JSON.stringify(state === '' ? 'unknown' : state)}，不是 ready${reachable === true ? '；端口此刻能连上也不构成 ready——ready 要求进程身份、CDP 和首个自有页面读取都通过' : ''}。`,
      { reachable: reachable === true },
    );
  }
  const endpoint = String(record.endpoint ?? '').trim();
  let parsed = null;
  try { parsed = new URL(endpoint); } catch { parsed = null; }
  const loopback = parsed !== null
    && parsed.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (!loopback) {
    return reject('STRICT_ENDPOINT_BAD_ENDPOINT', `记录的端点是 ${JSON.stringify(endpoint)}，不是本机回环 http 端点；严格后台只和这台机器上的自有实例说话。`);
  }
  return { ok: true, code: 'STRICT_ENDPOINT_OK', endpoint, record, rejectReason: '' };
}
