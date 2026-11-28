/**
 * 引用注册表：**哪个会话被展示过哪次观察、哪一帧**（9.txt §6 第 3 条 / §10 的引用注册表那块）。
 *
 * 为什么需要它：worker 的登记表是**每个 worker 一份**，不是每个会话一份；而两个会话共用同一个
 * worker。于是"这个 ref 是给谁的"这件事只有宿主知道——它在哪次读取里把哪个快照给了哪个会话。
 * 没有这层，会话 B 就能拿会话 A 读出来的 ref 去动作（把 A 在 A 看的窗口里选中的元素钉住），
 * 或者引用 A 拍的那一帧（worker 共用，像素不共用）。
 *
 * 两条边界，都是刻意的：
 *
 *   - **只拒绝能确认的那一种**：ref 带着**当前** worker 的代次、而这个会话从没被展示过那次观察、
 *     且它自己的记录还完整——这才是"不是你的"。别的（旧代次的 ref、旧拼写、worker 已经剪掉的、
 *     记录被裁剪过的会话）都交给 worker 自己的登记表去给更细的结论；在这里猜会把一个准确的答复
 *     换成含糊的。
 *   - **记录是有界的，且裁剪过就说裁剪过**：被裁剪之后宿主不知道完整历史，于是记下 `evicted`，
 *     之后对无法确认的引用**重新读取**（§6 的答案），而不是放它过去。
 *
 * 从 `index.js` 搬出来（§10 宿主半边拆分）。它唯一需要外界告诉它的是"当前 worker 的代次"，
 * 所以以 `generationOf()` 注入。
 */
import { sessionKey as defaultSessionKey } from './sessions.mjs';
import { createRefRegistry as createRefAuthority } from './ref-registry.mjs';

/**
 * 一次 UIA 动作会不会改变桌面。
 *
 * 只有会改的那一类才花掉一张引用：读一个值两次是同一件事，点一次按钮两次不是。这张表是"一次写一次票"
 * 的边界，写在这里而不是散在调用点上，是因为它必须和 `UIA_ACTION_LIST` 一起被审。
 */
export const MUTATING_UIA_ACTIONS = Object.freeze([
  'invoke', 'set_value', 'select_text', 'scroll_into_view', 'focus',
  'toggle', 'select', 'expand', 'collapse',
  'close', 'minimize', 'maximize', 'restore', 'legacy_action', 'click_text',
]);

/**
 * @param options.sessionKey - 会话标识归一化函数（默认用 sessions 模块里的那个）。
 * @param options.generationOf - `() => string`，当前 worker 的代次；没有 worker 时返回空串。
 */
