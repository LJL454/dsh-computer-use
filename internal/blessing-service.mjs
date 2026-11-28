import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BLESSING_FESTIVALS,
  BLESSING_THEMES,
  findBlessingScene,
  sceneKey,
} from './blessing-catalog.mjs';
import {
  nextBlessingBoundaryMs,
  resolveActiveBlessing,
} from './blessing-calendar.mjs';

function loadManifest(manifestDir) {
  const path = join(manifestDir, 'manifest.json');
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed.scenes === 'object' && parsed.scenes !== null) return parsed;
  } catch {
    /* manifest unavailable */
  }
  return { schema: 'dsh.blessings.pack/v1', scenes: {} };
}

function isFestivalUnlockedInState(festivalId, state) {
  if (!festivalId || !state) return false;
  const suffix = `:${festivalId}`;
  if (Array.isArray(state.unlockedFestivals) && state.unlockedFestivals.some(key => key.endsWith(suffix))) {
    return true;
  }
  const needle = `:${festivalId}:`;
  return Boolean(state.seen && Object.keys(state.seen).some(key => key.includes(needle)));
}

function latestCycleYearFor(festivalId, state, fallbackYear) {
  let best = 0;
  const suffix = `:${festivalId}`;
  if (Array.isArray(state?.unlockedFestivals)) {
    for (const key of state.unlockedFestivals) {
      if (!key.endsWith(suffix)) continue;
      const parsed = Number.parseInt(key.slice(0, key.length - suffix.length), 10);
      if (Number.isInteger(parsed) && parsed > best) best = parsed;
    }
  }
  const needle = `:${festivalId}:`;
  if (state?.seen) {
    for (const key of Object.keys(state.seen)) {
      const idx = key.indexOf(needle);
      if (idx <= 0) continue;
      const parsed = Number.parseInt(key.slice(0, idx), 10);
      if (Number.isInteger(parsed) && parsed > best) best = parsed;
    }
  }
  return best > 0 ? best : fallbackYear;
}

function parseFestivalIdFromFestivalKey(festivalKey) {
  const clean = String(festivalKey ?? '').trim();
  const idx = clean.indexOf(':');
  return idx > 0 ? clean.slice(idx + 1) : '';
}

function parseArtIdFromSceneFullKey(fullKey) {
  const clean = String(fullKey ?? '').trim();
  const idx = clean.indexOf(':');
  return idx > 0 ? clean.slice(idx + 1) : '';
}

