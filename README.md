## 3.1.2 适配 DSH 0.3

Windows 桌面版已在 DSH `0.3.0-rc.1` 上验证。修复插件启动时读取 Cordis 根上下文失败、桌面端打开「电脑操作」返回 403，以及 PTC 模式下关闭开关后仍能看到工具绑定的问题。保留旧版宿主的认证路径。

本地覆盖升级后，从「应用」菜单完全退出 DSH 再重新打开。在「插件」里确认版本为 `3.1.2`，然后在需要的会话里打开「电脑操作」。会话开关默认关闭，插件不会自动为其他会话授权。不要同时安装目录版和 npm 版。

## 通过插件市场安装和更新

在 DeepSeek Harness 的「设置 → 实验性功能」启用「自定义插件市场」，然后在插件市场的「发现」页添加源 `https://ljl454.github.io/dsh-computer-use/index.json`。搜索「电脑操作」即可安装或更新，随后按提示重启 DSH。

## 3.1.1 应用后台配置与弹窗防遮挡

应用后台未就绪时，「后台自动」继续以无头浏览器处理网页，桌面写入经主桌面审批。在「设置 → 电脑控制插件 → 常规与权限」可检测和配置应用后台。子会话守卫在应用任务期间处理遮挡目标窗口的异进程弹窗，人工接管时暂停。

## 3.1.0 后台应用光标和版本检查

默认执行模式为「后台（自动）」。网页使用无头浏览器并在宿主侧栏查看。已接入的 Windows 应用通过 computer_app_session 在本机独立子会话启动，由任务栏查看器观察。画图与记事本使用同一套窗口身份核对、通用键鼠和人工接管，IDLE 使用专用文本输入、保存和交付。

后台应用自动登录子会话失败时，插件会弹出 Windows 登录窗口。请在 Windows 安全中心输入账户凭据，登录成功后，当前任务会接着打开原应用。关闭登录窗口可取消这次启动。

启用和连接由随包发布的原生启动器执行。开关关闭时，启动器在 Windows 授权允许时临时启用，连接器界面运行于不可见桌面。任务结束、显式关闭、停止或宿主释放时，注销由此任务新建的子会话并恢复开关。已有子会话按借用处理。需要主桌面的独立动作需在当前 agent 对话中取得批准。

后台应用滑行按约 60 Hz 采样，点击和滚动在来宾确认后显示反馈，拖拽由来宾按节拍执行。任务结束前应保存需要保留的改动。在「设置 → 电脑控制插件」中可调整动画和查看诊断，「诊断与更新」中可检查正式版本和配置提醒。

## 2.90.0 第一阶段：权威迁移与逐步审计（2026-11-13）

协议 5（host frame registry / frame transactions / batch step gate / pattern states）；frame 与 element 两条宿主权威（DTO v2、token、逐帧/逐节点拒绝）；click/drag/scroll 两段提交真执行；batch 每一步的 before 由宿主应答；`uiastate` 让 before 首次给出真实 pattern 值。

`elementAuthority` 默认 **`host`**：ref 动作在元素身份不再成立（会话/代次/窗口变了，或 token 过期，默认 30 s）时于派发之前拒绝，回执给 `[STALE_ELEMENT]` + `action_sent=false` + `recovery=computer_ui`；`preview`（没有可再次定位的提示）只记录不拦。真机验证见 `tools/element-authority-live.mjs`（真窗口、真 worker：一次读之后动作照常派发并真的点到；过期后计数器不动）。

逐步屏障的真机证据在 `tools/phase1-required-gate-drill.mjs`：每一步（含 0 基的第一步）都发 `before.request`、每张 ACK 都被读到（`took:true`）、`required` 下宿主不答就不派发。验收清单见 [docs/phase1-acceptance.md](docs/phase1-acceptance.md)，逐包状态见 [docs/phase1-baseline.md](docs/phase1-baseline.md)。

## 2.89.0 宿主身份与 CDP 信任接线（2026-11-13）

启用/签票/批准路由要求宿主认证的 browser owner Peer；旧宿主缺接口时拒绝签发。新增动作审阅面板、单次审阅 nonce 和签名回执；CDP 绑定 OS 进程实例、签名发布者和文档身份。物理真人在场、正式发布证书与当前 GUI 已重启不由这些测试推定。详见 [宿主身份契约](docs/host-authority.md)。

## 1.50.1 原生后端构建（2026-11-10）

桌面后端改为随包提供的独立编译程序 backend/dsh-worker.exe，保留原有协议与功能。正常运行不再启动 PowerShell 或动态编译 C#；Windows 需具备 .NET Framework 4.8。开发构建命令为 node native/worker/build.mjs，安装用户不需要 SDK。版本号保持 1.50.1，以 releaseBuildId 和文件哈希区分构建；已发布到 npm 的同名同版本不能覆盖，此次先交付本地安装包。

# dsh-computer-use

DeepSeek Harness（DSH）的电脑操作能力：截图、鼠标、键盘、剪贴板、窗口与 UI Automation、应用启动、
批量动作，以及输入框工具栏里的「电脑操作」开关。

