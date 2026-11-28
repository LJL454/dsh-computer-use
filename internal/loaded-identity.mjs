/**
 * 「现在跑的是哪份代码」（复核第 2 条：读取运行中插件 fingerprint）.
 *
 * 已有的 `release.served` 是**加载时读到的 release-manifest.json 的 buildId**。它回答的是"这个进程启动时，
 * 磁盘上的清单说是哪一版"，不是"这个进程加载了哪些字节"。两者在一种很常见的情形里分叉：有人改了
 * `index.js` 却没有重生成清单（本仓库的每个 K 轮都这样），于是 `served === disk`，而**跑着的代码已经不是
 * 磁盘上的代码**。面板与 doctor 都读这个字段，所以它们会一起说"没有漂移"。
 *
 * 这里补第一手证据：进程在加载时把**自己会执行的那些模块**（从入口出发、静态可达的那些）读一遍并算
 * SHA-256，同时记下每个文件的大小与 mtime，组成一个短的 `fingerprint`。之后：
 *
 *   * `/status` 的 `release.running` 是这份加载身份，`diskFingerprint` 是现在磁盘上的同一批模块；
 *   * `release.drift` 逐文件列出"加载时"与"现在"的差异——不是一个布尔，而是具体哪个文件变了；
 *   * 干净安装（`tools/install-loop.mjs`）加载暂存副本后，把它报出来的身份与**清单里的哈希**对一遍：
 *     装上跑起来的字节，就是清单打包的那份。
 *
 * 为什么带 mtime：轮询 `/status` 不能每次都把 100 多个模块重算一遍。磁盘侧先用 stat 比一次，只有
 * "大小或 mtime 变了"的文件才真的重读重算——干净时是 100 次 stat（约 1 ms），脏了才付哈希的钱。
 *
 * 诚实的边界写在字段里：`capturedAt` 是读取时刻，`scope` 说明读的是哪些模块。若一个文件在这次读取之后、
 * Node 执行它之前被改，这份指纹仍然偏乐观——它不是内核里的代码页哈希，只是一个诚实的近似。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/** 只有这些后缀会进入运行时；`.json` 是数据，`.exe` 有它自己的构建身份。 */
const RUNTIME_EXTENSIONS = ['.js', '.mjs', '.cjs'];

/**
 * 从入口出发的静态模块图：`from './x'`、`export … from './x'`、`import('./x')`。
 *
 * 只跟相对说明符。这样得到的正是"入口真正会执行的模块"：没被引用的文件不在里面（它改不改不影响运行），
 * 测试与工具也不在里面（它们不是入口 import 的）。
 * @param root - package root.
 * @param entry - relative entry path.
 * @param readSource - injectable reader (tests); returns null when unreadable.
 * @returns sorted relative paths, entry first.
 */
export function listRuntimeFiles(root, entry = 'index.js', readSource = (name) => {
  try {
    return readFileSync(join(root, name), 'utf8');
  } catch {
    return null;
  }
}) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const source = readSource(name);
    if (source === null) continue;
    // 同时覆盖 `from './x.mjs'`、`export … from './x.mjs'`、`import('./x.mjs')` 与只产生副作用的
    // `import './x.mjs'`——最后这一种也是会执行的模块，漏掉它等于漏掉一段运行时。
    const pattern = /(?:from\s*|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g;
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      const target = resolve(dirname(join(root, name)), specifier);
      const relativeName = relative(root, target).split(sep).join('/');
      // 只接受包内、且真的以运行时后缀结尾的模块（说明符可能省略扩展名，这里不猜）。
      if (relativeName.startsWith('..') || resolve(root, relativeName) !== target) continue;
      if (!RUNTIME_EXTENSIONS.some((suffix) => relativeName.endsWith(suffix))) continue;
      // 只把**存在**的文件放进图：模块里的文档字符串也会写出像 `'./x.mjs'` 这样的说明符，
      // 一个不存在的路径不该变成"加载身份里少了一个文件"。
      if (!existsSync(target)) continue;
      queue.push(relativeName);
    }
  }
  const out = [...seen].sort();
  const at = out.indexOf(entry);
  if (at > 0) {
    out.splice(at, 1);
    out.unshift(entry);
  }
  return out;
}

