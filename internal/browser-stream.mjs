/**
 * On-demand compositor streaming (CDP Page.startScreencast) and interactive control
 * over DSH's authenticated same-origin HTTP chunked binary stream, plus lightweight SSE
 * lifecycle notifications so DSH's built-in right sidebar tab opens automatically.
 *
 * Uses standard HTTP streaming (`GET /browser-stream` + `POST /browser-control`) so it
 * works identically through Electron Desktop's `dsh-app://app/` authenticated protocol
 * proxy (`forwardWebRequest`) AND `dsh web` over `http(s)://127.0.0.1` with zero extra ports.
 */

import { queueStreamWheel, streamViewport, streamViewportFromRequest } from './stream-input.mjs';
import { startAppStreamer } from './app-streamer.mjs';

export const MAX_SOCKET_BACKLOG_BYTES = 2 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const SSE_KEEPALIVE_MS = 25_000;
const RECONCILE_INTERVAL_MS = 500;
const INITIAL_FALLBACK_DELAY_MS = 260;

// 16-byte DSHF v1/v2 binary packet header:
//   [0..3]   magic "DSHF" (0x44, 0x53, 0x48, 0x46)
//   [4]      type (1=jpeg, 2=png, 3=json, 4=heartbeat, 5=h264-keyframe, 6=h264-delta)
//   [5]      flags (bit0=manual, bit1=keyframe, bit2=hasTimestamp, bit3=snapshot)
//   [6..7]   width  (uint16LE)
//   [8..9]   height (uint16LE)
//   [10..11] seq    (uint16LE)
//   [12..15] payloadLen (uint32LE)
const FRAME_MAGIC_0 = 0x44; // 'D'
const FRAME_MAGIC_1 = 0x53; // 'S'
const FRAME_MAGIC_2 = 0x48; // 'H'
const FRAME_MAGIC_3 = 0x46; // 'F'

export const PACKET_JPEG = 1;
export const PACKET_PNG = 2;
export const PACKET_JSON = 3;
const PACKET_HEARTBEAT = 4;
export const PACKET_H264_KEY = 5;
export const PACKET_H264_DELTA = 6;

const QUALITY_PROFILES = Object.freeze({
  smooth: Object.freeze({ format: 'jpeg', quality: 80, everyNthFrame: 1 }),
  high: Object.freeze({ format: 'jpeg', quality: 92, everyNthFrame: 1 }),
  lossless: Object.freeze({ format: 'png', maxWidth: 1600, maxHeight: 900, everyNthFrame: 1 }),
});

export function packHeader(type, flagsOrManual, width, height, seq, payloadLen) {
  const header = Buffer.allocUnsafe(16);
  header[0] = FRAME_MAGIC_0;
  header[1] = FRAME_MAGIC_1;
  header[2] = FRAME_MAGIC_2;
  header[3] = FRAME_MAGIC_3;
  header[4] = type & 0xff;
  header[5] = typeof flagsOrManual === 'number' ? (flagsOrManual & 0xff) : (flagsOrManual ? 1 : 0);
  header.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(width || 0))), 6);
  header.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(height || 0))), 8);
  header.writeUInt16LE(seq & 0xffff, 10);
  header.writeUInt32LE(payloadLen >>> 0, 12);
  return header;
}

export const HEARTBEAT_PACKET = packHeader(PACKET_HEARTBEAT, 0, 0, 0, 0, 0);

export function writePacket(client, header, payload) {
  if (client.closed) return false;
  if (client.ws) {
    const ok = client.ws.sendBinary(header, payload);
    if (!ok) client.closed = true;
    return ok;
  }
  const { res } = client;
  if (!res || res.destroyed || res.writableEnded) return false;
  try {
    res.cork?.();
    res.write(header);
    if (payload && payload.length > 0) res.write(payload);
    res.uncork?.();
    return true;
  } catch {
    client.closed = true;
    return false;
  }
}

export function pendingBytesOf(target) {
  if (!target) return 0;
  if (typeof target.pendingBytes === 'function') return target.pendingBytes();
  if (target.ws && typeof target.ws.pendingBytes === 'function') return target.ws.pendingBytes();
  const res = target.res ?? target;
  return (res?.writableLength || 0) + (res?.socket?.writableLength || 0);
}

/**
 * Manages on-demand CDP Page.startScreencast HTTP binary streams, control commands,
 * and SSE lifecycle notifications per session.
 */
