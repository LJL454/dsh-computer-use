# 2.92.0 后台执行模式与通用文件交付验收（2026-11-20）

本轮交付的是**模块与文档**：`internal/deliverables.mjs` 的通用文件交付，以及后台执行模式的契约与接线
（模式/代次、前台许可、停止的三个事实、严格后台只走绑定目标）。界面控件与真机链路没有跑，本节把判据
写死，执行时照判据填结果；**未执行的一律标 NOT VERIFIED，不计入 PASS**（沿用本文件的结论口径）。

## 本轮实际跑过的（模块级）

| # | 项 | 命令 | 结果 |
|---|---|---|---|
| M1 | 通用文件交付：类型白名单、额度、部分传输、摘要不符、跨会话读取、重传幂等、重启恢复、半份字节不发布 | `node deliverable-file-test.mjs` | **72 passed, 0 failed** |
| M2 | 既有图片交付路径（含 `apply()` 与 `/computer-use/deliverable` 路由，stub 后端） | `node deliverable-test.mjs` | **26 passed, 0 failed** |
| M3 | 配额与过期（条数/字节上限、TTL、健康账） | `node deliverable-quota-test.mjs` | **17 passed, 0 failed** |
| M4 | 重启恢复、磁盘配额、锁、元数据路径逃逸、旧图片占额 | `node deliverable-persistence-test.mjs` | **7 passed, 0 failed** |

四条都是纯模块/路由级断言：没有真机桌面、没有真实浏览器、没有真实应用保存，也没有界面往返。
"模块级 PASS" 不等于后台模式验收通过。

## 待执行：后台模式验收（NOT VERIFIED）

执行时按方案的记录要求登记系统/应用版本、捕获方式与业务后置状态（"看到了"不算，要有可重跑的判据）。

| # | 场景 | 通过判据 | 状态 |
|---|---|---|---|
| B1 | **边看边运行**（网页后台） | 侧栏展开时在同一页上看到多步写入持续更新；同时在另一窗口连续打字，活动窗口与文本正确 | NOT VERIFIED |
| B2 | **收起后继续** | 收起侧栏或切到编辑器期间页面继续变化（有业务后置状态可查），执行不因收起而暂停 | NOT VERIFIED |
| B3 | **再展开取回同一回执** | 再展开看到**同一任务**与**唯一**提交回执；不是第二次提交，也没有重复回执 | NOT VERIFIED |
| B4 | **前台许可：单次** | 一条流程含两次必需前台动作、中间有后台步骤 → 选择「批准此动作一次」应问**两次**，中间后台步骤不打扰用户输入与焦点 | NOT VERIFIED |
| B5 | **前台许可：一直批准** | 同一条流程选择「一直批准（仅本任务，可随时撤回）」→ 只问**一次**，后续前台步骤不再询问，后台步骤照旧后台执行 | NOT VERIFIED |
| B6 | **拒绝** | 选择「拒绝」后当前步骤及依赖它的后续步骤保持暂停；提示出现在对话里时聊天窗口没有抢焦点；未答与过期同样保持暂停 | NOT VERIFIED |
| B7 | **撤回** | 说「撤回一直批准」后立即停止新的前台派发、取消在途动作并释放输入；下一次前台动作**重新询问**，同一对话发起新任务也重新询问 | NOT VERIFIED |
| B8 | **停止隔离** | B 持有来宾输入时关闭空闲的 A：**A 的停止不释放 B 或主桌面的输入**；B 在本来宾释放；无法确认时如实显示「待确认」；恢复时不沿用旧引用、不重复提交 | NOT VERIFIED |
| B9 | **文件交付取回重开** | 应用内「另存为」得到的真实文件能在宿主重开且内容可核对；只有已完整校验的产物可由所属会话取回，失败不冒充交付成功；部分传输、摘要不符、跨会话读取、配额不足各自给出明确状态 | NOT VERIFIED（交付语义已有 M1 覆盖，真机取回与重开未做） |
| B10 | 严格后台边界 | 锁定 / 注销 / 来宾断连时暂停视觉写入并按判据报告；目标丢失不静默换目标；`app-background` 在后端未验证时明确不支持而不是回退主桌面 | NOT VERIFIED |

