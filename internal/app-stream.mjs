import {
  HEARTBEAT_PACKET, MAX_SOCKET_BACKLOG_BYTES, PACKET_H264_DELTA, PACKET_H264_KEY,
  PACKET_JPEG, PACKET_JSON, packHeader, pendingBytesOf, writePacket,
} from './browser-stream.mjs';
import { startAppStreamer } from './app-streamer.mjs';
import { queueStreamWheel, streamViewport, streamViewportFromRequest } from './stream-input.mjs';

const DIRECT_INPUT_ACTIONS = new Set(['move', 'pointerMove', 'pointerDown', 'pointerUp', 'scroll', 'key', 'type']);

export function createAppStreamHub({ resolveSession, streamerExe, startStreamer = startAppStreamer, logger } = {}) {
  const rooms = new Map();
  const subscribers = new Map();
  let disposed = false;

  function meta(key) {
    const room = rooms.get(key);
    const view = resolveSession(key)?.meta;
    return {
      type: 'meta',
      active: false,
      manual: false,
      ...view,
      quality: room?.quality ?? 'smooth',
      streamBackend: room?.nativeActive ? room.bounds.backend : (view?.captureBackend ?? 'guest-agent'),
      codec: room?.nativeActive ? (room.bounds?.codec || 'jpeg') : 'jpeg',
      encoder: room?.nativeActive ? (room.bounds?.encoder || '') : '',
      directInput: Boolean(room?.nativeActive && room.bounds?.directInput),
    };
  }

  function sendJson(client, value) {
    const bytes = Buffer.from(JSON.stringify(value));
    writePacket(client, packHeader(PACKET_JSON, value.manual === true, 0, 0, 0, bytes.length), bytes);
  }

  function broadcast(room, value) {
    for (const client of room?.clients ?? []) {
      if (pendingBytesOf(client) <= MAX_SOCKET_BACKLOG_BYTES) sendJson(client, value);
    }
  }

  function cancelSchedule(room) {
    room.timer?.cancel();
    room.timer = null;
  }

  function schedule(room, ms) {
    if (!room?.clients.size || disposed || room.nativeActive) return;
    const at = performance.now() + ms;
    if (room.timer?.at <= at) return;
    cancelSchedule(room);
    const next = () => {
      room.timer = null;
      void capture(room);
    };
    const timer = (ms > 0 ? setTimeout(next, ms) : setImmediate(next)).unref();
    room.timer = { at, cancel: () => ms > 0 ? clearTimeout(timer) : clearImmediate(timer) };
  }

  function pushFrame(key, frame, streamed = false) {
    const room = rooms.get(key);
    if (!room?.clients.size || !room.instanceId || !frame?.bytes?.length || (room.nativeActive && !streamed)) return;
    const packetType = frame.type === PACKET_H264_KEY || frame.type === PACKET_H264_DELTA
      ? frame.type
      : PACKET_JPEG;
    const baseFlags = typeof frame.flags === 'number' ? (frame.flags & ~1) : (packetType === PACKET_H264_KEY ? 2 : 0);
    const flags = baseFlags | (room.manual ? 1 : 0);
    const header = packHeader(packetType, flags, frame.width, frame.height, ++room.frameSeq, frame.bytes.length);
    if (packetType === PACKET_H264_KEY) {
      room.lastKeyframe = { header, bytes: frame.bytes };
      room.lastFrame = room.lastKeyframe;
    } else if (packetType === PACKET_JPEG) {
      room.lastFrame = { header, bytes: frame.bytes };
    }
    for (const client of room.clients) {
      if (pendingBytesOf(client) <= MAX_SOCKET_BACKLOG_BYTES) writePacket(client, header, frame.bytes);
    }
  }

  function streamConfig(room) {
    return {
      width: room.quality === 'high' ? 1920 : room.maxW,
      height: room.quality === 'high' ? 1080 : room.maxH,
      quality: room.quality,
      manual: room.manual === true,
      guardPaused: room.guardPaused === true,
      maxFps: room.manual ? 120 : 60,
    };
  }

  function startNative(room, childSessionId) {
    if (!streamerExe || !childSessionId || room.nativeFailed) return null;
    const key = room.key;
    room.nativeRunning = false;
    const same = () => rooms.get(key) === room && room.native === proc;
    const proc = startStreamer(streamerExe, childSessionId, {
      logger,
      onBounds: bounds => {
        if (!same()) return;
        room.bounds = bounds;
        if (room.nativeActive) {
          resolveSession(key)?.onStreamBounds?.(bounds);
          broadcast(room, meta(key));
        }
      },
      onFrame: frame => {
        if (!same() || !room.nativeRunning || !room.bounds) return;
        markNative(room, true);
        pushFrame(key, frame, true);
      },
      onExit: () => {
        if (!same()) return;
        room.native = null;
        room.nativeFailed = true;
        room.nativeRunning = false;
        markNative(room, false);
        schedule(room, 0);
      },
    });
    room.native = proc;
    return proc;
  }

  function syncViewer(key) {
    if (disposed) return;
    const room = rooms.get(key);
    if (!room) return;
    const session = resolveSession(key);
    const prevManual = room.manual === true;
    const prevPaused = room.guardPaused === true;
    room.manual = room.guard ? room.guard.owner === 'manual' : session?.meta.manual === true;
    room.guardPaused = room.guard ? room.guard.owner !== 'agent' : room.manual;
    if (!session?.meta.active || room.instanceId !== session.meta.instanceId) {
      if (!room.guard) stopNative(room);
      room.instanceId = session?.meta.instanceId;
      if (!room.guard) room.nativeFailed = false;
      room.sample = null;
      room.crisp = false;
      room.lastFrame = null;
      room.lastKeyframe = null;
    }
    const viewing = Boolean(room.clients.size && session?.meta.active);
    if (room.viewing !== viewing) {
      room.viewing = viewing;
      session?.onViewingChange?.(viewing);
    }
    const running = Boolean(viewing && session.childSessionId && (session.healthy?.() ?? true));
    const native = room.native ?? (running ? startNative(room, session.childSessionId) : null);
    if (native) {
      if (room.nativeRunning !== running) {
        room.nativeRunning = running;
        native.command(running ? 'resume' : 'pause', streamConfig(room));
        if (!running) markNative(room, false);
      } else if (prevManual !== room.manual || prevPaused !== room.guardPaused) {
        native.command('mode', streamConfig(room));
      }
    }
    if (viewing && !room.nativeActive && !room.timer && !room.capturing) schedule(room, 0);
  }

  function markNative(room, active) {
    if (room.nativeActive === active) return;
    room.nativeActive = active;
    resolveSession(room.key)?.onStreamBounds?.(active ? room.bounds : null);
    if (active) cancelSchedule(room);
    broadcast(room, meta(room.key));
  }

  function stopNative(room) {
    const native = room.native;
    room.native = null;
    room.nativeRunning = false;
    room.lastKeyframe = null;
    markNative(room, false);
    return native?.stop();
  }

  function stopViewer(key) {
    const room = rooms.get(key);
    if (!room) return;
    cancelSchedule(room);
    room.guard = null;
    const closing = stopNative(room);
    if (!room.clients.size) rooms.delete(key);
    return closing;
  }

  async function capture(room) {
    const session = resolveSession(room.key);
    if (!room.clients.size || !session?.meta.active || room.nativeActive) return;
    if (room.capturing) {
      room.dirty = true;
      return;
    }
    room.capturing = true;
    const started = performance.now();
    try {
      if ([...room.clients].some(client => pendingBytesOf(client) <= MAX_SOCKET_BACKLOG_BYTES)) {
        if (room.unchanged >= 3 && started - (room.inputAt ?? 0) >= 350) room.crisp = true;
        const quality = room.quality === 'high' ? 95 : room.crisp ? 86 : 76;
        const frame = await session.capture(quality, () => !disposed && room.clients.size > 0 && !room.nativeActive);
        if (frame?.bytes?.length >= 24 && rooms.get(room.key) === room &&
            resolveSession(room.key)?.meta.instanceId === session.meta.instanceId && !room.nativeActive) {
          const bytes = frame.bytes;
          const sample = `${bytes.length}/${bytes.readUInt32LE(bytes.length >> 2)}/${bytes.readUInt32LE(bytes.length >> 1)}/${bytes.readUInt32LE(bytes.length - 10)}`;
          const same = sample === room.sample;
          if (room.lastQuality === quality) {
            room.unchanged = same ? (room.unchanged ?? 0) + 1 : 0;
            if (!same) room.crisp = false;
          }
          room.sample = sample;
          if (!same || room.lastQuality !== quality) pushFrame(room.key, frame);
          room.lastQuality = quality;
        }
      }
    } catch (error) {
      logger?.debug?.('computer-use: app-stream capture retryable error: %s', String(error?.message ?? error));
    } finally {
      room.capturing = false;
      const manual = meta(room.key).manual;
      const still = room.unchanged >= 3 && started - (room.inputAt ?? 0) >= 400;
      const period = room.dirty ? 16 : !manual ? 200 : !still ? 16 : room.unchanged < 6 ? 60 : 150;
      room.dirty = false;
      if (meta(room.key).active) schedule(room, Math.max(0, period - (performance.now() - started)));
    }
  }

  function notifyLifecycle(key) {
    const state = meta(key);
    for (const res of subscribers.get(key) ?? []) {
      if (pendingBytesOf(res) <= MAX_SOCKET_BACKLOG_BYTES) res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    }
    const room = rooms.get(key);
    if (!room) return;
    broadcast(room, state);
    syncViewer(key);
    if (state.active) schedule(room, 16);
    else cancelSchedule(room);
  }

  function notifyFrameDirty(key) {
    const room = rooms.get(key);
    if (room?.capturing) room.dirty = true;
    else schedule(room, 16);
  }

  function pushCursor(key, event) {
    const room = rooms.get(key);
    if (!room?.clients.size || meta(key).manual) return;
    broadcast(room, { ...event, type: 'cursor', seq: ++room.cursorSeq });
  }

  async function captureSnapshot(key, quality = 85) {
    const room = rooms.get(key);
    if (!room?.nativeActive || !room.native || !room.bounds) return null;
    const snap = await room.native.requestSnapshot(quality, 800);
    if (!snap?.bytes?.length) return null;
    return {
      bytes: snap.bytes,
      width: snap.width,
      height: snap.height,
      desktopWidth: room.bounds.width,
      desktopHeight: room.bounds.height,
      x: room.bounds.x ?? 0,
      y: room.bounds.y ?? 0,
    };
  }

  function ensureRoom(key, viewport = streamViewport()) {
    let room = rooms.get(key);
    if (!room) {
      room = {
        key,
        clients: new Set(),
        quality: 'smooth',
        frameSeq: 0,
        cursorSeq: 0,
        queue: Promise.resolve(),
        ...viewport,
      };
      rooms.set(key, room);
    }
    return room;
  }

  function attachClient(key, client, viewport) {
    const room = ensureRoom(key, viewport);
    if (!room.clients.size) Object.assign(room, viewport);
    room.clients.add(client);
    sendJson(client, meta(key));
    const initial = room.lastKeyframe ?? room.lastFrame;
    if (initial && resolveSession(key)?.meta.instanceId === room.instanceId) {
      writePacket(client, initial.header, initial.bytes);
    }
    const heartbeat = setInterval(() => {
      if (pendingBytesOf(client) <= MAX_SOCKET_BACKLOG_BYTES) writePacket(client, HEARTBEAT_PACKET);
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = () => {
      if (client.closed) return;
      clearInterval(heartbeat);
      client.closed = true;
      room.clients.delete(client);
      if (room.clients.size === 0) {
        cancelSchedule(room);
        syncViewer(key);
        if (!room.guard && !room.native && rooms.get(key) === room) rooms.delete(key);
      }
    };
    syncViewer(key);
    if (room.nativeRunning) {
      room.native?.command('config', streamConfig(room));
      room.native?.requestKeyframe?.();
    }
    return cleanup;
  }

  function handleStream(req, res, key) {
    if (!key || disposed) { res.writeHead(400); res.end(); return; }
    req.socket?.setNoDelay?.(true);
    res.setTimeout?.(0);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const client = { res, closed: false };
    const cleanup = attachClient(key, client, streamViewportFromRequest(req));
    res.once('close', cleanup);
    res.once('error', cleanup);
  }

  function attachWsClient(key, wsClient, viewport) {
    if (!key || disposed) return false;
    const client = { ws: wsClient, closed: false };
    const cleanup = attachClient(key, client, viewport);
    wsClient.onClose(cleanup);
    return true;
  }

  function handleEvents(req, res, key) {
    if (!key || disposed) { res.writeHead(400); res.end(); return; }
    let set = subscribers.get(key);
    if (!set) subscribers.set(key, set = new Set());
    set.add(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(`event: state\ndata: ${JSON.stringify(meta(key))}\n\n`);
    const heartbeat = setInterval(() => {
      if (pendingBytesOf(res) <= MAX_SOCKET_BACKLOG_BYTES) res.write(': heartbeat\n\n');
    }, 25_000);
    heartbeat.unref?.();
    const cleanup = () => {
      clearInterval(heartbeat);
      set.delete(res);
      if (set.size === 0 && subscribers.get(key) === set) subscribers.delete(key);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
  }

  function tryDirectInput(room, params) {
    if (!room?.nativeActive || !room.native || !room.bounds?.directInput || !room.manual) return false;
    const action = String(params?.action ?? '');
    if (!DIRECT_INPUT_ACTIONS.has(action)) return false;
    const b = room.bounds;
    const out = { action };
    if (action === 'move' || action === 'pointerMove' || action === 'pointerDown' || action === 'scroll') {
      if (![params.x, params.y].every(n => Number.isInteger(n) && n >= 0 && n <= 100000)) return false;
      out.x = b.x + Math.round((params.x * Math.max(1, b.width - 1)) / 100000);
      out.y = b.y + Math.round((params.y * Math.max(1, b.height - 1)) / 100000);
    }
    if (action === 'pointerDown' && params.button) out.button = String(params.button);
    if (action === 'scroll') {
      out.dx = Number(params.dx ?? 0) || 0;
      out.dy = Number(params.dy ?? 0) || 0;
    }
    if (action === 'key') out.keys = String(params.keys ?? params.key ?? '');
    if (action === 'type') out.text = String(params.text ?? '');
    return room.native.sendInput(out);
  }

  async function handleControl(key, message) {
    const room = rooms.get(key);
    const session = resolveSession(key);
    if (disposed) return { ok: false, error: '后台应用服务已停止' };
    if (message?.type === 'keyframe') {
      room?.native?.requestKeyframe?.();
      return { ok: true };
    }
    if (message?.type === 'closeApp') {
      if (!session?.meta.active) {
        notifyLifecycle(key);
        return { ok: true, alreadyClosed: true };
      }
      if (message.instanceId && message.instanceId !== session.meta.instanceId) {
        return { ok: false, error: '后台应用已切换，请重试' };
      }
      if (room) {
        room.move = null;
        room.layout = null;
        room.pendingWheel = null;
      }
      const result = await session.control(message);
      notifyLifecycle(key);
      return {
        ok: result?.ok === true,
        manual: result?.manual,
        ...(result?.keptOpen ? { keptOpen: true } : {}),
        ...(result?.forceAllowed ? { forceAllowed: true } : {}),
        ...(result?.forced ? { forced: true } : {}),
        ...(result?.closed ? { closed: true } : {}),
        ...(result?.code ? { code: result.code } : {}),
        error: result?.error ?? result?.reason,
      };
    }
    if (!session?.meta.active || (message?.instanceId && message.instanceId !== session.meta.instanceId)) {
      return { ok: false, error: '后台应用已关闭或已切换' };
    }
    if (message.type === 'viewport') {
      if (room) {
        Object.assign(room, streamViewport(message.maxW, message.maxH));
        room.native?.command('config', streamConfig(room));
      }
      return { ok: true };
    }
    if (message.type === 'quality') {
      if (!room || !['smooth', 'high'].includes(message.quality)) return { ok: false, error: '无效画质' };
      room.quality = message.quality;
      room.native?.command('config', streamConfig(room));
      notifyLifecycle(key);
      return { ok: true };
    }
    const isLayout = message.type === 'layout' && session.meta.nativeHosted === true;
    if (!isLayout && !['takeover', 'return', 'input'].includes(message.type)) return { ok: false, error: '无效操作' };
    if (!isLayout && !session.meta.interactive) return { ok: false, error: '此应用仅支持旁观' };
    if (message.type === 'input' && room?.guard && room.guard.owner !== 'manual')
      return { ok: false, error: '请先接管后台应用，等待控制权切换完成。' };

    // Fast path: when native app-streamer owns DirectInput in manual takeover, dispatch directly
    // over the 1MB control pipe to SendInput in the child session (bypassing guest-agent queue!).
    if (message.type === 'input' && room && session.meta.manual && tryDirectInput(room, message.params)) {
      room.inputAt = performance.now();
      return { ok: true };
    }

    const run = async (event = message) => {
      if (disposed || resolveSession(key)?.meta.instanceId !== session.meta.instanceId) return { ok: false };
      const result = await session.control(event);
      if (event.type === 'takeover' || event.type === 'return') {
        if (room?.nativeRunning && !room.guard) {
          const nextManual = result?.manual === true;
          room.manual = nextManual;
          room.native?.command('mode', { manual: nextManual, maxFps: nextManual ? 120 : 60 });
        }
        notifyLifecycle(key);
      }
      if (result.ok && event.type !== 'layout' && event.params?.action !== 'move') notifyFrameDirty(key);
      if (result.cursor) pushCursor(key, result.cursor);
      return { ok: result.ok === true, manual: result.manual, error: result.error ?? result.reason };
    };
    if (!room) return run();
    if (isLayout) {
      room.layout = message;
      if (!room.layouting) {
        room.layouting = true;
        room.queue = room.queue.catch(() => {}).then(async () => {
          const next = room.layout;
          room.layout = null;
          room.layouting = false;
          if (next) await run(next);
        });
      }
      return { ok: true };
    }
    if (message.type === 'input') {
      room.inputAt = performance.now();
      room.crisp = false;
      room.unchanged = 0;
    }
    if (message.type === 'input' && message.params?.action === 'scroll') {
      queueStreamWheel(room, { ...message.params, instanceId: message.instanceId }, params => run({ ...message, params }));
      return { ok: true };
    }
    if (message.type === 'input' && ['move', 'pointerMove'].includes(message.params?.action)) {
      if (message.params.action === 'move' && !room.nativeActive &&
          performance.now() - (room.hoverAt ?? -Infinity) < 28) return { ok: true };
      room.hoverAt = performance.now();
      room.move = message;
      if (!room.moving) {
        room.moving = true;
        room.queue = room.queue.catch(() => {}).then(async () => {
          const move = room.move;
          room.move = null;
          room.moving = false;
          if (move) await run(move);
        });
      }
      return { ok: true };
    }
    const queued = room.queue.catch(() => {}).then(() => run());
    room.queue = queued;
    return queued;
  }

  async function dispose() {
    disposed = true;
    const closing = [];
    for (const room of rooms.values()) {
      cancelSchedule(room);
      resolveSession(room.key)?.onViewingChange?.(false);
      closing.push(stopNative(room));
      for (const client of room.clients) {
        if (client.ws) client.ws.close();
        else try { client.res?.end(); } catch { /* ignore */ }
      }
    }
    for (const set of subscribers.values()) for (const res of set) {
      try { res.end(); } catch { /* ignore */ }
    }
    rooms.clear();
    subscribers.clear();
    await Promise.all(closing);
  }

  function focusTaskWindow(key, target = {}) {
    const room = rooms.get(key);
    if ((!room?.guard && !room?.nativeActive) || !room.native) return false;
    return room.native.command('focus', {
      ...(Number.isInteger(target.pid) && target.pid > 0 ? { pid: target.pid } : {}),
      ...(typeof target.process === 'string' && target.process ? { process: target.process } : {}),
    });
  }

  async function guardCommand(room, cmd, data, timeout) {
    const report = await room.native?.requestGuard?.(cmd, data, timeout);
    if (report?.suppressedPopups > room.guard?.suppressedPopups) {
      room.guard.suppressedPopups = report.suppressedPopups;
      logger?.debug?.(`App child session hidden popups: ${report.suppressedPopups}`);
    }
    return report?.ok === true;
  }

  function armGuard(key, { childSessionId, pid, process }) {
    if (disposed) return false;
    const room = ensureRoom(key);
    room.guard = { owner: 'agent', suppressedPopups: 0 };
    room.nativeFailed = false;
    room.native ??= startNative(room, childSessionId);
    return guardCommand(room, 'guard', { pid, process, enabled: true }, 7500);
  }

  function setGuardOwner(key, owner) {
    const room = rooms.get(key);
    if (!room?.guard || room.guard.owner === owner) return;
    room.guard.owner = owner;
    syncViewer(key);
  }

  return {
    handleStream,
    attachWsClient,
    handleEvents,
    handleControl,
    notifyLifecycle,
    notifyFrameDirty,
    pushFrame,
    pushCursor,
    captureSnapshot,
    focusTaskWindow,
    armGuard,
    setGuardOwner,
    sweepGuard: key => {
      const room = rooms.get(key);
      return room?.guard ? guardCommand(room, 'sweep') : false;
    },
    clearPoint: (key, { x, y }) => {
      const room = rooms.get(key);
      return room?.guard ? guardCommand(room, 'clearPoint', { x, y }) : false;
    },
    syncViewer,
    stopViewer,
    dispose,
  };
}