/** One file's identity: bytes, digest and the stat that decides whether the digest must be recomputed. */
export function fingerprintFile(root, name) {
  try {
    const path = join(root, name);
    const stat = statSync(path);
    const bytes = readFileSync(path);
    return { name, bytes: bytes.length, mtimeMs: stat.mtimeMs, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    return { name, bytes: null, mtimeMs: null, sha256: null, error: String(error?.message ?? error) };
  }
}

/**
 * The short fingerprint: 16 hex chars over `name:sha256` of every file, sorted by name so the answer does
 * not depend on directory iteration order.
 * @param files - `{ name: {sha256} }` or an array of `{name, sha256}`.
 */
export function fingerprintOf(files) {
  const pairs = (Array.isArray(files) ? files : Object.entries(files ?? {}).map(([name, value]) => ({ name, ...(value ?? {}) })))
    .filter((one) => typeof one?.name === 'string' && typeof one?.sha256 === 'string')
    .map((one) => `${one.name}:${one.sha256}`)
    .sort();
  if (pairs.length === 0) return null;
  return createHash('sha256').update(pairs.join('\n')).digest('hex').slice(0, 16);
}

/**
 * 启动身份（方案 v2.1 §4.1）：**只报声明的构建号**，不读也不哈希任何模块.
 *
 * 旧行为在模块初始化时就遍历 106 个模块、逐个 `statSync + readFileSync + SHA-256`（本机微基准
 * 60.68–112.83 ms），还把动态 import 的模块也读了进来——这是插件**自己**给每次宿主启动加的一段同步
 * I/O，而它回答的问题（"跑的是不是清单打包的那份字节"）只在安装、修复或显式检查时才需要答案。
 *
 * 所以启动时只留一个空壳身份：字段形状与前一份保持一致（`files`/`fingerprint`/`scope`/`unreadable`
 * 都在），但 `collected: false`、`state: 'not_collected'`、`fingerprint: null`。读取方要能区分
 * "没检查"与"检查了、一致"——这正是旧实现里 `release.running` 与 `release-manifest` 混为一谈的地方。
 *
 * 需要真身份的地方照旧调用 {@link captureLoadedIdentity}：`tools/install-loop.mjs` 的受控加载校验、
 * 修复流程与显式检查，那里付一次哈希的钱是值得的。
 *
 * @param input.packageRoot - the package the entry belongs to.
 * @param input.entry - the entry module's relative path (usually `index.js`).
 * @param input.version - the plugin version the entry declared.
 * @param input.now - injectable clock (tests).
 * @returns 一个形状相同、但明确"未采集"的身份对象。
 */
export function declaredIdentity({ packageRoot, entry = 'index.js', version = '', now = () => Date.now() } = {}) {
  return {
    module: entry,
    packageRoot,
    loadedAt: now(),
    version: String(version ?? ''),
    scope: `declared build number only — the module graph is not hashed at startup (${entry})`,
    collected: false,
    state: 'not_collected',
    files: {},
    fingerprint: null,
    unreadable: [],
  };
}

/**
 * Capture what this process is running — one pass: read each reachable module once, hash it, scan it for
 * further imports.
 *
 * 这是**显式**的身份采集（安装/修复/显式检查），不再是模块加载时的副作用；见
 * {@link declaredIdentity}。
 *
 * @param input.packageRoot - the package the entry belongs to.
 * @param input.entry - the entry module's relative path (usually `index.js`).
 * @param input.version - the plugin version the entry declared.
 * @param input.now - injectable clock (tests).
 * @param input.list - injectable module-graph walker (tests).
 * @param input.read - injectable reader (tests).
 * @returns `{ module, packageRoot, loadedAt, version, scope, files, fingerprint, unreadable }`.
 */
export function captureLoadedIdentity({ packageRoot, entry = 'index.js', version = '', now = () => Date.now(), list = listRuntimeFiles, read = fingerprintFile } = {}) {
  const names = list(packageRoot, entry);
  const files = {};
  const unreadable = [];
  for (const name of names) {
    const one = read(packageRoot, name);
    if (one.sha256 === null) {
      unreadable.push({ name, error: one.error ?? 'unreadable' });
      continue;
    }
    files[name] = { bytes: one.bytes, mtimeMs: one.mtimeMs, sha256: one.sha256 };
  }
  return {
    module: entry,
    packageRoot,
    loadedAt: now(),
    version: String(version ?? ''),
    scope: `every module statically reachable from ${entry} (${Object.keys(files).length} file(s))`,
    collected: true,
    state: 'collected',
    files,
    fingerprint: fingerprintOf(files),
    unreadable,
  };
}

/**
 * Compare a loaded identity with the disk **now**.
 *
 * @param loaded - {@link captureLoadedIdentity}'s answer.
 * @param current - `{ name: {sha256, bytes} }` for the same scope, read now.
 * @returns `{ same, fingerprint, changed, missing, added }` — a diff, not a boolean, because "one module
 *   changed" and "the whole tree is different" call for different reactions.
 */
export function compareIdentity(loaded, current) {
  const before = loaded?.files ?? {};
  const after = current ?? {};
  const changed = [];
  const missing = [];
  for (const [name, one] of Object.entries(before)) {
    const now = after[name];
    if (now === undefined) {
      missing.push(name);
      continue;
    }
    if (now.sha256 !== one.sha256) changed.push({ name, loaded: one.sha256, disk: now.sha256, loadedBytes: one.bytes, diskBytes: now.bytes });
  }
  const added = Object.keys(after).filter((name) => before[name] === undefined);
  return {
    same: changed.length === 0 && missing.length === 0 && added.length === 0,
    fingerprint: fingerprintOf(after),
    changed,
    missing,
    added,
  };
}

/**
 * Read the current disk identity for the same module graph.
 *
 * `baseline` (the loaded identity's `files`) makes this cheap and still exact: a file whose size and mtime
 * did not move keeps its recorded digest; anything else is read and hashed again. A silent edit that
 * preserves both size and mtime would be missed by the *stat* — that is why the digest is what the
 * comparison uses, and why the whole tree is hashed whenever the cheap check says "something moved".
 *
 * @returns `{ files, fingerprint, read, reused }` — `read` is how many modules were actually re-hashed.
 */
export function readDiskIdentity({ packageRoot, entry = 'index.js', baseline = null, list = listRuntimeFiles, read = fingerprintFile } = {}) {
  const files = {};
  let readCount = 0;
  let reused = 0;
  for (const name of list(packageRoot, entry)) {
    const known = baseline?.[name];
    if (known !== undefined && known.mtimeMs !== undefined) {
      let stat = null;
      try {
        stat = statSync(join(packageRoot, name));
      } catch {
        stat = null;
      }
      if (stat !== null && stat.size === known.bytes && stat.mtimeMs === known.mtimeMs) {
        files[name] = { bytes: known.bytes, mtimeMs: known.mtimeMs, sha256: known.sha256 };
        reused += 1;
        continue;
      }
    }
    const one = read(packageRoot, name);
    readCount += 1;
    if (one.sha256 === null) continue;
    files[name] = { bytes: one.bytes, mtimeMs: one.mtimeMs, sha256: one.sha256 };
  }
  return { files, fingerprint: fingerprintOf(files), read: readCount, reused };
}
