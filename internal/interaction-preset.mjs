/**
 * `interaction_mode` 执行预设（方案 v2.1 §6.1）.
 *
 * 它只是一次工具调用的**执行预设**，不是会话之外的环境状态：没有常驻开关、没有模式存储、没有同步
 * 协议，也不需要设置页。所以这里只有"补缺省值"这一件事，而且规则很短：
 *
 *   · 只补**缺省**，显式参数永远优先；
 *   · 不改变 `steps`（不自动加点击、不删用户要的 state、不悄悄改动作）；
 *   · 不把任何 deadline 压成固定值（预算仍按调用自身与公开调用剩余预算取小）。
 *
 * 为什么不做成插件级开关：一个"上次玩游戏、今天编辑文档仍默认不等页面"的残留状态，比省下的一个参数
 * 更贵；而"这一次要连贯"本来就是调用方知道的事。
 *
 * `game` 只做四件事（§2.3）：
 *   1. 默认带一张末尾截图（已知动作之后要能看到结果）；
 *   2. `settle_ms: 0` —— 普通交互的写后等待在这里没有必要；
 *   3. 没有显式 `stable`/`stability_ms` 时，关掉画面稳定等待（两者都不给才补，给了任何一个就听它的）；
 *   4. 其余一律照旧：目标绑定、取消、按键释放、写通道都不变。
 *
 * 明确**不**做：不调低推理强度、不换模型、不开调试端口、不改并发配置。
 */

/** 允许的取值。`normal` 是缺省，也是"什么也不补"的那一档。 */
export const INTERACTION_MODES = ['normal', 'game'];

/**
 * 规范化 `interaction_mode`：不认识的取值按 `normal` 处理。
 *
 * 为什么不是抛错：schema 的 enum 已经在宿主侧挡掉了非法值，走到这里还不认识只可能是旧版 schema 或
 * 手写调用；把一次交互降级成普通操作，比让一次点击失败更合理。
 * @param value - 模型给的原始值。
 * @returns {'normal'|'game'}
 */
export function normalizeInteractionMode(value) {
  return INTERACTION_MODES.includes(value) ? value : 'normal';
}

/**
 * 按执行预设补齐缺省参数。
 *
 * @param args - 模型给的原始参数（**不改动入参对象**：宿主传进来的对象不能被就地改写）。
 * @returns 补齐后的新对象；`normal` 时逐字段等同于入参。
 */
export function resolveInteractionDefaults(args = {}) {
  const source = args !== null && typeof args === 'object' ? args : {};
  if (normalizeInteractionMode(source.interaction_mode) !== 'game') return source;
  const resolved = {
    ...source,
    // 没显式关掉截图就给一张：游戏里"做完动作看一眼"是同一件事，省一次往返。
    screenshot: source.screenshot ?? true,
    settle_ms: source.settle_ms ?? 0,
  };
  if (source.stable === undefined && source.stability_ms === undefined) {
    resolved.stable = false;
    resolved.stability_ms = 0;
  }
  return resolved;
}

/**
 * 这一次调用实际生效的预设，用于给回执/诊断一个可读的答案（不参与派发）。
 *
 * 只报"补了什么"，不重复整份参数：读者要回答的是"为什么这一次没等画面稳定"。
 * @param args - 模型给的原始参数。
 * @returns `{ mode, applied: string[] }`
 */
export function describeInteractionPreset(args = {}) {
  const source = args !== null && typeof args === 'object' ? args : {};
  const mode = normalizeInteractionMode(source.interaction_mode);
  if (mode !== 'game') return { mode, applied: [] };
  const applied = [];
  if (source.screenshot === undefined) applied.push('screenshot:true');
  if (source.settle_ms === undefined) applied.push('settle_ms:0');
  if (source.stable === undefined && source.stability_ms === undefined) applied.push('stable:false', 'stability_ms:0');
  return { mode, applied };
}
