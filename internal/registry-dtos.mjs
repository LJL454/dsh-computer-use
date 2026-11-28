/**
 * The versioned registry DTOs（方案 P1-4 的 R2）.
 *
 * The plan asks for three shapes — observation, element, frame — with one property that matters more
 * than the field list: **an unknown field is `null` and it is named**. A registry that quietly fills
 * `pid: 0` or `dpi: 96` produces tokens that look verified and are not; that is how a click lands on
 * whatever inherited the handle.
 *
 * So every builder here:
 *
 *   * normalises each identity field to `known` or `null` (never a default),
 *   * collects the unknown-but-required ones into `missing`,
 *   * derives `actionable` from the *evidence*, not from optimism — a missing critical identity makes
 *     the element `not_actionable` with the reason attached,
 *   * and keeps the runtime id in its place: it is a *hint that may be reused*, never a global key
 *     (the plan says so explicitly, and `providerView`/`identityConstraints` carry the rest).
 *
 * There is no COM object anywhere in these DTOs: everything is plain data, so nothing can be
 * serialised across a thread by accident.
 */
export const REGISTRY_STATES = Object.freeze(['pending', 'committed', 'invalid', 'expired']);
export const ACTIONABILITY = Object.freeze(['actionable', 'not_actionable']);

/** A value that is either present, or `null` with the field named in `unknown`. */
function known(value, normalise = (one) => one) {
  if (value === undefined || value === null || value === '') return { value: null, known: false };
  const normalised = normalise(value);
  if (normalised === null || normalised === undefined || Number.isNaN(normalised)) return { value: null, known: false };
  return { value: normalised, known: true };
}

/**
 * Target identity. `processCreatedAt` is what tells a *new* process from a reused PID; without it a
 * pid is a guess, and the DTO says so instead of shipping the guess.
 *
 * @param input.hwnd / input.pid / input.processCreatedAt / input.imagePath / input.windowClass /
 *   input.windowGeneration
 */
export function targetIdentity({ hwnd, pid, processCreatedAt, imagePath, windowClass, windowGeneration } = {}) {
  const fields = {
    hwnd: known(hwnd, (one) => {
      const value = Number(one);
      return Number.isInteger(value) && value > 0 ? value : null;
    }),
    pid: known(pid, (one) => {
      const value = Number(one);
      return Number.isInteger(value) && value > 0 ? value : null;
    }),
    processCreatedAt: known(processCreatedAt, (one) => String(one)),
    imagePath: known(imagePath, (one) => String(one)),
    windowClass: known(windowClass, (one) => String(one)),
    windowGeneration: known(windowGeneration, (one) => String(one)),
  };
  const target = {};
  const unknown = [];
  for (const [name, field] of Object.entries(fields)) {
    target[name] = field.value;
    if (!field.known) unknown.push(name);
  }
  // 句柄 + 进程 + 进程创建时间才算"这扇窗到底是谁"；进程创建时间缺失时 pid 可以被复用。
  const critical = ['hwnd', 'pid', 'processCreatedAt', 'windowClass'];
  return { target, unknown, completeForAction: critical.every((name) => fields[name].known === true), critical };
}

/**
 * Build one observation DTO.
 *
 * @param input.id - opaque id (the host mints it; it is never derived from a window handle).
 * @param input.hostInstance / input.registryEpoch / input.ownerSession / input.originTurnId
 * @param input.producer - `{ role: 'observer' | 'light-read', generation }`.
 * @param input.queryFingerprint - hash of the query that produced it.
 * @param input.scopes - `{ atStart, atEnd, overlappingWrites }` (scopes, not raw ids, in later steps).
 * @param input.components - `['shot', 'tree', …]`.
 * @param input.expiresAt / input.byteSize
 */
