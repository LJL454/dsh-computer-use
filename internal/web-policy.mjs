/**
 * 网页自己的副作用：能去哪儿、能带出什么（方案第 144 行「网页自己的副作用」）。
 *
 * 这一层只做一件事：把**传进 Node 的 URL** 判成放行或拒绝，并给出一份可以照抄的能力表。
 * 它不碰页面、不发请求、不读配置、不持有全局状态——同一份判定因此可以被派发点、面板和 `/state`
 * 三处复用，而不会各自长出一份不一样的规则。
 *
 * 为什么必须在派发前判：CDP 的 `Page.navigate` 一发出去，页面就已经去过了。`file://` 能读到本机
 * 文件；`data:` 把一段内联文档/脚本直接变成当前页；`mailto:`、`ms-settings:`、`ms-store:` 交给
 * 本机的处理程序——那已经不是"浏览器换文档"，事后读页面也看不出来。这些副作用都不能靠观察补偿。
 *
 * 判定的三条底线：
 *   1. **默认拒绝**：`file://`、`data:`、`javascript:`、`mailto:`、`ms-*:`、`blob:` 默认全拒；
 *      只有 `http:`/`https:` 默认放行，`about:blank` 作为内部空白页受控放行（回执标 `internal:true`）。
 *   2. **解析要稳**：`new URL()` 抛错就是 `WEB_URL_MALFORMED`，**不**回退成按字符串比较——
 *      "判不了"与"判过了"是两件事，前者不能悄悄变成后者。
 *   3. **不改写**：`url` 字段只做规范化展示（去掉首尾空白），不补路径、不删查询串、不改大小写。
 *
 * 已知不覆盖（`capabilities().note` 里也这么写，不假装）：网页自己发起的脚本跳转、重定向、
 * 权限提示、下载落盘。方案原文对此说得很直接：「仅在 Node 检查传入的 URL 无法覆盖这些情况。」
 */

/**
 * 这一层自己全部的码，前缀 `WEB_`。
 *
 * 前九个是单个 URL 的判定结果；后两个由 `internal/browser-tools.mjs` 的派发点发出（注入的策略
 * 实例没有 `evaluateSteps`、或者它自己抛错），码空间仍属于这一层，所以登记在同一张表里。
 */
export const WEB_POLICY_CODES = Object.freeze([
  'WEB_URL_OK',
  'WEB_URL_EMPTY',
  'WEB_URL_MALFORMED',
  'WEB_URL_SCHEME_BLOCKED',
  'WEB_URL_HOST_BLOCKED',
  'WEB_URL_EXTERNAL_PROTOCOL',
  'WEB_URL_FILE_BLOCKED',
  'WEB_URL_DATA_BLOCKED',
  'WEB_URL_NON_HTTP_INTERNAL',
  'WEB_POLICY_UNAVAILABLE',
  'WEB_POLICY_ERROR',
]);

/** 默认允许的协议。`about:` 进表是为了让 `about:blank` 走受控例外，非空白 about: 另有拒绝。 */
export const DEFAULT_ALLOWED_SCHEMES = Object.freeze(['http:', 'https:', 'about:']);

/**
 * 会拉起**系统处理程序**（而不是在浏览器里换文档）的协议：`mailto:` 交给邮件客户端，
 * `tel:`/`sms:` 交给通话与短信，一串桌面应用的自有协议同理。默认一律拒绝：放行之后发生什么
 * 不在这张策略表的观察范围内，所以默认关；注入方打开时，`capabilities().note` 会如实写出来。
 */
const EXTERNAL_PROTOCOL_SCHEMES = Object.freeze([
  'mailto:', 'tel:', 'callto:', 'sms:', 'smsto:', 'mms:', 'fax:',
  'intent:', 'market:', 'itms:', 'itms-apps:', 'payto:', 'webcal:', 'irc:', 'ircs:',
  'magnet:', 'thunder:', 'ed2k:', 'bitcoin:',
  'zoommtg:', 'slack:', 'spotify:', 'steam:', 'discord:', 'vscode:', 'cursor:',
  'weixin:', 'alipays:',
]);

