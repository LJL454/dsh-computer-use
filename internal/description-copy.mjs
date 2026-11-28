/**
 * Reviewed advertisement copy. Full source descriptions remain in the tool declarations;
 * steps/batch help retains the original schemas. Only descriptions sent at registration change.
 * Keys hash the exact source sentence: editing source invalidates its copy instead of serving
 * a stale summary. Unknown text is retained and the live byte-budget test catches growth.
 * Comments identify the source fields; update a copy and its source hash together.
 */
import { createHash } from 'node:crypto';

const COPY = new Map([
  // computer_paste (tool)
  ["1c8dc998370b095a97d0b2d212fda43a48b3ec2fde1d1f9065f7c8caf1189dce", "粘贴到聚焦控件，一次原子手势；适合长文本、输入法受限编辑器。用后恢复剪贴板（`restoreStatus` 含外部更新）；`require_restore` 无法恢复则拒绝，`verify` 回读确认。需要电脑操作。"],
  // computer_actions (tool)
  ["1f082cca9344ac0b72b89cbf8847c71483a73820b0a0c6b50d17c1455cc1c930", "顺序执行已知桌面动作，遇需重观察即停；`wait_for` 等条件，`state: {}`/`screenshot: true` 尾读。失败不回滚；`evidence` 报画面变化；不重放未变坐标或结果未知的写入。需要电脑操作。"],
  // computer_observe (tool)
  ["49ff6dbd9e5aeecc0268a375d10d8b93c66e209e47dfd33a838411539f2cef4e", "共用预算采集截图、窗口、UIA 树/文本，默认仅截图，优于串联三个读取工具。无 `window`/`app` 时截图取桌面、树/文本取前台窗口（`scope: \"mixed\"`）。需要电脑操作。"],
  // browser_actions (tool)
  ["67ecbaf2cde34d6a20efaaf7a13a98450255be9dd33b2359c1be379460392f7f", "共用预算执行已知页面动作；`state: true` 尾读，`wait_for` 本地等待。导航或未知变化使 ref 失效，须重观察；`actionSent: true` 且 `outcome: 'unknown'` 不重放。需要电脑操作。"],
  // computer_ui (tool)
  ["82c7162c54936c1807ee5399bd91e0bc0831a5c033f5d46f801f8332231a1da0", "读窗口 UIA 类型、名称、automation id、矩形、pattern；`filter` 或精确 `name` 筛选；报窗口与树是否未变。默认紧凑行，`compact: false` 加几何，`screenshot: true` 加图。需要电脑操作。"],
  // app_launch (tool)
  ["9ae3b9cc8d8fe79f937210c30386f9d09e04a80eb4973c8c38930cdb1defe1b9", "干净环境分离启动应用/文档/链接：清掉 ELECTRON_RUN_AS_NODE=1 等变量，免使 Electron 退化为无窗口、退出码 0 的 Node。回报真实窗口标题与 pid（含单实例）。HTTP(S) 交系统打开器；`state: 'handed-to-system'` 只表示已交出，未必已加载。"],
  // browser_state (tool)
  ["c91840dc7d5a174a9906f028cf4362dd60a8c5d29342636162844fd3de0d036b", "通过 CDP 读标签、带 `ref` 的无障碍树或页面文本，优先于截图点击。只用 `browserEndpoint` 或插件端点；不猜测、不扫描。需要电脑操作。"],
  // computer_windows.parameters.group_by
  ["cd4a9455700c50d611eb0f2b15a7a2e499957d842bdbc3c290cab219c0f1a2f3", "`window` 默认平铺；`app` 按 exe 路径分应用→进程→窗口。同名异 exe 分开，同 exe 各 PID 保留；分页按应用。"],
  // computer_screenshot.parameters.provider
  ["d7c340830603f6f6c74d0cbffb627eedea3a46276972811f8045b76f5e805f1a", "Not `surface`: 'auto' (default)=PrintWindow, WGC only on failure (`capture.fallbackReason`); 'wgc'=covered windows only, no regions/displays; 'dxgi'=displays/regions; unknown refused."],
  // computer_key.parameters.into_hwnd; computer_paste.parameters.into_hwnd
  ["ac76235d801b3da8109943e4baaaecb0765277689b3e522651c217ab1b9ebcac", "Only send to this receiving hwnd from computer_windows; mismatch is refused before sending. Same guard as computer_type."],
  // computer_ui_action.parameters.ref
  ["4091dc342090dbfae8c7177bf41c960492f812a740d3f1acda658d0958684fad", "computer_ui 的 [s#.#] 绑定原读取；重读后按祖先路径、automation id、类型、位置匹配，`reresolved`/`drift` 标位置变化。重启或快照已裁剪的 ref 以 [STALE_REF] 拒绝。"],
  // computer_ui_action (tool)
  ["7b0b545a226a5ccac8f994f29e5e4ad08519e67758ad67514e0e8364e58b02b5", "经 UI Automation 操作控件：invoke、字段读写、读文档、选文本、滚入视图、toggle/select/expand/collapse/focus；可操作屏外控件，不动鼠标、不抢焦点。需要电脑操作。"],
  // computer_actions.parameters.settle_ms; computer_observe.parameters.settle_ms; computer_ui.parameters.settle_ms
  ["32ec834a0a0cb29219c8fd44be7cf9b7209087b96df70447075c85b916d1b8a4", "Minimum write age before capture."],
  // computer_browser (tool)
  ["e2443bfeb777667c26c341a113a6a4067cfd335d26e5c1e53c61af873d89110e", "启动/管理独立浏览器，供 `browser_state`/`browser_actions` 走 CDP；开网站或侧边显示优先 `sidebar_open({target: URL})`。独立 profile 与调试端口，默认隐藏，`visible:true` 才弹窗；不接管用户浏览器。需要 电脑操作。"],
  // computer_stop (tool)
  ["6e84f354a82f70374e61af4adcb511e9f6a7be0927d0f1d14421a69906886c10", "释放本会话按住的键/鼠标，用于中断的手势。`disable_capability` 撤权并停止，重开前拒绝 computer_* 调用。需要电脑操作。"],
  // computer_launch (tool)
  ["244a5da650ecd6238e5716929c9fe08d44cfb43ab06ca3465821d06af403d1ca", "启动应用并返回窗口。`target`：exe 路径、PATH 名、开始菜单显示名（计算器/微信）或已安装应用名。需要电脑操作。"],
  // computer_help (tool)
  ["26149bbec002d9bd09e55aabf5b561253e4b3e6485e860fad912ba987a978c3a", "On-demand workflow, errors/recovery, policy, observe composition, retries and compatibility. One topic; unknown topics return the index. Bounded output. Requires 电脑操作."],
  // computer_ui.parameters.text
  ["668e0c3fd603cd5ac0f59e6f1572e684e9651be3209e0ced4e26b271898d137e", "同次读文本：`{}` 聚焦控件及选区；`document: true` 读文档，`selected: true` 列选中项。共用 `max_text_chars`；歧义报 `target_required`。"],
  // computer_actions.parameters.max_chars
  ["8e08d1dd2f7240b0ae417ac1d35dba124fcbc84d44e33c9a8d5ba5493723d16e", "回执字符预算，默认 `actionsReceiptMaxChars`；不够每步一行+头部就派发前拒绝，不裁已发生副作用。超长单行存 artifact，回执给 id/URL/到期。"],
  // computer_ui.parameters.prune
  ["239da929e06783213da104e54df511781adcf5fbbe8722f5b34af13d97977a6c", "默认 true：折叠零面积脚手架、相似兄弟、预算不足的低优先行；保留结构上下文，automation id/pattern 不丢。false 返回原始树。"],
  // computer_click (tool)
  ["b5db93b2b66ac5e6aaab080d26daeee2952d5df266d1c06657b76ddd1ecfbb66", "点击虚拟桌面绝对像素。默认优先 UIA 调用控件，不动鼠标，适合难激活窗口；`prefer_a11y: false` 强制合成。需要电脑操作。"],
  // computer_drag.parameters.path
  ["09cfa3ef9288070024b966b0bbdb310bc0863c18061cd4e4b3f35e7baed54651", "Two to 64 `{x, y}` waypoints: screen or `from_frame` image pixels; deduplicated, sparse points suffice. Excludes the corners."],
  // computer_ui.parameters.skip_if_degraded
  ["b54b4f08ff0290f5d8cd55e2c43aad4ea56da395d5ac4f7cc748e56ff466fa43", "With `hwnd`, return the degraded result instead of walking again if read within 90 s. Only opt-in skips; default false always reads afresh."],
  // browser_state.parameters.diff
  ["2094018f0561e0fa929baf12ae7cf2b7130bf5f9b96666ef447391a04ba58269", "With `view: ax`, return only changes, reusing unchanged refs; default auto (`diff: false` forces full tree)."],
  // computer_type (tool)
  ["41ac16e86e6012af40e4487e7223a11736f71ab1c0da42e23dfe2ebc0b05ad81", "Type Unicode text into the focused field; sequences go through computer_actions with a trailing observation. Requires 电脑操作."],
  // computer_drag (tool)
  ["b64f1812d0040c174a805367ef315f96843af02c82e51842f5aa9fe109f4fd02", "按住左键移动后松开：选文本、移窗口、拖滑块。虚拟桌面像素；`path` 代替四坐标可画线或框选。需要电脑操作。"],
  // computer_paste.parameters.require_restore
  ["254a91d42d048b41afa0fec48bbb5e6fb78f3a9cbe1f420a7138d51275b23401", "Refuse before writing if the clipboard is locked or unrestorable; the default pastes and reports restoration. Opt in to preserve it."],
  // computer_actions.parameters.window; computer_observe.parameters.window
  ["081f6eaf5dc245fbfadd85f7b4705365329e75078cdd67f7ca89547dfed9d11c", "Capture this window even if covered. Ignores `display`; with `region`, pass `region_space: \"window\"` for window-local coords (defaults to screen)."],
  // computer_drag.parameters.verify_content; computer_scroll.parameters.verify_content
  ["97b2f30c05d98a30cb9e6e5395e9b81ec4b0895faa460a4f1d8461252d7db08b", "With `from_frame`, false skips stale-frame content checks; animation always looks changed. Default true."],
  // computer_click.parameters.allow_windows
  ["a86edd3872e79e610d4b9e2e9643d7165ff8b33b2ad5abc540ecd52b7eb105b8", "配合 `from_frame`，只允许落这些 hwnd；其它窗口即使同进程也以 `[TARGET_OCCLUDED]` 拒绝，`frame.guard` 标依据。"],
  // app_env_audit (tool)
  ["99f2a594b16fa09c43ecd1c8f6f4df21325f596a69b6c204de8578c4725dab1a", "Report Electron/Node-injection variables (ELECTRON_RUN_AS_NODE etc.) that `app_launch` strips. Read-only; starts nothing. Diagnose no-window exits with code 0."],
  // computer_key (tool)
  ["824bf33ac5c7dfa0944a608219bcedcd72c38f82e046c85999c06491c82b9825", "Press a focused key/chord: 'enter', 'esc', 'tab', 'ctrl+c', 'ctrl+shift+t', 'alt+f4', 'win'; sequences via computer_actions. Requires 电脑操作."],
  // computer_drag.parameters.from_last
  ["0b9cff74fa4cba1a4602c061d073484025719c3a5e6819a04addfb41f959f840", "从本会话上次拖拽终点续画，只需终点坐标，不再给 from_x/from_y。句柄过期则拒绝，不猜起点。"],
  // computer_screenshot (tool)
  ["ce69ae0a728dc4152cf1ce99853aff7c54b9808765a9530a8ebfeb7ee05d7c9d", "Observe before clicking, and after unpredictable effects; Returns image, geometry, cursor and active window. Requires 电脑操作."],
  // computer_clipboard (tool)
  ["76cdf6e1bf113b049b8ccf313a8626614d5746524909278614635de4d8d549aa", "Read/write/clear clipboard text. To extract app text: select, copy with computer_key, then read here. Requires 电脑操作."],
  // computer_actions.parameters.deadline_ms
  ["fcb110eab69ff0d61d5e465f7116c181f54b01e1098e986a371c3cf58bb0240a", "Shared wait budget (default none); else a wait has only its timeout_ms (five 30 s = 150 s); cut short reports `timeoutFrom: 'deadline'`."],
  // computer_ui.parameters.max_visited
  ["043806878dca57da37c90fab24fc2bb531c50153ce25c8bef584b713a6c6d745", "Nodes visited before stopping, apart from the returned-node budget; default derived from it, 0 = unlimited. Tune with tree size."],
  // computer_ui_action.parameters.text_range
  ["74694e0c6529aa3f3f68a4e9114dee40babccd06744772a6192d7c7a6e20f25a", "For 'get_text', keep: 'both' (default) keeps start/end plus an omitted-text marker; 'tail' keeps only the end; 'head' keeps only the start."],
  // computer_screenshot.parameters.detail
  ["cf26195be034b898b112155ff03d8ecb4ced875a0ac36e429a9b4053a27d1dbe", "`high` caps edge/bytes per sample; `original` keeps resolution, yielding only to safety limits; `legacy` = deployment default. See `imageBudget`."],
  // computer_paste.parameters.verify
  ["576465cb050228b486d07dba733d643023cd9ff5c19c9889f2724c8957cf5b18", "Read this control back after paste to verify the text; same shape as computer_ui.text_target. Else only key delivery is known."],
  // computer_ui.parameters.text_target
  ["e522b7fee9b4308a4c86eba1eac25167e303415bd9499e4eb7b43df805861e8a", "`text` target instead of default: `ref` or exact selector, both refused; else only focus/current rows; never scans; ambiguity: `target_required`."],
  // computer_ui.parameters.screenshot
  ["b84526a98c6dd63f2131e7a6dd19e6304f85bdc2e23512f1a48d5349b2b098c7", "Include pixels with the tree. With `hwnd`, capture that window's own pixels even if covered."],
  // browser_actions.parameters.steps.items.properties.mode
  ["86971c90da16913b5c114b615a82d48d8e27d1bccde1b02fd95b4bfb54ad579f", "upload: `input` (default) sets files directly; `chooser` intercepts the dialog and fills the input the browser reports — use it if the click creates it."],
  // computer_observe.parameters.consistency
  ["eb57dc7a624178f93df2d3b3341528b7e5cb537969bcf24e32f5d345fde66370", "`best_effort` (default) samples now and reports in-flight writes; `quiescent` waits for this conversation's calls; neither freezes the app."],
  // computer_windows (tool)
  ["a803dab8c656a7357a905c1f60dc5f957ec32f47a14b31e1f94b73721b97eb21", "List visible top-level windows (title, process, rectangle) or the foreground one; no pixel guessing. Requires 电脑操作."],
  // computer_ui.parameters.compact
  ["bab8dbbb24e0efffd400a1cd20a3e86024f42bebe0833538c68a4b7c7256f243", "Compact rows by default: ref/type/name/patterns; false adds centre, omitted counts, pruning notes. Geometry is always complete; only rendering changes."],
  // computer_screenshot.parameters.settle_ms
  ["d54f8c4976fc059cbfc1caa983935eeb00b1963de79721841c75252144b90621", "Minimum write age before capture (default 90, max 5000; 0 = immediate)."],
  // computer_drag.parameters.duration_ms
  ["85e2090a3db527a69de2269ccc3479540bc235079cd86364dfb84d1e37374a01", "Gesture duration 100–5000 ms (default 400), split by segment length; Ignored for two points, which pace themselves."],
  // computer_screenshot.parameters.window
  ["8941f8ee306e32ce19096174d2fe5fd4cb7202b1f18b05a4d3bc5c23c484a65b", "Capture a window's own pixels instead of the screen; covered windows need no foreground. `source` reports \"window\" or \"screen\" after fallback."],
  // computer_click.parameters.allow_activate
  ["82725849b7428d95b7f70753b0b507356198c3ac467bbfdbfdf0b54270effc89", "配合 `from_frame`，被其它进程遮挡时仅激活目标一次再复查。默认 false；`frame.recovered` 标结果。"],
  // computer_screenshot.parameters.stable
  ["15a83f99ca1493272b5cdefb778f95cc180ad0f9c6413db4b7c822594faf9b07", "false skips stability despite `stability_ms`; true uses the backend default. Explicit `stability_ms` wins; `stability.resolvedBy` names the deciding argument."],
  // computer_type.parameters.into_hwnd
  ["7c26ec5801fdbe42b18fdf17f66b1f49aba254bf2fff82f169914f6004cb0fcb", "Only send if this hwnd from computer_windows receives input; a changed focus/dialog mismatch is refused before sending."],
  // computer_observe.parameters.include
  ["8a4720cda2f256d08c62f179e529e7a3dbb56a123c571b2cbc1ab16dfe6dd7fb", "Collect only named components, deduplicated; default ['shot']; `include: ['shot']` never walks UIA; `text` shares the tree; `windows` lists them."],
  // computer_actions.parameters.screenshot
  ["466a8bcf5bc75ccb7d2cda51b7a82f093028e827b6bf2bd0da3ea9810f72b6f2", "true captures after steps instead of a separate call. Omitted means no trailing capture; a screenshot step implies it."],
  // computer_click.parameters.from_frame
  ["ceeea58088af72429d4c1bb9c22929062f1821767a5d4f272ff2a7db6cb6eecc", "Frame id from computer_screenshot; x/y are image pixels projected to desktop. Gone, re-owned or outside frames are refused before the click."],
  // computer_drag.parameters.continue_from
  ["6cc14a4e55ba424e48d80be2c00601be1de422fd35efecab47cedbed7828f040", "An earlier drag's `handle`, like `from_last` but explicit; a nonlatest or expired handle is refused: `DRAG_HANDLE_MISSING`/`DRAG_HANDLE_STALE`."],
  // computer_screenshot.parameters.captures
  ["5687cb5690d2b37c66dd3ece3c0d07291c58e3d4220f0ecd48a46cebcc9e1b81", "'self' (default): window; 'related': adds owned dialogs/menus/tool windows. Needs `window`; default 2, max 3 frames."],
  // computer_screenshot.parameters.deliverable
  ["9cc3c9ba456f63872829fddd8f3eb7e0548f29872bce6ce21618ed391271fcbd", "Keep evidence beyond turn-end cleanup: copy to plugin store with id, sha256, owner, expiry; reply `deliverable.url`."],
  // computer_ui_action.parameters.action
  ["ed268ddcba9b147f87ac3b9005cdfd6c355cdc4aabec0a278a501ca6439a3626", "Enum action; window patterns need no foreground or synthetic input; 'legacy_action' = MSAA default action; also a computer_actions step."],
  // computer_drag.parameters.modifiers
  ["443334c4d55f31260ef9d951e57599d10c36b2681778ad3d0f225f6a6826807c", "'+' chord held: 'shift' extends selection, 'ctrl' copies instead of moving. No UIA equivalent, so modifiers are the only option."],
  // computer_launch.parameters.refresh_discovery
  ["76991e407b30f409ac813ec9f5313b5fa8152a50b0a3fcc9683196c7d68273aa", "Rebuild Start-menu/app/usage caches before resolving (default false); otherwise kept 60–120 s. Refresh after installation."],
  // computer_actions.parameters.save_path; computer_observe.parameters.save_path; computer_ui.parameters.save_path
  ["6f6a996bc7bf8b7707b8166e39cd4eecbec2db42f26d5819281f7b83c038dc7b", "Absolute save path for this capture."],
  // computer_windows.parameters.limit
  ["2fc990debf49a7048624602fd1ce46b7ee3f705213f7f13d327f17d9b65572ce", "采集上限，默认 `windowCollectionLimit`，未配置不截断；截断时 `collected`/`collectionTruncated` 报结果与续读。"],
  // browser_state.parameters.representation
  ["cbf8acff9609175a4e1f1abb3a66cddecccb2e7426aca33f71967b58ae7613f1", "`state` 默认读结构；`screenshot` 走 CDP 截像素；`both` 两者。截图为 CSS 像素（`coordinateSpace: 'css'`），非桌面像素。"],
  // computer_screenshot.parameters.stability_ms
  ["195930498d5b49e1fb261d9bcb997d3b34c4f272e529be1bc1834a4ce65a0e7a", "After a write, keep rechecking stability before encoding: default 0, max 30000 ms. Reported in `stability.state`: `stable`, `timeout`, `disabled`, `none`."],
  // computer_browser.parameters.op
  ["9f8bc92ed5af0e0a29a3ca991ec057bf36c52a66ab6e792afe1fdea00a398c53", "`launch` starts; `state` reports this session's instance (Default); `show`/`hide` show/hide it; `close` closes and forgets it."],
  // computer_ui_action.parameters.prefix
  ["e2bc9915be8e02685009574f0f264ce88e1c8a3bb2b8924240896bf5c9f78395", "For 'select_text': required text immediately before a match. Ambiguous matches are refused, never first-hit guessed."],
  // computer_drag.parameters.from_frame
  ["f1cc48d57c1bc20619f84efaae5420e64ffed20f749024aa5e81dc80d9f9ab9f", "Frame id; see computer_click.from_frame. Both ends project before movement; stale frame refuses the whole drag instead of a partial gesture."],
  // computer_ui.parameters.skip_empty
  ["01dbfcf64b7bd14b35dbcc0b1391509e51dcf1685de47561323162afdce6cb64", "Omit nodes without name, automation id or patterns (scaffolding). Default true; false gives the literal tree."],
  // computer_ui.parameters.patterns
  ["28dcb7a89c0bdb6aed8888b46a3fd6c4183c0660cec699803603e674bfa3ac01", "Probe invoke/value/text/select/toggle/expand/scroll_item patterns. Default true; false is faster, names/rectangles only."],
  // computer_actions.parameters.scale; computer_observe.parameters.scale; computer_ui.parameters.scale
  ["a28a55bd65db53436283fb9e69831924a33439c163bdcc1f0ab26141d0ff9b0b", "Scale before encoding; default 1."],
  // computer_screenshot.parameters.scale
  ["db688de176aa0662de40d309bb9806e830329f39aa9e60c8019b060e8b25cc51", "Scale before encoding: 1 (default) keeps pixels; 0.5 halves edges, about 1/4 bytes/tokens; envelope reports click mapping."],
  // computer_observe.parameters.timeout_ms
  ["ed74cb3b39e6f9215511f66100950eea9e3dbe766f821b8dc031cc514b351579", "Whole observation budget: resolution/pixels/tree/text; default 20000, max 60000 ms. Unstarted part reports `timeout` instead."],
  // computer_scroll.parameters.from_frame
  ["d94fe16946449cebec73dc4b6e8526827894ca4287929756cba1c1c9e2d71e93", "Frame id; see computer_click.from_frame. Aims the wheel at a captured panel; wheel input goes under the pointer."],
  // computer_screenshot.parameters.require
  ["c63f0e93aa71196a60990e30371684da01a21d20629947d377bb72b0cde295b8", "Only with `window`: refuse if own pixels cannot render; no downgrade to screen capture."],
  // browser_state.parameters.events_since
  ["0b542f7c1f37d6a35515cd8080eb8a0e86069881f5f87db9800b27a0e784558b", "读本会话此序号后的导航/对话框/console/异常；eventsCursor 续读。时间相邻不证明因果。"],
  // browser_actions.parameters.steps.items.properties.ref
  ["4d45672f020139fae4e4de6734ffb07913e273a06027087a5d2a1c66fc67fd2e", "click/fill/type/upload/scroll/hover/press/select: browser_state ref; validate connection/target/frame/document before use."],
  // computer_screenshot.parameters.surface
  ["c0211e5dc049f165f14f0c1aaa5b36d20eb9946c15e2783513091b90bff9a7bb", "配合 `window`：'window' 默认整窗；'client' 取客户区坐标。`windowRect` 仍为整窗。"],
  // computer_click.parameters.prefer_a11y
  ["e7b5b0152ae670d75ec100f3a4f7717dd7418fea1b217f1607da97dc38e9c413", "UIA press first if possible (default true). Chorded/multi-click always synthesizes input; no accessibility equivalent."],
  // computer_ui.parameters.filter
  ["63d17f9f2ffe7a9cc2219a44aed3c653d731883c3d74d550c56ab1d9f375bbf0", "Case-insensitive backend substring over name, automation id, control type."],
  // computer_paste.parameters.restore
  ["3aee1e4b0f264fcdf2ae009ce70bee62c1721b1d7109a12796c6346e819692a1", "Restore clipboard (default true). false to read the pasted text or keep it for another paste."],
  // computer_screenshot.parameters.region
  ["6e99d9ae64d46a09ff2597d8f6cc8a1ef805fa2e768660e874e8a8c402000230", "按原分辨率截矩形：绝对虚拟桌面像素，越界裁剪。给 `window` 则裁该窗口，被遮挡仍可读。"],
  // computer_observe.parameters.app
  ["82039e28d71ca7120f56104dc810dd36f238fb0fbeaa59837ce2cfc1ab2e79a7", "Resolve one process-name match, case-insensitive, `.exe` optional. Several windows: list candidates, then pass hwnd."],
  // computer_screenshot.parameters.save_path
  ["d061e71315b736c968a57ddd80787ff5cdf1e707c45131a3e24c8661f670fe22", "Optional absolute save path. Extension selects format unless `format` is supplied."],
  // computer_ui_action.parameters.max_text_chars
  ["23dc27bcb724fd709162a34c6d1cc663907280b8aa228d3f313dd58a9092cb0c", "For 'get_text': return up to 20000 characters (default); 8192-byte ceiling also applies. Any omitted text is reported."],
  // browser_actions.parameters.steps.items.properties.allow_foreign
  ["a445ea5ba60308b662ce68df713719b933c9adbf4695d7dcd8f64ac5b0e3d760", "window restore: include windows this plugin did not hide; default off, otherwise it could raise a window never hidden."],
  // browser_actions.parameters.steps.items.properties.tab
  ["0e4f0e16046287aff70a93eababed848eece1f24e2898f68175346f4c98c3f90", "tabs: step target; defaults to the bound tab. Separate from call-level `tab` binding."],
  // computer_click.parameters.modifiers
  ["53585696da7452bc87fad39bb79389583ce5623ffb5c4c01e7074a79fc49e831", "'+' click chord: 'ctrl' adds selection, 'shift' extends. Held during click, released even on failure."],
  // computer_windows.parameters.snapshot
  ["b5065ae295e0fb952f3ec659944a7d68e82ad8ea682c271a20adb23ed0ad430e", "Earlier paged snapshot id. Pages use its frozen list; later window changes cannot skip/duplicate records."],
  // browser_state.parameters.view
  ["22fe650a1d97fa894e3850f6684c4e9c2b1dd088e1a8729bfb3e87f922adb73f", "'tabs'：未绑定时默认；'ax'：已绑定时默认，无障碍树；'text'：可见文本分页；'dom'：诊断大纲。"],
  // browser_state.parameters.disable_diffing
  ["0cd9b985a9cb56c38a9000d7665d207a54557b525f1350e8ddb2683e34c65ce7", "Inverse legacy `diff`: `true` gives full trees. Both accepted if consistent; contradictory values refused."],
  // browser_actions.parameters.steps.items.properties.op
  ["fee71c64924b46a3d2e461f2357d375773c8b4af791271d699be4f37eb19e741", "window: operation (default `state`). `map` maps a target's browser window to desktop hwnd."],
  // computer_actions.parameters.steps.items.properties.allow_windows
  ["2ce3579559117c54eb6b2f262b89c98de7584818ef21bd9100365747b54863ff", "从帧出发允许的 hwnd；其它遮挡以 `[TARGET_OCCLUDED]` 拒绝。`computer_help`: `steps`."],
  // computer_windows.parameters.max_bytes
  ["bb03210c1b593b2c61320f216aa3514ac8ed54fcf8cc7d6e95b477deea3b5d08", "UTF-8 budget: return only whole window records plus cursor. Omit for the full list."],
  // computer_screenshot.parameters.format
  ["327a75a04726aa7d4056a2d694f89557c2429490328a7a39bacf3912942cf983", "'jpeg' (default) keeps text readable at about 1/4 bytes; 'png' for lossless detail/exact colors."],
  // browser_state.parameters.filter
  ["97fad266b6fa60ccb8355dc2f94f3c77d0a10b2a4f5d3ddce462ab2b2b364ea6", "role/name/value 忽略大小写子串过滤。整树仍采集，只返回匹配项；`collected`/`returned` 分开计数。"],
  // computer_click.parameters.verify_content
  ["f3f58d37f1d7bd66856eabda27f0a4b96f620a8c2c212e58caf57b2e123b829d", "With `from_frame`, false skips current-content checks; animation always looks changed. Default true."],
  // computer_screenshot.parameters.clip
  ["6525584410cd354470aa789df4c69c6de93bc2ebe9c305674a0cd20406df8745", "With `window`+region, keep in-window pixels if out of bounds; default false refuses; reply describes the crop."],
  // computer_actions.parameters.timeout_ms
  ["3a6c78148bcf440df7224fe61bc2616be2ab746314c47e9cb93b39ef9a14a494", "Batch `wait_for`: keep checking before timeout (default 30000, maximum 120000 ms). Timeout reported in `waits`, not thrown."],
  // computer_actions.parameters.format; computer_observe.parameters.format; computer_ui.parameters.format
  ["41ed26c74a5edb2450f3a505d0eee3759993699cb70f15bc2acefa2939629469", "'jpeg' default; 'png' lossless."],
  // browser_actions.parameters.steps.items.properties.verify
  ["330d1109482812d4d517b499e82d1780dd5d5e4e1c3f878ff9387ccdb6ba5c34", "click/press only (never fill): `{name: \"…\"}`. Omitted: reported `not_verified`, not success."],
  // browser_actions.parameters.state
  ["8ef4f4ec10efb2b38e7beac19d244d5f26375477b55cbbc8046b74cbe265e7e3", "true returns final page state here; omitted skips trailing read. Use at decision boundaries."],
  // browser_actions.parameters.steps.items.properties.reset
  ["f43f21df836a4aa0164b630654d80058c6c08bdb68031fa08beee725060c12ce", "viewport: true clears this session's override only. Other overrides cannot be queried; leave them intact (no report)."],
  // computer_drag.parameters.allow_activate
  ["50aa08549a2fb1e96426aaa4c959bf85df03e7e61986e3e41453ddec02cb5b87", "With `from_frame`, activate once if another process covers the start point; default false."],
  // computer_drag.parameters.allow_windows
  ["332009bdde8e12ba3cd3a221247401c0904da75b01ef72199bc74dadb6995c05", "With `from_frame`, extra allowed hwnds; check both ends. See computer_click occlusion rule."],
  // computer_actions.parameters.steps.items.properties.condition
  ["fd972efe4a447e985be241f676b47412b1fff983bf7eb25f5fc01c49f7982fc0", "'wait_for' condition; same schema as `wait_for.condition`. `computer_help`: `steps`."],
  // computer_actions.parameters.wait_for.properties.any
  ["72f0621e28bb23da5a65058cfaa5a6e49728db7ec34cf88a1876f310942056d6", "'any': one true wins; otherwise unobservable = unknown. E.g. 'either the export dialog or the error box appeared'. `computer_help`: `batch`."],
  // computer_actions.parameters.wait_for.properties.stable_ms
  ["cd73b3053ad3335bfe6e515f1932b4dafea410f63ca6c9fd03fad1d0f40a8b27", "Hold condition this long before success (max 30000 ms). `computer_help`: `batch`."],
  // computer_actions.parameters.steps.items.properties.action
  ["396bc4c5bc0d76391bd81e326f49be7a705e2efaac5ff57817c9b504a5ac9e94", "Enum action; other fields match their single-step tool. `computer_help`: `steps`."],
  // computer_actions.parameters.steps.items.properties.timeout_ms
  ["55c34f8c222d79300bcb97d0270fa8a809f96ed1e1c82a0a81054eeea6d5c417", "'wait_for': keep checking, default 30000/max 120000 ms. Timeout reported, not thrown. `computer_help`: `steps`."],
  // computer_actions.parameters.steps.items.properties.poll_ms
  ["e93bb1394acab767868b5263e5a5b254d8e77cf800c3d1248c7f7a80d086459f", "'wait_for' poll: default 120, range 20–2000 ms; first check now. `computer_help`: `steps`."],
  // computer_actions.parameters.steps.items.properties.allow_activate
  ["6e6ef393d0904e6537618f9acbd435acf7cb97798eab5e45e8a25c655504137e", "Frame obscured by another process: activate once, recheck (default false). `frame.recovered`. `computer_help`: `steps`."],
  // computer_actions.parameters.steps.items.properties.ref
  ["6e0ac87fc4a0eb0b3ea1debbf4687aede7c60af359f4ef71cf90b0ca9fe9dfef", "UIA: computer_ui [s#.#] ref binds the element; same resolution and [STALE_REF] rules as computer_ui_action."],
  // computer_actions.parameters.state
  ["6214f8e9187c7e1f8d9761a8c6c516013684cd2250877297516676c455adc6a3", "Tail UIA read returns final state; computer_ui keys, `{}` = focus. `computer_help`: `batch`."],
  // computer_actions.parameters.state.properties.text
  ["f9140c049c34365f6a476717d1e10fd68f3202fe1f959b994cdd3a1ea8382256", "Tail `text`, applied as computer_ui: `{}` focus/selection; document/selected opt in. `computer_help`: `batch`."],
  // computer_actions.parameters.wait_for
  ["dc00205f1b1ce6f8033392d08d49f164f6183873f3a18da1107e28857189bda3", "Wait after steps, before capture; default 30000 ms, result in `waits`. `computer_help` topic `batch`."],
  // computer_actions.parameters.wait_for.properties.path
  ["05ee8259fe03bbd5e6b89273518e3487600328c38e41ba5e7ce407a457e3ea90", "File condition path (download/export/log); existence alone is insufficient. `computer_help`: `batch`."],
  // computer_actions.parameters.wait_for.properties.parse
  ["17529c640ef90e5ce01a2b975966e1cafad433e02a0451248029f27669d6933e", "Also require extension validation: zip/json/nonempty csv/txt. Unknown is unverified. `computer_help`: `batch`."],
  // computer_actions.parameters.wait_for.properties.mode
  ["d3128a7559b38481a7516703388ee6a25864daf804b6d0cb7f58513897458809", "Region `stable` (default): same as previous sample; changed/matches supported. `computer_help`: `batch`."],
  // computer_actions.parameters.wait_for.properties.every
  ["be65cf7de0733a5e90ccfd5842add78bafc6fc286bf402b799f0af9ab3cb8eeb", "'every': all true; one false wins; otherwise unobservable = unknown. `computer_help`: `batch`."],
  // computer_actions.parameters.evidence
  ["84249802f5c38c82e18f76245e02f7c6980472fd8b080939c9bd46514556ce71", "Fingerprint before/after; report changes (default true). Unchanged is stronger evidence. `computer_help`: `batch`."],
  // computer_actions.parameters.stop_on_window_change
  ["45f87982e430dbdb2da0ca066548717866e673cd4cb4d3a1f92e8851664110c1", "Stop on foreground change (default true); expected_transitions permits known changes. `computer_help`: `batch`."],
  // computer_actions.parameters.expected_transitions
  ["b0a634f2a8b8dcebedd1b5c118394a372229fe3645466000f6ee091ce31de7e7", "Match `to` hwnd/`title`/`process`/`pid`; other changes stop. `computer_help`: `batch`."],
  // browser_actions.parameters.steps.items.properties.hwnd
  ["c6b542d0dff2e16a9795481a3abdbe12460734a858e8bd7436a737f676da1066", "window: hwnd from window list; other processes' windows are refused; must be this plugin's browser."],
  // computer_scroll.parameters.allow_activate
  ["a7241e7953607b3104eb71166bdfcbf399a64dd34b927bb60e10335dd7a4395b", "With `from_frame`, activate once if another process covers the point; default false."],
  // computer_actions.parameters.wait_for.properties.max_side
  ["40b7b8b42447dd0ea6f01f30b712a0f16e8fa1658afde38cb8f300ca5d8ca8f8", "Region: longest edge before fingerprinting (default 160 pixels); larger is slower, more sensitive."],
  // computer_browser.parameters.executable
  ["22267a14547d07233f0f7a098ea86d6099cc33ff20a29774abbe4dcbeed40878", "launch executable. Omit: `browserExecutable`, then DSH_BROWSER_EXECUTABLE, then known Edge/Chrome paths."],
  // computer_actions.parameters.wait_for.properties.stable_for_ms
  ["0092a6d0924ecb8fd6daf7cdd27de86fd428732fb7dcda396c4364833ef88be5", "File condition: minimum last-write age; exclude files still being appended."],
  // computer_actions.parameters.stable
  ["2a80ecf443cb40d349aca6c0240144bef04ce50106d4ce4d41e725ca23520278", "Each capture's stability switch: false skips, true uses default budget; explicit `stability_ms` wins."],
  // computer_actions.parameters.region
  ["c5978da6becb47b6a8340d0e0d5525540d57eed62f865b178a4249cd707feb6c", "Desktop pixels by default (`region_space: 'screen'`); pass `region_space: 'window'` for window-local coords with `window`."],
  // computer_browser.parameters.profile_root
  ["eabff1bf3fc251270184d7b9bcd6599ca8e0d2928788025f869a84c0df1a912d", "launch profile root. Default `browserProfileRoot`, else %LOCALAPPDATA%\\dsh-computer-use\\browser-profiles."],
  // browser_state.parameters.tab
  ["8573e993baf2e86ff74a20459e222dc2cdfce80ac247d9825d999dfb7523685b", "`view: tabs` 的 target id 或列表序号；读取后绑定本会话，后续可省略。"],
  // computer_launch.parameters.wait_seconds
  ["f67e1ccefaa2716931a4b5da821b406a93ecac884578fa78360cd6f476157059", "Window appearance wait, default 8 s, maximum 30; window may appear after process start."],
  // computer_actions.parameters.steps.items.properties.dx
  ["576f8bb922f8f7bb6fea03b966c596fc07ea2177a209976318c965f3760225cf", "move relative x for locked/recentred pointers (canvas/3-D). Excludes x/y and `from_frame`."],
  // computer_browser.parameters.port
  ["1ac0db2fc75a68412f58b11b2946b7a2bf623a2e84ee1acae9322c7bd946a826", "launch debug port; 0 (default) lets browser choose and record the endpoint in its profile."],
  // computer_actions.parameters.wait_for.properties.process_exact
  ["219b9cd3ffc7833d11d9129fe6e610e30b3a3539f6d014f457eb55b9ce87fa61", "Window: exact process name, case-insensitive, .exe allowed; notepad excludes notepad++."],
  // computer_ui_action.parameters.class_name
  ["82107ba8a8203972b461cc61ec54eddb9f112fecce60886f35b6a0dea14308b5", "Exact control class reported by computer_ui; fallback when name/automation id are absent."],
  // browser_state.parameters.limit
  ["51a5cadb7beaa97a97cf74af394c9c7b16979647466145200557569b4b229ea8", "标签采集上限，默认 `tabCollectionLimit`；`collected`/`collectionTruncated` 报截断及续读。"],
  // computer_observe.parameters.max_bytes
  ["03d256fe1cc2779471bfe0392d30befb78852b00707f9db0e578a0e83b965343", "Text UTF-8 ceiling, default 8192; page window records, never split a tree."],
  // computer_actions.parameters.steps.items.properties.surface
  ["9877516179ab8377f77ab276cf7a2d4b87081450050e1b7bdb333ee0a1f32bf2", "screenshot with `window`: 'window' default, or 'client' crops title/borders/grips. Overrides call `surface`."],
  // computer_screenshot.parameters.delay_seconds
  ["dc431fbb3909969b510cd7602d0e68959acc62389f7e3f4290eedb1dbaa74573", "Wait before capture, after prior action, for the app to settle; maximum 30 seconds."],
  // computer_help.parameters.topic
  ["5dd9bfdebc0401fa7fec05b007910c5f25ea63d685a2eccfe765167d78d1f2a9", "Topic: overview/workflow/errors/policy/observe/host/retries/compatibility/api/steps/batch. 'overview' indexes all."],
  // computer_actions.parameters.wait_for.properties.is
  ["1efb52172fcedce22eb650df5e2a7f3362c56fd1f36bfd6058bc134af40e3414", "'absent': window/control gone; not: value no longer expected. `computer_help`: `batch`."],
  // computer_actions.parameters.wait_for.properties.expected_digest
  ["27c9aa71687f9960201b8cd73b4147fde130f2f1d82bf1477491440a16bfab33", "Region matches: expected fingerprint; `digest` returns compatible values."],
  // computer_screenshot.parameters.display
  ["8a1f0a218a6b1b6c27ccf5d90f2bf6144de6be00d3e4957cdfa9e32878173ff8", "Display index reported in envelope; 0 = primary. Omit for primary."],
  // computer_actions.parameters.steps.items.properties.verify_content
  ["a803d3e7fa9bd38fa7af7139417e36a7256034b94f4cf66b0790fb070ffa3ea6", "Frame content check: false skips; animation always looks changed. Default true."],
  // computer_scroll.parameters.allow_windows
  ["90f3535f6e1b1b26aa976d6a0b2f53bae1ed5b2badae36e33df32a1b299985b1", "With `from_frame`, extra allowed hwnds for scroll; see computer_click occlusion rules."],
  // computer_observe.parameters.filter
  ["84935825a3cf2573d1751ac6d76d43f5362fd4c0166e19366aa9280f69a4dac1", "`tree`/`text`: case-insensitive name/id/type substring; same as computer_ui."],
  // browser_actions.parameters.timeout_ms
  ["27afa89c7f9772e7dd845c56531780edb9c68c6a450453c13f7be01aa49c654a", "Shared budget (max 60000 ms); default 15000, extended for waits."],
  // browser_actions.parameters.steps
  ["303b69ea75dc073ad15214445c3817117848fed9ca6d4caebd13694fba829f29", "Max 20. wait_for: condition and optional timeout_ms. wait: seconds or ms."],
  // computer_observe.parameters.text
  ["a677a010d4daaed430bde837692b62e3e9a7737d00b721715ce6476f2b531f91", "With `text`: computer_ui `text` fields; `{}` = focus and selection."],
  // computer_stop.parameters.disable_capability
  ["b949490bb283c720c6f8b4e7206208a2d5fd0d25990b9d42619fd783292fcb02", "Revoke session capability until user re-enables it (default false)."],
  // computer_observe.parameters.text_target
  ["52d5d0494cc4616a105fc63be0dc927837637ffb9d171f7982c34ffbbd6af2c7", "With `text`: `ref` or exact selector; same as computer_ui `text_target`."],
  // browser_actions.parameters.events_since
  ["9e8bd8287a5a6fcf7d6fc9dbbfd8a7285e04e3c4c50fe01c1ef3ff1f6c60cb67", "Return connection events after cursor, concurrent; no causation guarantee."],
  // computer_windows.parameters.ndjson
  ["349f593fe67c773d94e2ddfd207993367b4a040b981dbf74d3171a845c9ea55e", "仅平铺模式：首行 meta，后续每行完整窗口；value/游标不变。"],
  // computer_help.parameters.max_bytes
  ["546ddabd838013907c91dec2567402a711598b5bfd6efb311e23cea552518bdb", "Text UTF-8 ceiling (default 32768); truncation counts omitted content."],
  // browser_actions.parameters.steps.items.properties.value
  ["2413abe54199d4b37b77b61613f977e882c50128ea7d971454b81841776fe16f", "fill/type/select: field text; dispatches input/change events for frameworks."],
  // browser_actions.parameters.steps.items.properties.timeout_ms
  ["3c56713f5d9dd371e0e2951f939577e872686acb17074963452b0817b7b2369e", "wait_for / upload chooser: 250–60000 ms, capped by call budget."],
  // browser_actions.parameters.steps.items.properties.seconds
  ["9cef5548963c529409e871358271daa689d4b1681a843652a77ca275c8fadb84", "wait: 0.05–30 seconds. Use seconds or ms."],
  // browser_actions.parameters.steps.items.properties.ms
  ["0d6dc0d64d33686821cf0e3c5a6c9294058e5e1aef87ec26db990a40fe1b83d0", "wait: 50–30000 ms. Use ms or seconds."],
  // computer_windows.parameters.include_minimized
  ["0f1662684a9f03eb1e4160671042fe3a198ec344622dd94ba14d8cce6e7122c1", "Include minimized windows."],
  // computer_actions.parameters.wait_for.properties.min_bytes
  ["b6fc79761d24a4f038fe14f9d918841ca7072ec0472f792687e5416c91bf781a", "File: require at least this many bytes, beyond mere existence."],
  // computer_actions.parameters.wait_for.properties.rect
  ["e7333752d4f0cc1616444dab91f350c7d67e378e0125ad9737f22efe3d7248e9", "Region screen-pixel rectangle; selects pixel condition. `computer_help`: `batch`."],
  // computer_ui.parameters.max_depth
  ["54414b727832a787f00d5c410eb5211693801085d3fe47807b665cff1e159bfa", "Depth 1–10, default 5. Ignored with filter: search all descendants."],
  // computer_key.parameters.hold_seconds
  ["6f404757a70675cae49afeb2c16a4da0ae3b39680d5d698c5e36761c9b4b94f8", "Hold chord continuously, then release; maximum 10 s."],
  // computer_ui.parameters.since
  ["956d851d0f0231f8d90a2dcee770a19e0faf27c226b9b77a4146635358a35d9c", "Prior snapshot id; Only changes plus `delta`."],
  // computer_actions.parameters.wait_for.properties.contains
  ["544ef79ec0a7192c8839ecbfe4621765bfb6f4b06f2ae2006977797036c632c5", "Text condition: text required in window controls (result/status/error)."],
  // computer_actions.parameters.steps.items.properties.from_frame
  ["4dbd20377466aba8abc1d455f9418b8834197694743889b71e107c05f2312bf0", "click/drag/scroll/move frame id; recheck/project. `computer_help`: `steps`."],
  // computer_scroll (tool)
  ["9d5603789de1b94a72ba32c72736ea8035d69af45ef01ba0966ec06536832e15", "Scroll wheel, optionally after positioning the pointer. Requires 电脑操作."],
  // computer_actions.parameters.state.properties.since
  ["86da2183b1770b6e6b7f34c1668d11a50aac4a031e2711184f7b93fbdc27a5d1", "先前 `snapshot` id，用于增量读取。`computer_help`: `batch`."],
  // browser_state.parameters.events_generation
  ["a4c32a8edf851c7d5f424bee15dcfecc1f6b8c89bc87a7744ff84c83c89f92e1", "`events_since`: prior `eventsGeneration`; reconnect reports stale/no events."],
  // computer_actions.parameters.stability_ms
  ["c11614632474782cbc5df17021a21fe06e9c87b3881429fda6fadd877d0359c9", "Stability: keep checking; default 0 off. See computer_screenshot."],
  // computer_actions.parameters.steps.items.properties.prefer_a11y
  ["781b2f0299cc6fa4c9e2426ddeaaf4bde270a8da2469202a03752b58b66e9f99", "click: UIA first (default true); chorded/multi-click always synthesizes."],
  // computer_actions.parameters.clip
  ["0524176008a347a48fef4776da11db9255176554b6e6e5f2828c19041b223cd8", "With `window` + `region`, keep in-window portion instead of refusing overflow."],
  // computer_screenshot.parameters.max_captures
  ["34222c7a70e02dd38821d76b79a33a7d860819bfceefb116105c22b25a625351", "captures:'related': popup-first; default 2, max 3 frames; 1 = frontmost."],
  // computer_actions.parameters.wait_for.properties.match
  ["8279670beacea4ba6e00067761adb038c367e493b59a426a80ac0f455d2ca292", "Value comparison: default contains, case-insensitive; `matches` = regex."],
  // computer_actions.parameters.steps.items.properties.x
  ["84c57d3a77a2b0a4ff5d0f22c7e93327a3363c58aa0d1e3bdc28c626b277baa7", "click/move/scroll x; absolute, or image pixel with `from_frame`. Scroll positions first."],
  // computer_ui_action.parameters.selection_type
  ["97086567c4db96a9b4a7fcf33dbcee4e85bf0e0f589b3c87112a7e37b43c330a", "'select_text': select match (default) or collapse caret to start/end."],
  // computer_actions.parameters.wait_for.properties.title_exact
  ["f3523083f07e1235957a00e36a864d967106956b0472e1e8954ae4636ccfeca7", "Window: exact case-insensitive title. With `process`, both must match."],
  // computer_ui.parameters.text.properties.document
  ["f301845857352eea869ae16e9d38d424e152c8a2ad5e51255859694e52302879", "Read target document within budget; off unless requested (expensive)."],
  // computer_actions.parameters.require_window
  ["268e308d5d8dbd034981407428decee8a8cd32bc9d18bd29d24d5a0545dd858c", "With `window`, refuse instead of falling back to screen pixels."],
  // computer_clipboard.parameters.op
  ["d8d729e65d71c18aeb11e0bdc52acd61f757068ce3eecc041c05d3427c26894e", "'get' returns clipboard text; 'set' replaces with `text`; 'clear' empties."],
  // computer_actions.parameters.steps.items.properties.text
  ["a69607034637b05a1c5c5f9398ac43eec5c0bde63526a6abc8e79bc5e399cc93", "type/paste: Unicode input. select_text/click_text/locate_text: target text."],
  // computer_observe.parameters.deliverable
  ["863e60b7fa80ea72b53440d6efd3a597ae81ba4cfae3fd94b9b444783590f41a", "`shot`: keep copied/hashed/expiring evidence; return `deliverable.url`."],
  // app_launch.parameters.verifyWindow
  ["310fe7aca19269f82ab99b4079330699ed3e4b187375b5c2c5357ed2284c8a50", "Find window before replying; default true, false = fire-and-forget."],
  // computer_drag.parameters.from_x
  ["8f073b12a6e8c2350e4133e9fca6b79de5a71cc643afebd95f7878d342ca1f07", "Start x: absolute or `from_frame` pixel. Required unless `path` given."],
  // computer_drag.parameters.from_y
  ["c8676c5646413775e229daed405f01eeaf16a775fa7116e0443479ed9e4e955d", "Start y: absolute or `from_frame` pixel. Required unless `path` given."],
  // computer_scroll.parameters.x
  ["e3606bb7a318ad471fc9af592f6d29bdfb16f02f7511a6d4b3682d074aaf3658", "Optional pointer x before scroll: absolute or `from_frame` pixel."],
  // computer_scroll.parameters.y
  ["bf9d14aac988555c7344f3df96bd7de431714cc5d3605ad287bf93a92637e554", "Optional pointer y before scroll: absolute or `from_frame` pixel."],
  // computer_observe.parameters.max_nodes
  ["de933a919022a28eb0808264388d50d6e0a7d97ee3d93a74fd6456413f507f39", "`tree`: desktop node budget 10–1500, default 250."],
  // computer_ui_action.parameters.control_type
  ["bf4a849660c976f20d0d5f30af32f49462d450f8a0b774bbad185fd275f84391", "Control type to require: 'Button', 'Edit', 'ListItem', 'MenuItem', 'TabItem', 'Document'."],
  // app_launch.parameters.kind
  ["2c8341aa145e5e27d6a14d4b50fada7a4712c63f7c5a65fbaf60fe4b022b8c1d", "`store`: launch Store/MSIX via shell instead of a binary."],
  // computer_actions.parameters.steps.items.properties.on_timeout
  ["174ca9b9876ea3500601a500f193639df574a155744ae80bafbd5ba62f5d4009", "'wait_for' timeout policy, stop by default. `computer_help`: `steps`."],
  // computer_actions.parameters.wait_for.properties.enabled
  ["94a8fdf6cbe25de1c65b8b5016ae74d6f0bd603a680ee80bfaaa8aceb10c5086", "Control: also require enabled, not just present."],
  // computer_actions.parameters.wait_for.properties.visible
  ["53884d485723768d02785622c942786b9421ca8249f37bab3efbe2e7f0d17c38", "Control: also require on-screen, not scrolled away."],
  // computer_drag.parameters.to_x
  ["8e7049df074aee7f3ebfc3a84eb7562268a299ee6565af9482edb30731771081", "End x: absolute or `from_frame` pixel. Required unless `path` given."],
  // computer_drag.parameters.to_y
  ["a34e6ac9698d5c6803d89044893fb1de9a5d526e985fe4a995a51674d74d7c2c", "End y: absolute or `from_frame` pixel. Required unless `path` given."],
  // computer_launch.parameters.target
  ["e302050a23473d7757d76e54f9c06a26b58c7f289e9a02bf5b7717d2d5a6e986", "App name/path: notepad, C:\\Program Files\\App\\App.exe, 计算器, Photoshop."],
  // browser_actions.parameters.steps.items.properties.device_scale_factor
  ["b792db645fa7c5bc51d24f881991d236d4ebca964b77493e6e3afa23df00c375", "viewport: pixel ratio 0.1–4; omit to keep browser's own."],
  // computer_ui.parameters.name
  ["62f37941deef04d42c02e05970de9a87272e33d62f8549f15d249f986e690d10", "Exact accessible-name substring only; the fastest narrow search."],
  // computer_ui_action.parameters.hwnd
  ["2b2ac57ba8036d55ff852fb2f21b9b2a5a5058320222a021db4313b78de36f44", "computer_windows hwnd; Omit for focused window."],
  // computer_ui.parameters.text.properties.focused
  ["1654136648f2e47b0f7230ae7eb60ccce8c00b46b99f29a000218dd7f6fd1b43", "Focus type/name/value line; default true with `text`."],
  // computer_screenshot.parameters.caption
  ["bae9e821d4b3c0a8e2a902f9c11c05548b93fae8a76d35cd0f2d52eaddd01364", "With `deliverable`, reference caption instead of filename."],
  // computer_key.parameters.repeat
  ["a0374e4cf2f5b6cb6baa8816538f5e064a567ab14ccb7ca1f56ae4fdce0cd4a8", "Chord count 1–100, default 1. Ignored with hold_seconds."],
  // browser_state.parameters.max_chars
  ["156215493d4ade3597a53dcd1a1961f4836ed68640853dca57f72fa6ab5e5ef2", "`view: text` page-applied character budget: default 6000, maximum 20000."],
  // browser_actions.parameters.events_generation
  ["de5bf1e635b9bc6820068fa40c5630a9d85356697c39972a37634c03f18d4b99", "Prior eventsGeneration/eventsWindow.generation; stale cursors return no events."],
  // computer_ui.parameters.hwnd
  ["df0cfcbf0bfd492c6711cb4989076785f6b219d84327e261d5682e3db21b40b2", "computer_windows hwnd; Omit for focused window."],
  // computer_actions.parameters.steps.items.properties.modifiers
  ["0fe0aca9cd1b2540fd581cf82b56582d818f066741152e9a68cf2b3376d23090", "click/drag '+' chord held during action; 'shift' extends selection."],
  // computer_windows.parameters.cursor
  ["f2d5c5549f5e40a2b58c0c7a4e3be3e9a8e3d7949249b2f2caf5a28c881df086", "Prior reply's position within `snapshot`. Requires `snapshot`."],
  // computer_browser.parameters.timeout_ms
  ["78a07cb892103217ebee34445d59f69f9b82e176174a9263910789063ef9cf97", "launch window/endpoint wait: default 10000, max 30000 ms."],
  // browser_state.parameters.max_bytes
  ["bb1b6e35060d1e600881e91bfa4f97232749f2318bd6bfe3b0e2ffb664b5c637", "`view: tabs` 字节预算，默认 4096；`snapshot`+`cursor` 续读。"],
  // browser_actions.parameters.steps.items.properties.condition
  ["3c3efd26fee342e06cb1b2abe2ebac449f93ef132360e88b3e1837f9262ab8eb", "wait_for: name/text (at least one) or URL substring."],
  // computer_screenshot.parameters.all_displays
  ["5a943b1d613ac54091227f943b0318495c8eb317363fb2aac9fa8df8f19fca43", "Capture all monitors instead of one display."],
  // computer_actions.parameters.steps.items.properties.stability_ms
  ["f111acee793ef108749e81d03909e448335786b4b44af4bb01c7c6bb2bae21da", "screenshot: this step's stability budget, not the whole batch's."],
  // computer_actions.parameters.wait_for.properties.process
  ["fd2e653498964eecb8c021a0b328fe52668ac1fe6985452b3c08f5e9e0d4caad", "Window: case-insensitive process-name substring, e.g. chrome."],
  // computer_observe.parameters.patterns
  ["dc30a3f3bc90f57111b6b2cd89e882da9dca7e05a067f3a184f8830737f96c25", "`tree`: probe node UIA patterns (default true)."],
  // computer_ui.parameters.max_text_chars
  ["d49d2fa4b8156438ee871d269704c00e29bef67ebd4553b9df771241954de02e", "Shared text character budget: default 2000, maximum 16000."],
  // app_launch.parameters.target
  ["500665043824ab0f265e4d242db572ad461b73d9e710b22d6cc0f415b2a4acdf", "Absolute .exe or shell-opened document/URL/`shell:` target."],
  // computer_ui_action.parameters.automation_id
  ["ac0558f75c35985e61841e00d4be1dcf0eb2e7579355981ff69f8454086fa16e", "Exact AutomationId reported by computer_ui; preferred stable selector."],
  // computer_actions.parameters.wait_for.properties.hwnd
  ["1f574b9371f31476b04e762ddf40c5f51ecd67d5f5ba4fd6056c35bd51c53fdb", "Window target; omit for focus. `computer_help`: `batch`."],
  // computer_actions.parameters.region_space
  ["0878315e65e5f4ba55b06535d680210eb3b6f6256920f917e7659b3e08e3c853", "`region`: 'screen' default, or 'window'. See computer_screenshot."],
  // computer_actions.parameters.poll_ms
  ["7fd4823764d1d7a3736bb80c477e9965eb735edc35b7a624579984eca70db07a", "Batch `wait_for` poll: default 120 ms, range 20–2000."],
  // computer_browser.parameters.visible
  ["56461acaa4fea3a02550174dc41f4cf0a7b462822a5b9bfc21d78c1f7c57f79a", "launch: true visible; Default false opens off-screen then minimizes."],
  // computer_ui.parameters.max_nodes
  ["03d8e319ba4e11152b3f96a5baadde9295bd2b4c090a93a17c8611b2701a6ee8", "Node budget 10–1500, default 250. Filtered read returns fewer."],
  // computer_observe.parameters.max_visited
  ["af0bf6c7bb5b8bbd5d455f29d690f60100b9a1a4aec788fc15b7738ae1b73021", "`tree` visited-node budget; separate from output count; 0 = unlimited."],
  // computer_observe.parameters.detail
  ["4bfe0b11a8d7509a2799d185041ac50a08d8d16b85390137372a284e6ec653bf", "Image policy 'high' default, 'original', 'legacy'; see computer_screenshot."],
  // computer_ui.parameters.text_target.properties.ref
  ["a103f2a5a259658dc71e66b377e316b83afb6b7ece4adfcd7187ebd69b40d519", "computer_ui [s#.#]; stale ref reported unavailable."],
  // computer_actions.parameters.state.properties.text_target
  ["a5c359c3ddee504b87ab7359f7743a0e75498091f7c89fe1fee5d20692666089", "computer_ui `text_target`: `ref` or exact selector."],
  // computer_actions.parameters.steps.items.properties.path
  ["489d805945fd3a0b4bf576117fe9707bec378ea937ceb0a47b71de7bc79b0d1d", "screenshot: step path instead of the call-level `save_path`."],
  // computer_actions.parameters.wait_for.properties.name
  ["e16c4c3c2efbe46a871afba633278526f56405854a703fd7c6677625361fcb7e", "Control/value: case-insensitive accessible-name substring."],
  // computer_windows.parameters.focus_hwnd
  ["810afc0caa562fced0a1e4b7598012492d1c76ae3542b02765021327c986434a", "Listed hwnd to activate/foreground."],
  // computer_observe.parameters.provider
  ["198aa16dda5bc66e73cc4cc19a5b64df506162082e1e04bbda560169c576da8e", "'auto' default, 'printwindow', 'wgc', 'dxgi'; see computer_screenshot `provider`."],
  // computer_windows.parameters.filter
  ["3322608a47177932115fb5119800f76b3ea536dddcdd51d2f3ac021faf1a797b", "Case-insensitive window-title/process substring."],
  // computer_ui.parameters.captures
  ["65c70745e7f306136e48e98ec9428e14589449275ca2918f98c58add22dee0c3", "'self' default; 'related' adds owned windows."],
  // browser_state.parameters.timeout_ms
  ["8c1c4739bb9dbcc7057df0721a4cd278072185bbca7262c034765b269096f706", "Read protocol deadline: default 5000, maximum 30000 ms."],
  // computer_observe.parameters.prune
  ["7338fdbf80a732e3d411c8e8a7853b0a12fd533b21544e3d9ba3eaee44f71ba3", "`tree`: fold scaffolding under budget pressure (default true)."],
  // computer_ui_action.parameters.name
  ["042c4ede87080c37aa1d6480c2bdc9311c96458bde1a6863916572fde595a670", "Case-insensitive accessible-name substring, e.g. 保存/Save."],
  // computer_observe.parameters.max_selected
  ["3ef88ccf62c6a33bdc375983c96136b528f7c93b622127cd77d1c2c1bced48d9", "`text`: selected-item count, default 20, maximum 100."],
  // computer_ui.parameters.automation_id
  ["a2cc5a785ebfca2cfadec7b5fd9d67eefc8cb76e61d0fdf110123bc5970d8637", "Exact automation id; server query, not tree scan."],
  // app_launch.parameters.waitMs
  ["59d2e1abf9d3657cc77f2f647d01828c6fc5c9badd9ba0b486540815cc6bc813", "Window wait before reply: default 6000, max 60000 ms."],
  // browser_state.parameters.cursor
  ["ddb70b176c37b16c6c8feffddf31cd457cd9ca848f140dedae5707889ef9bf65", "`view: tabs`：配合 `snapshot` 的续读位置。"],
  // computer_actions.parameters.steps.items.properties.scale
  ["83b052ac732289e45e314d6377c30d7ade5c7e8ce2c3b7b91edc9a12a1e052e6", "screenshot: step scale; default call `scale`."],
  // computer_observe.parameters.title
  ["d53d2bb54d220fe84d2ad3bc4715c99d2b735c855290181d1c6bf90e84399642", "With `app`, restrict to titles containing this text."],
  // browser_state.parameters.snapshot
  ["fed03419659cc6de45f59ba72a3ba3dc716de16071bf0d45a427ae8e2f6165e6", "`view: tabs`：上一页 `snapshot`，绑定会话/查询。"],
  // computer_actions.parameters.steps.items.properties.selection_type
  ["97235bd2880516e423d7ffb9adc7231427a0e268b71f45da30d9b866e4eea070", "select_text: select match or collapse caret to start/end."],
  // computer_actions.parameters.display
  ["68b66e6897808edf56e2a01ff07daec60eef26f33a28191d0ca683ee0456dd3c", "Display index; see computer_screenshot. Ignored with `window`."],
  // computer_ui.parameters.text.properties.selection
  ["8b8cb04ec5fb79e3dcaefebb5b4027a73b6d3bc857d0fbd424ad1513d96370b9", "Target selection; default true with `text`."],
  // computer_ui.parameters.max_selected
  ["de1cf99ba47456b8fcc3afa0539b5e0ff58c722b5b1ce19a0750515b1c6c6d50", "`text.selected` count: default 20, maximum 100."],
  // browser_state.parameters.format
  ["8019e746124dd702464de737f6318c334040c3beb13d46a825bb66f09f43af42", "`representation: screenshot`/`both` format; default 'png'."],
  // computer_actions.parameters.wait_for.properties.title
  ["295f4b86ef6750cdd14611976e417aad90ed739cf12a6aecfe9232c9fabcc6e5", "Window: visible-title substring, case-insensitive."],
  // computer_observe.parameters.since
  ["b72eaf041832777dff16a946fa39672b2a7d58ace30178277dbb4b29e4cb1d1c", "`tree`: prior snapshot id; only delta returned."],
  // browser_actions.parameters.steps.items.properties.files
  ["a27e098f5d5be343352df7ed3a2c71daa67c1a74e57afe6ef774823f39dc1cbe", "upload: browser-machine file paths; at most 20."],
  // computer_actions.parameters.steps.items.properties.name
  ["966290f8a7e4430cf547123fca762edaff8a6e1f16e4daed530b171792203893", "UIA: case-insensitive accessible-name substring."],
  // computer_actions.parameters.wait_for.properties.kind
  ["172dc10a9217bad78b39c1cf433270c51696ed3f6ec5382fb01325f65ebcb23b", "Predicate kind; usually inferred from supplied fields."],
  // computer_actions.parameters.state.properties.filter
  ["0c9e6d6a52df0768ff0c86efc76ca866d657475b05383363778404a4924f32a1", "Case-insensitive name/automation-id/type substring."],
  // computer_click.parameters.clicks
  ["e5d2eb3fd35759768304cd3496fc4833758f345204f9c3473c9c97f44df2c0c2", "Click count: 1 default, 2 double, 3 triple."],
  // computer_ui_action.parameters.suffix
  ["be227f74a82efee9af4caac8908e8deeebc885e215379412fa075526ef7dc72d", "'select_text': text immediately after match."],
  // computer_observe.parameters.caption
  ["169cbc48d2d99240b2fbbbcdd6cd649500ed132620e0eb9aa7204c83c4a65aa5", "With `deliverable`, reference caption."],
  // computer_observe.parameters.max_chars
  ["0344bdaca6b588484d37c0f19c4d95c33d057a3148fa3e84311cf75f1a1d2408", "Text character ceiling, applied with `max_bytes`."],
  // browser_actions.parameters.tab
  ["ebaa871c305f85903b9dd8032e58d738bd6eea7584977663a11383448ce06dec", "browser_state target id or 1-based position."],
  // computer_actions.parameters.steps.items.properties.duration_ms
  ["603d2bc80e40bc733f174446db6f03504e6f4937737bf684070ead69b3c718f8", "Path drag duration: 100–5000 ms, default 400."],
  // computer_actions.parameters.steps.items.properties.require_restore
  ["dd6a2ea724c129c2c43d47b1aedc75766cc667bbaa42dffee3c2f6128f0c6f6c", "paste: refuse before writing if clipboard cannot restore."],
  // computer_actions.parameters.steps.items.properties.automation_id
  ["ee0875ba2a2c769af336cd04a7780a21a1a1fbd2f049a9f2ad10fbb7a7d0ad50", "UIA: exact AutomationId reported by computer_ui."],
  // computer_actions.parameters.steps.items.properties.class_name
  ["583e737d092e67ba95bb911f59947c6e2c64acab722b9ce672a92189cfb63330", "UIA: exact class reported by computer_ui."],
  // computer_observe.parameters.max_text_chars
  ["e94553bb8f59a2b2e179096cc7e942b7f13f0ac7b8f780781b3b59a766765368", "`text` character budget: default 2000, maximum 16000."],
  // computer_actions.parameters.wait_for.properties.control_type
  ["91e763027182e50280fd2f10bed1e35e1ead6902d3e7b8b103b2cf9c7cf653a7", "Control/value type, e.g. 'Button'/'Edit'."],
  // computer_actions.parameters.surface
  ["1f5570ee114917214ec02403ff0cc953ef464dc5cb9205bde424a632e6937c58", "'window' default, 'client'; see computer_screenshot `surface`."],
  // computer_actions.parameters.steps.items.properties.hwnd
  ["b6e99823d77ed8062f05742d62890cc08f3d22ba4463ed491b2a2fb4f0e941c2", "focus/UIA: target hwnd from computer_windows."],
  // computer_actions.parameters.wait_for.properties.automation_id
  ["63059ba805bd38dc1076bf543256992f62a99ee6d242e97f22ac7b66cb5a797e", "Control/value: computer_ui exact AutomationId."],
  // computer_key.parameters.keys
  ["c00c243299e1a34c6f79f7d816fbcf112978641c37f418415beb7bdf569eb900", "Keys joined with '+', modifiers first; e.g. 'ctrl+s'."],
  // browser_actions.parameters.steps.items.properties.code
  ["c8bf4edf429385658abace9b6f1784f347ef1988c00e61284ae8daa5af4436d8", "press: physical code; defaults to key."],
  // computer_actions.parameters.steps.items.properties.y
  ["fde2778097e8d3b284a8a416b7ade55c5b7233257725545b96df15502c9a4e23", "click/move/scroll y: absolute, or `from_frame` pixel."],
  // computer_actions.parameters.steps.items.properties.restore
  ["128a051bcca750d57738aa2614a6212198347a6fcf5eef6583133a51bb9d1e17", "paste: restore user's clipboard (default true)."],
  // browser_actions.parameters.steps.items.properties.mobile
  ["358b9954fb2b84dd6db41819be56a3759e13e8be0958167e7124a23e2ae21583", "viewport: mobile emulation (default false)."],
  // computer_browser.parameters.arguments
  ["5d1e431103e3cc57398575bde910923a96684461254bb1e94876e47a96c08485", "launch: Chromium flags after managed flags."],
  // computer_actions.parameters.steps.items.properties.hold_seconds
  ["e83c40448eb35f683e770bb0125566e8329e167823054a3c124dabfd8b79acb2", "key: hold chord this long instead of tapping."],
  // computer_actions.parameters.steps.items.properties.settle_ms
  ["29f48cf519dc2df0e99520fa6d747822cdb584cf0c47cfbdafbd1aa14c193268", "screenshot settle floor: default 300, max 5000 ms."],
  // app_launch.parameters.detach
  ["87f6978c1efa5f6e61065c5f0381ca5cbcec87e3d6d345157232c7747c5702c6", "Keep app running after call; default true."],
  // computer_actions.parameters.state.properties.patterns
  ["dc077cebc2bb988fde2285eb66449456c24512d702c0fca146a72b3f86f2f921", "Probe supported node patterns; default true."],
  // computer_actions.parameters.steps.items.properties.delay_ms
  ["84335be0d0240d78b661e6f596cf1b9ba6c92dab9d6e9b9a7830568a0173c008", "type: inter-character delay for slow-input apps."],
  // computer_observe.parameters.skip_empty
  ["adab9c17f428c4b9ac5214d361903a5be4c5e732c322d0fd3ace12406570e854", "`tree`: omit anonymous containers; default true."],
  // computer_ui_action.parameters.index
  ["746178161c3bf4099f976f49514393800f486c88db7f1803e08e5d5a4c79f71a", "Match index, 0-based; default 0."],
  // computer_actions.parameters.steps.items.properties.into_hwnd
  ["7a557734d2a6f32296cf8bb97da83356955dd7399f7fa603385202269305b0ab", "type/key/paste: only send to this receiving hwnd."],
  // computer_ui.parameters.control_type
  ["c49f846afc8effc2934fc0af482ed786d6f452621871a5a256eb81989586c27d", "Control type: 'Button', 'Edit', 'ListItem'."],
  // computer_ui.parameters.max_captures
  ["e4a50579fb57a15be389f9c5c011abf5d28f7922345388be4d56c320215833ab", "captures:related count: default 2, max 3."],
  // computer_ui.parameters.text.properties.selected
  ["7f0e816fd715ef3813549924cb5dd9c4c57153245beb5b5b038b369cf72132f0", "Selected list/tree items (SelectionPattern)."],
  // computer_ui_action.parameters.text
  ["6552ca1b0e63ff577136fdfce8adea1cc138ff549d3e391b24b13e624b94be3e", "'select_text': text to locate in element."],
  // computer_actions.parameters.wait_for.properties.pid
  ["9106f89930d58a84e7e2b508163e194df81a28e8a5c93b71f1ba2a2d504c649a", "Window: exact owning process id."],
  // browser_state.parameters.max_nodes
  ["cbedcd699fa5df259137272648d1e41ac8dcf997fb55f15ee21a12f3a36410d8", "`view: ax` nodes: default 200, maximum 1000."],
  // browser_actions.parameters.steps.items.properties.height
  ["10de3548fc33692593298366c08c66a2238d6034c32661bd9642893fbb8d5fb8", "viewport height: 200–10000 CSS pixels."],
  // computer_actions.parameters.state.properties.text.properties.selection
  ["ea6ae2ac6af19f9b7f9d6da2ba0011cfc7b537b0684d86f701f903372ae2d2d3", "computer_ui target selection text."],
  // browser_actions.parameters.steps.items.properties.key
  ["d08ffea6164e3cac46119fc20798683f4ca6d025b2d71fe0eb281b563a6201a6", "press key: Enter/Tab/Escape, etc."],
  // browser_actions.parameters.steps.items.properties.max_nodes
  ["c4c065da5f1b80ad2d8a9eb18b8c2b54cfabc79dff266ab6d06c95dc7f7ef808", "state nodes: default 200, maximum 1000."],
  // browser_actions.parameters.steps.items.properties.operation
  ["0ae11d703a4f61940c3d761ed2b70c873e6f74d8950b4cd6df5a74364f1ce4b9", "tabs: list default, create/activate/close."],
  // browser_actions.parameters.steps.items.properties.width
  ["2663e64d623cdef5eb94f46a40d230e140cc18a6ad130f6b1e2048e5042a5211", "viewport width: 200–10000 CSS pixels."],
  // computer_actions.parameters.steps.items.properties.stable
  ["80ae84822ca9f2314ab2fb4be2358526327fa3fd0bd47b1827d0e6896f48d237", "screenshot: step stability on/off."],
  // browser_actions.parameters.steps.items.properties.dx
  ["862e571b2ad5c2829d7c344aedf524aa0d1cb0d7326e91529bc2df20902c75ba", "scroll horizontal delta, CSS pixels."],
  // computer_click.parameters.button
  ["5c68ba585422bf3248c34000ed22a81b0c591b36ae5e1f9f0a3a6b9bc8496ce7", "Button: 'left' default, 'right', 'middle'."],
  // computer_launch.parameters.arguments
  ["1e4154c1de4b81062258d08b1513d0104fcfc96a874d74ce607a495a3e71b892", "Command-line arguments as separate strings."],
  // computer_actions.parameters.state.properties.text.properties.selected
  ["de2267ea5b16c4a99d601d542fca0555ba8bae9570e3f0c2e704beff82d13ef7", "computer_ui selected list/tree items."],
  // browser_actions.parameters.steps.items.properties.dy
  ["59d5b73cd7d26246d690fc560f4510cbb013d7c6ed7c578f6f306fee78643d7d", "scroll vertical delta, CSS pixels."],
  // computer_actions.parameters.steps.items.properties.control_type
  ["fa88abf6fbb405421bf8b219cba580d28cfb1d4ebb96c91ec8601378b23d2929", "UIA type, e.g. 'Button'/'Edit'."],
  // computer_actions.parameters.state.properties.hwnd
  ["27911387cbdf31987ae3b7a3cc56ab205948276401b37c01ca161020043cb484", "Window to read; omit for focus."],
  // computer_actions.parameters.state.properties.control_type
  ["a03758ac3590e571ce7bf2d7a8778dc2cb1e284ee0850c90f4a19b328f4b56cc", "Required type, e.g. 'Button'/'Document'."],
  // computer_actions.parameters.state.properties.text.properties.focused
  ["e6468d85cd3a2a23517a30c64a644e5b24cfd0ac0354378e8064c7bb4ed83e13", "computer_ui focused-control line."],
  // computer_scroll.parameters.direction
  ["2cda5ece794093f3bd1fedd781569b530afa20079c995c4422ddff7590eb3de6", "Direction: 'up', 'down', 'left', 'right'."],
  // browser_actions.parameters.steps.items.properties.filter
  ["b36795bbde0571085789494acdbc996ef71695b13a5074291e75423b177de887", "state: role/name/value substring."],
  // computer_actions.parameters.state.properties.text.properties.document
  ["6dc2f09a40e18ed3c4c0c28e0de1af7fdca4aeb87a157faa981a2024f5c9abe8", "computer_ui target document."],
  // browser_state.parameters.root_ref
  ["0d3d0bbd09ec75ab02260124e78e16576111c2a1ee08842100dfd33a93f6c6cb", "Read this session's still-valid `ref` instead of the page: `ax` reads that node, `text`/`dom` start there; stale or replaced refs need a re-read; no `diff`; omit = whole page."],
  // browser_actions.parameters.state
  ["6f192abe44c038b0964705cf771943a28f185e1854dcca01362dbcf596520c2c", "true returns the resulting page state here; omitted means no trailing read; a final `state` step asking the same satisfies it."],
  // computer_actions.parameters.interaction_mode
  ["e46f7567d0797ae3ab7f9a8a8c0ad13081dfb0f04a4c1e995352bb99211b278d", "Per-call preset (default `normal`); `game` fills only omitted: `screenshot:true`, `settle_ms:0`, `stable:false`+`stability_ms:0` unless given. Explicit wins; `steps` unchanged."],
  // browser_state.parameters.max_chars (registered by the description diet)
  ["53468cbcaf8724f4744e7e5be3112c5ea012156ea5765f03be77a10fc2bae13d", "Character budget for `view: text`, applied in the page (default 6000, maximum 20000); 带 `root_ref` 时只限返回量。"],
  // computer_browser.parameters.mode (registered by the description diet)
  ["1269bf345179c692ab3b625cc953e88d48d004c2e77a628f3631f800cb97b592", "'managed' 有窗口（可 show/hide）；'headless' 起无头实例：不建窗口、不抢焦点、不发 activateTarget。省略 = managed；与 `visible:true` 互斥，冲突时在副作用前拒绝。"],
  // computer_browser.parameters.profile_mode (registered by the description diet)
  ["bd55d3f859e54f92bd5fda2454832edb88ba92cb99b5fa154cb0176e5fa1e3ab", "launch 的 profile 类别：'temporary' 按任务建目录、实例关闭后回收；'persistent' 用插件专用持久身份续登录态（两个活动实例不能写同一目录）。省略 = 现有 profile 配置（持久目录）。"],
  // computer_app_session (tool) (registered by the description diet)
  ["1c4a171fa05b2d909c3b41bd9b1029651b110429cd5b2228616152059f879657", "在任务的独立执行环境（Windows 子会话或已授权 VM）开关/查看/观察/派发一步/释放/交接应用会话；做不到就明说 unsupported，不退主桌面。state/watch 只读，open/step/release/deliver 是写。需要 电脑操作。"],
  // browser_actions.parameters.steps.items.properties.ref (registered by the description diet)
  ["dfa9a0257cd77e8d8fc5b33f1a1d4db7acb912c5f52b8a623b895def2f882618", "click/fill/type/upload/scroll/hover/press/select/wait_for: a browser_state reference, checked against the connection, target, frame and document it was read from before use."],
]);

function trimSentence(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const cut = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('. '), slice.lastIndexOf('；'), slice.lastIndexOf('; '));
  if (cut >= Math.floor(maxChars * 0.45)) return slice.slice(0, cut + 1).trim();
  return `${slice.trimEnd()}…`;
}

function compactText(text, maxChars = 110) {
  if (typeof text !== 'string') return text;
  const mapped = COPY.get(createHash('sha256').update(text, 'utf8').digest('hex')) ?? text;
  return trimSentence(mapped, maxChars);
}

function compactParameters(node) {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(compactParameters);
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [
    key, key === 'description' && typeof value === 'string' ? compactText(value, 110) : compactParameters(value),
  ]));
}

export function compactToolDescriptions(definition) {
  return {
    ...definition,
    description: compactText(definition.description, 180),
    ...(definition.parameters === undefined ? {} : { parameters: compactParameters(definition.parameters) }),
  };
}
