/**
 * 宿主侧的 frame 权威（方案 P1-4 / §4.4 的"单一派发服务"里可以先落地的部分）.
 *
 * `host-authority-registry.mjs` 回答"这个 token 还是不是同一个东西"；这一层回答另一个问题：
 * **一帧被采集回来之后，它凭什么变成一张可以据以落点的权威记录**。方案对这段的要求很硬：
 *
 *   * provider 保留真值（gdi/wgc/dxgi），不能把 PrintWindow 装作 DXGI，也不能反过来把 DXGI 记成窗口；
 *   * `imageToDesktop` 必须来自已有的 frame 投影约定（`sx = bounds.x + px / scale`），不另发明半像素规则；
 *   * 附件实际显示尺寸未知时**只能 preview**——绝不默认"附件大小等于编码大小"；
 *   * 采集（captured）→ 附件尺寸已知（admitted）→ 发行 token（committed），三步都不能跳；
 *   * 重新附图导致尺寸变化时发行新 token，旧 token 明确失效（由注册表负责）。
 *
 * 这一层不做的事：不派发输入、不判断批准、不持有写租约。它把"记录"翻译成注册表能接受的 v2 descriptor，
 * 并把 frameId ↔ token 的映射维护在**有界**的表里，避免长期运行时无限增长。
 */
import { buildFrameV2 } from './registry-dtos.mjs';

export const FRAME_AUTHORITY_CODES = Object.freeze([
  'OK',
  'FRAME_UNKNOWN',
  'PROVIDER_INVALID',
  'GEOMETRY_UNKNOWN',
  'MAPPING_UNKNOWN',
  'EXPIRED',
  'SESSION_MISMATCH',
  'TARGET_CHANGED',
  'PREVIEW_ONLY',
  'TOKEN_UNKNOWN',
]);

/** 方案里 provider 的真值；`printwindow` 是 GDI 的窗口路径，归到 `gdi/window`。 */
const PROVIDERS = Object.freeze({
  gdi: { provider: 'gdi', source: 'window' },
  printwindow: { provider: 'gdi', source: 'window' },
  wgc: { provider: 'wgc', source: 'window' },
  dxgi: { provider: 'dxgi', source: 'screen' },
});

const isPositive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;

/**
 * @param options.registry - `createHostRegistry(...)`
 * @param options.now - 注入时钟（与注册表同一个域）。
 * @param options.mappings - frameId → token 的上限（默认 256，与注册表 frame 容量一致）。
 * @param options.defaultTtlMs - recorded 没给 expiresAt 时的兜底寿命。
 */
