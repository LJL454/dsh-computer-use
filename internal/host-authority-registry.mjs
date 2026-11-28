/**
 * Host frame/element 权威注册表（方案 P1-4 的 W02，取代 shadow 表作为写权限的唯一来源）.
 *
 * `registry-service.mjs` 是 **shadow**：它记录、比较、绝不决定。这一份不一样——它是 host 模式下的
 * 唯一权威，因此规则必须比 shadow 严格，而且每条拒绝都要能说清楚"缺的是哪一项证据"：
 *
 *   * **token 是唯一主键。** 不拿 native id、hwnd、runtimeId 当键：native id 只是 producer 的局部句柄，
 *     hwnd 与 runtimeId 都会被复用。索引里带 hostBootId / session / observation / kind / producerGeneration，
 *     所以"同一个句柄换了一代"是可判定的，而不是靠时间戳猜。
 *   * **captured 阶段没有可行动的 token。** 生产者拿到像素只是 captured；附件实际尺寸未知时 mappingKnown
 *     为假，只能预览；只有 commit 成功后才发行 token。
 *   * **committed 的映射不可原地修改。** 重新附图导致尺寸变化时发行**新 token**，并把旧 token 明确置为
 *     invalid（reason=REATTACHED），而不是让旧 token 悄悄指向新几何。
 *   * **深拷贝 + 冻结。** 登记进去的和取出来的都不是同一个可变对象：调用方改不动已提交的记录，登记服务也
 *     不会把内部对象交出去。
 *   * **先预留再插入。** 条目数与字节数在插入**之前**一起预留；满了就拒绝这次新观察，绝不静默淘汰一个仍然
 *     承诺可用的 token。正在 prepare/execute 的记录用有界 pin 保护，pin 表本身也有上限。
 *   * **级联清理。** 子表按 observation 索引；观察失效、会话关闭、代次推进时联动删除，并把 tombstone 记下来
 *     （有界），这样旧 token 报的是"已失效"而不是"从未见过"。
 *
 * 它不做的事：不派发输入、不调用 worker、不判断策略/批准。`diagnoseCommittedFor(hwnd)` 只作为诊断，**不是**
 * 派发权限——方案里明确要求这一点，所以名字就写成"诊断"，避免有人拿它当 gate。
 */
import { createHash, randomUUID } from 'node:crypto';

/** 稳定的拒绝码：界面/测试按它分支，不读英文。 */
export const HOST_REGISTRY_CODES = Object.freeze([
  'OK',
  'REGISTRY_UNKNOWN',
  'REGISTRY_STATE_INVALID',
  'REGISTRY_FULL',
  'REGISTRY_TOO_LARGE',
  'REGISTRY_EXPIRED',
  'IDENTITY_REQUIRED',
  'SESSION_MISMATCH',
  'GENERATION_MISMATCH',
  'OBSERVATION_NOT_COMMITTED',
  'ACTIONABILITY_REQUIRED',
  'PREVIEW_ONLY',
  'PROVIDER_INVALID',
  'MAPPING_UNKNOWN',
  'KIND_MISMATCH',
  'PIN_LIMIT',
  'PIN_UNKNOWN',
]);

/** observation 的生命周期。committed 之后只会 invalid/expired。 */
export const OBSERVATION_STATES = Object.freeze(['captured', 'admitted', 'committed', 'invalid', 'expired']);

/** 方案 §4.1 的初始资源建议，作为默认值，而不是"以后再调"的占位。 */
export const HOST_REGISTRY_LIMITS = Object.freeze({
  observations: 256,
  elements: 2_048,
  frames: 256,
  bytes: 8 * 1024 * 1024,
  /** 同时被 pin 住的记录数上限（准备中/执行中的那几条）。 */
  pins: 512,
  /** tombstone 上限：只用来区分"失效过"与"从没见过"。 */
  tombstones: 512,
});

const digestOf = (token) => createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
const byteSizeOf = (value) => Buffer.byteLength(JSON.stringify(value ?? null), 'utf8') || 0;
const isPositive = (value) => Number.isFinite(value) && value > 0;
const isNonEmptyString = (value) => typeof value === 'string' && value !== '';