export function buildObservation({
  id,
  hostInstance = '',
  registryEpoch = 1,
  ownerSession = '',
  originTurnId = null,
  target = null,
  producer = null,
  queryFingerprint = '',
  scopes = null,
  components = [],
  expiresAt = null,
  byteSize = 0,
} = {}) {
  const state = 'pending';
  const identity = target ?? targetIdentity({});
  const missing = [];
  if (typeof id !== 'string' || id === '') missing.push('id');
  if (typeof hostInstance !== 'string' || hostInstance === '') missing.push('hostInstance');
  if (typeof queryFingerprint !== 'string' || queryFingerprint === '') missing.push('queryFingerprint');
  const dto = {
    id: typeof id === 'string' && id !== '' ? id : null,
    hostInstance: typeof hostInstance === 'string' && hostInstance !== '' ? hostInstance : null,
    registryEpoch: Number.isInteger(Number(registryEpoch)) ? Number(registryEpoch) : 1,
    ownerSession: String(ownerSession ?? ''),
    originTurnId: originTurnId === null || originTurnId === undefined ? null : String(originTurnId),
    state,
    target: identity.target ?? null,
    producer: producer === null ? null : { role: String(producer.role ?? ''), generation: String(producer.generation ?? '') },
    queryFingerprint: typeof queryFingerprint === 'string' && queryFingerprint !== '' ? queryFingerprint : null,
    scopes: scopes === null ? { atStart: [], atEnd: [], overlappingWrites: [] } : scopes,
    components: Array.isArray(components) ? components.map(String) : [],
    // 没给就是未知（null），不能落成 0：0 是一个**已经过期**的真实时间（Number(null) === 0）。
    expiresAt: expiresAt === null || expiresAt === undefined || expiresAt === '' ? null : (Number.isFinite(Number(expiresAt)) ? Number(expiresAt) : null),
    byteSize: Math.max(0, Number(byteSize) || 0),
  };
  return { dto, missing: [...missing, ...(identity.unknown ?? [])], completeForAction: identity.completeForAction === true && missing.length === 0 };
}

/**
 * Build one element DTO and decide its actionability from the evidence.
 *
 * @param input.observationId / input.nodeId - opaque ids.
 * @param input.runtimeId - a hint; may be reused, so it is never the key.
 * @param input.originalPath - the provider path, not the display row number.
 * @param input.providerView / input.controlType / input.identityConstraints / input.requiredPatterns /
 *   input.geometry
 * @param input.pruned - the row only survived as a pruned display row.
 * @param input.observationComplete - whether the observation's own identity was complete.
 */
export function buildElement({
  observationId = '',
  nodeId = '',
  runtimeId = null,
  originalPath = [],
  providerView = '',
  controlType = '',
  identityConstraints = {},
  requiredPatterns = [],
  geometry = null,
  pruned = false,
  observationComplete = false,
} = {}) {
  const missing = [];
  if (typeof observationId !== 'string' || observationId === '') missing.push('observationId');
  if (typeof nodeId !== 'string' || nodeId === '') missing.push('nodeId');
  if (!Array.isArray(originalPath) || originalPath.length === 0) missing.push('originalPath');
  if (typeof controlType !== 'string' || controlType === '') missing.push('controlType');
  if (typeof providerView !== 'string' || providerView === '') missing.push('providerView');
  const patterns = Array.isArray(requiredPatterns) ? requiredPatterns.map(String) : [];
  if (patterns.length === 0) missing.push('requiredPatterns');

  let reason = '';
  if (pruned === true) reason = 'this row only survived as a pruned display row; the provider path is not recoverable from it';
  else if (observationComplete !== true) reason = 'the observation it belongs to is missing critical target identity (hwnd/pid/processCreatedAt/windowClass)';
  else if (missing.length > 0) reason = `required element identity is unknown: ${missing.join(', ')}`;
  const dto = {
    observationId: typeof observationId === 'string' && observationId !== '' ? observationId : null,
    nodeId: typeof nodeId === 'string' && nodeId !== '' ? nodeId : null,
    runtimeId: runtimeId === null || runtimeId === undefined ? null : String(runtimeId),
    originalPath: Array.isArray(originalPath) ? originalPath.map(String) : [],
    providerView: typeof providerView === 'string' && providerView !== '' ? providerView : null,
    controlType: typeof controlType === 'string' && controlType !== '' ? controlType : null,
    identityConstraints: typeof identityConstraints === 'object' && identityConstraints !== null ? { ...identityConstraints } : {},
    requiredPatterns: patterns,
    geometry: geometry === null ? null : { ...geometry },
    actionability: reason === '' ? 'actionable' : 'not_actionable',
  };
  if (reason !== '') dto.notActionableReason = reason;
  return { dto, missing, actionability: dto.actionability, reason };
}

/**
 * Build one frame DTO.
 *
 * A frame's job is to answer "which pixels, from where, at what time, and is the mapping known" — so
 * `mappingKnown` is derived from the geometry the capture actually reported, and a frame that cannot
 * answer it is explicitly not actionable rather than projectable by assumption.
 *
 * @param input.frameId / input.observationId / input.sourceGeneration / input.provider
 * @param input.target - `{ hwnd, monitor }`.
 * @param input.sourceRect / input.crop / input.dpi / input.topology
 * @param input.encodedSize / input.attachedSize / input.pixelDigest
 * @param input.sampledAt / input.verification
 */