未列出的组合不要按"应该可以"宣传：方案 §"发布门槛"写着"只有运行环境本身能限制动作范围、且通过目标机
验证的路径，才能标为严格后台"。B1–B10 全部通过之前，`web-background`/`app-background` 不得对外声称已验证。

## 可执行的验收（2.97.0）

上面那张 B1–B10 表以前只能读，现在**能跑**：`node acceptance-run.mjs`（或 `GET /computer-use/acceptance`）
逐条执行方案第 111–120 行的十条用例，并按 `PASS / FAIL / NOT RUN` 给结论。退出码：`0` 全 PASS、
`1` 有 FAIL、`2` 有 NOT RUN（含"跑了一半"）。

关键在**诚实**：脚本自己不锁屏、不注销、不断网、不卸载；需要这些前提的用例一律 `NOT RUN` 并写清"人工造什么"。
本机（2026-11-20）的真实结果是：

```
PASS 0 / FAIL 0 / NOT RUN 10 —— 退出码 2
```

理由（逐条可从 `acceptance-run.mjs` 复现）：

| 阻断 | 用例 | 具体缺失 |
|---|---|---|
| 子会话不可用 | A1 持续观看 / A2 最小化观看 / A3 独立计时 / A4 停止隔离 / B1 断线 / B2 锁屏 / B3 注销 / C1 两个真实应用 | `WTSIsChildSessionsEnabled` 返回 TRUE 但 `enabled=0`；`WTSGetChildSessionId` 返回 FALSE（`Win32Error=1168`）；来宾执行器与代理握手本阶段不存在 |
| 没有交付账 | B4 卸载与配额 / C2 保存后取回重开 | 需要注入 `delivery`（`internal/guest-delivery.mjs`）；CLI 默认不给 |
| 需要人工条件 | B1 / B2 / B3 | 脚本不拔网线、不按 Win+L、不注销；接上 `env.drop` 或人工制造后重跑 |

另外两条可复现的相关证据：
`node guest-agent-contract-test.mjs` 里有 **3 条 SKIP**（workspace 里的 exe 是低完整性令牌，`SendInput` 被 UIPI
静默丢弃；同一 sha256 的副本放到 `%TEMP%` 后 `move`/`click`/`drag` 的 `verified` 变 true）；
`node child-session-probe-test.mjs` + 真探针给出上面那两条 WTS 事实。

## 已知未达标项（2026-11-20）

| 项 | 现状（可复现） | 还差什么 |
|---|---|---|
| 真子会话验收 | `node acceptance-run.mjs` → `PASS 0 / FAIL 0 / NOT RUN 10` | 一台启用 Child Sessions 的机器（本机 `WTSIsChildSessionsEnabled=0`、`GetLastError=1168`） |
| 描述预算的"任务质量对照" | 字节闸门已绿（31,823 字节 / 30.4%，事实记号 957） | 模型在环的 A/B：同一批任务压缩前后表现对比。这一步本机做不了 |

**已修掉（留档，别当还开着）**：
- 描述预算增长：`description-live-budget-test` 8/0（广告层副本重写 66 条 + 新增 5 条登记）。
- `layered-pack` 的重绘停摆：根因是 `UpdateCursorPose()` 的分层部件刷新期限用了相对时刻 `now+34ms`，
  而主循环被**更短的期限内唤醒**（钩子沉默时降级采样 16ms），每次醒来都把期限推到未来 → 期限永不成立、
  `DrawCursorPixels()` 不再被调用。改法是把锚点换成"上次真正做过分帧决定的时刻"。修后 `characterFrames 4 → 8`
  （600ms），`layered-pack-test` 12/0、`character-pack-test` 165/0、`native-indicator-test` 23/0。

# 1.50.1 截图修复验收（2026-11-10）

