import { createHash, randomUUID } from 'node:crypto';
import { link, realpath, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { backgroundApps, reserveBilibiliPorts } from './background-apps.mjs';
import { createHumanCurve, cursorTrack } from './mouse-trajectory.mjs';

const refused = (code, reason, more = {}) => ({ ok: false, code, reason, actionSent: false, ...more });
const elapsedMs = start => Math.round(performance.now() - start);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

const OBSERVE_JPEG_QUALITY = 90;
const MANUAL_JPEG_QUALITY = 84;
const FALLBACK_JPEG_QUALITY = 72;
const GUEST_CAPTURE_MAX_BYTES = 740_000;
const VIEW_FRAME_MAX_AGE_MS = 15_000;
const WARM_PROBE_INTERVAL_MS = 3500;

const POINT_ACTIONS = new Set(['move', 'click', 'drag', 'scroll']);

const KEY_ALIASES = new Map([
  ['control', 'ctrl'],
  ['return', 'enter'],
  ['cr', 'enter'],
  ['\n', 'enter'],
  ['\r', 'enter'],
  ['escape', 'esc'],
  [' ', 'space'],
  ['spacebar', 'space'],
  ['arrowup', 'up'],
  ['arrowdown', 'down'],
  ['arrowleft', 'left'],
  ['arrowright', 'right'],
  ['cmd', 'win'],
  ['command', 'win'],
  ['super', 'win'],
  ['option', 'alt'],
  ['bs', 'backspace'],
  ['page_up', 'pageup'],
  ['page_down', 'pagedown'],
  ['caps_lock', 'capslock'],
  ['num_lock', 'numlock'],
  ['scroll_lock', 'scrolllock'],
  ['print_screen', 'printscreen'],
  ['-', 'minus'],
  ['=', 'equal'],
  [',', 'comma'],
  ['.', 'period'],
  ['/', 'slash'],
  ['\\', 'backslash'],
  [';', 'semicolon'],
  ["'", 'quote'],
  ['[', 'bracketleft'],
  [']', 'bracketright'],
  ['`', 'grave'],
]);

function normalizeKeySpec(raw) {
  const parts = Array.isArray(raw)
    ? raw.map(v => String(v ?? ''))
    : typeof raw === 'string'
      ? (raw === '+' ? ['plus'] : raw.replace(/\+\+$/, '+plus').split('+'))
      : [];
  const normalized = [];
  for (const part of parts) {
    if (part === ' ') { normalized.push('space'); continue; }
    const trimmed = part.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    normalized.push(KEY_ALIASES.get(lower) ?? lower);
  }
  return normalized.join('+');
}

function parseWaitMs(step) {
  const rawMs = step.durationMs ?? step.duration_ms ?? step.ms;
  if (rawMs !== undefined && rawMs !== null && rawMs !== '') {
    const n = Number(rawMs);
    return Number.isFinite(n) && n >= 0 ? Math.min(30_000, Math.round(n)) : null;
  }
  if (step.seconds !== undefined && step.seconds !== null && step.seconds !== '') {
    const n = Number(step.seconds);
    return Number.isFinite(n) && n >= 0 ? Math.min(30_000, Math.round(n * 1000)) : null;
  }
  return null;
}

export function createIdleSessions({ bridge, exe, sessions, guestDelivery, viewer, probe, warmProbe, active, policy,
  provision, resolveApp, reportStartup, onCleanupError, appStream, useSidebar, mousePreferences }) {
  let current;
  function valid(rec) {
    return rec && current === rec && !rec.stopping && active(rec.ownerSession, rec.generation);
  }
  function stopWarmProbe(rec) {
    if (rec?.warmTimer) {
      clearInterval(rec.warmTimer);
      rec.warmTimer = null;
    }
  }
  function warmNow(rec) {
    if (!valid(rec) || rec.warming) return;
    rec.warming = true;
    const runner = typeof warmProbe === 'function' ? warmProbe : probe;
    void Promise.resolve().then(() => runner(rec.app)).then(facts => {
      rec.viewHealthAt = facts.ok && facts.parent === rec.parent && facts.child === rec.child ? Date.now() : 0;
    }).catch(() => { rec.viewHealthAt = 0; }).finally(() => {
      rec.warming = false;
      if (rec.sidebar && valid(rec)) appStream.syncViewer?.(rec.ownerSession);
    });
  }
  function syncWarmProbe(rec, visible) {
    stopWarmProbe(rec);
    if (!visible || !valid(rec)) return;
    warmNow(rec);
    rec.warmTimer = setInterval(() => {
      if (!valid(rec)) {
        stopWarmProbe(rec);
        return;
      }
      warmNow(rec);
    }, WARM_PROBE_INTERVAL_MS);
    rec.warmTimer.unref?.();
  }
  function owns(id) { return !!id && current?.environmentId === id; }
  async function tearDown(rec) {
    if (!rec) return;
    if (rec.cleanup) return rec.cleanup;
    rec.stopping = true;
    stopWarmProbe(rec);
    rec.portGuard?.release?.();
    rec.startup.abort();
    rec.cleanup = (async () => {
      try {
        if (rec.environmentId) {
          if (rec.sidebar) appStream.notifyLifecycle(rec.ownerSession);
          else viewer.close(rec.ownerSession, rec.environmentId);
          sessions.close({ ownerSession: rec.ownerSession, environmentId: rec.environmentId, unsaved: false });
        }
        if (rec.sidebar || rec.guardAttempted)
          await Promise.resolve(appStream.stopViewer?.(rec.ownerSession)).catch(() => {});
        await Promise.resolve(rec.opening).catch(() => {});
        if (rec.connectionId) {
          bridge.dropQueued?.({ connectionId: rec.connectionId });
          try {
            if (rec.profileMode === 'persistent' && !rec.closeAsked) {
              await bridge.request({ connectionId: rec.connectionId, method: 'close', params: { ending: true }, timeoutMs: 2000, priority: 'high' }).catch(() => {});
            }
          } finally {
            await bridge.close({ connectionId: rec.connectionId, reason: 'app session ended' }).catch(() => {});
          }
        }
      } finally {
        try {
          const provisioned = await Promise.resolve(rec.provisioning).catch(() => null);
          if (provisioned?.ok) await provisioned.close({ destroy: rec.discardProvisioned === true });
        } catch (error) {
          onCleanupError?.(error);
        } finally {
          if (current === rec) current = null;
          if (rec.sidebar) appStream.notifyLifecycle(rec.ownerSession);
        }
      }
    })();
    return rec.cleanup;
  }
  async function stop(ownerSession, taskId, { respectManual = false } = {}) {
    if (!current) return;
    if (ownerSession && current.ownerSession !== ownerSession) return;
    if (taskId !== undefined && current.taskId !== taskId && current.taskId !== 'task') return;
    if (respectManual && current.inputOwner === 'manual') return;
    await tearDown(current);
  }
  async function request(rec, method, params = {}, signal, options = {}) {
    if (!valid(rec) || signal?.aborted) return refused('ENV_STALE_GENERATION', '任务已停止或模式已切换');
    const ret = await bridge.request({
      connectionId: rec.connectionId,
      method,
      params,
      signal,
      ...(options.priority ? { priority: options.priority } : {}),
      timeoutMs: method === 'open' && rec.app === 'win32' ? 27000 : 6000,
    });
    if (!valid(rec)) return refused('ENV_STALE_GENERATION', '请求期间环境失效', { actionSent: ret.actionSent === true });
    return ret;
  }
  async function readCursor(rec, signal) {
    const result = await request(rec, 'ping', {}, signal, { priority: 'high' });
    const point = result.result?.cursor;
    return result.ok && Number.isInteger(point?.x) && Number.isInteger(point?.y) ? point : null;
  }
  async function available(app) {
    const facts = await probe(app);
    return facts.ok ? facts : refused('ENV_UNSUPPORTED', facts.reason);
  }
  async function open(input) {
    if (current) return refused('ENV_BUSY', '已有一个后台应用任务正在打开或运行');
    const requested = String(input.args?.app ?? '').trim();
    const builtin = requested.toLowerCase();
    const signal = input.exec?.signal;
    const begin = performance.now();
    const profile = backgroundApps.get(builtin) ?? await resolveApp?.(requested, signal);
    const startup = { resolveMs:elapsedMs(begin) };
    let phaseStarted = performance.now();
    let phase = 'policy';
    const advance = next => {
      startup[phase + 'Ms'] = elapsedMs(phaseStarted);
      phase = next;
      phaseStarted = performance.now();
    };
    const app = backgroundApps.has(builtin) ? builtin : 'win32';
    if (!profile) return refused('ENV_UNSUPPORTED', '找不到唯一的本地应用。请提供开始菜单里的准确名称或已安装 .exe 的绝对路径。');
    if (signal?.aborted) return refused('ENV_STALE_GENERATION', '打开前任务已取消');
    const profileMode = input.args?.profile === 'temporary' ? 'temporary' : 'persistent';
    if (app === 'win32' && profileMode === 'temporary' && !profile.independentProfile)
      return refused('ENV_UNSUPPORTED', '此应用使用自身资料目录，尚无已验证的临时资料配置。');
    if (profile.alreadyRunning && !profile.independentProfile) {
      return refused('ENV_APP_IN_USE', '同名客户端已有运行实例，无法安全启动独立实例。', { foregroundCandidate: true });
    }
    if (current) return refused('ENV_BUSY', '已有一个后台应用任务正在打开或运行');
    const rec = { app, profile, ownerSession: input.ownerSession, generation: input.generation, taskId: input.taskId, inputOwner: 'agent', startup: new AbortController() };
    current = rec;
    let opened = false;
    let detail;
    try {
      await policy(input.exec, 'launch', app, profile);
      await policy(input.exec, 'read', app, profile);
      if (!valid(rec) || input.exec?.signal?.aborted) return refused('ENV_STALE_GENERATION', '打开前任务已取消');
      const signal = input.exec?.signal ? AbortSignal.any([input.exec.signal, rec.startup.signal]) : rec.startup.signal;
      advance('wts');
      rec.provisioning = typeof provision === 'function' ? provision({ app, signal, ownerSession: input.ownerSession }) : undefined;
      const facts = await (rec.provisioning || available(app));
      if (!facts.ok) {
        detail = facts.reason;
        return facts.code === 'ENV_UNSUPPORTED' ? { ...facts, foregroundCandidate: true } : facts;
      }
      if (!valid(rec) || input.exec?.signal?.aborted) return refused('ENV_STALE_GENERATION', '打开前任务已取消');
      rec.child = facts.child; rec.parent = facts.parent;
      advance('handshake');
      rec.opening = bridge.connect({ exe, backend: 'child-session', expectedSessionId: rec.child,
        hostSessionId: rec.parent, args: ['--attach-' + app, String(rec.child), randomUUID().replaceAll('-', '')],
        helloTimeoutMs: 22000 }).then(handshake => {
        if (handshake.ok) rec.connectionId = handshake.connectionId;
        return handshake;
      });
      const handshake = await rec.opening;
      if (!handshake.ok) {
        if (facts.reused) rec.discardProvisioned = true;
        detail = handshake.reason;
        return refused(handshake.code, handshake.reason);
      }
      advance('window');
      const openStartedAt = Date.now();
      rec.portGuard = await reserveBilibiliPorts(profile);
      const launched = await request(rec, 'open', profile.image ? {exe:profile.image,profileMode} : {}, input.exec?.signal);
      startup.guestLaunchMs = launched.result?.launchMs;
      startup.guestWindowMs = launched.result?.windowMs;
      if (!launched.ok || launched.result?.app !== app || !(launched.result.pid > 0)) {
        detail = launched.reason || '来宾没有返回已验证的应用窗口';
        return refused('IDLE_OPEN_FAILED', detail);
      }
      rec.pid = launched.result.pid;
      rec.profileMode = launched.result.profileMode;
      rec.portGuard?.watchUntilBound({ startedAt: openStartedAt, profileMode: launched.result.profileMode });
      advance('firstFrame');
      if (appStream?.armGuard) {
        rec.guardAttempted = true;
        const guarded = await appStream.armGuard(rec.ownerSession, { childSessionId: rec.child, pid: rec.pid, process: profile.process });
        if (!valid(rec) || signal.aborted) return refused('ENV_STALE_GENERATION', '打开前任务已取消');
        if (!guarded) {
          detail = '后台应用窗口守卫未能启动，请重试或切换到主桌面模式';
          return refused('GUEST_APP_GUARD_UNAVAILABLE', detail);
        }
      }
      rec.recovery = launched.result.recoveryPath ?? launched.result.savePath;
      const firstCaptureParams = profile.interactive
        ? { quality: OBSERVE_JPEG_QUALITY, maxBytes: GUEST_CAPTURE_MAX_BYTES }
        : {};
      // Refresh the existing parent/child facts while IDLE renders its first frame.
      // Starting the child and the editor can outlast the parent probe's cache.
      let [sample, ready] = await Promise.all([
        request(rec, 'capture', firstCaptureParams, signal),
        app === 'idle' ? admission(rec, signal) : null,
      ]);
      if (ready && !ready.ok) {
        detail = ready.reason;
        return ready;
      }
      if (!sample.ok && sample.remoteCode === 'GUEST_CAPTURE_TOO_LARGE' && profile.interactive) {
        const fallbackQ = Number.isInteger(sample.detail?.suggestedQuality)
          ? Math.max(45, Math.min(OBSERVE_JPEG_QUALITY - 6, sample.detail.suggestedQuality))
          : FALLBACK_JPEG_QUALITY;
        sample = await request(rec, 'capture', { quality: fallbackQ, maxBytes: GUEST_CAPTURE_MAX_BYTES }, input.exec?.signal);
      }
      const firstBytes = sample.ok ? decodeFrame(sample.result) : null;
      if (!firstBytes) {
        detail = sample.reason ?? '来宾返回的首帧无效';
        return refused('IDLE_CAPTURE_FAILED', detail);
      }
      if (sample.result.width > 0 && sample.result.height > 0 &&
          (!profile.interactive || (Number.isInteger(sample.result.virtualScreen?.x) && Number.isInteger(sample.result.virtualScreen?.y)))) {
        rec.viewFrame = {
          bytes: firstBytes,
          width: sample.result.width,
          height: sample.result.height,
          x: sample.result.virtualScreen?.x ?? 0,
          y: sample.result.virtualScreen?.y ?? 0,
          at: Date.now(),
        };
      }
      startup.guestFirstFrameMs = sample.result.captureMs;
      const bound = sessions.open({ ...input, host: {
        identity: { sessionId: rec.child, parentSession: rec.parent, connectionId: rec.connectionId, wtsConfirmed: true },
        attestation: { verified: true, capabilities: { read: true, capture: true, write: true, file: !!profile.extension, clipboard: false } },
      } });
      if (!bound.ok) return bound;
      rec.environmentId = bound.environmentId;
      rec.viewHealthAt = Date.now();
      advance('viewer');
      rec.sidebar = Boolean(appStream && useSidebar?.());
      const shown = rec.sidebar || await viewer.open({ sessionId: rec.ownerSession, environmentId: rec.environmentId,
        title: '后台应用 · ' + profile.title,
        onUserClose: () => tearDown(rec).catch(error => onCleanupError?.(error)),
        ...(profile.interactive ? {
          control: event => manual(rec, event),
          onVisibilityChange: visible => syncWarmProbe(rec, visible),
        } : {}),
      });
      if (!shown || !valid(rec)) return refused('IDLE_VIEWER_UNAVAILABLE', '任务栏查看器未就绪或任务已取消');
      opened = true;
      if (rec.sidebar) appStream.notifyLifecycle(rec.ownerSession);
      startup[phase + 'Ms'] = elapsedMs(phaseStarted);
      startup.totalMs = elapsedMs(begin);
      rec.startupTimings = startup;
      return { ...bound, verified: true, result: { ...launched.result, parentSessionId:rec.parent, childSessionId:rec.child,
        startup, viewer:rec.sidebar ? 'sidebar' : 'external', title:profile.title, process:profile.process,
        ...(profile.image ? {executable:profile.image} : {}), ...(rec.recovery ? {recoveryPath:rec.recovery} : {}) } };
    } finally {
      if (!opened) startup[phase + 'Ms'] = elapsedMs(phaseStarted);
      reportStartup?.({ app:profile.title, stage:opened ? 'ready' : phase, detail, ...startup });
      if (!opened) {
        try { await tearDown(rec); }
        catch (error) { onCleanupError?.(error); }
      }
    }
  }
  async function admission(rec, signal) {
    if (!valid(rec) || signal?.aborted) return refused('ENV_STALE_GENERATION', '任务已停止');
    const facts = await probe(rec.app);
    return facts.ok && facts.parent === rec.parent && facts.child === rec.child && valid(rec) && !signal?.aborted
      ? { ok: true } : refused('ENV_DISCONNECTED', facts.reason || '父或子会话状态已改变');
  }
  function decodeFrame(frame, { verifyHash = true } = {}) {
    if (typeof frame?.dataBase64 !== 'string' || frame.dataBase64.length > 5_600_000) return null;
    const data = Buffer.from(frame.dataBase64, 'base64');
    return data.length >= 4 && data.length === frame.bytes && data.readUInt16BE() === 0xffd8 &&
      data.readUInt16BE(data.length - 2) === 0xffd9 && (!verifyHash || hash(data) === frame.sha256) ? data : null;
  }
  async function appFrame(rec, quality = OBSERVE_JPEG_QUALITY, signal, priority) {
    const params = rec.profile.interactive ? { quality, maxBytes: GUEST_CAPTURE_MAX_BYTES }
      : rec.app === 'idle' && priority === 'low' ? { preview: true } : {};
    let reply = await request(rec, 'capture', params, signal, { priority });
    if (!reply.ok && reply.remoteCode === 'GUEST_CAPTURE_TOO_LARGE' && valid(rec) && !signal?.aborted) {
      const retryQuality = Number.isInteger(reply.detail?.suggestedQuality)
        ? Math.max(45, Math.min(quality - 6, reply.detail.suggestedQuality))
        : Math.max(55, Math.min(FALLBACK_JPEG_QUALITY, quality - 14));
      if (priority === 'low' && rec.agentWork) return null;
      reply = await request(rec, 'capture', { quality: retryQuality, maxBytes: GUEST_CAPTURE_MAX_BYTES }, signal, { priority });
    }
    const bytes = reply.ok && decodeFrame(reply.result, { verifyHash: priority !== 'low' });
    if (!bytes) return null;
    const { width, height, virtualScreen } = reply.result;
    if (!(width > 0 && height > 0) ||
        (rec.profile.interactive && (!Number.isInteger(virtualScreen?.x) || !Number.isInteger(virtualScreen?.y)))) return null;
    return {
      bytes,
      width,
      height,
      desktopWidth: virtualScreen?.width > 0 ? virtualScreen.width : width,
      desktopHeight: virtualScreen?.height > 0 ? virtualScreen.height : height,
      x: virtualScreen?.x ?? 0,
      y: virtualScreen?.y ?? 0,
    };
  }
  async function watch(input) {
    const rec = current;
    if (!owns(input.environmentId) || rec.ownerSession !== input.sessionId || !(await admission(rec, input.exec?.signal)).ok) return null;
    const controlRevision = rec.controlRevision;
    rec.agentWork = (rec.agentWork ?? 0) + 1;
    let frame;
    try {
      const guardReady = !rec.guardAttempted || rec.inputOwner !== 'agent' || await appStream.sweepGuard(rec.ownerSession);
      if (guardReady && rec.sidebar && typeof appStream?.captureSnapshot === 'function') {
        const snap = await appStream.captureSnapshot(rec.ownerSession, OBSERVE_JPEG_QUALITY);
        if (snap?.bytes?.length >= 4 && snap.bytes.readUInt16BE() === 0xffd8 && snap.width > 0 && snap.height > 0) {
          frame = {
            bytes: snap.bytes,
            width: snap.width,
            height: snap.height,
            desktopWidth: snap.desktopWidth > 0 ? snap.desktopWidth : snap.width,
            desktopHeight: snap.desktopHeight > 0 ? snap.desktopHeight : snap.height,
            x: snap.x ?? 0,
            y: snap.y ?? 0,
          };
        }
      }
      if (!frame) frame = await appFrame(rec, OBSERVE_JPEG_QUALITY, input.exec?.signal);
    } finally {
      rec.agentWork--;
    }
    if (!frame) return null;
    rec.viewFrame = { ...frame, at: Date.now() };
    if (rec.sidebar) appStream.pushFrame(rec.ownerSession, frame);
    if (!rec.profile.interactive) return { ...frame, app: rec.app };
    if (rec.inputOwner !== 'agent' || controlRevision !== rec.controlRevision) {
      return { ...frame, app: rec.app, manual: rec.inputOwner !== 'agent' };
    }
    rec.agentFrame = { ...frame, bytes: undefined, id: randomUUID(), at: Date.now(), used: 0 };
    return { ...frame, app: rec.app, id: rec.agentFrame.id };
  }
  function setInputOwner(rec, owner) {
    rec.inputOwner = owner;
    appStream?.setGuardOwner?.(rec.ownerSession, owner);
  }
  async function manual(rec, event) {
    if (!valid(rec) || !rec.profile.interactive) return { ok: false };
    if (event.kind === 'takeover' || event.kind === 'return') {
      const next = event.kind === 'takeover' ? 'manual' : 'agent';
      if (rec.inputOwner === next) return { ok: true, manual: next === 'manual' };
      if (rec.inputOwner === 'transition') return { ok: false };
      setInputOwner(rec, 'transition');
      rec.controlRevision = (rec.controlRevision ?? 0) + 1;
      rec.agentFrame = null;
      if (rec.sidebar) appStream.notifyLifecycle(rec.ownerSession);
      bridge.dropQueued?.({ connectionId: rec.connectionId, methods: ['capture'] });
      const result = (await admission(rec)).ok
        ? await request(rec, event.kind, {}, undefined, { priority: 'high' })
        : { ok: false };
      // On an ambiguous acknowledgement keep both paths paused.
      if (result.ok && next === 'agent') rec.lastCursorPx = await readCursor(rec) ?? rec.lastCursorPx;
      if (!valid(rec)) return { ok: false };
      setInputOwner(rec, result.ok ? next : 'blocked');
      const point = rec.lastCursorPx;
      const pref = mousePreferences?.();
      return { ok: result.ok, manual: result.ok && next === 'manual',
        ...(result.ok && next === 'agent' && point && rec.viewFrame && pref?.backgroundVirtualCursor
          ? { cursor: cursorTrack('sync', undefined, point, { durationMs: 0, points: [point] }, rec.nativeBounds ?? rec.viewFrame) } : {}) };
    }
    // 热路径免阻塞：侧边栏人工接管高频输入优先复用后台异步健康戳（4.5s 内有效），避免每次移动都触发探针。
    const healthFresh = rec.viewHealthAt > 0 && (Date.now() - rec.viewHealthAt) < 4500;
    if (rec.inputOwner !== 'manual' || (!healthFresh && !(await admission(rec)).ok) || rec.inputOwner !== 'manual')
      return { ok: false };
    if (event.params?.action === 'pointerUp')
      return request(rec, 'manualStep', { action: 'pointerUp' }, undefined, { priority: 'high' });
    if (event.params?.action === 'key')
      return request(rec, 'manualStep', { action: 'key', key: event.params.key, keys: event.params.keys }, undefined, { priority: 'high' });
    if (event.params?.action === 'type') {
      const text = event.params.text;
      if (typeof text !== 'string' || !text || text.length > 65536 || text.includes('\0')) return { ok: false };
      let chunk = '';
      for (const character of text) {
        if (chunk.length + character.length > 256) {
          if (rec.inputOwner !== 'manual') return { ok: false };
          const result = await request(rec, 'manualStep', { action: 'type', text: chunk }, undefined, { priority: 'high' });
          if (!result.ok) return result;
          chunk = '';
        }
        chunk += character;
      }
      if (rec.inputOwner !== 'manual') return { ok: false };
      return request(rec, 'manualStep', { action: 'type', text: chunk }, undefined, { priority: 'high' });
    }
    const frame = rec.nativeBounds ?? rec.viewFrame;
    if (!frame || (!rec.nativeBounds && Date.now() - frame.at > VIEW_FRAME_MAX_AGE_MS)) return { ok: false };
    const toPixel = (x, y) => ({ x: frame.x + Math.round(x * (frame.width - 1) / 100000), y: frame.y + Math.round(y * (frame.height - 1) / 100000) });
    let params = event.params;
    if (['move', 'scroll', 'pointerDown', 'pointerMove'].includes(params?.action)) {
      if (![params.x, params.y].every(n => Number.isInteger(n) && n >= 0 && n <= 100000)) return { ok: false };
      params = { ...params, ...toPixel(params.x, params.y) };
    }
    if (event.points?.length) {
      const points = event.points.map(([x, y]) => toPixel(x, y));
      params = points.length === 1 ? { action: 'click', ...points[0], button: event.button } :
        { action: 'drag', from: points[0], to: points.at(-1), path: points, button: event.button };
    }
    if (!params || !['move', 'click', 'drag', 'scroll', 'pointerDown', 'pointerMove'].includes(params.action)) return { ok: false };
    const result = await request(rec, 'manualStep', params, undefined, { priority: 'high' });
    const point = params.to ?? params;
    if (result.ok && Number.isFinite(point.x) && Number.isFinite(point.y)) rec.lastCursorPx = { x: point.x, y: point.y };
    return result;
  }
  async function capture(input) {
    const rec = current;
    if (!owns(input.environmentId) || rec.ownerSession !== input.sessionId || input.signal?.aborted) return null;
    if (rec.inputOwner === 'transition') return null;
    if (!(await admission(rec, input.signal)).ok) return null;
    if (rec.inputOwner === 'transition' || input.signal?.aborted) return null;
    if (rec.profile.interactive) {
      const frame = await appFrame(rec, input.manual ? MANUAL_JPEG_QUALITY : OBSERVE_JPEG_QUALITY, input.signal);
      if (frame) rec.viewFrame = { ...frame, at: Date.now() };
      return frame?.bytes ?? null;
    }
    const result = await request(rec, 'capture', {}, input.signal);
    return result.ok ? decodeFrame(result.result) : null;
  }
  async function step(input) {
    const rec = current;
    if (!owns(input.environmentId) || rec.ownerSession !== input.sessionId) return refused('ENV_NOT_OWNER', '环境不属于此会话');
    if (rec.stepping) return refused('ENV_BUSY', '已有一批后台应用动作正在执行');
    rec.stepping = true;
    rec.agentWork = (rec.agentWork ?? 0) + 1;
    input = { ...input, controlRevision: rec.controlRevision };
    try {
      await policy(input.exec, 'write', rec.app, rec.profile);
      const permit = await admission(rec, input.signal);
      if (!permit.ok) return permit;
      if (!Array.isArray(input.steps)) return await runStep(rec, input.step ?? {}, input);
      if (!input.steps.length || input.steps.length > 16) return refused('GUEST_BAD_REQUEST', 'steps 需要 1 至 16 步');
      const results = [];
      let actionSent = false;
      let confirmed = true;
      for (const [index, step] of input.steps.entries()) {
        const outcome = await runStep(rec, step ?? {}, input);
        actionSent ||= outcome.actionSent === true;
        if (!outcome.ok) return {
          ...outcome,
          actionSent,
          result: {
            completed: results.length,
            failedAt: index,
            steps: results,
            ...(outcome.result !== undefined ? { failed: outcome.result } : {}),
          },
          outcomeConfirmed: confirmed && (outcome.outcomeConfirmed === true || outcome.actionSent !== true),
        };
        confirmed &&= outcome.outcomeConfirmed === true;
        results.push(outcome.result ?? { ok: true });
      }
      return { ok: true, actionSent, verified: confirmed, outcomeConfirmed: confirmed,
        result: { completed: results.length, failedAt: -1, steps: results } };
    } finally {
      rec.agentWork--;
      rec.stepping = false;
      if (rec.sidebar) appStream.notifyFrameDirty(rec.ownerSession);
    }
  }

  async function stepRequest(rec, params, signal, beforeSend) {
    const revision = rec.controlRevision;
    const dispatch = async () => {
      const issue = beforeSend && await beforeSend();
      if (issue) return issue;
      if (rec.inputOwner !== 'agent' || rec.controlRevision !== revision)
        return refused('GUEST_APP_CONTROL', '控制权已切换，请重新观察后继续');
      return request(rec, 'step', params, signal, { priority: 'high' });
    };
    let result = await dispatch();
    if (!result.ok && result.actionSent !== true && result.remoteCode === 'GUEST_PAINT_FOCUS' &&
        (rec.sidebar || rec.guardAttempted) && rec.pid > 0 && typeof appStream?.focusTaskWindow === 'function' &&
        valid(rec) && rec.inputOwner === 'agent' && !signal?.aborted) {
      if (appStream.focusTaskWindow(rec.ownerSession, { pid: rec.pid, process: rec.profile?.process })) {
        await delay(120, undefined, { signal }).catch(() => {});
        if (valid(rec) && rec.inputOwner === 'agent' && !signal?.aborted) {
          result = await dispatch();
        }
      }
    }
    return result;
  }

  async function runStep(rec, step, input) {
    if (!valid(rec) || input.signal?.aborted) return refused('ENV_STALE_GENERATION', '任务已停止或模式已切换');
    if (rec.profile.interactive) {
      if (rec.inputOwner !== 'agent' || rec.controlRevision !== input.controlRevision)
        return refused(rec.app === 'paint' ? 'GUEST_PAINT_CONTROL' : 'GUEST_APP_CONTROL', '控制权已切换，请重新观察后继续');
      if (step.action === 'wait') {
        const ms = parseWaitMs(step);
        if (ms === null) return refused('GUEST_STEP_BAD_PARAMS', 'wait 需要非负的 durationMs 或 seconds（0–30000ms）');
        const started = performance.now();
        if (ms > 0) {
          try { await delay(ms, undefined, { signal: input.signal }); }
          catch (error) {
            if (error?.name === 'AbortError' || input.signal?.aborted) return refused('ENV_STALE_GENERATION', '等待期间任务已取消');
            throw error;
          }
        }
        if (!valid(rec) || input.signal?.aborted) return refused('ENV_STALE_GENERATION', '任务已停止或模式已切换');
        if (rec.inputOwner !== 'agent' || rec.controlRevision !== input.controlRevision)
          return refused(rec.app === 'paint' ? 'GUEST_PAINT_CONTROL' : 'GUEST_APP_CONTROL', '控制权已切换，请重新观察后继续');
        return {
          ok: true,
          actionSent: false,
          verified: true,
          outcomeConfirmed: true,
          result: { performed: 'wait', requestedMs: ms, measuredMs: Math.round(performance.now() - started), verified: true },
        };
      }
      const pointAction = POINT_ACTIONS.has(step.action);
      const frame = rec.agentFrame;
      if (pointAction && (!frame || step.frame_id !== frame.id || Date.now() - frame.at > 120_000 || frame.used >= 16)) {
        const why = !frame ? '尚未获取有效画面（或上次动作失败/切换接管后已失效）'
          : step.frame_id !== frame.id ? 'frame_id 与最近一次 watch 返回的不一致'
          : frame.used >= 16 ? '同一 frame_id 已连续使用 16 次'
          : '该 frame_id 已超过 120 秒有效期';
        return refused(rec.app === 'paint' ? 'GUEST_PAINT_STALE_FRAME' : 'GUEST_APP_STALE_FRAME', `先调用 watch 获取本轮坐标对应的画面（${why}）`);
      }
      if (pointAction && frame) frame.used++;
      let result;
      if (pointAction) {
        result = await pointerStep(rec, frame, step, input.signal);
      } else if (step.action === 'key') {
        const rawKey = step.keys !== undefined ? step.keys : step.key;
        const keys = normalizeKeySpec(rawKey);
        const { key: _dropKey, ...rest } = step;
        const normalized = keys ? { ...rest, action: 'key', keys } : { ...rest, action: 'key' };
        result = await stepRequest(rec, normalized, input.signal);
      } else if (step.action === 'type' && typeof step.text === 'string' && /[\r\n]/.test(step.text)) {
        const segments = step.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        let anySent = false;
        let last = null;
        for (let i = 0; i < segments.length; i++) {
          if (segments[i].length > 0) {
            const sub = await stepRequest(rec, { ...step, action: 'type', text: segments[i] }, input.signal);
            anySent ||= sub.actionSent === true;
            last = sub;
            if (!sub.ok) { result = { ...sub, actionSent: anySent }; break; }
            if (i < segments.length - 1) await delay(25, undefined, { signal: input.signal }).catch(() => {});
          }
          if (i < segments.length - 1) {
            const sub = await stepRequest(rec, { action: 'key', keys: 'enter' }, input.signal);
            anySent ||= sub.actionSent === true;
            last = sub;
            if (!sub.ok) { result = { ...sub, actionSent: anySent }; break; }
          }
        }
        result ??= last ? { ...last, actionSent: anySent } : refused('GUEST_STEP_BAD_PARAMS', 'type 需要非空 text');
      } else {
        result = await stepRequest(rec, step, input.signal);
      }
      if (!result.ok && rec.agentFrame === frame) rec.agentFrame = null;
      return { ...result, verified: result.result?.verified === true, outcomeConfirmed: result.ok && result.result?.verified === true };
    }
    if (step.action === 'save') {
      const saved = await request(rec, 'save', {}, input.signal);
      return { ...saved, verified: saved.ok, outcomeConfirmed: saved.ok, readBackRequired: !saved.ok && saved.actionSent === true };
    }
    if (step.action !== 'type' || typeof step.text !== 'string' || !step.text || step.text.length > 65536)
      return refused('IDLE_STEP_UNSUPPORTED', 'IDLE 支持 type（文本）与 save，无需主桌面输入');
    const id = step.operationId || randomUUID();
    if (typeof id !== 'string' || id.length > 120) return refused('IDLE_BAD_OPERATION', '无效的操作标识');
    if (rec.uncertain && rec.uncertain !== id) return refused('IDLE_READBACK_REQUIRED', '上次输入结果待确认', { submissionId: rec.uncertain });
    rec.uncertain = id;
    const deadline = Date.now() + Math.min(180000, Math.max(1000, input.timeoutMs || 120000));
    let result = await request(rec, 'type', { operationId: id, text: step.text }, input.signal, { priority: 'high' });
    if (!result.ok && !result.actionSent) {
      rec.uncertain = null;
      return result;
    }
    while (result.ok && result.result?.status === 'running' && Date.now() < deadline) {
      await delay(10);
      const permit = await admission(rec, input.signal);
      if (!permit.ok) { result = permit; break; }
      result = await request(rec, 'continue', { operationId: id, offset: result.result.written }, input.signal);
    }
    if (result.ok && result.result?.id === id && result.result.status === 'completed') {
      rec.uncertain = null;
      return { ...result, verified: true, submissionId: id, actionSent: true, outcomeConfirmed: true };
    }
    return refused(result.ok ? 'IDLE_INCOMPLETE' : result.code, result.reason || '请读取当前输入进度再继续',
      { submissionId: id, actionSent: true, outcomeConfirmed: false, readBackRequired: true });
  }

  async function pointerStep(rec, frame, step, signal) {
    const interrupted = () => {
      if (signal?.aborted) return refused('ENV_STALE_GENERATION', '任务已停止或模式已切换');
      if (rec.inputOwner !== 'agent' || rec.agentFrame !== frame) return refused('GUEST_APP_CONTROL', '等待用户交回控制');
    };
    const desktopW = frame.desktopWidth > 0 ? frame.desktopWidth : frame.width;
    const desktopH = frame.desktopHeight > 0 ? frame.desktopHeight : frame.height;
    const needsScale = frame.width > 0 && frame.height > 0 && (frame.width !== desktopW || frame.height !== desktopH);
    const insideImage = p => Number.isInteger(p?.x) && Number.isInteger(p?.y) &&
      p.x >= frame.x && p.x < frame.x + frame.width && p.y >= frame.y && p.y < frame.y + frame.height;
    const mapPoint = p => (needsScale ? {
      ...p,
      x: frame.x + Math.round((p.x - frame.x) * (desktopW - 1) / Math.max(1, frame.width - 1)),
      y: frame.y + Math.round((p.y - frame.y) * (desktopH - 1) / Math.max(1, frame.height - 1)),
    } : p);
    const dragging = step.action === 'drag';
    const rawStart = dragging ? step.path?.[0] ?? step.from : step;
    const rawEnd = dragging ? step.path?.at(-1) ?? step.to : rawStart;
    if (!insideImage(rawStart) || !insideImage(rawEnd) || (Array.isArray(step.path) && !step.path.every(insideImage))) {
      if (rec.guardAttempted && step.action !== 'move') return refused('GUEST_APP_TARGET', '坐标超出当前后台应用画面，请重新截图');
      return interrupted() ?? stepRequest(rec, step, signal);
    }
    const mappedStep = needsScale
      ? (dragging
        ? {
            ...step,
            ...(step.from ? { from: mapPoint(step.from) } : {}),
            ...(step.to ? { to: mapPoint(step.to) } : {}),
            ...(Array.isArray(step.path) ? { path: step.path.map(mapPoint) } : {}),
          }
        : { ...step, ...mapPoint({ x: step.x, y: step.y }) })
      : step;
    const start = dragging ? mappedStep.path?.[0] ?? mappedStep.from : mappedStep;
    const end = dragging ? mappedStep.path?.at(-1) ?? mappedStep.to : start;
    const send = params => stepRequest(rec, params, signal, async () => {
      const interruption = interrupted();
      if (interruption) return interruption;
      if (rec.guardAttempted && params.action !== 'move') {
        const points = dragging && (start.x !== end.x || start.y !== end.y) ? [start, end] : [start];
        for (const point of points) {
          if (!await appStream.clearPoint(rec.ownerSession, point))
            return refused('GUEST_APP_TARGET_OCCLUDED', '落点未确认在目标应用内，请重新截图选择落点。如窗口守卫已退出，请重新打开后台应用。');
        }
      }
      return interrupted();
    });
    const preferences = mousePreferences?.() ?? {};
    const fastDirect = preferences.humanMouseMode === 'off' || preferences.reducedMotion === true;
    const from = rec.lastCursorPx ?? (fastDirect ? null : await readCursor(rec, signal)) ??
      { x: frame.x + Math.floor(desktopW / 2), y: frame.y + Math.floor(desktopH / 2) };
    const stop = interrupted();
    if (stop) return stop;
    const bounds = rec.nativeBounds ?? { x: frame.x, y: frame.y, width: desktopW, height: desktopH };
    const clip = point => ({ ...point,
      x: Math.max(frame.x, Math.min(frame.x + desktopW - 1, point.x)),
      y: Math.max(frame.y, Math.min(frame.y + desktopH - 1, point.y)),
    });
    const makeCurve = (a, b) => createHumanCurve({
      fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, speed: preferences.humanMouseMode,
      reducedMotion: preferences.reducedMotion,
    });
    const publish = (kind, origin, durationMs, points, pulse, extra = {}) => {
      if (rec.sidebar && preferences.backgroundVirtualCursor !== false) appStream.pushCursor(rec.ownerSession, {
        ...cursorTrack(kind, mappedStep.button, origin, { durationMs, points }, bounds),
        reducedMotion: preferences.reducedMotion === true,
        ...(pulse ? { pulse, dx: mappedStep.dx, dy: mappedStep.dy } : {}),
        ...extra,
      });
    };
    if (fastDirect) {
      // 0ms 服务端阻塞直达：仅异步推送起止点，由前端 VirtualCursorOverlay 本地做贝塞尔轨迹补间。
      const pulse = mappedStep.action === 'click' && mappedStep.clicks === 2 ? 'doubleClick' : (mappedStep.action === 'move' ? undefined : mappedStep.action);
      publish(dragging ? 'dragMove' : (pulse ? 'pulse' : 'glide'), from, 0, [end], pulse, { tween: !preferences.reducedMotion });
      const result = await send(mappedStep);
      if (result.ok) rec.lastCursorPx = { x: end.x, y: end.y };
      return result;
    }
    const curve = makeCurve(from, start);
    if (rec.sidebar && preferences.backgroundVirtualCursor)
      publish('glide', from, curve.durationMs, curve.toPoints().map(clip));
    const began = performance.now();
    let previous = from;
    for (let due = Math.min(16, curve.durationMs); due > 0 && due <= curve.durationMs;) {
      const wait = began + due - performance.now();
      if (wait > 0) {
        try {
          await delay(wait, undefined, { signal });
        } catch (error) {
          if (error.name !== 'AbortError' || !signal?.aborted) throw error;
        }
      }
      const stop = interrupted();
      if (stop) return stop;
      const elapsed = Math.max(due, performance.now() - began);
      if (elapsed >= curve.durationMs) break;
      const point = clip(curve.sampleAt(elapsed / curve.durationMs));
      if (point.x !== previous.x || point.y !== previous.y) {
        const result = await send({ action: 'move', x: point.x, y: point.y, frame_id: mappedStep.frame_id });
        // A glide may start outside the app. The guest also checks the actual destination.
        if (result.remoteCode === 'GUEST_APP_TARGET' || result.remoteCode === 'GUEST_PAINT_TARGET') break;
        if (!result.ok) return result;
        rec.lastCursorPx = previous = point;
      }
      due = Math.min(curve.durationMs, (Math.floor(elapsed / 16) + 1) * 16);
    }
    let params = mappedStep;
    if (dragging) {
      const drag = makeCurve(start, end);
      const durationMs = mappedStep.durationMs ?? drag.durationMs;
      if (Number.isInteger(durationMs) && durationMs > 0 && durationMs <= 3000) {
        const count = Math.min(63, Math.ceil(durationMs / 16));
        const points = mappedStep.path ?? [start, ...Array.from({ length: count }, (_, index) => {
          const u = (index + 1) / count;
          return clip(drag.durationMs ? drag.sampleAt(u) : {
            x: Math.round(start.x + (end.x - start.x) * u),
            y: Math.round(start.y + (end.y - start.y) * u),
          });
        })];
        if (points.length >= 2 && points.length <= 64) {
          params = { ...mappedStep, path: points, durationMs };
          const segments = points.length - 1;
          publish('dragMove', start, durationMs, points.slice(1).map((point, index) => ({
            ...point, dtMs: Math.round(durationMs * (index + 1) / segments) - Math.round(durationMs * index / segments),
          })));
        }
      }
    }
    const result = await send(params);
    if (result.ok) {
      rec.lastCursorPx = { x: end.x, y: end.y };
      if (dragging || mappedStep.action !== 'move') {
        const pulse = mappedStep.action === 'click' && mappedStep.clicks === 2 ? 'doubleClick' : mappedStep.action;
        publish('pulse', end, 0, [end], pulse);
      }
    }
    return result;
  }
  async function deliver(input) {
    const rec = current;
    if (!owns(input.environmentId) || rec.ownerSession !== input.sessionId) return refused('ENV_NOT_OWNER', '环境不属于此会话');
    const permit = await admission(rec, input.signal);
    if (!permit.ok) return permit;
    if (!rec.profile.extension) return refused('ENV_UNSUPPORTED', '该应用没有文件交付适配器');
    const reply = await request(rec, 'export', {}, input.signal);
    if (!reply.ok) return reply;
    const file = reply.result;
    if (typeof file?.dataBase64 !== 'string' || file.dataBase64.length > (rec.app === 'paint' ? 5_800_000 : 1_400_000))
      return refused('IDLE_BAD_FILE', '来宾文件数据超出范围');
    const data = Buffer.from(file.dataBase64, 'base64');
    const digest = hash(data);
    if (data.length !== file.bytes || digest !== file.sha256 || (input.expectedSha256 && digest !== input.expectedSha256))
      return refused('IDLE_BAD_DIGEST', '取回的字节、摘要或预期值不一致');
    const folder = guestDelivery.allocate({ sessionId: rec.ownerSession, taskId: rec.taskId });
    const name = rec.app + '-' + digest + rec.profile.extension;
    const local = relative(await realpath(guestDelivery.root), await realpath(folder));
    if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local))
      return refused('IDLE_HANDOFF_DIR', '交接目录不在任务根目录内');
    const temp = join(folder, randomUUID() + '.part');
    const path = join(folder, name);
    try {
      await writeFile(temp, data, { flag: 'wx' });
      try { await link(temp, path); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    } finally { await unlink(temp).catch(err => { if (err.code !== 'ENOENT') throw err; }); }
    if (!valid(rec) || input.signal?.aborted) return refused('ENV_STALE_GENERATION', '发布前任务已停止');
    const published = guestDelivery.receive({ sessionId: rec.ownerSession, taskId: rec.taskId, name, bytes: data.length,
      sha256: digest, expectedSha256: digest, mediaType: rec.app === 'paint' ? 'image/png' : 'text/plain' });
    if (published.ok && rec.app === 'idle') await request(rec, 'delivered', { sha256: digest }, input.signal);
    return { ...published, verified: published.ok === true };
  }
  async function state(input) {
    const bound = sessions.state(input);
    if (!bound.ok || !owns(input.environmentId)) return bound;
    const rec = current;
    const ret = await request(rec, 'state');
    return ret.ok ? { ...bound, result: { ...ret.result, parentSessionId:rec.parent, childSessionId:rec.child,
      startup:rec.startupTimings, viewer:viewer.performance?.(rec.environmentId) } } : { ...ret, reason: (ret.reason || '连接中断') + (rec.recovery ? '；恢复文件 ' + rec.recovery : '') };
  }
  async function close(input) {
    const rec = current;
    if (!owns(input.environmentId) || input.ownerSession !== rec.ownerSession) return refused('ENV_NOT_OWNER', '环境不属于此会话');
    const force = input.force === true || input.args?.force === true;
    const fromUser = input.fromUser === true;
    if (!force && input.unsaved) return sessions.close(input);
    if (rec.connectionId) bridge.dropQueued?.({ connectionId: rec.connectionId, methods: ['capture'] });
    if (force) {
      const result = sessions.close({
        ownerSession: input.ownerSession,
        environmentId: input.environmentId,
        unsaved: false,
        reason: String(input.args?.reason ?? input.reason ?? 'force closed'),
      });
      await tearDown(rec);
      return { ...result, ok: true, closed: true, forced: true };
    }
    const wasManual = fromUser && rec.inputOwner === 'manual';
    if (wasManual) {
      // Guest-agent treats manual takeover as keptOpen unless ending:true; release manual ownership
      // before requesting a clean user-initiated close so unmodified / Win32 apps close on first click.
      setInputOwner(rec, 'transition');
      const returned = await request(rec, 'return', {}, undefined, { priority: 'high' });
      if (returned.ok) {
        rec.controlRevision = (rec.controlRevision ?? 0) + 1;
        rec.agentFrame = null;
      }
    }
    const restoreManualIfNeeded = async () => {
      if (!wasManual || rec.inputOwner === 'manual' || !valid(rec)) return;
      const back = await request(rec, 'takeover', {}, undefined, { priority: 'high' });
      if (valid(rec)) {
        setInputOwner(rec, back.ok ? 'manual' : 'blocked');
        rec.controlRevision = (rec.controlRevision ?? 0) + 1;
      }
    };
    const ret = await request(rec, 'close', {}, undefined, { priority: 'high' });
    if (!ret.ok) {
      if (fromUser) {
        const dead = !bridge.status({ connectionId: rec.connectionId }).connectionHealthy
          || ['GUEST_DISCONNECTED', 'ENV_STALE_GENERATION'].includes(ret.code);
        if (dead) {
          sessions.close({ ownerSession: input.ownerSession, environmentId: input.environmentId, unsaved: false, reason: 'guest disconnected on close' });
          await tearDown(rec);
          return { ok: true, closed: true, forced: true };
        }
        await restoreManualIfNeeded();
        return {
          ok: false,
          forceAllowed: true,
          code: ret.remoteCode || ret.code,
          reason: '应用未能通过常规方式退出（可能已最小化到托盘或存在弹窗），再次点击「确认强制关闭」可直接结束。',
        };
      }
      return ret;
    }
    if (ret.result?.keptOpen) {
      if (fromUser) {
        await restoreManualIfNeeded();
        return {
          ok: false,
          keptOpen: true,
          forceAllowed: true,
          code: 'APP_UNSAVED',
          reason: '应用有未保存内容。请先保存，或再次点击「确认强制关闭」直接退出。',
          result: ret.result,
        };
      }
      return { ...sessions.close({ ...input, unsaved: true }), result: ret.result };
    }
    rec.closeAsked = true;
    const result = sessions.close({
      ownerSession: input.ownerSession,
      environmentId: input.environmentId,
      unsaved: false,
      reason: String(input.args?.reason ?? input.reason ?? ''),
    });
    await tearDown(rec);
    return result;
  }
  async function release(input) {
    const rec = current;
    if (!owns(input.environmentId) || input.sessionId !== rec.ownerSession) return refused('ENV_NOT_OWNER', '环境不属于此会话');
    const ret = await request(rec, 'release');
    if (ret.ok) rec.uncertain = null;
    return { ...ret, releaseConfirmed: ret.ok, released: [] };
  }
  function runtime(owner) {
    const rec = current;
    const verified = Boolean(rec?.environmentId) && rec.ownerSession === owner && valid(rec) &&
      bridge.status({ connectionId: rec.connectionId }).connectionHealthy === true;
    return { backend: 'child-session', verified: !!verified,
      reason: verified ? '当前任务已绑定在 WTS 子会话中的 ' + rec.profile.title : '当前会话尚无已绑定的独立应用窗口' };
  }
  function sidebarSession(owner) {
    const rec = current;
    if (rec?.ownerSession !== owner || !rec.sidebar || !valid(rec) || !rec.environmentId) return null;
    return {
      meta: { active: true, instanceId: rec.environmentId, title: rec.profile.title, viewer: 'sidebar',
      interactive: rec.profile.interactive, manual: rec.inputOwner !== 'agent', pointerVisible: mousePreferences?.()?.backgroundVirtualCursor },
      childSessionId: rec.profile.interactive ? rec.child : null,
      healthy: () => valid(rec) && Date.now() - rec.viewHealthAt < 5000,
      onViewingChange: visible => syncWarmProbe(rec, visible),
      onStreamBounds: bounds => { rec.nativeBounds = bounds; },
      async capture(quality, isViewing) {
        if (rec.agentWork || rec.inputOwner === 'transition' || !isViewing() || Date.now() - rec.viewHealthAt >= 5000) return null;
        const frame = await appFrame(rec, quality, undefined, 'low');
        if (frame) rec.viewFrame = { ...frame, at: Date.now() };
        return frame;
      },
      async control(event) {
        if (event.type !== 'closeApp') return manual(rec, { kind: event.type, params: event.params });
        return close({ ownerSession: owner, environmentId: rec.environmentId, force: event.force === true, fromUser: true });
      },
    };
  }
  return { get occupied() { return Boolean(current); }, owns, available, open, close, stop, state, step, release, deliver, capture, watch, runtime, sidebarSession };
}
