/**
 * 编码前的内容判定（复核建议第 4 条 / 方案 P1-2 的 C1+C2，宿主半边）.
 *
 * 问题：`computer_screenshot` 每次都要 worker 采一帧、编码（PNG/JPEG）、写盘、宿主再读回来算摘要、
 * 交给 attachment 层。模型常常**连着看两次同一个没变的画面**（先看一眼、做完一步再看一眼），第二次的
 * 编码完全是白付的——而编码是这条路径上最贵的一段（几十毫秒，随像素面积走）。
 *
 * 这份缓存回答的是"**还值不值得采**"，不是"上一次的图是什么"：
 *
 *   1. **键**：一次捕获的所有相关参数（窗口/区域/显示/surface/clip/scale/format/detail/provider/
 *      稳定与沉降）+ 会话。参数不同就是不同的键，绝不互相复用。
 *   2. **内容**：worker 的 `digest`（按区域算，`maxSide` 给到区域的最大边时是**逐像素**的摘要，不是
 *      缩略图的近似）。它比一次编码便宜一个数量级，所以"先问摘要、再决定采不采"是净赚。
 *   3. **失效**：TTL（默认 20 秒）、文件还在不在、参数变了、摘要变了、会话变了——任何一条不成立就不命中。
 *   4. **诚实的边界**：命中时回执写 `reused: true` / `unchanged: true` 与 `cache: {hit, digest, ageMs}`，
 *      于是"你看到的是上一次那一帧"是可读的事实，而不是一个隐形的优化。
 *
 * 有意**不**缓存的情形：调用方给了 `save_path`（他要的是那个路径上的新文件）、要了
 * `stability_ms`/`settle_ms`（他要的是"等它稳住之后再给我"）、或 `provider` 是 wgc（它本来就不重编码）。
 */

/** 参与键的字段：漏一个就可能把"另一张图"当成"同一张图"。 */
const KEY_FIELDS = [
  'window', 'requireWindow', 'display', 'surface', 'clip',
  'scale', 'format', 'detail', 'provider', 'regionSpace',
];

/**
 * @param options.ttlMs - 一条记录能活多久（默认 20 秒）。
 * @param options.limit - 最多记多少条（默认 32；按会话与参数分散，够用且不会长成泄漏）。
 * @param options.now - 可注入时钟（测试）。
 */
export function createCaptureCache({ ttlMs = 20_000, limit = 32, now = () => Date.now() } = {}) {
  /** key -> `{ digest, value, path, at, sessionKey }`。 */
  const entries = new Map();
  let hits = 0;
  let misses = 0;
  let stores = 0;

  const canonical = (spec = {}) => {
    const out = {};
    for (const field of KEY_FIELDS) {
      const value = spec[field];
      if (value === undefined) continue;
      out[field] = value;
    }
    // 区域按四个数归一：`{x,y,width,height}` 的键序不影响同一个区域是不是同一个区域。
    if (spec.region !== undefined && spec.region !== null) {
      out.region = [spec.region.x, spec.region.y, spec.region.width, spec.region.height].map((one) => Number(one));
    }
    return JSON.stringify(out);
  };

  /** 这次捕获能不能进缓存（见文件头"有意不缓存的情形"）。 */
  const cacheable = (spec = {}) => {
    if (spec.savePath !== undefined && spec.savePath !== null && spec.savePath !== '') return false;
    if (Number(spec.stabilityMs ?? 0) > 0 || Number(spec.settleMs ?? 0) > 0) return false;
    if (String(spec.provider ?? '') === 'wgc') return false;
    return true;
  };

  return {
    /** 这次捕获的键；`sessionKey` 参与其中，所以两个会话不会共用一张图。 */
    keyFor(spec = {}, sessionKey = '') {
      return `${String(sessionKey)}\u0000${canonical(spec)}`;
    },
    cacheable,
    /**
     * 查一条**新鲜**的记录。
     * @returns `{hit: false, reason}` 或 `{hit: true, digest, value, path, ageMs}`。
     */
    probe(key, { fileExists = () => true } = {}) {
      const entry = entries.get(key);
      if (entry === undefined) {
        misses += 1;
        return { hit: false, reason: 'no capture was recorded for these parameters in this session' };
      }
      const ageMs = now() - entry.at;
      if (ageMs > ttlMs) {
        entries.delete(key);
        misses += 1;
        return { hit: false, reason: `the recorded capture is ${ageMs} ms old (ttl ${ttlMs} ms)` };
      }
      if (fileExists(entry.path) !== true) {
        entries.delete(key);
        misses += 1;
        return { hit: false, reason: 'the recorded capture is no longer on disk' };
      }
      hits += 1;
      return { hit: true, digest: entry.digest, value: entry.value, path: entry.path, ageMs };
    },
    /** 记下"这一帧 + 它的内容摘要"。摘要为空时不记：没有内容的记录不能用来判断"没变"。 */
    remember(key, { digest, value, path, sessionKey = '' } = {}) {
      if (typeof digest !== 'string' || digest === '') return false;
      entries.delete(key);
      entries.set(key, { digest, value, path, at: now(), sessionKey: String(sessionKey) });
      stores += 1;
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return true;
    },
    invalidate(key) {
      return entries.delete(key);
    },
    /** 诊断用：命中/未命中/写入次数与当前条数（不含任何图像内容）。 */
    stats() {
      return { entries: entries.size, limit, ttlMs, hits, misses, stores };
    },
  };
}