/** 冻结的深拷贝：登记与取出都过这一道，调用方和内部不会共享可变对象。 */
function frozenCopy(value) {
  const copy = structuredClone(value ?? null);
  const walk = (one) => {
    if (one === null || typeof one !== 'object') return one;
    if (Object.isFrozen(one)) return one;
    Object.freeze(one);
    for (const child of Object.values(one)) walk(child);
    return one;
  };
  return walk(copy);
}

export function createHostRegistry({
  bootId = '',
  now = () => Date.now(),
  limits = {},
  defaultTtlMs = 5 * 60_000,
} = {}) {
  const cap = {
    observations: Math.max(8, Number(limits.observations) || HOST_REGISTRY_LIMITS.observations),
    elements: Math.max(8, Number(limits.elements) || HOST_REGISTRY_LIMITS.elements),
    frames: Math.max(8, Number(limits.frames) || HOST_REGISTRY_LIMITS.frames),
    bytes: Math.max(64 * 1024, Number(limits.bytes) || HOST_REGISTRY_LIMITS.bytes),
    pins: Math.max(8, Number(limits.pins) || HOST_REGISTRY_LIMITS.pins),
    tombstones: Math.max(8, Number(limits.tombstones) || HOST_REGISTRY_LIMITS.tombstones),
  };
  const ttl = Math.max(1_000, Number(defaultTtlMs) || 5 * 60_000);

  let epoch = 1;
  /** observationId → {observationId, state, session, hostBootId, producerGeneration, kind, target, bytes, expiresAt, reason} */
  const observations = new Map();
  /** token → {kind, token, observationId, ..., descriptor} */
  const records = new Map();
  /** tokenDigest → {state, reason, at}：有界，只回答"这个 token 曾经存在过吗" */
  const tombstones = new Map();
  /** pinId → {token, at, expiresAt, reason} */
  const pins = new Map();
  let bytes = 0;
  const counters = { committed: 0, refused: 0, invalidated: 0, expired: 0, cascaded: 0 };

  const refuse = (code, reason, extra = {}) => {
    counters.refused += 1;
    return { ok: false, code, reason, ...extra };
  };

  const unknownReason = (token) => {
    const stone = tombstones.get(digestOf(token));
    if (stone === undefined) return 'no token with that id was ever issued by this host boot';
    return `that token was ${stone.state} (${stone.reason}); re-observe instead of reusing it`;
  };

  function tombstone(token, state, reason) {
    tombstones.set(digestOf(token), { state, reason: String(reason ?? ''), at: now() });
    while (tombstones.size > cap.tombstones) tombstones.delete(tombstones.keys().next().value);
  }

  const isPinned = (token) => [...pins.values()].some((pin) => pin.token === token);

  function releaseRecord(token, record) {
    bytes -= record.bytes;
    records.delete(token);
    for (const [pinId, pin] of [...pins]) if (pin.token === token) pins.delete(pinId);
  }

  /** 观察失效：它的元素与帧一起走，并把每个 token 的结局写进 tombstone。 */
  function invalidateObservation(observationId, reason) {
    const observation = observations.get(observationId);
    if (observation === undefined) return 0;
    let removed = 0;
    for (const [token, record] of [...records]) {
      if (record.observationId !== observationId) continue;
      tombstone(token, 'invalid', reason);
      releaseRecord(token, record);
      removed += 1;
    }
    observation.state = 'invalid';
    observation.reason = String(reason ?? 'invalidated');
    counters.cascaded += 1;
    return removed;
  }

  /** 过期扫描：观察先过期，子记录跟着走（被 pin 住的这次先跳过）。 */
  function prune() {
    const at = now();
    let removed = 0;
    for (const [observationId, observation] of [...observations]) {
      if (observation.state === 'invalid' || observation.state === 'expired') continue;
      if (!Number.isFinite(observation.expiresAt) || observation.expiresAt > at) continue;
      for (const [token, record] of [...records]) {
        if (record.observationId !== observationId) continue;
        if (isPinned(token)) continue;
        tombstone(token, 'expired', 'its observation expired');
        releaseRecord(token, record);
        counters.expired += 1;
        removed += 1;
      }
      observation.state = 'expired';
    }
    for (const [pinId, pin] of [...pins]) if (Number(pin.expiresAt) <= at) pins.delete(pinId);
    return removed;
  }

  const countKind = (kind) => [...records.values()].filter((record) => record.kind === kind).length;

  /** 插入前的预留：条目 + 字节一起算，不够就整笔拒绝，不做半截插入。 */
  function reserve({ kind, entryBytes }) {
    const used = countKind(kind);
    const limit = kind === 'frame' ? cap.frames : cap.elements;
    if (used + 1 > limit) {
      return refuse('REGISTRY_FULL', `the ${kind} table is full (${used}/${limit}); refusing the new record instead of silently dropping a committed one`);
    }
    if (bytes + entryBytes > cap.bytes) {
      return refuse('REGISTRY_TOO_LARGE', `the host registry holds ${bytes}/${cap.bytes} bytes and this record needs ${entryBytes}`);
    }
    return { ok: true, code: 'OK' };
  }

  function pinRecord(token, { reason = 'prepare', ttlMs = 60_000 } = {}) {
    const record = records.get(String(token ?? ''));
    if (record === undefined) return refuse('REGISTRY_UNKNOWN', unknownReason(token));
    if (pins.size >= cap.pins) return refuse('PIN_LIMIT', `${pins.size} records are already pinned (limit ${cap.pins})`);
    const pinId = `pin-${randomUUID()}`;
    pins.set(pinId, { token: record.token, at: now(), expiresAt: now() + Math.max(1_000, Number(ttlMs) || 60_000), reason: String(reason) });
    return { ok: true, code: 'OK', pinId };
  }

  function commitRecord({ observationId, session = '', kind = 'frame', descriptor = null, pin = false } = {}) {
    const observation = observations.get(String(observationId ?? ''));
    if (observation === undefined) return refuse('REGISTRY_UNKNOWN', 'no observation with that id');
    if (observation.session !== String(session ?? '')) return refuse('SESSION_MISMATCH', 'that observation belongs to another session');
    if (observation.state === 'invalid' || observation.state === 'expired') return refuse('REGISTRY_STATE_INVALID', `that observation is already ${observation.state}`);
    if (observation.state === 'captured') {
      // 只有 **preview** 才允许从 captured 直接 commit：它没有任何可行动的映射，本来就只能当预览。
      // actionable 却停在 captured，说明附件尺寸从没报告过——那时发行 token 就是发行一个猜出来的坐标。
      //
      // 这条**只对帧成立**：元素根本没有"附件尺寸"这回事，它的可行动性取决于身份与定位提示，
      // 而那两项由 `buildElementV2` 在 commit 之前就判过了。把帧的规则套到元素上，会让每一个
      // actionable 的元素都被判成"映射未知"——一个永远不会有答案的问题。
      if (kind === 'frame' && String(descriptor?.actionability ?? '') !== 'preview') {
        return refuse('OBSERVATION_NOT_COMMITTED', 'the attachment size is still unknown: the observation is captured but not admitted, so an actionable token would be a mapping guess');
      }
    }
    if (descriptor === null || typeof descriptor !== 'object') return refuse('IDENTITY_REQUIRED', 'a commit needs a descriptor object');
    if (String(descriptor.hostBootId ?? '') !== bootId) return refuse('GENERATION_MISMATCH', `the descriptor was captured under host boot ${String(descriptor.hostBootId ?? '(none)')}, this registry is ${bootId}`);
    if (String(descriptor.ownerSession ?? '') !== String(session)) return refuse('SESSION_MISMATCH', 'the descriptor names another owner session');
    if (String(descriptor.observationId ?? '') !== observation.observationId) return refuse('OBSERVATION_NOT_COMMITTED', 'the descriptor belongs to a different observation');
    const expiresAt = Number(descriptor.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) return refuse('REGISTRY_EXPIRED', 'the descriptor is already expired at commit time');
    if (kind === 'frame') {
      if (!['gdi', 'wgc', 'dxgi'].includes(String(descriptor.provider ?? ''))) return refuse('PROVIDER_INVALID', `provider ${String(descriptor.provider ?? '(none)')} is not one of gdi/wgc/dxgi`);
      const hasAttached = isPositive(Number(descriptor.attachedSizePx?.width)) && isPositive(Number(descriptor.attachedSizePx?.height));
      // 附件尺寸未知时只有 preview 这一条路：commit 一个"可行动"的帧却没有映射，就是让调用方拿一个猜的坐标去点。
      if (!hasAttached && String(descriptor.actionability ?? '') !== 'preview') {
        return refuse('MAPPING_UNKNOWN', 'the frame descriptor has no positive attached size, so no pixel of it could be located; only a preview frame may be committed without one');
      }
      const matrix = descriptor.imageToDesktop;
      // [a,b,c,d,e,f] ⇒ 线性部分 [[a,b],[d,e]]，det = a·e − b·d（c/f 是平移）。
      const singular = !Array.isArray(matrix) || matrix.length !== 6
        || !matrix.every((one) => Number.isFinite(Number(one)))
        || Number(matrix[0]) * Number(matrix[4]) - Number(matrix[1]) * Number(matrix[3]) === 0;
      if (singular) return refuse('MAPPING_UNKNOWN', 'the image-to-desktop transform is missing, non-finite or singular');
      const admitted = observation.attachedSizePx;
      if (hasAttached && admitted !== undefined && (Number(admitted.width) !== Number(descriptor.attachedSizePx.width) || Number(admitted.height) !== Number(descriptor.attachedSizePx.height))) {
        return refuse('MAPPING_UNKNOWN', `the descriptor claims ${descriptor.attachedSizePx.width}x${descriptor.attachedSizePx.height} but the admitted attachment measured ${admitted.width}x${admitted.height}`);
      }
    }
    if (!['actionable', 'preview'].includes(String(descriptor.actionability ?? ''))) {
      return refuse('ACTIONABILITY_REQUIRED', 'a descriptor must say whether it is actionable or preview-only');
    }
    if (pin === true && pins.size >= cap.pins) {
      return refuse('PIN_LIMIT', `${pins.size} records are pinned (limit ${cap.pins}); refusing rather than unpinning something that is being prepared`);
    }
    const entryBytes = byteSizeOf(descriptor) + 96;
    const reserved = reserve({ kind, entryBytes });
    if (reserved.ok !== true) return reserved;

    const token = randomUUID();
    const record = {
      kind,
      token,
      observationId: observation.observationId,
      ownerSession: observation.session,
      hostBootId: bootId,
      producerGeneration: observation.producerGeneration,
      epoch,
      state: 'committed',
      committedAt: now(),
      expiresAt,
      // 记录字节含 descriptor、父索引与索引账本本身（方案 §4.1 要求把它们算进预算）。
      bytes: byteSizeOf(descriptor) + byteSizeOf({ token, kind, observationId: observation.observationId, state: 'committed' })
        + byteSizeOf({ observationId: observation.observationId, kind, token }),
      // 登记时就冻结深拷贝：调用方在 commit 之后改自己的 descriptor，不能把已提交的映射改掉。
      descriptor: frozenCopy(descriptor),
    };
    observation.state = 'committed';
    bytes += record.bytes;
    records.set(token, record);
    counters.committed += 1;
    const pinned = pin === true ? pinRecord(token, { reason: 'commit' }) : { ok: true, pinId: '' };
    return {
      ok: true,
      code: 'OK',
      token,
      kind,
      observationId: observation.observationId,
      expiresAt,
      pinId: pinned.pinId ?? '',
      tokenDigest: digestOf(token),
    };
  }

  function admitRecord({ observationId, session = '', attachedSizePx = null } = {}) {
    const observation = observations.get(String(observationId ?? ''));
    if (observation === undefined) return refuse('REGISTRY_UNKNOWN', 'no observation with that id');
    if (observation.session !== String(session ?? '')) return refuse('SESSION_MISMATCH', 'that observation belongs to another session');
    if (observation.state === 'invalid' || observation.state === 'expired') return refuse('REGISTRY_STATE_INVALID', `that observation is already ${observation.state}`);
    if (!isPositive(Number(attachedSizePx?.width)) || !isPositive(Number(attachedSizePx?.height))) {
      return refuse('MAPPING_UNKNOWN', 'the attachment did not report its final display size, so the image-to-desktop mapping is unknown; this observation can only preview');
    }
    observation.attachedSizePx = frozenCopy({ width: Number(attachedSizePx.width), height: Number(attachedSizePx.height) });
    if (observation.state === 'captured') observation.state = 'admitted';
    return { ok: true, code: 'OK', observationId: observation.observationId, state: observation.state };
  }

  function resolveRecord(token, { session = '', producerGeneration = '', kind = '', forAction = true } = {}) {
    const record = records.get(String(token ?? ''));
    if (record === undefined) return refuse('REGISTRY_UNKNOWN', unknownReason(token));
    if (record.ownerSession !== String(session ?? '')) return refuse('SESSION_MISMATCH', 'that token belongs to another session');
    if (String(record.hostBootId) !== bootId) return refuse('GENERATION_MISMATCH', `the token was committed under host boot ${record.hostBootId}, this registry is ${bootId}`);
    if (String(record.epoch) !== String(epoch)) return refuse('GENERATION_MISMATCH', `the token was committed in registry epoch ${record.epoch}, the current epoch is ${epoch}`);
    if (isNonEmptyString(producerGeneration) && String(record.producerGeneration) !== String(producerGeneration)) {
      return refuse('GENERATION_MISMATCH', `the token came from producer ${record.producerGeneration}, the live producer is ${producerGeneration}`);
    }
    if (isNonEmptyString(kind) && String(record.kind) !== String(kind)) {
      return refuse('KIND_MISMATCH', `that token is a ${record.kind} token, not a ${kind} token`);
    }
    if (isPinned(record.token) !== true && Number(record.expiresAt) <= now()) {
      tombstone(record.token, 'expired', 'the token expired while it was waiting to be used');
      releaseRecord(record.token, record);
      counters.expired += 1;
      return refuse('REGISTRY_EXPIRED', 'the token expired');
    }
    const actionability = String(record.descriptor?.actionability ?? '');
    if (forAction === true && actionability !== 'actionable') {
      return refuse('PREVIEW_ONLY', `that token is ${actionability || 'of unknown actionability'}; use it for a preview, not for an action`);
    }
    return {
      ok: true,
      code: 'OK',
      kind: record.kind,
      token: record.token,
      tokenDigest: digestOf(record.token),
      observationId: record.observationId,
      expiresAt: record.expiresAt,
      descriptor: frozenCopy(record.descriptor),
    };
  }

  const registry = {
    /** 当前 host boot id；进程重启后旧 token 一律 GENERATION_MISMATCH。 */
    get bootId() { return bootId; },
    get epoch() { return epoch; },

    /**
     * 生产者刚拿到像素：`captured`。此时**没有**任何可行动的 token。
     *
     * @param input.kind - `'shot' | 'tree' | 'text'`，只用于诊断与索引。
     * @param input.session / input.producerGeneration - 必须给；缺一项就是身份不明。
     * @param input.target - `{ hwnd, pid, processCreatedAt }`（hwnd 用十进制字符串承载）。
     */
    capture({ kind = 'shot', session = '', producerGeneration = '', target = null, ttlMs = ttl } = {}) {
      if (!isNonEmptyString(session)) return refuse('IDENTITY_REQUIRED', 'an observation needs the session that owns it');
      if (!isNonEmptyString(producerGeneration)) return refuse('IDENTITY_REQUIRED', 'an observation needs the producer generation that captured it');
      if (!isNonEmptyString(bootId)) return refuse('IDENTITY_REQUIRED', 'this registry has no hostBootId, so no record in it could be told apart from a restarted host');
      prune();
      if (observations.size >= cap.observations) {
        return refuse('REGISTRY_FULL', `the observation table is full (${observations.size}/${cap.observations}); refusing a new observation rather than evicting a live one`);
      }
      const observationId = `obs-${randomUUID()}`;
      const lifetime = Math.max(1_000, Number(ttlMs) || ttl);
      const record = {
        observationId,
        state: 'captured',
        kind: String(kind),
        session: String(session),
        hostBootId: bootId,
        producerGeneration: String(producerGeneration),
        target: target === null ? null : frozenCopy(target),
        epoch,
        createdAt: now(),
        expiresAt: now() + lifetime,
        bytes: 0,
        reason: '',
      };
      record.bytes = byteSizeOf(record);
      bytes += record.bytes;
      observations.set(observationId, record);
      return { ok: true, code: 'OK', observationId, state: 'captured', expiresAt: record.expiresAt };
    },

    /** 附件实际显示尺寸已知：`captured → admitted`。未知尺寸不许越过这一步。 */
    admitObservation(input = {}) { return admitRecord(input); },

    /** 发行一个 committed token（见 {@link commitRecord} 的规则）。 */
    commit(input = {}) { return commitRecord(input); },

    /**
     * 重新附图：尺寸/几何变了就发行**新 token**，旧 token 明确失效。
     * 尺寸没变时复用同一个 token（映射仍然成立）。
     */
    reattach({ token, session = '', descriptor = null } = {}) {
      const record = records.get(String(token ?? ''));
      if (record === undefined) return refuse('REGISTRY_UNKNOWN', unknownReason(token));
      if (record.ownerSession !== String(session ?? '')) return refuse('SESSION_MISMATCH', 'that token belongs to another session');
      if (Number(record.expiresAt) <= now() && isPinned(record.token) !== true) return refuse('REGISTRY_EXPIRED', 'the token expired before the new attachment arrived');
      const before = record.descriptor?.attachedSizePx ?? null;
      const after = descriptor?.attachedSizePx ?? null;
      const sameSize = before !== null && after !== null
        && Number(before.width) === Number(after.width) && Number(before.height) === Number(after.height);
      if (sameSize) {
        return { ok: true, code: 'OK', token: record.token, reused: true, previous: null, reason: 'the new attachment has the same size, so the committed mapping still holds' };
      }
      const observation = observations.get(record.observationId);
      if (observation === undefined) return refuse('REGISTRY_UNKNOWN', 'the observation behind that token is gone');
      // 新附图的尺寸必须先被作出结论：尺寸不明就是"映射未知"，此时连旧 token 都不该被换成新几何。
      const admitted = admitRecord({ observationId: observation.observationId, session: observation.session, attachedSizePx: after });
      if (admitted.ok !== true) return admitted;
      const previousToken = record.token;
      tombstone(previousToken, 'invalid', 'REATTACHED');
      releaseRecord(previousToken, record);
      const committed = commitRecord({ observationId: observation.observationId, session: observation.session, kind: record.kind, descriptor, pin: false });
      if (committed.ok !== true) return committed;
      return {
        ok: true,
        code: 'OK',
        token: committed.token,
        reused: false,
        previous: { token: previousToken, state: 'invalid', reason: 'REATTACHED' },
        reason: 'the new attachment changed the mapping, so the old token is invalidated rather than re-pointed',
      };
    },

    /**
     * 取出一个 committed 记录（深拷贝）。
     *
     * @param input.forAction - 动作前解析：除 committed/TTL/owner/代次外，还要求 `actionable`。
     */
    resolve(token, options = {}) { return resolveRecord(token, options); },

    /** pin：准备/执行中的记录在容量清理时不被淘汰。有界，满了拒绝。 */
    pin(token, options = {}) { return pinRecord(token, options); },

    unpin(pinId) {
      if (!pins.has(String(pinId ?? ''))) return { ok: false, code: 'PIN_UNKNOWN', reason: 'no pin with that id' };
      pins.delete(String(pinId));
      return { ok: true, code: 'OK' };
    },

    /** 主动失效一个 token 或一整条 observation（级联）。 */
    invalidate(handle, { reason = 'invalidated' } = {}) {
      const key = String(handle ?? '');
      if (observations.has(key)) {
        const before = records.size;
        const removed = invalidateObservation(key, reason);
        return { ok: true, code: 'OK', scope: 'observation', removed, unchanged: removed === 0 && records.size === before };
      }
      const record = records.get(key);
      if (record === undefined) return { ok: false, code: 'REGISTRY_UNKNOWN', reason: unknownReason(key) };
      tombstone(record.token, 'invalid', reason);
      releaseRecord(record.token, record);
      counters.invalidated += 1;
      return { ok: true, code: 'OK', scope: 'record', removed: 1 };
    },

    /** 代次推进：整表作废。旧 token 之后不会再被放行。 */
    invalidateAll({ reason = 'generation advanced' } = {}) {
      for (const token of [...records.keys()]) tombstone(token, 'invalid', reason);
      records.clear();
      pins.clear();
      for (const observation of observations.values()) { observation.state = 'invalid'; observation.reason = String(reason); }
      observations.clear();
      bytes = 0;
      epoch += 1;
      return { ok: true, code: 'OK', epoch };
    },

    /** 一个会话结束/被撤权：它的观察、元素、帧与 pin 一起走。 */
    forgetSession(session) {
      const key = String(session ?? '');
      let removed = 0;
      for (const [observationId, observation] of [...observations]) {
        if (observation.session !== key) continue;
        removed += invalidateObservation(observationId, 'the owning session ended');
        observations.delete(observationId);
        bytes -= observation.bytes;
      }
      for (const [pinId, pin] of [...pins]) if (records.get(pin.token) === undefined) pins.delete(pinId);
      return removed;
    },

    /** 诊断用：这个窗口有没有 committed 的观察。**不是**派发权限。 */
    diagnoseCommittedFor(hwnd) {
      const handle = String(hwnd ?? '');
      if (handle === '' || handle === '0') return false;
      prune();
      for (const observation of observations.values()) {
        if (observation.state !== 'committed') continue;
        if (String(observation.target?.hwnd ?? '') === handle) return true;
      }
      return false;
    },

    /** 有界墓碑查询：区分"失效过"与"从没见过"，供审计说明用。 */
    explain(token) {
      const record = records.get(String(token ?? ''));
      if (record !== undefined) return { state: record.state, reason: '', digest: digestOf(token) };
      const stone = tombstones.get(digestOf(token));
      if (stone !== undefined) return { state: stone.state, reason: stone.reason, at: stone.at, digest: digestOf(token) };
      return { state: 'unknown', reason: 'this registry has never issued that token in this host boot', digest: digestOf(token) };
    },

    /** `/status`：计数与上限，永不返回 descriptor 本体。 */
    stats() {
      return {
        authority: 'host',
        bootId,
        epoch,
        entries: { observations: observations.size, records: records.size, pins: pins.size, tombstones: tombstones.size },
        byKind: { frames: countKind('frame'), elements: countKind('element') },
        limits: { ...cap },
        bytes,
        counters: { ...counters },
      };
    },

    /** 测试/诊断：一条记录的浅层描述（不含 descriptor）。 */
    describe(token) {
      const record = records.get(String(token ?? ''));
      if (record === undefined) return null;
      return {
        kind: record.kind,
        observationId: record.observationId,
        ownerSession: record.ownerSession,
        epoch: record.epoch,
        state: record.state,
        expiresAt: record.expiresAt,
        actionability: String(record.descriptor?.actionability ?? ''),
      };
    },

    /** 测试用：字节账本必须等于逐条记录之和（防止"删了记录没还字节"）。 */
    auditBytes() {
      let sum = 0;
      for (const record of records.values()) sum += record.bytes;
      for (const observation of observations.values()) sum += observation.bytes;
      return { accounted: sum, counter: bytes, consistent: sum === bytes };
    },
  };
  return registry;
}
