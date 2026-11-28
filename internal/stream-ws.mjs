/**
 * Loopback-only RFC 6455 WebSocket fast path (`127.0.0.1:0`) for low-latency DSHF v2
 * video frames and 16-byte binary manual input packets (up to 250 Hz).
 *
 * Security:
 *  - Bound strictly to 127.0.0.1 (ephemeral port, lazy-started on first ticket).
 *  - Every connection requires a single-use 256-bit token minted over DSH's authenticated
 *    POST /computer-use/stream-ticket endpoint (15s TTL, constant-time verified, deleted on use).
 *  - Automatically degrades to same-origin HTTP chunked stream if blocked by environment/CSP.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { streamViewport } from './stream-input.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TICKET_TTL_MS = 15_000;
const MAX_TICKETS = 64;
const MAX_FRAME_BYTES = 1024 * 1024;
const BUTTON_NAMES = ['left', 'middle', 'right'];
const INPUT_OPS = ['', 'move', 'pointerMove', 'pointerDown', 'pointerUp', 'scroll'];

function isLoopbackAddr(addr) {
  const ip = String(addr ?? '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function wsFrameHeader(opcode, payloadLen) {
  if (payloadLen < 126) {
    const h = Buffer.allocUnsafe(2);
    h[0] = 0x80 | (opcode & 0x0f);
    h[1] = payloadLen;
    return h;
  }
  if (payloadLen < 65536) {
    const h = Buffer.allocUnsafe(4);
    h[0] = 0x80 | (opcode & 0x0f);
    h[1] = 126;
    h.writeUInt16BE(payloadLen, 2);
    return h;
  }
  const h = Buffer.allocUnsafe(10);
  h[0] = 0x80 | (opcode & 0x0f);
  h[1] = 127;
  h.writeUInt32BE(Math.floor(payloadLen / 0x100000000), 2);
  h.writeUInt32BE(payloadLen >>> 0, 6);
  return h;
}

function decodeDirectInput(buf) {
  if (buf.length < 16 || buf[0] !== 0x44 || buf[1] !== 0x49) return null; // 'DI'
  const action = INPUT_OPS[buf[2]];
  if (!action) return null;
  const meta = buf[3];
  const button = BUTTON_NAMES[meta & 0x03] ?? 'left';
  const modifiers = (meta >> 2) & 0x0f;
  const x = buf.readUInt32LE(4);
  const y = buf.readUInt32LE(8);
  const dx = buf.readInt16LE(12);
  const dy = buf.readInt16LE(14);
  if (action === 'pointerUp') return { type: 'input', params: { action: 'pointerUp' } };
  if (action === 'pointerDown') return { type: 'input', params: { action, x, y, button, modifiers } };
  if (action === 'scroll') return { type: 'input', params: { action, x, y, dx, dy, modifiers } };
  return { type: 'input', params: { action, x, y, modifiers } };
}

export function createStreamWsServer({ onConnect, onControl, onInput, logger } = {}) {
  const tickets = new Map();
  const sockets = new Set();
  let server = null;
  let port = 0;
  let startPromise = null;
  let disposed = false;

  function pruneTickets(now = Date.now()) {
    for (const [key, entry] of tickets) {
      if (entry.expiresAt <= now) tickets.delete(key);
    }
    while (tickets.size >= MAX_TICKETS) {
      const oldest = tickets.keys().next().value;
      if (oldest === undefined) break;
      tickets.delete(oldest);
    }
  }

  function consumeTicket(token, sessionId, channel) {
    pruneTickets();
    if (!token || typeof token !== 'string' || token.length > 128) return false;
    const given = Buffer.from(token, 'utf8');
    let matchedKey = null;
    for (const [key, entry] of tickets) {
      const expected = Buffer.from(key, 'utf8');
      if (expected.length === given.length && timingSafeEqual(expected, given)) {
        if (entry.sessionId === sessionId && entry.channel === channel && entry.expiresAt > Date.now()) {
          matchedKey = key;
        }
        break;
      }
    }
    if (!matchedKey) return false;
    tickets.delete(matchedKey); // single-use
    return true;
  }

  function wrapSocket(socket) {
    let closed = false;
    const closeListeners = new Set();

    function sendFrame(opcode, part1, part2) {
      if (closed || socket.destroyed || !socket.writable) return false;
      const len = (part1?.length ?? 0) + (part2?.length ?? 0);
      const frameHdr = wsFrameHeader(opcode, len);
      try {
        socket.cork?.();
        socket.write(frameHdr);
        if (part1?.length) socket.write(part1);
        if (part2?.length) socket.write(part2);
        socket.uncork?.();
        return true;
      } catch {
        closed = true;
        return false;
      }
    }

    const client = {
      sendBinary: (part1, part2) => sendFrame(0x2, part1, part2),
      sendPong: (payload) => sendFrame(0xa, payload),
      pendingBytes: () => socket.writableLength || 0,
      isClosed: () => closed || socket.destroyed,
      onClose: (fn) => { closeListeners.add(fn); },
      close: () => {
        if (closed) return;
        closed = true;
        try { socket.write(wsFrameHeader(0x8, 0)); } catch { /* ignore */ }
        try { socket.end(); } catch { /* ignore */ }
        for (const fn of closeListeners) { try { fn(); } catch { /* ignore */ } }
        closeListeners.clear();
      },
    };

    const markClosed = () => {
      if (closed) return;
      closed = true;
      sockets.delete(socket);
      for (const fn of closeListeners) { try { fn(); } catch { /* ignore */ } }
      closeListeners.clear();
    };
    socket.once('close', markClosed);
    socket.once('error', markClosed);
    return client;
  }

  function attachFrameReader(socket, client, channel, sessionId) {
    let pending = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = null;
    let fragLen = 0;

    function dispatchMessage(opcode, payload) {
      if (opcode === 0x2) {
        const decoded = decodeDirectInput(payload);
        if (decoded) {
          void Promise.resolve(onInput?.(channel, sessionId, decoded))
            .catch(err => logger?.debug?.('computer-use: stream-ws input failed: %s', String(err?.message ?? err)));
        }
        return;
      }
      if (opcode === 0x1) {
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
        if (msg && typeof msg === 'object') {
          void Promise.resolve(onControl?.(channel, sessionId, msg))
            .catch(err => logger?.debug?.('computer-use: stream-ws control failed: %s', String(err?.message ?? err)));
        }
      }
    }

    socket.on('data', (chunk) => {
      if (client.isClosed()) return;
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const b0 = pending[0];
        const b1 = pending[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (pending.length < 4) return;
          payloadLen = pending.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (pending.length < 10) return;
          const hi = pending.readUInt32BE(2);
          const lo = pending.readUInt32BE(6);
          if (hi > 0 || lo > MAX_FRAME_BYTES) { client.close(); return; }
          payloadLen = lo;
          offset = 10;
        }
        if (payloadLen > MAX_FRAME_BYTES) { client.close(); return; }
        const maskLen = masked ? 4 : 0;
        if (pending.length < offset + maskLen + payloadLen) return;
        const payload = Buffer.allocUnsafe(payloadLen);
        if (masked) {
          const m0 = pending[offset], m1 = pending[offset + 1], m2 = pending[offset + 2], m3 = pending[offset + 3];
          const base = offset + 4;
          for (let i = 0; i < payloadLen; i++) {
            const m = (i & 3) === 0 ? m0 : (i & 3) === 1 ? m1 : (i & 3) === 2 ? m2 : m3;
            payload[i] = pending[base + i] ^ m;
          }
        } else {
          pending.copy(payload, 0, offset, offset + payloadLen);
        }
        pending = pending.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x8) { client.close(); return; }
        if (opcode === 0x9) { client.sendPong(payload); continue; }
        if (opcode === 0xa) continue;

        if (opcode === 0x0) {
          if (!fragChunks) { client.close(); return; }
          fragLen += payload.length;
          if (fragLen > MAX_FRAME_BYTES) { client.close(); return; }
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks, fragLen);
            const op = fragOpcode;
            fragChunks = null; fragOpcode = 0; fragLen = 0;
            dispatchMessage(op, full);
          }
        } else if (!fin) {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragLen = payload.length;
        } else {
          dispatchMessage(opcode, payload);
        }
      }
    });
  }

  function ensureStarted() {
    if (disposed) return Promise.reject(new Error('stream-ws disposed'));
    if (port > 0 && server) return Promise.resolve(port);
    if (startPromise) return startPromise;
    startPromise = new Promise((resolveStart, rejectStart) => {
      const srv = createServer((_req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain' });
        res.end('Upgrade Required');
      });
      srv.on('upgrade', (req, socket) => {
        if (disposed || !isLoopbackAddr(socket.remoteAddress)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        let url;
        try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const key = req.headers['sec-websocket-key'];
        const token = url.searchParams.get('token') ?? '';
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const channel = url.searchParams.get('channel') ?? '';
        if (!key || !sessionId || (channel !== 'app' && channel !== 'browser') || !consumeTicket(token, sessionId, channel)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const accept = createHash('sha1').update(String(key).trim() + WS_GUID).digest('base64');
        socket.setNoDelay(true);
        socket.setKeepAlive?.(true, 15_000);
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        sockets.add(socket);
        const wsClient = wrapSocket(socket);
        const viewport = streamViewport(url.searchParams.get('maxW'), url.searchParams.get('maxH'));
        attachFrameReader(socket, wsClient, channel, sessionId);
        const attached = onConnect?.(channel, sessionId, wsClient, viewport);
        if (attached === false) wsClient.close();
      });
      srv.once('error', (err) => {
        startPromise = null;
        logger?.debug?.('computer-use: stream-ws listen failed: %s', err.message);
        rejectStart(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        server = srv;
        srv.unref?.();
        logger?.debug?.('computer-use: stream-ws listening on 127.0.0.1:%d', port);
        resolveStart(port);
      });
    });
    return startPromise;
  }

  async function mintTicket({ sessionId, channel }) {
    const sid = String(sessionId ?? '').trim();
    const ch = String(channel ?? '').trim();
    if (!sid || (ch !== 'app' && ch !== 'browser')) {
      return { ok: false, error: 'invalid sessionId or channel' };
    }
    const listenPort = await ensureStarted();
    pruneTickets();
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + TICKET_TTL_MS;
    tickets.set(token, { sessionId: sid, channel: ch, expiresAt });
    return { ok: true, wsUrl: `ws://127.0.0.1:${listenPort}/ws`, token, expiresAt };
  }

  function dispose() {
    disposed = true;
    tickets.clear();
    for (const sock of [...sockets]) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    if (server) {
      try { server.close(); } catch { /* ignore */ }
      server = null;
    }
    port = 0;
    startPromise = null;
  }

  return { mintTicket, dispose, get port() { return port; } };
}
