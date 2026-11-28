/**
 * Deliverables: evidence that survives the turn（方案 P2-7）.
 *
 * Screenshots are temporary on purpose — a run that keeps every frame fills the disk. But some
 * images are the *point* of the call: the "export finished" dialog, the rendered page, the error
 * box the user needs to see. Those used to have no lifetime of their own, which left one bad
 * option: copy them somewhere and hope, with nothing recording where or why.
 *
 * A deliverable is therefore:
 *
 *   * **copied**, not referenced, into a directory this plugin owns — the temporary capture it came
 *     from is deleted at turn end, and a "deliverable" that vanished with it would be a broken
 *     promise;
 *   * **identified** by an opaque id, with the hash, byte count, media type, owner conversation,
 *     turn and the moment it was registered;
 *   * **bounded** by count *and* bytes, and the refusal is explicit (`DELIVERABLE_STORE_FULL`)
 *     rather than silently deleting somebody else's evidence;
 *   * **expiring**, with the expiry in the record and in the reply;
 *   * **reachable**: the plugin serves it over its own web route, so the reference in the answer is
 *     something the user can actually open. A file path alone is not a delivery.
 *
 * What this deliberately does not do is pretend to be the host's presentation service. If the host
 * has one, the caller can hand it this path; the plugin cannot call another plugin's tools, and
 * faking that would be worse than saying so.
 *
 * 2.92.0：从"只收图片"扩为通用文件交付（方案 §6「实现通用文件交付」）。这一版只**加**东西：
 * 既有 `register/get/list/noteShown/sweep/snapshot/clear` 的签名与返回字段一个都没删改，
 * 新能力全部经由可选入参或新入口（`receive/open/download/verify/capabilities`）提供。
 *
 * 通用文件交付守住的四条：
 *   1. **类型白名单**：只有白名单里的媒体类型能进来，未知类型明确拒（`DELIVERABLE_MEDIA_UNSUPPORTED`）。
 *   2. **额度**：单文件上限（图片沿用总额度语义，其余类型默认 8 MiB 级）与存储总额度都可配置；
 *      超限拒绝，不会删掉别人的证据来腾地方。
 *   3. **完整性**：部分传输不发布（`partial`/`expectedBytes`/拷贝中途变长都拒），摘要不符
 *      （`expectedSha256` 与实算不符、拷贝后的字节与源不符）拒绝且**不生成记录**。
 *   4. **归属**：列表、读取、下载、复核都校验会话归属；跨会话一律拒（`DELIVERABLE_FORBIDDEN`）。
 */

import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, lstatSync, writeFileSync, renameSync, openSync, closeSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** 错误对象：`code` 是判据，`[CODE] 文案` 是给人看的那一句。 */
function deliverableError(code, message, tag = code) {
  const error = new Error(`[${tag}] ${message}`);
  error.code = code;
  return error;
}

const escapeForRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 类型白名单（2.92.0 通用文件交付）.
 *
 * Where a deliverable's bytes live, by media type. 只收"宿主能原样送出、不会被当成可执行程序
 * 双击"的类型：图片、纯文本与表格、结构化数据、PDF、ZIP。
 *
 * `suffix` 是落盘后缀。图片沿用历史命名 `<id>.png`（逐字节兼容旧记录）；其余类型带 `.dlv`
 * 标记（`<id>.dlv.txt`）——因为 JSON 交付物的自然后缀 `.json` 与元数据文件 `<id>.json`
 * 完全撞名，不区分就会把交付内容的字节当成索引来解析。
 */
