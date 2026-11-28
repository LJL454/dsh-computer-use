/**
 * K10 / P2-7 / A4: the delivery list, its health, its cursor, and an honest "show me again" path.
 *
 * The store already registers deliverables and can answer `get(id, {sessionId})`. What a *user* could
 * not do is answer "what did this conversation produce, and can I still open it" — which is the whole
 * point of a deliverable, and what "用户看到并能打开证据" means in the plan. So this package adds:
 *
 *   * **a list, scoped to one conversation**: an id is a capability, but a *list* is not — enumerating
 *     must never show another session's evidence, not even its existence;
 *   * **health**: a kept record whose bytes are gone (deleted by hand, swept) is reported as `missing`
 *     rather than as a link that 404s the moment the user clicks it;
 *   * **展示重试, counted**:每次展示都记一次 attempts/lastShownAt，于是"这个交付物打开过几次、最后
 *     一次是什么时候"是事实而不是印象。重试展示已有存档，
 *     不得以重新截图替换原证据。存档丢失时明确返回不可用。
 *
 * ── A4 的两处变化 ────────────────────────────────────────────────────────────
 *
 * 1. **稳定游标。** 旧列表只有 `limit`/`hasMore`：想把后面的记录翻出来只能把 `limit` 一次次加大，
 *    那既不是分页也不是稳定顺序。游标是 `(createdAt,id)`，与排序键一致；旧调用省略 `cursor` 时
 *    仍是第一页。
 * 2. **健康检查不再是"每行整份 SHA256"。** `deliveryHealth` 会同步读完整文件——列表每刷新一次就把
 *    每个交付物读一遍，是"面板一打开磁盘就响"的做法。这里加一个小缓存：**先 stat**，大小/mtime 没变
 *    且缓存未过期就复用上次结论；变了才重算。打开原存档时仍然用 `deliveryHealth` 现算一次
 *    （缓存不是内容证明）。
 */