export function createBlessingService({
  store,
  manifestDir,
  routePrefix = '/computer-use/blessings',
  petProfile = () => ({ nickname: '', birthday: { month: null, day: null } }),
  isOperating = () => false,
  onCelebrate = () => {},
  now = () => new Date(),
}) {
  const manifest = loadManifest(manifestDir);

  function decorateScene(festival, scene, { cycleYear = null, state = 'past', seen = false } = {}) {
    const artId = sceneKey(festival.id, scene.id);
    const meta = Object.hasOwn(manifest.scenes, artId) ? manifest.scenes[artId] : null;
    const themeId = scene.theme || festival.theme || 'festive-red';
    const theme = BLESSING_THEMES[themeId] || BLESSING_THEMES['festive-red'];
    const fullKey = cycleYear ? `${cycleYear}:${artId}` : '';
    let status = state;
    if (state === 'past') status = seen ? 'seen' : 'missed';
    return {
      id: scene.id,
      artId,
      fullKey,
      festivalName: festival.name,
      tabLabel: scene.tabLabel,
      badge: scene.badge,
      title: scene.title,
      body: scene.body,
      seal: scene.seal || festival.seal || '',
      petLine: scene.petLine,
      themeId,
      theme,
      status,
      seen,
      width: meta?.width ?? 1440,
      height: meta?.height ?? 960,
      orientation: meta?.orientation ?? 'landscape',
      artUrl: `${routePrefix}/art?id=${encodeURIComponent(artId)}`,
      available: meta !== null,
    };
  }

  function isArtAccessible(artId, date = now(), profile = petProfile()) {
    const found = findBlessingScene(artId);
    if (!found) return false;
    const active = resolveActiveBlessing(date, { birthday: profile?.birthday });
    if (active && active.festival.id === found.festival.id) {
      const slot = active.scenes.find(scene => scene.artId === artId);
      return Boolean(slot && slot.state !== 'upcoming');
    }
    const state = store ? store.current : null;
    return isFestivalUnlockedInState(found.festival.id, state);
  }

  function pending({ preview = '' } = {}) {
    const cleanPreview = String(preview ?? '').trim();
    if (cleanPreview) {
      return { ok: false, status: 403, error: '该节日尚未解锁，暂不可提前预览' };
    }

    const date = now();
    const profile = petProfile();
    const nextCheckMs = nextBlessingBoundaryMs(date, { birthday: profile?.birthday });
    if (!store || store.enabled !== true) {
      return { ok: true, pending: false, enabled: false, nextCheckMs };
    }
    const active = resolveActiveBlessing(date, { birthday: profile?.birthday });
    if (!active) {
      return { ok: true, pending: false, enabled: true, nextCheckMs };
    }
    store.unlockFestival(active.festivalKey);
    if (store.isSeen(active.activeKey)) {
      return { ok: true, pending: false, enabled: true, nextCheckMs };
    }
    if (isOperating()) {
      return { ok: true, pending: false, enabled: true, retryAfterMs: 15_000, nextCheckMs };
    }
    const visibleScenes = active.scenes
      .filter(scene => scene.state === 'past' || scene.state === 'current')
      .map(scene => decorateScene(active.festival, scene, {
        cycleYear: active.cycleYear,
        state: scene.state,
        seen: store.isSeen(scene.fullKey),
      }));
    return {
      ok: true,
      pending: true,
      preview: false,
      enabled: true,
      cycleYear: active.cycleYear,
      festivalKey: active.festivalKey,
      festival: { id: active.festival.id, name: active.festival.name },
      activeSceneId: active.activeScene.id,
      activeArtId: sceneKey(active.festival.id, active.activeScene.id),
      scenes: visibleScenes,
      nextCheckMs,
    };
  }

  function markSeen({ keys = [], festivalKey = '', celebrate = false, artId = '', preview = false } = {}) {
    const date = now();
    const profile = petProfile();
    const active = resolveActiveBlessing(date, { birthday: profile?.birthday });
    const state = store ? store.current : null;

    if (!preview && store) {
      const allowedKeys = (Array.isArray(keys) ? keys : []).filter(key => {
        const parsedArtId = parseArtIdFromSceneFullKey(key);
        return Boolean(parsedArtId && isArtAccessible(parsedArtId, date, profile));
      });
      const festId = parseFestivalIdFromFestivalKey(festivalKey);
      const allowedFestivalKey = festId
        && (active?.festival.id === festId || isFestivalUnlockedInState(festId, state))
        ? festivalKey
        : '';
      if (allowedKeys.length > 0 || allowedFestivalKey) {
        store.markSeen(allowedKeys, allowedFestivalKey);
      }
    }
    if (celebrate && store?.petSync === true && isArtAccessible(artId, date, profile)) {
      const found = findBlessingScene(artId);
      if (found?.scene?.petLine) onCelebrate(found.scene.petLine);
    }
    return { ok: true };
  }

  function gallery() {
    const date = now();
    const profile = petProfile();
    const active = resolveActiveBlessing(date, { birthday: profile?.birthday });
    if (active && store?.enabled === true) {
      store.unlockFestival(active.festivalKey);
    }
    const state = store ? store.current : { enabled: true, petSync: true, seen: {}, unlockedFestivals: [] };
    const year = date.getFullYear();

    const festivals = BLESSING_FESTIVALS.map(festival => {
      const activeHere = active?.festival.id === festival.id;
      const unlocked = activeHere || isFestivalUnlockedInState(festival.id, state);
      const cycleYear = activeHere
        ? active.cycleYear
        : (unlocked ? latestCycleYearFor(festival.id, state, year) : year);
      const festivalKey = `${cycleYear}:${festival.id}`;

      const festivalThemeId = festival.theme || 'festive-red';
      const festivalTheme = BLESSING_THEMES[festivalThemeId] || BLESSING_THEMES['festive-red'];

      if (!unlocked) {
        return {
          id: festival.id,
          name: festival.name,
          dateLabel: festival.dateLabel || '',
          seal: festival.seal || '',
          themeId: festivalThemeId,
          theme: festivalTheme,
          cycleYear,
          unlocked: false,
          active: false,
          sceneCount: festival.scenes.length,
          scenes: [],
        };
      }

      const scenes = activeHere
        ? active.scenes
          .filter(scene => scene.state !== 'upcoming')
          .map(scene => decorateScene(festival, scene, {
            cycleYear: active.cycleYear,
            state: scene.state,
            seen: store ? store.isSeen(scene.fullKey) : false,
          }))
        : festival.scenes.map(scene => {
          const fullKey = `${cycleYear}:${sceneKey(festival.id, scene.id)}`;
          return decorateScene(festival, scene, {
            cycleYear,
            state: 'past',
            seen: store ? store.isSeen(fullKey) : false,
          });
        });

      return {
        id: festival.id,
        name: festival.name,
        dateLabel: festival.dateLabel || '',
        seal: festival.seal || '',
        themeId: festivalThemeId,
        theme: festivalTheme,
        cycleYear,
        festivalKey,
        unlocked: true,
        active: activeHere,
        sceneCount: festival.scenes.length,
        scenes,
      };
    });

    return {
      ok: true,
      enabled: state.enabled,
      petSync: state.petSync,
      activeFestivalId: active?.festival.id ?? null,
      totalScenes: Object.keys(manifest.scenes).length,
      unlockedScenes: festivals.reduce((sum, item) => sum + (item.unlocked ? item.scenes.length : 0), 0),
      festivals,
    };
  }

  function saveConfig(patch = {}) {
    if (!store) return { ok: false, status: 500, error: '节日祝福存储不可用' };
    const saved = store.saveConfig(patch);
    return { ok: true, enabled: saved.enabled, petSync: saved.petSync };
  }

  function readArt(id) {
    const clean = String(id ?? '').trim();
    if (!Object.hasOwn(manifest.scenes, clean)) return null;
    if (!isArtAccessible(clean)) return null;
    const entry = manifest.scenes[clean];
    const filePath = join(manifestDir, entry.file);
    if (!existsSync(filePath)) return null;
    return { mime: entry.mime || 'image/jpeg', bytes: readFileSync(filePath) };
  }

  return { pending, markSeen, gallery, saveConfig, readArt };
}