export function createRefRegistry({ sessionKey = defaultSessionKey, generationOf, authority = null } = {}) {
  /**
   * 元素引用的权威登记表（方案 P1-4 的 R1）。
   *
   * 之前仓库里有两张表：这里（谁被展示过哪次观察/哪一帧）和 `internal/ref-registry.mjs`（token 的归属、
   * 代次、目标、可行动、花没花过）。后者写得很完整，却**没有被生产路径用过**——于是"这条 ref 还能不能用来写"
   * 只能靠散落的检查回答。现在两张表合成一条链：展示时把 ref 作为 token 提交进权威表，写之前解析它，
   * 写成功之后花掉它。快照/帧的归属仍留在这里（那是"谁看过什么"，不是 token 语义）。
   */
  const tokens = authority ?? createRefAuthority({});
  /** sessionKey -> `{ set, evicted }`：这个会话被展示过的观察。 */
  const seenSnapshots = new Map();
  /**
   * 一个会话的所有权记录能留多少条观察。
   *
   * 所有权不是展示缓存（§6：将所有权与历史展示缓存分开维护）。这里存的是"这个会话被**展示**过
   * 什么"，而它是唯一能阻止另一个共用 worker 的会话去动作它从未读过的 ref 的东西。界太小会把长会话
   * 变成"不再检查"的会话，所以界给得宽：读了几千棵树的是长会话，不是停止追问 ref 归属的理由。
   */
  const SEEN_SNAPSHOT_LIMIT = 4096;
  /**
   * sessionKey -> Map(ref -> descriptor)。方案 P1-4 的 R4：派发前复核需要知道"这个 ref 当时是哪个元素"。
   *
   * 只存快照行里真实存在的选择器字段（uitree 不提供 runtimeId/path），所以描述符的强度就是它真实的强度：
   * 缺的字段不补。
   */
  const seenDescriptors = new Map();
  /** 一个会话最多记多少个 ref 的描述符。 */
  const SEEN_DESCRIPTOR_LIMIT = 4096;

  /** sessionKey -> `{ set, evicted }`：这个会话被展示过的帧。 */
  const seenFrames = new Map();
  /** 一个会话的所有权记录能留多少帧（理由同上）。 */
  const SEEN_FRAME_LIMIT = 4096;

  /**
   * 记下"这次观察被展示给了这个会话"。
   * @param sessionId - 会话标识。
   * @param snapshot - 后端回复里的快照 id。
   */
  function noteSnapshot(sessionId, snapshot) {
    if (typeof snapshot !== 'string' || snapshot === '') return;
    const key = sessionKey(sessionId);
    let record = seenSnapshots.get(key);
    if (record === undefined) {
      record = { set: new Set(), evicted: false };
      seenSnapshots.set(key, record);
    }
    record.set.add(snapshot);
    while (record.set.size > SEEN_SNAPSHOT_LIMIT) {
      const oldest = record.set.values().next().value;
      if (oldest === undefined) break;
      record.set.delete(oldest);
      // 从这一刻起，宿主的记录是一扇窗口，而不是完整历史。
      record.evicted = true;
    }
  }

  /**
   * 拒绝一个"铸给了这个 worker、却从没展示给这个会话"的 ref。
   * @param sessionId - 会话标识。
   * @param ref - 调用方传来的 ref。
   */
  function assertRefOwnership(sessionId, ref) {
    if (typeof ref !== 'string' || ref === '') return;
    const at = ref.indexOf('.');
    if (at <= 0) return;
    const generation = generationOf?.();
    if (typeof generation !== 'string' || generation === '') return; // 没有 worker 跑过：不可能有它的 ref
    const snapshot = ref.slice(0, at);
    if (!snapshot.startsWith(`s${generation}`)) return; // 不是这个 worker 的 ref：让 worker 解释
    const record = seenSnapshots.get(sessionKey(sessionId));
    if (record !== undefined && record.set.has(snapshot)) return;
    if (record !== undefined && record.evicted) {
      // 记录被裁剪过，所以这**不是**"你从没读过它"，而是"这个会话读过的观察比宿主保留的所有权记录
      // 还多，因此无法从这里确认这个 ref 是否属于它"。§6 对无法确认的归属的答案是重新读取，
      // 而不是放行——无法确认的 ref 正是这个检查存在的理由。
      throw new Error(`[STALE_REF] ref '${ref}' names the observation ${snapshot}, and this conversation has read more observations than the host keeps an ownership record for, so whether it was shown to it cannot be confirmed. Read the window again with computer_ui and use a ref from that read. (action_sent=false, element_lookup=not_found, recovery=computer_ui)`);
    }
    throw new Error(`[STALE_REF] ref '${ref}' names the observation ${snapshot}, which this conversation was never shown — it belongs to another session's read. Read the window again with computer_ui and use a ref from that read. (action_sent=false, element_lookup=not_found, recovery=computer_ui)`);
  }

  /**
   * 记下"这个 ref 指的是哪个元素"，以便派发前复核。
   *
   * @param sessionId - 会话标识。
   * @param window - `{ hwnd, processId }`：这次读取来自哪扇窗。
   * @param nodes - `computer_ui` 返回的节点行（带 `ref`）。
   */
  function noteDescriptors(sessionId, window = null, nodes = []) {
    const key = sessionKey(sessionId);
    const hwnd = Number(window?.hwnd ?? 0);
    if (!Number.isInteger(hwnd) || hwnd <= 0) return 0;
    // 描述符属于**这一代 worker**：换了进程之后，同一条 ref 指向的是另一张登记表。
    const generation = String(generationOf?.() ?? '');
    let record = seenDescriptors.get(key);
    if (record === undefined) {
      record = new Map();
      seenDescriptors.set(key, record);
    }
    let stored = 0;
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const ref = typeof node?.ref === 'string' ? node.ref : '';
      if (ref === '') continue;
      const automationId = String(node?.automationId ?? node?.automation_id ?? '');
      const controlType = String(node?.controlType ?? node?.control_type ?? '');
      const className = String(node?.className ?? node?.class_name ?? '');
      const identityFallback = [];
      // 只声明**真的能比的**替代字段：控件类型名是 provider 措辞（COM 与管理层包装对同一个元素可能给出
      // 不同名字），把它当成身份的一部分，会把一个没变的元素判成"变了"。有 automationId 时只认它；
      // 没有时才退到 controlType——那时它是唯一可用的线索，比出来的不一致仍然按"无法确认"处理。
      if (automationId !== '') identityFallback.push('automationId');
      else if (controlType !== '') identityFallback.push('controlType');
      record.set(ref, {
        // 这次读取是哪个 provider 给的：COM 的 UIA 与管理层包装给出的控件类型**名字**不同，
        // 把它们当成同一套名字去比，会把一个没变的元素判成"变了"（managed 读 + COM writer 复核时必然发生）。
        providerView: String(window?.view ?? 'uia'),
        windowHwnd: String(hwnd),
        processId: String(Number(window?.processId ?? 0) || ''),
        processCreatedAt: String(window?.processCreatedAt ?? ''),
        runtimeId: String(node.runtimeId ?? ''),
        rect: node.width > 0 && node.height > 0 && [node.x, node.y].every(value => value != null && Number.isFinite(Number(value))) && !node.offscreen
          ? { x: Number(node.x), y: Number(node.y), width: Number(node.width), height: Number(node.height) }
          : null,
        name: String(node.name ?? ''),
        automationId,
        controlType,
        className,
        path: '',
        identityFallback,
        generation,
        recordedAt: Date.now(),
      });
      // 同一刻把 ref 作为 token 提交进权威表：归属、代次、目标、可行动、花没花过都在那一张记录里。
      tokens.commit({
        token: ref,
        sessionKey: key,
        generation,
        target: { hwnd: String(hwnd), processId: String(Number(window?.processId ?? 0) || '') },
        descriptor: { automationId, controlType, className, providerView: String(window?.view ?? 'uia') },
        actionable: node?.actionable !== false && node?.withheld !== true,
        pruned: node?.pruned === true,
      });
      stored += 1;
    }
    while (record.size > SEEN_DESCRIPTOR_LIMIT) {
      const oldest = record.keys().next().value;
      if (oldest === undefined) break;
      record.delete(oldest);
    }
    return stored;
  }

  /**
   * 取回某个 ref 当时记下的描述符；没有记录就返回 null（调用方据此跳过复核，而不是拿空描述符去比）。
   */
  function descriptorFor(sessionId, ref) {
    if (typeof ref !== 'string' || ref === '') return null;
    const record = seenDescriptors.get(sessionKey(sessionId));
    if (record === undefined) return null;
    const found = record.get(ref);
    return found === undefined ? null : { ...found };
  }

  /**
   * 记下"这一帧被展示给了这个会话"。
   * @param sessionId - 会话标识。
   * @param frameId - 后端回复里的帧 id。
   */
  function noteFrame(sessionId, frameId, geometry = null) {
    if (typeof frameId !== 'string' || frameId === '') return;
    const key = sessionKey(sessionId);
    let record = seenFrames.get(key);
    if (record === undefined) {
      record = { set: new Set(), evicted: false, geometry: new Map() };
      seenFrames.set(key, record);
    }
    record.set.add(frameId);
    // 方案 P1-4.6 第 4 步：帧被展示的那一刻是唯一能记下"它拍的是哪扇窗、几何多大、什么时候"的时机。
    // 没有这三样，派发前的复核就只能拿当前几何和当前几何比——一个永远通过的假检查。
    if (record.geometry === undefined) record.geometry = new Map();
    // 即使调用方没给几何，也记下**采样时刻**：这样"这条帧有多旧"总能回答，而"窗口/几何"留给
    // 后续调用点补齐（严格模式下缺几何会被拒绝）。
    record.geometry.set(frameId, {
      hwnd: geometry?.hwnd ?? null,
      bounds: geometry?.bounds ?? null,
      capturedAt: Number.isFinite(Number(geometry?.capturedAt)) ? Number(geometry.capturedAt) : Date.now(),
      // 方案 P1-4 的 W05：把"这帧是谁拍的、多大、什么时候过期"一并记下。缺什么就是 null，
      // 不补默认值——host 权威层宁可拒绝一个 preview，也不接受一个猜出来的 surface。
      provider: typeof geometry?.provider === 'string' && geometry.provider !== '' ? geometry.provider : null,
      scale: Number.isFinite(Number(geometry?.scale)) && Number(geometry.scale) > 0 ? Number(geometry.scale) : null,
      imageWidth: Number.isFinite(Number(geometry?.imageWidth)) && Number(geometry.imageWidth) > 0 ? Number(geometry.imageWidth) : null,
      imageHeight: Number.isFinite(Number(geometry?.imageHeight)) && Number(geometry.imageHeight) > 0 ? Number(geometry.imageHeight) : null,
      attachedWidth: Number.isFinite(Number(geometry?.attachedWidth)) && Number(geometry.attachedWidth) > 0 ? Number(geometry.attachedWidth) : null,
      attachedHeight: Number.isFinite(Number(geometry?.attachedHeight)) && Number(geometry.attachedHeight) > 0 ? Number(geometry.attachedHeight) : null,
      expiresAt: Number.isFinite(Number(geometry?.expiresAt)) ? Number(geometry.expiresAt) : null,
    });
    while (record.set.size > SEEN_FRAME_LIMIT) {
      const oldest = record.set.values().next().value;
      if (oldest === undefined) break;
      record.set.delete(oldest);
      record.geometry?.delete(oldest);
      record.evicted = true;
    }
  }

  /**
   * 取回某一帧被展示时记下的几何；没有记录就返回 null（调用方据此要求重新观察，而不是猜）。
   * @param sessionId - 会话标识。
   * @param frameId - 帧 id。
   */
  function getFrame(sessionId, frameId) {
    if (typeof frameId !== 'string' || frameId === '') return null;
    const record = seenFrames.get(sessionKey(sessionId));
    const geometry = record?.geometry?.get(frameId);
    return geometry === undefined ? null : { ...geometry };
  }

  /**
   * 拒绝一个这个会话从没被展示过的帧。
   * @param sessionId - 会话标识。
   * @param frameId - 调用方传来的帧 id。
   */
  function assertFrameOwnership(sessionId, frameId) {
    if (typeof frameId !== 'string' || frameId === '') return;
    const record = seenFrames.get(sessionKey(sessionId));
    if (record === undefined || record.set.size === 0) throw new Error(`[EXPIRED_FRAME] this conversation has no recorded frame; observe before acting (action_sent=false)`);
    if (record.set.has(frameId)) return;
    if (record.evicted) {
      // 记录被裁剪：诚实的答复是"无法确认这一帧是你的"，而它的答案是重新截图（§6），不是放行。
      throw new Error(`[EXPIRED_FRAME] frame '${frameId}' cannot be confirmed as one this conversation was shown: it has been shown more frames than the host keeps an ownership record for. Take a fresh capture here and cite the frame it returns. (action_sent=false, recovery=computer_screenshot)`);
    }
    throw new Error(`[EXPIRED_FRAME] frame '${frameId}' was not shown to this conversation — it belongs to a capture another conversation took (the worker is shared, the pixels are not). Take a capture here and cite the frame it returns. (action_sent=false, recovery=computer_screenshot)`);
  }

  return {
    noteSnapshot,
    assertRefOwnership,
    noteDescriptors,
    descriptorFor,
    noteFrame,
    assertFrameOwnership,
    getFrame,
    /**
     * 写之前问权威表：这条 ref 还是不是"这个会话、这一代、这扇窗、没花过"的那一张。
     *
     * @param sessionId - 会话标识。
     * @param ref - 调用方传来的 ref。
     * @param options.target - `{hwnd?, processId?}`：这次动作落在哪扇窗。只知道一半时只比知道的那一半。
     * @returns `{ok, code, reason}` —— 与 `ref-registry` 的码一致。
     */
    resolveRef(sessionId, ref, { target = null } = {}) {
      if (typeof ref !== 'string' || ref === '') return { ok: true, code: 'OK', reason: 'no ref was named' };
      const wanted = target === null
        ? null
        : {
          ...(Number(target.hwnd ?? 0) > 0 ? { hwnd: String(Number(target.hwnd)) } : {}),
          ...(Number(target.processId ?? 0) > 0 ? { processId: String(Number(target.processId)) } : {}),
        };
      const verdict = tokens.resolve({
        token: ref,
        sessionKey: sessionKey(sessionId),
        generation: String(generationOf?.() ?? ''),
        target: wanted === null || Object.keys(wanted).length === 0 ? null : wanted,
        requireActionable: true,
      });
      return { ok: verdict.ok === true, code: verdict.code, reason: verdict.reason };
    },
    /** 写成功之后花掉这张引用；返回记录或 null（没解析过就花，等于没花）。 */
    consumeRef(ref) {
      if (typeof ref !== 'string' || ref === '') return null;
      return tokens.consume(ref);
    },
    /** 权威表的大小（诊断用；不暴露 token 内容）。 */
    tokenCount() { return tokens.size(); },
  };
}
