# 诊断与证据（2.91.0 前归档）

> **归档说明（2.91.0，2026-11-14）**：这份文档描述的是**已被瘦身删除**的那套界面——预算 v2 表、
> 延迟分位、缓存计数、观察者树、交付物列表、证据票据与全量 trace。它们连同 `/trace`、`/presentation`、
> `/modules` 三条路由一起移除了；`/status` 现在只回答"能不能用 / 要不要重启 / 上一次为什么失败"。
> 当前行为见 [瘦身记录-2.91.0.md](瘦身记录-2.91.0.md)。保留下来的内容只是历史依据，不要按它去调接口。

这份文档回答"界面上的这个数字是从哪来的、它到底证明了什么"。它刻意分成两半：**诊断**（插件实例的事实）与**证据**（某一次调用、某一份交付物的事实），因为把两者混在一起，最容易出现"看起来有证据"的界面。

## 1 `/state` 与 `/status` 不是同一件事

| 路由 | 口径 | 用途 |
| --- | --- | --- |
| `GET /computer-use/state?sessionId=…` | **当前会话**的能力开关、控制状态、进度、覆盖层 | 合成器芯片 |
| `GET /computer-use/status` | **插件实例**的基本信息：版本、构建、可用性、是否需重启、最近失败 | 设置页「电脑操作诊断」、芯片「详情」 |

两条结论必须记住：

1. `/status` 里的计数**都不按会话切分**；只有 `lastError` 是按会话过滤的（它是本会话的失败摘要）。
2. `/status` 读取失败**不能**被渲染成"能力已关闭"。它们是两条状态机；一次失败的诊断只说明诊断读不到。

## 2 预算 v2（`/status.budget`）

```json
{
  "schema": "dsh.computer-use.budget/v2",
  "source": { "loadedReleaseBuildId": "…", "loadedFingerprint": "…", "diskReleaseBuildId": "…" },
  "limits": {
    "actions": { "maxSteps": 50 },
    "windows": { "collectionLimit": null, "unlimited": true, "pageLimit": 30 },
    "text": { "defaultMaxChars": 20000, "unit": "utf16-code-units" },
    "receipt": { "maxChars": null }
  },
  "deprecated": { "maxWindows": 30 }
}
```

* `source` 把"运行的是哪一份"与"磁盘上是哪一份"分开。以前的实现每次读磁盘清单，却把**当前加载代码里**的常量当成"这份构建的上限"——热更新时会拼出一个从未存在过的组合。
* `windows.collectionLimit` 来自真正的配置 `windowCollectionLimit`。未配置就是 `null` + `unlimited: true`，**不是** 30。
* `windows.pageLimit` 是分页默认值（一页多少条），不是采集上限。
* `text.unit` 写出来，是因为 20,000 指的是 UTF-16 code units，不是字节。
* `receipt.maxChars: null` 表示"没有配置回执上限"，不是 0。
* `deprecated.maxWindows` 保留旧值，只为解释历史证据；它已经不参与任何运行路径。

## 3 耗时：0 是值，缺失不是 0

`latencyOf` / `latencyByTool` 只统计 `typeof elapsedMs === 'number' && Number.isFinite && >= 0` 的记录。

* `elapsedMs: 0` 是一次真实测量，保留；
* `elapsedMs: null`、空字符串、NaN 一律**不进分布**，界面上显示 `—`；
* 桌面调用的 `elapsedMs` 由最外层 `withTrace` 用单调时钟补齐，包含门禁、等待、采样与取消——子阶段的 `backendMs`/`captureMs` 不能代替它。

## 4 缓存命中率

`captureCache` 的命中率 = `hits / (hits + misses)`。

* 分母为 0 时显示 **尚无查找**，不是 0%；
* 这只代表 `captureCache` 对象自己的查找，**不**等于原生编码前的跳过比例。两者不能相加，也不该放在同一张表里比较。

## 5 只读观察者：三个角色，存活不等于健康

`/status.observerRoles` 逐角色报：