本次新增验证：同一旧 EXE 从 Low 标签目录运行，截图失败；不改变 EXE 字节、使用正常用户运行缓存后，截图成功。
底层桌面工具 64 项通过，1 项为测试控件不支持 TextPattern2；公开工具回归 18 项通过；运行缓存/截图新增回归 9 项通过；宿主契约 188 项、生命周期 110 项、附件状态 11 项通过。
应用启动测试 39/40：唯一失败为已有 envReport 英文措辞断言，未改动基线也复现。此轮没有重新运行此前全部 75 套测试，不把历史结果算作本轮全绿。
900 ms 的无窗口启动等待：修改前实际 1336 ms，修改后 917 ms（单机对照，包含调度开销）。四次窗口检查各约 0.2 秒，没有测得显著变快；本轮主要改善等待超预算。
浏览器 47 项检查在独立 Edge 测试页通过；关联窗口截图 26 项、清理边界 6 项通过。真实网站仍需显式 CDP 连接，不代表所有网站经过实测。

以下为早期版本历史验收记录。
# 1.40.3 验收记录（哪些跑了、哪些没跑）

本文件对应研究报告 §8 的要求：**没有执行、环境缺失、主动跳过必须单独计数，不能算 PASS。**
下表只写实际执行过的；未执行的单独列在最后一节。

## 环境

| 项 | 值 |
|---|---|
| 桌面宿主 | DeepSeek Harness **0.2.1-rc.3**（Electron 44.7.0 / Node 24.21.0），官方 ASAR 布局（`resources/app.asar`，无解包目录） |
| npm 宿主 | `@deepseek-ai/dsh@0.2.1-rc.2`（npm 安装到隔离前缀，`lib/bin.js` 启动） |
| 临时宿主 | `npx --yes @deepseek-ai/dsh@0.2.1-rc.2`、`pnpm dlx @deepseek-ai/dsh@0.2.1-rc.2`（pnpm 11.5.2） |
| 插件安装 | `link:`（目录）与 tarball（`npm pack` → `dsh plugin add <tgz>`，由宿主自带 pnpm 11.5.2 执行） |
| 隔离方式 | 每个场景独立 `DSH_HOME`、独立 profile、独立端口；桌面场景通过真实 `dsh-desktop-host` 入口启动 |

## 已执行（PASS）