**3.1.2** · Windows 10/11 x64 · DSH 0.2.x 和 0.3.x（具体范围见 `package.json`） · Node `>=20`
[3.1.2 版本说明](#312-适配-dsh-03) · [完整变更](CHANGELOG.md) · [npm](https://www.npmjs.com/package/dsh-computer-use-ljl454) · [Release](https://github.com/LJL454/dsh-computer-use/releases)

> 源码和 npm 使用同一个包名 `dsh-computer-use-ljl454`。通过旧版 ZIP 或自定义源安装的 `@local/dsh-computer-use` 用户，如需转用 npm，请先在 DSH 插件管理中移除旧包，再安装 npm 包。

## 安装

三条路，任选一条。装完都要**完全退出 DSH 再打开**——桌面端只在启动时组合 profile。

### 方式一：npm

从 `@local/dsh-computer-use` 迁移到公开包时，请先备份设置，在插件管理中移除旧包，再安装 `dsh-computer-use-ljl454`。已按本地目录升级到 3.1.2 的用户可以继续使用原安装，无需重复安装。

```powershell
# 装进 DSH 的 profile（把桌面能力交给宿主管理）
dsh plugin --profile desktop add dsh-computer-use-ljl454@3.1.2

# 或者作为当前项目的依赖（自己写脚本、跑测试时用）
npm install dsh-computer-use-ljl454@3.1.2
```

更新：

```powershell
dsh plugin --profile desktop add dsh-computer-use-ljl454@latest
# 或
npm update dsh-computer-use-ljl454
```

`@latest` 或省略版本号取当前最新版；要锁版本就写全 `@3.1.2`。升级后同样需要重启宿主，
并跑一次 `doctor`（见「装完先看什么」）。

### 方式二：GitHub Release 的 tarball

从 [Releases](https://github.com/LJL454/dsh-computer-use/releases) 下载
`local-dsh-computer-use-1.50.1.tgz`，然后：

```powershell
dsh plugin --profile desktop add <下载目录>\local-dsh-computer-use-1.50.1.tgz
```

tarball 与 npm 包内容一致（逐文件 SHA256 见包内 `release-manifest.json`）。

### 方式三：从源码目录（`link:`）

先把仓库克隆/解压到**长期保留、可读取**的目录——`link:` 指向它，装完不能当临时目录删掉。
插件根是含 `package.json`、`index.js`、`client.js`、`cordis.patch.yml`、`backend/` 的那一层。

```powershell
$PluginRoot = 'D:\DSH-Plugins\dsh-computer-use'
$DshCli = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
if (-not (Test-Path -LiteralPath $DshCli -PathType Leaf)) { throw '找不到此 DSH CLI；请填实际安装位置' }

& $DshCli plugin --profile desktop add $PluginRoot
if ($LASTEXITCODE -ne 0) { throw '安装命令失败；保留 CLI 输出与诊断日志路径' }
```

`add` 会写 `link:` 依赖。**已有同名依赖时它不会自动补 bundle**：如果 profile 里本来就有同名依赖、
但不含本包，安装后仍需把包名加入 `dsh.profile.bundles`（或先 `remove` 再 `add`）。
不要在运行中的链接目录上覆盖解压新版本——用新目录整体切换。

### 可选任务预设

三个任务预设（`task-desktop` / `task-analysis` / `task-document`）是**独立 bundle**，不在核心安装里：

```powershell
dsh plugin --profile desktop add (Join-Path $PluginRoot 'presets')
```

它有自己的包名，卸载它不影响核心电脑操作。预设依赖 `workspace-dependencies`；缺 `DSH_RUNTIME_ROOT`
或标准运行时目录时只影响预设本身。

## 1.50.1 有什么（自 1.40.3）

- **看得见的操作**：新增原生覆盖层（D3D/D2D，独立进程）——光标角色、横幅、边缘呼吸，并**自动从截图里排除**；美术包升级到鲸鱼女仆 V11（pack v3 / perClip，部件按 z 序真分层）。
- **一个「效果」面板**：总开关 / 横幅角色 / 光标角色 / 光晕 / 边缘呼吸 / 减少动态，逐项保存。只影响画面——操作提示、停止与 Esc 取消永远有效。
- **物理 Esc 真能停**：就绪状态来自键盘钩子本身，不再"假装可用"；按代次隔离，迟到的旧消息不会污染新任务。
- **指针保真**：按钮边沿改成有序事件队列，20,000 组自检；快速点击、多键交错、拖出去又拖回来都算得准。
- **更安静**：启动不再堵宿主（发行校验延后约 2 秒、CDP 按需加载），静态画面 CPU 从 25% 降到 0%。
- **后端独立编译**：默认执行 `backend/dsh-worker.exe`，不再加载旧 PowerShell worker。旧脚本曾触发 `HackTool:PowerShell/EmpireGetScreenshot.C`；微软的样本复核结论不能代替具体构建在无允许项、无排除项环境中的运行验证，结果以本次交付报告为准。
- 工具仍是 `computer_*` 那 23 个，调用方式与 1.40.3 完全一致。

## 它提供什么

| 部分 | 内容 | 默认 |
| --- | --- | --- |
| 电脑操作 | `computer_*` 工具（截图、鼠标、键盘、窗口、UIA、剪贴板、启动、停止） | 会话级关闭，点芯片开启 |
| 覆盖层 | 光标/横幅角色、光晕、边缘呼吸；截图中自动排除 | 开启，`config.visualEffects` |
| app-launch | 用干净环境启动 GUI 应用（原 `@local/dsh-app-launch`） | 开启，`config.appLaunch.enabled` |
| 任务预设 | `task-desktop` / `task-analysis` / `task-document` | **不在核心安装里**，见 `presets/` |

「默认关闭」只指**电脑操作的会话授权**。app-launch 默认启用，不要把它误解成受同一个芯片控制。
覆盖层开关只影响画面：关掉动画不影响任何工具能力、停止与 Esc 取消。

2.91.0 起，合并进来的 token-guard part 已整段删除：pwsh/shell 的返回交回宿主自己的截断路径，
本插件只负责电脑操作结果自己的预算。`config.tokenGuard` 不再被读取（`apply()` 启动时会给出一次
迁移提示）。同一次瘦身还删除了自动 before 审计、逐步 batch 审计、全量 trace、展示证明与常驻延迟
指标，`/modules`、`/trace`、`/presentation` 三条路由随之消失；诊断面板收敛为"基本信息"。
逐项对照见 [docs/瘦身记录-2.91.0.md](docs/瘦身记录-2.91.0.md)。

### 托管浏览器

- `computer_browser({op:"launch"})` 为 Edge 和 Chrome 各自复用插件专用的资料目录。使用同一浏览器和 `profile_root`，再次启动会保留网站存下的 Cookie 和本地数据。首次使用固定目录时需登录一次，旧任务目录里的登录状态保留在各自目录中。
- 原生浏览器弹窗会中止当前批次并返回弹窗内容。模型可用 `browser_actions` 的 `{"action":"dialog","accept":true}` 或 `accept:false` 处理普通提示。涉及条款、付款、授权或数据丢失等重要决定时先问用户。网页内的弹窗可通过 `browser_state` 读取，再操作对应控件。

## 后台执行模式

2.92.0 起，"这一次到底在哪执行"是一个**显式状态**，而不是"看调用时恰好走了哪条路径"。状态由宿主路由
保存，工具参数**只能请求更严格**的方式（`clamp`），不能把用户选定的约束放宽。

### 四种模式

| 模式 | 含义 | 动作落在哪 |
| --- | --- | --- |
| `legacy` | 原有前台/托管行为，旧客户端省略新字段时就是它（默认） | 主桌面；需要时切换前台、移动指针、注入键鼠 |
| `attached` | 只操作显式附着的浏览器，不新建实例、不回退全局端点 | 用户自己打开的那个浏览器 |
| `web-background` | 只向本会话、本代次绑定的页面派发（严格网页后台） | 侧栏里观看的同一页；不切换前台，不发 `Target.activateTarget` |
| `app-background` | 只向绑定的独立 Windows 输入环境派发，不在主桌面弹窗/移动指针/注入键鼠 | 独立交互桌面（需要已验证的来宾执行器，见下方清单）。**当前不可选**：`POST /computer-use/state` 会以 `409 MODE_UNAVAILABLE` 拒绝，理由是没有来宾执行器 |

读写入口是 `POST /computer-use/state`（`{sessionId, enabled, mode?}`）；`GET /computer-use/state`
回报 `mode`、`background`（能力表）、`foregroundApproval` 摘要与本会话的 `environments`。前台许可的
回传口是 `/computer-use/foreground` 的三个动词：`GET` 读还剩什么、`POST` 答一次（`{pendingActionId, choice}`）、
`DELETE` 撤回「一直批准」。

面板（`client.js`）新增一节「主桌面前台许可」：问题下面直接是宿主给的三个选项（标签由后端给，面板不另写
一份文案），生效中的「一直批准」逐条列出并带「撤回」。**模式选择器**不在本次交付范围内：模式的读写走
`POST /computer-use/state`。

`app-background` 的工具入口是 `computer_app_session`（`op = open | state | close`）：分类上 `state` 是读、
`open` 是写、`close` 按破坏性动作处理；返回**不透明**的 `environmentId`，用户参数不能指定 Windows 会话或
远端地址。做不到时它说 `unsupported` 并给原因，不会退回主桌面。

### 代次：旧引用跨代失效

每次切模式或停止都会**推进一个代次**。顺序是：先关闭旧代次的新派发 → 等在途动作到可判定的边界
（drain 超时或抛错就**模式不变、代次不推进**，返回 `MODE_DRAIN_TIMEOUT`）→ 再启用新模式。旧代次的
ref、元素票据、票据化批准与排队写入都**不能跨代使用**：跨代派发返回 `MODE_STALE_GENERATION`；切换
期间到达的写入返回 `MODE_DRAINING`，动作没发出去（`delivery=not_sent`）。切到同一个模式是
`MODE_UNCHANGED`：不 drain、不推进代次。

### 前台许可：三选一，并且能撤回

某一步**确实只能**在主桌面完成、而本任务还没有有效许可时，插件暂停并释放写租约，在当前对话里问一句，
选项就是这三个：

| 选项 | 行为 |
| --- | --- |
| **批准此动作一次** | 只执行问题里描述的那一步；单次票据用掉即失效，且绑定动作参数与目标指纹 |
| **一直批准**（仅本任务，可随时撤回） | 本任务内确需前台的后续步骤不再重复询问；能在后台完成的步骤继续后台执行 |
| **拒绝** | 当前步骤及依赖它的后续步骤保持暂停 |

未回答、已过期、`deny` 都等于"保持暂停"（`FOREGROUND_PENDING` / `FOREGROUND_EXPIRED`），**不是批准**。
只有宿主收到的真实用户选择才能建立许可：`source !== 'host'` 一律 `FOREGROUND_BAD_REQUEST`，模型自己写的
文字、`auto` 与"用户看过画面"都不能代替选择。同一待办重复回调返回 `FOREGROUND_DUPLICATE_CALLBACK`，
不会二次派发。撤回走 `DELETE /computer-use/foreground?sessionId=…&taskId=…`：立即停新的前台派发，并作废
待办、票据与许可；任务完成、停止、代次变化也会清除（`FOREGROUND_GENERATION_CHANGED`），已发送但结果
未知的动作先读回。

### 停止 = 三个独立事实

`computer_stop` 不把"停止"揉成一句"已停止"，而是分别回答三件事：

1. **新派发是否已关闭**（代次推进，`MODE_STOPPED`；停止期间再 stop 幂等）；
2. **在途动作处于什么状态**（已取消 / 已完成 / 结果未知）；`actionSent:true && outcome:'unknown'` 的步骤
   只读回、不重放；
3. **输入是否已释放**：已确认 / 待确认 / 无需释放。

A 会话没有持键记录时，关闭 A **不会**释放 B 正在写入的输入——三个事实各自记账。主桌面的物理 Esc
急停仍只作用于原有的前台操作；严格后台任务不建立主桌面的 Esc 捕获范围（`desktop.escCapture:false`）。

### 严格后台只走绑定目标

`web-background` 只认本会话 + 本代次 + 本实例的端点记录，缺记录就停，不回退全局配置或别人的记录；
`app-background` 只向下发给绑定的来宾环境。目标丢失或来宾断连时先暂停并核实状态，不擅自换目标。
批次先整批预检；桌面 v5 的能力表里 `app.stepGate` 恒为 `false`，所以严格后台批次一次只下发可独立确认的
一步，下一步重新检查后再发。关闭观看窗口与关闭任务目标是两件事：只有后者使目标失效。

### 哪些模式现在真能开

开关判定按**证据**，不按"代码写完了"（`MODE_AVAILABILITY`，见 `internal/background-gate.mjs`）：

| 模式 | 能不能开 | 说明 |
| --- | --- | --- |
| `legacy` | 能 | 原有行为一字不改 |
| `attached` | 能 | 只操作显式附着的浏览器 |
| `web-background` | 能，**带限制清单** | 主桌面写入一律要前台许可（已实现已测）；`mode=headless` 的无头启动已接线但未真机验收；`GET /computer-use/state` 的 `background.limitations` 会列出还没做到的部分 |
| `app-background` | **不能**（`409 MODE_UNAVAILABLE`） | 来宾执行器不存在：`computer_app_session(open)` 对每个后端都返回 `ENV_UNSUPPORTED`；本机探针也证明子会话功能未启用（见下节） |

### 无头实例与子会话探针（2.93.0）

**`computer_browser(op=launch)` 现在有两种启动方式。** `mode:'managed'`（缺省）保持旧行为：起一个可见窗口、
等 HWND、必要时最小化——每一步都在碰主桌面。`mode:'headless'` 走严格后台路径：Node 直接用参数数组起进程
（不经 shell、`windowsHide` 只压控制台窗），不创建也不触碰任何窗口，之后 **不会**发送 `Target.activateTarget`。

- 在 `web-background` 会话里**省略** `mode` 时默认取无头（旧会话、旧调用仍是 managed）。
- 后台浏览器默认使用 `persistent`，同一用户和浏览器跨对话复用登录资料。显式传 `profile_mode: "temporary"` 可创建随任务回收的资料目录。
- 只有三件证据齐全才算可用：**进程创建身份可核**（pid + 创建时间/镜像）、**CDP 端点可连**、
  **首个自有页面可读**。缺一件就回 `headless_not_ready` 并写清缺哪件，什么都不派发。
- 关闭走它自己的状态机（`Browser.close` → 等退出 → 删临时目录）。回包丢失时**先查进程**：能证明是自己的
  才终止；证明不了就 `close_unknown` 并保留记录待人工——绝不按进程名回收。
- `/computer-use/state` 新增 `headless`（本会话实例 + 全表计数）与 `childSession`（探针上次结论）。

**严格会话的端点与导航边界（2.93.1）**：

- **端点只认自己**：`web-background` 会话解析调试端点时只看本会话的托管记录。旧兜底（本会话没记录就退到
  任意会话的第一条、再退到全局 profile 目录）在严格模式下**关闭**——缺记录就停，并把原因写进
  `/computer-use/state` 的 `background.endpointStrictness`。
- **导航目标先过策略**（只在严格后台生效）：`http`/`https` 放行；`file://`、`data:`、`javascript:`、
  `blob:`、`mailto:`/`ms-*:` 等外部协议默认拒绝；`about:blank` 是受控例外（标 `internal:true`）。被拒的
  批次在**建立任何 CDP 连接之前**返回 `refused:true` + `WEB_*` 码，一个命令都不发。legacy/attached 的
  既有用法（本地夹具、用户自己附着的页面）**不受影响**。
- **撤权真的关掉浏览器**：`revokeSession`（含 `computer_stop(disable_capability)`）会先调用无头状态机关闭
  实例，再清理 CDP 会话；关闭没确认时**保留记录**并在回执里说明，绝不假装关过。

**子会话探针（`native/session-probe`）**是方案第二阶段"先验证"那一步的落地：一个**只读**的 C# 控制台，
输出固定字段的 JSON（Windows 构建/SKU、Child Sessions 配置与 `WTSGetChildSessionId` 可用性、`mstscax.dll`
与类型库、账号交互/提权状态、逐条 `evidence` 与 `limits`）。它不创建会话、不改策略、不起 RDP。

本机实测结论（build 26200 / Windows 10 Home）：导出存在、版本够，但 `WTSIsChildSessionsEnabled=0`
（功能未启用）、`WTSGetChildSessionId` 返回 `FALSE`/`1168 ERROR_NOT_FOUND`、注册表无 Child Sessions 配置、
`fDenyTSConnections=1`（RDP 被策略禁止）。所以 `childSession.backend.verified` **恒为 false**——
探针的作用是把"为什么不能起来宾"从一句断言变成一份证据，而不是把开关打开。

### 尚未真机验证 / 尚未实现

这一节是清单，不是免责声明。下面每一条都**没有**在真机上跑过，或者根本没有实现，任何"已验证"的说法
都不成立（发布门槛见方案 §"发布门槛"：无法确认隔离能力时不启用严格后台）：

- **子会话辅助程序**：`app-background` 的来宾执行器（`child-session` 后端）没有随包提供，也没有验证过的
  可执行体；该后端一律 `ENV_UNSUPPORTED` / `not_verified`，**不会**静默回退到主桌面。
- **VM 连接**：`vm` 后端只有契约与拒绝路径，没有连接实现；"来宾文件经认证传到宿主暂存"也未做。
- **来宾观察窗口**：任务栏里的实时只读观察窗口（点开可持续观看、最小化后照常执行）没有实现。
- **真实拖拽与原生保存验收**：画布拖拽、应用内"另存为"、保存后取回并重开的整条链路没有真机验收；
  本文只描述已实现的判定与拒绝路径。
- 另有两项虽已接线但**未跑过真实往返**：前台许可的问题出在对话里、由宿主的对话回调答回来，本机只跑了
  模块级拒绝/批准路径；模式切换的真实 drain（取消在途桌面动作）也没有在真机上计时。
- **网页副作用仍未被边界覆盖的部分**（2.93.1 如实列出）：真正把下载拦下来（未接 `Browser.setDownloadBehavior`）；
  权限提示（地理位置/通知/摄像头/麦克风/剪贴板）；页面**自己**发起的协议跳转（`location='ms-settings:…'`、
  `<a href="mailto:…">`）、`<meta refresh>` 与 HTTP 30x 重定向、iframe 内部导航——这些不经过 Node 侧的
  导航参数，所以本轮的策略层不覆盖；上传仍取 `step.files` 里的任意本机路径（"从已授权文件取数"未做）。

## 来宾执行链路（2.94.0，通道层已通、执行层未做）

第二阶段剩下的那半个世界：**来宾里跑的执行体**。这一轮把"两半能对上"这件事做成了可复现的证据，
但**没有**把 `app-background` 打开——本机探针仍然是"子会话功能未启用、RDP 被策略禁止"。

| 模块 | 做什么 | 证据 |
|---|---|---|
| [guest-protocol.mjs](internal/guest-protocol.mjs) | v1 帧层（NDJSON、7 种 kind、超长帧丢弃、UTF-8 跨块解码） | `guest-protocol-test` 82/0 |
| [guest-bridge.mjs](internal/guest-bridge.mjs) | 握手校验（会话/身份/版本）、请求记账、取消、释放三档、关闭顺序、断线不重连 | `guest-bridge-test` 187/0 |
| [guest-agent](native/guest-agent)（C#） | 协议另一端：`hello`/`ping`/`procinfo`/`release`/`stop`，跑在宿主会话时**拒绝服务并退出 2** | `guest-agent-contract-test` 46/0（真进程往返） |
| [guest-launch.mjs](internal/guest-launch.mjs) | 启动前置条件（会话已核实/执行体在/交互账号）、注册计划、`RunEx` 形状、卸载 | `guest-launch-test` 28/0 |
| [guest-delivery.mjs](internal/guest-delivery.mjs) | 交接目录分配、校验后发布、部分传输不发布、重传幂等 | `guest-delivery-test` 111/0 |
| [environment-policy.mjs](internal/environment-policy.mjs) | 锁屏/注销/断连/帧过期/结果未知 → 暂停；剪贴板默认关；观察只读 | `environment-policy-test` 62/0 |

**端到端证据**：`guest-integration-test.mjs`（20/0）真的 spawn `guest-agent.exe`、走真 stdio 管道，
跑完整 `connect → ping → procinfo → release → 未知方法 → sendStep → status → close`，再验两条拒绝路径
（跑在宿主会话里被拒、身份不符被拒）。这条测试**抓出两个真实的协议不一致**（帧级 `v` 字段、`reply.ok`），
两边现已对齐。

**明确没做**：捕获/观察窗口的**客户端呈现**（帧已经从 `capture` 出来了，侧栏还没有画它的地方）、
真子会话里的运行（本机不可用）、拖拽 / IME / 文本回读 / WGC 捕获、跨进程并发台账。

### 执行层（2.95.0）

- **`step` 真的动了**：click/move/scroll/key/type/wait 用 `SendInput` 投递；执行前用
  `OpenInputDesktop` + 桌面名判定**输入桌面可写**，不可写就 `GUEST_STEP_DESKTOP_UNAVAILABLE` 且零投递。
  `verified` 只报能核的（move/click 回读 `GetCursorPos`）；key/type 无法回读就恒 `false`。
  来宾**不**调 `SetForegroundWindow`——它只往当前焦点投事件。
- **`capture` 真的抓了**：GDI → png/jpeg base64 + 尺寸/字节/sha256/`capturedAt`/`staleAfterMs`；
  超 `maxBytes` 回 `GUEST_CAPTURE_TOO_LARGE` 并给建议质量，不静默降质。
- **`RunEx` 真的能投**：`native/runex-helper`（`IRegisteredTask::RunEx` + `TASK_RUN_USE_SESSION_ID`）+
  [runex.mjs](internal/runex.mjs)；`guest-launch.planRunEx` 在 helper 在盘时给出**可执行**计划。
  ⚠️ 本工作区的 exe 带 DSH 沙箱的 Low 完整性标签，带标签调 `RunEx` 会被拒（`0x80070005`）；
  构建脚本末步会用 `icacls /setintegritylevel Medium` 修掉并记进 `build-info.json`。
- **三个新 op**：`computer_app_session` 的 `watch`（只读、不转发输入）/ `release`（三档 + 是否确认）/
  `deliver`（校验后发布，`actionSent:false`），判定都在 [environment-ops.mjs](internal/environment-ops.mjs)。

### 观察窗口与父状态（2.96.0）

- **`/computer-use/watch`（只读）**：`GET` 回元数据（有没有帧 / 新不新 / 多大，**不含 base64**）、
  `GET&take=1` 取一帧、`DELETE` 清一帧。只认本会话的环境；别人的环境与"没有这个环境"给同一个答案。
- **面板「观察窗口（只读）」**：先轮询元数据，`stale === false` 时才取图；画面过期只标出来、不阻断。
  面板没有任何写入口，也不把"点画面"映射成"点桌面"。
- **父桌面采样**（`native/parent-state` + [parent-state.mjs](internal/parent-state.mjs)）：WTS 连接状态 +
  `OpenInputDesktop` + 桌面名，`loggedoff` 与 `disconnected` 分开；5 秒 TTL；helper 缺失时判定层回
  `ENV_PARENT_STATE_UNKNOWN` 并暂停，**不猜**默认值。`deliver` 会先看父桌面：锁屏/注销/读不到 → 暂停。
- **一条实测事实**：本机 `WTSSessionInfoEx.SessionFlags` 的 LOCK 位与真实输入桌面矛盾（报 LOCK，但输入桌面是
  `Default`），所以 `locked` 按桌面名判定，SessionFlags 只在输入桌面打不开时兜底。
- **`step` 补 drag 与长文本**：`drag` 逐路点移动、按下与松开成对（中途失败先补 `LEFTUP`），`verified` 只在
  结束后光标等于 `to` 时；`type` 上限 8192 并内部分段，任一段失败整步失败、超限不截断。

### 来宾链与验收（2.97.0）

- **链编排**（[guest-chain.mjs](internal/guest-chain.mjs)）：`probe → preconditions → register → deliver → handshake`，
  每阶段留证据，失败停在那一步。**永远不返回 `ok:true`**：五步全通也只回 `CHAIN_VERIFIED_PENDING`。
  `computer_app_session(op=open)` 在后端未验证时会跑一次编排并把证据附在回执上（仍然 `ok:false`）。
- **验收能跑了**：`node acceptance-run.mjs`（或 `GET /computer-use/acceptance`）逐条执行方案 §111–120 的十条用例，
  给 `PASS/FAIL/NOT RUN`，退出码 0/1/2。脚本**不锁屏、不注销、不断网**；需要人工条件的用例一律 `NOT RUN` 并写清。
  本机真实结果：**PASS 0 / FAIL 0 / NOT RUN 10**（子会话未启用）——详见 [VERIFICATION.md](VERIFICATION.md)。
- **`type` 有了真回读**：UIA `ValuePattern` 或 `WM_GETTEXT`，比对"投递前基线 + 本次文本"，对上才 `verified:true`；
  对不上就 `verified:false` 并说明原因。`ime:true` 走 imm32，本机一律 FALSE → 如实 `GUEST_STEP_NOT_IMPLEMENTED`。
  `capture(source:'wgc')` 在 WGC 未编入时回落 GDI，但回执同时给 `sourceRequested`/`sourceUsed`。

### 提交幂等与进度面（2.98.0）

- **提交幂等**（[submit-guard.mjs](internal/submit-guard.mjs)）：只有读回 `proved:'not-applied'` 才允许重发；
  `inconclusive` 一律"仍然未知、不许重发"；`refused` 不占位；表满拒绝新提交而不是淘汰未知记录。
  `/state` 的 `submits` 列出待读回的提交（只有哈希与目标摘要，无明文）。
- **统一进度面**（[progress-view.mjs](internal/progress-view.mjs)）：`/state` 的 `progress.steps` 只含**有证据**的步骤，
  `percent` 没据就是 `null`；`paused`（锁屏/等许可/待读回）与 `failed` 分开。
- **面板**：「来宾链与验收（只显示已有证据的）」显示链的阶段表、可点「跑一次十条验收」、并列出进度步骤。

### 守卫接到派发点（2.99.0）

- **`computer_app_session(op=step)`**：来宾动作只有一条派发入口——**策略 → 守卫 → 桥**。父桌面锁屏/注销/
  帧过期/断连直接拒（`actionSent:false`，零事件）；同一动作在途或未证实 → `SUBMIT_*` 拒绝；都过了才发。
  回执把 `actionSent` 与 `outcomeConfirmed` 分开给，超时 `readBackRequired:true`（先读回，不重放）。
- **网页提交**：press 回车 / click 提交控件 / fill 后同一击，在 `Input.dispatch*` 之前问守卫；被拒时
  `delivery:'not_sent'` 且 CDP 计数不变。**注意**：`browser-tools.mjs` 还没把 `guard` 传进去，
  真浏览器上的这条路径尚未启用——注入项缺省时不改变既有行为。

**`/computer-use/state` 新增 `guest`**：本会话的连接、上限，以及一句"`verified` 恒 false"的说明。

## 兼容性

| 维度 | 已验证 / 要求 |
| --- | --- |
| DSH desktop/runtime | `0.3.0-rc.1` Windows 桌面运行时通过会话开关和工具调用验证。旧版兼容范围见 `package.json` 的 `engines.dsh`。 |
| Node（宿主内） | `>=20` 可加载桌面能力；完整浏览器能力需要全局 `WebSocket`（Node 22+ 稳定） |
| 开发/测试 Node | `>=22.15.0`（测试使用 `node:module.registerHooks`） |
| 操作系统 | Windows 10/11 x64；SendInput + GDI + UI Automation |
| PowerShell | Windows PowerShell 5.1 优先；PowerShell 7 只作兜底，不保证 GAC 程序集 |
| 桌面会话 | 需要可交互桌面；锁屏、无交互服务会话、更高完整性级别目标会失败 |
| 浏览器通道 | 另需显式 CDP endpoint、受控启动的浏览器或可读的 `DevToolsActivePort` |

没有验证过的组合不要按「应该可以」宣传。`engines.dsh` 只声明实测过的 0.2.x 段；升级宿主后先跑
`doctor`，再决定是否扩大范围。`package.json` 的 `dsh.compatibility` 逐版本记录兼容性——范围不代替
逐项证据。

## 装完先看什么

```powershell
# 离线：安装包、profile、链接、bundles、重复挂载、PowerShell、发行身份
node "<插件根>\doctor.mjs" --profile desktop

# 正式发行验收：缺 release-manifest.json 也算阻断
node "<插件根>\doctor.mjs" --release --profile desktop

# 宿主活着时：在线 doctor + 按会话 state
node "<插件根>\doctor.mjs" http://127.0.0.1:<端口> --json
(Invoke-WebRequest "http://127.0.0.1:<端口>/computer-use/state?sessionId=<会话 id>" -UseBasicParsing).Content

# 显式拉起后端（会 spawn worker；默认 doctor 不碰桌面）
node "<插件根>\doctor.mjs" http://127.0.0.1:<端口> --probe-backend

# 宿主启动失败：直接提取原生 Diagnostic report 的首个失败
node "<插件根>\doctor.mjs" --diagnostic "<报告文件>"
```

端口以 DSH 实际启动的 Web 端口为准。界面验证：重启后打开会话，输入框工具栏出现「电脑操作」芯片，
点一下变为开启态；它旁边应有「效果」入口。

## 排障顺序：先分清「哪一层」坏了

| 阶段 | 特征 | 先读什么 |
| --- | --- | --- |
| 安装命令失败 | CLI 非零退出；解压/路径/包管理器/兼容性报错 | 安装日志、`dsh.cmd`、profile、依赖解析 |
| **整个 DSH 启动失败** | 系统错误弹窗；required entry 无法激活；`agent-loop` 等待 `tools` | **原生 Diagnostic report 的第一处 `Failed plugins` / cause**；不要先跑在线 doctor |
| 单个插件不激活 | DSH 能开；路由不存在；加载器有错误 | 宿主日志里的 `computer-use`、`DUPLICATE_INSTANCE`、`defineTool` 报错 |
| 预设不可用 | 桌面仍运行；某预设标 broken/invalid | 预设 bundle 是否安装、`workspace-dependencies` 的 `source` |
| 芯片/覆盖层异常 | 宿主活着；renderer console 异常 | 前端日志、`/status` 的版本/`buildId`、`indicator.state` |
| 开启芯片或首次调用失败 | DSH 可用；worker 起不来或 503 | `doctor --probe-backend`、PowerShell、UIA、权限 |
| 使用中 worker 退出 | `WORKER_EXITED` / `START_TIMEOUT` / `TIMEOUT` | worker stderr、UIA provider、执行预算 |
| 工具可见但被拒 | `NOT_AUTHORIZED`、hidden、子代理拒绝 | 会话授权、scope、实际 agent 绑定 |
| 仅浏览器不可用 | `capability_unavailable`、无 CDP endpoint | WebSocket/fetch、调试端口 |
| 目标应用没打开 | DSH 正常；目标 Electron 应用无窗口 | 是否经 `app_launch` 启动、`ELECTRON_RUN_AS_NODE` |

**宿主整体启动失败时，不要用「插件在线 doctor 返回 404」推根因**：404 只说明该 origin/path 没有可用
路由，可能是错误端口、错误实例、未挂载或加载失败。先读原生报告的"第一个异常"。

### 判据

* `DUPLICATE_INSTANCE`：同一宿主第二次挂载在注册前被拒；日志带已有实例的路径/版本与本次路径/版本。
* `RELEASE_BUILD_MISMATCH`：`release-manifest.json` 与磁盘文件不一致——半套升级/混装。
* `RELEASE_SCRIPT_MISSING`：`backend/release-input.ps1` 缺失；worker 被强杀时无法释放按住的键。
* `PROFILE_EXTRA_MOUNT` / `PROFILE_BUNDLE_DUPLICATE`：用户 `cordis.patch.yml` 里还有第二份本插件行，或
  `dsh.profile.bundles` 里重复。
* `BUNDLE_NOT_ENABLED`：依赖存在但 bundle 未启用（`add` 对已有依赖不会自动补）。
* `CORE_PACKAGE_COPY`：profile/插件目录里有核心包副本；确认它指向宿主自带版本。
* `WEBSOCKET_UNAVAILABLE`：浏览器底层缺全局 WebSocket；桌面工具不受影响。
* `INDICATOR_INTEGRITY_TOO_LOW`：helper 完整性太低，装得上钩子但收不到 UIPI 投递——只有位置轮询，
  表现是"只有待机和移动"。
* `BACKEND_BLOCKED_BY_AV`：worker 被安全软件拦截（AMSI / 隔离 / AppLocker·WDAC）。处置是提交误报样本，
  **不要**关 AMSI 或长期加排除项。

宿主解析层判据（出现在 `doctor` 的 `resolve` 层与 `/computer-use/status` 的 `runtime.resolution`）：

| 判据 | 含义 | 下一步 |
| --- | --- | --- |
| `HOST_NOT_IDENTIFIED` | 找不到任何宿主包根 | 用 `--dsh-cli` / `--host-entry` 指定入口 |
| `ASAR_RUNTIME_REQUIRED` | 只找到 `app.asar` 里的包，当前进程是普通 Node | 用桌面端 Electron 进程启动，别用系统 node |
| `PACKAGE_NOT_RESOLVED` | 官方通路失败且候选根里没有该包 | 确认安装目录就是运行中的那份 DSH |
| `HOST_PACKAGE_IMPORT_FAILED` | 找到包但 `import()` 失败 | 看 error 原文；**不会**改用别的副本 |
| `HOST_INSTANCE_CONFLICT` / `HOST_INSTANCE_MISMATCH` | `DSH_APP_MODULES` 或记录的活动宿主与运行中的不一致 | 取消该变量，或指向运行中的那份并重启 |
| `HOST_PACKAGE_LOCAL_COPY` | 官方通路落到了插件旁边的副本 | 删掉该副本；宿主会自己提供 |
| `SCOPE_RESOLUTION_DEGRADED` | `dsh-scope` 解析失败，schema 可见性降级 | 与 `PACKAGE_*` 同样的排查顺序 |

## 从旧包迁移

旧包 `@local/dsh-app-launch` 已并入本插件（`@local/dsh-token-guard` 那部分已在 2.91.0 删除，
不再需要迁移它的配置）。迁移顺序：

1. 记录实际启用的旧包、旧 bundle 行和用户手写 patch；
2. 备份 profile 的 `package.json` 与 `cordis.patch.yml`；
3. 把旧配置迁到本插件的 `appLaunch` 段（键名不变）；旧 `tokenGuard` 段可以整段删掉；
4. 完整退出 DSH；
5. 移除明确重复的旧包/旧行（卸载包不等于自动删除用户手写 patch）；
6. 安装完整新目录，重启，确认唯一实例；
7. 跑 `doctor --profile <name>`，确认没有 `LEGACY_*` / `PROFILE_EXTRA_MOUNT`。

## 构建与发行身份

* `backend/parts/*.ps1` 是源码，`backend/worker.ps1` 由 `node tools/build-worker.mjs` 生成；
  `--check` 会挡住"片段改了但没重新生成"。
* `release-manifest.json` 由 `internal/release-manifest.mjs` 的 `writeReleaseManifest()` 生成，
  `releaseBuildId` 覆盖 **98 个生产文件**（含 `index.js`、`client.js`、`native/` 的可执行体、
  `assets/` 的全部图集与 `interaction/`）。
* 宿主启动时重新计算并与清单比对；`/status` 的 `runtime.release` 和 doctor 都会显示。
* 候选包用 `node tools/pack-candidate.mjs` 组装，发行验收用 `node tools/release-acceptance.mjs`；
  打包器排除 `dist/`、`artifacts/`、`_zips/`、旧 `*.zip`/`*.tgz` 与输出目录。
* 同一版本号可能有多个构建（例如只改文档）。判断"装的是不是这一版"看 `release-manifest.json` 的
  `releaseBuildId` 与包 SHA256，不要只看版本号。

## 开发自检

```powershell
node tools/build-worker.mjs --check
node tools/release-verify.mjs --dir . --build   # 逐文件 SHA256，构建期口径
node tools/release-acceptance.mjs               # 发行验收
node security-block-test.mjs                    # 安全软件拦截的识别与处置
node indicator-helper-test.mjs                  # 覆盖层/指针协议
node harness-test.mjs                           # 工具与路由注册
node host-contract-test.mjs                     # 宿主契约：peers、四种布局、冲突、asar
node degraded-bootstrap-test.mjs                # 导入失败时仍能回答 503
node doctor.mjs --release
```

测试依赖 Node `>=22.15`（`node:module.registerHooks`）；宿主内嵌 Node 与系统 `node.exe` 可能不同，
不要把系统 Node 的版本当成宿主版本。全量套件与其中的"已知失败"见 [VERIFICATION.md](VERIFICATION.md)。

## 权限与边界

* 电脑操作默认关闭，按会话授权；子代理不能从内部放宽。
* 截图、UIA 文本、剪贴板可能包含敏感信息；`save_path` 写入的位置由调用方负责。
* 覆盖层只画画面：不伪造按钮状态、不补发输入；`visualActivity` 只驱动动画，操作成败仍由执行内核判定。
* `doctor` 只读配置与包文件，不读取 `.credentials.yaml`，不打印凭据。
* 浏览器通道只连接显式配置/受控启动的 CDP endpoint，不扫描任意已打开浏览器；"回环调试连接"不表示
  浏览器导航不会访问外网。

## License

MIT

## 诊断与证据（A1–A5 / B6–B12）

* [docs/diagnostics-and-evidence.md](docs/diagnostics-and-evidence.md) —— `/status` 与 `/state` 的分工、预算 v2（运行/磁盘绑定、窗口采集"不限"、页大小）、耗时口径、缓存命中率、只读观察者三角色、`/trace` 的参数与游标、读票据（TTL/次数/续期/撤权）、`/evidence-content` 与 `/presentation` 三个阶段各自证明了什么。
* [docs/observation-config.md](docs/observation-config.md) —— 观测相关配置键：哪些是既有的、哪些是本次新增（`auditBeforeMaxMs`、`beforeText`），以及 before 采样预算与公开调用剩余时间的关系。

界面上：合成器「电脑操作」芯片右侧的「详情」打开插件实例诊断；「证据」打开本会话的交付物与 trace（需要读取权限，且它不会改变电脑操作的开关）。
