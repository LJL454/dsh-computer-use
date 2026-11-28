const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

export function createHumanCurve({
  fromX, fromY, toX, toY, speed = 'standard', maxDurationMs, reducedMotion = false,
}) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const distance = Math.hypot(dx, dy);
  const end = { x: Math.round(toX), y: Math.round(toY) };
  const nominal = distance < 40 ? 120 + 20 * distance / 40
    : distance <= 600 ? 140 + 140 * Math.log1p((distance - 40) / 100) / Math.log1p(5.6)
      : 280 + 140 * Math.min(1, Math.log(distance / 600) / Math.log(3));
  const durationMs = distance < 3 || reducedMotion || speed === 'off' ? 0
    : Math.round(clamp(nominal * (speed === 'fast' ? 0.65 : 1), 0, maxDurationMs ?? Infinity));
  const arc = Math.min(9, distance * 0.045);
  const overshoot = distance > 600 ? clamp(distance / 360, 2, 5) : 0;
  const pass = overshoot ? 0.88 : 1;
  function sampleAt(u) {
    if (!durationMs || u >= 1) return end;
    u = Math.max(0, u);
    let progress;
    if (u <= pass) {
      const t = u / pass;
      const eased = t * t * (6 + t * (-8 + 3 * t));
      progress = (distance + overshoot) * eased;
    } else {
      const t = (u - pass) / (1 - pass);
      progress = distance + overshoot * (1 - t * t * (3 - 2 * t));
    }
    const lateral = arc * Math.sin(Math.PI * u) ** 2;
    return {
      x: Math.round(fromX + (dx * progress - dy * lateral) / distance),
      y: Math.round(fromY + (dy * progress + dx * lateral) / distance),
    };
  }
  function toPoints(stepMs = 16) {
    const count = Math.max(1, Math.ceil(durationMs / Math.max(1, stepMs)));
    return Array.from({ length: count }, (_, i) => ({
      ...sampleAt((i + 1) / count),
      dtMs: Math.round(durationMs * (i + 1) / count) - Math.round(durationMs * i / count),
    }));
  }
  return { durationMs, sampleAt, toPoints };
}

export function generateHumanTrajectory({
  fromX, fromY, toX, toY, speed = 'standard', maxDurationMs,
  stepIntervalMs = 14, jitter = true, reducedMotion = false,
}) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const distance = Math.hypot(dx, dy);
  const end = { x: Math.round(toX), y: Math.round(toY) };
  if (distance < 3 || speed === 'off' || reducedMotion || maxDurationMs === 0) {
    return { durationMs: 0, points: [{ ...end, dtMs: 0 }] };
  }
  const nominal = distance < 20 ? clamp(35 + distance * 1.0, 35, 55)
    : speed === 'fast' ? clamp(40 + 5.5 * Math.sqrt(distance), 45, 110)
      : clamp(65 + 8.5 * Math.sqrt(distance), 80, 200);
  const durationMs = Math.max(0, Math.round(Math.min(nominal, maxDurationMs ?? nominal)));
  const count = Math.max(1, Math.ceil(durationMs / Math.max(1, stepIntervalMs)));
  const seed = Math.sin(fromX * 12.9898 + fromY * 78.233 + Date.now() % 10_000) * 43758.5453;
  const fraction = seed - Math.floor(seed);
  const offset = Math.min(36, distance * (0.03 + 0.04 * fraction)) * (fraction < 0.5 ? -1 : 1);
  const nx = -dy / distance;
  const ny = dx / distance;
  const points = [];
  for (let i = 1; i <= count; i++) {
    const u = i / count;
    const t = u ** 3 * (10 + u * (-15 + 6 * u));
    const a = 3 * (1 - t) ** 2 * t;
    const b = 3 * (1 - t) * t ** 2;
    const progress = a * 0.3 + b * 0.7 + t ** 3;
    const lateral = (a + b) * offset + (jitter ? 1.2 * Math.sin(i + seed) * Math.sin(Math.PI * u) : 0);
    const point = i === count ? end : {
      x: Math.round(fromX + dx * progress + nx * lateral),
      y: Math.round(fromY + dy * progress + ny * lateral),
    };
    points.push({ ...point, dtMs: Math.round(u * durationMs) - Math.round((i - 1) * durationMs / count) });
  }
  return { durationMs, points };
}

export function normalizeTrajectory(points, { x = 0, y = 0, width, height }) {
  return points.map(point => [
    Math.round(clamp((point.x - x) / Math.max(1, width - 1), 0, 1) * 100000),
    Math.round(clamp((point.y - y) / Math.max(1, height - 1), 0, 1) * 100000),
    point.dtMs ?? 0,
  ]);
}

export function cursorTrack(kind, button, from, trajectory, bounds) {
  const points = normalizeTrajectory(trajectory.points, bounds);
  return {
    kind, button, from: normalizeTrajectory([from], bounds)[0].slice(0, 2),
    to: points.at(-1).slice(0, 2), durationMs: trajectory.durationMs, points,
  };
}
