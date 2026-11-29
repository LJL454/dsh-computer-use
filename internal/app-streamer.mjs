import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// Yield whole DSHF v1/v2 records; pipe chunks can end anywhere inside the header or payload.
// Packet types: 1=JPEG, 3=JSON bounds/handshake, 5=H.264 Annex-B keyframe, 6=H.264 Annex-B delta.
export function appStreamPackets(onPacket) {
  const header = Buffer.alloc(16);
  let headerUsed = 0;
  let payload = null;
  let used = 0;
  let length = 0;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (headerUsed < 16) {
        const count = Math.min(16 - headerUsed, chunk.length - offset);
        chunk.copy(header, headerUsed, offset, offset + count);
        offset += count;
        headerUsed += count;
        if (headerUsed < 16) return;
        length = header.readUInt32LE(12);
        const type = header[4];
        if (header.readUInt32BE(0) !== 0x44534846 || length === 0 || length > 8 * 1024 * 1024 ||
            (type !== 1 && type !== 3 && type !== 5 && type !== 6)) {
          throw new Error('invalid app-streamer record');
        }
      }
      const count = Math.min(length - used, chunk.length - offset);
      if (!used && count === length) payload = chunk.subarray(offset, offset + count);
      else {
        payload ??= Buffer.allocUnsafe(length);
        chunk.copy(payload, used, offset, offset + count);
      }
      offset += count;
      used += count;
      if (used === length) {
        onPacket(header[4], header[5], header.readUInt16LE(6), header.readUInt16LE(8), payload);
        headerUsed = used = 0;
        payload = null;
      }
    }
  };
}

export function startAppStreamer(exe, sessionId, { onFrame, onBounds, onExit, logger }) {
  const child = spawn(exe, ['--attach', String(sessionId), randomBytes(16).toString('hex'), String(process.pid)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stopping = false;
  let done = false;
  const closed = new Promise(resolve => child.once('close', resolve));
  let timer;
  const snapshotWaiters = [];
  const guardWaiters = new Map();
  let nextGuardRequest = 0;

  child.stderr.on('data', bytes => logger?.debug?.('computer-use: app streamer %s', bytes.toString().trim()));
  const feed = appStreamPackets((type, flags, width, height, bytes) => {
    if (type === 3) {
      const bounds = JSON.parse(bytes);
      if (Number.isInteger(bounds.guardRequestId)) {
        guardWaiters.get(bounds.guardRequestId)?.(bounds);
        return;
      }
      if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isInteger) ||
          bounds.width <= 0 || bounds.height <= 0 || !['dxgi', 'gdi'].includes(bounds.backend)) {
        throw new Error('invalid app-streamer desktop bounds');
      }
      onBounds(bounds);
    } else if (width && height) {
      clearTimeout(timer);
      if (type === 1 && (flags & 8) !== 0 && snapshotWaiters.length > 0) {
        // Dedicated JPEG snapshot response (strip 8-byte captureUs prefix if bit2 is set).
        const jpegBytes = (flags & 4) !== 0 && bytes.length > 8 ? bytes.subarray(8) : bytes;
        while (snapshotWaiters.length > 0) {
          const waiter = snapshotWaiters.shift();
          clearTimeout(waiter.timer);
          waiter.resolve({ width, height, bytes: jpegBytes });
        }
        return;
      }
      onFrame({ type, flags, width, height, bytes });
    }
  });
  child.stdout.on('data', chunk => {
    if (!stopping) try { feed(chunk); } catch (error) { fault(error); }
  });
  child.stdin.on('error', fault);
  child.once('error', error => { logger?.debug?.('computer-use: app streamer start failed: %s', error.message); finish(); });
  child.once('close', code => { logger?.debug?.('computer-use: app streamer exited: %s', code); finish(); });

  function flushSnapshots(value) {
    while (snapshotWaiters.length > 0) {
      const waiter = snapshotWaiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(value);
    }
  }

  function finish() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    flushSnapshots(null);
    for (const settle of guardWaiters.values()) settle(null);
    if (!stopping) onExit();
  }
  function fault(error) {
    if (!stopping && !done) logger?.debug?.('computer-use: app streamer failed: %s', error?.message);
    finish();
    child.kill();
  }
  function command(cmd, data = {}) {
    if (done || stopping || !child.stdin.writable) return false;
    if (cmd === 'pause' || cmd === 'resume') clearTimeout(timer);
    if (cmd === 'resume') {
      timer = setTimeout(() => fault(new Error('first frame timed out')), 8000).unref();
    }
    try {
      child.stdin.write(JSON.stringify({ cmd, ...data }) + '\n');
      return true;
    } catch {
      return false;
    }
  }
  function sendInput(params) {
    if (done || stopping || !params || typeof params !== 'object') return false;
    return command('input', params);
  }
  function requestKeyframe() {
    return command('keyframe');
  }
  function requestSnapshot(quality = 85, timeoutMs = 800) {
    if (done || stopping || !child.stdin.writable) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = snapshotWaiters.indexOf(waiter);
        if (idx >= 0) snapshotWaiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      waiter.timer.unref?.();
      snapshotWaiters.push(waiter);
      if (!command('snapshot', { quality })) {
        const idx = snapshotWaiters.indexOf(waiter);
        if (idx >= 0) snapshotWaiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        resolve(null);
      }
    });
  }
  function requestGuard(cmd, data = {}, timeoutMs = 1000) {
    if (done || stopping) return Promise.resolve(null);
    const requestId = ++nextGuardRequest;
    return new Promise(resolve => {
      const settle = value => {
        clearTimeout(timeout);
        guardWaiters.delete(requestId);
        resolve(value);
      };
      const timeout = setTimeout(() => settle(null), timeoutMs).unref();
      guardWaiters.set(requestId, settle);
      if (!command(cmd, { ...data, requestId })) settle(null);
    });
  }
  function stop() {
    if (done || stopping) return closed;
    command('stop');
    stopping = true;
    clearTimeout(timer);
    flushSnapshots(null);
    timer = setTimeout(() => child.kill(), 1000);
    timer.unref?.();
    return closed;
  }
  return { command, sendInput, requestKeyframe, requestSnapshot, requestGuard, stop };
}
