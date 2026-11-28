/**
 * Background browser frame capture and interactive manual takeover over CDP.
 * Only the already-admitted connection for this session may supply pixels or receive input,
 * and strict background never sends Target.activateTarget or touches the main desktop.
 */

const ACTIVE_INPUT_WINDOW_MS = 400;
const MAX_LOSSLESS_PNG_BYTES = 3_500_000;
const VIEWPORT_CACHE_TTL_MS = 1500;
const MANUAL_VIEWPORT_TTL_MS = 5000;
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_PX = 6;

const sessionViewports = new WeakMap();

const KEY_DEFS = Object.freeze({
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  back: { key: 'Backspace', code: 'Backspace', vk: 8 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  prior: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  next: { key: 'PageDown', code: 'PageDown', vk: 34 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  plus: { key: '=', code: 'Equal', vk: 187 },
  equal: { key: '=', code: 'Equal', vk: 187 },
  '=': { key: '=', code: 'Equal', vk: 187 },
  minus: { key: '-', code: 'Minus', vk: 189 },
  '-': { key: '-', code: 'Minus', vk: 189 },
  bracketleft: { key: '[', code: 'BracketLeft', vk: 219 },
  '[': { key: '[', code: 'BracketLeft', vk: 219 },
  bracketright: { key: ']', code: 'BracketRight', vk: 221 },
  ']': { key: ']', code: 'BracketRight', vk: 221 },
  backslash: { key: '\\', code: 'Backslash', vk: 220 },
  '\\': { key: '\\', code: 'Backslash', vk: 220 },
  semicolon: { key: ';', code: 'Semicolon', vk: 186 },
  ';': { key: ';', code: 'Semicolon', vk: 186 },
  quote: { key: "'", code: 'Quote', vk: 222 },
  "'": { key: "'", code: 'Quote', vk: 222 },
  backquote: { key: '`', code: 'Backquote', vk: 192 },
  '`': { key: '`', code: 'Backquote', vk: 192 },
  slash: { key: '/', code: 'Slash', vk: 191 },
  '/': { key: '/', code: 'Slash', vk: 191 },
  period: { key: '.', code: 'Period', vk: 190 },
  '.': { key: '.', code: 'Period', vk: 190 },
  comma: { key: ',', code: 'Comma', vk: 188 },
  ',': { key: ',', code: 'Comma', vk: 188 },
  pause: { key: 'Pause', code: 'Pause', vk: 19 },
  printscreen: { key: 'PrintScreen', code: 'PrintScreen', vk: 44 },
  apps: { key: 'ContextMenu', code: 'ContextMenu', vk: 93 },
  contextmenu: { key: 'ContextMenu', code: 'ContextMenu', vk: 93 },
});

function normalizeUserUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed === 'about:blank') return 'about:blank';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function readViewportDimensions(metrics) {
  const visual = metrics?.cssVisualViewport;
  const layout = metrics?.cssLayoutViewport;
  const width = Math.round(Number(visual?.clientWidth || layout?.clientWidth || 0));
  const height = Math.round(Number(visual?.clientHeight || layout?.clientHeight || 0));
  return width > 0 && height > 0 ? { width, height } : null;
}

async function ensureViewport(entry, targetId, sessionId, options, maxAgeMs = VIEWPORT_CACHE_TTL_MS) {
  const cached = sessionViewports.get(entry.session);
  const now = performance.now();
  if (cached && cached.targetId === targetId && (now - cached.at) < maxAgeMs && cached.width > 0 && cached.height > 0) {
    return cached;
  }
  try {
    const metrics = await entry.connection.send('Page.getLayoutMetrics', {}, { ...options, sessionId });
    const dims = readViewportDimensions(metrics);
    if (dims) {
      const next = { targetId, width: dims.width, height: dims.height, at: performance.now() };
      sessionViewports.set(entry.session, next);
      return next;
    }
  } catch {
    // Keep prior cached viewport if layout metrics query raced with navigation.
  }
  return cached && cached.targetId === targetId ? cached : null;
}

function buttonBitmask(button) {
  if (button === 'left') return 1;
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 0;
}

function parseKeyCombo(raw) {
  const parts = String(raw ?? '').split('+').map(one => one.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  let alt = false;
  let ctrl = false;
  let meta = false;
  let shift = false;
  let keyToken = '';
  for (let i = 0; i < parts.length; i += 1) {
    const lower = parts[i].toLowerCase();
    if (i < parts.length - 1) {
      if (lower === 'ctrl' || lower === 'control') { ctrl = true; continue; }
      if (lower === 'alt' || lower === 'menu') { alt = true; continue; }
      if (lower === 'shift') { shift = true; continue; }
      if (lower === 'meta' || lower === 'win' || lower === 'cmd' || lower === 'command') { meta = true; continue; }
    }
    keyToken = parts[i];
  }
  if (!keyToken) return null;
  const lower = keyToken.toLowerCase();
  const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (shift ? 8 : 0);

  if (KEY_DEFS[lower]) {
    return { ...KEY_DEFS[lower], modifiers, alt, ctrl, meta, shift, lower };
  }
  const fMatch = /^f([1-9]|1[0-2])$/.exec(lower);
  if (fMatch) {
    const num = Number(fMatch[1]);
    return { key: `F${num}`, code: `F${num}`, vk: 111 + num, modifiers, alt, ctrl, meta, shift, lower };
  }
  if (/^[a-z]$/.test(lower)) {
    const upper = lower.toUpperCase();
    return {
      key: shift ? upper : lower,
      code: `Key${upper}`,
      vk: upper.charCodeAt(0),
      text: !ctrl && !alt && !meta ? (shift ? upper : lower) : undefined,
      modifiers, alt, ctrl, meta, shift, lower,
    };
  }
  if (/^[0-9]$/.test(lower)) {
    return {
      key: lower,
      code: `Digit${lower}`,
      vk: lower.charCodeAt(0),
      text: !ctrl && !alt && !meta ? lower : undefined,
      modifiers, alt, ctrl, meta, shift, lower,
    };
  }
  return null;
}

function editCommandsFor(parsed) {
  if (!parsed.ctrl || parsed.alt || parsed.meta) return null;
  if (parsed.lower === 'a' && !parsed.shift) return ['selectAll'];
  if (parsed.lower === 'c' && !parsed.shift) return ['copy'];
  if (parsed.lower === 'x' && !parsed.shift) return ['cut'];
  if (parsed.lower === 'v' && !parsed.shift) return ['paste'];
  if (parsed.lower === 'z' && !parsed.shift) return ['undo'];
  if ((parsed.lower === 'y' && !parsed.shift) || (parsed.lower === 'z' && parsed.shift)) return ['redo'];
  return null;
}

/**
 * Only the already-admitted connection for this session may supply pixels.
 * Uses lossless PNG when observing or resting, and fast JPEG Q90 during active manual gestures.
 */
export async function readBackgroundFrame({ current, signal, manual = false, lastInputAt = 0, onViewport } = {}) {
  const first = current();
  if (!first) return null;
  const { entry, targetId } = first;
  const options = { timeoutMs: 2500, signal };
  const attachment = await entry.session.prepare(targetId, ['Page'], options);
  const vp = await ensureViewport(entry, targetId, attachment, options);
  if (vp) onViewport?.(vp);

  const activeInput = manual === true && Number.isFinite(lastInputAt) && lastInputAt > 0
    && (performance.now() - lastInputAt) < ACTIVE_INPUT_WINDOW_MS;
  const captureParams = activeInput
    ? { format: 'jpeg', quality: 90, fromSurface: true, captureBeyondViewport: false }
    : { format: 'png', fromSurface: true, captureBeyondViewport: false };

  let result = await entry.connection.send('Page.captureScreenshot', captureParams, { ...options, sessionId: attachment });
  const checkStillValid = () => {
    const last = current();
    return Boolean(last && last.record === first.record && last.entry === entry && last.targetId === targetId && !signal?.aborted);
  };
  if (!checkStillValid() || typeof result?.data !== 'string' || !result.data) return null;

  let bytes = Buffer.from(result.data, 'base64');
  if (!activeInput && bytes.length > MAX_LOSSLESS_PNG_BYTES) {
    result = await entry.connection.send('Page.captureScreenshot', {
      format: 'jpeg', quality: 92, fromSurface: true, captureBeyondViewport: false,
    }, { ...options, sessionId: attachment });
    if (!checkStillValid() || typeof result?.data !== 'string' || !result.data) return null;
    bytes = Buffer.from(result.data, 'base64');
  }
  return bytes;
}

/**
 * Interactive manual takeover controller for a background headless browser.
 * Dispatches viewer mouse/wheel/keyboard/IME events via CDP without touching the main desktop.
 */
export function createBackgroundBrowserControl({ current, onTakeover, onReturn, onTargetSwitch } = {}) {
  let owner = 'agent';
  let heldButton = null;
  let lastPoint = { x: 0, y: 0 };
  let manualPointer = null;
  let cursorSync = null;
  let lastDown = { at: 0, x: 0, y: 0, button: '', count: 0 };
  let viewport = { targetId: '', width: 0, height: 0, at: 0 };
  let cachedSid = { connection: null, targetId: '', sessionId: '' };
  const touchedTargets = new Set();
  let unsubs = [];
  let watchedConnection = null;

  async function resolveManualSessionId(entry, targetId) {
    if (cachedSid.connection === entry.connection && cachedSid.targetId === targetId &&
        cachedSid.sessionId && entry.connection.connected) {
      return cachedSid.sessionId;
    }
    const sid = await entry.session.prepare(targetId, ['Page'], { timeoutMs: 1500 });
    cachedSid = { connection: entry.connection, targetId, sessionId: sid };
    return sid;
  }

  function noteViewport(vp) {
    if (vp && vp.width > 0 && vp.height > 0 && vp.targetId) {
      viewport = { targetId: String(vp.targetId), width: vp.width, height: vp.height, at: performance.now() };
    }
  }

  function detachWatcher() {
    for (const off of unsubs) {
      try { off(); } catch { /* ignore */ }
    }
    unsubs = [];
    watchedConnection = null;
  }

  function attachWatcher(entry) {
    if (!entry?.connection || watchedConnection === entry.connection) return;
    detachWatcher();
    watchedConnection = entry.connection;
    unsubs.push(entry.connection.on('Target.targetCreated', (params) => {
      if (owner !== 'manual') return;
      const info = params?.targetInfo;
      if (!info || info.type !== 'page' || !info.targetId) return;
      const cur = current();
      if (!cur || cur.entry !== entry) return;
      if (info.openerId && info.openerId === entry.session.boundTargetId) {
        touchedTargets.add(String(entry.session.boundTargetId));
        entry.session.boundTargetId = String(info.targetId);
        touchedTargets.add(String(info.targetId));
        viewport = { targetId: '', width: 0, height: 0, at: 0 };
        onTargetSwitch?.(String(info.targetId));
      }
    }));
    unsubs.push(entry.connection.on('Target.targetDestroyed', (params) => {
      if (owner !== 'manual') return;
      const destroyedId = String(params?.targetId ?? '');
      const cur = current();
      if (!cur || cur.entry !== entry || destroyedId === '' || destroyedId !== entry.session.boundTargetId) return;
      void entry.session.tabs({ timeoutMs: 1500 }).then((tabs) => {
        if (owner !== 'manual') return;
        const next = Array.isArray(tabs) && tabs.length > 0 ? tabs[tabs.length - 1] : null;
        if (next?.id) {
          entry.session.boundTargetId = String(next.id);
          viewport = { targetId: '', width: 0, height: 0, at: 0 };
          onTargetSwitch?.(String(next.id));
        }
      }).catch(() => {});
    }));
    void entry.connection.send('Target.setDiscoverTargets', { discover: true }, { timeoutMs: 1500 }).catch(() => {});
  }

  async function resolveCssViewport(entry, targetId, sessionId) {
    const now = performance.now();
    if (viewport.targetId === targetId && viewport.width > 0 && viewport.height > 0 && (now - viewport.at) < MANUAL_VIEWPORT_TTL_MS) {
      return viewport;
    }
    const fetched = await ensureViewport(entry, targetId, sessionId, { timeoutMs: 1500 }, MANUAL_VIEWPORT_TTL_MS);
    if (fetched) {
      noteViewport(fetched);
      return viewport;
    }
    return viewport.width > 0 && viewport.height > 0 ? viewport : null;
  }

  function mapNormalized(vp, nx, ny) {
    const x = Math.round((nx * Math.max(1, vp.width - 1)) / 100000);
    const y = Math.round((ny * Math.max(1, vp.height - 1)) / 100000);
    return {
      x: Math.max(0, Math.min(vp.width - 1, x)),
      y: Math.max(0, Math.min(vp.height - 1, y)),
    };
  }

  async function sendMouse(entry, sessionId, payload, timeoutMs = 1500) {
    await entry.connection.send('Input.dispatchMouseEvent', payload, { timeoutMs, sessionId });
  }

  async function releaseHeld(entry, sessionId) {
    if (!heldButton) return;
    const button = heldButton;
    heldButton = null;
    try {
      await sendMouse(entry, sessionId, {
        type: 'mouseReleased',
        x: lastPoint.x,
        y: lastPoint.y,
        button,
        buttons: 0,
        clickCount: lastDown.count || 1,
      }, 400);
    } catch {
      // Best-effort pointer release on return/blur.
    }
  }

  async function dispatchKey(entry, sessionId, rawKeys) {
    const parsed = parseKeyCombo(rawKeys);
    if (!parsed) return false;
    const opts = { timeoutMs: 2000, sessionId };

    // Handle browser navigation/reload shortcuts directly via CDP Page domain.
    if (parsed.alt && !parsed.ctrl && !parsed.meta && !parsed.shift && (parsed.lower === 'left' || parsed.lower === 'right')) {
      const history = await entry.connection.send('Page.getNavigationHistory', {}, opts);
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const idx = Number(history?.currentIndex ?? -1);
      const nextIdx = parsed.lower === 'left' ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < entries.length && entries[nextIdx]?.id !== undefined) {
        await entry.connection.send('Page.navigateToHistoryEntry', { entryId: entries[nextIdx].id }, opts);
      }
      return true;
    }
    if ((parsed.lower === 'f5' && !parsed.alt && !parsed.meta) || (parsed.ctrl && !parsed.alt && !parsed.meta && parsed.lower === 'r')) {
      await entry.connection.send('Page.reload', { ignoreCache: parsed.shift === true }, opts);
      return true;
    }

    const commands = editCommandsFor(parsed);
    const keyCalls = [
      entry.connection.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: parsed.key,
        code: parsed.code,
        windowsVirtualKeyCode: parsed.vk,
        nativeVirtualKeyCode: parsed.vk,
        modifiers: parsed.modifiers,
        ...(commands ? { commands } : {}),
      }, opts),
    ];
    if (parsed.text !== undefined) {
      keyCalls.push(entry.connection.send('Input.dispatchKeyEvent', {
        type: 'char',
        text: parsed.text,
        unmodifiedText: parsed.text,
        key: parsed.key,
        code: parsed.code,
        windowsVirtualKeyCode: parsed.vk,
        nativeVirtualKeyCode: parsed.vk,
        modifiers: parsed.modifiers,
      }, opts));
    }
    keyCalls.push(entry.connection.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.vk,
      nativeVirtualKeyCode: parsed.vk,
      modifiers: parsed.modifiers,
    }, opts));
    await Promise.all(keyCalls);
    return true;
  }

  async function dispatchText(entry, sessionId, text) {
    if (typeof text !== 'string' || text.length === 0) return false;
    if (text === ' ') {
      return dispatchKey(entry, sessionId, 'Space');
    }
    await entry.connection.send('Input.insertText', { text }, { timeoutMs: 2000, sessionId });
    return true;
  }

  function invalidateAfterManual(cur) {
    if (!cur?.entry?.session) return;
    const reason = '用户在后台浏览器接管并操作了页面，旧引用已失效，请先调用 browser_state 重新观察后再继续操作。';
    if (cur.targetId) touchedTargets.add(String(cur.targetId));
    for (const tid of touchedTargets) {
      cur.entry.session.invalidateTarget?.(tid, reason);
    }
    touchedTargets.clear();
    cur.entry.session.axBaselines?.clear?.();
  }

  async function handle(event) {
    if (!event || typeof event !== 'object') return { ok: false };
    if (event.kind === 'takeover') {
      const cur = current();
      if (!cur) return { ok: false, manual: false };
      if (owner === 'manual') return { ok: true, manual: true };
      owner = 'manual';
      manualPointer = null;
      cursorSync = null;
      touchedTargets.clear();
      if (cur.targetId) touchedTargets.add(String(cur.targetId));
      try {
        await onTakeover?.();
      } catch {
        // Keep takeover atomic even if abort callback throws.
      }
      attachWatcher(cur.entry);
      return { ok: true, manual: true };
    }
    if (event.kind === 'return') {
      const cur = current();
      if (cur && heldButton) {
        try {
          const sid = await cur.entry.session.prepare(cur.targetId, ['Page'], { timeoutMs: 400 });
          await releaseHeld(cur.entry, sid);
        } catch {
          heldButton = null;
        }
      } else {
        heldButton = null;
      }
      detachWatcher();
      if (cur) invalidateAfterManual(cur);
      owner = 'agent';
      try {
        await onReturn?.();
      } catch {
        // Return should always release agent control cleanly.
      }
      cursorSync = cur && manualPointer?.targetId === cur.targetId ? manualPointer : null;
      manualPointer = null;
      return { ok: true, manual: false };
    }
    if (event.kind !== 'input' || owner !== 'manual') return { ok: false };
    const cur = current();
    if (!cur) return { ok: false };
    const { entry, targetId } = cur;
    let sessionId;
    try {
      sessionId = await resolveManualSessionId(entry, targetId);
    } catch {
      cachedSid = { connection: null, targetId: '', sessionId: '' };
      return { ok: false };
    }

    try {
      if (Array.isArray(event.points) && event.points.length > 0) {
        const vp = await resolveCssViewport(entry, targetId, sessionId);
        if (!vp) return { ok: false };
        const button = ['left', 'right', 'middle'].includes(event.button) ? event.button : 'left';
        const pts = event.points.map(([nx, ny]) => mapNormalized(vp, nx, ny));
        const first = pts[0];
        const last = pts[pts.length - 1];
        lastPoint = last;
        await sendMouse(entry, sessionId, { type: 'mouseMoved', x: first.x, y: first.y, button: 'none', buttons: 0 });
        await sendMouse(entry, sessionId, { type: 'mousePressed', x: first.x, y: first.y, button, buttons: buttonBitmask(button), clickCount: 1 });
        for (let i = 1; i < pts.length; i += 1) {
          await sendMouse(entry, sessionId, { type: 'mouseMoved', x: pts[i].x, y: pts[i].y, button, buttons: buttonBitmask(button) });
        }
        await sendMouse(entry, sessionId, { type: 'mouseReleased', x: last.x, y: last.y, button, buttons: 0, clickCount: 1 });
        return { ok: true };
      }

      const params = event.params || {};
      const action = params.action;
      const modifiers = Number.isInteger(params.modifiers) ? (params.modifiers & 15) : 0;
      if (action === 'pointerUp') {
        await releaseHeld(entry, sessionId);
        return { ok: true };
      }
      if (action === 'key') {
        return { ok: await dispatchKey(entry, sessionId, params.keys) };
      }
      if (action === 'type') {
        return { ok: await dispatchText(entry, sessionId, params.text) };
      }
      if (action === 'navigate') {
        const safeUrl = normalizeUserUrl(params.url);
        if (!safeUrl) return { ok: false, error: '仅支持 http:// 或 https:// 网址' };
        touchedTargets.add(String(targetId));
        await entry.connection.send('Page.navigate', { url: safeUrl }, { timeoutMs: 10000, sessionId });
        return { ok: true, url: safeUrl };
      }
      if (action === 'back' || action === 'forward') {
        const history = await entry.connection.send('Page.getNavigationHistory', {}, { timeoutMs: 2000, sessionId });
        const entries = Array.isArray(history?.entries) ? history.entries : [];
        const idx = Number(history?.currentIndex ?? -1);
        const nextIdx = action === 'back' ? idx - 1 : idx + 1;
        if (nextIdx >= 0 && nextIdx < entries.length && entries[nextIdx]?.id !== undefined) {
          touchedTargets.add(String(targetId));
          await entry.connection.send('Page.navigateToHistoryEntry', { entryId: entries[nextIdx].id }, { timeoutMs: 3000, sessionId });
        }
        return { ok: true };
      }
      if (action === 'reload') {
        touchedTargets.add(String(targetId));
        await entry.connection.send('Page.reload', { ignoreCache: params.ignoreCache === true }, { timeoutMs: 3000, sessionId });
        return { ok: true };
      }
      if (action === 'dialog') {
        await entry.connection.send('Page.handleJavaScriptDialog', {
          accept: params.accept === true,
          ...(typeof params.promptText === 'string' ? { promptText: params.promptText } : {}),
        }, { timeoutMs: 2000, sessionId });
        return { ok: true };
      }
      if (action === 'switchTab') {
        const wantedId = String(params.targetId ?? '');
        if (!wantedId) return { ok: false };
        const tabs = await entry.session.tabs({ timeoutMs: 2000 });
        if (!tabs.some(t => t.id === wantedId)) return { ok: false };
        touchedTargets.add(String(targetId));
        entry.session.boundTargetId = wantedId;
        touchedTargets.add(wantedId);
        viewport = { targetId: '', width: 0, height: 0, at: 0 };
        onTargetSwitch?.(wantedId);
        return { ok: true, targetId: wantedId };
      }
      if (action === 'newTab') {
        const safeUrl = params.url ? normalizeUserUrl(params.url) : 'about:blank';
        if (!safeUrl) return { ok: false, error: '仅支持 http:// 或 https:// 网址' };
        const created = await entry.connection.send('Target.createTarget', { url: safeUrl }, { timeoutMs: 3000 });
        const newId = String(created?.targetId ?? '');
        if (!newId) return { ok: false };
        touchedTargets.add(String(targetId));
        entry.session.boundTargetId = newId;
        touchedTargets.add(newId);
        viewport = { targetId: '', width: 0, height: 0, at: 0 };
        onTargetSwitch?.(newId);
        return { ok: true, targetId: newId };
      }
      if (action === 'closeTab') {
        const wantedId = String(params.targetId ?? targetId);
        const tabs = await entry.session.tabs({ timeoutMs: 2000 });
        if (tabs.length <= 1 || !tabs.some(t => t.id === wantedId)) return { ok: false };
        touchedTargets.add(wantedId);
        await entry.connection.send('Target.closeTarget', { targetId: wantedId }, { timeoutMs: 2000 });
        entry.connection.detachSession?.(wantedId);
        if (entry.session.boundTargetId === wantedId) {
          const remaining = tabs.filter(t => t.id !== wantedId);
          const nextId = remaining[remaining.length - 1]?.id;
          if (nextId) {
            entry.session.boundTargetId = nextId;
            touchedTargets.add(nextId);
            viewport = { targetId: '', width: 0, height: 0, at: 0 };
            onTargetSwitch?.(nextId);
          }
        }
        return { ok: true };
      }
      if (['move', 'pointerDown', 'pointerMove', 'scroll'].includes(action)) {
        if (![params.x, params.y].every(n => Number.isInteger(n) && n >= 0 && n <= 100000)) return { ok: false };
        const vp = await resolveCssViewport(entry, targetId, sessionId);
        if (!vp) return { ok: false };
        const pt = mapNormalized(vp, params.x, params.y);
        lastPoint = pt;
        entry.session.lastPointer?.set(targetId, pt);
        manualPointer = { targetId, kind: 'sync', from: [params.x, params.y], to: [params.x, params.y],
          durationMs: 0, points: [[params.x, params.y, 0]] };

        if (action === 'move') {
          await sendMouse(entry, sessionId, { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, modifiers });
          return { ok: true };
        }
        if (action === 'pointerMove') {
          const btn = heldButton ?? 'none';
          await sendMouse(entry, sessionId, { type: 'mouseMoved', x: pt.x, y: pt.y, button: btn, buttons: buttonBitmask(heldButton), modifiers });
          return { ok: true };
        }
        if (action === 'pointerDown') {
          const button = ['left', 'right', 'middle'].includes(params.button) ? params.button : 'left';
          const now = performance.now();
          const sameSpot = lastDown.button === button
            && (now - lastDown.at) <= DOUBLE_CLICK_MS
            && Math.abs(pt.x - lastDown.x) <= DOUBLE_CLICK_PX
            && Math.abs(pt.y - lastDown.y) <= DOUBLE_CLICK_PX;
          const clickCount = sameSpot ? Math.min(3, lastDown.count + 1) : 1;
          lastDown = { at: now, x: pt.x, y: pt.y, button, count: clickCount };
          heldButton = button;
          await Promise.all([
            sendMouse(entry, sessionId, { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, modifiers }),
            sendMouse(entry, sessionId, { type: 'mousePressed', x: pt.x, y: pt.y, button, buttons: buttonBitmask(button), clickCount, modifiers }),
          ]);
          return { ok: true };
        }
        if (action === 'scroll') {
          const dy = Number(params.dy ?? 0);
          const dx = Number(params.dx ?? 0);
          if ((!Number.isFinite(dy) || dy === 0) && (!Number.isFinite(dx) || dx === 0)) return { ok: true };
          await sendMouse(entry, sessionId, {
            type: 'mouseWheel',
            x: pt.x,
            y: pt.y,
            deltaX: Number.isFinite(dx) ? dx : 0,
            deltaY: Number.isFinite(dy) ? -dy : 0,
            modifiers,
          });
          return { ok: true };
        }
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  return {
    handle,
    noteViewport,
    takeCursorSync: () => {
      const track = cursorSync;
      cursorSync = null;
      return track;
    },
    isManual: () => owner === 'manual',
    dispose: () => {
      detachWatcher();
      touchedTargets.clear();
      heldButton = null;
      owner = 'agent';
    },
  };
}