export const DELIVERABLE_MEDIA = Object.freeze({
  'image/png': Object.freeze({ extension: '.png', suffix: '.png', kind: 'image' }),
  'image/jpeg': Object.freeze({ extension: '.jpg', suffix: '.jpg', kind: 'image' }),
  'image/webp': Object.freeze({ extension: '.webp', suffix: '.webp', kind: 'image' }),
  'image/gif': Object.freeze({ extension: '.gif', suffix: '.gif', kind: 'image' }),
  'text/plain': Object.freeze({ extension: '.txt', suffix: '.dlv.txt', kind: 'text' }),
  'text/markdown': Object.freeze({ extension: '.md', suffix: '.dlv.md', kind: 'text' }),
  'text/csv': Object.freeze({ extension: '.csv', suffix: '.dlv.csv', kind: 'text' }),
  'text/tab-separated-values': Object.freeze({ extension: '.tsv', suffix: '.dlv.tsv', kind: 'text' }),
  'application/json': Object.freeze({ extension: '.json', suffix: '.dlv.json', kind: 'data' }),
  'application/x-ndjson': Object.freeze({ extension: '.ndjson', suffix: '.dlv.ndjson', kind: 'data' }),
  'application/pdf': Object.freeze({ extension: '.pdf', suffix: '.dlv.pdf', kind: 'document' }),
  'application/zip': Object.freeze({ extension: '.zip', suffix: '.dlv.zip', kind: 'archive' }),
});

/** 类型族（能力表、列表过滤、文档用）。 */
export const DELIVERABLE_KINDS = Object.freeze([...new Set(Object.values(DELIVERABLE_MEDIA).map((type) => type.kind))]);

/** 白名单的媒体类型列表；顺序固定，给工具 schema 与文档用。 */
export const DELIVERABLE_MEDIA_TYPES = Object.freeze(Object.keys(DELIVERABLE_MEDIA));

/** 非图片类型的默认单文件上限：8 MiB（与 artifact-store 的默认总额度同一量级）。 */
export const DEFAULT_OTHER_MAX_BYTES = 8 * 1024 * 1024;

const DEFAULT_MAX_COUNT = 64;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** 只把这些字段写进元数据：`path`/`url` 是进程内派生值，`deduplicated` 是一次调用的回答而不是事实。 */
function persistable(record) {
  const { path: _path, url: _url, deduplicated: _deduplicated, ...metadata } = record;
  return metadata;
}

/** 幂等键：属主 + 名称 + 摘要。三者相同就是同一份交付，比赛重新生成一条完成记录更有用。 */
function idempotencyKeyOf(record) {
  return `${record.sessionId ?? ''}\u0000${String(record.name ?? '')}\u0000${record.sha256 ?? ''}`;
}

/**
 * Build one deliverable store.
 *
 * @param options.root - the directory this store owns; created on first use.
 * @param options.ttlMs - how long a deliverable stays readable (default 24 h).
 * @param options.maxCount - how many are kept at once.
 * @param options.maxBytes - total bytes across all kept deliverables.
 * @param options.maxFileBytes - 可选：对所有类型生效的单文件上限（缺省按类型族取默认，见下）。
 * @param options.maxOtherFileBytes - 非图片类型的单文件上限（默认 8 MiB，且不超过总额度）。
 * @param options.sourceRoots - 可选：只允许从这些目录取源文件（子会话受控任务目录）；空 = 不限制（旧行为）。
 * @param options.now - injectable clock (tests).
 * @param options.urlFor - builds the public reference for an id (defaults to the plugin route).
 */
