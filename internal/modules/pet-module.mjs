/**
 * Desktop Pet module (`桌宠`): encapsulates pet profile persistence, pet brain,
 * indicator integration, task celebration tracking, and `/pet/*` HTTP routes.
 */

import { dirname, join } from 'node:path';
import { PET_DEFAULTS, createPetStore } from '../pet-store.mjs';
import { createPetBrain, PET_IDLE_ACTIONS } from '../pet-brain.mjs';
import { deferStartupWork } from '../startup-work.mjs';

export function createPetModule({
  preferencesFilePath,
  visualPreferences,
  getIndicator,
  ensureIndicator,
  getLifecycle,
  sessionKey,
  isBusyExternal,
  logger,
} = {}) {
  let petStore = null;
  let petStoreError = '';
  try {
    petStore = createPetStore(join(dirname(preferencesFilePath), 'pet-profile.json'));
  } catch (error) {
    petStoreError = String(error?.message ?? error);
    logger?.warn?.('computer-use: desktop pet profile is unavailable: %s', petStoreError);
  }

  let petCommands = Promise.resolve();
  let petGeneration = null;
  let petDisposed = false;
  let petPublicCalls = 0;
  const petTurns = new Map();

  const reportError = (error) => {
    logger?.warn?.('computer-use: desktop pet: %s', String(error?.message ?? error));
  };

  const profile = () => petStore?.current ?? PET_DEFAULTS;
  const requested = () => petStore?.enabled === true;

  function hasActivePetTurn() {
    const lc = getLifecycle?.();
    const cutoff = Date.now() - 120_000;
    for (const [key, entry] of petTurns) {
      if (lc?.isTurnClosed(key, entry.id)) {
        petTurns.delete(key);
      } else if (entry.updatedAt >= cutoff) {
        return true;
      }
    }
    return false;
  }

  const isOperating = () => petPublicCalls > 0 || Boolean(isBusyExternal?.()) || hasActivePetTurn();

  const brain = createPetBrain({
    profile,
    reducedMotion: () => visualPreferences.current.values.reducedMotion === true,
    say: async (text, options) => (await getIndicator()?.petSay(text, options))?.applied === true,
    act: async (action, options) => (await getIndicator()?.petAction(action, options))?.applied === true,
    isOperating,
    onError: reportError,
  });

  function applyPreferences({ greet = false } = {}) {
    const result = petCommands.then(async () => {
      if (petDisposed) return { applied: false };
      const { enabled, heightDip, opacity, position } = profile();
      const currentIndicator = getIndicator();
      if (!enabled && !currentIndicator?.petVisible) {
        brain.setReady(false);
        return { applied: true };
      }
      const helper = ensureIndicator({ pet: true });
      if (!helper) return { applied: false, error: '桌面宠物辅助程序不可用' };
      const newGeneration = petGeneration !== helper.generation || helper.state === 'faulted';
      await helper.start();
      if (petDisposed) return { applied: false };
      if (enabled && newGeneration) {
        const visuals = visualPreferences.current;
        await helper.setVisualPreferences(visuals.values, visuals.revision);
      }
      const reply = await helper.setPetPreferences({ enabled, heightDip, opacity, position });
      const applied = reply?.applied === true;
      if (applied) petGeneration = helper.generation;
      brain.setReady(applied && enabled, { greet });
      if (applied) await brain.refresh();
      return applied ? { applied } : {
        applied,
        error: reply ? '桌宠素材或窗口加载失败' : '当前辅助程序版本不支持桌面宠物',
      };
    }).catch((error) => {
      reportError(error);
      return { applied: false, error: String(error?.message ?? error) };
    });
    petCommands = result;
    return result;
  }

  function restoreAfterHelperStart(supervisor) {
    if (requested() && petGeneration !== supervisor.generation && !supervisor.petVisible) {
      void applyPreferences();
    }
  }

  async function onEvent(event) {
    if (petDisposed || !requested()) return;
    switch (event.event) {
      case 'petMoved': petStore.save({ position: event.position }); break;
      case 'petClicked': await brain.interact('click'); break;
      case 'petDropped': await brain.interact('dropped'); break;
      case 'petBubbleClosed': brain.bubbleClosed(event.action === 'click'); break;
      case 'petContextAction':
        if (event.action === 'hide') {
          petStore.save({ enabled: false });
          petTurns.clear();
          await applyPreferences();
        } else {
          await brain.interact(event.action);
        }
        break;
    }
  }

  function noteTask(sessionId, turn, successful = false) {
    if (!requested() || turn == null || getLifecycle?.()?.isTurnClosed(sessionId, turn)) return;
    const key = sessionKey(sessionId);
    const id = String(turn);
    const previous = petTurns.get(key);
    petTurns.set(key, {
      id,
      successful: successful || (previous?.id === id && previous.successful),
      updatedAt: Date.now(),
    });
  }

  function onTurnEnded({ endedSession, endedTurn, reason, emergencyLatch }) {
    const petTurn = petTurns.get(endedSession);
    if (petTurn && (endedTurn === null || petTurn.id === endedTurn)) {
      petTurns.delete(endedSession);
      if (petTurn.successful && reason === 'completed' && emergencyLatch === null) {
        void brain.triggerCelebration().catch(reportError);
      }
    }
  }

  function clearSession(key) {
    petTurns.delete(key);
  }

  function beginPublicCall() {
    const active = requested();
    if (active) petPublicCalls += 1;
    return active;
  }

  function endPublicCall(wasActive) {
    if (wasActive) petPublicCalls -= 1;
  }

  function scheduleStartup() {
    return requested()
      ? deferStartupWork(() => { if (requested()) return applyPreferences({ greet: true }); }, 0)
      : () => {};
  }

  function celebrateLine(line) {
    if (!requested()) return;
    const timer = setTimeout(() => {
      void brain.triggerCelebration(line, { force: true }).catch(reportError);
    }, 650);
    timer.unref?.();
  }

  function refreshOnReducedMotion() {
    void brain.refresh().catch(reportError);
  }

  function registerRoutes(scoped, { registerRoute, routePrefix, readJsonBody, sendJson }) {
    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/pet/profile`,
      handler: async (req, res) => {
        try {
          if (req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              values: profile(),
              defaults: PET_DEFAULTS,
              visible: getIndicator()?.petVisible === true,
              error: petStoreError || null,
            });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'use GET or POST' });
          const body = await readJsonBody(req);
          const patch = body?.values ?? body;
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return sendJson(res, 400, { ok: false, error: '桌宠设置格式错误' });
          }
          if (!petStore) return sendJson(res, 500, { ok: false, error: petStoreError });
          const wasEnabled = requested();
          const values = petStore.save(patch);
          if (!values.enabled) petTurns.clear();
          const result = await applyPreferences({ greet: values.enabled && !wasEnabled });
          return sendJson(res, 200, { ok: true, values, visible: getIndicator()?.petVisible === true, ...result });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: pet profile route');

    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/pet/action`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'use POST' });
        try {
          const { action } = await readJsonBody(req) ?? {};
          if (!['chat', 'happy', 'toggleNap', 'testBubble', 'dismissBubble', 'randomIdle', ...PET_IDLE_ACTIONS].includes(action)) {
            return sendJson(res, 400, { ok: false, error: '未知的桌宠互动' });
          }
          if (!requested()) return sendJson(res, 409, { ok: false, error: '请先开启桌面宠物' });
          if (!getIndicator()?.petVisible) {
            const result = await applyPreferences();
            if (!result.applied) return sendJson(res, 503, { ok: false, error: result.error });
          }
          let applied;
          if (action === 'dismissBubble') {
            applied = (await getIndicator().petDismissBubble())?.applied === true;
            brain.bubbleClosed(false);
          } else {
            applied = await brain.interact(action);
          }
          return sendJson(res, 200, { ok: true, applied });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: pet action route');
  }

  let cancelStartup = () => {};
  function startDeferred() {
    cancelStartup = scheduleStartup();
  }

  function dispose() {
    petDisposed = true;
    cancelStartup();
    brain.dispose();
  }

  return {
    profile,
    requested,
    isOperating,
    applyPreferences,
    restoreAfterHelperStart,
    onEvent,
    onHelperDown: () => brain.setReady(false),
    noteTask,
    onTurnEnded,
    clearSession,
    beginPublicCall,
    endPublicCall,
    celebrateLine,
    refreshOnReducedMotion,
    reportError,
    startDeferred,
    registerRoutes,
    dispose,
  };
}
