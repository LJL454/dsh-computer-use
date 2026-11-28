/**
 * The host half of process identity（方案 P0-5 / P1-6 / K04 的强目标）.
 *
 * `procident` (native) answers pid + creation time + image path + signer. This module is what makes that
 * answer *usable*:
 *
 *   * **strong means three fields.** A pid alone is not an identity — PIDs are reused — so an identity is
 *     `strong` only when the creation time *and* the image path are both known. Everything else is
 *     reported as weak with the missing field named.
 *   * **a cache with an age.** Identity calls are not free (they open the process), so they are cached per
 *     pid with a short TTL, and every read carries `ageMs`. A stale answer is labelled stale; it is never
 *     presented as current.
 *   * **same-process is a comparison, not a heuristic.** `sameProcess` compares the creation time exactly
 *     (that is the field that changes when a pid is reused) and the image path modulo case, so "Notepad
 *     again" and "the same Notepad" stop being the same sentence.
 */
export const IDENTITY_CODES = Object.freeze(['OK', 'PROCESS_NOT_FOUND', 'PROCESS_ACCESS_DENIED', 'PROCESS_ID_REQUIRED']);

const TEXT = (value) => (value === null || value === undefined ? '' : String(value));

/**
 * Normalise one `procident` reply into the shape the rest of the plugin compares.
 *
 * @param input.ok / pid / createdAt / imagePath / signer / signed / reason / error
 * @param input.sampledAt - when the worker answered (defaults to now).
 */
export function normalizeIdentity({ ok = false, pid = 0, createdAt = null, imagePath = null, signer = null, signed = null, reason = null, error = '', sampledAt = Date.now() } = {}) {
  const numericPid = Number(pid);
  const created = TEXT(createdAt) === '' ? null : TEXT(createdAt);
  const path = TEXT(imagePath) === '' ? null : TEXT(imagePath);
  const missing = [];
  if (!Number.isInteger(numericPid) || numericPid <= 0) missing.push('pid');
  if (created === null) missing.push('createdAt');
  if (path === null) missing.push('imagePath');
  return {
    ok: ok === true,
    pid: Number.isInteger(numericPid) && numericPid > 0 ? numericPid : null,
    createdAt: created,
    imagePath: path,
    signer: TEXT(signer) === '' ? null : TEXT(signer),
    signed: signed === true ? true : (signed === false ? false : null),
    strong: ok === true && missing.length === 0,
    missing,
    reason: TEXT(reason) === '' ? null : TEXT(reason),
    error: TEXT(error) === '' ? null : TEXT(error),
    sampledAt: Number.isFinite(Number(sampledAt)) ? Number(sampledAt) : Date.now(),
  };
}

/** A bounded, TTL'd cache of identities, keyed by pid. */
export function createIdentityCache({ ttlMs = 15_000, maxEntries = 64, now = Date.now } = {}) {
  const lifetime = Math.max(500, Number(ttlMs) || 15_000);
  const capacity = Math.max(2, Number(maxEntries) || 64);
  /** pid → { identity, expiresAt } */
  const entries = new Map();
  const counters = { hits: 0, misses: 0, expired: 0 };

  const prune = (at) => {
    for (const [pid, entry] of [...entries]) {
      if (entry.expiresAt <= at) { entries.delete(pid); counters.expired += 1; }
    }
    while (entries.size > capacity) {
      const oldest = [...entries.entries()].sort((left, right) => left[1].identity.sampledAt - right[1].identity.sampledAt)[0];
      if (oldest === undefined) break;
      entries.delete(oldest[0]);
    }
  };

  return {
    note(identity) {
      if (identity === null || identity === undefined || identity.pid === null) return null;
      const at = now();
      entries.set(identity.pid, { identity, expiresAt: at + lifetime });
      prune(at);
      return identity;
    },
    /** A live identity, or null. `ageMs` is on the identity itself, computed at read time. */
    lookup(pid) {
      const at = now();
      prune(at);
      const entry = entries.get(Number(pid));
      if (entry === undefined) { counters.misses += 1; return null; }
      counters.hits += 1;
      return describeIdentity(entry.identity, at);
    },
    /** The live identities as a Map, so a view can be built without re-sampling. */
    asMap() {
      const at = now();
      prune(at);
      return new Map([...entries.entries()].map(([pid, entry]) => [pid, entry.identity]));
    },
    /** Whether a fresh sample is needed (absent, expired, or older than `staleAfterMs`). */
    needsSample(pid, staleAfterMs = Math.floor(lifetime / 2)) {
      const found = this.lookup(pid);
      return found === null || (found.ageMs ?? 0) > staleAfterMs;
    },
    stats() {
      prune(now());
      return { entries: entries.size, capacity, ttlMs: lifetime, ...counters };
    },
  };
}

/** The receipt view: bounded, with the age spelled out. */
export function describeIdentity(identity, now = Date.now()) {
  if (identity === null || identity === undefined) return null;
  const ageMs = Number.isFinite(Number(identity.sampledAt)) ? Math.max(0, Number(now) - Number(identity.sampledAt)) : null;
  return {
    pid: identity.pid ?? null,
    createdAt: identity.createdAt ?? null,
    imagePath: identity.imagePath ?? null,
    signed: identity.signed ?? null,
    ...(identity.signer === null || identity.signer === undefined ? {} : { signer: String(identity.signer).slice(0, 160) }),
    strong: identity.strong === true,
    ...(Array.isArray(identity.missing) && identity.missing.length > 0 ? { missing: identity.missing } : {}),
    sampledAt: identity.sampledAt ?? null,
    ageMs,
  };
}

/**
 * Are these the same process *instance*?
 *
 * `createdAt` is compared exactly because it is the field a reused pid changes; the path is compared
 * case-insensitively because Windows paths are. A missing creation time is `unknown`, never `same`.
 */
export function sameProcess(left, right) {
  const a = left ?? {};
  const b = right ?? {};
  if (Number(a.pid) !== Number(b.pid) || !Number.isInteger(Number(a.pid))) {
    return { same: false, code: 'DIFFERENT_PID', differences: ['pid'] };
  }
  if (TEXT(a.createdAt) === '' || TEXT(b.createdAt) === '') {
    return { same: false, code: 'UNKNOWN_CREATION_TIME', differences: ['createdAt'] };
  }
  if (TEXT(a.createdAt) !== TEXT(b.createdAt)) {
    return { same: false, code: 'RECYCLED_PID', differences: ['createdAt'] };
  }
  const pathA = TEXT(a.imagePath).toLowerCase();
  const pathB = TEXT(b.imagePath).toLowerCase();
  if (pathA === '' || pathB === '') return { same: true, code: 'OK', differences: [], note: 'the same pid and creation time; the image path was not known on both sides' };
  if (pathA !== pathB) return { same: false, code: 'DIFFERENT_IMAGE', differences: ['imagePath'] };
  return { same: true, code: 'OK', differences: [] };
}

/** The worker command name, kept here so the host and the native half cannot drift apart silently. */
export const IDENTITY_COMMAND = 'procident';
