/**
 * "撤权时把无头实例关掉"这一段（方案附录第 5 条：关闭和撤权）。
 *
 * 上一轮把 `computer_browser(op=close)` 接到了无头状态机上，但**撤权**那条路没接：`revokeSession` 只
 * 删记录、断 CDP，无头浏览器进程会留在后台继续跑。对一个"关掉电脑操作"的动作来说，这是最不该留下的
 * 东西——用户以为已经停了，机器上还有一个浏览器在跑。
 *
 * 这一层刻意只做三件事，且都可注入：
 *   1. 认出"这条会话的托管记录是不是无头实例"（不是就明确说没做过，而不是假装关过）；
 *   2. 调无头状态机的 `close`（先 `Browser.close`，再等退出；回包丢失先查进程）；
 *   3. **只有真的确认关闭之后才删记录**；没确认就把记录留着并说明原因——那是人工清理的唯一线索。
 *
 * 不在这里做的事：发 CDP 命令、等进程、删目录。三者由调用方注入，各自身后都有自己的测试。
 */

/**
 * @param input.records - 托管记录表（`Map<sessionKey, record>`）；只在这里删除已确认关闭的那一条。
 * @param input.headless - `createHeadlessInstances(...)` 的实例。
 * @param input.sessionId - 会话键。
 * @param input.instanceId - 可选：点名某个实例；不给就用记录里的。
 * @param input.reason - 写进关闭理由（会出现在回执与诊断里）。
 * @param input.sendBrowserClose - 注入：发 `Browser.close`。
 * @param input.waitExit - 注入：等进程退出。
 * @returns `{ attempted, closed, code, instanceId, tempRemoved, keepRecord, note }`
 *   `attempted:false` 表示这条会话根本没有无头实例（不是失败，也不需要清理）。
 */
export async function closeHeadlessForSession({
  records,
  headless,
  sessionId = '',
  instanceId = '',
  reason = 'the capability was turned off',
  sendBrowserClose,
  waitExit,
  force = false,
} = {}) {
  const key = String(sessionId ?? '');
  const table = records !== null && typeof records?.get === 'function' ? records : null;
  const record = table === null ? null : (table.get(key) ?? null);
  const named = String(instanceId ?? '') !== '' ? String(instanceId) : String(record?.instanceId ?? '');
  if (record === null || record.headless !== true) {
    return { attempted: false, closed: false, code: 'NOT_HEADLESS', instanceId: named, tempRemoved: false, keepRecord: false, note: '这条会话没有无头实例：没有进程可关，也没有临时目录要回收。' };
  }
  if (named !== String(record.instanceId ?? '')) {
    return { attempted: false, closed: false, code: 'HEADLESS_INSTANCE_CHANGED', instanceId: named,
      tempRemoved: false, keepRecord: true, note: '当前会话已绑定另一个浏览器实例。' };
  }
  if (typeof headless?.close !== 'function') {
    // 拿不到状态机就**不许**自己动手杀进程：那正是"按进程名回收"那条错路。
    return { attempted: true, closed: false, code: 'HEADLESS_UNAVAILABLE', instanceId: named, tempRemoved: false, keepRecord: true, note: '无头实例表不可用：关闭没有执行，记录保留待人工清理。' };
  }
  const outcome = await headless.close({
    instanceId: named,
    sessionId: key,
    reason: String(reason ?? ''),
    force: force === true,
    ...(sendBrowserClose === undefined ? {} : { sendBrowserClose }),
    ...(waitExit === undefined ? {} : { waitExit }),
  });
  const closed = outcome?.ok === true || String(outcome?.code ?? '') === 'HEADLESS_CLOSED';
  if (closed === true) {
    // 只有确认退出之后才删记录：反过来的顺序会让"没关掉"变成"看不见了"。
    if (table.get(key) === record) table.delete(key);
    return {
      attempted: true,
      closed: true,
      code: String(outcome?.code ?? 'HEADLESS_CLOSED'),
      instanceId: named,
      tempRemoved: outcome?.tempRemoved === true,
      keepRecord: false,
      note: outcome?.tempRemoved === true
        ? '无头实例已关闭，临时 profile 已回收。'
        : '无头实例已关闭（持久 profile 按规则保留）。',
    };
  }
  return {
    attempted: true,
    closed: false,
    code: String(outcome?.code ?? 'HEADLESS_UNKNOWN'),
    instanceId: named,
    tempRemoved: false,
    keepRecord: outcome?.keepRecord !== false,
    note: '无头实例的关闭**没有确认**：记录与待清理状态都保留着。回包丢失不等于关掉，进程可能还在跑。',
  };
}
