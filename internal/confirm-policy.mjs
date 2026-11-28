/**
 * Confirmation levels for desktop writes（方案 P0-4 的宿主侧一半）.
 *
 * The document asks for four levels and for the plugin to say which one is in force. What a level
 * controls is **dispatch**, not the UI: whatever renders the approval is the host's business, and
 * this module is the thing that decides whether a call may leave for the worker at all.
 *
 *   * `off`         — no gate (the shipped default; upgrading must not start refusing calls);
 *   * `destructive` — only calls that can leave the desktop in a state the user must recover from:
 *                     closing a managed browser, closing a window through
 *                     UI Automation, and a batch whose steps do one of those;
 *   * `writes`      — every call that puts input into the machine, plus everything above;
 *   * `all`         — every call, reads included.
 *
 * An approval is **session-scoped and time-limited**, not a per-call argument: adding a
 * `confirmation` field to twenty-one schemas would be a schema change nobody asked for, and a token
 * passed by the caller would be a token the caller could fabricate. It is granted out of band (the
 * HTTP route), single-flight per kind, and expires; the refusal names the code, the level and how to
 * grant it.
 */

export const CONFIRM_LEVELS = ['off', 'destructive', 'writes', 'all'];

/** Tools that never change anything; everything else is treated as a write. */
export const READ_ONLY_TOOLS = new Set([
  'computer_screenshot',
  'computer_ui',
  'computer_windows',
  'computer_observe',
  'computer_help',
  'computer_find',
  'browser_state',
  'app_env_audit',
]);

/** The four UI Automation actions whose effect is a window going away. */
const CLOSING_UIA_ACTIONS = new Set(['close', 'legacy_action']);
/** Batch steps that close something. */
const CLOSING_STEP_ACTIONS = new Set(['close']);

/**
 * Classify one call.
 * @param toolName - the registered tool name.
 * @param args - the call arguments, used to spot a closing action inside a batch.
 * @returns `'read' | 'write' | 'destructive'`. Stop is classified for auditing but bypasses the dispatch gate.
 */
export function classifyCall(toolName, args = {}) {
  const name = String(toolName ?? '');
  if (name === 'computer_stop') return 'destructive';
  if (name === 'computer_browser') {
    const op = String(args?.op ?? '');
    if (op === 'close') return 'destructive';
    // 方案附录第 1 条：`computer_browser` 缺省 op 与 `state` 都是读——读一份实例状态不改任何东西。
    // 旧实现把它算成写，于是 `writes` 等级会对一次纯读要批准；这与方案的口径相反。
    if (op === '' || op === 'state' || op === 'tabs') return 'read';
  }
  if (name === 'computer_app_session') {
    // 方案第二阶段接口表：state 归读、open 归写、close 按破坏性处理。
    // `watch` 同样是读：观察通道只回画面/状态，不转发键鼠、不共享剪贴板（方案第 61 行）。
    const op = String(args?.op ?? 'state');
    if (op === 'close') return 'destructive';
    if (op === 'state' || (op === 'watch' && args?.save_path === undefined)) return 'read';
    // `step` 与 `open`/`release`/`deliver` 一样是写：它会真的动别人的桌面。
    return 'write';
  }
  if (name === 'computer_ui_action' && CLOSING_UIA_ACTIONS.has(String(args?.action ?? ''))) return 'destructive';
  if (name === 'computer_windows' && args?.focus_hwnd !== undefined) return 'write';
  if (name === 'computer_actions' && Array.isArray(args?.steps) && args.steps.some((step) => CLOSING_STEP_ACTIONS.has(String(step?.action ?? '')))) return 'destructive';
  if (name === 'browser_actions' && Array.isArray(args?.steps) && args.steps.some((step) => String(step?.action ?? '') === 'close')) return 'destructive';
  if (READ_ONLY_TOOLS.has(name)) return 'read';
  return 'write';
}

/**
 * Which kinds a level gates.
 * @param level - one of `CONFIRM_LEVELS`.
 * @returns the set of kinds that need an approval; empty for `off`.
 */
export function gatedKinds(level) {
  switch (String(level ?? 'off')) {
    case 'all': return new Set(['read', 'write', 'destructive']);
    case 'writes': return new Set(['write', 'destructive']);
    case 'destructive': return new Set(['destructive']);
    case 'off': return new Set();
    default: return new Set();
  }
}

/** @returns the next-stricter level, for the refusal's "or lower it" hint. */
export function harsherLevel(level) {
  const index = CONFIRM_LEVELS.indexOf(String(level ?? 'off'));
  return index >= 0 && index + 1 < CONFIRM_LEVELS.length ? CONFIRM_LEVELS[index + 1] : null;
}

/**
 * Session-scoped approvals.
 *
 * One record per session and kind; issuing again replaces the previous record (so a second dialog
 * does not accumulate permissions), and revoking is explicit. Expiry is checked on read, so a
 * record that timed out behaves exactly like one that was never granted.
 *
 * @param options.ttlMs - default lifetime (default 5 minutes).
 * @param options.now - injectable clock.
 */
export function createConfirmations({ ttlMs = 5 * 60_000, now = () => Date.now(), limit = 64 } = {}) {
  /** @type {Map<string, { kind: string, expiresAt: number, grantedAt: number }>} */
  const records = new Map();
  const keyOf = (sessionKey, kind) => `${String(sessionKey ?? '')}\u0000${String(kind ?? '')}`;

  function prune(at) {
    for (const [key, record] of records) {
      if (record.expiresAt <= at) records.delete(key);
    }
    while (records.size > limit) {
      const oldest = [...records.entries()].sort((left, right) => left[1].grantedAt - right[1].grantedAt)[0];
      if (oldest === undefined) break;
      records.delete(oldest[0]);
    }
  }

  return {
    /**
     * @returns `{ kind, expiresAt, grantedAt }`.
     */
    grant({ sessionKey, kind, ttl, reason }) {
      const at = now();
      const lifetime = Number.isFinite(Number(ttl)) && Number(ttl) > 0 ? Number(ttl) : ttlMs;
      const record = { kind: String(kind ?? ''), grantedAt: at, expiresAt: at + lifetime, reason: String(reason ?? '') };
      records.set(keyOf(sessionKey, record.kind), record);
      prune(at);
      return { ...record };
    },
    /** @returns `{ ok, code, expiresAt }`; `code` is filled only when the check failed. */
    check({ sessionKey, kind }) {
      const at = now();
      const record = records.get(keyOf(sessionKey, kind));
      if (record === undefined || record.expiresAt <= at) {
        return { ok: false, code: 'CONFIRMATION_REQUIRED', expiresAt: 0 };
      }
      return { ok: true, code: '', expiresAt: record.expiresAt };
    },
    revoke({ sessionKey, kind }) {
      if (kind === undefined) {
        let removed = 0;
        for (const key of [...records.keys()]) {
          if (key.startsWith(`${String(sessionKey ?? '')}\u0000`)) { records.delete(key); removed += 1; }
        }
        return removed;
      }
      return records.delete(keyOf(sessionKey, kind)) ? 1 : 0;
    },
    /** @returns the live approvals of one session, for the status route. */
    list(sessionKey) {
      const at = now();
      return [...records.entries()]
        .filter(([key, record]) => key.startsWith(`${String(sessionKey ?? '')}\u0000`) && record.expiresAt > at)
        .map(([, record]) => ({ kind: record.kind, expiresAt: record.expiresAt }));
    },
    count() { prune(now()); return records.size; },
    revokeAll() { const count = records.size; records.clear(); return count; },
  };
}
