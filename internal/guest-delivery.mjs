/**
 * 来宾文件交付（契约 §4；方案第 91、108 行）.
 *
 * 方案的原话是"宿主为任务分配受控交接位置。来宾回报文件名、长度、摘要及完成态；宿主实际收到、
 * 校验并登记后才返回可访问的文件引用"，以及"先确认文件已关闭、路径在任务目录内、类型和大小满足
 * 本任务、收发摘要一致，再发布引用……部分传输不发布，重传不得生成第二份完成记录"。
 *
 * 所以这个模块**只做两件事**：
 *
 *   1. **给任务一个目录，并只信这个目录。** `allocate()` 用不透明的键拼出
 *      `<root>/<sessionId>/<taskId>/`，键不是路径（带分隔符/点段/保留名直接拒）；拼完做字符串
 *      越界判定；目录建好后再按**符号链接解析之后**的落点判定一次。文件的落点同样要解析后仍在
 *      任务目录内——`payload.txt` 指向 `C:\Windows\win.ini` 这种"名字在里头、字节在外头"的交接
 *      必须被挡。
 *   2. **核对之后才发布，发布走既有交付账。** 存在 → 在目录内 → 是普通文件 → 声明字节数合法 →
 *      不超限 → 大小相符（否则 `GUEST_FILE_SIZE_MISMATCH`）→ 登记过待完成且还没到齐
 *      （`GUEST_FILE_PARTIAL`）→ 摘要与文件实算值相符（`GUEST_FILE_DIGEST_MISMATCH`）→
 *      `deliverables.receive()`。配额、SHA-256、到期清理、所有者字段全部沿用既有实现，
 *      这里**不建第二套账**。
 *
 * 三条容易被写坏的细节，这里按方案的红线处理：
 *
 *   * **`expectedSha256` 缺省时以实算值为准，并且要说出来。** 没有声明就没有"约定摘要"可对，
 *     回执里 `digestSource:'actual'` 加上一句原文说明，而不是假装核对过。
 *   * **重传不生成第二条完成记录。** 同一 `sessionId+taskId+name+sha256` 已经发布且交付物仍可读，
 *     直接回同一条 `deliverableId` 并标 `deduplicated:true`；若旧交付已过期被清掉，则重新发布
 *     （那不是"第二条完成记录"，是同一份内容重新落地）。
 *   * **部分传输只登记、不发布。** `notePartial()` 只写待完成态；`receive()` 发现待完成态里
 *     期望的字节还没到齐，同样不发布。
 *
 * `fs` 与 `deliverables` 全部注入：测试用内存 fs 和假交付账，不落真盘、不建真账。
 */

import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { join, resolve } from 'node:path';
// 路径越界判定沿用既有口径（browser-instance 的 `isInside`）：拼出来的字符串必须落在自己的根下。
import { isInside } from './browser-instance.mjs';

/** 契约 §4 的码 + 本模块自己的补充码（每条都是"有话说"，不是给同一种失败换名字）。 */
export const GUEST_FILE_CODES = Object.freeze([
  // 契约 §4 列出的七个
  'GUEST_FILE_OK',
  'GUEST_FILE_MISSING',
  'GUEST_FILE_OUTSIDE_DIR',
  'GUEST_FILE_DIGEST_MISMATCH',
  'GUEST_FILE_SIZE_MISMATCH',
  'GUEST_FILE_PARTIAL',
  'GUEST_FILE_TOO_LARGE',
  // 补充：入参本身不是"一个文件名/一个键"，或落点不是普通文件，或类型不在白名单，或交付账拒绝
  'GUEST_FILE_BAD_REQUEST',
  'GUEST_FILE_NOT_A_FILE',
  'GUEST_FILE_TYPE_UNSUPPORTED',
  'GUEST_FILE_PUBLISH_FAILED',
]);

/** 单文件默认上限：与 `deliverables` 的非图片类型默认同一量级（8 MiB），可被 `limits` 覆盖。 */
export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;

/** 任务目录里的台账文件名。以点开头，来宾的文件名不允许用它。 */
export const GUEST_DELIVERY_LEDGER = '.guest-delivery.json';

/**
 * 后缀 → 媒体类型（只覆盖 `deliverables` 白名单里的那些）。
 *
 * `receive()` 不强制调用方给 `mediaType`：来宾回报的通常只有文件名、长度、摘要。后缀能确定的就
 * 按后缀，确定不了的（`.exe`、`.dll`、无后缀）**不猜**——交给 `GUEST_FILE_TYPE_UNSUPPORTED`。
 * 调用方也可以显式给 `mediaType`，那时以调用方为准，白名单仍由 `deliverables` 判。
 */
export const GUEST_FILE_MEDIA = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.ndjson': 'application/x-ndjson',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
});

/** 键（sessionId/taskId/name）的长度上限；超过它不是"长名字"，是有人在拿它当路径用。 */
const MAX_KEY_LENGTH = 128;

const DIGEST = /^[a-f0-9]{64}$/;

