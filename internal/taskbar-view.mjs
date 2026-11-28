import { createInterface } from 'node:readline';

const OBSERVE_INTERVAL_MS = 400;
const CONTROL_INTERVAL_MS = 50;
const POST_ACTION_CAPTURE_DELAY_MS = 16;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const now = () => globalThis.performance.now();

function measure(samples, value) {
  if (Number.isFinite(value) && value >= 0) samples.push(Math.round(value));
  if (samples.length > 120) samples.shift();
}

function percentiles(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = ratio => sorted[Math.ceil(sorted.length * ratio) - 1];
  return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}

/** Stream frames; only an interactive task receives user input from its own viewer process. */
export function createTaskbarViews({ spawnView, capture }) {
  const views = new Map();
  function open({ sessionId, environmentId, title, control, onUserClose, captureFrame, onVisibilityChange }) {
    if (views.has(environmentId)) return views.get(environmentId).ready;
    const child = spawnView(title, typeof control === 'function');
    let visible = false, reading = false, timer, closed = false, manual = false;
    let transitioning = false, needImmediateFrame = false;
    let frameController, lastFrame;
    let signalReady;
    let lastCapture = 0, lastPaint = 0, lastInputAt = 0;
    const framesSent = [];
    const metrics = { takeoverMs: [], inputMs: [], captureMs: [], frameDeliveryMs: [], frameIntervalMs: [] };
    const samples = () => Object.fromEntries(Object.entries(metrics).map(([key, values]) => [key, percentiles(values)]));
    function schedule(delayMs) {
      clearTimeout(timer);
      if (!closed && visible && !transitioning) timer = setTimeout(() => { void update().catch(close); }, delayMs);
    }
    function notifyVisibility(shown) {
      if (typeof onVisibilityChange !== 'function') return;
      try { onVisibilityChange(shown); } catch { /* ignore */ }
    }
    const ready = new Promise(resolve => { signalReady = resolve; });
    const startup = setTimeout(() => { signalReady(false); close(); }, 6000);
    startup.unref?.();
    const lines = createInterface({ input: child.stdout });
    function close() {
      if (closed) return;
      const wasVisible = visible;
      closed = true;
      visible = false;
      clearTimeout(startup);
      signalReady(false);
      clearTimeout(timer);
      frameController?.abort();
      views.delete(environmentId);
      lines.close();
      child.stdin.end();
      if (wasVisible) notifyVisibility(false);
      if (manual) void Promise.resolve().then(() => control({ kind: 'input', params: { action: 'pointerUp' } })).catch(() => {});
    }
    function triggerRefresh() {
      if (closed || !visible || transitioning) return;
      lastFrame = undefined;
      if (reading) {
        needImmediateFrame = true;
        return;
      }
      clearTimeout(timer);
      void update().catch(close);
    }
    async function update() {
      if (closed || !visible || reading || transitioning) return;
      if (manual && pending.some(event => !motion(event))) {
        schedule(12);
        return;
      }
      reading = true;
      frameController = new AbortController();
      const { signal } = frameController;
      const started = now();
      lastCapture = started;
      try {
        let image;
        try {
          image = captureFrame
            ? await captureFrame(signal, { manual, lastInputAt })
            : await capture({ sessionId, environmentId, signal, ...(manual ? { manual: true, lastInputAt } : {}) });
        } catch { image = null; }
        if (manual) measure(metrics.captureMs, now() - started);
        if (closed || !visible || signal.aborted || transitioning) return;
        const frame = Buffer.isBuffer(image) && image.length <= MAX_FRAME_BYTES ? image : Buffer.alloc(0);
        if (frame.length === 0) return;
        const maxInFlight = manual ? 2 : 1;
        if (framesSent.length >= maxInFlight) return;
        if (captureFrame && lastFrame?.equals(frame)) return;
        if (captureFrame) lastFrame = frame;
        framesSent.push({ at: now(), manual });
        const length = Buffer.alloc(4);
        length.writeUInt32LE(frame.length);
        await new Promise(resolve => child.stdin.write(Buffer.concat([length, frame]), resolve));
      } finally {
        frameController = undefined;
        reading = false;
        if (closed || !visible || transitioning) return;
        if (needImmediateFrame) {
          needImmediateFrame = false;
          schedule(0);
        } else {
          schedule(manual ? Math.max(8, CONTROL_INTERVAL_MS - (now() - started)) : OBSERVE_INTERVAL_MS);
        }
      }
    }
    views.set(environmentId, { sessionId, close, ready, samples, refresh: triggerRefresh });
    child.once('close', close);
    child.once('error', close);
    child.stdin.on('error', () => { visible = false; clearTimeout(timer); });
    let processingInput = false;
    const pending = [];
    const motion = event => ['move', 'pointerMove'].includes(event?.params?.action);
    async function drain() {
      if (processingInput) return;
      processingInput = true;
      try {
        while (pending.length && !closed) {
          const event = pending.shift();
          if (event.kind === 'takeover' || event.kind === 'return') {
            transitioning = true;
            clearTimeout(timer);
            frameController?.abort();
            try {
              const ret = await control(event);
              if (closed) return;
              manual = ret?.ok && ret.manual === true;
              if (event.kind === 'takeover' && ret?.ok) {
                measure(metrics.takeoverMs, now() - event.queuedAt);
              }
              lastFrame = undefined;
              const packet = Buffer.alloc(4);
              packet.writeInt32LE(ret?.ok ? (manual ? -1 : -2) : -3);
              child.stdin.write(packet);
            } finally {
              transitioning = false;
            }
            if (visible && !closed) {
              clearTimeout(timer);
              if (reading) {
                needImmediateFrame = true;
              } else {
                void update().catch(close);
              }
            }
          } else if (manual) {
            lastInputAt = now();
            await control(event);
            measure(metrics.inputMs, now() - event.queuedAt);
            if (!closed && visible && !motion(event)) {
              if (reading) {
                needImmediateFrame = true;
              } else {
                schedule(POST_ACTION_CAPTURE_DELAY_MS);
              }
            }
          }
        }
      } finally {
        processingInput = false;
      }
    }
    function enqueue(event) {
      event.queuedAt = now();
      if (event.kind === 'takeover' || event.kind === 'return') {
        // Preempt observation frames and jump queued inputs so takeover/return responds immediately.
        transitioning = true;
        clearTimeout(timer);
        frameController?.abort();
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          if (pending[i].kind === 'input' || pending[i].kind === event.kind) pending.splice(i, 1);
        }
        pending.unshift(event);
        void drain().catch(close);
        return;
      }
      if (motion(event) && pending.at(-1)?.params?.action === event.params.action) pending.pop();
      if (pending.length >= 64) {
        // Drop queued gestures and clear any button already held in the child.
        pending.length = 0;
        pending.push({ kind: 'input', queuedAt: now(), params: { action: 'pointerUp' } });
        if (event.kind === 'input') return;
      }
      pending.push(event);
      void drain().catch(close);
    }
    function input(line) {
      if (typeof control !== 'function' || closed || line.length > 3000) return;
      if (line === 'takeover' || line === 'return') {
        if (visible || line === 'return') enqueue({ kind: line });
        return;
      }
      if (!visible) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.kind !== 'input') return;
      if (event.points) {
        if (!['left', 'right', 'middle'].includes(event.button) || !Array.isArray(event.points) ||
            event.points.length < 1 || event.points.length > 64 ||
            !event.points.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(n => Number.isInteger(n) && n >= 0 && n <= 100000))) return;
      } else if (event.params?.action === 'type') {
        const text = event.params.text;
        if (typeof text !== 'string' || text.length === 0 || text.length > 256 || text.includes('\0')) return;
      } else if (!['key', 'scroll', 'move', 'pointerDown', 'pointerMove', 'pointerUp'].includes(event.params?.action)) return;
      enqueue(event);
    }
    lines.on('line', line => {
      if (line === 'user-close' && !closed) {
        close();
        void Promise.resolve().then(() => onUserClose?.()).catch(() => {});
        return;
      }
      if (line === 'painted') {
        const sent = framesSent.shift();
        if (sent?.manual) {
          const at = now();
          measure(metrics.frameDeliveryMs, at - sent.at);
          if (lastPaint > 0 && at - lastPaint < 1000) measure(metrics.frameIntervalMs, at - lastPaint);
          lastPaint = at;
        }
        return;
      }
      if (line !== 'visible' && line !== 'hidden') { input(line); return; }
      clearTimeout(startup); signalReady(true);
      const shown = line === 'visible';
      if (visible === shown) return;
      visible = shown;
      notifyVisibility(shown);
      clearTimeout(timer);
      if (!visible) frameController?.abort();
      if (!visible && manual) {
        pending.length = 0;
        enqueue({ kind: 'input', params: { action: 'pointerUp' } });
      }
      if (visible && !transitioning) void update().catch(close);
    });
    return ready;
  }
  function close(sessionId, environmentId) {
    for (const [id, view] of views) {
      if ((!sessionId || view.sessionId === sessionId) && (!environmentId || id === environmentId)) view.close();
    }
  }
  function refresh(environmentId) {
    views.get(environmentId)?.refresh();
  }
  return { open, close, refresh, performance: id => views.get(id)?.samples() };
}