| 角色 | 字段 | 说明 |
| --- | --- | --- |
| `main` | `configured` / `state` / `pid` / `generation` / `restartsRemaining` / `stalls` / `fallbacks` / `lastStall` | `observerRole: 'auto'` 时才存在 |
| `text` | 同上 | 文本读取用的独立只读进程 |
| `read` | `started` / `state` / `pid` / `generation` | 惰性启动的隔离读后端 |

`observer: null` 只说明**主**观察者没配置。它**不**等于整套隔离没启用：文本观察者与隔离读后端是另外两个只读角色。

界面上的措辞只有"未配置 / 未启动 / 进程存活 / 已退出"——**没有** "健康"。一个活着的进程不等于答得上来；那需要一次真实的读。

## 6 trace：参数、游标、TTL

`GET /computer-use/trace?sessionKey=…&limit=20&cursor=…&tool=…&outcome=…`

* `limit` 1–100，默认 20；
* `cursor` 是 **seq 的排他上界**（`seq < cursor`），不是 offset；下一页沿回执里的 `cursor` 走；
* `tool` / `outcome` 为空时**不要发送该参数**：`tool=` 会匹配不到任何工具，而不是"全部"；
* `?seq=N` 读单条详情；过期或被容量淘汰的记录返回 404，并说明"可能已过期"——它不等于"这个调用从未发生"；
* trace 有 TTL（默认 10 分钟）与容量上限（默认 200 条 / 512 KiB）。`stats.dropped` 是被淘汰的条数，不隐藏。

记录形状是 `dsh.computer-use.trace/v2`：

```json
{
  "schema": "dsh.computer-use.trace/v2",
  "seq": 9, "at": 1790000000000, "sessionId": "…", "turn": "3", "callId": "cu-…",
  "kind": "read",
  "action": { "tool": "computer_ui", "params": { } },
  "delivery": { "transport": "not_sent", "input": "not_applicable", "source": "read" },
  "verification": { "status": "not_requested", "checks": [] },
  "resourceRefs": [ { "kind": "deliverable", "id": "dlv-…", "lifetime": "persistent", "role": "observation" } ],
  "outcome": "ok",
  "elapsedMs": 12.4
}
```

`delivery.input` 的语义（这张表就是"别把 IPC 当桌面"）：

| 事实 | `delivery.input` | 说明 |
| --- | --- | --- |
| 纯观察调用 | `not_applicable` | 读成功也不等于写入被验证 |
| 门禁在任何输入前拒绝 | `not_sent` | 保留稳定拒绝 code |
| worker/CDP 确认派发完成 | `sent` | 不自动 `passed`，仍需回读证据 |
| 部分事件已发送 | `partial` | 禁止建议盲目重放 |
| IPC 写了但超时/无回执 | `unknown` | 不能据"已派发"宣称 `sent` |
| 回读不符但输入确实发送 | `sent` + `verification.failed` | 不能把历史投递改成 `not_sent` |

旧记录（v1）迁移时：`delivery.outcome` **不是**输入证据 → `input: 'unknown'`；只有 `actionSent: false` 且语义明确才映射 `not_sent`；缺 `verification` 保持 `not_requested`，绝不补 `passed`。不认识的 schema 版本跳过并计数，不猜着解释。

## 7 读票据（能力，不是认证）

票据在**开启电脑操作**的应答里签发一次；`POST /computer-use/evidence-ticket {sessionKey}` 可以再要一张，但只在会话**已经开启**时：

* 不开启能力、不 `sessions.grant`、不 `warmBackend`、不取写租约、不改 epoch；
* 有 TTL（默认 30 分钟）与次数上限（默认 200 次）；旧票还有剩余时可以续期（检查不消耗次数）；
* 绑定会话与用途：`trace` / `deliverables` / `content` / `presentation`，一张票读不了另一个用途；
* 撤销会话（关掉开关、宿主撤权）时票据一起作废；
* 发送方式：`?ticket=` 或 `x-computer-use-ticket` 头。`sessionKey` 只是筛选条件。

**它证明了什么**：请求来自这台机器（回环能力）。
**它没证明什么**：某个人类批准了任何事。宿主没有可信 principal，这一点写在票据的 `provenance.humanAttested: false` 里，不靠读者猜。

401 与 403 的区别：401 = 过期/用尽（可以重新申请）；403 = 没带/不认识/换会话/换用途（重试没有意义）。

