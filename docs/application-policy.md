# 应用准入规则（`config.appPolicy`，1.51.0 起）

从 1.51.0 起，插件可以在**派发之前**按应用拒绝读、写或启动。这是本插件唯一一道不依赖模型自律的
范围控制：配置为空时行为与 1.50.1 完全一致；一旦配置了规则，同一目标从任何工具进来都走同一套判断。

规则写在宿主配置里（`cordis.patch.yml` 或插件行的配置）。它属于**可信配置**：模型不能通过工具参数
打开或关闭它，插件也不从页面文字、模型生成的文件或控制台输入加载规则。

## 规则形状

```yaml
appPolicy:
  - id: deny-bank-window          # 必填，错误信息里会点名它
    effect: deny                   # deny | allow，必填
    scopes: [write]                # read | write | launch，省略表示三者都算
    priority: 10                   # 可选，默认 0；多个 deny 同时命中时报优先级最高的那个
    onUnknown: deny                # 可选：report（默认）| deny | allow
    note: 银行窗口不接受自动操作     # 可选，会出现在拒绝原因里
    match:
      process: chrome              # 简写 = { kind: exact, value: chrome }
      title:
        kind: regex                # exact | glob | regex
        value: 'bank|网银'
        flags: i                   # 只有 regex 用得上，按 JS 正则的 flags 写
      class_name: BankWindow       # 也支持 image、publisher
```

匹配字段：`process`、`image`、`title`、`class_name`、`publisher`。一条规则里写了几个字段就要全部命中。

## 冲突与例外

- **deny 优先。** 两条规则同样命中时，写配置的顺序不影响结果。
- **例外必须点名。** 只有 `allow` 规则在 `override` 里点名某条 `deny` 规则、匹配字段**更多**（更窄）、
  且 `priority` 不低于它时，才能压过它：

```yaml
appPolicy:
  - id: deny-bank
    effect: deny
    match: { title: { kind: regex, value: bank, flags: i } }
  - id: allow-bank-sandbox
    effect: allow
    override: [deny-bank]
    match:
      title: { kind: regex, value: 'bank sandbox', flags: i }
      process: sandbox-browser
```

`allow-bank-sandbox` 有两个匹配字段，`deny-bank` 只有一个，因此例外成立；换成同等宽度就不成立。

## 读不到身份时

`onUnknown` 决定一条无法求值的规则怎么处理：

| 取值 | 行为 |
|---|---|
| `report`（默认） | 不命中，但记进 `runtime.policy.decisions.unknownTargets` 和 `runtime.policy` 的 `unknown` 列表 |
| `deny` | 按拒绝处理（"读不到"不等于"没关系"） |
| `allow` | 明确表示这种情况放行 |

这一版的 `runtime.policy.identityConfidence` 是 `partial`：worker 的窗口列表里没有进程创建时间和映像
路径，所以规则只能可靠地匹配到 `process` / `title`。按 `image` 或 `publisher` 配规则时，请把
`onUnknown` 一并想清楚。

## 拒绝长什么样

被拒绝的调用抛 `[TARGET_DENIED_BY_POLICY]`，带 `code: 'TARGET_DENIED_BY_POLICY'` 与
`delivery: 'not_sent'`——**什么都没发出去**，且不占用桌面控制权、不启动 worker。原因里会写规则 id、
动作方向（read/write）和怎么改（改目标，或在可信设置里改规则）。

## 规则编不出来时

一条规则写错（没有 `id`/`effect`、正则非法、`match` 为空——那会命中所有窗口）只影响它自己：错误收集在
`runtime.policy.errors`，其余规则照常生效，并在启动日志里报一次。

## 已知边界

- 坐标点击没有 `hwnd`，此时身份未知，按 `onUnknown` 处理；不要以为"没有窗口"就等于"没有规则"。
- 浏览器工具走的是 CDP 会话，这一版没有把 `origin` 纳入规则；需要按站点限制时请先不要依赖本表。
- 应用启动**已接入** `launch` 作用域（2.77.0）：`computer_launch` 走 `call` 时按 `launch` 判定，
  `app_launch` 在自己的挂载点被包了一层同样的判定（它直接起进程，不经过 `call`）。判定用**目标文件名**
  （去掉目录与 `.exe`），所以为 `regedit` 写的规则也能拦住 `C:\Windows\regedit.exe`。
  `launch-policy-test.mjs`（7 条）覆盖两条工具，以及"没配置策略时行为一字不变"。
- 规则不会解除既有的会话授权、Esc 闩锁、落点检查或停止链：准入只是多加一道门，没有拆掉任何一道。