export function buildFrame({
  frameId = '',
  observationId = '',
  sourceGeneration = '',
  provider = 'printwindow',
  target = null,
  sourceRect = null,
  crop = null,
  dpi = null,
  topology = null,
  encodedSize = null,
  attachedSize = null,
  pixelDigest = '',
  sampledAt = null,
  verification = [],
} = {}) {
  const missing = [];
  if (typeof frameId !== 'string' || frameId === '') missing.push('frameId');
  if (typeof observationId !== 'string' || observationId === '') missing.push('observationId');
  if (typeof sourceGeneration !== 'string' || sourceGeneration === '') missing.push('sourceGeneration');
  if (sourceRect === null || !Number.isFinite(Number(sourceRect?.width))) missing.push('sourceRect');
  if (sampledAt === null || sampledAt === undefined || sampledAt === '' || !Number.isFinite(Number(sampledAt))) missing.push('sampledAt');
  const mappingKnown = missing.length === 0;
  return {
    dto: {
      frameId: typeof frameId === 'string' && frameId !== '' ? frameId : null,
      observationId: typeof observationId === 'string' && observationId !== '' ? observationId : null,
      sourceGeneration: typeof sourceGeneration === 'string' && sourceGeneration !== '' ? sourceGeneration : null,
      provider: String(provider ?? '').toLowerCase() === 'wgc' ? 'wgc' : 'printwindow',
      target: target === null ? null : { hwnd: Number(target.hwnd ?? 0) || null, monitor: target.monitor === undefined ? null : target.monitor },
      sourceRect: sourceRect === null ? null : { ...sourceRect },
      crop: crop === null ? null : { ...crop },
      dpi: dpi === null ? null : { ...dpi },
      topology: topology === null ? null : { ...topology },
      encodedSize: encodedSize === null ? null : { ...encodedSize },
      attachedSize: attachedSize === null ? null : { ...attachedSize },
      pixelDigest: typeof pixelDigest === 'string' && pixelDigest !== '' ? pixelDigest : null,
      sampledAt: sampledAt === null || sampledAt === undefined || sampledAt === '' ? null : (Number.isFinite(Number(sampledAt)) ? Number(sampledAt) : null),
      verification: Array.isArray(verification) ? verification.map(String) : [],
      mappingKnown,
      actionability: mappingKnown ? 'actionable' : 'not_actionable',
    },
    missing,
    mappingKnown,
  };
}

/* ───────────────────────── FrameDescriptor v2（方案 P1-4 的 W03） ───────────────────────── */

/**
 * v2 frame descriptor 的拒绝码。与 v1 `buildFrame` 的 `missing[]` 相比，v2 的每个拒绝都带一个稳定 code：
 * 调用方要能区分"几何不合法"和"附件尺寸未知"，而不是统一当成"字段缺失"。
 */
export const FRAME_V2_CODES = Object.freeze([
  'OK',
  'SCHEMA_INVALID',
  'IDENTITY_REQUIRED',
  'PROVIDER_INVALID',
  'SOURCE_INVALID',
  'GEOMETRY_INVALID',
  'CROP_OUTSIDE_SOURCE',
  'TRANSFORM_INVALID',
  'MAPPING_UNKNOWN',
  'BUFFER_HANDLE_INVALID',
  'CLOCK_DOMAIN_MISSING',
  'FRESHNESS_MISSING',
  'ACTIONABILITY_REQUIRED',
  'EXPIRED',
]);

const V2_PROVIDERS = Object.freeze(['gdi', 'wgc', 'dxgi']);
const V2_SOURCES = Object.freeze(['window', 'screen']);

/** 64 位标识（HWND、进程创建时间/QPC）用十进制字符串承载，这里做 checked 转换。 */
export function parseDecimalInt64(value, { min = null, max = null } = {}) {
  const text = typeof value === 'number' ? (Number.isSafeInteger(value) ? String(value) : '') : String(value ?? '');
  if (!/^-?\d{1,20}$/.test(text)) return { ok: false, reason: `"${text}" is not a decimal integer string` };
  let parsed;
  try { parsed = BigInt(text); } catch { return { ok: false, reason: `"${text}" does not fit an Int64` }; }
  const low = BigInt(min ?? '-9223372036854775808');
  const high = BigInt(max ?? '9223372036854775807');
  if (parsed < low || parsed > high) return { ok: false, reason: `${text} is outside [${low}, ${high}]` };
  return { ok: true, text, value: parsed };
}

