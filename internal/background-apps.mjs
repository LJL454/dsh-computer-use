import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import net from 'node:net';
import { basename, extname, isAbsolute, join } from 'node:path';

// Installed application identities accepted by the child-session adapter.
export const backgroundApps = new Map([
  ['idle', { title: 'IDLE', process: 'python', interactive: false, extension: '.txt' }],
  ['paint', { title: '画图', process: 'mspaint', interactive: true, extension: '.png' }],
  ['notepad', { title: '记事本', process: 'notepad', interactive: true, extension: '.txt' }],
]);

const BILIBILI_DEFAULT_HELP_PORT = 22331;

function isBilibiliProfile(profile) {
  return Boolean(profile?.independentProfile &&
    /(?:哔哩哔哩|bilibili)/i.test([profile.process, profile.title, profile.image].filter(Boolean).join(' ')));
}

async function readRuntimeLocalServer(runtimePath) {
  try {
    const [info, raw] = await Promise.all([stat(runtimePath), readFile(runtimePath, 'utf8')]);
    const parsed = JSON.parse(raw);
    const value = typeof parsed?.localServer === 'string' ? parsed.localServer.trim() : '';
    if (!value) return { port: null, mtimeMs: info.mtimeMs };
    const port = Number(new URL(value).port);
    return { port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null, mtimeMs: info.mtimeMs };
  } catch {
    return { port: null, mtimeMs: 0 };
  }
}

function probeTcpHost(port, host, timeoutMs = 180) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    const socket = net.connect({ port, host });
    const timer = setTimeout(() => { socket.destroy(); done(false); }, timeoutMs);
    timer.unref?.();
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); done(true); });
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); done(false); });
  });
}

async function isLoopbackPortListening(port) {
  const [v4, v6] = await Promise.all([probeTcpHost(port, '127.0.0.1'), probeTcpHost(port, '::1')]);
  return v4 || v6;
}

function bindPlaceholder(port, host) {
  return new Promise(resolve => {
    // Reject probes with ECONNRESET so a main-desktop launch never mistakes the holder for a live instance.
    const server = net.createServer(socket => socket.destroy());
    server.once('error', () => resolve(null));
    server.listen({ port, host }, () => {
      server.unref();
      resolve(server);
    });
  });
}

/**
 * Prevents a child-session Bilibili instance from claiming the main desktop's single-instance
 * HTTP port (22331, plus any port persisted in %APPDATA%\bilibili\.runtime). While those ports
 * are held during startup, background Bilibili automatically falls back to 22332+, leaving
 * 22331 free so the user can open Bilibili on the main desktop simultaneously (dual-open).
 */
export async function reserveBilibiliPorts(profile, { appData = process.env.APPDATA, localAppData = process.env.LOCALAPPDATA } = {}) {
  if (process.platform !== 'win32' || !isBilibiliProfile(profile)) return null;
  const candidates = new Set([BILIBILI_DEFAULT_HELP_PORT]);
  if (appData) {
    const mainRuntime = await readRuntimeLocalServer(join(appData, 'bilibili', '.runtime'));
    if (mainRuntime.port) candidates.add(mainRuntime.port);
  }
  const reservedPorts = new Set();
  const servers = [];
  for (const port of candidates) {
    if (await isLoopbackPortListening(port)) continue;
    const bound = [];
    for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) {
      const srv = await bindPlaceholder(port, host);
      if (srv) bound.push(srv);
    }
    if (bound.length > 0) {
      reservedPorts.add(port);
      servers.push(...bound);
    }
  }
  let released = false;
  let pollTimer = null;
  let deadlineTimer = null;
  function release() {
    if (released) return;
    released = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
    for (const srv of servers.splice(0)) {
      try { srv.close(); } catch { /* ignore */ }
    }
  }
  function watchUntilBound({ startedAt = Date.now(), profileMode = 'persistent' } = {}) {
    if (released || servers.length === 0) return;
    const maxHoldMs = profileMode === 'temporary' ? 12_000 : 22_000;
    deadlineTimer = setTimeout(release, maxHoldMs);
    deadlineTimer.unref?.();
    if (profileMode === 'temporary' || !localAppData) return;
    const bgRuntimePath = join(localAppData, 'DSH', 'BackgroundApps', 'bilibili', 'profile', '.runtime');
    let checking = false;
    pollTimer = setInterval(async () => {
      if (released || checking) return;
      checking = true;
      try {
        const info = await readRuntimeLocalServer(bgRuntimePath);
        if (info.port && !reservedPorts.has(info.port) && info.mtimeMs >= startedAt - 500) {
          release();
        }
      } finally {
        checking = false;
      }
    }, 250);
    pollTimer.unref?.();
  }
  return { reservedPorts, watchUntilBound, release };
}

export async function resolveWin32App({ exe, name, signal }) {
  const requested = /^(?:b站|bilibili(?:pc)?)$/iu.test(name) ? '哔哩哔哩' : name;
  if (process.platform !== 'win32' || !requested || requested.length > 1024 || requested.includes('\0')) return null;
  const result = await new Promise(resolve => {
    execFile(exe, ['--resolve-win32', requested], { windowsHide:true, timeout:5000, signal, maxBuffer:16384 },
      (error, stdout) => {
        if (error) return resolve(null);
        try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
      });
  });
  if (!result?.ok || signal?.aborted) return null;
  const target = await realpath(result.exe).catch(() => null);
  if (!target || !isAbsolute(target) || target[1] !== ':' || extname(target).toLowerCase() !== '.exe') return null;
  return { title:result.title, process:basename(target, extname(target)), image:target,
    interactive:true, alreadyRunning:result.alreadyRunning === true, independentProfile:result.independentProfile === true };
}
