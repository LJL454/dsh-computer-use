import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const BLESSING_DEFAULTS = Object.freeze({
  enabled: true,
  petSync: true,
  devMode: false,
  seen: Object.freeze({}),
  unlockedFestivals: Object.freeze([]),
});

function sanitizeState(raw, prior = BLESSING_DEFAULTS) {
  const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : prior.enabled;
  const petSync = typeof raw?.petSync === 'boolean' ? raw.petSync : prior.petSync;
  const devMode = typeof raw?.devMode === 'boolean' ? raw.devMode : prior.devMode;
  const seen = {};
  const sourceSeen = raw?.seen && typeof raw.seen === 'object' && !Array.isArray(raw.seen) ? raw.seen : prior.seen;
  for (const [key, value] of Object.entries(sourceSeen)) {
    if (typeof key === 'string' && key.trim() && typeof value === 'string' && value.trim()) {
      seen[key.trim().slice(0, 96)] = value.trim().slice(0, 64);
    }
  }
  const sourceUnlocked = Array.isArray(raw?.unlockedFestivals) ? raw.unlockedFestivals : prior.unlockedFestivals;
  const unlockedFestivals = [...new Set(
    sourceUnlocked.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().slice(0, 64)),
  )].slice(0, 200);
  return { enabled, petSync, devMode, seen, unlockedFestivals };
}

export function createBlessingStore(filePath) {
  let current = sanitizeState({});
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Invalid blessing state');
    }
    current = sanitizeState(parsed);
  } catch (error) {
    if (error instanceof SyntaxError) renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    else if (error?.code !== 'ENOENT') throw error;
  }

  function persist(next) {
    if (JSON.stringify(next) === JSON.stringify(current)) return structuredClone(current);
    const temporary = `${filePath}.${process.pid}.tmp`;
    mkdirSync(dirname(filePath), { recursive: true });
    try {
      writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      renameSync(temporary, filePath);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* retain original write error */ }
      throw error;
    }
    current = next;
    return structuredClone(current);
  }

  return {
    get current() { return structuredClone(current); },
    get enabled() { return current.enabled; },
    get petSync() { return current.petSync; },
    get devMode() { return current.devMode; },
    isSeen(key) { return Object.hasOwn(current.seen, String(key ?? '')); },
    saveConfig(patch = {}) {
      const next = sanitizeState({
        ...current,
        enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
        petSync: typeof patch.petSync === 'boolean' ? patch.petSync : current.petSync,
        devMode: typeof patch.devMode === 'boolean' ? patch.devMode : current.devMode,
      }, current);
      return persist(next);
    },
    markSeen(keys = [], festivalKey = '', timestamp = new Date().toISOString()) {
      const seen = { ...current.seen };
      for (const key of keys) {
        const clean = typeof key === 'string' ? key.trim().slice(0, 96) : '';
        if (clean && !Object.hasOwn(seen, clean)) seen[clean] = timestamp;
      }
      const unlockedFestivals = [...current.unlockedFestivals];
      const cleanFest = typeof festivalKey === 'string' ? festivalKey.trim().slice(0, 64) : '';
      if (cleanFest && !unlockedFestivals.includes(cleanFest)) unlockedFestivals.push(cleanFest);
      return persist(sanitizeState({ ...current, seen, unlockedFestivals }, current));
    },
    unlockFestival(festivalKey) {
      const cleanFest = typeof festivalKey === 'string' ? festivalKey.trim().slice(0, 64) : '';
      if (!cleanFest || current.unlockedFestivals.includes(cleanFest)) return structuredClone(current);
      return persist(sanitizeState({
        ...current,
        unlockedFestivals: [...current.unlockedFestivals, cleanFest],
      }, current));
    },
  };
}
