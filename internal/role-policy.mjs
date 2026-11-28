/**
 * 角色与只读白名单（方案 P1-4 的 R6）——host 侧的镜像。
 *
 * 与 `native/worker/RolePolicy.cs` 同一份清单，理由也相同：**白名单**。以后新加的命令在 observer 模式下
 * 默认不可用，而不是默认可用。
 */

/** 只读命令。与 C# 侧逐条对齐；对齐由 role-policy-test 双向核对。 */
export const READ_ONLY_COMMANDS = Object.freeze([
  'ping',
  'health',
  'windows',
  'screens',
  'cursor',
  'uitree',
  'uitext',
  'uiaprops',
  // 方案 P2-3：只读的 pattern 当前状态，单独一条命令（不从 uiact 的写入口读）。
  'uiastate',
  'capture',
  // 只读的两条既有捕获命令：`native/worker/RolePolicy.cs` 里一直是只读，但宿主这张表漏了它们，
  // 于是"worker 允许、宿主不允许"——role-policy-test 一直在报这两条。补齐，不动任何写命令。
  'screenshot',
  'dxgigrab',
  'captures',
  'delta',
  'prune',
  'frameproject',
  'frameattach',
  'pacing',
  'procident',
  'writerresolve',
  'inspectwindows',
  'stop',
  'shutdown',
  'cancel',
]);

const READ_ONLY = new Set(READ_ONLY_COMMANDS);

/**
 * 这个后端是什么角色。没有声明就按 host 处理——但那时 `role` 会是 `null`，不会假装"已经确认过"。
 * @param info - worker 的 ready 载荷。
 */
export function roleOf(info) {
  const raw = String(info?.role ?? '').toLowerCase();
  if (raw === 'observer') return 'observer';
  if (raw === 'host') return 'host';
  return 'unknown';
}

/**
 * 这个角色能不能发这条命令。
 * @param role - `roleOf` 的返回值。
 * @param cmd - 协议命令名。
 */
export function commandAllowed(role, cmd) {
  if (role !== 'observer') return true;
  const name = String(cmd ?? '');
  if (name === '') return false;
  if (READ_ONLY.has(name)) return true;
  return name.startsWith('wgc');
}

/** 给错误/状态用的一句话。 */
export function describeRole(role) {
  if (role === 'observer') return 'observer (read-only: it refuses anything that would send input)';
  if (role === 'host') return 'host (full control)';
  return 'unknown (the worker did not say which role it is running as)';
}
