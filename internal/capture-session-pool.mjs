/**
 * 采集会话池的**账本**（第二阶段 S2 第 5 条：池先限制为最多 2 个活跃目标，每目标最多 2 份图像）.
 *
 * 池本身（DXGI 的 device/duplication、WGC 的 session）在 native 里；这里管的是"能不能再开一个"和
 * "该关谁"，因为这两件事必须能算、能测、能在回执里说出来：
 *
 *   * **目标数**：最多 2 个活跃目标。第三个目标不是被拒绝，而是先看有没有**空闲**的可以请出去；
 *     没有空闲的才拒绝（`POOL_TARGET_LIMIT`）。"满了就踢最老的"会踢掉正在采样的那个。
 *   * **每目标图像数**：最多 2 份（一帧 + 一份正在被消费者持有的）。
 *   * **字节上限**：按**包括被消费者占用**的缓冲一起算，不是只数条目。一份 4K 图像是 33 MB，
 *     两份就超了 64 MB 的池——只限条目等于假装内存不是钱。
 *   * **空闲关闭**：30 秒没有请求就关。没有常驻定时器：`sweep(now)` 在每次池操作时顺手跑，
 *     空闲的池不该为了自己而唤醒进程。
 *
 * 所有时间都由调用方传入，所以规则可以在测试里被摆布，而不是靠 sleep。
 *
 * @param options.maxTargets - 活跃目标上限（默认 2）。
 * @param options.maxImagesPerTarget - 每目标图像上限（默认 2）。
 * @param options.maxBytes - 池的字节上限（默认 64 MiB，含被消费者持有的缓冲）。
 * @param options.idleMs - 多久没有请求就关闭（默认 30 s）。
 * @param options.now - 可注入时钟。
 */
export const POOL_CODES = [
  'POOL_OK',
  'POOL_REUSED',
  'POOL_TARGET_LIMIT',
  'POOL_IMAGE_LIMIT',
  'POOL_BYTE_LIMIT',
  'POOL_EMPTY_TARGET',
  'POOL_UNKNOWN_TARGET',
  'POOL_IDLE_CLOSED',
];