const sizeOfRect = (rect) => (rect === null || rect === undefined ? null : {
  x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height),
});

function rectIssue(rect, label) {
  if (rect === null || typeof rect !== 'object') return `${label} is missing`;
  for (const field of ['x', 'y', 'width', 'height']) {
    if (!Number.isFinite(Number(rect[field]))) return `${label}.${field} is not a finite number`;
  }
  if (Number(rect.width) <= 0 || Number(rect.height) <= 0) return `${label} has a non-positive size (${rect.width}x${rect.height})`;
  return '';
}

function sizeIssue(size, label) {
  if (size === null || typeof size !== 'object') return `${label} is missing`;
  if (!Number.isFinite(Number(size.width)) || !Number.isFinite(Number(size.height))) return `${label} needs finite width and height`;
  if (Number(size.width) <= 0 || Number(size.height) <= 0) return `${label} has a non-positive size (${size.width}x${size.height})`;
  return '';
}

/**
 * 构建 FrameDescriptor v2。
 *
 * 与 v1 的差别不是"字段更多"，而是**每一项都能被拒绝**：
 *
 *   * provider 保留 gdi/wgc/dxgi 三个真值，不再把除 wgc 以外的一律写成 `printwindow`——那会把
 *     DXGI 全屏采集伪装成窗口 PrintWindow，几何来源就错了；
 *   * `source` 明确 window/screen：屏幕坐标与窗口坐标不能靠猜；
 *   * source/crop/raster/encoded/attached 五层尺寸逐层校验（crop 必须在 source 内）；
 *   * `imageToDesktop` 必须是可逆的 6 元仿射矩阵，奇异矩阵等于没有映射；
 *   * 附件尺寸未知时 `mappingKnown=false` 且只能 `preview`——绝不默认"附件大小等于编码大小"。
 *
 * @returns `{ ok, code, reason, dto, mappingKnown, reasons }`
 */
