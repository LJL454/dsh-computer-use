import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { childSessionError } from './child-session-readiness.mjs';

const failure = (reason, code = 'ENV_UNSUPPORTED') => ({ ok: false, code, reason });
const signInWaitMs = 5 * 60_000;
// The host deadline also covers silent provisioning, cleanup, and the application launch.
export const APP_OPEN_TIMEOUT_MS = 110_000 + signInWaitMs;

function openWindowsSignIn() {
  const exe = fileURLToPath(new URL('../native/child-session-connector/build/ChildSessionSignIn.exe', import.meta.url));
  return spawn(exe, ['--task'], { shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
}

/** Holds the native connector open for the lifetime of an app environment (or pooled across tasks when keepAlive is enabled). */
export function createChildSessionProvisioner({
  launch,
  signalStop,
  inspect,
  launchSignIn = openWindowsSignIn,
  keepAlive = true,
  cleanupSettleMs = 400,
  cleanupPollMs = 350,
  cleanupMaxChecks = 24,
}) {
  // Once silent local RDP fails with credential/timeout on this host (e.g. Windows Hello),
  // go straight to interactive sign-in on subsequent app opens instead of burning 25s +
  // creating a doomed pre-logon session every time.
  let preferInteractiveSignIn = false;
  let warm = null;
  let disposed = false;

  async function waitNoLingeringChild(baselineOther, { settle = true } = {}) {
    if (typeof inspect !== 'function') return false;
    if (settle && cleanupSettleMs > 0) await delay(cleanupSettleMs);
    const checks = Math.max(1, cleanupMaxChecks);
    for (let attempt = 0; attempt < checks; attempt++) {
      const facts = await inspect().catch(() => null);
      const hasNewSession = Array.isArray(facts?.otherSessionIds) &&
        facts.otherSessionIds.some(id => !baselineOther.has(id));
      if (facts && facts.ok === false && facts.probeFailed !== true && !hasNewSession) return true;
      if (attempt < checks - 1 && cleanupPollMs > 0) await delay(cleanupPollMs);
    }
    return false;
  }

  async function dropWarm() {
    const rec = warm;
    if (!rec) return;
    warm = null;
    await rec.destroy();
  }

  function makeHandle(rec, reused) {
    let released = false;
    return {
      ok: true,
      parent: rec.parent,
      child: rec.child,
      owned: rec.owned,
      ...(reused ? { reused: true } : {}),
      async close({ destroy = false } = {}) {
        if (released) return;
        released = true;
        if (warm === rec) rec.inUse = false;
        if (!keepAlive || disposed || destroy || !rec.isAlive()) {
          if (warm === rec) warm = null;
          await rec.destroy();
        }
      },
    };
  }

  async function connect(signal, interactive, baselineOther = new Set()) {
    if (signal?.aborted) return failure('任务已取消');
    const key = randomUUID().replaceAll('-', '');
    let proc;
    try { proc = interactive ? launchSignIn() : launch(key); } catch (error) { return failure(error.message); }
    let ready;
    let exit;
    let diagnostic = '';
    const cleanupErrors = [];
    const exited = new Promise(resolve => {
      const finish = code => { exit = code; resolve(code); };
      proc.once('close', finish);
      proc.once('error', error => { diagnostic = error.message; finish(-1); });
    });
    const announced = new Promise(resolve => { ready = resolve; });
    const lines = createInterface({ input: proc.stdout });
    lines.on('line', line => {
      if (line.startsWith('error ')) {
        diagnostic = line.slice(6);
        ready(null);
      }
      if (line.startsWith('cleanup-error ')) {
        const message = line.slice(14).trim();
        if (message) cleanupErrors.push(message);
      }
      const match = /^ready ([1-9]\d*) ([1-9]\d*) (owned|borrowed)$/.exec(line);
      if (match) ready({ parent: Number(match[1]), child: Number(match[2]), owned: match[3] === 'owned' });
    });
    proc.stdin.on('error', () => {});
    const isVerifiableLogoffCleanup = errors =>
      errors.length > 0 && errors.every(msg =>
        /^WTS_LOGOFF\b/.test(msg) || (interactive && !/^WTS_RESTORE_SWITCH\b/.test(msg)));
    let closing;
    const close = () => closing ??= (async () => {
      if (exit === undefined) proc.stdin.end('stop\n', () => proc.stdin.destroy());
      if (!interactive && signalStop) {
        for (let attempt = 0; attempt < 4 && exit === undefined; attempt++) {
          if (await signalStop(key)) break;
          await Promise.race([exited, delay(100)]);
        }
      }
      let timer;
      try {
        await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 16000); })]);
      } finally {
        clearTimeout(timer);
      }
      if (exit === undefined) {
        try { proc.kill(); } catch { /* already gone */ }
        await Promise.race([exited, delay(1500)]);
        throw new Error(interactive ? '等待 Windows 登录进程退出超时，已强制终止' : '等待子会话清理超时，已强制终止启动器');
      }
      if (cleanupErrors.length) {
        const lastError = cleanupErrors[cleanupErrors.length - 1];
        if (!isVerifiableLogoffCleanup(cleanupErrors) || !(await waitNoLingeringChild(baselineOther))) {
          throw new Error(lastError);
        }
      }
      if (exit && !diagnostic) throw new Error('子会话启动器异常退出，未确认清理完成');
    })();
    const onAbort = () => ready(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ready(null); }, interactive ? signInWaitMs : 33000);
    try {
      const announcedFacts = await Promise.race([announced, exited.then(() => null)]);
      if (announcedFacts && !signal?.aborted && exit === undefined) {
        const facts = await inspect();
        if (facts.ok && facts.parent === announcedFacts.parent && facts.child === announcedFacts.child &&
            facts.parent !== facts.child && !signal?.aborted && exit === undefined) {
          if (disposed) {
            await close().catch(() => {});
            return failure('插件正在卸载');
          }
          if (keepAlive && announcedFacts.owned) {
            const rec = {
              parent: announcedFacts.parent,
              child: announcedFacts.child,
              owned: true,
              inUse: true,
              isAlive: () => exit === undefined,
              destroy: close,
            };
            warm = rec;
            void exited.then(() => {
              if (warm === rec && !rec.inUse) warm = null;
            });
            return makeHandle(rec, false);
          }
          return { ok: true, ...announcedFacts, close };
        }
        diagnostic ||= facts.reason || '启动器返回的 Windows 会话未通过独立核对';
      }
      await close();
      if (signal?.aborted) return failure('任务已取消', 'ENV_CANCELLED');
      if (interactive && timedOut) return failure('等待 Windows 登录超时', 'ENV_SIGN_IN_TIMEOUT');
      if (diagnostic === 'WTS_SIGN_IN_CANCELLED') return failure(diagnostic, 'ENV_CANCELLED');
      return failure(diagnostic || (timedOut ? 'WTS_LOCAL_CONNECTION_TIMEOUT' : '没有建立可验证的 Windows 子会话'));
    } catch (error) {
      try { await close(); } catch (cleanup) { return failure(cleanup.message); }
      return failure(error.message);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  async function start({ signal, allowSignIn = true } = {}) {
    if (disposed) return failure('插件正在卸载');
    if (signal?.aborted) return failure('任务已取消', 'ENV_CANCELLED');
    if (warm) {
      if (warm.inUse) return failure('后台子会话正在被另一个任务使用', 'ENV_BUSY');
      if (!warm.isAlive()) {
        await dropWarm().catch(() => {});
      } else {
        const candidate = warm;
        candidate.inUse = true;
        const facts = typeof inspect === 'function' ? await inspect().catch(() => null) : null;
        if (signal?.aborted) {
          if (warm === candidate) candidate.inUse = false;
          return failure('任务已取消', 'ENV_CANCELLED');
        }
        if (facts?.ok && facts.parent === candidate.parent && facts.child === candidate.child &&
            facts.parent !== facts.child && candidate.isAlive() && !disposed) {
          return makeHandle(candidate, true);
        }
        if (warm === candidate) candidate.inUse = false;
        await dropWarm().catch(() => {});
      }
    }
    const before = typeof inspect === 'function' ? await inspect().catch(() => null) : null;
    if (signal?.aborted) return failure('任务已取消', 'ENV_CANCELLED');
    const baselineOther = new Set(Array.isArray(before?.otherSessionIds) ? before.otherSessionIds : []);
    if (preferInteractiveSignIn) {
      if (!allowSignIn) return failure('WTS_LOCAL_CONNECTION_TIMEOUT');
      return connect(signal, true, baselineOther);
    }
    const first = await connect(signal, false, baselineOther);
    if (first.ok || signal?.aborted) return first;
    if (!/\bWTS_LOCAL_(CONNECTION_TIMEOUT|LOGON_FAILED)\b/.test(first.reason)) return first;
    preferInteractiveSignIn = true;
    if (!allowSignIn) return first;
    // Ensure LSM has completely purged any disconnecting pre-logon session before launching
    // ChildSessionSignIn.exe; otherwise ChildSessionSignIn captures prior=<oldId> (State>=0)
    // and aborts with WTS_CHILD_ID_CHANGED + mstscax Disconnect deadlock once the user signs in.
    if (typeof inspect === 'function' && !(await waitNoLingeringChild(baselineOther, { settle: false }))) {
      return failure('等待旧子会话完全退出超时，请稍后重试');
    }
    if (signal?.aborted) return failure('任务已取消', 'ENV_CANCELLED');
    return connect(signal, true, baselineOther);
  }
  async function dispose() {
    disposed = true;
    await dropWarm();
  }
  return {
    async start(options) {
      const result = await start(options);
      return result.ok ? result : { ...result, reason: childSessionError(result.reason) };
    },
    dispose, hasWarmSession: () => Boolean(warm && warm.isAlive()),
  };
}
