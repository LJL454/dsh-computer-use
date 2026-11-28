# 兼容性与能力（生成文件，请勿手改）

本文件由 `node tools/generate-docs.mjs` 生成。

- 插件版本：3.0.1
- 平台：Windows（SendInput + GDI/PrintWindow + UI Automation）；浏览器工具另需本地 CDP endpoint 与可用的 WebSocket 实现。
- 计数器是实时的，不是常驻直方图：`/computer-use/status` 只报本实例的工具调用、拒绝、守卫拦截与重试等待；没有测过的时间就是没有这个字段，不写 0。

## 自动重试

| 家族 | 触发码 | 退避 | 次数 | 前提 |
|---|---|---:|---:|---|
| transport | TIMEOUT, START_TIMEOUT, WORKER_EXITED, SPAWN_FAILED, TRANSPORT, NO_WORKER_SCRIPT, DRIVER_EXIT | 2000 ms | 1 | idempotent (read) |
| helper | HELPER_UNAVAILABLE, SPAWN_FAILED | 200 ms | 2 | delivery=not_sent and idempotent; SPAWN_FAILED takes this branch before transport |
| pointer | POINTER_NOT_SETTLED | 0 ms | 1 | read-only call |
| clipboard | CLIPBOARD_BUSY | 300 ms | 1 | delivery=not_sent |
| never | ABORTED, CANCELLED, TURN_CLOSED, TARGET_DENIED_BY_POLICY, PROTOCOL_MISMATCH, BAD_REQUEST, UNSUPPORTED_PLATFORM, OVERLAY_NOT_READY | 0 ms | 0 | terminal failures are never repeated |

任何写操作都不自动重放；`delivery: dispatched` 永不重试；重试与原调用共享绝对预算，停止或轮次结束会取消等待。
