/**
 * The app view（方案 P0-5 的后半：真实实例身份 → 使用统计 → 唯一解析）.
 *
 * Three questions a caller actually asks, and the reason each needs an *instance* and not a name:
 *
 *   * **"which one is Notepad?"** — a name can be running twice; if two live instances share the image
 *     path, resolving by name is a guess, and a guess is refused (`APP_AMBIGUOUS`) instead of picking one.
 *   * **"did this app work in this conversation?"** — counted per *instance* (`imagePath` +
 *     creation time), because "Notepad was used 3 times" and "three Notepads, one each" are different
 *     facts and only the instance distinguishes them.
 *   * **"is this the same instance I used before?"** — the counters are keyed by the instance, so a reused
 *     pid with a fresh creation time starts at zero rather than inheriting someone else's history.
 *
 * Everything is bounded: counters are capped, old instances are pruned, and the receipt never carries a
 * window title or any other content — just the identity and the numbers.
 */
export const APP_CODES = Object.freeze(['OK', 'APP_NOT_RUNNING', 'APP_AMBIGUOUS', 'APP_NO_IDENTITY', 'APP_UNKNOWN']);

/** The key that names one process *instance*. A reused pid has a new creation time, so the key changes. */
export function instanceKey(identity) {
  if (identity === null || identity === undefined) return null;
  const path = String(identity.imagePath ?? '').toLowerCase();
  const created = String(identity.createdAt ?? '');
  if (path === '' || created === '') return null;
  return `${path}|${created}`;
}

/** The last path segment, which is what a caller usually says ("notepad"). */
export function appName(imagePath) {
  const text = String(imagePath ?? '');
  if (text === '') return '';
  const parts = text.split(/[\\/]/);
  return String(parts[parts.length - 1] ?? '').toLowerCase();
}

/**
 * Group the running windows by image path and say, per path, whether the resolution is unique.
 *
 * @param input.rows - the last enumeration (`windows` reply).
 * @param input.identities - `pid → identity` (the host's identity cache, or a map for tests).
 * @returns `{ apps: [{ name, imagePath, instances, unique }], unknown }`.
 */
export function viewApps({ rows = [], identities = new Map() } = {}) {
  const byPath = new Map();
  let unknown = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const pid = Number(row?.pid ?? 0);
    const identity = identities instanceof Map ? identities.get(pid) : identities?.[pid];
    if (identity === null || identity === undefined || identity.strong !== true) { unknown += 1; continue; }
    const key = String(identity.imagePath);
    const seen = byPath.get(key) ?? { imagePath: key, name: appName(key), instances: [], hwnds: [] };
    const instanceId = instanceKey(identity);
    if (!seen.instances.includes(instanceId)) seen.instances.push(instanceId);
    const hwnd = Number(row?.hwnd ?? 0);
    if (hwnd > 0 && !seen.hwnds.includes(hwnd)) seen.hwnds.push(hwnd);
    byPath.set(key, seen);
  }
  const apps = [...byPath.values()].map((one) => ({
    name: one.name,
    imagePath: one.imagePath,
    instances: one.instances.length,
    hwnds: one.hwnds.slice(0, 8),
    unique: one.instances.length === 1,
  })).sort((left, right) => right.instances - left.instances || left.name.localeCompare(right.name));
  return { ok: true, apps, unknown };
}

/** A name without the `.exe`, for comparing what a caller says with what the image path ends in. */
export function baseName(value) {
  return appName(value).replace(/\.exe$/i, '');
}

/**
 * Resolve a name to exactly one instance, or refuse.
 *
 * @param input.wanted - an app name (`notepad`, `notepad.exe`) or an image path.
 * @returns `{ ok, code, instance, candidates }`.
 */
