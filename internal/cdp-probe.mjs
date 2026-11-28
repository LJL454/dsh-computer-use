/**
 * CDP 端点探针：无头实例"到底能不能用"的三件证据之一（方案附录第 2、3 条）。
 *
 * 为什么单独一个模块：`headless-instance` 的 `awaitReady` 需要注入一个 `probeCdp`，而"连得上"
 * 与"连上的是**自己的**那个浏览器"是两件事。这个模块只回答第一件，且答案要能被复核：
 *
 *   · **只认回环端点**：`http://127.0.0.1:PORT` / `http://localhost:PORT`，不带路径、不带 query。
 *     一个指向别处的 endpoint 不是"这个任务的浏览器"，把它当目标就是把动作发到别人机器上。
 *   · **两个请求各有用途**：`/json/version` 证明有个浏览器在答（并给出 Browser 串），
 *     `/json/list` 证明它已经有一个可操作的页面——只有进程活着而没有任何 page target 时，
 *     后续 `Target.attachToTarget` 必然失败，所以那不算 ready。
 *   · **失败要说人话**：拒绝原因区分"连不上""不是 JSON""没有页面""版本拿不到"，
 *     因为这些在诊断里对应完全不同的处理（等一会儿 / 端点错了 / 页面还没建 / 不是浏览器）。
 *
 * 不在这里做的事：核对进程身份（pid + 启动时间）、核对 target 归属、发送任何 CDP 命令。
 * 前者由宿主的进程身份模块负责，后者一旦发出就已经是"在操作别人的浏览器"了。
 */

/** 探针自己的错误码；与宿主其它码不重叠。 */
export const CDP_PROBE_CODES = Object.freeze([
  'CDP_OK',
  'CDP_BAD_ENDPOINT',
  'CDP_UNREACHABLE',
  'CDP_NOT_JSON',
  'CDP_NO_VERSION',
  'CDP_NO_PAGE',
]);

/**
 * 解析并核对端点：只接受回环 http 端点。
 * @param endpoint - 例如 `http://127.0.0.1:9222`。
 * @returns `{ ok, base, reason }`；`ok:false` 时调用方不得发请求。
 */
export function normalizeCdpEndpoint(endpoint) {
  const raw = String(endpoint ?? '').trim();
  if (raw === '') return { ok: false, base: '', reason: 'endpoint 是空的：没有可探测的调试端点' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, base: '', reason: `不是合法的 URL：${raw.slice(0, 80)}` };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, base: '', reason: `只接受 http 回环端点，收到的是 ${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!loopback) {
    return { ok: false, base: '', reason: `只接受回环端点（127.0.0.1 / localhost），收到的是 ${host}：那不是本任务的浏览器` };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, base: '', reason: `端口不合法：「${parsed.port}」` };
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '') {
    return { ok: false, base: '', reason: `端点不带路径或查询串，收到的是 ${parsed.pathname}${parsed.search}` };
  }
  return { ok: true, base: `http://${host}:${port}`, reason: '' };
}

/**
 * 探一次端点。
 *
 * @param input.endpoint - 调试端点（会先经 `normalizeCdpEndpoint`）。
 * @param input.timeoutMs - 单个请求的预算（默认 2500）。
 * @param input.fetchImpl - 注入的 fetch（测试用假实现）；默认用全局 fetch。
 * @param input.requirePage - 是否要求至少一个 `type === 'page'` 的 target（默认 true）。
 * @returns `{ ok, code, reason, base, browser, targets }`。
 *   `targets` 只在拿到 `/json/list` 时给；拿不到就是 `null`（不是空数组——那会被读成"没有页面"）。
 */
export async function probeCdpEndpoint({ endpoint, timeoutMs = 2_500, fetchImpl = globalThis.fetch, requirePage = true } = {}) {
  const normalized = normalizeCdpEndpoint(endpoint);
  if (normalized.ok !== true) {
    return { ok: false, code: 'CDP_BAD_ENDPOINT', reason: normalized.reason, base: '', browser: null, targets: null };
  }
  const base = normalized.base;
  const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 2_500;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, code: 'CDP_UNREACHABLE', reason: '没有可用的 fetch：这次探测无法发出请求', base, browser: null, targets: null };
  }

  /** 一个请求；网络层失败与"答了但不是 JSON"分开报。 */
  const ask = async (path) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller === null ? null : setTimeout(() => controller.abort(), budget);
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        cache: 'no-store',
        ...(controller === null ? {} : { signal: controller.signal }),
      });
      if (response === null || response === undefined || response.ok !== true) {
        return { ok: false, code: 'CDP_UNREACHABLE', reason: `${path} 返回 HTTP ${String(response?.status ?? 'unknown')}`, value: null };
      }
      let value;
      try {
        value = await response.json();
      } catch {
        return { ok: false, code: 'CDP_NOT_JSON', reason: `${path} 的回应不是 JSON：这多半不是浏览器的调试端点`, value: null };
      }
      return { ok: true, code: 'CDP_OK', reason: '', value };
    } catch (error) {
      const aborted = String(error?.name ?? '') === 'AbortError';
      return {
        ok: false,
        code: 'CDP_UNREACHABLE',
        reason: aborted ? `${path} 在 ${budget}ms 内没有回应` : `${path} 连不上：${String(error?.code ?? error?.message ?? error)}`,
        value: null,
      };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const version = await ask('/json/version');
  if (version.ok !== true) {
    return { ok: false, code: version.code, reason: version.reason, base, browser: null, targets: null };
  }
  const browser = typeof version.value?.Browser === 'string' && version.value.Browser !== '' ? version.value.Browser : '';
  if (browser === '') {
    // `/json/version` 没有 Browser 串：可能不是 Chromium 系，也可能被中间层改写。两种都不能当"我们的浏览器"。
    return { ok: false, code: 'CDP_NO_VERSION', reason: '/json/version 没有 Browser 字段：无法确认这是本插件启动的浏览器', base, browser: null, targets: null };
  }

  const list = await ask('/json/list');
  if (list.ok !== true) {
    return { ok: false, code: list.code, reason: list.reason, base, browser, targets: null };
  }
  const targets = Array.isArray(list.value) ? list.value : null;
  if (targets === null) {
    return { ok: false, code: 'CDP_NOT_JSON', reason: '/json/list 不是数组：无法读出页面列表', base, browser, targets: null };
  }
  const pages = targets.filter((one) => String(one?.type ?? '') === 'page');
  if (requirePage === true && pages.length === 0) {
    return { ok: false, code: 'CDP_NO_PAGE', reason: `调试端点已连上（${browser}）但还没有任何 page target（${targets.length} 个其它 target）：现在附着只会立刻失败`, base, browser, targets };
  }
  return { ok: true, code: 'CDP_OK', reason: '', base, browser, targets,
    webSocketDebuggerUrl: String(version.value?.webSocketDebuggerUrl ?? '') };
}