export function buildFrameV2(input = {}) {
  const reasons = [];
  const deny = (code, reason) => ({ ok: false, code, reason, dto: null, mappingKnown: false, reasons: [...reasons, code] });

  if (input.schema !== undefined && input.schema !== 'dsh.frame/v2') return deny('SCHEMA_INVALID', `schema must be dsh.frame/v2, not ${String(input.schema)}`);
  for (const field of ['observationId', 'ownerSession', 'hostBootId', 'producerGeneration']) {
    if (typeof input[field] !== 'string' || input[field] === '') return deny('IDENTITY_REQUIRED', `${field} is required: a frame that cannot name its owner, host boot and producer generation cannot be resolved later`);
  }
  const provider = String(input.provider ?? '').toLowerCase();
  if (!V2_PROVIDERS.includes(provider)) return deny('PROVIDER_INVALID', `provider ${provider || '(none)'} is not one of ${V2_PROVIDERS.join('/')}`);
  const source = String(input.source ?? '').toLowerCase();
  if (!V2_SOURCES.includes(source)) return deny('SOURCE_INVALID', `source ${source || '(none)'} is not one of ${V2_SOURCES.join('/')}`);

  const target = input.target ?? null;
  let hwndText = null;
  if (source === 'window') {
    const hwnd = parseDecimalInt64(target?.hwnd, { min: 1 });
    if (hwnd.ok !== true) return deny('IDENTITY_REQUIRED', `a window frame needs a positive HWND as a decimal string: ${hwnd.reason}`);
    hwndText = hwnd.text;
    if (target?.processCreatedAt !== undefined && target?.processCreatedAt !== null) {
      const created = parseDecimalInt64(target.processCreatedAt);
      if (created.ok !== true) return deny('IDENTITY_REQUIRED', `target.processCreatedAt must be an Int64 decimal string: ${created.reason}`);
    }
    if (target?.pid !== undefined && target?.pid !== null && (!Number.isInteger(Number(target.pid)) || Number(target.pid) <= 0)) {
      return deny('IDENTITY_REQUIRED', 'target.pid must be a positive integer');
    }
  }

  const sourceRectPx = sizeOfRect(input.sourceRectPx);
  const cropRectSourcePx = sizeOfRect(input.cropRectSourcePx) ?? sourceRectPx;
  for (const [label, rect] of [['sourceRectPx', sourceRectPx], ['cropRectSourcePx', cropRectSourcePx]]) {
    const issue = rectIssue(rect, label);
    if (issue !== '') return deny('GEOMETRY_INVALID', issue);
  }
  if (cropRectSourcePx.x < sourceRectPx.x || cropRectSourcePx.y < sourceRectPx.y
    || cropRectSourcePx.x + cropRectSourcePx.width > sourceRectPx.x + sourceRectPx.width
    || cropRectSourcePx.y + cropRectSourcePx.height > sourceRectPx.y + sourceRectPx.height) {
    return deny('CROP_OUTSIDE_SOURCE', `the crop ${JSON.stringify(cropRectSourcePx)} is not inside the source ${JSON.stringify(sourceRectPx)}; a crop that runs past the surface would need pixels that were never captured`);
  }
  for (const [label, size] of [['rasterSizePx', input.rasterSizePx], ['encodedSizePx', input.encodedSizePx]]) {
    const issue = sizeIssue(size, label);
    if (issue !== '') return deny('GEOMETRY_INVALID', issue);
  }
  const attachedIssue = sizeIssue(input.attachedSizePx, 'attachedSizePx');
  const mappingKnown = attachedIssue === '';
  if (!mappingKnown) reasons.push('MAPPING_UNKNOWN');

  const matrix = Array.isArray(input.imageToDesktop) ? input.imageToDesktop.map(Number) : null;
  if (matrix === null || matrix.length !== 6 || !matrix.every(Number.isFinite)) {
    return deny('TRANSFORM_INVALID', 'imageToDesktop must be six finite numbers [a,b,c,d,e,f]');
  }
  // 2×3 仿射的排列是 [a,b,c,d,e,f]：x' = a·x + b·y + c，y' = d·x + e·y + f。
  // 所以线性部分是 [[a,b],[d,e]]，行列式 = a·e − b·d（不是 a·d − b·c：c/f 是平移，不参与奇异性）。
  const determinant = matrix[0] * matrix[4] - matrix[1] * matrix[3];
  if (!Number.isFinite(determinant) || determinant === 0) {
    return deny('TRANSFORM_INVALID', 'the image-to-desktop transform is singular, so two different image pixels would land on the same desktop point');
  }

  const bufferHandle = input.bufferHandle === undefined || input.bufferHandle === null ? null : String(input.bufferHandle);
  if (bufferHandle !== null) {
    // 这是私有能力句柄，不是模型可提交的路径：路径会让"一个字符串"变成一次文件读取。
    if (/^[a-zA-Z]:[\\/]/.test(bufferHandle) || bufferHandle.startsWith('/') || bufferHandle.startsWith('\\') || bufferHandle.includes('..')) {
      return deny('BUFFER_HANDLE_INVALID', `bufferHandle "${bufferHandle}" looks like a filesystem path; the handle is an opaque capability, not a path a model may name`);
    }
  }

  const sample = input.sample ?? null;
  if (sample === null || typeof sample !== 'object' || typeof sample.clockDomain !== 'string' || sample.clockDomain === '') {
    return deny('CLOCK_DOMAIN_MISSING', 'the sample must name its clockDomain; QPC ticks from two processes share no origin');
  }
  if (!Number.isFinite(Number(sample.from)) || !Number.isFinite(Number(sample.to)) || Number(sample.to) < Number(sample.from)) {
    return deny('CLOCK_DOMAIN_MISSING', 'the sample needs from/to in the same clock domain with from <= to');
  }

  const freshness = input.freshness ?? null;
  if (freshness === null || typeof freshness !== 'object' || typeof freshness.status !== 'string' || freshness.status === '') {
    return deny('FRESHNESS_MISSING', 'a frame without a freshness receipt cannot say whether it is still the desktop');
  }

  const expiresAt = input.expiresAt === undefined || input.expiresAt === null || input.expiresAt === '' ? null : Number(input.expiresAt);
  if (expiresAt === null || !Number.isFinite(expiresAt)) return deny('ACTIONABILITY_REQUIRED', 'a frame descriptor needs a finite expiresAt');
  if (Number.isFinite(Number(input.now)) && expiresAt <= Number(input.now)) return deny('EXPIRED', 'the frame is already expired at build time');

  const requested = input.actionability === undefined || input.actionability === null ? null : String(input.actionability);
  const actionability = requested === null ? (mappingKnown ? 'actionable' : 'preview') : requested;
  if (!['actionable', 'preview'].includes(actionability)) return deny('ACTIONABILITY_REQUIRED', `actionability ${actionability} is not actionable/preview`);
  if (actionability === 'actionable' && !mappingKnown) {
    return deny('MAPPING_UNKNOWN', 'the attachment never reported its final display size, so this frame may only preview');
  }
  const reasonCodes = Array.isArray(input.reasonCodes) ? input.reasonCodes.map(String) : [...reasons];
  if (actionability === 'preview' && reasonCodes.length === 0) {
    return deny('ACTIONABILITY_REQUIRED', 'a preview frame must carry at least one reasonCode; otherwise it reads as a silent downgrade');
  }

  const revisions = input.revisions !== undefined && input.revisions !== null && typeof input.revisions === 'object' ? { ...input.revisions } : {};
  for (const [name, value] of Object.entries(revisions)) {
    if (!Number.isFinite(Number(value))) return deny('IDENTITY_REQUIRED', `revision "${name}" is not a number`);
    revisions[name] = Number(value);
  }

  const dto = {
    schema: 'dsh.frame/v2',
    observationId: input.observationId,
    ownerSession: input.ownerSession,
    hostBootId: input.hostBootId,
    producerGeneration: input.producerGeneration,
    provider,
    source,
    target: source === 'window'
      ? {
        hwnd: hwndText,
        ...(target?.pid === undefined || target?.pid === null ? {} : { pid: Number(target.pid) }),
        ...(target?.processCreatedAt === undefined || target?.processCreatedAt === null ? {} : { processCreatedAt: String(target.processCreatedAt) }),
      }
      : {},
    topologyGeneration: input.topologyGeneration === undefined || input.topologyGeneration === null ? null : String(input.topologyGeneration),
    geometryRevision: Number.isFinite(Number(input.geometryRevision)) ? Number(input.geometryRevision) : null,
    deviceGeneration: input.deviceGeneration === undefined || input.deviceGeneration === null ? null : String(input.deviceGeneration),
    sourceRectPx,
    cropRectSourcePx,
    rasterSizePx: sizeOfRect({ x: 0, y: 0, ...input.rasterSizePx }),
    encodedSizePx: sizeOfRect({ x: 0, y: 0, ...input.encodedSizePx }),
    attachedSizePx: mappingKnown ? sizeOfRect({ x: 0, y: 0, ...input.attachedSizePx }) : null,
    imageToDesktop: matrix,
    pixelDigest: typeof input.pixelDigest === 'string' && input.pixelDigest !== '' ? input.pixelDigest : null,
    bufferHandle,
    sample: { clockDomain: String(sample.clockDomain), from: Number(sample.from), to: Number(sample.to), sourceSequence: sample.sourceSequence === undefined || sample.sourceSequence === null ? null : String(sample.sourceSequence) },
    freshness: { ...freshness },
    actionability,
    reasonCodes,
    revisions,
    expiresAt,
  };
  if (dto.pixelDigest === null) reasons.push('NO_PIXEL_DIGEST');
  return { ok: true, code: 'OK', reason: `a ${provider}/${source} frame with a ${mappingKnown ? 'known' : 'unknown'} attachment mapping`, dto, mappingKnown, reasons };
}

