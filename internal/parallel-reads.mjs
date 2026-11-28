/**
 * 哪一次读可以真的并行派发（方案 v2.1 §5.3「必须交付」）.
 *
 * 宿主 `dsh-tools` 的 `executionMode(exec)` 只看一件事：**已注册工具**的
 * `tool.isConcurrencySafe(exec.arguments)` 是否**严格返回 true**。undefined、false、抛异常一律独占
 * （`lib/types/pipeline.js` 的 `executionMode`）。也就是说这份声明是"能不能并行"的唯一开关，
 * 而它按**参数**分类，不是按工具名分类——"名字像读取"不是并发安全的证据。
 *
 * 因此这里只开放三条**读路径**，而且每条都要求"这次调用的副作用真的不与别人共享"：
 *
 *   · `computer_windows` 只枚举：不带 `focus_hwnd` 时它只采集窗口列表。带 `focus_hwnd` 是切换前台
 *     焦点，是写，必须独占。
 *   · `computer_screenshot` 指定 `window` 的单窗口**临时**截图：不写 `save_path`（否则两次调用会
 *     抢同一个文件）、不是 `captures:'related'`（一次多帧、帧身份与 popup 顺序有关）、不是
 *     `all_displays`（整块虚拟桌面）、不是持久 `deliverable`（会进交付物仓库）。其余保持独占——
 *     不新增"多图并发调度器"。
 *   · `computer_observe` 指定 `window` 且 `include` **只有** `text`：定向读取，不采像素、不采树、
 *     不按前台/应用解析目标、不要求画面静止（`consistency:'quiescent'` 会等别人写完，自己也是写
 *     的读者，并行会被误判成写冲突）。
 *
 * 两个明确的**非**并发安全：`computer_actions` / `browser_actions`。它们走同一条写入通道，即使
 * 只是游戏里的短动作也一样；把它们标成 true 来"看起来更快"等于绕过平台的先写后采样屏障。
 *
 * 分类器只做**否定式**判断：参数里出现任何一种共享状态的可能，就返回 false。这样未来新增参数时
 * 默认落在独占侧，而不是悄悄获得并行。
 */

/**
 * 允许并行的读路径，连同它们接受的参数范围。文档、probe 与测试共用这一份描述，
 * 免得"声明"和"说明"各说一套。
 * @type {{ tool: string, view: string, parallelWhen: string, exclusiveWhen: string }[]}
 */
export const PARALLEL_READ_CONTRACT = [
  {
    tool: 'computer_windows',
    view: '枚举窗口',
    parallelWhen: '不带 focus_hwnd（只读列表 / 分页 / 分组 / ndjson 渲染）',
    exclusiveWhen: '带 focus_hwnd（切换前台焦点是写）',
  },
  {
    tool: 'computer_screenshot',
    view: '单窗口临时截图',
    parallelWhen: "window 是正整数，且没有 save_path，captures !== 'related'，all_displays !== true，deliverable !== true",
    exclusiveWhen: '整屏/整块虚拟桌面、显式保存路径、related 多帧、持久交付物，或 window 缺失/非整数',
  },
  {
    tool: 'computer_observe',
    view: '定向文本读取',
    parallelWhen: "window 是正整数，include 恰好是 ['text']，没有 app，consistency !== 'quiescent'，没有 save_path",
    exclusiveWhen: '混合采集（shot/tree/windows）、跟随前台、按应用解析目标、要求静止观察、要写文件',
  },
  {
    tool: 'computer_actions / browser_actions',
    view: '写通道',
    parallelWhen: '从不（游戏短动作也用同一条写通道）',
    exclusiveWhen: '总是',
  },
];

/**
 * `computer_windows` 只枚举时是并发安全的。
 *
 * 判据刻意写成"没有 focus_hwnd"而不是"等于 undefined 或 0"：`focus_hwnd: 0` 在 schema 里是合法
 * 整数，而它会被派发成一次 focus 命令（hwnd 0 是无效目标，仍然是一次写尝试），所以只要这个键出现
 * 就独占。
 * @param args - 模型给的原始参数（**未规范化**：宿主把 `exec.arguments` 原样交过来）。
 * @returns {boolean} 严格 true 才会被宿主并行派发。
 */
export function isParallelWindowsRead(args = {}) {
  return args?.focus_hwnd === undefined;
}

/**
 * 指定窗口的**临时**单窗口截图是并发安全的。
 *
 * `window` 必须是正整数句柄：缺省或 0 表示"整屏"，那是与别人共享的桌面表面；字符串数字在 schema
 * 校验里已经失败，这里再拒一次（fail-closed）。
 * @param args - 模型给的原始参数。
 * @returns {boolean}
 */
export function isParallelWindowScreenshot(args = {}) {
  return Number.isSafeInteger(args?.window) && args.window > 0
    && args?.save_path === undefined
    && args?.captures !== 'related'
    && args?.all_displays !== true
    && args?.deliverable !== true;
}

/**
 * 指定窗口的**纯文本**定向观察是并发安全的。
 *
 * `include` 必须是长度 1 的数组且唯一元素是 `'text'`：`['text']` 之外（`['shot']`、`['text','tree']`、
 * 缺省 `['shot']`）都要采像素或整棵树，那是与截图通道共享的资源。
 * @param args - 模型给的原始参数。
 * @returns {boolean}
 */
export function isParallelTargetText(args = {}) {
  return Number.isSafeInteger(args?.window) && args.window > 0
    && args?.app === undefined
    && Array.isArray(args?.include)
    && args.include.length === 1 && args.include[0] === 'text'
    && args?.consistency !== 'quiescent'
    && args?.save_path === undefined;
}

/**
 * 写通道的显式声明：永远独占。
 *
 * 这个函数存在的意义是让"动作工具不参与并行"成为**注册表上的事实**，而不是"因为没写声明所以
 * 恰好独占"——后者一旦有人给别处复制粘贴一个 true 就会静默改变屏障顺序。
 * @returns {false} 总是 false。
 */
export function isExclusiveWrite() {
  return false;
}

/**
 * 把一次调用归类成 parallel / exclusive，供 probe、测试与诊断复用（不参与派发）。
 * @param toolName - 工具名。
 * @param args - 模型给的原始参数。
 * @returns {'parallel'|'exclusive'|'unknown'}
 */
export function classifyParallelRead(toolName, args = {}) {
  try {
    if (toolName === 'computer_windows') return isParallelWindowsRead(args) ? 'parallel' : 'exclusive';
    if (toolName === 'computer_screenshot') return isParallelWindowScreenshot(args) ? 'parallel' : 'exclusive';
    if (toolName === 'computer_observe') return isParallelTargetText(args) ? 'parallel' : 'exclusive';
    if (toolName === 'computer_actions' || toolName === 'browser_actions') return 'exclusive';
    return 'unknown';
  } catch {
    // 与宿主同样的 fail-closed：分类器自己抛错时，答案是独占。
    return 'exclusive';
  }
}