| # | 场景 | 方式 | 结果 |
|---|---|---|---|
| 1 | 干净官方 ASAR 桌面 | `link:` | `/computer-use/status` **200**，`ok:true`，版本与 `buildId` 与 `release-manifest.json` 一致 |
| 2 | 路径含空格、中文、`#` | `link:`（`E:\...\路径 测试 #1\`） | **200** |
| 3 | 桌面宿主 + 矛盾的 `DSH_APP_MODULES` | `link:` | 插件 row **仍挂载**，`/computer-use/status` **503** + `HOST_INSTANCE_CONFLICT`（不是 404） |
| 4 | npm 宿主 | `link:` | **200**，`instance.root` 指向解压目录 |
| 5 | npm 宿主 | tarball | **200**；profile 内无 `@deepseek-ai/dsh-tools` 副本；bundle 行自动补齐 |
| 6 | npx 宿主 | `link:` | **200** |
| 7 | pnpm dlx 宿主 | `link:` | **200** |
| 8 | 旧 profile 有真实副本、宿主原件可用 | `setup.mjs --repair-only` | 换成指向宿主的 junction，退出 0 |
| 9 | 旧 profile 有真实副本、宿主原件缺失 | 同上 | **退出 1**，副本原样保留（未删除） |
| 10 | 副本修好但 profile 仍声明依赖 | 同上 | **退出 1**，点名声明行 |
| 11 | `--check` 只读 | 同上 | 退出 1（有问题），文件未改动 |
| 12 | **U4 真实动作**：截图 / 指针移动 / 键盘按下 | 在运行的 rc.3 桌面宿主里直接调用 `computer_*` 工具 | 截图 **2560×1440**、475 ms（worker 内 350 ms）；指针移动 2 步、214 ms；`shift` 送达前台窗口（详见“U4 现场记录”） |

以上 1–7 的判据都是 `GET /computer-use/status`：它能答话，说明 `apply()` 执行到了路由注册阶段；
宿主模块解析、peer 契约、profile 安装这三层都已经过。第 12 行走的是**真正的工具调用链**
（tool → bridge → worker → GDI/SendInput），补上了 1–7 未覆盖的那一段。

## 覆盖层 v2（1.50.1，2026-11-06）

判据全部是**可重跑的断言**，不是肉眼："窗口建了"不等于"画出来了"，所以每一项都落在协议字段或像素差分上。

| # | 场景 | 方式 | 结果 |
|---|---|---|---|
| V1 | 窗口结构：每屏 4 边 + 1 横幅 + 全局 1 光标 | `indicator-helper-test.mjs` 断言 `counts` | `displayWindowCount = 屏数×5`，`presentOkWindowCount = display + cursor` |
| V2 | 纯几何矩阵（7 组显示器 × 4 档 DPI，含竖屏/负坐标/极小屏） | `overlay-geometry-test.mjs` → `exe --self-test` | **407 条**断言 0 失败（不重叠、在屏内、面积公式、角部单调与接缝连续、横幅/光标放得下人） |
| V3 | 伴随 / 控制 / 暂停 / 减少动态 交接 | `indicator-helper-test.mjs` 可见性矩阵一轮 | 控制中伴随仍只有 1 个光标窗口；暂停→结束 scope→恢复不复活（`displayWindowCount: 0`）；关伴随后 `cursorWindows: 0`；越界高度被夹紧；`reducedMotion` 下 `characterFrames` 冻结 |
| V4 | DPI 感知（PerMonitorV2） | `node tools/overlay-probe.mjs`（内含 `probe-overlay-windows.ps1`） | 实测窗口矩形：`DshOverlayWindow\|2560x54@0,0`、`…\|2560x54@0,1386`、`…\|54x1332@0,54`、`…\|54x1332@2506,54`、`…\|776x306@892,6`、`DshOverlayCursor\|342x342`；清单嵌入**前**同一探针读到的是 `1707x36`（DWM 按 150% 拉伸） |
| V5 | 像素确认（`WDA_EXCLUDEFROMCAPTURE` 会让截图看不见覆盖层） | 同一探针的"显示 / 暂停"两张截图差分 | 差分图里能定位到横幅、人物、四条边与光标光晕；`health` 同时报 `bannerHr: 0x00000000`、`bannerDraws > 0`、`topEdgeAlpha > 0`；样张 `work/_scratch/shots/round4-banner.png` |
| V6 | 单核 CPU（2560×1440 / 150%，墙钟口径） | `tools/measure-helper-cost.mjs` 九场景 | 仅边缘呼吸 0.15%、全开静止 0.18%、静态与减少动态 0.00% |
| V7 | 角色资源（pack v2，吃饭 16 帧） | `character-pack.py --check` | 7 段 sha256/字节数/时长/`contentBounds` 全部一致 |
| V8 | 资源稳定性（100 次 scope 启停 + 偏好切换） | `tools/soak-overlay.mjs`（60 轮） | 句柄 285 → 285，工作集 +0.5 MB，6/6 通过；修前为每轮 +3.8 句柄（根因：每窗口各建一份 D2D/DWrite 工厂 + `GetFactory` 借用引用被误 Release） |

**未验证（不计入 PASS）**：真实双屏与混合 DPI 热插拔、200% DPI 下的像素级画质、8 小时常驻、
全开**持续移动**的 CPU、分层部件（`renderMode: layered` 引擎在，资源仍是 `composite`）、
重绘稿画到格子外的帧（`release` 0–4、`drag` 2–3）需美术补画。

## 未执行（NOT VERIFIED，不计入 PASS）

| # | 场景 | 为什么没跑 |
|---|---|---|
| U1 | rc.2 **桌面端**（ASAR，Electron） | 本机只装了 rc.3 桌面；npm 的 rc.2 是 CLI 宿主，不能冒充桌面 |
| U2 | Defender 无排除项环境下的 worker 启动 | **在本机尝试过，未能构成有效测试**：WinDefend 服务可以启动，但 `RealTimeProtectionEnabled`/`AntivirusEnabled` 仍为 False、`AMSIProviderVersion` 为空；`Set-MpPreference` 返回 `0x800106ba`，`MpCmdRun -Scan` 返回 `0x80004005`（引擎被动）。原因是另一款实时 AV（第三方实时 AV）仍在 Windows 安全中心注册且其服务有自保护、停不掉。要有效验收需要在 Defender 真正接管的机器上重做（详见下方“U2 现场记录”） |
| U3 | 宿主包损坏（缺传递依赖）的**实机**复现 | 需要一份坏掉的宿主安装；单元层已覆盖“找到但初始化失败 → `HOST_PACKAGE_IMPORT_FAILED`，不换副本” |
| U5 | 旧版（1.39.5 / 1.40.0）用户机上的实际迁移 | 只有夹具演练，没有真实用户历史 profile |

## 结论口径

- “插件加载成功”指：`/computer-use/status` 返回 200 且 `ok:true`。
- “失败可诊断”指：返回 503 且 body 带 `state:'failed'`、`stage`、`code`、`resolution`。
- 任何被跳过的场景都不得写进发行说明的“已验证”一栏；本文件即依据。

## U2 现场记录（2026-10-25，本机）

目的是判断默认配置的 Defender（AMSI）会不会拦 `backend/worker.ps1`。结论：**这台机器上无法构成有效测试**，
不是“通过”，也不是“失败”。

现场数据：

```text
Start-Service WinDefend                     → 成功，服务 Running
(Get-MpComputerStatus).RealTimeProtectionEnabled → False
(Get-MpComputerStatus).AntivirusEnabled          → False
(Get-MpComputerStatus).AMSIProviderVersion       → （空）
Set-MpPreference -DisableRealtimeMonitoring $false → 0x800106ba（引擎不可用）
MpCmdRun.exe -Scan -ScanType 3 -File worker.ps1    → 0x80004005
Get-CimInstance root/SecurityCenter2 AntiVirusProduct → Windows Defender、第三方实时 AV
Stop-Service HRWSCCtrl                      → 被自保护拒绝
```

原因：Windows 在第三方实时 AV 注册期间让 Defender 处于被动状态——服务能起，引擎不给用，
AMSI 提供者不注册，按需扫描也跑不了。

已完成的**部分**验证（不能替代 U2）：

| 项 | 结果 |
|---|---|
| 用宿主同一条命令行启动 `backend/worker.ps1` | 输出 `{"ready":true,"info":{…}}`（15 项 capabilities，pid、dpi 正常） |
| 发一条 `screenshot` 请求 | 2 秒内返回 `ok:true`，落盘 PNG 2.79 MB |
| 该次运行的安全签名 | 未出现 `ScriptContainedMaliciousContent` / AMSI / `0x8007` 文本 |

也就是说：后端链路本身通；**未被验证的只是“Defender 引擎是否会拦它”**。

要补上 U2，需要：一台由 Defender 接管的 Windows（或临时卸载第三方 AV 并重启），确认三项为真后重跑
`worker.ps1` 探针，并检查 `Microsoft-Windows-Windows Defender/Operational` 的 1116/1117 事件。

## U4 现场记录（2026-10-25，rc.3 桌面）

在**正在运行的桌面宿主**里直接调用插件的工具（不是探针脚本，也不是 stub），走完整链路
`tool → ctx.tools → bridge → worker.ps1 → GDI / SendInput`：

```text
computer_screenshot   → 2560x1440 JPEG，475 ms（worker 内 350 ms，排队 1 ms）
                        文件 %TEMP%\dsh-computer-use\capture-2820-1.jpg
                        frame f68bc1，光标 (1761,935)，前台窗口 “<当前会话窗口标题>”
computer_actions      → 2 步指针移动（8,8 → 1761,935），后端 214 ms
computer_key shift    → “Pressed shift into <当前会话窗口标题>”
```

结论：截图、指针移动、键盘注入三条路径都通，且截图同时验证了编码、附件挂载与坐标信封
（1:1 物理像素、capture origin、frame id）。

**没有做的**（仍在 U4 之外，避免干扰正在使用的桌面）：

- 鼠标点击 / 双击 / 右键、拖拽、滚轮；
- 文本输入（`computer_type` / `computer_paste`）；
- UI Automation 动作（`computer_ui` / `computer_ui_action`）；
- 批量动作与等待条件（`wait_for`、`expected_transitions`）。

这些走的是同一条 SendInput/UIA 通道，但各自的参数语义未经本次实测；需要时可以单独补。