/** 独立复核一个 v2 descriptor（registry 与 native 两侧共用同一组不变量）。 */
export function validateFrameDescriptorV2(dto, { now = Date.now() } = {}) {
  if (dto === null || typeof dto !== 'object') return { ok: false, code: 'SCHEMA_INVALID', reason: 'there is no descriptor' };
  if (dto.schema !== 'dsh.frame/v2') return { ok: false, code: 'SCHEMA_INVALID', reason: `schema is ${String(dto.schema)}` };
  const rebuilt = buildFrameV2({ ...dto, now });
  if (rebuilt.ok !== true) return { ok: false, code: rebuilt.code, reason: rebuilt.reason };
  if (Number(dto.expiresAt) <= now) return { ok: false, code: 'EXPIRED', reason: 'the descriptor expired' };
  return { ok: true, code: 'OK', reason: 'v2 invariants hold', actionability: dto.actionability };
}

/** Whether a DTO may be committed: `pending` and complete, and not expired at `now`. */
export function canCommit(dto, now = Date.now()) {
  if (dto === null || dto === undefined) return { ok: false, code: 'REGISTRY_DTO_MISSING', reason: 'there is no DTO to commit' };
  if (dto.state !== 'pending') return { ok: false, code: 'REGISTRY_STATE_INVALID', reason: `only a pending DTO can be committed; this one is ${String(dto.state)}` };
  if (dto.expiresAt !== null && Number(dto.expiresAt) <= now) return { ok: false, code: 'REGISTRY_EXPIRED', reason: 'the observation expired before it was committed' };
  return { ok: true, code: 'OK', reason: 'pending and still live' };
}