export function resolveInstance({ wanted = '', rows = [], identities = new Map() } = {}) {
  const query = String(wanted ?? '').trim().toLowerCase();
  if (query === '') return { ok: false, code: 'APP_NOT_RUNNING', reason: 'no app name was given', instance: null, candidates: [] };
  const wantedBase = baseName(query);
  const view = viewApps({ rows, identities });
  const matches = view.apps.filter((one) => baseName(one.name) === wantedBase
    || one.imagePath.toLowerCase() === query
    || one.imagePath.toLowerCase().endsWith(`\\${query}`)
    || one.imagePath.toLowerCase().endsWith(`/${query}`)
    || one.imagePath.toLowerCase().endsWith(`\\${query}.exe`));
  if (matches.length === 0) {
    return { ok: false, code: 'APP_NOT_RUNNING', reason: `no running window belongs to "${query}"`, instance: null, candidates: [] };
  }
  const instances = matches.reduce((sum, one) => sum + one.instances, 0);
  const candidates = matches.map((one) => ({ name: one.name, imagePath: one.imagePath, instances: one.instances, hwnds: one.hwnds }));
  if (instances > 1 || matches.length > 1) {
    return {
      ok: false,
      code: 'APP_AMBIGUOUS',
      reason: `${instances} instance(s) match "${query}"${matches.length > 1 ? ` across ${matches.length} image paths` : ''}; name one window instead of the app`,
      instance: null,
      candidates,
    };
  }
  return { ok: true, code: 'OK', reason: 'exactly one instance matches', instance: candidates[0], candidates };
}

/**
 * Usage counters, per instance.
 *
 * @param input.limits - `{ entries, actions }` bounds.
 */
export function createAppUsage({ now = Date.now, limits = {} } = {}) {
  const maxEntries = Math.max(4, Number(limits.entries) || 64);
  const maxActions = Math.max(2, Number(limits.actions) || 32);
  /** instanceKey → { imagePath, name, createdAt, pid, uses, actions[], lastAt, firstAt } */
  const entries = new Map();
  let dropped = 0;

  function prune() {
    while (entries.size > maxEntries) {
      const oldest = [...entries.entries()].sort((left, right) => (left[1].lastAt ?? 0) - (right[1].lastAt ?? 0))[0];
      if (oldest === undefined) break;
      entries.delete(oldest[0]);
      dropped += 1;
    }
  }

  return {
    /**
     * Count one successful use of one instance.
     * @param input.identity - a *strong* identity; a weak one is counted separately as unknown.
     * @param input.action - the tool that succeeded (a name, never arguments).
     */
    note({ identity = null, action = '', sessionId = '' } = {}) {
      const at = now();
      const key = instanceKey(identity);
      if (key === null || identity?.strong !== true) {
        entries.set('unknown', {
          ...(entries.get('unknown') ?? { imagePath: null, name: '(unknown)', createdAt: null, pid: null, uses: 0, actions: [], firstAt: at }),
          uses: Number(entries.get('unknown')?.uses ?? 0) + 1,
          lastAt: at,
        });
        prune();
        return { ok: false, code: 'APP_NO_IDENTITY', key: null };
      }
      const previous = entries.get(key);
      const actions = [...(previous?.actions ?? []), String(action)].filter((one) => one !== '');
      entries.set(key, {
        imagePath: String(identity.imagePath),
        name: appName(identity.imagePath),
        createdAt: identity.createdAt ?? null,
        pid: Number(identity.pid ?? 0) || null,
        sessionId: String(sessionId ?? previous?.sessionId ?? ''),
        uses: Number(previous?.uses ?? 0) + 1,
        firstAt: previous?.firstAt ?? at,
        lastAt: at,
        actions: actions.slice(-maxActions),
      });
      prune();
      return { ok: true, code: 'OK', key, uses: entries.get(key).uses };
    },

    /** The counters, newest use first, bounded. */
    list({ limit = 20, sessionId = null } = {}) {
      const take = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
      const wanted = sessionId === null || sessionId === undefined ? null : String(sessionId);
      const rows = [...entries.entries()]
        .filter(([, one]) => wanted === null || one.sessionId === wanted)
        .map(([key, one]) => ({
          key,
          name: one.name,
          imagePath: one.imagePath,
          pid: one.pid,
          createdAt: one.createdAt,
          uses: one.uses,
          actions: [...one.actions],
          firstAt: one.firstAt,
          lastAt: one.lastAt,
        }))
        .sort((left, right) => (right.lastAt ?? 0) - (left.lastAt ?? 0));
      return { ok: true, total: rows.length, items: rows.slice(0, take), dropped };
    },

    /** For `/status`: counts only, never the rows. */
    stats() {
      return {
        instances: [...entries.keys()].filter((key) => key !== 'unknown').length,
        unknownUses: Number(entries.get('unknown')?.uses ?? 0),
        boundedActions: maxActions,
        dropped,
      };
    },

    clear() {
      const size = entries.size;
      entries.clear();
      return size;
    },
  };
}