export function createHostFrameAuthority({ registry, now = () => Date.now(), mappings = 256, defaultTtlMs = 5 * 60_000 } = {}) {
  if (registry === null || typeof registry?.commit !== 'function') throw new Error('createHostFrameAuthority needs a host registry');
  const byFrame = new Map();
  const counters = { recorded: 0, refused: 0, authorized: 0, denied: 0, attached: 0 };

  const remember = (frameId, token, state, extra = null) => {
    byFrame.set(String(frameId), { token, state, at: now(), ...(extra === null ? {} : { extra }) });
    while (byFrame.size > mappings) byFrame.delete(byFrame.keys().next().value);
  };

  /**
   * 附件真的落地之后，把它的**实际显示尺寸**写回这一帧。
   *
   * 这是"preview 变成 actionable"的唯一入口：在附件层报告尺寸之前，任何 token 都只能是预览，因为
   * 图像像素和桌面坐标之间的比例还没人说过。尺寸一旦报上来，就按 reattach 的规则处理——
   * 尺寸变了发新 token、旧 token 明确失效；尺寸没变就复用旧 token（映射仍然成立）。
   *
   * @param input.frameId - 宿主帧 id。
   * @param input.width / input.height - 附件**实际**显示尺寸。
   * @param input.session - 归属会话；错会话一律拒。
   */
  function noteAttachment({ frameId = '', width = 0, height = 0, session = '' } = {}) {
    const entry = byFrame.get(String(frameId));
    if (entry === undefined) return { ok: false, code: 'TOKEN_UNKNOWN', reason: 'no host frame was recorded for that frame id' };
    const w = Number(width);
    const h = Number(height);
    if (!isPositive(w) || !isPositive(h)) {
      counters.refused += 1;
      return { ok: false, code: 'MAPPING_UNKNOWN', reason: 'the attachment did not report a positive display size, so the frame stays a preview' };
    }
    const descriptor = entry.extra?.descriptor ?? null;
    if (descriptor === null) {
      counters.refused += 1;
      return { ok: false, code: 'FRAME_UNKNOWN', reason: 'that frame has no descriptor to update' };
    }
    const raster = descriptor.rasterSizePx ?? { width: 0, height: 0 };
    // 交付的图只可能是采集图的重采样，不可能是更大的：超出的"尺寸"来自别的图或占位图。
    if ((Number(raster.width) > 0 && w > Number(raster.width) + 2) || (Number(raster.height) > 0 && h > Number(raster.height) + 2)) {
      counters.refused += 1;
      return { ok: false, code: 'MAPPING_UNKNOWN', reason: `the attachment says ${w}x${h}, which cannot be a rescale of the ${raster.width}x${raster.height} raster` };
    }
    const priorSize = descriptor.attachedSizePx ?? descriptor.encodedSizePx;
    const m = descriptor.imageToDesktop;
    const next = {
      ...descriptor,
      attachedSizePx: { x: 0, y: 0, width: w, height: h },
      imageToDesktop:[m[0]*priorSize.width/w,m[1]*priorSize.height/h,m[2],m[3]*priorSize.width/w,m[4]*priorSize.height/h,m[5]],
      actionability: 'actionable',
      reasonCodes: [],
    };
    const attached = registry.reattach({ token: entry.token, session, descriptor: next });
    if (attached.ok !== true) {
      counters.refused += 1;
      return { ok: false, code: attached.code, reason: attached.reason, token: entry.token };
    }
    remember(frameId, attached.token, 'actionable', { descriptor: next });
    counters.attached += 1;
    return {
      ok: true,
      code: 'OK',
      token: attached.token,
      previous: attached.previous ?? null,
      reused: attached.reused === true,
      actionability: 'actionable',
    };
  }

  /**
   * 把一帧采集结果登记成权威记录。
   *
   * @param input.frameId - 宿主自己的帧 id（与 native 的 frame id 同源，但不作为跨会话权威）。
   * @param input.recorded - 采集结果：`{ hwnd, pid, processCreatedAt, bounds, scale, imageWidth, imageHeight,
   *   attachedWidth, attachedHeight, provider, capturedAt, expiresAt }`。缺什么就按缺什么处理，不补默认值。
   * @param input.gate - 旧路径的可用性判定（`{ ok }`）；为真表示内容复核通过。
   * @param input.session / input.generation - 会话与 producer 代次。
   */
  function noteFromFrame({ frameId = '', recorded = null, gate = null, session = '', generation = '', freshness = null } = {}) {
    const refuse = (code, reason) => { counters.refused += 1; return { ok: false, code, reason, token: '' }; };
    if (recorded === null || typeof recorded !== 'object') return refuse('FRAME_UNKNOWN', 'there is no capture record to stand behind');
    const providerName = String(recorded.provider ?? '').toLowerCase();
    const meta = PROVIDERS[providerName];
    if (meta === undefined) {
      return refuse('PROVIDER_INVALID', `provider "${providerName || '(none)'}" is not one of gdi/printwindow/wgc/dxgi, so neither its surface nor its mapping can be named`);
    }
    const bounds = recorded.bounds ?? null;
    if (bounds === null || !Number.isFinite(Number(bounds.width)) || !Number.isFinite(Number(bounds.height))
      || Number(bounds.width) <= 0 || Number(bounds.height) <= 0) {
      return refuse('GEOMETRY_UNKNOWN', 'the capture did not report a positive window rectangle, so no image pixel could be placed on the desktop');
    }
    const scale = Number(recorded.scale ?? 1);
    if (!Number.isFinite(scale) || scale <= 0) return refuse('GEOMETRY_UNKNOWN', `the capture reported scale ${String(recorded.scale)}; an unreadable scale is not 1`);

    const widthPx = isPositive(recorded.imageWidth) ? Number(recorded.imageWidth) : Number(bounds.width) * scale;
    const heightPx = isPositive(recorded.imageHeight) ? Number(recorded.imageHeight) : Number(bounds.height) * scale;
    if (widthPx <= 0 || heightPx <= 0) return refuse('GEOMETRY_UNKNOWN', 'the raster size came out non-positive');

    // 附件尺寸只有采集真的报告了才算已知：未知就是 preview，不默认等于编码尺寸。
    const attached = isPositive(recorded.attachedWidth) && isPositive(recorded.attachedHeight)
      ? { width: Number(recorded.attachedWidth), height: Number(recorded.attachedHeight) }
      : null;

    const capturedAt = Number.isFinite(Number(recorded.capturedAt)) ? Number(recorded.capturedAt) : now();
    const expiresAt = Number.isFinite(Number(recorded.expiresAt)) && Number(recorded.expiresAt) > now()
      ? Number(recorded.expiresAt)
      : now() + defaultTtlMs;

    const captured = registry.capture({
      kind: 'shot',
      session,
      producerGeneration: generation,
      target: Number(recorded.hwnd ?? 0) > 0 ? { hwnd: String(recorded.hwnd) } : null,
      ttlMs: Math.max(1_000, expiresAt - now()),
    });
    if (captured.ok !== true) return { ok: false, code: captured.code, reason: captured.reason, token: '' };

    if (attached !== null) {
      const admitted = registry.admitObservation({ observationId: captured.observationId, session, attachedSizePx: attached });
      if (admitted.ok !== true) return { ok: false, code: admitted.code, reason: admitted.reason, token: '', observationId: captured.observationId };
    }

    const built = buildFrameV2({
      observationId: captured.observationId,
      ownerSession: session,
      hostBootId: registry.bootId,
      producerGeneration: generation,
      provider: meta.provider,
      source: recorded.source ?? meta.source,
      target: {
        hwnd: String(recorded.hwnd ?? ''),
        ...(Number(recorded.pid ?? 0) > 0 ? { pid: Number(recorded.pid) } : {}),
        ...(recorded.processCreatedAt === undefined || recorded.processCreatedAt === null ? {} : { processCreatedAt: String(recorded.processCreatedAt) }),
      },
      topologyGeneration: `topo-${String(recorded.hwnd ?? '')}`,
      geometryRevision: Number.isFinite(Number(recorded.geometryRevision)) ? Number(recorded.geometryRevision) : 1,
      deviceGeneration: `device-${generation}`,
      sourceRectPx: recorded.sourceRectPx ?? { x: Number(bounds.x ?? 0), y: Number(bounds.y ?? 0), width: Number(bounds.width), height: Number(bounds.height) },
      cropRectSourcePx: recorded.cropRectSourcePx ?? { x: Number(bounds.x ?? 0), y: Number(bounds.y ?? 0), width: Number(bounds.width), height: Number(bounds.height) },
      rasterSizePx: { width: widthPx, height: heightPx },
      encodedSizePx: { width: widthPx, height: heightPx },
      attachedSizePx: attached,
      // 与 frame-projection 同一个约定：图像像素在窗口内的偏移要除以 scale，再加窗口原点。
      imageToDesktop: recorded.imageToDesktop ?? [1 / scale, 0, Number(bounds.x ?? 0), 0, 1 / scale, Number(bounds.y ?? 0)],
      pixelDigest: typeof recorded.pixelDigest === 'string' ? recorded.pixelDigest : '',
      bufferHandle: `cap:${String(frameId)}`,
      sample: { clockDomain: 'host:unix-ms', from: capturedAt, to: capturedAt, sourceSequence: String(frameId) },
      freshness: { schema: 'dsh.freshness/v1', status: freshness ?? (gate?.ok === true ? 'fresh' : 'stale'), sourceSequence: String(frameId) },
      actionability: null,
      reasonCodes: attached === null ? ['MAPPING_UNKNOWN'] : [],
      expiresAt,
      now: now(),
    });
    if (built.ok !== true) {
      registry.invalidate(captured.observationId, { reason: `the frame descriptor was refused: ${built.code}` });
      return { ok: false, code: built.code === 'IDENTITY_REQUIRED' ? 'FRAME_UNKNOWN' : built.code, reason: built.reason, token: '' };
    }

    if(recorded.nativeSnapshot)built.dto.nativeSnapshot=structuredClone(recorded.nativeSnapshot);
    const committed = registry.commit({ observationId: captured.observationId, session, kind: 'frame', descriptor: built.dto });
    if (committed.ok !== true) {
      registry.invalidate(captured.observationId, { reason: `commit refused: ${committed.code}` });
      return { ok: false, code: committed.code, reason: committed.reason, token: '' };
    }
    counters.recorded += 1;
    remember(frameId, committed.token, built.dto.actionability, { descriptor: built.dto });
    return {
      ok: true,
      code: 'OK',
      token: committed.token,
      tokenDigest: committed.tokenDigest,
      observationId: captured.observationId,
      actionability: built.dto.actionability,
      mappingKnown: built.mappingKnown,
      provider: built.dto.provider,
      source: built.dto.source,
    };
  }

  /**
   * 派发前的联合检查：token + 会话 + 代次 + 目标窗口 + actionability。
   *
   * 缺 token 就是 `TOKEN_UNKNOWN`——**不回退**到 hwnd：方案明写"禁止 host 查不到就把坐标当裸桌面点执行"。
   */
  function authorize({ token = '', session = '', generation = '', hwnd = 0, forAction = true } = {}) {
    const deny = (code, reason) => { counters.denied += 1; return { ok: false, code, reason }; };
    if (!token) return deny('TOKEN_UNKNOWN', 'host mode needs a committed host frame token; a window handle is not one');
    const resolved = registry.resolve(token, { session, producerGeneration: generation, kind: 'frame', forAction });
    if (resolved.ok !== true) return deny(resolved.code, resolved.reason);
    if(forAction && resolved.descriptor?.freshness?.status!=='fresh')return deny('FRAME_STALE','the observation is not fresh');
    const wanted = Number(hwnd ?? 0);
    if (wanted > 0) {
      const actual = Number(resolved.descriptor?.target?.hwnd ?? 0);
      if (actual > 0 && actual !== wanted) {
        return deny('TARGET_CHANGED', `that token was committed for hwnd ${actual}, the call names ${wanted}`);
      }
    }
    counters.authorized += 1;
    return { ok: true, code: 'OK', token, tokenDigest: resolved.tokenDigest, descriptor: resolved.descriptor };
  }

  /** frameId → token 的映射（有界），让 observe 的调用方还能用自己熟悉的 id。 */
  function tokenFor(frameId) {
    const entry = byFrame.get(String(frameId));
    return entry === undefined ? '' : entry.token;
  }

  function forget(frameId) {
    return byFrame.delete(String(frameId));
  }

  function stats() {
    return {
      authority: 'host frame (v2 descriptor)',
      mappedFrames: byFrame.size,
      limits: { mappings },
      counters: { ...counters },
      registry: registry.stats(),
    };
  }

  return { noteFromFrame, noteAttachment, authorize, tokenFor, forget, stats };
}