/** `ms-` 前缀整族（`ms-settings:`、`ms-store:`、`ms-appx:`、`ms-gamingoverlay:`…）都是系统处理程序。 */
const EXTERNAL_PROTOCOL_PREFIXES = Object.freeze(['ms-']);

/* ------------------------------- 小工具（纯函数） ------------------------------- */

/** 转字符串但不 trim：用于"原样保留"的地方。 */
function textOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** 规范化展示用：只去掉首尾空白，绝不改其余部分。 */
function trimText(value) {
  return textOf(value).trim();
}

/** 协议统一写成小写带冒号的形式（`HTTPS` → `https:`）。 */
function normalizeScheme(value) {
  const text = trimText(value).toLowerCase();
  if (text === '') return '';
  return text.endsWith(':') ? text : `${text}:`;
}

/** 主机名比较键：小写 + 去尾部点。`new URL()` 已经做过小写化与 IDN 处理，这里补尾部点。 */
function hostKey(value) {
  return trimText(value).toLowerCase().replace(/\.+$/, '');
}

/** 把一个可能是单值 / 数组 / 空的输入收成去重后的数组。 */
function listOf(value, normalize) {
  const source = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
  const seen = new Set();
  const out = [];
  for (const one of source) {
    const key = normalize(one);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** 这个协议是不是"交给系统处理程序"的那一类。 */
function isExternalProtocol(scheme) {
  if (EXTERNAL_PROTOCOL_SCHEMES.includes(scheme)) return true;
  return EXTERNAL_PROTOCOL_PREFIXES.some((prefix) => scheme.startsWith(prefix));
}

/** `about:blank` 的内部空白页判定：只看 pathname，查询串/片段不影响结论。 */
function isBlankAbout(parsed) {
  if (normalizeScheme(parsed.protocol) !== 'about:') return false;
  return textOf(parsed.pathname).toLowerCase().replace(/\/+$/, '') === 'blank';
}

/**
 * 统一返回形状。字段固定七个：`ok` / `code` / `reason` / `url` / `scheme` / `host` / `internal`。
 * 多一个字段就多一处调用方可能依赖的东西，所以这里刻意只做固定形状。
 */
function decision({ ok, code, reason, url, scheme = '', host = '', internal = false }) {
  return { ok: ok === true, code, reason, url, scheme, host, internal: internal === true };
}

/* ---------------------------------- 策略实例 ---------------------------------- */

/**
 * 建一个网页策略实例。所有输入都可注入，纯逻辑，不发网络请求。
 *
 * @param input.allowedSchemes - 允许的协议（默认 `DEFAULT_ALLOWED_SCHEMES`）。`file:`/`data:` 不靠
 *   这张表裁决，各有自己的开关；`mailto:`/`ms-*:` 走外部协议开关。
 * @param input.allowedHosts - 主机白名单（精确主机名）。空数组/未给 = 不限制主机，但 `capabilities()`
 *   会如实写 `allowHosts: unrestricted`，不把它包装成"已限定来源"。只比主机名：忽略大小写与尾部点，
 *   不比较端口/路径，不支持通配。
 * @param input.allowDataUrls - 默认 false。
 * @param input.allowFileUrls - 默认 **false**（`file://` 默认拒绝）。
 * @param input.allowExternalProtocols - 默认 **false**（`mailto:`/`ms-settings:`/`ms-store:` 等一律拒）。
 * @param input.downloads - 默认 `'disabled'`。本插件没有下载路径（不落盘、不选目录、不等待完成），
 *   所以能力表永远报 `disabled`；注入别的值不会被装作支持，只会写进 note 说明"请求过、没采用"。
 */
export function createWebPolicy({
  allowedSchemes = DEFAULT_ALLOWED_SCHEMES,
  allowedHosts = [],
  allowDataUrls = false,
  allowFileUrls = false,
  allowExternalProtocols = false,
  downloads = 'disabled',
} = {}) {
  const schemes = Object.freeze(listOf(allowedSchemes, normalizeScheme));
  const hosts = Object.freeze(listOf(allowedHosts, hostKey));
  const hostsUnrestricted = hosts.length === 0;
  const requestedDownloads = trimText(downloads);
  // 本插件没有下载路径。假装成 `task-dir` 之类的能力比直接说"不支持"更坏：调用方会去等一个
  // 永远不会完成的下载。所以这里恒定 disabled，请求过什么只写在 note 里。
  const downloadsState = 'disabled';

  const hostScopeLine = hostsUnrestricted
    ? 'allowHosts: unrestricted（没有注入白名单，任何主机名都可以去——这是默认状态，别把它读成"已限定来源"）'
    : `只允许这些主机名：${hosts.join(', ')}（精确主机名，忽略大小写与尾部点；不比较端口与路径，不支持通配）`;

  /**
   * 判一个 URL。这是 `evaluateNavigation` 与 `evaluateSteps` 共用的唯一一份实现。
   * @param request.url - 待判的 URL（任何类型都会被转成字符串再看）。
   * @param request.purpose - 只影响文案（`navigate` / `create` / `batch`），不影响结论。
   */
  function judge({ url, purpose = 'navigate' } = {}) {
    const given = trimText(url);
    if (given === '') {
      return decision({
        ok: false,
        code: 'WEB_URL_EMPTY',
        reason: `目标是空白 URL（purpose=${purpose}）：没有协议、没有主机，判不出去哪儿，所以不放行。`,
        url: '',
      });
    }
    let parsed;
    try {
      parsed = new URL(given);
    } catch {
      // 硬规则：解析失败就是失败。绝不"按字符串前缀猜一个协议"继续走——那等于用一个判不了的
      // 东西冒充判过的结果。
      return decision({
        ok: false,
        code: 'WEB_URL_MALFORMED',
        reason: `"${given}" 不是一个能解析的 URL（new URL() 抛错）：判不了的目标一律拒绝，不回退成按字符串比较。`,
        url: given,
      });
    }
    const scheme = normalizeScheme(parsed.protocol);
    const host = hostKey(parsed.hostname);
    // `url` 只去掉首尾空白：不补路径（http://x 不会变成 http://x/）、不删查询串、不改大小写。
    const shown = given;

    if (scheme === 'file:') {
      if (allowFileUrls === true) {
        return decision({ ok: true, code: 'WEB_URL_OK', reason: 'file:// 由注入方显式打开（不是默认值）：这一层不再替它把关，本机文件的读取范围也就没有边界了。', url: shown, scheme, host });
      }
      return decision({
        ok: false,
        code: 'WEB_URL_FILE_BLOCKED',
        reason: 'file:// 默认拒绝：页面脚本与重定向能借它读到本机文件，而这一层只看得到传进来的这一个 URL。',
        url: shown, scheme, host,
      });
    }

    if (scheme === 'data:') {
      if (allowDataUrls === true) {
        return decision({ ok: true, code: 'WEB_URL_OK', reason: 'data: 由注入方显式打开（不是默认值）：内联文档/脚本的副作用不在这一层能观察的范围内。', url: shown, scheme, host });
      }
      return decision({
        ok: false,
        code: 'WEB_URL_DATA_BLOCKED',
        reason: 'data: 默认拒绝：它把一段内联文档/脚本直接变成当前页，来源与主机都无从判定。',
        url: shown, scheme, host,
      });
    }

    if (isExternalProtocol(scheme) === true) {
      if (allowExternalProtocols === true) {
        return decision({ ok: true, code: 'WEB_URL_OK', reason: `${scheme} 由注入方显式打开（不是默认值）：接下来是本机处理程序在做事，不是浏览器换文档，这一层看不到结果。`, url: shown, scheme, host });
      }
      return decision({
        ok: false,
        code: 'WEB_URL_EXTERNAL_PROTOCOL',
        reason: `${scheme} 是外部协议：它交给本机的处理程序（邮件、设置、商店…），不是浏览器换文档；默认拒绝，因为它拉起的程序不在网页会话的边界里。`,
        url: shown, scheme, host,
      });
    }

    if (schemes.includes(scheme) !== true) {
      return decision({
        ok: false,
        code: 'WEB_URL_SCHEME_BLOCKED',
        reason: `协议 ${scheme === '' ? '(空)' : scheme} 不在允许列表里（${schemes.length === 0 ? '(空)' : schemes.join(' ')}）：javascript:、blob:、chrome: 之类都走这一条。`,
        url: shown, scheme, host,
      });
    }

    if (scheme === 'about:') {
      if (isBlankAbout(parsed) === true) {
        // 受控例外（方案原文允许）：内部启动用的空白页。允许，但标 internal:true——回执与面板
        // 都能据此说清"这不是一个真站点"。
        return decision({
          ok: true,
          code: 'WEB_URL_OK',
          reason: 'about:blank 是内部空白页（受控例外）：允许，并标 internal:true，不把它当成一个站点。',
          url: shown, scheme, host: '', internal: true,
        });
      }
      return decision({
        ok: false,
        code: 'WEB_URL_NON_HTTP_INTERNAL',
        reason: `about: 只放行内部空白页 about:blank；${shown} 是浏览器自己的内部页（about:config 之类），网页够不到它。`,
        url: shown, scheme, host,
      });
    }

    // 主机白名单只比主机名：回到 http(s) 之后才成立（上面的 file:/data:/about: 各自另有结论）。
    if (hostsUnrestricted !== true && host !== '') {
      if (hosts.includes(host) !== true) {
        return decision({
          ok: false,
          code: 'WEB_URL_HOST_BLOCKED',
          reason: `主机 ${host} 不在白名单里（${hosts.join(', ')}）：只比主机名，忽略大小写与尾部点，不比较端口与路径。`,
          url: shown, scheme, host,
        });
      }
      return decision({ ok: true, code: 'WEB_URL_OK', reason: `主机 ${host} 命中白名单。`, url: shown, scheme, host });
    }

    return decision({
      ok: true,
      code: 'WEB_URL_OK',
      reason: hostsUnrestricted === true ? 'http(s) 放行；主机不受限（没有注入白名单）。' : `http(s) 放行；主机名为空，白名单不适用（${hosts.join(', ')}）。`,
      url: shown, scheme, host,
    });
  }

  return {
    /** 判一个导航目标能不能去。 */
    evaluateNavigation(request = {}) {
      const purpose = trimText(request?.purpose);
      return judge({ url: request?.url, purpose: purpose === '' ? 'navigate' : purpose });
    },

    /**
     * 判一整批 `browser_actions` 步骤：只为 `navigate` 与任何带顶层 `url` 的步骤把关。
     *
     * `wait_for.condition.url` 不在范围内——它是"等这个子串出现"的匹配条件，不是要去的地方。
     * 遇到第一个被拒的就停下：`blockedIndex` 用 1 基，与回执里的步骤编号一致；`checks` 里是被判过的
     * 那些步骤，顺序与批次一致。
     */
    evaluateSteps({ steps, purpose = 'batch' } = {}) {
      const list = Array.isArray(steps) ? steps : [];
      const checks = [];
      for (let index = 0; index < list.length; index += 1) {
        const step = list[index] !== null && typeof list[index] === 'object' ? list[index] : {};
        const action = trimText(step.action).toLowerCase();
        // `navigate` 一定要有 URL（缺了就是 WEB_URL_EMPTY）；其余动作只在真的带了 url 时才判
        // （`tabs` + `operation:create` 的 url；省略时默认 about:blank，本来就是受控例外）。
        const carriesUrl = action === 'navigate' || (step.url !== undefined && step.url !== null);
        if (carriesUrl !== true) continue;
        const verdict = judge({ url: step.url, purpose: action === 'tabs' ? 'create' : 'navigate' });
        checks.push({ index: index + 1, url: verdict.url, code: verdict.code, ok: verdict.ok === true });
        if (verdict.ok !== true) {
          const where = action === '' ? `第 ${index + 1} 步` : `第 ${index + 1} 步（${action}）`;
          return {
            ok: false,
            code: verdict.code,
            reason: `${where}的目标 URL ${verdict.url === '' ? '(空白)' : `"${verdict.url}"`} 被拒绝：${verdict.reason}`,
            blockedIndex: index + 1,
            blockedUrl: verdict.url,
            checks,
          };
        }
      }
      return {
        ok: true,
        code: 'WEB_URL_OK',
        reason: checks.length === 0
          ? '这批步骤里没有带 URL 的步骤：网页策略没有需要判定的目标，什么也没有拦。'
          : `${checks.length} 个带 URL 的步骤都放行（${hostScopeLine}）。`,
        blockedIndex: -1,
        blockedUrl: '',
        checks,
      };
    },

    /** 能力表：面板与 `/state` 可以照抄。字段就是这一层的全部承诺，多一个都没有。 */
    capabilities() {
      const note = [
        `允许的协议：${schemes.length === 0 ? '(空)' : schemes.join(' ')}。`,
        `主机范围：${hostScopeLine}。`,
        allowFileUrls === true ? 'file://：由注入方显式打开（不是默认值）。' : 'file://：拒绝（默认）。',
        allowDataUrls === true ? 'data:：由注入方显式打开（不是默认值）。' : 'data:：拒绝（默认）。',
        allowExternalProtocols === true
          ? '外部协议（mailto:/ms-*/tel:…）：由注入方显式打开（不是默认值）。'
          : '外部协议（mailto:/ms-*/tel:…）：全部拒绝（默认）——拉起系统处理程序不是网页导航，这一层不接。',
        'about:blank：作为内部空白页受控放行（回执 internal:true）；其余 about: 内部页拒绝。',
        '下载：downloads: disabled —— 本插件没有下载路径（不落盘、不选目录、不等待完成），所以这里如实标注 disabled，而不是假装支持。',
        requestedDownloads !== '' && requestedDownloads !== downloadsState
          ? `注入方请求了 downloads: "${requestedDownloads}"，但本插件没有下载路径，所以没有采用：能力表仍是 downloads: ${downloadsState}。`
          : '',
        '这一层只判"传进 Node 的 URL"：网页自己发起的脚本跳转与重定向、权限提示、已放进页面的 blob:/javascript: 行为，都不在判定范围内（方案原文：仅在 Node 检查传入的 URL 无法覆盖这些情况）。',
      ].filter((line) => line !== '');
      return {
        allowedSchemes: [...schemes],
        allowedHosts: [...hosts],
        allowFileUrls: allowFileUrls === true,
        allowDataUrls: allowDataUrls === true,
        allowExternalProtocols: allowExternalProtocols === true,
        downloads: downloadsState,
        note: note.join(' '),
      };
    },
  };
}

/**
 * 只判一条 URL 的便捷入口：内部建一个实例，语义与 `createWebPolicy(options).evaluateNavigation` 相同。
 * 需要反复判（一批步骤、一整个会话）时用实例，别每次都建一个。
 *
 * @param url - 待判的 URL。
 * @param options - 与 `createWebPolicy` 相同的输入（另外接受 `purpose`，只影响文案）。
 */
export function evaluateNavigation(url, options = {}) {
  const policy = createWebPolicy(options);
  return policy.evaluateNavigation({ url, purpose: options?.purpose });
}