import { existsSync, lstatSync, openSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';

/** How a kept record's bytes are doing right now. Full verification: size + SHA-256. */
export function deliveryHealth(record) {
  if (record === null || record === undefined) return 'unknown';
  if (record.expiresAt != null && Number.isFinite(Number(record.expiresAt)) && Number(record.expiresAt) <= Date.now()) return 'expired';
  try {
    if (!existsSync(record.path)) return 'missing';
    const stat = lstatSync(record.path);
    if (!stat.isFile()) return 'missing';
    if (stat.size !== Number(record.bytes)) return 'changed';
    if (/^[a-f0-9]{64}$/i.test(String(record.sha256 ?? ''))) {
      const fd = openSync(record.path, 'r');
      try {
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(64 * 1024);
        let total = 0;
        for (;;) {
          const length = readSync(fd, buffer, 0, buffer.length, null);
          if (!length) break;
          total += length;
          if (total > Number(record.bytes)) return 'changed';
          hash.update(buffer.subarray(0, length));
        }
        if (total !== Number(record.bytes) || hash.digest('hex') !== record.sha256.toLowerCase()) return 'changed';
      } finally { closeSync(fd); }
    }
    return 'ok';
  } catch {
    return 'missing';
  }
}

/**
 * A bounded health cache for list rendering.
 *
 * `check` is cheap: stat first, and only re-hash when the file's size/mtime changed or the cached
 * verdict is older than `ttlMs`. `verify` is the strict one, used before a file is actually served —
 * a cache entry is never treated as proof of content.
 *
 * @param options.ttlMs - how long a stat-identical verdict is reused (default 5 s).
 * @param options.limit - how many ids are remembered (default 256).
 */
export function createDeliveryHealthCache({ ttlMs = 5_000, limit = 256, now = Date.now, verify = deliveryHealth } = {}) {
  const entries = new Map();
  const stats = { checks: 0, hits: 0, hashed: 0 };
  return {
    /**
     * Cheap verdict for a list row.
     * @returns `{health, verifiedAt, verified: false, cached: true|false}`
     */
    check(record) {
      stats.checks += 1;
      const id = String(record?.id ?? '');
      if (id === '') return { health: 'unknown', verifiedAt: null, verified: false, cached: false };
      let stamp = null;
      try {
        const stat = lstatSync(String(record.path ?? ''));
        stamp = `${stat.size}:${Math.round(stat.mtimeMs)}`;
      } catch {
        stamp = null;
      }
      const previous = entries.get(id);
      if (previous !== undefined && stamp !== null && previous.stamp === stamp && now() - previous.at <= ttlMs) {
        stats.hits += 1;
        return { health: previous.health, verifiedAt: previous.at, verified: false, cached: true };
      }
      // stat changed (or nothing to compare): this is where a hash may be paid for.
      if (previous !== undefined && stamp !== null && previous.stamp !== stamp) stats.hashed += 1;
      else stats.hashed += 1;
      const health = verify(record);
      const at = now();
      entries.delete(id);
      entries.set(id, { health, at, stamp });
      while (entries.size > Math.max(8, limit)) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return { health, verifiedAt: at, verified: true, cached: false };
    },
    /** Strict verdict for serving a file: never cached. */
    verify(record) {
      return { health: verify(record), verifiedAt: now(), verified: true, cached: false };
    },
    stats() {
      return { ...stats, entries: entries.size, ttlMs };
    },
    forget(id) {
      return entries.delete(String(id ?? ''));
    },
  };
}

/** Decode a cursor (`createdAt.id`) into `{createdAt, id}`, or `null`. Bad input is `null`, not a guess. */
export function decodeDeliveryCursor(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  const at = raw.lastIndexOf('.');
  if (at <= 0) return null;
  const createdAt = Number(raw.slice(0, at));
  const id = raw.slice(at + 1);
  if (!Number.isFinite(createdAt) || id === '') return null;
  return { createdAt, id };
}

/** Encode the sort key as a cursor. */
export function encodeDeliveryCursor(record) {
  const createdAt = Number(record?.createdAt ?? 0);
  return Number.isFinite(createdAt) ? `${Math.floor(createdAt)}.${String(record?.id ?? '')}` : null;
}

/** Newest first, with `id` breaking ties so the order is total (a cursor needs that). */
function compareDeliveries(left, right) {
  const byTime = Number(right.createdAt ?? 0) - Number(left.createdAt ?? 0);
  if (byTime !== 0) return byTime;
  return String(right.id ?? '').localeCompare(String(left.id ?? ''));
}

/**
 * The list payload: bounded, owner-scoped, honestly paged, and honest about health.
 *
 * @param input.records - `deliverables.list({ sessionId })`.
 * @param input.limit - page size (default 20, max 100).
 * @param input.cursor - a cursor from a previous page (`nextCursor`); omit for the first page.
 * @param input.health - `{check(record)}`; defaults to a fresh, uncached verification per row.
 */
export function describeDeliveries({ records = [], limit = 20, cursor = null, health = null } = {}) {
  const take = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const sorted = [...records].sort(compareDeliveries);
  const from = cursor === null || cursor === undefined ? null : (typeof cursor === 'string' ? decodeDeliveryCursor(cursor) : cursor);
  const remaining = from === null
    ? sorted
    : sorted.filter((record) => {
      const at = Number(record.createdAt ?? 0);
      if (at < from.createdAt) return true;
      if (at > from.createdAt) return false;
      return String(record.id ?? '') < String(from.id);
    });
  const page = remaining.slice(0, take);
  const items = page.map((record) => {
    const verdict = health === null ? { health: deliveryHealth(record), verified: true, verifiedAt: null, cached: false } : health.check(record);
    return {
      id: record.id,
      url: record.url,
      kind: String(record.mediaType ?? ''),
      bytes: Number(record.bytes ?? 0),
      sha256: String(record.sha256 ?? '').slice(0, 16),
      caption: String(record.caption ?? '').slice(0, 120),
      createdAt: record.createdAt ?? null,
      expiresAt: record.expiresAt ?? null,
      shown: { attempts: Number(record.attempts ?? 0), lastAt: record.lastShownAt ?? null },
      health: verdict.health,
      // "checked now" vs "reused a stat-identical verdict" — the reader must not mistake the latter
      // for a fresh content proof.
      healthCheckedAt: verdict.verifiedAt ?? null,
      healthVerified: verdict.verified === true,
      retry: verdict.health === 'ok' ? 'reopen' : 'unavailable',
    };
  });
  return {
    ok: true,
    total: sorted.length,
    limit: take,
    page: { from: from === null ? null : `${from.createdAt}.${from.id}`, count: items.length },
    hasMore: remaining.length > page.length,
    nextCursor: page.length === 0 ? null : encodeDeliveryCursor(page.at(-1)),
    items,
  };
}