## 8 原存档与展示阶段

`GET /computer-use/evidence-content?sessionKey=…&kind=deliverable|artifact&id=…`

* 只接受 `kind` + `id`，**不接受路径**；属主校验是 store 自己的；
* 发送前做**严格**健康检查（大小 + SHA-256）：`missing` / `changed` / `expired` 一律 409 `EVIDENCE_UNAVAILABLE`，不会把另一份字节顶着旧名字送出去；
* 只内嵌 `png`/`jpeg`/`webp`（其它 415）；artifact 走 JSON 文本，页面用 `textContent` 呈现，不执行 HTML。

`POST /computer-use/presentation {sessionKey,id,presentationId,phase,code?}` 上报一次打开的三个阶段：

| 阶段 | 何时记 | 证明了什么 |
| --- | --- | --- |
| `requested` | 用户按了打开 | 意愿 |
| `served` | 服务器把字节发完 | 传输完成 |
| `rendered_visible` | `img.decode()` 成功且可见 | **页面自报**它显示了；不是"真人读过" |
| `failed` | 请求/hash/解码/渲染失败 | 稳定 code，不记正文 |

幂等按 `(presentationId, phase)`：重复上报不重复计数。历史 `attempts`/`lastShownAt` 保留兼容，并明确标为 **legacy request count**——旧路由在读取成功之前就计数了。

## 9 before 采样

* `auditBefore`（既有）：`cache`（默认，用最近一次窗口枚举，带年龄）或 `read`（在有界预算内现读一次 `windows`）。
* `beforeText`（新增，默认 `auto`）：控制 `click_text` / `select_text` 的前态采样；`off` 表示不采。
* `auditBeforeMaxMs`（新增，默认 400，上限 1000）：单次采样预算；实际超时 = `min(采样预算, 公共剩余时间 - 派发余量)`，剩余不足是 `BUDGET_NOT_ENOUGH`，不额外赠送时间。

`before` v2（`dsh.computer-use.before/v2`）里每一项都带来源与年龄：

* `focus.source`：`cache`（上次枚举）或 `windows`（这次现读）；`ageMs` 从**观察完成时刻**算起，永不为负；
* `control.supportedPatterns`：只是"支持哪些能力"，**不是**当前值。`patternStates.toggle` / `expandCollapse` / `rangeValue` 在当前纯 JS 结果里读不到，因此是 `unavailable` + `NOT_EXPOSED_BY_WORKER`；
* `control.patternStates.selection`：只留 `chars` 与 `sha256`；空选择是 `status: 'ok'` + `chars: 0`（已知为空），provider 不支持是 `unavailable`；
* `target.rect` 是**控件**的矩形，不是 `click_text` 匹配到的文本范围。

采样走 `role: observer` 的独立只读进程（`windows` / `uitree` 都在只读白名单里）。它**不**回退到驱动输入的宿主 worker，也不发 `uiact` / `get_value` / `get_caret`（这几条不在观察者白名单，需要原生扩展）。取消、撤权、公共截止时间耗尽会**抛出**，不会被当成"这次没采到"。

## 10 文本：来源、覆盖范围

`computer_ui` / `computer_observe` 的 `text` 字段现在带 `source` / `coverage` / `sizeKnown` / `scannedBytes`：

| `source` | 含义 | 真实收益 |
| --- | --- | --- |
| `string` | 小字符串，head/tail 快路径 | 不加异步、不加流 |
| `chunked_string` | 已在内存里的字符串，按码点安全切块 | 避免再复制一份完整 UTF-8 Buffer；**IPC 没有减少** |
| `file` | 受控 artifact 文件，按需读 | 不 `readFile` 全文 |
| `unreadable` | 这个字段既没有文本也没有可读文件 | 明确说没读 |

`coverage`：`whole` / `head_tail` / `scanned_prefix`。最后一种是**提前停止扫描**——手上的"尾部"是已扫描前缀的尾部，不是文档尾部；原总字符数未知就是未知。

不要在验收里把 `chunked_string` 说成"零拷贝传输"。真正的"worker 到宿主不整串传输"需要原生分块协议，那是另一项工作。
