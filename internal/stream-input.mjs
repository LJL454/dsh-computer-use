export function streamViewport(maxW, maxH) {
  const limit = (value, min, max, fallback) => Number(value) > 0
    ? Math.max(min, Math.min(max, Math.round(Number(value) / 16) * 16)) : fallback;
  return { maxW: limit(maxW, 640, 1600, 1280), maxH: limit(maxH, 360, 900, 720) };
}

export function streamViewportFromRequest(req) {
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
  return streamViewport(query.get('maxW'), query.get('maxH'));
}

export function queueStreamWheel(state, params, send) {
  const dx = Number(params.dx ?? 0);
  const dy = Number(params.dy ?? 0);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
  const pending = state.pendingWheel;
  const same = pending && pending.instanceId === params.instanceId && pending.targetId === params.targetId;
  state.pendingWheel = { ...params,
    dx: dx + (same ? pending.dx : 0),
    dy: dy + (same ? pending.dy : 0),
  };
  if (state.wheelRunning) return;
  state.wheelRunning = true;
  void (async () => {
    try {
      while (state.pendingWheel) {
        const next = state.pendingWheel;
        state.pendingWheel = null;
        await Promise.resolve(send(next)).catch(() => {});
      }
    } finally { state.wheelRunning = false; }
  })();
}
