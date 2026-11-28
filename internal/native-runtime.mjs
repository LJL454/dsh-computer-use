import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const prepared = new Map();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fileIdentity = path => {
  try { const s = statSync(path); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; }
  catch { return ''; }
};

/** Install native runtime bytes into the normal per-user application cache.
 * Workspace executables can inherit Low integrity from a sandbox-owned folder.
 * Such processes cannot write ordinary screenshots or control Medium windows.
 * This changes neither ACLs nor process tokens, and does not request elevation.
 */
export function prepareNativeExecutable(source, { cacheRoot } = {}) {
  if (process.platform !== 'win32') return source;
  const configPath = source + '.config';
  const configExists = existsSync(configPath);
  const sourceStat = statSync(source);
  const configStat = configExists ? statSync(configPath) : null;
  const key = [source, cacheRoot, sourceStat.size, sourceStat.mtimeMs, configStat?.size, configStat?.mtimeMs].join('|');
  const cached = prepared.get(key);
  if (cached && existsSync(cached.path)) {
    const executableIdentity = fileIdentity(cached.path);
    const configIdentity = fileIdentity(cached.path + '.config');
    if (executableIdentity === cached.executableIdentity && configIdentity === cached.configIdentity) return cached.path;
    if (digest(readFileSync(cached.path)) !== cached.hash ||
        (cached.configHash && (!existsSync(cached.path + '.config') || digest(readFileSync(cached.path + '.config')) !== cached.configHash))) {
      throw new Error(`[NATIVE_CACHE_MISMATCH] Cached executable does not match the installed package: ${cached.path}`);
    }
    cached.executableIdentity = executableIdentity;
    cached.configIdentity = configIdentity;
    return cached.path;
  }
  const bytes = readFileSync(source);
  const config = configExists ? readFileSync(configPath) : null;
  const identity = createHash('sha256').update(bytes).update(config ?? Buffer.alloc(0)).digest('hex');
  const root = cacheRoot ?? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'dsh-computer-use', 'native');
  const dir = join(root, identity);
  mkdirSync(dir, { recursive: true });
  const executable = join(dir, basename(source));
  for (const [target, content] of [[executable, bytes], ...(config ? [[executable + '.config', config]] : [])]) {
    if (!existsSync(target)) {
      const temp = target + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
      try {
        // Write fresh bytes. CopyFile can carry source security attributes.
        writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
        try { renameSync(temp, target); }
        catch (error) { if (!existsSync(target)) throw error; }
      } finally { rmSync(temp, { force: true }); }
    }
    if (digest(readFileSync(target)) !== digest(content)) {
      throw new Error(`[NATIVE_CACHE_MISMATCH] Cached executable does not match the installed package: ${target}`);
    }
  }
  prepared.set(key, { path: executable, hash: digest(bytes), configHash: config && digest(config),
    executableIdentity: fileIdentity(executable), configIdentity: fileIdentity(executable + '.config') });
  return executable;
}
