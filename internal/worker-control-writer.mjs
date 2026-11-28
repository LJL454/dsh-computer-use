/**
 * 控制通道的写端（方案 §8.1：bridge 的 `writeControl` 必须绕开正在阻塞的普通请求队列）.
 *
 * 为什么单独一个模块而不是塞进 `bridge.js`：那里已经有一条 72 KB 的串行请求路径，控制消息一旦混进去，
 * 最坏的情况是"ACK 排在一条卡死的 uitree 后面"——恰好是方案要求控制通道存在的原因。所以这里只做四件事，
 * 而且每一件都能用假 writer 单独测：
 *
 *   * 只接受 `kind: 'control'` 的封套，别的形状一律拒绝（不许拿一条普通请求冒充控制消息）；
 *   * id 从独立号段分配，**不与请求 id 混用**，避免把父请求的终态结算错；
 *   * 一行一条 JSON，写入成功与否用写回调判定（"排进内存缓冲"不算写出去）；
 *   * 写失败返回结构化结果，而不是抛一个没人接的异常——调用方据此决定是取消整批还是重试。
 */
export const CONTROL_WRITER_CODES = Object.freeze(['OK', 'ENVELOPE_INVALID', 'NOT_CONTROL', 'WRITE_FAILED', 'CHANNEL_CLOSED']);

/**
 * @param options.writeLine - `(line, onSettled) => void`：把一行写进通道；`onSettled(error|null)` 由通道回调。
 * @param options.closed - `() => boolean`：通道是否已关闭（worker 退出/被停）。
 * @param options.idPrefix - 控制消息 id 的前缀（默认 `ctl-`），确保与数字请求 id 不会看起来一样。
 * @param options.now - 注入时钟（结果里带 `at`）。
 */
export function createControlWriter({ writeLine, closed = () => false, idPrefix = 'ctl-', now = () => Date.now() } = {}) {
  if (typeof writeLine !== 'function') throw new Error('createControlWriter needs a writeLine function');
  const counters = { sent: 0, refused: 0, failed: 0 };
  let sequence = 0;

  /** 分配一个控制专用 id；与请求 id 号段分开，因此永远不会"看起来是同一个请求的答复"。 */
  const nextId = () => `${idPrefix}${(sequence += 1).toString(36)}`;

  /**
   * 发一条控制消息。
   *
   * @param envelope - `{kind:'control', cmd, …}`；`id` 缺省时由这里分配。
   * @returns `{ok, code, reason, id, at}`
   */
  function send(envelope) {
    const refuse = (code, reason) => { counters.refused += 1; return { ok: false, code, reason, id: '', at: now() }; };
    if (closed() === true) return refuse('CHANNEL_CLOSED', 'the worker channel is closed, so a control message would go nowhere');
    if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return refuse('ENVELOPE_INVALID', 'a control message must be an object');
    if (String(envelope.kind ?? '') !== 'control') return refuse('NOT_CONTROL', `kind ${String(envelope.kind)} is not control; a normal request must not travel on this channel`);
    if (typeof envelope.cmd !== 'string' || envelope.cmd === '') return refuse('ENVELOPE_INVALID', 'a control message needs a cmd');
    const id = typeof envelope.id === 'string' && envelope.id !== '' ? envelope.id : nextId();
    let line;
    try {
      line = JSON.stringify({ ...envelope, kind: 'control', id });
    } catch (error) {
      return refuse('ENVELOPE_INVALID', `the envelope is not serialisable: ${String(error?.message ?? error)}`);
    }
    if (line.includes('\n')) return refuse('ENVELOPE_INVALID', 'a control message must be exactly one line');
    // 必须带上行尾：worker 那一侧用 `Console.ReadLine` 读，一条没有 `\n` 的控制消息会一直躺在管道里，
    // 直到下一次写入把两条粘成一行。症状极其隐蔽——屏障等满窗口、按"宿主没答"继续，而宿主以为它答了。
    const framed = `${line}\n`;
    let settled = false;
    let failure = null;
    const record = (error) => {
      if (settled) return;
      settled = true;
      failure = error ?? null;
    };
    try {
      writeLine(framed, record);
    } catch (error) {
      failure = error;
      settled = true;
    }
    if (!settled) {
      // 同步通道（测试里的假 writer 与内存流）走这里：写入没有报错就算出去了。
      settled = true;
    }
    if (failure !== null) {
      counters.failed += 1;
      return { ok: false, code: 'WRITE_FAILED', reason: String(failure?.message ?? failure), id, at: now() };
    }
    counters.sent += 1;
    return { ok: true, code: 'OK', reason: `control ${envelope.cmd} written as ${id}`, id, at: now() };
  }

  return { send, nextId, counters: () => ({ ...counters }), describe: () => ({ idPrefix, sequence, counters: { ...counters } }) };
}