export function createBrowserStreamHub({ resolveSession, summarizeSession, closeBrowser, clearCookies, streamerExe, startStreamer = startAppStreamer, logger } = {}) {
  const rooms = new Map();
  const sseSubscribers = new Map();
  const controlStates = new Map();
  let disposed = false;

  function ensureRoom(sessionId) {
    let room = rooms.get(sessionId);
    if (!room) {
      room = {
        sessionId,
        clients: new Set(),
        qualityKey: 'smooth',
        ...streamViewport(),
        activeCdp: null,
        native: null,
        nativeRunning: false,
        nativeActive: false,
        nativeFailed: false,
        nativeInstanceId: '',
        bounds: null,
        starting: false,
        frameSeq: 0,
        cursorSeq: 0,
        lastFrame: null,
        lastKeyframe: null,
        lastMetaJson: '',
        reconcileTimer: null,
        fallbackTimer: null,
        metaTimer: null,
      };
      rooms.set(sessionId, room);
    }
    return room;
  }

  function nativeStreamConfig(room, manual) {
    return {
      width: room.qualityKey === 'high' ? 1920 : room.maxW,
      height: room.qualityKey === 'high' ? 1080 : room.maxH,
      quality: room.qualityKey === 'smooth' ? 'smooth' : 'high',
      manual: manual === true,
      maxFps: manual ? 120 : 60,
    };
  }

  function stopNative(room) {
    const proc = room.native;
    room.native = null;
    room.nativeRunning = false;
    room.nativeActive = false;
    room.bounds = null;
    room.lastKeyframe = null;
    return proc?.stop?.();
  }

  function sendJsonToClient(client, value) {
    const payload = Buffer.from(JSON.stringify(value), 'utf8');
    const header = packHeader(PACKET_JSON, false, 0, 0, 0, payload.length);
    return writePacket(client, header, payload);
  }

  function broadcastJson(room, value) {
    const payload = Buffer.from(JSON.stringify(value), 'utf8');
    const header = packHeader(PACKET_JSON, false, 0, 0, 0, payload.length);
    for (const client of room.clients) {
      if (!client.closed) writePacket(client, header, payload);
    }
  }

  function broadcastMeta(room, meta) {
    const wrapped = { type: 'meta', ...meta };
    const text = JSON.stringify(wrapped);
    if (text === room.lastMetaJson && room.clients.size > 0) return;
    room.lastMetaJson = text;
    const payload = Buffer.from(text, 'utf8');
    const header = packHeader(PACKET_JSON, meta.manual === true, 0, 0, 0, payload.length);
    for (const client of room.clients) {
      if (!client.closed) writePacket(client, header, payload);
    }
  }

  async function collectMeta(room, resolved) {
    const summary = summarizeSession?.(room.sessionId) ?? null;
    const persistentProfile = summary?.persistentProfile ?? null;
    if (!resolved) {
      const stillActive = summary?.active === true;
      return {
        active: stillActive,
        instanceId: stillActive ? String(summary?.instanceId ?? '') : '',
        manual: false,
        profileMode: stillActive ? String(summary?.profileMode ?? '') : '',
        persistent: stillActive && summary?.persistent === true,
        profileDir: stillActive ? String(summary?.profileDir ?? '') : '',
        persistentProfile,
        targetId: '',
        url: '',
        title: '',
        tabs: [],
        canGoBack: false,
        canGoForward: false,
        dialog: null,
        quality: room.qualityKey,
      };
    }
    const { entry, record, targetId, browserControl } = resolved;
    let tabs = [];
    try {
      tabs = await entry.session.tabs({ timeoutMs: 1200 });
    } catch {
      tabs = [];
    }
    const activeTab = tabs.find(t => t.id === targetId) ?? null;
    let url = String(activeTab?.url ?? '');
    let title = String(activeTab?.title ?? '');
    let canGoBack = false;
    let canGoForward = false;
    let dialog = null;

    const cdpSid = room.activeCdp?.targetId === targetId
      ? room.activeCdp.cdpSessionId
      : entry.connection.sessions?.get(String(targetId))?.sessionId;
    if (cdpSid) {
      const dlg = entry.connection.dialogs?.get(cdpSid);
      if (dlg) dialog = { type: String(dlg.type ?? 'alert'), message: String(dlg.message ?? '') };
      if (!dlg && entry.connection.connected) {
        try {
          const hist = await entry.connection.send('Page.getNavigationHistory', {}, { sessionId: cdpSid, timeoutMs: 800 });
          const entries = Array.isArray(hist?.entries) ? hist.entries : [];
          const idx = Number(hist?.currentIndex ?? -1);
          canGoBack = idx > 0;
          canGoForward = idx >= 0 && idx < entries.length - 1;
          if (idx >= 0 && entries[idx]) {
            if (entries[idx].url) url = String(entries[idx].url);
            if (entries[idx].title) title = String(entries[idx].title);
          }
        } catch {
          // Navigation history may race with page load; keep tab metadata.
        }
      }
    }

    const persistent = record.persistent === true;
    return {
      active: true,
      instanceId: String(record.instanceId ?? ''),
      manual: browserControl?.isManual?.() === true || record.inputOwner === 'manual',
      profileMode: persistent ? 'persistent' : 'temporary',
      persistent,
      profileDir: String(record.profileDir ?? ''),
      persistentProfile,
      targetId: String(targetId),
      url,
      title,
      tabs: tabs.map(t => ({ id: String(t.id), title: String(t.title || t.url || '标签页'), url: String(t.url || '') })),
      canGoBack,
      canGoForward,
      dialog,
      quality: room.qualityKey,
      streamBackend: room.nativeActive ? (room.bounds?.backend || 'dxgi') : 'cdp-screencast',
      codec: room.nativeActive ? (room.bounds?.codec || 'jpeg') : 'jpeg',
      encoder: room.nativeActive ? (room.bounds?.encoder || '') : '',
      directInput: Boolean(room.nativeActive && room.bounds?.directInput),
    };
  }

  function scheduleMetaRefresh(room, delayMs = 60) {
    if (room.metaTimer !== null || room.clients.size === 0) return;
    if (resolveSession?.(room.sessionId)?.browserControl?.isManual?.()) delayMs = Math.max(delayMs, 180);
    room.metaTimer = setTimeout(() => {
      room.metaTimer = null;
      if (room.clients.size === 0 || disposed) return;
      const resolved = resolveSession?.(room.sessionId) ?? null;
      void collectMeta(room, resolved).then((meta) => {
        if (room.clients.size > 0 && !disposed) broadcastMeta(room, meta);
      }).catch(err => logger?.debug?.('computer-use: browser-stream meta refresh failed: %s', String(err?.message ?? err)));
    }, delayMs);
    room.metaTimer.unref?.();
  }

  async function stopScreencast(room) {
    if (room.fallbackTimer !== null) {
      clearTimeout(room.fallbackTimer);
      room.fallbackTimer = null;
    }
    const active = room.activeCdp;
    room.activeCdp = null;
    if (!active) return;
    clearTimeout(active.crispTimer);
    for (const off of active.unsubs) {
      try { off(); } catch { /* ignore */ }
    }
    if (active.started && active.connection?.connected) {
      try {
        await active.connection.send('Page.stopScreencast', {}, { sessionId: active.cdpSessionId, timeoutMs: 800 });
      } catch {
        // Target or connection may already be closed.
      }
    }
  }

  function deliverFrame(room, bytes, packetType, width, height, flagsOrManual) {
    room.frameSeq = (room.frameSeq + 1) & 0xffff;
    const seq = room.frameSeq;
    const header = packHeader(packetType, flagsOrManual, width, height, seq, bytes.length);
    if (packetType === PACKET_H264_KEY) {
      room.lastKeyframe = { header, bytes, width, height, packetType };
      room.lastFrame = room.lastKeyframe;
    } else if (packetType === PACKET_JPEG || packetType === PACKET_PNG) {
      room.lastFrame = { header, bytes, width, height, packetType };
    }

    let deliveredAny = false;
    for (const client of room.clients) {
      if (client.closed) continue;
      if (!client.ws && (!client.res || client.res.destroyed || client.res.writableEnded)) continue;
      if (pendingBytesOf(client) > MAX_SOCKET_BACKLOG_BYTES) continue;
      if (writePacket(client, header, bytes)) {
        deliveredAny = true;
      }
    }
    return deliveredAny;
  }

  async function ensureScreencast(room, forceRestart = false) {
    if (disposed || room.clients.size === 0) {
      stopNative(room);
      await stopScreencast(room);
      return;
    }
    const resolved = resolveSession?.(room.sessionId) ?? null;
    if (!resolved) {
      stopNative(room);
      await stopScreencast(room);
      room.lastFrame = null;
      room.lastKeyframe = null;
      broadcastMeta(room, await collectMeta(room, null));
      return;
    }

    const { entry, record, targetId, browserControl } = resolved;
    const instanceId = String(record.instanceId ?? '');
    if (room.nativeInstanceId !== instanceId) {
      stopNative(room);
      room.nativeInstanceId = instanceId;
      room.nativeFailed = false;
    }
    const useTier1Native = Boolean(
      Number(record.childSessionId) > 0 && streamerExe && !room.nativeFailed && room.qualityKey !== 'lossless',
    );
    const manual = browserControl?.isManual?.() === true || record.inputOwner === 'manual';
    if (!useTier1Native && room.native) stopNative(room);

    const quality = room.qualityKey;
    const { maxW, maxH } = room;
    const profile = {
      maxWidth: quality === 'high' ? Math.max(1440, maxW) : maxW,
      maxHeight: quality === 'high' ? Math.max(810, maxH) : maxH,
      ...QUALITY_PROFILES[quality],
    };
    const profileKey = `${useTier1Native ? 'native' : quality}/${profile.maxWidth}/${profile.maxHeight}`;
    const same = !forceRestart
      && room.activeCdp !== null
      && room.activeCdp.connection === entry.connection
      && room.activeCdp.targetId === targetId
      && room.activeCdp.profileKey === profileKey
      && room.activeCdp.started;
    if (same) {
      if (useTier1Native && room.native) {
        room.native.command('config', nativeStreamConfig(room, manual));
      }
      return;
    }
    if (room.starting) {
      room.needsReconcile = true;
      return;
    }
    room.starting = true;
    room.needsReconcile = false;

    try {
      await stopScreencast(room);
      if (disposed || room.clients.size === 0) return;

      const cdpSessionId = await entry.session.prepare(targetId, ['Page'], { timeoutMs: 2500 });
      if (disposed || room.clients.size === 0) return;

      let receivedFrameForTarget = false;
      const unsubs = [];
      const active = {
        connection: entry.connection,
        cdpSessionId,
        targetId,
        profileKey,
        packetType: profile.format === 'png' ? PACKET_PNG : PACKET_JPEG,
        unsubs,
        started: false,
      };
      room.activeCdp = active;

      for (const ev of ['Page.frameNavigated', 'Page.navigatedWithinDocument', 'Page.loadEventFired', 'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed']) {
        unsubs.push(entry.connection.on(ev, (_params, eventSid) => {
          if (room.activeCdp !== active) return;
          if (eventSid && eventSid !== cdpSessionId) return;
          scheduleMetaRefresh(room, 40);
        }));
      }
      for (const ev of ['Target.targetCreated', 'Target.targetDestroyed']) {
        unsubs.push(entry.connection.on(ev, () => {
          if (room.activeCdp !== active) return;
          scheduleMetaRefresh(room, 80);
          setTimeout(() => { void ensureScreencast(room, false); }, 100).unref?.();
        }));
      }
      void entry.connection.send('Target.setDiscoverTargets', { discover: true }, { timeoutMs: 1500 }).catch(() => {});

      if (useTier1Native) {
        if (!room.native) {
          const proc = startStreamer(streamerExe, record.childSessionId, {
            logger,
            onBounds: (bounds) => {
              if (room.native !== proc) return;
              room.bounds = bounds;
              if (room.nativeActive) {
                room.lastMetaJson = '';
                scheduleMetaRefresh(room, 20);
              }
            },
            onFrame: (frame) => {
              if (room.native !== proc || !room.nativeRunning || !room.bounds) return;
              if (!room.nativeActive) {
                room.nativeActive = true;
                room.lastMetaJson = '';
                scheduleMetaRefresh(room, 20);
              }
              const curManual = browserControl?.isManual?.() === true || record.inputOwner === 'manual';
              const pType = frame.type === PACKET_H264_KEY || frame.type === PACKET_H264_DELTA ? frame.type : PACKET_JPEG;
              const baseFlags = typeof frame.flags === 'number' ? (frame.flags & ~1) : (pType === PACKET_H264_KEY ? 2 : 0);
              deliverFrame(room, frame.bytes, pType, frame.width, frame.height, baseFlags | (curManual ? 1 : 0));
            },
            onExit: () => {
              if (room.native !== proc) return;
              room.native = null;
              room.nativeRunning = false;
              room.nativeActive = false;
              room.nativeFailed = true;
              if (!disposed && room.clients.size > 0) void ensureScreencast(room, true);
            },
          });
          room.native = proc;
          room.nativeRunning = true;
          proc.command('resume', nativeStreamConfig(room, manual));
        } else {
          room.native.command('config', nativeStreamConfig(room, manual));
        }
        active.started = true;
        const meta = await collectMeta(room, resolved);
        room.lastMetaJson = '';
        broadcastMeta(room, meta);
        return;
      }

      const captureStill = async (initial, revision) => {
        if (room.activeCdp !== active || !room.clients.size || !entry.connection.connected) return;
        const png = initial && profile.format === 'png';
        const shot = await entry.connection.send('Page.captureScreenshot', {
          format: png ? 'png' : 'jpeg', ...(png ? {} : { quality: 92 }), fromSurface: true, captureBeyondViewport: false,
        }, { sessionId: cdpSessionId, timeoutMs: 2500 });
        if (room.activeCdp !== active || active.revision !== revision || !shot?.data) return;
        deliverFrame(room, Buffer.from(shot.data, 'base64'), png ? PACKET_PNG : PACKET_JPEG,
          active.width || 1600, active.height || 900, browserControl?.isManual?.() === true || record.inputOwner === 'manual');
      };
      active.revision = 0;
      unsubs.push(entry.connection.on('Page.screencastFrame', (params, eventSid) => {
        if (room.activeCdp !== active || eventSid !== cdpSessionId) return;
        if (room.clients.size === 0 || disposed) return;
        const ackId = params?.sessionId;
        // Immediate Ack keeps Chromium's compositor pipeline running at full rate without stalling.
        if (ackId != null && room.activeCdp === active && entry.connection.connected) {
          void entry.connection.send('Page.screencastFrameAck', { sessionId: ackId }, {
            sessionId: cdpSessionId, timeoutMs: 1500,
          }).catch(() => {});
        }
        if (!active.started || typeof params?.data !== 'string' || !params.data) return;
        receivedFrameForTarget = true;
        const revision = ++active.revision;
        const isManual = browserControl?.isManual?.() === true || record.inputOwner === 'manual';
        clearTimeout(active.crispTimer);
        if (quality === 'smooth') {
          active.crispTimer = setTimeout(() => void captureStill(false, revision).catch(() => {}), isManual ? 1200 : 350);
          active.crispTimer.unref?.();
        }
        if (room.fallbackTimer !== null) {
          clearTimeout(room.fallbackTimer);
          room.fallbackTimer = null;
        }
        const meta = params?.metadata ?? {};
        const width = Math.round(Number(meta.deviceWidth || 1600));
        const height = Math.round(Number(meta.deviceHeight || 900));
        active.width = width;
        active.height = height;
        if (width > 0 && height > 0) {
          browserControl?.noteViewport?.({ targetId, width, height });
        }
        const ready = [...room.clients].some(client => !client.closed && pendingBytesOf(client) <= MAX_SOCKET_BACKLOG_BYTES);
        if (ready) {
          const bytes = Buffer.from(params.data, 'base64');
          const actualType = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
            ? PACKET_PNG
            : PACKET_JPEG;
          deliverFrame(room, bytes, actualType, width, height, isManual);
        }
      }));

      const scParams = {
        format: profile.format,
        ...(profile.quality !== undefined ? { quality: profile.quality } : {}),
        maxWidth: profile.maxWidth,
        maxHeight: profile.maxHeight,
        everyNthFrame: profile.everyNthFrame,
      };
      await entry.connection.send('Page.startScreencast', scParams, { sessionId: cdpSessionId, timeoutMs: 2500 });
      active.started = true;

      room.fallbackTimer = setTimeout(() => {
        room.fallbackTimer = null;
        if (receivedFrameForTarget || room.activeCdp !== active || room.clients.size === 0 || !entry.connection.connected) return;
        void captureStill(true, 0).catch(() => {});
      }, INITIAL_FALLBACK_DELAY_MS);
      room.fallbackTimer.unref?.();

      const meta = await collectMeta(room, resolved);
      room.lastMetaJson = '';
      broadcastMeta(room, meta);
    } catch (error) {
      logger?.debug?.('computer-use: browser screencast start deferred: %s', String(error?.message ?? error));
      await stopScreencast(room);
      const latest = resolveSession?.(room.sessionId) ?? null;
      broadcastMeta(room, await collectMeta(room, latest));
    } finally {
      room.starting = false;
      const shouldReconcile = room.needsReconcile
        || room.qualityKey !== quality
        || room.maxW !== maxW
        || room.maxH !== maxH
        || !resolveSession?.(room.sessionId);
      room.needsReconcile = false;
      if (shouldReconcile && !disposed && room.clients.size > 0) void ensureScreencast(room);
    }
  }

  function startReconciler(room) {
    if (room.reconcileTimer !== null) return;
    room.reconcileTimer = setInterval(() => {
      if (disposed || room.clients.size === 0) {
        stopReconciler(room);
        return;
      }
      const resolved = resolveSession?.(room.sessionId) ?? null;
      if (!resolved) {
        if (room.activeCdp !== null || room.native !== null) {
          stopNative(room);
          void stopScreencast(room);
          room.lastFrame = null;
          room.lastKeyframe = null;
          void collectMeta(room, null).then(m => broadcastMeta(room, m)).catch(() => {});
        }
        return;
      }
      if (!room.activeCdp || room.activeCdp.targetId !== resolved.targetId || room.activeCdp.connection !== resolved.entry.connection) {
        void ensureScreencast(room, false);
      }
    }, RECONCILE_INTERVAL_MS);
    room.reconcileTimer.unref?.();
  }

  function stopReconciler(room) {
    if (room.reconcileTimer !== null) {
      clearInterval(room.reconcileTimer);
      room.reconcileTimer = null;
    }
    if (room.metaTimer !== null) {
      clearTimeout(room.metaTimer);
      room.metaTimer = null;
    }
  }

  /**
   * HTTP chunked binary stream handler (`GET /computer-use/browser-stream?sessionId=...`).
   * Works identically through Electron's `dsh-app://app/` protocol proxy and `dsh web`.
   */
  function attachClient(key, client, viewport) {
    const room = ensureRoom(key);
    if (!room.clients.size) Object.assign(room, viewport);
    room.clients.add(client);

    const summary = summarizeSession?.(key) ?? { active: false };
    sendJsonToClient(client, {
      type: 'meta',
      active: summary.active === true,
      instanceId: String(summary.instanceId ?? ''),
      manual: summary.manual === true,
      profileMode: String(summary.profileMode ?? ''),
      persistent: summary.persistent === true,
      profileDir: String(summary.profileDir ?? ''),
      persistentProfile: summary.persistentProfile ?? null,
      targetId: room.activeCdp?.targetId ?? '',
      url: '',
      title: '',
      tabs: [],
      canGoBack: false,
      canGoForward: false,
      dialog: null,
      quality: room.qualityKey,
      streamBackend: room.nativeActive ? (room.bounds?.backend || 'dxgi') : 'cdp-screencast',
      codec: room.nativeActive ? (room.bounds?.codec || 'jpeg') : 'jpeg',
      encoder: room.nativeActive ? (room.bounds?.encoder || '') : '',
      directInput: Boolean(room.nativeActive && room.bounds?.directInput),
    });

    const initial = room.lastKeyframe ?? room.lastFrame;
    if (initial && (room.activeCdp || room.nativeActive)) {
      writePacket(client, initial.header, initial.bytes);
    }
    if (room.nativeRunning) room.native?.requestKeyframe?.();

    client.heartbeat = setInterval(() => {
      if (client.closed || (!client.ws && (client.res?.destroyed || client.res?.writableEnded))) {
        clearInterval(client.heartbeat);
        return;
      }
      if (pendingBytesOf(client) < MAX_SOCKET_BACKLOG_BYTES) writePacket(client, HEARTBEAT_PACKET, null);
    }, HEARTBEAT_MS);
    client.heartbeat.unref?.();

    startReconciler(room);
    void ensureScreencast(room, false);
    scheduleMetaRefresh(room, 10);

    return () => {
      if (client.closed) return;
      client.closed = true;
      clearInterval(client.heartbeat);
      room.clients.delete(client);
      if (room.clients.size === 0) {
        stopReconciler(room);
        stopNative(room);
        void stopScreencast(room);
        rooms.delete(room.sessionId);
      }
    };
  }

  function handleStream(req, res, sessionId) {
    const key = String(sessionId ?? '');
    if (disposed || !key) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'sessionId is required' }));
      return false;
    }

    req.socket?.setNoDelay?.(true);
    res.setTimeout?.(0);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const client = { res, closed: false, heartbeat: null };
    const cleanup = attachClient(key, client, streamViewportFromRequest(req));
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.on('error', cleanup);
    return true;
  }

  function attachWsClient(sessionId, wsClient, viewport) {
    const key = String(sessionId ?? '');
    if (disposed || !key) return false;
    const client = { ws: wsClient, closed: false, heartbeat: null };
    const cleanup = attachClient(key, client, viewport);
    wsClient.onClose(cleanup);
    return true;
  }

  function ensureControlState(key) {
    let st = controlStates.get(key);
    if (!st) {
      st = { queue: Promise.resolve(), pendingMove: null, moveRunning: false };
      controlStates.set(key, st);
    }
    return st;
  }

  /**
   * HTTP control handler (`POST /computer-use/browser-control?sessionId=...`).
   */
  async function handleControl(sessionId, msg) {
    const key = String(sessionId ?? '');
    if (disposed || !key || !msg || typeof msg !== 'object') {
      return { ok: false, error: 'invalid control payload' };
    }
    const type = String(msg.type ?? '');

    if (type === 'keyframe') {
      rooms.get(key)?.native?.requestKeyframe?.();
      return { ok: true };
    }

    if (type === 'viewport') {
      const room = rooms.get(key);
      const size = streamViewport(msg.maxW, msg.maxH);
      if (room && (room.maxW !== size.maxW || room.maxH !== size.maxH)) {
        Object.assign(room, size);
        void ensureScreencast(room);
      }
      return { ok: true };
    }

    // Tier 1 GPU browser direct input fast path: route pointer/wheel/key/type directly to child-session SendInput.
    if (type === 'input') {
      const room = rooms.get(key);
      const action = String(msg.params?.action ?? '');
      if (room?.nativeActive && room.native && room.bounds?.directInput &&
          ['move', 'pointerMove', 'pointerDown', 'pointerUp', 'scroll', 'key', 'type'].includes(action)) {
        const resolved = resolveSession?.(key);
        if (resolved?.browserControl?.isManual?.()) {
          const b = room.bounds;
          const out = { action };
          let validCoords = true;
          if (action === 'move' || action === 'pointerMove' || action === 'pointerDown' || action === 'scroll') {
            if ([msg.params.x, msg.params.y].every(n => Number.isInteger(n) && n >= 0 && n <= 100000)) {
              out.x = b.x + Math.round((msg.params.x * Math.max(1, b.width - 1)) / 100000);
              out.y = b.y + Math.round((msg.params.y * Math.max(1, b.height - 1)) / 100000);
            } else validCoords = false;
          }
          if (validCoords) {
            if (action === 'pointerDown' && msg.params.button) out.button = String(msg.params.button);
            if (action === 'scroll') {
              out.dx = Number(msg.params.dx ?? 0) || 0;
              out.dy = Number(msg.params.dy ?? 0) || 0;
            }
            if (action === 'key') out.keys = String(msg.params.keys ?? msg.params.key ?? '');
            if (action === 'type') out.text = String(msg.params.text ?? '');
            if (room.native.sendInput(out)) return { ok: true };
          }
        }
      }
    }

    if (type === 'input' && msg.params?.action === 'scroll') {
      const resolved = resolveSession?.(key);
      if (!resolved?.browserControl?.isManual?.()) return { ok: false, error: '后台浏览器未接管' };
      const state = ensureControlState(key);
      queueStreamWheel(state, { ...msg.params, targetId: resolved.targetId, instanceId: resolved.record.instanceId }, params => {
        const current = resolveSession?.(key);
        if (current?.targetId === params.targetId && current.record.instanceId === params.instanceId) {
          return current.browserControl.handle({ kind: 'input', params });
        }
      });
      return { ok: true };
    }

    if (type === 'quality') {
      const qKey = String(msg.quality ?? '');
      if (!Object.prototype.hasOwnProperty.call(QUALITY_PROFILES, qKey)) {
        return { ok: false, error: 'unknown quality profile' };
      }
      const room = rooms.get(key);
      if (room && room.qualityKey !== qKey) {
        room.qualityKey = qKey;
        void ensureScreencast(room, true);
      }
      return { ok: true, quality: qKey };
    }

    if (type === 'closeBrowser') {
      const st = controlStates.get(key);
      if (st) {
        st.pendingMove = null;
        st.pendingWheel = null;
      }
      const outcome = await closeBrowser?.(key, { force: msg.force === true });
      notifyLifecycle(key);
      if (outcome && typeof outcome === 'object') return outcome;
      return { ok: true };
    }

    if (type === 'clearCookies') {
      if (typeof clearCookies !== 'function') {
        return { ok: false, error: '当前环境不支持清空 Cookie' };
      }
      const outcome = await clearCookies(key);
      const room = rooms.get(key);
      if (room && room.clients.size > 0) {
        room.lastMetaJson = '';
        scheduleMetaRefresh(room, 60);
      }
      pushSse(key);
      return outcome && typeof outcome === 'object' ? outcome : { ok: Boolean(outcome) };
    }

    // Coalesce high-frequency hover / drag pointer moves so latency never builds up.
    if (type === 'input' && (msg.params?.action === 'move' || msg.params?.action === 'pointerMove')) {
      const st = ensureControlState(key);
      st.pendingMove = msg.params;
      if (!st.moveRunning) {
        st.moveRunning = true;
        const drainMoves = async () => {
          try {
            while (st.pendingMove && !disposed) {
              const next = st.pendingMove;
              st.pendingMove = null;
              const resolved = resolveSession?.(key) ?? null;
              if (resolved?.browserControl) {
                await resolved.browserControl.handle({ kind: 'input', params: next })
                  .catch(err => logger?.debug?.('computer-use: browser-stream move failed: %s', String(err?.message ?? err)));
              }
            }
          } finally {
            st.moveRunning = false;
          }
        };
        void drainMoves();
      }
      return { ok: true };
    }

    const st = ensureControlState(key);
    const run = st.queue.then(async () => {
      if (disposed) return { ok: false, error: 'disposed' };
      const resolved = resolveSession?.(key) ?? null;
      if (!resolved?.browserControl) {
        return { ok: false, error: '后台浏览器未运行' };
      }
      const room = rooms.get(key);
      if (type === 'takeover' || type === 'return') {
        const result = await resolved.browserControl.handle({ kind: type });
        if (result?.ok) {
          if (room) {
            if (room.nativeRunning) {
              const nextManual = type === 'takeover';
              room.native?.command('mode', { manual: nextManual, maxFps: nextManual ? 120 : 60 });
            }
            room.lastMetaJson = '';
            const meta = await collectMeta(room, resolveSession?.(key) ?? null);
            broadcastMeta(room, meta);
          }
          const cursor = type === 'return' ? resolved.browserControl.takeCursorSync?.() : null;
          if (cursor) pushCursor(key, cursor);
          pushSse(key);
        }
        return result ?? { ok: false };
      }
      if (type === 'input') {
        const result = await resolved.browserControl.handle({ kind: 'input', params: msg.params ?? {} });
        const action = String(msg.params?.action ?? '');
        if (room && ['navigate', 'back', 'forward', 'reload', 'switchTab', 'newTab', 'closeTab', 'dialog'].includes(action)) {
          void ensureScreencast(room, false);
          scheduleMetaRefresh(room, 60);
        }
        if (result && result.ok === false && result.error && room) {
          broadcastJson(room, { type: 'error', message: String(result.error) });
        }
        return result ?? { ok: false };
      }
      return { ok: false, error: `unsupported control type: ${type}` };
    });
    st.queue = run.catch(() => {});
    return await run;
  }

  function pushSse(sessionId) {
    const key = String(sessionId);
    const set = sseSubscribers.get(key);
    if (!set || set.size === 0) return;
    const summary = summarizeSession?.(key) ?? { active: false };
    const line = `event: state\ndata: ${JSON.stringify(summary)}\n\n`;
    for (const res of [...set]) {
      if (res.destroyed || res.writableEnded) {
        set.delete(res);
        continue;
      }
      try { res.write(line); } catch { set.delete(res); }
    }
    if (set.size === 0) sseSubscribers.delete(key);
  }

  function handleEvents(req, res, sessionId) {
    const key = String(sessionId ?? '');
    if (!key || disposed) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'sessionId is required' }));
      return;
    }
    res.setTimeout?.(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    let set = sseSubscribers.get(key);
    if (!set) {
      set = new Set();
      sseSubscribers.set(key, set);
    }
    set.add(res);

    const summary = summarizeSession?.(key) ?? { active: false };
    try { res.write(`event: state\ndata: ${JSON.stringify(summary)}\n\n`); } catch { /* ignore */ }

    const keepalive = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(keepalive);
        return;
      }
      try { res.write(': keepalive\n\n'); } catch { clearInterval(keepalive); }
    }, SSE_KEEPALIVE_MS);
    keepalive.unref?.();

    const cleanup = () => {
      clearInterval(keepalive);
      set.delete(res);
      if (set.size === 0) sseSubscribers.delete(key);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
  }

  function notifyLifecycle(sessionId) {
    const key = String(sessionId);
    pushSse(key);
    const room = rooms.get(key);
    if (!room || room.clients.size === 0) return;
    room.lastMetaJson = '';
    const resolved = resolveSession?.(key) ?? null;
    if (!resolved) {
      if (room.metaTimer !== null) {
        clearTimeout(room.metaTimer);
        room.metaTimer = null;
      }
      room.lastFrame = null;
      room.lastKeyframe = null;
      stopNative(room);
      void stopScreencast(room);
      void collectMeta(room, null).then((meta) => {
        if (room.clients.size > 0 && !disposed) broadcastMeta(room, meta);
      }).catch(() => {});
      return;
    }
    void ensureScreencast(room, false);
    scheduleMetaRefresh(room, 40);
  }

  function notifyTargetSwitch(sessionId) {
    const key = String(sessionId);
    const room = rooms.get(key);
    if (!room || room.clients.size === 0) return;
    room.lastMetaJson = '';
    void ensureScreencast(room, false);
    scheduleMetaRefresh(room, 40);
  }

  function hasActiveViewers(sessionId) {
    const room = rooms.get(String(sessionId ?? ''));
    return Boolean(room && room.clients.size > 0);
  }

  function pushCursor(sessionId, event) {
    const room = rooms.get(String(sessionId));
    const resolved = resolveSession?.(String(sessionId));
    if (!room?.clients.size || !resolved || resolved.browserControl?.isManual?.() ||
        (event.targetId && room.activeCdp?.targetId && event.targetId !== room.activeCdp.targetId)) return;
    broadcastJson(room, { ...event, type: 'cursor', seq: ++room.cursorSeq });
  }

  function stats() {
    let viewers = 0;
    let streaming = 0;
    for (const room of rooms.values()) {
      viewers += room.clients.size;
      if (room.activeCdp?.started) streaming += 1;
    }
    return { rooms: rooms.size, viewers, streaming, sse: sseSubscribers.size };
  }

  function dispose() {
    disposed = true;
    for (const room of rooms.values()) {
      stopReconciler(room);
      stopNative(room);
      void stopScreencast(room);
      for (const client of room.clients) {
        client.closed = true;
        clearInterval(client.heartbeat);
        if (client.ws) client.ws.close();
        else try { client.res?.end(); } catch { /* ignore */ }
      }
      room.clients.clear();
    }
    rooms.clear();
    controlStates.clear();
    for (const set of sseSubscribers.values()) {
      for (const res of set) {
        try { res.end(); } catch { /* ignore */ }
      }
    }
    sseSubscribers.clear();
  }

  return {
    handleStream,
    attachWsClient,
    handleControl,
    handleEvents,
    notifyLifecycle,
    notifyTargetSwitch,
    pushCursor,
    hasActiveViewers,
    stats,
    dispose,
  };
}