/* ----------------------------------------------------------------- element v2 -- */

/**
 * ElementDescriptor v2 的拒绝码（方案 §4.2）。
 *
 * 与帧那组分开：元素的失败原因集中在"身份不够唯一"和"定位提示不足"，把它们混进 `GEOMETRY_INVALID`
 * 会让调用方去查尺寸，而真正的问题是"这个 runtimeId 属于另一个进程实例"。
 */
export const ELEMENT_V2_CODES = Object.freeze([
  'OK',
  'SCHEMA_INVALID',
  'IDENTITY_REQUIRED',
  'PROVIDER_VIEW_INVALID',
  'LOCATOR_MISSING',
  'REVISION_INVALID',
  'ACTIONABILITY_REQUIRED',
  'EXPIRED',
]);

const ELEMENT_PROVIDER_VIEWS = Object.freeze(['raw', 'control', 'content']);

const isPositiveInt = (value) => Number.isInteger(Number(value)) && Number(value) > 0;

/**
 * 构建 ElementDescriptor v2（方案 §4.2）。
 *
 * 与 v1（`buildElement`）的差别不是"字段更多"，而是**身份与查找提示分开**：
 *
 *   * `target.runtimeId` 是身份。PID 与 runtimeId 都会被复用，所以身份还要进程创建时间、视图与代次一起说；
 *   * `locatorHint` 只是"下次怎么更快找到它"，**不是**身份——一个 automationId 撞车的控件不该因此被当成同一个；
 *   * HWND 与 64 位创建时间用十进制字符串承载，先做 checked 转换，绝不把超出安全整数范围的 Int64 先转 Number；
 *   * 没有任何定位提示时仍然可以提交，但只能 `preview`（`LOCATOR_MISSING`）：能说"这是谁"不等于能再说"找到它"。
 */