export function createDeliverableStore({
  root,
  ttlMs = DEFAULT_TTL_MS,
  maxCount = DEFAULT_MAX_COUNT,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFileBytes = null,
  maxOtherFileBytes = DEFAULT_OTHER_MAX_BYTES,
  sourceRoots = [],
  now = Date.now,
  urlFor = (id) => `/computer-use/deliverable?id=${encodeURIComponent(id)}`,
} = {}) {
  if (typeof root !== 'string' || root.trim() === '') throw new Error('a deliverable store needs a directory');
  root = resolve(root);
  const capacity = Math.max(1, Math.floor(Number(maxCount) || DEFAULT_MAX_COUNT));
  const byteCapacity = Math.max(1024, Math.floor(Number(maxBytes) || DEFAULT_MAX_BYTES));
  const ttl = Math.max(1000, Math.floor(Number(ttlMs) || DEFAULT_TTL_MS));
  /** 显式单文件上限：给了就对所有类型生效（图片也受限），且不能超过总额度。 */
  const perFileCap = Number.isFinite(Number(maxFileBytes)) && Number(maxFileBytes) > 0
    ? Math.min(Math.floor(Number(maxFileBytes)), byteCapacity)
    : null;
  const otherCap = Math.max(1024, Math.min(Math.floor(Number(maxOtherFileBytes) || DEFAULT_OTHER_MAX_BYTES), byteCapacity));
  const allowedRoots = (Array.isArray(sourceRoots) ? sourceRoots : [sourceRoots])
    .filter((one) => typeof one === 'string' && one.trim() !== '')
    .map((one) => resolve(one));
  /** id → record. The files on disk are the truth; this is the index into them. */
  const records = new Map();
  const mediaSuffixes = [...new Set([...Object.values(DELIVERABLE_MEDIA).map((type) => type.suffix), '.jpeg'])];
  const mediaFiles = new RegExp(`^dlv-[0-9a-f]{16,32}(${mediaSuffixes.map(escapeForRegExp).join('|')})$`, 'i');
  const metadataFiles = /^dlv-[0-9a-f]{16,32}\.json$/i;
  let diskCount = 0, diskBytes = 0;
  /** Metadata whose bytes are gone (deleted by hand, or swept by the OS). Counted, not listed. */
  let goneCount = 0;

  /** 这个类型一份文件最多多少字节：显式上限 > 类型族默认。 */
  const fileCapFor = (type) => (perFileCap !== null ? perFileCap : (type.kind === 'image' ? byteCapacity : otherCap));

  /** 源文件是否落在允许的目录内（默认不限制，保持旧调用等价）。 */
  const insideAllowedRoots = (path) => {
    if (allowedRoots.length === 0) return true;
    const target = resolve(path);
    return allowedRoots.some((base) => {
      const rel = relative(base, target);
      return rel === '' || (!(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel));
    });
  };

  const ensureRoot = () => {
    mkdirSync(root, { recursive: true });
    return root;
  };

  const totalBytes = () => diskBytes;
  function refresh() {
    records.clear(); diskCount = 0; diskBytes = 0; goneCount = 0;
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) {
      const path = join(root, name);
      if (mediaFiles.test(name)) { const stat = lstatSync(path); if (stat.isFile()) { diskCount++; diskBytes += stat.size; } }
      if (!metadataFiles.test(name)) continue;
      try {
        const info = lstatSync(path);
        if (!info.isFile() || info.size > 16384) throw new Error('invalid metadata file');
        const record = JSON.parse(readFileSync(path, 'utf8'));
        const type = DELIVERABLE_MEDIA[record.mediaType];
        if (type === undefined) throw new Error('invalid metadata');
        // 落盘文件名必须正好由此 id 与该类型的后缀拼成；路径也绝不从元数据里跟出去。
        const fileOk = record.file === `${record.id}${type.suffix}` || (record.mediaType === 'image/jpeg' && record.file === `${record.id}.jpeg`);
        if (!fileOk || record.id !== name.slice(0, -5) || !Number.isFinite(record.expiresAt)
          || !Number.isSafeInteger(record.bytes) || record.bytes < 0
          || !/^[a-f0-9]{64}$/.test(record.sha256 ?? '')
          || (record.name !== undefined && typeof record.name !== 'string')
          || (record.kind !== undefined && !DELIVERABLE_KINDS.includes(record.kind))
          || (record.verifiedAt !== undefined && record.verifiedAt !== null && !Number.isFinite(record.verifiedAt))) throw new Error('invalid metadata');
        const mediaPath = join(root, record.file);
        const bytesOnDisk = lstatSync(mediaPath);
        if (!bytesOnDisk.isFile() || bytesOnDisk.size !== record.bytes) throw new Error('missing or changed deliverable bytes');
        records.set(record.id, {
          ...record,
          // 2.92.0 之前写下的记录没有这三个字段：读回来时补上默认值，而不是让整份索引作废。
          name: String(record.name ?? ''),
          kind: record.kind ?? type.kind,
          verifiedAt: record.verifiedAt ?? null,
          path: mediaPath,
          url: urlFor(record.id),
        });
      } catch (error) {
        // A metadata file whose **bytes the user deleted** is not a corrupted index: the evidence is
        // simply gone, and one missing image must not make the whole store unreadable (that is what
        // threw here before — every later `list()` failed because of one deleted file).
        if (error?.code === 'ENOENT' || /missing or changed deliverable bytes/.test(String(error?.message ?? ''))) { goneCount += 1; continue; }
        // Never follow a path from persisted metadata or silently reset its ownership/quota.
        const failure = new Error(`[DELIVERABLE_INDEX_INVALID] ${name}: ${error.message}`);
        failure.code = 'DELIVERABLE_INDEX_INVALID'; throw failure;
      }
    }
  }
  function locked(fn) {
    ensureRoot();
    const path = join(root, '.store.lock');
    let fd;
    try { fd = openSync(path, 'wx'); }
    catch (error) { if (error.code === 'EEXIST') { error.code = 'DELIVERABLE_STORE_BUSY'; error.message = '[DELIVERABLE_STORE_BUSY] another store transaction is active; inspect a stale lock before removing it'; } throw error; }
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: now() })); refresh(); return fn(); }
    finally { closeSync(fd); rmSync(path, { force: true }); }
  }

  /** Remove expired records and their files. Bounded work: only what the index knows about. */
  function prune() {
    const at = now();
    const removed = [];
    for (const [id, record] of records) {
      if (record.expiresAt > at) continue;
      rmSync(record.path, { force: true });
      rmSync(join(root, `${id}.json`), { force: true });
      records.delete(id); diskCount--; diskBytes -= record.bytes;
      removed.push(id);
    }
    return removed;
  }
  function sweep() { return locked(prune); }

  /** 同一幂等键的记录（进程内索引，重启后由元数据重建，所以重传在重启之后同样只算一次）。 */
  function findByKey(key) {
    for (const record of records.values()) if (idempotencyKeyOf(record) === key) return record;
    return undefined;
  }

  /**
   * Take one file into the store.
   *
   * @param input.sourcePath - the file to preserve (the temporary capture, or a finished export).
   * @param input.mediaType - its media type; must be on the whitelist.
   * @param input.sessionId - the conversation it belongs to.
   * @param input.turnId - the turn, when known.
   * @param input.caption - a short human description, shown in the reply.
   * @param input.name - 可选：交付名。给了就启用幂等（属主+名称+摘要），重传同一份内容不再生成第二条记录。
   * @param input.expectedBytes - 可选：发送方声明的字节数；不符 = 部分传输，不发布。
   * @param input.expectedSha256 - 可选：发送方声明的摘要；不符 = 拒绝，且不生成记录。
   * @param input.partial - 可选：true 表示传输尚未完成，直接拒（不落盘、不建记录）。
   * @returns the record, including the public `url`.
   */
  function registerUnlocked({
    sourcePath, mediaType = 'image/png', sessionId = '', turnId = null, caption = '',
    name = null, expectedBytes = null, expectedSha256 = null, partial = false,
  } = {}) {
    const type = DELIVERABLE_MEDIA[mediaType];
    if (type === undefined) {
      throw deliverableError('DELIVERABLE_MEDIA_UNSUPPORTED', `media type ${JSON.stringify(String(mediaType))} is not on this store's whitelist; supported: ${DELIVERABLE_MEDIA_TYPES.join(', ')}`);
    }
    // 部分传输：发送方自己说没传完，就没必要再读一遍源文件——直接拒，不落盘、不建记录。
    if (partial === true) {
      throw deliverableError('DELIVERABLE_INCOMPLETE', 'the transfer has not finished; nothing is published until the last byte is in and the digest matches');
    }
    if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
      throw deliverableError('DELIVERABLE_NO_SOURCE', 'a deliverable needs a file to preserve', 'BAD_REQUEST');
    }
    if (existsSync(sourcePath) !== true) {
      throw deliverableError('DELIVERABLE_NO_SOURCE', `the file to preserve does not exist: ${sourcePath}`, 'BAD_REQUEST');
    }
    if (!insideAllowedRoots(sourcePath)) {
      throw deliverableError('DELIVERABLE_SOURCE_REJECTED', `${sourcePath} is outside this task's directory; a deliverable is taken from the task it belongs to`);
    }
    const info = statSync(sourcePath);
    if (!info.isFile()) {
      throw deliverableError('DELIVERABLE_NOT_A_FILE', `a deliverable must be a file, and ${sourcePath} is not`, 'BAD_REQUEST');
    }
    const cap = fileCapFor(type);
    if (info.size > cap) {
      throw deliverableError('DELIVERABLE_TOO_LARGE', cap === byteCapacity
        ? `the file is ${info.size} bytes and the whole store holds ${byteCapacity}; raise deliverableMaxBytes or keep it as a temporary capture`
        : `the ${type.kind} file is ${info.size} bytes and this store keeps at most ${cap} bytes per ${type.kind} file; raise deliverableMaxFileBytes/deliverableMaxOtherFileBytes or keep it as a temporary capture`);
    }
    // 声明的字节数与到货的字节数不符 = 部分传输。宁可拒绝，也不发布半个文件。
    if (expectedBytes !== null && expectedBytes !== undefined) {
      const declared = Number(expectedBytes);
      if (!Number.isSafeInteger(declared) || declared < 0) throw deliverableError('DELIVERABLE_BAD_REQUEST', 'expectedBytes must be a nonnegative integer');
      if (declared !== info.size) {
        throw deliverableError('DELIVERABLE_INCOMPLETE', `the transfer declared ${declared} bytes and ${info.size} arrived; a partial file is not published`);
      }
    }

    // 读一遍源文件并算摘要：这一遍同时是"文件是否已经写完"的判据（读前读后的大小/时间戳）。
    const data = readFileSync(sourcePath);
    const after = statSync(sourcePath);
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw deliverableError('DELIVERABLE_INCOMPLETE', 'the source changed while it was being read; a moving file is not published as a finished one');
    }
    const sourceHash = createHash('sha256').update(data).digest('hex');
    if (expectedSha256 !== null && expectedSha256 !== undefined) {
      const declared = String(expectedSha256).trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(declared)) throw deliverableError('DELIVERABLE_BAD_REQUEST', 'expectedSha256 must be 64 hex characters');
      if (declared !== sourceHash) {
        throw deliverableError('DELIVERABLE_DIGEST_MISMATCH', `the bytes hash to ${sourceHash} and the sender declared ${declared}; nothing is published and no record is kept`);
      }
    }
    const resolvedName = name === null || name === undefined ? '' : String(name).slice(0, 200);

    prune();
    // 幂等：属主+名称+摘要相同的重传只回既有记录。放在配额判定之前——已经在库里的东西，
    // 正确答案是"已经在了"，而不是"存储满了"。
    if (resolvedName !== '') {
      const existing = findByKey(idempotencyKeyOf({ sessionId, name: resolvedName, sha256: sourceHash }));
      if (existing !== undefined) return { ...existing, deduplicated: true };
    }
    // The refusal is explicit on purpose: silently deleting somebody else's evidence to make room
    // is exactly the behaviour that makes a "kept" file untrustworthy.
    if (diskCount >= capacity || totalBytes() + info.size > byteCapacity) {
      throw deliverableError('DELIVERABLE_STORE_FULL', `${records.size} deliverable(s) use ${totalBytes()} of ${byteCapacity} bytes; clear some (or raise deliverableMaxCount/deliverableMaxBytes) before marking another`);
    }

    const id = `dlv-${randomBytes(16).toString('hex')}`;
    ensureRoot();
    const path = join(root, `${id}${type.suffix}`);
    copyFileSync(sourcePath, path);
    const bytes = statSync(path).size;
    if (bytes !== info.size) {
      rmSync(path, { force: true });
      throw deliverableError('DELIVERABLE_INCOMPLETE', `the copy is ${bytes} bytes and the source was ${info.size}; a partial copy is not published`);
    }
    if (bytes + diskBytes > byteCapacity) { rmSync(path, { force: true }); throw deliverableError('DELIVERABLE_TOO_LARGE', 'source grew during copy'); }
    const hash = createHash('sha256');
    // The copy is bounded by this store's own byte ceiling, so reading it back to hash it is a
    // known-size read rather than a hopeful one.
    const copyHash = hash.update(readFileSync(path)).digest('hex');
    // 拷贝后的字节必须与源逐字节相同：否则盘上留下的是残片，而残片不是证据。
    if (copyHash !== sourceHash) {
      rmSync(path, { force: true });
      throw deliverableError('DELIVERABLE_DIGEST_MISMATCH', `the copy hashes to ${copyHash} and the source to ${sourceHash}; nothing is published`);
    }
    const record = {
      id,
      file: `${id}${type.suffix}`,
      path,
      url: urlFor(id),
      bytes,
      sha256: copyHash,
      mediaType: String(mediaType),
      kind: type.kind,
      name: resolvedName,
      sessionId: String(sessionId ?? ''),
      turnId: turnId === null || turnId === undefined ? null : String(turnId),
      caption: String(caption ?? '').slice(0, 200),
      createdAt: now(),
      expiresAt: now() + ttl,
      // 发布前核对过摘要的那一刻。它不是"上次打开时间"，也不会被打开动作改掉。
      verifiedAt: now(),
      // 方案 P2-7：交付物被展示过几次、最后一次是什么时候。展示是事实，不是印象。
      attempts: 0,
      lastShownAt: null,
    };
    const metadataPath = join(root, `${id}.json`);
    try {
      writeFileSync(`${metadataPath}.tmp`, JSON.stringify(persistable(record)), { flag: 'wx' });
      renameSync(`${metadataPath}.tmp`, metadataPath);
    } catch (error) { rmSync(path, { force: true }); rmSync(`${metadataPath}.tmp`, { force: true }); throw error; }
    records.set(id, record); diskCount++; diskBytes += bytes;
    return { ...record };
  }
  function register(input) { return locked(() => registerUnlocked(input)); }

  /**
   * 不抛错的入口（2.92.0）：把"失败"如实回给调用方，而不是让它被 try/catch 吞掉、
   * 更不是把失败包装成一次成功交付。
   *
   * `name` 缺省取源文件名——这条新入口默认就是幂等的（属主+名称+摘要），
   * 所以茶一次性导出的文件重传两次只会回同一份记录。
   *
   * @returns `{ ok, code, record?, deduplicated, key, error? }`。
   */
  function receive(input = {}) {
    const name = input?.name === undefined || input?.name === null
      ? (typeof input?.sourcePath === 'string' && input.sourcePath.trim() !== '' ? basename(input.sourcePath) : '')
      : input.name;
    try {
      const record = register({ ...input, name });
      return { ok: true, code: 'OK', record, deduplicated: record.deduplicated === true, key: idempotencyKeyOf(record) };
    } catch (error) {
      return { ok: false, code: error?.code ?? 'DELIVERABLE_FAILED', deduplicated: false, key: null, error: String(error?.message ?? error) };
    }
  }

  /** One readable record, or null when it is gone or expired. */
  function get(id, { sessionId } = {}) {
    sweep();
    const record = records.get(String(id ?? ''));
    return record === undefined || (sessionId !== undefined && record.sessionId !== String(sessionId)) ? null : { ...record };
  }

  /**
   * 归属判定（2.92.0）：把"为什么读不到"说清楚，而不是都回一个 null。
   *
   * `sessionId` 必填——这条入口是给会话内读取/下载/复核用的；只凭 id 的取回仍走 `get()`，
   * 那是能力链接（`/computer-use/deliverable?id=`）的既有语义，本函数不改它。
   *
   * @returns `{ ok, code:'OK'|'DELIVERABLE_SESSION_REQUIRED'|'DELIVERABLE_UNKNOWN'|'DELIVERABLE_FORBIDDEN', record }`。
   */
  function ownership(id, { sessionId } = {}) {
    if (sessionId === undefined || sessionId === null || String(sessionId) === '') {
      return { ok: false, code: 'DELIVERABLE_SESSION_REQUIRED', record: null };
    }
    sweep();
    const record = records.get(String(id ?? ''));
    if (record === undefined) return { ok: false, code: 'DELIVERABLE_UNKNOWN', record: null };
    if (record.sessionId !== String(sessionId)) return { ok: false, code: 'DELIVERABLE_FORBIDDEN', record: null };
    return { ok: true, code: 'OK', record: { ...record } };
  }

  /** 读取入口：归属不符就拒（不是"读不到"），并给出错误码。 */
  function open(id, options = {}) { return ownership(id, options); }

  /**
   * 下载入口（2.92.0）：归还字节，同时保证归还的是**完整**的那一份。
   *
   * 盘上字节数对不上 → `DELIVERABLE_INCOMPLETE`；摘要对不上 → `DELIVERABLE_DIGEST_MISMATCH`。
   * 两种情况都不归还 `data`：半份文件看起来像证据，那比报错更糟。
   *
   * @param input.sessionId - the reader; another conversation's deliverable is refused.
   * @param input.verifyDigest - 默认 true；关掉只跳过摘要复核，归属与字节数仍校验。
   */
  function download(id, { sessionId, verifyDigest = true } = {}) {
    const owned = ownership(id, { sessionId });
    if (!owned.ok) return { ...owned, data: null };
    const record = owned.record;
    if (!existsSync(record.path)) return { ok: false, code: 'DELIVERABLE_UNKNOWN', record, data: null };
    const data = readFileSync(record.path);
    if (data.length !== record.bytes) return { ok: false, code: 'DELIVERABLE_INCOMPLETE', record, data: null };
    if (verifyDigest !== false) {
      const sha256 = createHash('sha256').update(data).digest('hex');
      if (sha256 !== record.sha256) return { ok: false, code: 'DELIVERABLE_DIGEST_MISMATCH', record, data: null, sha256 };
    }
    return { ok: true, code: 'OK', record, data, bytes: data.length, mediaType: record.mediaType, sha256: record.sha256 };
  }

  /**
   * 复核入口（2.92.0）：把盘上的字节重新算一遍摘要，和记录里的比。
   *
   * 它不修、不重写、不续期——只回答"这份交付现在还是不是原来那份"。
   * 读不到/被截断 → `DELIVERABLE_UNKNOWN` / `DELIVERABLE_INCOMPLETE`；差一个字节 → `DELIVERABLE_DIGEST_MISMATCH`。
   */
  function verify(id, { sessionId } = {}) {
    const owned = ownership(id, { sessionId });
    if (!owned.ok) return { ok: false, code: owned.code, record: null };
    const record = owned.record;
    if (!existsSync(record.path)) return { ok: false, code: 'DELIVERABLE_UNKNOWN', record };
    const info = lstatSync(record.path);
    if (!info.isFile() || info.size !== record.bytes) return { ok: false, code: 'DELIVERABLE_INCOMPLETE', record, bytes: info.size };
    const sha256 = createHash('sha256').update(readFileSync(record.path)).digest('hex');
    if (sha256 !== record.sha256) return { ok: false, code: 'DELIVERABLE_DIGEST_MISMATCH', record, sha256 };
    return { ok: true, code: 'OK', record, sha256 };
  }

  /**
   * Record that one deliverable was actually opened (方案 P2-7 的"展示重试").
   *
   * It only counts: the bytes are not re-created, because the source is not kept. A caller that wants
   * the image again has to capture again, and the list says so rather than pretending a retry restores
   * a file that no longer exists.
   */
  function noteShown(id, { sessionId } = {}) {
    const result = locked(() => {
      const record = records.get(String(id ?? ''));
      if (record === undefined) return { ok: false, code: 'DELIVERABLE_UNKNOWN' };
      if (sessionId !== undefined && record.sessionId !== String(sessionId)) return { ok: false, code: 'DELIVERABLE_FORBIDDEN' };
      record.attempts = Number(record.attempts ?? 0) + 1;
      record.lastShownAt = now();
      // 计数必须**落盘**：`sweep()` 会从元数据重建索引，只改内存的计数下一次刷新就归零。
      // 2.92.0 起整条记录由 `persistable()` 生成：新字段（name/kind/verifiedAt）跟着一起留。
      try { writeFileSync(join(root, `${record.id}.json`), JSON.stringify(persistable(record))); } catch { /* 计数写不进去也不能让一次打开失败 */ }
      return { ok: true, code: 'OK', attempts: record.attempts, lastShownAt: record.lastShownAt };
    });
    return result;
  }

  /** What one conversation owns, newest last. `kind` 可选，用来只看文本/图片等一类。 */
  function list({ sessionId, kind } = {}) {
    sweep();
    const wanted = sessionId === undefined || sessionId === null ? null : String(sessionId);
    const wantedKind = kind === undefined || kind === null ? null : String(kind);
    return [...records.values()]
      .filter((record) => (wanted === null || record.sessionId === wanted) && (wantedKind === null || record.kind === wantedKind))
      .map((record) => ({ ...record }));
  }

  /** Status payload's block. */
  function snapshot() {
    sweep();
    const byKind = {};
    for (const kindName of DELIVERABLE_KINDS) byKind[kindName] = 0;
    for (const record of records.values()) byKind[record.kind] = Number(byKind[record.kind] ?? 0) + 1;
    return {
      root,
      kept: records.size,
      unindexed: diskCount - records.size,
      // 方案 P2-7：元数据还在、字节已经没了的交付物。它们不出现在列表里（打不开的"证据"不是证据），
      // 但数量要报出来——用户需要知道"我做过 3 张图，现在只剩 1 张"。
      gone: goneCount,
      capacity,
      bytes: totalBytes(),
      maxBytes: byteCapacity,
      ttlMs: ttl,
      // 2.92.0：单文件按类型族的上限与白名单规模，都是"现在真的会拦"的数字。
      maxFileBytes: perFileCap ?? byteCapacity,
      imageMaxBytes: byteCapacity,
      otherMaxBytes: otherCap,
      types: DELIVERABLE_MEDIA_TYPES.length,
      byKind,
      items: list().slice(-10).map((record) => ({ id: record.id, bytes: record.bytes, mediaType: record.mediaType, kind: record.kind, name: record.name, caption: record.caption, expiresAt: record.expiresAt })),
    };
  }

  /** 能力表（2.92.0）：白名单与上限的原样读数，供工具 schema、面板与测试直接引用。 */
  function capabilities() {
    return {
      mediaTypes: DELIVERABLE_MEDIA_TYPES.map((mediaType) => {
        const type = DELIVERABLE_MEDIA[mediaType];
        return { mediaType, kind: type.kind, extension: type.extension, suffix: type.suffix, maxBytes: fileCapFor(type) };
      }),
      kinds: [...DELIVERABLE_KINDS],
      maxCount: capacity,
      maxBytes: byteCapacity,
      maxFileBytes: perFileCap,
      maxOtherFileBytes: otherCap,
      ttlMs: ttl,
      sourceRoots: [...allowedRoots],
      idempotencyKey: 'sessionId + name + sha256',
      // 诚实：没有 name 的旧调用不做摘要合并（幂等键缺一半就无从比较）。
      idempotencyNeedsName: true,
    };
  }

  /** Remove everything this store owns (instance teardown). */
  function clear() {
    return locked(() => {
      for (const name of readdirSync(root)) if (mediaFiles.test(name) || metadataFiles.test(name)) rmSync(join(root, name), { force: true });
      records.clear(); diskCount = 0; diskBytes = 0; goneCount = 0; return 0;
    });
  }

  return {
    register, receive, get, open, download, verify, list, noteShown, sweep, snapshot, capabilities, clear, root,
    get gone() { sweep(); return goneCount; },
    get size() { sweep(); return records.size; },
  };
}