// --- Frame use gate ---
/**
 * Frame gate before dispatch（方案 P1-4.6 第 4 步，宿主侧能独立判定的部分）.
 *
 * Two questions can be answered without touching the desktop again:
 *
 *   * was this frame ever shown to this conversation, and did it carry geometry?
 *   * is it still recent enough for a click whose coordinates were measured on it?
 *
 * The geometry comparison against the *current* window needs a live enumeration and stays a separate
 * step; this module deliberately does not pretend to do it. What it does do is stop the two silent
 * failures: citing a frame nobody recorded, and clicking on a frame from a minute ago.
 */
export const FRAME_GATE_CODES = ['OK', 'OK_NO_GEOMETRY', 'FRAME_UNKNOWN', 'FRAME_TOO_OLD', 'FRAME_NO_GEOMETRY', 'FRAME_CLOCK_INSANE'];

/**
 * @param frame - the record from `refs.getFrame(...)`, or null.
 * @param now - current time (ms).
 * @param maxAgeMs - how old a frame may be for a click (default 2000).
 */
export function gateFrameUse({ frame, now = Date.now(), maxAgeMs = 2_000, requireGeometry = false } = {}) {
  if (frame === null || frame === undefined) {
    return {
      ok: false,
      code: 'FRAME_UNKNOWN',
      reason: 'this conversation has no record of that frame; capture the window again and cite the frame that capture returns',
    };
  }
  const hasGeometry = frame.bounds !== null && frame.bounds !== undefined && frame.hwnd !== null && frame.hwnd !== undefined;
  if (!hasGeometry && requireGeometry) {
    return {
      ok: false,
      code: 'FRAME_NO_GEOMETRY',
      reason: 'the frame was recorded without its window and geometry, so a point measured on it cannot be placed; capture again',
    };
  }
  const capturedAt = Number(frame.capturedAt);
  const at = Number(now);
  if (!Number.isFinite(capturedAt) || !Number.isFinite(at)) {
    return { ok: false, code: 'FRAME_CLOCK_INSANE', reason: 'the frame or the current time is not a number, so freshness cannot be argued' };
  }
  const age = at - capturedAt;
  if (age < 0) {
    return { ok: false, code: 'FRAME_CLOCK_INSANE', reason: `the frame claims to be ${-age} ms in the future` };
  }
  if (age > maxAgeMs) {
    return {
      ok: false,
      code: 'FRAME_TOO_OLD',
      reason: `the frame is ${Math.round(age)} ms old (limit ${maxAgeMs} ms); the window may have moved since, so capture again before clicking`,
    };
  }
  return {
    ok: true,
    code: hasGeometry ? 'OK' : 'OK_NO_GEOMETRY',
    reason: hasGeometry
      ? `frame recorded ${Math.round(age)} ms ago with its window and geometry`
      : `frame recorded ${Math.round(age)} ms ago, but without window geometry (strict mode would refuse it)`,
  };
}

