/**
 * 观察通道：截图与只读枚举在不同的执行流里真正重叠（第二阶段 S3 的第一刀）.
 *
 * 方案第 1 条要的不是 `Promise.all`，而是"两个组件的采样区间真的重叠"。那需要三件事：
 *
 *   1. **两条道**：capture 与 read 各自一条，任务不会排进同一个串行 writer；
 *   2. **有界**：每条道最多排 `limit` 个；满了就拒绝（`LANE_BUSY`），而不是无限排队把延迟藏起来；
 *   3. **冲突判定**：写操作（鼠标/键盘/焦点）是全局冲突——有写在飞的时候，读与截图都不跟它并行，
 *      回执里说清是"为了不把竞态写进结果"而不是"没有并行"。
 *
 * 这里只管调度与记账；真正的采集与读取仍由 worker 执行。采样区间由 `run` 返回的
 * `{startedAt, endedAt}` 提供，调用方拿它去写 `observation.sampling`，而不是事后估一个。
 *
 * @param options.limit - 每条道最多几个在飞（默认 1：一个 capture、一个 read）。
 * @param options.now - 可注入时钟（毫秒）。
 */
export const LANE_CODES = [
  'LANE_OK',
  'LANE_BUSY',
  'LANE_SERIALIZED_WRITE',
  'LANE_UNKNOWN',
];

export function createObservationLanes({ limit = 1, now = () => Date.now() } = {}) {
  const lanes = new Map([
    ['capture', { inFlight: 0, queued: 0, completed: 0, failed: 0 }],
    ['read', { inFlight: 0, queued: 0, completed: 0, failed: 0 }],
  ]);

  function laneOf(name) {
    return lanes.get(String(name ?? '')) ?? null;
  }

  return {
    /**
     * Whether a capture and a read may overlap right now.
     * @param input.writeInFlight - how many writes the ledger says are still running.
     * @param input.writeTargets - the affected targets, when known.
     * @param input.readTarget - what the read is about to sample.
     */
    decide({ writeInFlight = 0, writeTargets = null, readTarget = null } = {}) {
      if (Number(writeInFlight) > 0) {
        // 写与读不同时跑：画面可能正好在两步之间，谁先谁后都没有证据。
        return { ok: false, code: 'LANE_SERIALIZED_WRITE', reason: `${Number(writeInFlight)} write(s) were still in flight, so the read waited for them instead of racing them` };
      }
      if (Array.isArray(writeTargets) && writeTargets.length > 0 && readTarget !== null && writeTargets.includes(readTarget)) {
        // 已经结束、但**刚写过同一个目标**：这一条留给调用方按新鲜度判断，调度层不假装没有这回事。
        return { ok: true, code: 'LANE_OK', reason: 'no write is in flight; the read may run, and freshness is the caller\'s business', afterWrite: true };
      }
      return { ok: true, code: 'LANE_OK', reason: 'no write is in flight' };
    },
    /**
     * Run one task on one lane.
     *
     * `startedAt`/`endedAt` are measured around the **task**, so two overlapping lanes produce
     * overlapping intervals — the fact the acceptance asks for, rather than two promises that merely
     * started at the same time.
     *
     * @returns the task's value plus `{lane, startedAt, endedAt, waitMs}`.
     */
    async run(laneName, task) {
      const lane = laneOf(laneName);
      if (lane === null) throw new Error(`[LANE_UNKNOWN] no observation lane named "${String(laneName)}"`);
      if (lane.inFlight + lane.queued >= limit) {
        const error = new Error(`[LANE_BUSY] the ${laneName} lane already has ${lane.inFlight + lane.queued} observation(s) in flight (limit ${limit})`);
        error.code = 'LANE_BUSY';
        lane.failed += 1;
        throw error;
      }
      const queuedAt = now();
      lane.queued += 1;
      try {
        // 让出一拍，好让另一条道在同一次事件循环里先开始——这不是限速，只是给并发一个机会。
        await Promise.resolve();
        lane.queued -= 1;
        lane.inFlight += 1;
        const startedAt = now();
        try {
          const value = await task();
          lane.completed += 1;
          return { value, lane: laneName, startedAt, endedAt: now(), waitMs: startedAt - queuedAt };
        } catch (error) {
          lane.failed += 1;
          if (error !== null && typeof error === 'object' && error.lane === undefined) error.lane = laneName;
          throw error;
        } finally {
          lane.inFlight -= 1;
        }
      } catch (error) {
        if (lane.queued > 0 && lane.inFlight === 0) lane.queued -= 1;
        throw error;
      }
    },
    /**
     * Run two components, each on its own lane, and wait for both. One failure does not cancel the
     * other: the caller decides what a half-answer means (the plan's rule: an observation may return
     * the other component's result).
     */
    async together({ capture, read } = {}) {
      const startedAt = now();
      const [captureSettled, readSettled] = await Promise.allSettled([
        capture === undefined ? Promise.resolve(null) : this.run('capture', capture),
        read === undefined ? Promise.resolve(null) : this.run('read', read),
      ]);
      const pick = (settled, lane) => (settled.status === 'fulfilled'
        ? settled.value
        : { lane, error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason), code: settled.reason?.code ?? 'LANE_TASK_FAILED' });
      const captureResult = pick(captureSettled, 'capture');
      const readResult = pick(readSettled, 'read');
      const overlap = captureResult?.startedAt !== undefined && readResult?.startedAt !== undefined
        && captureResult.startedAt < readResult.endedAt && readResult.startedAt < captureResult.endedAt;
      return {
        capture: captureResult,
        read: readResult,
        span: { startedAt, endedAt: now() },
        overlap,
        code: overlap ? 'LANE_OK' : 'LANE_SERIALIZED_WRITE',
      };
    },
    stats() {
      return Object.fromEntries([...lanes.entries()].map(([name, one]) => [name, { ...one }]));
    },
  };
}