export function createCaptureSessionPool({
  maxTargets = 2,
  maxImagesPerTarget = 2,
  maxBytes = 64 * 1024 * 1024,
  idleMs = 30_000,
  now = () => Date.now(),
} = {}) {
  /** target -> `{ target, images, bytes, pinnedBytes, openedAt, lastUsedAt }` */
  const sessions = new Map();
  let evictions = 0;
  let idleCloses = 0;
  let refusals = 0;

  const totalBytes = () => [...sessions.values()].reduce((sum, one) => sum + one.bytes, 0);

  function evictIdleTarget(except) {
    let victim = null;
    for (const one of sessions.values()) {
      if (one.target === except) continue;
      if (one.pinnedBytes > 0) continue; // a buffer a consumer is still holding cannot be thrown away
      if (victim === null || one.lastUsedAt < victim.lastUsedAt) victim = one;
    }
    if (victim === null) return null;
    sessions.delete(victim.target);
    evictions += 1;
    return victim.target;
  }

  return {
    /** Close every session that has been idle longer than `idleMs`. Safe to call on every operation. */
    sweep(at = now()) {
      const closed = [];
      for (const one of [...sessions.values()]) {
        if (one.pinnedBytes > 0) continue;
        if (at - one.lastUsedAt > idleMs) {
          sessions.delete(one.target);
          idleCloses += 1;
          closed.push(one.target);
        }
      }
      return { closed, code: closed.length > 0 ? 'POOL_IDLE_CLOSED' : 'POOL_OK' };
    },
    /**
     * Ask to keep a session for `target` with `imageBytes` of buffers.
     * @returns `{ok, code, session, evicted}` — `ok:false` carries the limit that refused it.
     */
    acquire({ target, imageBytes = 0, pinnedBytes = 0 } = {}) {
      const at = now();
      this.sweep(at);
      const key = String(target ?? '');
      let session = sessions.get(key);
      const created = session === undefined;
      const images = Math.max(1, Math.floor(Number(imageBytes) > 0 ? 1 : 0));
      if (session === undefined) {
        const wanted = Math.max(0, Math.floor(Number(imageBytes) || 0)) + Math.max(0, Math.floor(Number(pinnedBytes) || 0));
        if (wanted > maxBytes) {
          refusals += 1;
          return { ok: false, code: 'POOL_BYTE_LIMIT', reason: `${wanted} bytes for one target is beyond the ${maxBytes} byte pool` };
        }
        if (sessions.size >= maxTargets) {
          const evicted = evictIdleTarget(key);
          if (evicted === null) {
            refusals += 1;
            return { ok: false, code: 'POOL_TARGET_LIMIT', reason: `${sessions.size} target(s) are active and none of them is idle, so a third cannot be admitted` };
          }
        }
        if (totalBytes() + wanted > maxBytes) {
          refusals += 1;
          return { ok: false, code: 'POOL_BYTE_LIMIT', reason: `the pool already holds ${totalBytes()} of ${maxBytes} bytes` };
        }
        session = { target: key, images: 0, bytes: 0, pinnedBytes: 0, openedAt: at, lastUsedAt: at };
        sessions.set(key, session);
      }
      if (session.images + images > maxImagesPerTarget) {
        refusals += 1;
        return { ok: false, code: 'POOL_IMAGE_LIMIT', session: { ...session }, reason: `this target already holds ${session.images} of ${maxImagesPerTarget} image(s)` };
      }
      const addBytes = Math.max(0, Math.floor(Number(imageBytes) || 0));
      if (totalBytes() + addBytes > maxBytes) {
        refusals += 1;
        return { ok: false, code: 'POOL_BYTE_LIMIT', session: { ...session }, reason: `adding ${addBytes} bytes would pass the ${maxBytes} byte pool` };
      }
      session.images += images;
      session.bytes += addBytes;
      session.pinnedBytes += Math.max(0, Math.floor(Number(pinnedBytes) || 0));
      session.lastUsedAt = at;
      return { ok: true, code: created ? 'POOL_OK' : 'POOL_REUSED', session: { ...session }, evicted: null };
    },
    /** A request used this session without changing its buffers. */
    touch(target) {
      const session = sessions.get(String(target ?? ''));
      if (session === undefined) return { ok: false, code: 'POOL_UNKNOWN_TARGET' };
      session.lastUsedAt = now();
      return { ok: true, code: 'POOL_OK' };
    },
    /** A consumer took (or gave back) a buffer: pinned bytes cannot be evicted. */
    pin(target, bytes) {
      const session = sessions.get(String(target ?? ''));
      if (session === undefined) return { ok: false, code: 'POOL_UNKNOWN_TARGET' };
      const magnitude = Math.max(0, Math.floor(Math.abs(Number(bytes) || 0)));
      session.pinnedBytes = Math.max(0, session.pinnedBytes + (bytes < 0 ? -magnitude : magnitude));
      // Taking a buffer is a request; giving one back is not. Refreshing the clock on release
      // would make "the consumer let go" look like "somebody asked for it", and the session
      // would never reach its idle close.
      if (bytes >= 0) session.lastUsedAt = now();
      return { ok: true, code: 'POOL_OK', session: { ...session } };
    },
    /** Drop one target's session entirely (idle close, geometry change, unload). */
    release(target, { code = 'POOL_EMPTY_TARGET' } = {}) {
      const key = String(target ?? '');
      if (!sessions.delete(key)) return { ok: false, code: 'POOL_UNKNOWN_TARGET' };
      return { ok: true, code };
    },
    releaseAll() {
      const targets = [...sessions.keys()];
      sessions.clear();
      return targets;
    },
    has(target) { return sessions.has(String(target ?? '')); },
    get(target) {
      const one = sessions.get(String(target ?? ''));
      return one === undefined ? null : { ...one };
    },
    stats() {
      return {
        targets: sessions.size,
        maxTargets,
        maxImagesPerTarget,
        bytes: totalBytes(),
        maxBytes,
        idleMs,
        evictions,
        idleCloses,
        refusals,
      };
    },
  };
}