export function buildElementV2(input = {}) {
  const reasons = [];
  const deny = (code, reason) => ({ ok: false, code, reason, dto: null, reasons: [...reasons, code] });
  if (input.schema !== undefined && input.schema !== 'dsh.element/v2') return deny('SCHEMA_INVALID', `schema must be dsh.element/v2, not ${String(input.schema)}`);
  for (const field of ['observationId', 'ownerSession', 'hostBootId', 'producerGeneration']) {
    if (typeof input[field] !== 'string' || input[field] === '') {
      return deny('IDENTITY_REQUIRED', `${field} is required: an element that cannot name its owner, host boot and producer generation cannot be resolved later`);
    }
  }
  const target = input.target ?? null;
  if (target === null || typeof target !== 'object') return deny('IDENTITY_REQUIRED', 'target is required');
  const hwnd = parseDecimalInt64(target.hwnd, { min: '1' });
  if (hwnd.ok !== true) return deny('IDENTITY_REQUIRED', `target.hwnd must be a positive decimal HWND: ${hwnd.reason}`);
  if (!isPositiveInt(target.pid)) return deny('IDENTITY_REQUIRED', 'target.pid must be a positive integer');
  if (typeof target.runtimeId !== 'string' || target.runtimeId === '') {
    return deny('IDENTITY_REQUIRED', 'target.runtimeId is the identity of an element; without it a name is only a guess');
  }
  const providerView = String(target.providerView ?? '').toLowerCase();
  if (!ELEMENT_PROVIDER_VIEWS.includes(providerView)) {
    return deny('PROVIDER_VIEW_INVALID', `target.providerView ${providerView || '(none)'} is not one of ${ELEMENT_PROVIDER_VIEWS.join('/')}`);
  }
  if (typeof target.controlType !== 'string' || target.controlType === '') return deny('IDENTITY_REQUIRED', 'target.controlType is required');
  if (target.processCreatedAt !== undefined && target.processCreatedAt !== null) {
    const created = parseDecimalInt64(target.processCreatedAt);
    if (created.ok !== true) return deny('IDENTITY_REQUIRED', `target.processCreatedAt must be an Int64 decimal string: ${created.reason}`);
  }

  const hint = input.locatorHint === undefined || input.locatorHint === null ? {} : input.locatorHint;
  if (typeof hint !== 'object') return deny('LOCATOR_MISSING', 'locatorHint must be an object when it is given');
  const automationId = typeof hint.automationId === 'string' && hint.automationId !== '' ? hint.automationId : null;
  const path = Array.isArray(hint.path)
    ? hint.path.map((one) => Number(one))
    : null;
  if (path !== null && (path.length === 0 || path.some((one) => !Number.isInteger(one) || one < 0))) {
    return deny('LOCATOR_MISSING', 'locatorHint.path must be a non-empty array of non-negative child indexes');
  }
  const exactRuntime = input.locatorHint?.runtimeId === target.runtimeId ? String(target.runtimeId) : null;
  const hasLocator = exactRuntime !== null || automationId !== null || (path !== null && path.length > 0);
  if (!hasLocator) reasons.push('LOCATOR_MISSING');

  const revisions = {};
  if (input.revisions !== undefined && input.revisions !== null) {
    if (typeof input.revisions !== 'object' || Array.isArray(input.revisions)) return deny('REVISION_INVALID', 'revisions must be an object of counters');
    for (const [key, value] of Object.entries(input.revisions)) {
      if (!Number.isFinite(Number(value))) return deny('REVISION_INVALID', `revisions.${key} is not a finite number`);
      revisions[String(key)] = Number(value);
    }
  }

  const requested = input.actionability === undefined || input.actionability === null ? null : String(input.actionability);
  const actionability = requested ?? (hasLocator ? 'actionable' : 'preview');
  if (!['actionable', 'preview'].includes(actionability)) return deny('ACTIONABILITY_REQUIRED', `actionability ${actionability} is not actionable/preview`);
  if (actionability === 'actionable' && !hasLocator) {
    return deny('LOCATOR_MISSING', 'an actionable element needs at least one locator hint (automationId or path); otherwise it can only be previewed');
  }
  const reasonCodes = Array.isArray(input.reasonCodes) ? input.reasonCodes.map(String) : [...reasons];
  if (actionability === 'preview' && reasonCodes.length === 0) {
    return deny('ACTIONABILITY_REQUIRED', 'a preview element must carry at least one reason code');
  }

  const sampledFrom = Number(input.sampledFrom);
  const sampledTo = Number(input.sampledTo);
  if (!Number.isFinite(sampledFrom) || !Number.isFinite(sampledTo) || sampledTo < sampledFrom) {
    return deny('IDENTITY_REQUIRED', 'sampledFrom/sampledTo must be finite, with from <= to: a sample spans several getters, an instant cannot describe it');
  }
  const expiresAt = input.expiresAt === undefined || input.expiresAt === null || input.expiresAt === '' ? null : Number(input.expiresAt);
  if (expiresAt === null || !Number.isFinite(expiresAt)) return deny('ACTIONABILITY_REQUIRED', 'an element descriptor needs a finite expiresAt');
  if (Number.isFinite(Number(input.now)) && expiresAt <= Number(input.now)) return deny('EXPIRED', 'the element descriptor is already expired at build time');

  const dto = {
    schema: 'dsh.element/v2',
    observationId: input.observationId,
    ownerSession: input.ownerSession,
    hostBootId: input.hostBootId,
    producerGeneration: input.producerGeneration,
    target: {
      hwnd: hwnd.text,
      pid: Number(target.pid),
      ...(target.processCreatedAt === undefined || target.processCreatedAt === null ? {} : { processCreatedAt: String(target.processCreatedAt) }),
      runtimeId: String(target.runtimeId),
      providerView,
      controlType: String(target.controlType),
    },
    locatorHint: {
      ...(exactRuntime === null ? {} : {runtimeId:exactRuntime}),
      ...(automationId === null ? {} : { automationId }),
      ...(path === null ? {} : { path }),
    },
    revisions,
    actionability,
    reasonCodes,
    sampledFrom,
    sampledTo,
    expiresAt,
  };
  return { ok: true, code: 'OK', reason: `an element with a ${hasLocator ? 'known' : 'missing'} locator`, dto, hasLocator, reasons };
}

/** 独立复核一个 element v2 descriptor（与 `validateFrameDescriptorV2` 同一套写法）。 */
export function validateElementDescriptorV2(dto, { now = Date.now() } = {}) {
  if (dto === null || typeof dto !== 'object') return { ok: false, code: 'SCHEMA_INVALID', reason: 'there is no descriptor' };
  if (dto.schema !== 'dsh.element/v2') return { ok: false, code: 'SCHEMA_INVALID', reason: `schema is ${String(dto.schema)}` };
  const rebuilt = buildElementV2({ ...dto, now });
  if (rebuilt.ok !== true) return { ok: false, code: rebuilt.code, reason: rebuilt.reason };
  if (Number(dto.expiresAt) <= now) return { ok: false, code: 'EXPIRED', reason: 'the descriptor expired' };
  return { ok: true, code: 'OK', reason: 'v2 invariants hold', actionability: dto.actionability };
}