/** `deliverables` 的码 → 本模块的码。不认识的失败不假装成功，归到 PUBLISH_FAILED。 */
const PUBLISH_CODE_MAP = Object.freeze({
  DELIVERABLE_NO_SOURCE: 'GUEST_FILE_MISSING',
  DELIVERABLE_NOT_A_FILE: 'GUEST_FILE_NOT_A_FILE',
  DELIVERABLE_SOURCE_REJECTED: 'GUEST_FILE_OUTSIDE_DIR',
  DELIVERABLE_INCOMPLETE: 'GUEST_FILE_PARTIAL',
  DELIVERABLE_DIGEST_MISMATCH: 'GUEST_FILE_DIGEST_MISMATCH',
  DELIVERABLE_TOO_LARGE: 'GUEST_FILE_TOO_LARGE',
  DELIVERABLE_MEDIA_UNSUPPORTED: 'GUEST_FILE_TYPE_UNSUPPORTED',
});

/** 比较用的规范形式：分隔符统一、去尾斜杠、Windows 盘符路径不分大小写。 */
function comparable(path) {
  const text = String(path ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(text) || text.startsWith('//') ? text.toLowerCase() : text;
}

/** 解析后的越界判定：`candidate` 是否在 `base` 之内（含相等）。 */
function insideResolved(base, candidate) {
  const from = comparable(base);
  const to = comparable(candidate);
  if (from === '' || to === '') return false;
  return to === from || to.startsWith(from.endsWith('/') ? from : `${from}/`);
}

function guestFileFailure(code, reason, extra = {}) {
  return { ok: false, code, reason, deliverableId: null, record: null, ...extra };
}

/**
 * Build one guest handover area.
 *
 * @param options.root - 宿主分配给来宾的交接根目录（原样使用，不做默认值猜测）。
 * @param options.deliverables - **既有**交付账（`internal/deliverables.mjs` 的 store）。
 * @param options.fs - 注入的文件系统（默认 `node:fs`，测试用内存实现）。
 * @param options.now - 注入的时钟（测试用）。
 * @param options.limits - `{ maxFileBytes }`；缺省 8 MiB。交付账自己的配额仍然生效。
 */
export function createGuestDelivery({ root, deliverables, fs = nodeFs, now = Date.now, limits = {} } = {}) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('a guest delivery area needs a root directory');
  }
  const areaRoot = resolve(root);
  if (deliverables === null || deliverables === undefined || typeof deliverables.receive !== 'function') {
    throw new Error('guest delivery publishes through the existing deliverable store: pass { deliverables } with receive()');
  }
  const maxFileBytes = Number.isSafeInteger(Number(limits?.maxFileBytes)) && Number(limits.maxFileBytes) > 0
    ? Number(limits.maxFileBytes)
    : DEFAULT_MAX_FILE_BYTES;

  /** `${sessionId}\u0000${taskId}` → { sessionId, taskId, dir, items: Map<name, item>, ledgerPath, ledgerReadable }. */
  const tasks = new Map();
  /** recover/list 的结论里要如实报出来的"读不回来的台账"。 */
  let unreadableLedgers = [];
  let scanned = false;

  const taskKey = (sessionId, taskId) => `${sessionId}\u0000${taskId}`;

  /** 注入的 fs 可能只实现了一部分；每次调用都走这里，缺方法时给明确错误而不是 undefined 调用。 */
  const call = (name, ...args) => {
    const fn = fs?.[name];
    if (typeof fn !== 'function') throw new Error(`the injected fs has no ${name}()`);
    return fn.call(fs, ...args);
  };
  const exists = (path) => { try { return call('existsSync', path) === true; } catch { return false; } };
  /** 符号链接解析后的落点；解析不了（不存在/坏了）回 null——"不知道落点"不能当"在目录里"。 */
  const realOf = (path) => {
    try {
      const real = call('realpathSync', path);
      return typeof real === 'string' && real !== '' ? real : null;
    } catch { return null; }
  };
  const sha256Of = (buffer) => createHash('sha256').update(buffer).digest('hex');

  /**
   * 一个不透明键 → 一个路径段。
   *
   * 键不是路径：带分隔符、点段、Windows 保留字符、末尾点/空格的，一律**不**改写成一个"安全的近似
   * 值"（改写会让两个不同的键落到同一个目录，那比拒绝更糟），直接拒并说清是哪一类。
   */
  const segmentOf = (raw, label) => {
    const text = String(raw ?? '').trim();
    const where = `allocate/receive 的 ${label}`;
    if (text === '.' || text === '..') {
      throw Object.assign(new Error(`${where} 是 ${JSON.stringify(text)}：这正是往上爬一层的写法，任务键不是路径`), { code: 'GUEST_FILE_OUTSIDE_DIR' });
    }
    if (text === '') {
      throw Object.assign(new Error(`${where} 不能是空；它是任务键，不是路径`), { code: 'GUEST_FILE_BAD_REQUEST' });
    }
    if (text.length > MAX_KEY_LENGTH) {
      throw Object.assign(new Error(`${where} 超过 ${MAX_KEY_LENGTH} 个字符；它应当是不透明的任务键`), { code: 'GUEST_FILE_BAD_REQUEST' });
    }
    // eslint-disable-next-line no-control-regex
    if (/[\\/:*?"<>|\u0000-\u001f]/.test(text)) {
      throw Object.assign(new Error(`${where} 含路径分隔符或保留字符（${JSON.stringify(text)}）；任务键不是路径，不能靠它走出任务目录`), { code: 'GUEST_FILE_OUTSIDE_DIR' });
    }
    if (/[. ]$/.test(text)) {
      throw Object.assign(new Error(`${where} 以点或空格结尾（${JSON.stringify(text)}）；Windows 会把它裁掉，两个键会撞在同一个目录上`), { code: 'GUEST_FILE_BAD_REQUEST' });
    }
    return text;
  };

  const ensureAreaRoot = () => {
    call('mkdirSync', areaRoot, { recursive: true });
    return areaRoot;
  };

  /** 台账结构校验：读回来的东西只接受这个形状，别的一律当"读不回来"。 */
  const sanitizeLedger = (parsed, sessionId, taskId) => {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.version !== 1) return null;
    if (String(parsed.sessionId ?? '') !== String(sessionId) || String(parsed.taskId ?? '') !== String(taskId)) return null;
    const rawItems = parsed.items;
    if (rawItems === null || typeof rawItems !== 'object' || Array.isArray(rawItems)) return null;
    const items = new Map();
    for (const [name, entry] of Object.entries(rawItems)) {
      if (entry === null || typeof entry !== 'object') continue;
      const status = entry.status === 'complete' ? 'complete' : entry.status === 'pending' ? 'pending' : null;
      if (status === null) continue;
      items.set(String(name), {
        name: String(name),
        status,
        bytes: Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? entry.bytes : null,
        receivedBytes: Number.isSafeInteger(entry.receivedBytes) && entry.receivedBytes >= 0 ? entry.receivedBytes : null,
        expectedBytes: Number.isSafeInteger(entry.expectedBytes) && entry.expectedBytes >= 0 ? entry.expectedBytes : null,
        sha256: typeof entry.sha256 === 'string' && DIGEST.test(entry.sha256) ? entry.sha256 : null,
        deliverableId: typeof entry.deliverableId === 'string' && entry.deliverableId !== '' ? entry.deliverableId : null,
        mediaType: typeof entry.mediaType === 'string' && entry.mediaType !== '' ? entry.mediaType : null,
        url: typeof entry.url === 'string' && entry.url !== '' ? entry.url : null,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : null,
        note: typeof entry.note === 'string' ? entry.note : '',
      });
    }
    return {
      allocatedAt: Number.isFinite(parsed.allocatedAt) ? parsed.allocatedAt : null,
      items,
    };
  };

  const persistTask = (task) => {
    const body = {
      version: 1,
      sessionId: task.sessionId,
      taskId: task.taskId,
      allocatedAt: task.allocatedAt,
      items: Object.fromEntries([...task.items.entries()]),
    };
    try {
      call('writeFileSync', task.ledgerPath, JSON.stringify(body), { encoding: 'utf8' });
      task.ledgerReadable = true;
      return true;
    } catch (error) {
      // 台账写不进去时，事实仍在盘上的文件里；但"记不住"必须被回执说出来。
      task.ledgerError = String(error?.message ?? error);
      task.ledgerReadable = false;
      return false;
    }
  };

  /** 取出（或建立）一个任务的索引项；`create:false` 时不建目录、不写台账。 */
  const taskFor = ({ sessionId, taskId, create = false }) => {
    const session = segmentOf(sessionId, 'sessionId');
    const task = segmentOf(taskId, 'taskId');
    const key = taskKey(session, task);
    const existing = tasks.get(key);
    if (existing !== undefined) {
      if (create === true) ensureTaskDir(existing);
      return existing;
    }
    const dir = join(areaRoot, session, task);
    // 第一层：拼出来的字符串必须在自己根下（键已经归一化过，这是第二道）。
    if (!isInside(areaRoot, dir)) {
      throw Object.assign(new Error(`${dir} 不在交接根 ${areaRoot} 之下；任务目录只能由不透明键拼出来`), { code: 'GUEST_FILE_OUTSIDE_DIR' });
    }
    const entry = {
      sessionId: session,
      taskId: task,
      dir,
      ledgerPath: join(dir, GUEST_DELIVERY_LEDGER),
      items: new Map(),
      allocatedAt: null,
      ledgerReadable: false,
      ledgerError: null,
      loaded: false,
    };
    tasks.set(key, entry);
    if (create === true) {
      // 目录建不起来（例如它已经是一个指向根外的链接）时，索引里不能留下一个"看起来存在"的任务。
      try { ensureTaskDir(entry); }
      catch (error) { tasks.delete(key); throw error; }
    }
    return entry;
  };

  /** 建目录 + 第二层（符号链接解析后）越界判定 + 载入既有台账。 */
  function ensureTaskDir(task) {
    call('mkdirSync', task.dir, { recursive: true });
    const realDir = realOf(task.dir);
    const realRoot = realOf(areaRoot);
    if (realDir === null || realRoot === null || !insideResolved(realRoot, realDir)) {
      throw Object.assign(new Error(`${task.dir} 解析到 ${realDir ?? '(不可解析)'}，不在交接根 ${realRoot ?? areaRoot} 之内（目录可能是符号链接）`), { code: 'GUEST_FILE_OUTSIDE_DIR' });
    }
    if (task.loaded !== true) loadLedger(task);
    return task;
  }

  function loadLedger(task) {
    task.loaded = true;
    if (task.allocatedAt === null) task.allocatedAt = now();
    if (!exists(task.ledgerPath)) { task.ledgerReadable = true; return task; }
    let parsed;
    try { parsed = JSON.parse(String(call('readFileSync', task.ledgerPath, 'utf8'))); }
    catch (error) {
      task.ledgerReadable = false;
      task.ledgerError = String(error?.message ?? error);
      unreadableLedgers = [...new Set([...unreadableLedgers, task.ledgerPath])];
      return task;
    }
    const ledger = sanitizeLedger(parsed, task.sessionId, task.taskId);
    if (ledger === null) {
      task.ledgerReadable = false;
      task.ledgerError = '台账形状不认识（version/sessionId/taskId/items 不符）';
      unreadableLedgers = [...new Set([...unreadableLedgers, task.ledgerPath])];
      return task;
    }
    task.allocatedAt = ledger.allocatedAt ?? task.allocatedAt;
    for (const [name, item] of ledger.items) task.items.set(name, item);
    task.ledgerReadable = true;
    return task;
  }

  /** 一条 `list()` 用的扁平项。 */
  const itemView = (task, item, extra = {}) => ({
    name: item.name,
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: item.status,
    bytes: item.bytes,
    receivedBytes: item.receivedBytes,
    expectedBytes: item.expectedBytes,
    sha256: item.sha256,
    mediaType: item.mediaType,
    deliverableId: item.deliverableId,
    url: item.url,
    updatedAt: item.updatedAt,
    note: item.note,
    ...extra,
  });

  /** 待完成态里声明的字节数是不是还没到齐。 */
  const isShort = (item, actualBytes) => item.status === 'pending'
    && Number.isSafeInteger(item.expectedBytes) && actualBytes < item.expectedBytes;

  /**
   * 扫一遍交接根，把每个 `<sessionId>/<taskId>/` 的台账读进索引（`recover()` 与首次 `list()` 用）。
   *
   * 只认"解析后仍在交接根之内的目录"：被换成根外链接的任务目录连索引都进不去。台账读不回来的
   * 任务不会被丢掉——它仍在索引里（`ledgerReadable:false`），只是里面的文件按"未登记"列出。
   */
  function scanArea() {
    scanned = true;
    unreadableLedgers = [];
    if (!exists(areaRoot)) return;
    const realRoot = realOf(areaRoot) ?? areaRoot;
    let sessionNames = [];
    try { sessionNames = call('readdirSync', areaRoot, { withFileTypes: false }) ?? []; } catch { sessionNames = []; }
    for (const sessionName of sessionNames) {
      const sessionPath = join(areaRoot, String(sessionName));
      // 只认目录；以点开头的（我们的台账目录形态）不碰。
      const sessionReal = realOf(sessionPath);
      if (sessionReal === null || !insideResolved(realRoot, sessionReal)) continue;
      if (isDir(sessionPath) !== true) continue;
      let taskNames = [];
      try { taskNames = call('readdirSync', sessionPath, { withFileTypes: false }) ?? []; } catch { taskNames = []; }
      for (const taskName of taskNames) {
        const taskPath = join(sessionPath, String(taskName));
        const taskReal = realOf(taskPath);
        if (taskReal === null || !insideResolved(realRoot, taskReal) || isDir(taskPath) !== true) continue;
        let entry;
        try { entry = taskFor({ sessionId: String(sessionName), taskId: String(taskName), create: false }); }
        catch { continue; }
        loadLedger(entry);
      }
    }
  }

  function isDir(path) {
    try {
      const info = call('statSync', path);
      return typeof info?.isDirectory === 'function' ? info.isDirectory() === true : false;
    } catch { return false; }
  }

  const ensureScanned = () => { if (scanned !== true) scanArea(); };

  const tasksFor = (sessionId) => {
    ensureScanned();
    const wanted = sessionId === undefined || sessionId === null || String(sessionId).trim() === ''
      ? null
      : segmentOf(sessionId, 'sessionId');
    return [...tasks.values()].filter((task) => wanted === null || task.sessionId === wanted);
  };

  const directoryOf = (task) => {
    const realDir = realOf(task.dir);
    return realDir ?? task.dir;
  };

  return {
    /** 交接根（绝对路径）。 */
    root: areaRoot,
    maxFileBytes,

    /**
     * 分配/复用一个任务目录，返回绝对路径。
     *
     * 同一个 `sessionId+taskId` 反复调用回同一个目录（不生成第二个），所以宿主可以在启动前分配
     * 一次、收到回执后再分配一次。
     */
    allocate({ sessionId, taskId } = {}) {
      try {
        ensureAreaRoot();
        const task = taskFor({ sessionId, taskId, create: true });
        if (task.allocatedAt === null) task.allocatedAt = now();
        if (!exists(task.ledgerPath)) persistTask(task);
        return directoryOf(task);
      } catch (error) {
        const code = error?.code === 'GUEST_FILE_OUTSIDE_DIR' || error?.code === 'GUEST_FILE_BAD_REQUEST'
          ? error.code
          : 'GUEST_FILE_BAD_REQUEST';
        throw Object.assign(new Error(String(error?.message ?? error)), { code });
      }
    },

    /**
     * 来宾回报一份产物之后，宿主核对再发布。
     *
     * @param input.sessionId / input.taskId - 任务键（与 `allocate` 同一套归一化）。
     * @param input.name - 来宾回报的文件名；只能是文件名（带分隔符/点段一律拒）。
     * @param input.bytes - 来宾回报的字节数；与盘上不符 → `GUEST_FILE_SIZE_MISMATCH`。
     * @param input.sha256 - 来宾回报的摘要；与实算不符 → `GUEST_FILE_DIGEST_MISMATCH`。
     * @param input.expectedSha256 - 宿主期望的摘要（可选）。
     * @param input.mediaType - 可选；缺省按后缀推断，推断不出来就是 `GUEST_FILE_TYPE_UNSUPPORTED`。
     * @returns `{ ok, code, deliverableId, record, reason, ... }`。
     */
    receive({ sessionId, taskId, name, bytes, sha256, expectedSha256, mediaType: declaredMediaType, caption = '' } = {}) {
      let task;
      try { task = taskFor({ sessionId, taskId, create: false }); }
      catch (error) { return guestFileFailure(error?.code ?? 'GUEST_FILE_BAD_REQUEST', String(error?.message ?? error)); }

      let fileName;
      try { fileName = segmentOf(name, 'name'); }
      catch (error) { return guestFileFailure(error?.code ?? 'GUEST_FILE_BAD_REQUEST', String(error?.message ?? error)); }
      if (fileName === GUEST_DELIVERY_LEDGER) {
        return guestFileFailure('GUEST_FILE_BAD_REQUEST', `name ${JSON.stringify(fileName)} 是交接目录自己的台账名，不能当成交付物`);
      }

      // 1) 目录与文件是否存在。目录没分配过 → 没有"收到"这回事。
      if (!exists(task.dir)) {
        return guestFileFailure('GUEST_FILE_MISSING', `任务 ${task.sessionId}/${task.taskId} 还没有交接目录；先 allocate() 再接收文件`);
      }
      const filePath = join(task.dir, fileName);
      if (!exists(filePath)) {
        return guestFileFailure('GUEST_FILE_MISSING', `${fileName} 不在任务目录 ${task.dir} 里；宿主只收自己核对得到的文件`);
      }

      // 2) 符号链接解析之后的落点必须在任务目录内。名字在里头、字节在外头不算交接。
      const realFile = realOf(filePath);
      const realDir = realOf(task.dir);
      const realRoot = realOf(areaRoot);
      if (realFile === null || realDir === null) {
        return guestFileFailure('GUEST_FILE_MISSING', `${fileName} 的落点解析不出来（可能刚被删或链接坏了）；解析不了的文件不发布`);
      }
      // 任务目录自己也可能被换成一个指向别处的链接：先确认目录本身还在交接根里。
      if (realRoot === null || !insideResolved(realRoot, realDir)) {
        return guestFileFailure('GUEST_FILE_OUTSIDE_DIR', `任务目录 ${task.dir} 解析到 ${realDir}，不在交接根 ${realRoot ?? areaRoot} 之内；目录被换成链接时这里不接文件`);
      }
      if (!insideResolved(realDir, realFile)) {
        return guestFileFailure('GUEST_FILE_OUTSIDE_DIR', `${fileName} 解析到 ${realFile}，不在任务目录 ${realDir} 之内（符号链接/目录联接都不行）；文件必须真在这个目录里`);
      }

      // 3) 必须是普通文件，声明字节数必须是合法非负整数。
      let info;
      try { info = call('statSync', realFile); }
      catch (error) { return guestFileFailure('GUEST_FILE_MISSING', `读不到 ${fileName} 的状态：${String(error?.message ?? error)}`); }
      if (typeof info?.isFile !== 'function' || info.isFile() !== true) {
        return guestFileFailure('GUEST_FILE_NOT_A_FILE', `${fileName} 不是普通文件；交付物只能是一个文件`);
      }
      const declared = Number(bytes);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        return guestFileFailure('GUEST_FILE_BAD_REQUEST', `bytes 必须是非负整数（收到 ${JSON.stringify(bytes)}）；报不准长度就没法判断是不是传完了`);
      }

      // 4) 额度先看，再看大小。声明就超限的，没必要读一遍再拒。
      if (declared > maxFileBytes) {
        return guestFileFailure('GUEST_FILE_TOO_LARGE', `来宾声明 ${declared} 字节，单文件上限 ${maxFileBytes} 字节；这份文件不发布（调 limits.maxFileBytes 或换更小的产物）`);
      }

      // 5) 大小相符。
      if (info.size !== declared) {
        return guestFileFailure('GUEST_FILE_SIZE_MISMATCH', `盘上是 ${info.size} 字节，来宾回报 ${declared} 字节；长度对不上就不能当它传完了`);
      }
      if (info.size > maxFileBytes) {
        return guestFileFailure('GUEST_FILE_TOO_LARGE', `文件实际 ${info.size} 字节，单文件上限 ${maxFileBytes} 字节；不发布`);
      }

      // 6) 部分传输：登记过"还差多少"，现在还没到齐 → 只更新待完成态，不发布。
      let pending = null;
      try { loadLedger(task); } catch { /* 台账读不回来不影响核对：核对只看盘上的字节 */ }
      pending = task.items.get(fileName) ?? null;
      if (pending !== null && isShort(pending, info.size)) {
        task.items.set(fileName, { ...pending, receivedBytes: info.size, updatedAt: now(), note: 'partial: 传输未完成，未发布' });
        persistTask(task);
        return guestFileFailure('GUEST_FILE_PARTIAL',
          `${fileName} 到货 ${info.size} 字节，待完成态声明的期望是 ${pending.expectedBytes} 字节；缺的部分到齐之前不发布`,
          { partial: { receivedBytes: info.size, expectedBytes: pending.expectedBytes } });
      }

      // 7) 摘要与文件实算值相符。
      let data;
      try { data = call('readFileSync', realFile); }
      catch (error) { return guestFileFailure('GUEST_FILE_MISSING', `读不到 ${fileName}：${String(error?.message ?? error)}`); }
      const actualBytes = Buffer.isBuffer(data) ? data.length : Number(data?.byteLength ?? NaN);
      if (!Number.isSafeInteger(actualBytes) || actualBytes !== info.size) {
        return guestFileFailure('GUEST_FILE_PARTIAL', `${fileName} 在读取期间变了（状态说 ${info.size} 字节，读到 ${actualBytes}）；还在动的文件不算完成`);
      }
      const actualSha256 = sha256Of(Buffer.isBuffer(data) ? data : Buffer.from(data));
      const declaredSha256 = sha256 === undefined || sha256 === null || String(sha256).trim() === ''
        ? null
        : String(sha256).trim().toLowerCase();
      const wantedSha256 = expectedSha256 === undefined || expectedSha256 === null || String(expectedSha256).trim() === ''
        ? null
        : String(expectedSha256).trim().toLowerCase();
      for (const [label, value] of [['sha256', declaredSha256], ['expectedSha256', wantedSha256]]) {
        if (value !== null && !DIGEST.test(value)) {
          return guestFileFailure('GUEST_FILE_BAD_REQUEST', `${label} 必须是 64 个十六进制字符（收到 ${JSON.stringify(value)}）`);
        }
      }
      if (declaredSha256 !== null && declaredSha256 !== actualSha256) {
        return guestFileFailure('GUEST_FILE_DIGEST_MISMATCH', `文件实算 ${actualSha256}，来宾回报 ${declaredSha256}；摘要不符不发布，也不生成完成记录`,
          { sha256: actualSha256, declaredSha256 });
      }
      if (wantedSha256 !== null && wantedSha256 !== actualSha256) {
        return guestFileFailure('GUEST_FILE_DIGEST_MISMATCH', `文件实算 ${actualSha256}，宿主期望 ${wantedSha256}；摘要不符不发布，也不生成完成记录`,
          { sha256: actualSha256, expectedSha256: wantedSha256 });
      }
      // 没有期望摘要时，以实算值为准——但要在回执里说明，而不是假装核对过。
      const digestSource = declaredSha256 === null && wantedSha256 === null ? 'actual' : 'declared';

      // 8) 幂等：同一 name+sha256 已经发布过、且交付物仍可读 → 回同一条，不生成第二条完成记录。
      if (pending !== null && pending.status === 'complete' && pending.sha256 === actualSha256 && pending.deliverableId !== null) {
        const alive = typeof deliverables.verify === 'function'
          ? deliverables.verify(pending.deliverableId, { sessionId: task.sessionId })
          : null;
        if (alive === null || alive?.ok === true) {
          const record = alive?.record ?? null;
          return {
            ok: true,
            code: 'GUEST_FILE_OK',
            deliverableId: pending.deliverableId,
            record,
            name: fileName,
            bytes: record?.bytes ?? pending.bytes ?? actualBytes,
            sha256: actualSha256,
            mediaType: record?.mediaType ?? pending.mediaType ?? null,
            deduplicated: true,
            digestSource,
            expectedSha256Provided: wantedSha256 !== null,
            reason: `同一 sessionId+taskId+name+sha256 已经发布过；回同一条交付（${pending.deliverableId}），不生成第二条完成记录`,
          };
        }
      }

      // 9) 类型：显式给的优先，否则按后缀；推断不出来不猜。
      const inferred = GUEST_FILE_MEDIA[String(fileName).toLowerCase().slice(String(fileName).toLowerCase().lastIndexOf('.'))] ?? null;
      const mediaType = typeof declaredMediaType === 'string' && declaredMediaType.trim() !== ''
        ? declaredMediaType.trim()
        : inferred;
      if (mediaType === null) {
        return guestFileFailure('GUEST_FILE_TYPE_UNSUPPORTED',
          `${fileName} 的后缀不在交付白名单里（${Object.keys(GUEST_FILE_MEDIA).join(', ')}）；不收未知类型，也不按猜的类型发布`);
      }

      // 10) 发布：走既有交付账。把实算摘要也交过去，让它在拷贝后再核一次（中间被改写会被它挡）。
      const published = deliverables.receive({
        sourcePath: realFile,
        mediaType,
        sessionId: task.sessionId,
        name: fileName,
        caption: String(caption ?? ''),
        expectedBytes: declared,
        expectedSha256: actualSha256,
      });
      if (published?.ok !== true) {
        const code = PUBLISH_CODE_MAP[published?.code] ?? 'GUEST_FILE_PUBLISH_FAILED';
        return guestFileFailure(code, `交付账拒绝了这份文件（${published?.code ?? 'unknown'}）：${published?.error ?? published?.reason ?? '没有给出原因'}`, { publishCode: published?.code ?? null });
      }
      const record = published.record ?? null;

      // 11) 登记完成态。写了台账，重启之后这条仍是"已完成且可读"。
      task.items.set(fileName, {
        name: fileName,
        status: 'complete',
        bytes: record?.bytes ?? actualBytes,
        receivedBytes: declared,
        expectedBytes: pending?.expectedBytes ?? declared,
        sha256: actualSha256,
        deliverableId: record?.id ?? null,
        mediaType,
        url: record?.url ?? null,
        updatedAt: now(),
        note: 'complete: 宿主已核对并发布',
      });
      const ledgerWritten = persistTask(task);
      return {
        ok: true,
        code: 'GUEST_FILE_OK',
        deliverableId: record?.id ?? null,
        record,
        name: fileName,
        bytes: record?.bytes ?? actualBytes,
        sha256: actualSha256,
        mediaType,
        deduplicated: published.deduplicated === true,
        digestSource,
        expectedSha256Provided: wantedSha256 !== null,
        ledgerWritten,
        reason: digestSource === 'actual'
          ? `来宾没有声明摘要、宿主也没有期望摘要；以文件实算值 ${actualSha256} 为准发布（digestSource:'actual'）`
          : `大小与摘要都对上了，已发布${published.deduplicated === true ? '（交付账判定同一份内容，回既有的那条）' : ''}`,
      };
    },

    /**
     * 部分传输：只登记待完成态，**不发布**。
     *
     * @param input.receivedBytes - 已到货字节数。
     * @param input.expectedBytes - 来宾声明的总字节数。
     */
    notePartial({ sessionId, taskId, name, receivedBytes, expectedBytes } = {}) {
      let task;
      try { task = taskFor({ sessionId, taskId, create: true }); }
      catch (error) { return guestFileFailure(error?.code ?? 'GUEST_FILE_BAD_REQUEST', String(error?.message ?? error)); }
      let fileName;
      try { fileName = segmentOf(name, 'name'); }
      catch (error) { return guestFileFailure(error?.code ?? 'GUEST_FILE_BAD_REQUEST', String(error?.message ?? error)); }
      if (fileName === GUEST_DELIVERY_LEDGER) {
        return guestFileFailure('GUEST_FILE_BAD_REQUEST', `name ${JSON.stringify(fileName)} 是交接目录自己的台账名，不能当成交付物`);
      }
      const got = Number(receivedBytes);
      const want = Number(expectedBytes);
      if (!Number.isSafeInteger(got) || got < 0) {
        return guestFileFailure('GUEST_FILE_BAD_REQUEST', `receivedBytes 必须是非负整数（收到 ${JSON.stringify(receivedBytes)}）`);
      }
      if (!Number.isSafeInteger(want) || want <= 0) {
        return guestFileFailure('GUEST_FILE_BAD_REQUEST', `expectedBytes 必须是正整数（收到 ${JSON.stringify(expectedBytes)}）`);
      }
      if (got > want) {
        return guestFileFailure('GUEST_FILE_BAD_REQUEST', `receivedBytes ${got} 大于 expectedBytes ${want}；这不是"部分"，是把两个数报反了`);
      }
      if (want > maxFileBytes) {
        return guestFileFailure('GUEST_FILE_TOO_LARGE', `声明总长 ${want} 字节，单文件上限 ${maxFileBytes} 字节；不登记待完成态`);
      }
      const existing = task.items.get(fileName) ?? null;
      if (existing !== null && existing.status === 'complete') {
        // 已发布的完成记录不会被后到的 partial 覆盖：完成是事实，后来的"没传完"改不了它。
        return {
          ok: true,
          code: 'GUEST_FILE_OK',
          name: fileName,
          status: 'complete',
          published: true,
          deliverableId: existing.deliverableId,
          receivedBytes: existing.receivedBytes,
          expectedBytes: existing.expectedBytes,
          reason: `${fileName} 已经发布完成；后到的 partial 不覆盖既有完成记录`,
        };
      }
      task.items.set(fileName, {
        name: fileName,
        status: 'pending',
        bytes: null,
        receivedBytes: got,
        expectedBytes: want,
        sha256: null,
        deliverableId: null,
        mediaType: GUEST_FILE_MEDIA[String(fileName).toLowerCase().slice(String(fileName).toLowerCase().lastIndexOf('.'))] ?? null,
        url: null,
        updatedAt: now(),
        note: 'partial: 待完成，未发布',
      });
      const ledgerWritten = persistTask(task);
      return {
        ok: true,
        code: 'GUEST_FILE_PARTIAL',
        name: fileName,
        status: 'pending',
        published: false,
        deliverableId: null,
        receivedBytes: got,
        expectedBytes: want,
        ledgerWritten,
        reason: `${fileName} 已登记为待完成（${got}/${want} 字节）；部分传输不发布，等 receive() 核对通过再落地`,
      };
    },

    /**
     * 断线/重启后重建索引：已发布的仍可读，未完成的仍是待完成。
     *
     * 完成态要真去问交付账（`verify`）——账里写着 complete 不等于文件还在。
     */
    recover() {
      tasks.clear();
      scanArea();
      const items = [];
      let pendingCount = 0, completeCount = 0, unreadableComplete = 0;
      for (const task of tasks.values()) {
        for (const item of task.items.values()) {
          if (item.status === 'pending') {
            pendingCount += 1;
            items.push(itemView(task, item, { readable: false, published: false }));
            continue;
          }
          completeCount += 1;
          const alive = item.deliverableId !== null && typeof deliverables.verify === 'function'
            ? deliverables.verify(item.deliverableId, { sessionId: task.sessionId })
            : null;
          const readable = alive === null ? item.deliverableId !== null : alive?.ok === true;
          if (!readable) unreadableComplete += 1;
          items.push(itemView(task, item, {
            readable,
            published: item.deliverableId !== null,
            verifyCode: alive?.code ?? null,
          }));
        }
      }
      return {
        ok: true,
        code: 'GUEST_FILE_OK',
        recovered: true,
        sessions: new Set([...tasks.values()].map((task) => task.sessionId)).size,
        tasks: tasks.size,
        pending: pendingCount,
        complete: completeCount,
        unreadableComplete,
        unreadableLedgers: [...unreadableLedgers],
        items,
      };
    },

    /**
     * 分待完成/已完成列出，并如实报出"目录里有、台账里没有"的文件。
     *
     * `readable` 默认是 `null`——这次调用**没有**去问交付账，所以不给结论（写了 `true` 就等于替
     * 交付账作保）。要看"现在还能不能读"，传 `verify:true`：这时每个完成项都会走一遍
     * `deliverables.verify`，代价是读字节算摘要，别拿它刷状态面板。
     */
    list({ sessionId, verify: verifyReadable = false } = {}) {
      let scoped;
      try { scoped = tasksFor(sessionId); }
      catch (error) { return { ok: false, code: error?.code ?? 'GUEST_FILE_BAD_REQUEST', reason: String(error?.message ?? error), items: [], pending: [], complete: [] }; }
      const items = [];
      const pending = [];
      const complete = [];
      const tasksView = [];
      for (const task of scoped) {
        const unregistered = [];
        try {
          const names = call('readdirSync', task.dir, { withFileTypes: false }) ?? [];
          for (const name of names) {
            const text = String(name);
            if (text === GUEST_DELIVERY_LEDGER || text.startsWith('.')) continue;
            if (!task.items.has(text)) unregistered.push(text);
          }
        } catch { /* 目录可能刚被清掉：那就没有未登记文件 */ }
        for (const item of task.items.values()) {
          const published = item.deliverableId !== null;
          let readable = null;
          let verifyCode = null;
          if (verifyReadable === true) {
            if (item.status !== 'complete' || published !== true) readable = false;
            else if (typeof deliverables.verify === 'function') {
              const alive = deliverables.verify(item.deliverableId, { sessionId: task.sessionId });
              readable = alive?.ok === true;
              verifyCode = alive?.code ?? null;
            }
          }
          const view = itemView(task, item, { readable, published, verifyCode, readableChecked: verifyReadable === true });
          items.push(view);
          (item.status === 'pending' ? pending : complete).push(view);
        }
        tasksView.push({
          sessionId: task.sessionId,
          taskId: task.taskId,
          dir: task.dir,
          allocatedAt: task.allocatedAt,
          ledgerReadable: task.ledgerReadable !== false,
          pending: [...task.items.values()].filter((item) => item.status === 'pending').length,
          complete: [...task.items.values()].filter((item) => item.status === 'complete').length,
          unregistered,
        });
      }
      return {
        ok: true,
        code: 'GUEST_FILE_OK',
        sessionId: sessionId === undefined || sessionId === null ? null : String(sessionId),
        items,
        pending,
        complete,
        tasks: tasksView,
        unreadableLedgers: [...unreadableLedgers],
      };
    },

    /** 自检用：这个任务目录现在长什么样（不含任何 IO 之外的判断）。 */
    describe() {
      ensureScanned();
      return {
        root: areaRoot,
        maxFileBytes,
        tasks: [...tasks.values()].map((task) => ({
          sessionId: task.sessionId,
          taskId: task.taskId,
          dir: task.dir,
          items: task.items.size,
          ledgerPath: task.ledgerPath,
          ledgerReadable: task.ledgerReadable !== false,
          ledgerError: task.ledgerError ?? null,
        })),
      };
    },
  };
}