// --- Frame live recheck ---
/**
 * Frame re-check against the live window list（方案 P1-4.6 第 4 步的最后一段）.
 *
 * `frame-gate` answers what can be judged without touching the desktop (is there a record, is it
 * recent). This answers the question that needs the desktop: **is the window still the same window,
 * in the same place, right now** — the check that turns "the frame was recent" into "the frame is
 * still true".
 *
 * It takes the enumeration as an argument rather than performing it, so the decision is testable and
 * the caller owns the cost of one extra `windows` call.
 */
export const FRAME_RECHECK_CODES = ['OK', 'FRAME_NO_LIVE_ROW', 'FRAME_GEOMETRY_CHANGED', 'FRAME_TARGET_GONE', 'FRAME_AMBIGUOUS', 'FRAME_NO_EVIDENCE'];

/**
 * @param frame - `{ hwnd, bounds }` recorded at capture time.
 * @param liveWindows - the current enumeration: `[{ hwnd, x, y, width, height }]`.
 * @param tolerance - allowed pixel drift per edge (default 0).
 */
export function recheckFrameAgainstLive({ frame, liveWindows, tolerance = 0 } = {}) {
  const deny = (code, reason) => ({ ok: false, code, reason, row: null });
  if (frame === null || typeof frame !== 'object' || frame.bounds === null || frame.bounds === undefined) {
    return deny('FRAME_NO_EVIDENCE', 'the frame carries no geometry, so it cannot be compared with the live window');
  }
  if (!Number.isFinite(Number(frame.hwnd)) || Number(frame.hwnd) === 0) {
    return deny('FRAME_NO_EVIDENCE', 'the frame does not name a window handle');
  }
  const rows = Array.isArray(liveWindows) ? liveWindows : [];
  const matches = rows.filter((row) => Number(row?.hwnd) === Number(frame.hwnd));
  if (matches.length === 0) {
    return deny('FRAME_TARGET_GONE', `window ${frame.hwnd} is not in the live window list; it may have closed, so observe again`);
  }
  if (matches.length > 1) {
    return deny('FRAME_AMBIGUOUS', `${matches.length} live windows share handle ${frame.hwnd}, so the frame cannot be attributed`);
  }
  const row = matches[0];
  for (const edge of ['x', 'y', 'width', 'height']) {
    const before = Number(frame.bounds[edge]);
    const after = Number(row[edge]);
    if (!Number.isFinite(before) || !Number.isFinite(after)) {
      return deny('FRAME_NO_LIVE_ROW', `the live window does not report its ${edge}, so the frame cannot be compared`);
    }
    if (Math.abs(after - before) > tolerance) {
      return deny('FRAME_GEOMETRY_CHANGED', `the window's ${edge} changed from ${before} to ${after} since the frame was captured`);
    }
  }
  return { ok: true, code: 'OK', reason: `window ${frame.hwnd} is live and its geometry is unchanged`, row };
}

/**
 * The landing point that a write should record as its scope: image pixels projected to the screen,
 * or the absolute coordinates when no frame was cited.
 * @returns `{ source: 'frame' | 'absolute', screen: {x,y} | null, image: {x,y} | null }`.
 */
export function landingScope({ projection = null, fallback = null } = {}) {
  if (projection !== null && projection?.ok === true && projection.screen !== null) {
    return { source: 'frame', screen: projection.screen, image: projection.image ?? null };
  }
  if (fallback !== null && Number.isFinite(Number(fallback.x)) && Number.isFinite(Number(fallback.y))) {
    return { source: 'absolute', screen: { x: Number(fallback.x), y: Number(fallback.y) }, image: null };
  }
  return { source: 'unknown', screen: null, image: null };
}
