/**
 * Browser half of dsh-computer-use-ljl454 — the 「电脑操作」 chip.
 *
 * It registers one entry into the composer's official `conversation.input.left`
 * list slot, which the shell renders in the tool row between the permission and
 * plan chips and the model selector — the position the reference design shows.
 * The entry is a plain toggle: clicking it flips the capability for the Session
 * this composer belongs to, and the host refuses every `computer_*` tool call
 * while it is off.
 *
 * The chip talks to its host half over the plugin's own JSON route. Those routes
 * are registered through `ctx.webServer`, so they sit on the same origin as the
 * page and a relative fetch reaches them without touching the authenticated
 * `/api` surface.
 *
 * Everything is written against the host's own theme variables (`--dsw-*`) so
 * the control follows light/dark and any future theme without a private palette.
 */
window.__ModuleLoader__.load({
  id: 'dsh-computer-use-ljl454',
  factory(require) {
    const reactModule = require('react');
    /** The platform seed may hand back a namespace object; accept both shapes. */
    const React = reactModule !== null && typeof reactModule === 'object' && typeof reactModule.createElement === 'function'
      ? reactModule
      : reactModule?.default;

    const CSS_ID = 'dsh-computer-use-style';
    const ROUTE = '/computer-use';
    const LABEL = '电脑操作';
    const DIAGNOSTICS_LABEL = '诊断与更新';

    function createSidebarPacketReader(handlePacket) {
      let buf = new Uint8Array(512 * 1024);
      let readOff = 0;
      let writeOff = 0;
      return value => {
        if (writeOff + value.byteLength > buf.length) {
          const unread = writeOff - readOff;
          if (unread + value.byteLength > buf.length) {
            const larger = new Uint8Array(Math.max(buf.length * 2, unread + value.byteLength));
            larger.set(buf.subarray(readOff, writeOff));
            buf = larger;
          } else buf.copyWithin(0, readOff, writeOff);
          readOff = 0;
          writeOff = unread;
        }
        buf.set(value, writeOff);
        writeOff += value.byteLength;
        while (writeOff - readOff >= 16) {
          const view = new DataView(buf.buffer, readOff, 16);
          if (view.getUint32(0) !== 0x44534846) throw new Error('推流帧头同步异常');
          const payloadLength = view.getUint32(12, true);
          if (payloadLength > 16 * 1024 * 1024) throw new Error('推流单帧超出大小上限');
          const end = readOff + 16 + payloadLength;
          if (writeOff < end) break;
          handlePacket(
            view.getUint8(4),
            view.getUint8(5),
            view.getUint16(6, true),
            view.getUint16(8, true),
            buf.subarray(readOff + 16, end),
          );
          readOff = end;
        }
        if (readOff === writeOff) readOff = writeOff = 0;
      };
    }

    function parseAvcCodecFromAnnexB(data) {
      for (let i = 0; i + 6 < data.length; i++) {
        if (data[i] === 0 && data[i + 1] === 0) {
          let naluOff = -1;
          if (data[i + 2] === 1) naluOff = i + 3;
          else if (data[i + 2] === 0 && data[i + 3] === 1) naluOff = i + 4;
          if (naluOff > 0 && naluOff + 3 < data.length && (data[naluOff] & 0x1f) === 7) {
            const p = data[naluOff + 1].toString(16).padStart(2, '0');
            const c = data[naluOff + 2].toString(16).padStart(2, '0');
            const l = data[naluOff + 3].toString(16).padStart(2, '0');
            return `avc1.${p}${c}${l}`;
          }
        }
      }
      return 'avc1.4d4028';
    }

    const DIRECT_INPUT_OP = { move: 1, pointerMove: 2, pointerDown: 3, pointerUp: 4, scroll: 5 };
    const DIRECT_INPUT_BTN = { left: 0, middle: 1, right: 2 };
    function encodeDirectInputPacket(params) {
      const op = DIRECT_INPUT_OP[params?.action];
      if (!op) return null;
      const buf = new ArrayBuffer(16);
      const u8 = new Uint8Array(buf);
      const view = new DataView(buf);
      u8[0] = 0x44; // 'D'
      u8[1] = 0x49; // 'I'
      u8[2] = op;
      const btn = DIRECT_INPUT_BTN[params.button] ?? 0;
      const mod = (Number(params.modifiers ?? 0) & 0x0f);
      u8[3] = (mod << 2) | (btn & 0x03);
      view.setUint32(4, Math.max(0, Math.min(100000, Math.round(Number(params.x ?? 0)))), true);
      view.setUint32(8, Math.max(0, Math.min(100000, Math.round(Number(params.y ?? 0)))), true);
      view.setInt16(12, Math.max(-32768, Math.min(32767, Math.round(Number(params.dx ?? 0)))), true);
      view.setInt16(14, Math.max(-32768, Math.min(32767, Math.round(Number(params.dy ?? 0)))), true);
      return buf;
    }

    /**
     * The control states the host reports, named for a user.
     *
     * A chip that can only say on/off cannot express the state a user most needs to see
     * after pressing stop on something that is mid-batch: "stopping" is not "off" yet, and
     * saying off while the desktop is still being unwound is exactly the lie the review
     * called out.
     */
    const CONTROL_LABEL = {
      off: '未开启',
      observing: '仅观察',
      ready: '可操作',
      busy: '执行中',
      stopping: '停止中',
      stopped: '已停止',
    };

    /**
     * How often the chip re-reads the state while the host reports something in motion.
     *
     * A settled chip is *not* left alone — see {@link IDLE_SYNC_MS} — because the capability can
     * be changed from somewhere else (another page toggling the same Session, or a
     * `computer_stop` call). What this faster rate buys is the two moments a user is watching:
     * a batch running, and a stop draining.
     */
    const CONTROL_POLL_MS = 1500;

    /**
     * How often a *settled* chip re-reads the state.
     *
     * The chip used to stop reading as soon as it saw `ready` / `off` / `stopped`, and that
     * effect's dependencies were `[sessionId, readState]` — so nothing ever restarted it. Another
     * page, or a tool that disables the capability for the Session, left this page showing a
     * stale switch. A low-frequency read while the page is visible is the cheap fix; the sync
     * loop pauses while the document is hidden and reads immediately on focus or visibility
     * restore, so a background tab costs nothing.
     */
    const IDLE_SYNC_MS = 5000;

    const CSS = `
.dsh-cu-settings {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 2px;
}
.dsh-cu-settings-nav, .dsh-cu-segments {
  display: inline-flex;
  flex-wrap: wrap;
  align-self: flex-start;
  gap: 2px;
  padding: 4px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, Canvas);
}
.dsh-cu-settings-nav button, .dsh-cu-segments button {
  border: .5px solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
  padding: 4px 8px;
  min-height: 24px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-cu-settings-nav button[aria-pressed="true"], .dsh-cu-segments button[aria-pressed="true"] {
  background: var(--dsw-alias-bg-layer-3, Canvas);
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 17%, transparent));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsh-cu-settings-hint {
  font-size: 12px;
  opacity: 0.7;
  line-height: 1.5;
}
.dsh-cu-chip {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  max-width: 160px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-md, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-family);
  font-size: var(--dsw-font-xs-13, 13px);
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease, border-color .12s ease;
}
.dsh-cu-chip:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-cu-chip:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color);
  outline-offset: -1px;
}
.dsh-cu-chip[data-state="on"] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.dsh-cu-chip[data-state="on"]:hover:not(:disabled) {
  color: var(--dsw-alias-brand-primary);
}
.dsh-cu-chip[data-state="busy"],
.dsh-cu-chip:disabled {
  opacity: .55;
  cursor: default;
}
.dsh-cu-chip[data-state="error"],
.dsh-cu-chip[data-state="unmounted"] {
  color: var(--dsw-alias-state-error-primary);
}
/* The host half never mounted, so there is nothing to switch: say so in the cursor. */
.dsh-cu-chip[data-state="unmounted"] {
  cursor: help;
}
.dsh-cu-chip[data-state="unsupported"] {
  color: var(--dsw-alias-label-tertiary);
  cursor: not-allowed;
}
.dsh-cu-chip[data-state="unsupported"]:hover {
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-cu-chip .dsh-cu-label {
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-cu-chip .dsh-cu-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: .45;
}
.dsh-cu-chip[data-state="on"] .dsh-cu-dot {
  opacity: 1;
}
/* What the control is doing right now, next to whether it is on. */
.dsh-cu-chip[data-control="busy"] .dsh-cu-dot,
.dsh-cu-chip[data-control="stopping"] .dsh-cu-dot {
  background: var(--dsw-alias-state-warning-primary, currentColor);
  opacity: 1;
  animation: dsh-cu-pulse 1.1s ease-in-out infinite;
}
.dsh-cu-chip[data-control="stopped"] .dsh-cu-dot {
  opacity: .35;
}
/* A switch that did not come back. The position may be perfectly confirmed and rendering as
   on/off, so the warning rides on the dot instead of on data-state. */
.dsh-cu-chip[data-warning="switch"] .dsh-cu-dot {
  background: var(--dsw-alias-state-error-primary, currentColor);
  opacity: 1;
}
@keyframes dsh-cu-pulse {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.35); opacity: .6; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-cu-chip[data-control="busy"] .dsh-cu-dot,
  .dsh-cu-chip[data-control="stopping"] .dsh-cu-dot {
    animation: none;
  }
}
/* 效果面板（方案 4.18.8）：与芯片同一排，弹层向上展开。 */
.dsh-cu-fx-group, .dsh-cu-update, .dsh-cu-session-card {
  padding: 12px;
  background: var(--dsw-alias-bg-layer-3, Canvas);
  border: .5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: var(--dsw-radius-lg, 12px);
}
.dsh-cu-fx-group h3, .dsh-cu-session-card h3 {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
}
.dsh-cu-fx-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  font-size: 13px;
}
.dsh-cu-fx-row + .dsh-cu-fx-row, .dsh-cu-fx-row + .dsh-cu-fx-height,
.dsh-cu-fx-height + .dsh-cu-fx-height, .dsh-cu-fx-height + .dsh-cu-fx-row {
  border-top: .5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent));
}
.dsh-cu-fx-row:last-child { padding-bottom: 2px; }
.dsh-cu-fx-row > .dsh-cu-segments { flex: 0 0 auto; flex-wrap: nowrap; white-space: nowrap; }
.dsh-cu-fx-text { min-width: 0; display: grid; gap: 3px; }
.dsh-cu-fx-name { font-weight: 500; }
.dsh-cu-fx-note, .dsh-cu-fx-foot {
  color: var(--dsw-alias-label-secondary, currentColor);
  font-size: 12px;
  line-height: 1.45;
}
.dsh-cu-fx-foot {
  background: var(--dsw-alias-bg-module-platform, Canvas);
  border-radius: var(--dsw-radius-md, 8px);
  margin: 0;
  padding: 8px 12px;
}
.dsh-cu-fx-error { color: var(--dsw-alias-state-error-primary, light-dark(#a0212b, #ff929b)); }
.dsh-cu-fx-row input[type="checkbox"] {
  appearance: none;
  flex: 0 0 36px;
  position: relative;
  width: 36px;
  height: 20px;
  border: .5px solid var(--dsw-alias-border-l3, currentColor);
  margin: 0;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform, Canvas);
  cursor: pointer;
}
.dsh-cu-fx-row input[type="checkbox"]::before {
  content: '';
  position: absolute;
  top: 1px;
  left: 1px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary, GrayText);
  transition: transform 120ms ease;
}
.dsh-cu-fx-row input[type="checkbox"]:checked {
  background: var(--dsw-alias-brand-primary, Highlight);
  border-color: transparent;
}
.dsh-cu-fx-row input[type="checkbox"]:checked::before {
  transform: translateX(16px);
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsh-cu-fx-row select, .dsh-cu-update input[type="text"] {
  height: 30px;
  min-width: 0;
  border: .5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: var(--dsw-radius-md, 8px);
  color: var(--dsw-alias-label-primary, CanvasText);
  background-color: var(--dsw-alias-bg-layer-2, Canvas);
  padding: 0 8px;
  font: inherit;
}
.dsh-cu-fx-row select {
  appearance: none;
  padding-right: 25px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='none' stroke='%23888888' stroke-linecap='round' d='m3 5 3 3 3-3'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
}
.dsh-cu-fx-height-value { display: inline-flex; align-items: center; gap: 8px; }
.dsh-cu-fx-height-value output {
  min-width: 46px;
  padding: 2px 5px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, Canvas);
  color: var(--dsw-alias-label-secondary, currentColor);
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  text-align: right;
}
.dsh-cu-fx-height input[type="range"] {
  appearance: none;
  width: clamp(68px, 18vw, 185px);
  height: 14px;
  margin: 0;
  background: transparent;
  cursor: pointer;
}
.dsh-cu-fx-height input::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: 999px;
  background: linear-gradient(to right, var(--dsw-alias-brand-primary, Highlight) var(--dsh-cu-range-progress),
    var(--dsw-alias-border-l3, GrayText) var(--dsh-cu-range-progress));
}
.dsh-cu-fx-height input::-webkit-slider-thumb {
  appearance: none;
  margin-top: -5px;
  width: 14px;
  height: 14px;
  border: .5px solid var(--dsw-alias-border-l4, GrayText);
  border-radius: 50%;
  background: var(--dsw-alias-bg-layer-3, Canvas);
}
.dsh-cu-presets { display: flex; width: fit-content; margin: 4px 0 8px auto; }
.dsh-cu-settings :is(button, select, input):focus-visible, .dsh-cu-panel :is(button, select, input):focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, Highlight);
  outline-offset: 2px;
}
.dsh-cu-settings :is(button, select, input):disabled, .dsh-cu-panel :is(button, select, input):disabled {
  opacity: .5;
  cursor: default;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-cu-fx-row input[type="checkbox"]::before { transition: none; }
}
.dsh-cu-chip-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dsh-cu-chip-group {
  display: inline-flex;
  border: .5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, transparent);
}
.dsh-cu-chip-group .dsh-cu-chip { height: 26px; border-start-end-radius: 0; border-end-end-radius: 0; }
.dsh-cu-detail {
  position: relative;
  height: 26px;
  width: 26px;
  padding: 0;
  border: 0;
  border-inline-start: .5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: 0 var(--dsw-radius-md, 8px) var(--dsw-radius-md, 8px) 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  cursor: pointer;
}
.dsh-cu-detail:hover, .dsh-cu-detail[data-open="true"] { background: var(--dsw-alias-bg-layer-3, Canvas); }
.dsh-cu-panel {
  position: fixed;
  inset: auto;
  margin: 0;
  box-sizing: border-box;
  overflow: hidden;
  padding: 0 12px 12px;
  border: .5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-2, Canvas));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: var(--dsw-elevation-prominent, 0 10px 28px #0003);
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  -webkit-app-region: no-drag;
}
.dsh-cu-panel:popover-open { display: flex; flex-direction: column; }
.dsh-cu-panel > .dsh-cu-panel-bar { flex: none; height: 38px; }
.dsh-cu-panel-body { min-height: 0; overflow: auto; overscroll-behavior: contain; display: grid; gap: 8px; }
.dsh-cu-panel-bar, .dsh-cu-session-status { display: flex; align-items: center; gap: 8px; }
.dsh-cu-panel-title, .dsh-cu-session-status strong { flex: 1; font-weight: 600; }
.dsh-cu-session-status { min-height: 34px; }
.dsh-cu-panel-btn {
  min-height: 26px;
  padding: 3px 9px;
  border: .5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 24%, transparent));
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-cu-panel-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-module-platform, Canvas); }
.dsh-cu-panel-btn[data-variant="primary"] {
  background: var(--dsw-alias-brand-primary, Highlight);
  color: var(--dsw-alias-bg-layer-1, Canvas);
  border-color: transparent;
}
.dsh-cu-panel-btn[data-variant="danger"] {
  background: var(--dsw-alias-state-error-primary, light-dark(#a0212b, #bd3947));
  color: white;
  border-color: transparent;
}
.dsh-cu-panel-btn[data-variant="danger"]:hover:not(:disabled),
.dsh-cu-panel-btn[data-variant="primary"]:hover:not(:disabled) { filter: brightness(.94); }
.dsh-cu-panel-close {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 0;
  padding: 0;
  font-size: 18px;
  line-height: 1;
}
.dsh-cu-disclosure { padding: 6px 0; }
.dsh-cu-disclosure > summary { cursor: pointer; color: var(--dsw-alias-label-secondary, currentColor); }
.dsh-cu-diag-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.dsh-cu-diag-grid .dsh-cu-diag-row {
  display: grid;
  overflow-wrap: anywhere;
  align-content: start;
  gap: 2px;
  padding: 8px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-3, Canvas);
  border: .5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent));
}
.dsh-cu-approval {
  box-sizing: border-box;
  flex: none;
  margin: 0 auto;
  width: calc(100% - var(--dsh-composer-side-clearance, 0px) * 2 - var(--dsh-composer-dock-inset, 12px) * 4);
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - var(--dsh-composer-dock-inset, 12px) * 4);
  padding: 7px 12px;
  border: .5px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 32%, var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent)));
  border-radius: var(--dsw-radius-lg, 12px);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 6%, var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, Canvas)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  box-shadow: var(--dsw-elevation-panel, 0 2px 8px rgba(0, 0, 0, .06));
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsh-cu-approval-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-cu-approval-question {
  font-weight: 500;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsh-cu-approval-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh-cu-approval-grant-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 24px;
}
.dsh-cu-approval-grant-info {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
}
.dsh-cu-approval-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-state-warning-primary, DarkGoldenrod);
}
.dsh-cu-approval-grant-label {
  font-weight: 500;
  white-space: nowrap;
}
.dsh-cu-approval-muted {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 65%, transparent));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cu-approval-note {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 72%, transparent));
}
.dsh-cu-approval-dismiss {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 4px;
  font-size: 14px;
  line-height: 1;
  opacity: .65;
}
.dsh-cu-approval-dismiss:hover { opacity: 1; }
.dsh-cu-approval .dsh-cu-panel-btn { flex: none; margin: 0; }
.dsh-cu-action-review { max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-cu-diag {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-cu-diag-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-cu-diag-scope {
  font-size: 11px;
  letter-spacing: .04em;
  text-transform: uppercase;
  opacity: .6;
}
.dsh-cu-diag-when {
  font-size: 11px;
  opacity: .78;
}
.dsh-cu-diag-when.is-failed {
  color: var(--dsw-alias-state-error-primary, light-dark(#a0212b, #ff929b));
  opacity: 1;
}
.dsh-cu-diag-footnote {
  font-size: 11px;
  opacity: .62;
}
.dsh-cu-diag-empty {
  padding: 12px 0;
  opacity: .75;
}
.dsh-cu-diag-block {
  padding-top: 6px;
  border-top: 1px solid rgba(120, 132, 158, .18);
}
.dsh-cu-diag-title {
  margin-bottom: 3px;
  font-size: 11px;
  letter-spacing: .04em;
  text-transform: uppercase;
  opacity: .55;
}
.dsh-cu-diag-row {
  display: grid;
  grid-template-columns: minmax(72px, 116px) minmax(0, 1fr);
  gap: 2px 8px;
  padding: 2px 0;
}
.dsh-cu-diag-k {
  opacity: .72;
}
.dsh-cu-diag-v {
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dsh-cu-diag-n {
  grid-column: 2;
  font-size: 11px;
  opacity: .55;
  overflow-wrap: anywhere;
}
.dsh-cu-diag-blocknote {
  margin-top: 4px;
  font-size: 11px;
  opacity: .55;
}
.dsh-cu-settings .dsh-cu-diag {
  color: inherit;
}
.dsh-cu-settings .dsh-cu-panel,
.dsh-cu-settings .dsh-cu-diag-row {
  color: inherit;
}
.dsh-cu-bgb-chip-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 35%, transparent);
  border-radius: var(--dsw-radius-md, 6px);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 10%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.dsh-cu-bgb-chip-btn:hover {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 18%, transparent);
}
.dsh-cu-bgb-chip-btn[data-manual="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 16%, transparent);
}
.dsh-cu-bgb-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-brand-primary, Highlight);
}
.dsh-cu-bgb-chip-btn[data-manual="true"] .dsh-cu-bgb-chip-dot {
  background: var(--dsw-alias-state-warning-primary, DarkGoldenrod);
}
.dsh-cu-bgb-root {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-family: var(--dsw-font-family, system-ui, -apple-system, sans-serif);
  font-size: 12px;
}
.dsh-cu-bgb-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  flex-wrap: wrap;
  flex-shrink: 0;
}
.dsh-cu-bgb-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 14%, transparent);
  font-weight: 500;
  white-space: nowrap;
}
.dsh-cu-bgb-status[data-mode="agent"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 14%, transparent);
}
.dsh-cu-bgb-status[data-mode="manual"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 20%, transparent);
}
.dsh-cu-bgb-sdot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary, GrayText);
}
.dsh-cu-bgb-status[data-mode="agent"] .dsh-cu-bgb-sdot {
  background: var(--dsw-alias-brand-primary, Highlight);
}
.dsh-cu-bgb-status[data-mode="manual"] .dsh-cu-bgb-sdot {
  background: var(--dsw-alias-state-warning-primary, DarkGoldenrod);
}
.dsh-cu-bgb-fps {
  font-variant-numeric: tabular-nums;
  opacity: .72;
  font-size: 11px;
}
.dsh-cu-bgb-spacer {
  flex: 1 1 auto;
}
.dsh-cu-bgb-btn {
  box-sizing: border-box;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 28%, transparent));
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-cu-bgb-btn:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 14%, transparent);
}
.dsh-cu-bgb-btn:disabled {
  opacity: .42;
  cursor: default;
}
.dsh-cu-bgb-btn.is-takeover {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 16%, transparent);
  font-weight: 600;
}
.dsh-cu-bgb-btn.is-takeover:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 26%, transparent);
}
.dsh-cu-bgb-btn.is-return {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 70%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 22%, transparent);
  font-weight: 600;
}
.dsh-cu-bgb-btn.is-return:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 34%, transparent);
}
.dsh-cu-bgb-btn.is-danger:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, light-dark(#a0212b, #ff929b)) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, light-dark(#a0212b, #ff929b)) 16%, transparent);
}
.dsh-cu-bgb-btn.is-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, light-dark(#a0212b, #ff929b)) 65%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, light-dark(#a0212b, #ff929b)) 20%, transparent);
  font-weight: 600;
}
.dsh-cu-bgb-cookie {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, SeaGreen) 14%, transparent);
  color: var(--dsw-alias-state-success-primary, light-dark(#176b4b, #65d6a8));
}
.dsh-cu-bgb-cookie[data-persistent="false"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 16%, transparent);
  color: var(--dsw-alias-state-warning-primary, DarkGoldenrod);
}
.dsh-cu-bgb-empty-meta {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding: 8px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 12%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, CanvasText);
  pointer-events: auto;
}
.dsh-cu-bgb-select {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 28%, transparent));
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 10%, transparent));
  color: inherit;
  font-size: 11px;
}
.dsh-cu-bgb-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  overflow-x: auto;
  flex-shrink: 0;
}
.dsh-cu-bgb-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 180px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: color-mix(in srgb, currentColor 10%, transparent);
  color: inherit;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}
.dsh-cu-bgb-tab[data-active="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 16%, transparent);
  font-weight: 600;
}
.dsh-cu-bgb-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cu-bgb-tab-x {
  border: 0;
  background: transparent;
  color: inherit;
  opacity: .65;
  cursor: pointer;
  padding: 0 2px;
  line-height: 1;
}
.dsh-cu-bgb-tab-x:hover {
  opacity: 1;
}
.dsh-cu-bgb-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  flex-shrink: 0;
}
.dsh-cu-bgb-nav-btn {
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font-size: 13px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.dsh-cu-bgb-nav-btn:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 16%, transparent);
}
.dsh-cu-bgb-nav-btn:disabled {
  opacity: .35;
  cursor: default;
}
.dsh-cu-bgb-url {
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 24%, transparent));
  border-radius: 5px;
  background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 8%, transparent));
  color: inherit;
  font-size: 12px;
  outline: none;
}
.dsh-cu-bgb-url:focus {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 60%, transparent);
}
.dsh-cu-bgb-dialog {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 16%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 35%, transparent);
  flex-shrink: 0;
}
.dsh-cu-bgb-dialog-msg {
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cu-bgb-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 6px;
  background: #0d1016;
  user-select: none;
}
.dsh-cu-bgb-canvas {
  display: block;
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: 4px;
  outline: none;
  background: #181c24;
  box-shadow: 0 2px 14px rgba(0, 0, 0, .35);
}
.dsh-cu-bgb-canvas.is-manual {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-warning-primary, DarkGoldenrod) 82%, transparent), 0 4px 18px rgba(0, 0, 0, .45);
}
.dsh-cu-bg-surface { position: relative; flex: none; }
.dsh-cu-bg-cursor { position: absolute; inset: 0; pointer-events: none; transition: opacity 160ms ease; }
.dsh-cu-bg-cursor svg { position: absolute; overflow: visible; }
.dsh-cu-detail[data-update]::after { content: ''; position: absolute; right: 3px; top: 3px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary, Highlight); }
.dsh-cu-update-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dsh-cu-update-head strong { flex: 1; }
.dsh-cu-update-badge {
  color: var(--dsw-alias-label-secondary, currentColor);
  background: var(--dsw-alias-bg-module-platform, Canvas);
  padding: 2px 6px;
  border-radius: var(--dsw-radius-md, 8px);
  font-size: 12px;
}
.dsh-cu-update-badge[data-new="true"] { color: var(--dsw-alias-brand-primary, Highlight); }
.dsh-cu-update-source { position: relative; margin: 8px 0; display: flex; }
.dsh-cu-update-source input[type="text"] { flex: 1; padding-right: 38px; }
.dsh-cu-update-source button { position: absolute; right: 2px; top: 1px; }
.dsh-cu-update p { margin: .3em 0; overflow-wrap: anywhere; }
.dsh-cu-update-actions { display: flex; flex-wrap: wrap; gap: .5em; align-items: center; margin-top: .5em; }
.dsh-cu-update input[type="text"] { max-width: 100%; width: 31em; font: inherit; }
.dsh-cu-bgb-ime {
  position: absolute;
  left: 8px;
  bottom: 8px;
  width: 2px;
  height: 2px;
  padding: 0;
  margin: 0;
  border: 0;
  opacity: 0;
  resize: none;
  pointer-events: none;
}
.dsh-cu-bgb-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  padding: 20px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary, CanvasText);
  pointer-events: none;
}
.dsh-cu-bgb-toast {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(15, 23, 42, .88);
  color: #f8fafc;
  font-size: 12px;
  pointer-events: none;
  box-shadow: 0 4px 14px rgba(0, 0, 0, .35);
  white-space: nowrap;
}
.dsh-cu-bgb-title-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  margin-right: 4px;
}
`;

    /** The monitor glyph the reference design shows beside the label. */
    function MonitorIcon() {
      return React.createElement(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: false,
        },
        React.createElement('rect', { key: 'screen', x: 1.7, y: 2.7, width: 12.6, height: 8.6, rx: 1.5 }),
        React.createElement('path', { key: 'stand', d: 'M8 11.3v2.4' }),
        React.createElement('path', { key: 'base', d: 'M5.4 13.7h5.2' }),
      );
    }

    /**
     * The progress block the host put in the reply, or `null`.
     *
     * 只认 `source === 'worker-events'` 并且有实际计数的那一块：芯片**没有**别的进度来源，也不该有。
     * 一个凭已用时间算出来的百分比看起来一样、意思完全不同。
     * @param raw - `control.progress` from `/computer-use/state`.
     * @returns `{ tool, stage, step, completed, total, percent, live, stale, ageMs }` or null.
     */
    function progressFrom(raw) {
      if (raw === null || typeof raw !== 'object') return null;
      if (raw.source !== 'worker-events') return null;
      const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
      const completed = number(raw.completed);
      const total = number(raw.total);
      if (completed === null && total === null) return null;
      return {
        tool: typeof raw.tool === 'string' ? raw.tool : '',
        stage: typeof raw.stage === 'string' ? raw.stage : '',
        step: number(raw.step),
        completed,
        total,
        percent: number(raw.percent),
        live: raw.live === true,
        stale: raw.stale === true,
        ageMs: number(raw.ageMs) ?? 0,
      };
    }

    /**
     * 统一进度面（`/state` 的 `progress`）→ 面板要画的那点东西。
     *
     * 与 `progressFrom` 的分工：那个是**芯片**的一句短语（worker 事件给了分母才说 `3/8`）；这里是
     * 「已经有证据的步骤清单」。两条都只画有出处的数字：`percent` 为 `null` 就不画百分比，
     * `paused`（锁屏 / 等前台许可 / 待读回）单独计数，**不并进失败**。
     * @param raw - `statePayload.progress`.
     * @returns `{ steps, percent, summary, notes }`，没有步骤时 `null`（没有可说的就不说）。
     */
    function evidenceProgressFrom(raw) {
      if (raw === null || typeof raw !== 'object') return null;
      const steps = Array.isArray(raw.steps) ? raw.steps.filter((one) => one !== null && typeof one === 'object') : [];
      if (steps.length === 0) return null;
      const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
      return {
        steps: steps.map((one) => ({
          phase: typeof one.phase === 'string' ? one.phase : '',
          label: typeof one.label === 'string' ? one.label : '',
          state: typeof one.state === 'string' ? one.state : 'pending',
          evidence: typeof one.evidence === 'string' ? one.evidence : '',
        })),
        // 只有上游给了分母才可能有百分比；`null` 就是"不给假数字"。
        percent: Number.isFinite(Number(raw.percent)) ? Number(raw.percent) : null,
        summary: {
          running: count(raw?.summary?.running),
          paused: count(raw?.summary?.paused),
          failed: count(raw?.summary?.failed),
          done: count(raw?.summary?.done),
        },
        notes: Array.isArray(raw.notes) ? raw.notes.map((one) => String(one)) : [],
      };
    }

    /**
     * One short phrase for the chip's title: `3/8` when the worker has said how many steps there
     * are, otherwise just the stage it named. Never a percentage on its own.
     * @param progress - the block from {@link progressFrom}.
     * @returns a string, or `''` when there is nothing honest to say.
     */
    function describeProgress(progress) {
      if (progress === null || progress === undefined) return '';
      const where = progress.stage !== '' ? progress.stage : progress.tool;
      if (progress.total !== null && progress.total > 0) {
        const done = progress.completed === null ? (progress.step === null ? 0 : progress.step) : progress.completed;
        const counts = `${done}/${progress.total}`;
        return where === '' ? counts : `${where} ${counts}`;
      }
      return where;
    }

    /**
     * Turn a `/computer-use/state` payload into the chip's own status.
     *
     * The payload's *shape* is not re-checked here: {@link requestState} and
     * {@link requestToggle} already refused anything without a boolean `enabled`, so by the time
     * a payload reaches this function it is one the chip can render.
     * @param payload - the host's JSON reply.
     * @returns the status object the chip renders from.
     */
    function statusFrom(payload) {
      const control = payload.control ?? {};
      const lastAction = control.lastAction ?? null;
      const bg = payload.backgroundBrowser && typeof payload.backgroundBrowser === 'object'
        ? {
          active: payload.backgroundBrowser.active === true,
          instanceId: String(payload.backgroundBrowser.instanceId ?? ''),
          manual: payload.backgroundBrowser.manual === true,
          viewer: String(payload.backgroundBrowser.viewer ?? 'sidebar'),
        }
        : { active: false, instanceId: '', manual: false, viewer: 'sidebar' };
      return {
        phase: 'ready',
        mode: payload.mode?.mode || 'background',
        enabled: payload.enabled === true,
        supported: payload.supported !== false,
        note: payload.reason ?? '',
        control: typeof control.state === 'string' ? control.state : '',
        controlDetail: lastAction !== null && typeof lastAction.what === 'string' ? lastAction.what : '',
        desktopWriter: control.desktopWriter ?? null,
        subagents: payload.subagents ?? null,
        controlOwner: typeof control.lease?.owner === 'string' ? control.lease.owner : '',
        inFlight: Number.isFinite(control.inFlight) ? Number(control.inFlight) : 0,
        backgroundBrowser: bg,
        appBackground: payload.appBackground ?? null,
        // 复核第 2 条：进度来自 worker 自己的 v3 事件。没有事件时这里是 null，芯片照旧只显示"执行中"。
        progress: progressFrom(control.progress),
        // Whether the *last switch attempt* failed. Kept separate from `phase` because the two
        // questions are different: "what position is the capability in" can be answered again by
        // a read, while "your click did not take" stays true until the next successful switch.
        switchFailed: false,
      };
    }

    /**
     * A status for a read that failed, kept separate so both readers agree.
     *
     * 404 keeps its own phase: it is the one failure the user can act on by restarting the app,
     * and it must not be reported as a generic error. The status code rides on the error object
     * so a server that answers 404 with a JSON body still lands here.
     */
    function failedStatus(error) {
      const unmounted = error?.status === 404 || error?.message === 'HTTP 404';
      return {
        phase: unmounted ? 'unmounted' : 'error',
        enabled: false,
        supported: true,
        control: '',
        controlDetail: '',
        controlOwner: '',
        inFlight: 0,
        progress: null,
        switchFailed: false,
        note: unmounted
          ? '主机半未加载：/computer-use/state 返回 404'
          : String(error?.message ?? error),
      };
    }

    /**
     * Read a reply's JSON body without letting a malformed body hide the HTTP status.
     * @param response - the fetch reply.
     * @returns the decoded body, or `undefined` when it is not JSON.
     */
    async function readJson(response) {
      try {
        return await response.json();
      } catch {
        return undefined;
      }
    }

    /**
     * Build the failure for a reply the chip will not accept.
     *
     * The server's own `error` string is preferred over `HTTP <code>`, because "HTTP 500" tells a
     * user nothing while the host's message names the actual refusal. The status is kept on the
     * error so {@link failedStatus} can still recognise 404.
     * @param response - the fetch reply.
     * @param payload - its decoded body, when it had one.
     * @param fallback - message for a body with no `error` of its own.
     * @returns the error to reject with.
     */
    function replyFailure(response, payload, fallback) {
      const message = typeof payload?.error === 'string' && payload.error !== ''
        ? payload.error
        : fallback;
      const error = new Error(message);
      error.status = response.status;
      return error;
    }

    /**
     * Read one Session's capability state.
     *
     * Both readers go through here so that "what counts as a usable reply" is decided once:
     * the HTTP status, the host's own `ok` flag, and the *type* of `enabled` are all checked.
     * A reply that fails any of them is an error, not a state — treating `{ok: false}` as
     * "off" is how a chip ends up lying about the switch.
     * @param sessionId - the Session to ask about.
     * @param signal - abort signal for a read that is being superseded.
     * @returns the host's payload.
     */
    async function requestState(sessionId, signal) {
      const response = await fetch(`${ROUTE}/state?sessionId=${encodeURIComponent(sessionId)}`, {
        signal,
        headers: { accept: 'application/json' },
      });
      const payload = await readJson(response);
      if (!response.ok) throw replyFailure(response, payload, `HTTP ${response.status}`);
      if (payload?.ok === false) throw replyFailure(response, payload, 'the host refused the read');
      if (typeof payload?.enabled !== 'boolean') throw new Error('the host did not report an enabled flag');
      return payload;
    }

    /**
     * Ask the host to switch one Session's capability.
     *
     * The reply is the authority on the new state: turning it off is a *stop* on the host side
     * (revoke, cancel in flight, unwind what the worker is holding), so the answer only arrives
     * once that has happened, and its `enabled` / `control` are what the chip must show.
     * @param sessionId - the Session to switch.
     * @param enabled - the target value.
     * @returns the host's payload.
     */
    async function requestToggle(sessionId, enabled, mode, allowSubagents) {
      const response = await fetch(`${ROUTE}/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, enabled, ...(mode ? { mode } : {}), ...(allowSubagents === undefined ? {} : { allowSubagents }) }),
      });
      const payload = await readJson(response);
      if (!response.ok) throw replyFailure(response, payload, `HTTP ${response.status}`);
      if (payload?.ok === false) throw replyFailure(response, payload, 'the host refused the switch');
      if (typeof payload?.enabled !== 'boolean') throw new Error('the host did not report an enabled flag');
      return payload;
    }

    /**
     * Read the plugin-instance diagnostics (`/computer-use/status`).
     *
     * Separate from {@link requestState} on purpose: status is a **plugin-instance** snapshot (version,
     * build, platform, control, last failure), not this Session's switch. A failed status read must never be
     * rendered as "the capability is off", so it has its own entry point and its own error classes.
     * @param signal - abort signal for a read that is being superseded.
     * @returns the host's payload (an object; shape is projected by {@link statusModel}).
     */
    async function requestStatus(signal) {
      const response = await fetch(`${ROUTE}/status`, {
        signal,
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const payload = await readJson(response);
      if (!response.ok) {
        const error = replyFailure(response, payload, `HTTP ${response.status}`);
        error.kind = response.status === 404 ? 'unmounted' : response.status === 503 ? 'unavailable' : 'http';
        error.code = payload?.code;
        throw error;
      }
      if (payload === null || typeof payload !== 'object') {
        throw Object.assign(new Error('the host answered /computer-use/status with a body that is not JSON'), { kind: 'malformed' });
      }
      if (payload.ok === false) {
        const error = replyFailure(response, payload, 'the host refused the status read');
        error.kind = 'refused';
        error.code = payload.code;
        throw error;
      }
      return payload;
    }

    /** A finite number, or `null`. Never `Number(x)`: `null` must not become `0`. */
    function finiteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }

    /** A non-empty string, or `null`. An absent field is not an empty string. */
    function optionalText(value) {
      return typeof value === 'string' && value !== '' ? value : null;
    }

    /**
     * Whether the capability can run here, or `null` when the host did not say.
     *
     * Two shapes are accepted: an explicit `availability` block (`{ available, reason }`) or a plain
     * boolean, with `supported` as the older spelling of the same fact. A `reason` is only kept when one
     * was reported — it is never invented.
     * @param source - the `/status` payload.
     */
    function availabilityOf(source) {
      const raw = source.availability;
      if (raw !== null && raw !== undefined && typeof raw === 'object') {
        return {
          available: raw.available === true ? true : raw.available === false ? false : null,
          reason: optionalText(raw.reason),
        };
      }
      if (typeof raw === 'boolean') return { available: raw, reason: null };
      if (typeof source.supported === 'boolean') return { available: source.supported, reason: optionalText(source.reason) };
      return null;
    }

    /**
     * Whether a restart is needed for the running build to match the disk, or `null` when unknown.
     *
     * `release.stale` says the same thing in the older shape (served ≠ disk), so it is a fallback, not a
     * second signal: two flags that disagree would only invite a guess.
     */
    function restartRequiredOf(source, release) {
      if (typeof source.restartRequired === 'boolean') return source.restartRequired;
      if (typeof release.stale === 'boolean') return release.stale;
      return null;
    }

    /**
     * The most recent failure the status payload admits to, or `null`.
     *
     * No single field is agreed on yet, so the places a build could put it are checked in order and the
     * first one that carries a message wins. Absent everywhere stays `null`, and the panel then says
     * 「暂无失败记录」 instead of inventing one.
     * @param source - the `/status` payload.
     * @param control - its `control` block, which may carry its own last failure.
     */
    function lastErrorOf(source, control) {
      const candidates = [
        source.lastFailure,
        source.lastError,
        source.error,
        control.lastFailure,
        control.lastError,
        source.backend?.lastFailure,
        source.release?.lastFailure,
      ];
      for (const raw of candidates) {
        const message = typeof raw === 'string'
          ? optionalText(raw)
          : raw !== null && raw !== undefined && typeof raw === 'object'
            ? optionalText(raw.message) ?? optionalText(raw.error) ?? optionalText(raw.reason) ?? optionalText(raw.note)
            : null;
        if (message === null) continue;
        return {
          message: message.length > 400 ? `${message.slice(0, 400)}…` : message,
          at: typeof raw === 'object' ? finiteNumber(raw.at) ?? finiteNumber(raw.time) : null,
          kind: typeof raw === 'object' ? optionalText(raw.kind) : null,
          code: typeof raw === 'object' ? optionalText(raw.code) : null,
        };
      }
      return null;
    }

    /**
     * Project `/computer-use/status` into the four answers the basics panel gives.
     *
     * Nothing here is counted, averaged or proven: a field the payload does not carry stays `null` and the
     * panel draws `—`. The host's shape is allowed to grow, so every field is read by name and every read
     * is optional.
     * @param payload - the host's status payload.
     * @returns the panel model.
     */
    function statusModel(payload) {
      const source = payload !== null && typeof payload === 'object' ? payload : {};
      const release = source.release !== null && typeof source.release === 'object' ? source.release : {};
      const control = source.control !== null && typeof source.control === 'object' ? source.control : {};
      const lastAction = control.lastAction !== null && typeof control.lastAction === 'object' ? control.lastAction : {};
      return {
        version: optionalText(source.version),
        buildId: optionalText(source.buildId),
        platform: optionalText(source.platform),
        availability: availabilityOf(source),
        restartRequired: restartRequiredOf(source, release),
        release: {
          served: optionalText(release.served),
          disk: optionalText(release.disk),
          stale: typeof release.stale === 'boolean' ? release.stale : null,
        },
        control: {
          state: optionalText(control.state),
          enabled: typeof source.enabled === 'boolean' ? source.enabled : null,
          inFlight: finiteNumber(control.inFlight),
          what: optionalText(lastAction.what),
          owner: optionalText(control.desktopWriter?.label ?? control.lease?.owner),
        },
        lastError: lastErrorOf(source, control),
      };
    }

    /**
     * The one basics store every entry point shares.
     *
     * Two entry points — the settings section and the chip's details popover — read the same snapshot, so
     * they share one store instead of racing two. There is **no timer**: the store reads once when a panel
     * opens, and again only when the user presses 刷新. A closed panel costs nothing, and none of the four
     * facts this page shows gets better by being watched.
     * @returns the store: `{ snapshot, subscribe, open, close, read, dispose }`.
     */
    function createDiagnosticsStore() {
      const listeners = new Set();
      let state = {
        phase: 'idle',
        model: null,
        receivedAt: null,
        error: null,
        readers: 0,
        seq: 0,
      };
      let inflight = null;
      let epoch = 0;

      const emit = () => { for (const listener of [...listeners]) listener(state); };
      const set = (patch) => { state = { ...state, ...patch }; emit(); };

      /**
       * Read once. A read already on the wire is superseded, not queued: an old reply that lands late
       * must not overwrite a newer one.
       */
      async function read() {
        const readEpoch = epoch;
        const seq = state.seq + 1;
        inflight?.abort?.();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        inflight = controller;
        set({ seq, phase: state.model === null ? 'loading' : 'refreshing' });
        try {
          const payload = await requestStatus(controller?.signal);
          if (epoch !== readEpoch) return;
          inflight = null;
          set({ phase: 'ready', model: statusModel(payload), receivedAt: Date.now(), error: null });
        } catch (error) {
          if (epoch !== readEpoch) return;
          if (error?.name === 'AbortError') return;
          inflight = null;
          // 保留最后一次成功的数据与它的时刻：面板要能说"上次更新 ... / 这次读取失败"，
          // 而不是把旧数据画成最新的。
          set({
            phase: state.model === null ? 'failed' : 'stale',
            error: {
              kind: error?.kind ?? (error?.status === 404 ? 'unmounted' : 'network'),
              status: finiteNumber(error?.status),
              code: optionalText(error?.code),
              message: String(error?.message ?? error),
            },
          });
        }
      }

      return {
        snapshot: () => state,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        /** A panel mounted: one read, right now, and nothing afterwards. */
        open() {
          epoch += 1;
          state = { ...state, readers: state.readers + 1 };
          emit();
          void read();
        },
        /** A panel unmounted: keep the last snapshot, drop the reply nobody is watching. */
        close() {
          if (state.readers === 0) return;
          state = { ...state, readers: state.readers - 1 };
          if (state.readers === 0) {
            inflight?.abort?.();
            inflight = null;
          }
          emit();
        },
        read,
        dispose() {
          listeners.clear();
          inflight?.abort?.();
          inflight = null;
          state = { ...state, readers: 0 };
        },
      };
    }

    /** The store is a client-plugin singleton: two panels, one snapshot. */
    let diagnosticsStore = null;
    function diagnosticsStoreFor() {
      if (diagnosticsStore === null) diagnosticsStore = createDiagnosticsStore();
      return diagnosticsStore;
    }

    /**
     * Subscribe one component to the shared basics store.
     *
     * Mounting subscribes and asks for the one read; unmounting unsubscribes and drops the reply that
     * nobody is watching any more. There is no visibility juggling left to do: nothing polls.
     */
    function useDiagnostics() {
      const [state, setState] = React.useState(() => diagnosticsStoreFor().snapshot());
      React.useEffect(() => {
        const store = diagnosticsStoreFor();
        const unsubscribe = store.subscribe((next) => setState(next));
        store.open();
        return () => {
          unsubscribe();
          store.close();
        };
      }, []);
      return state;
    }

    /**
     * The chip itself.
     *
     * Three pieces of state, and the split between them is the whole point:
     *
     *   * `status` — what is rendered. React state, so a change redraws.
     *   * `current` — the request bookkeeping (session epoch, read sequence, in-flight toggle,
     *     current read's AbortController, mounted flag). A ref, because a click has to *see*
     *     "a switch is already in flight" synchronously: a second click in the same render pass
     *     must be refused, and `setStatus` is not visible until the next render.
     *   * the host's reply — the only thing allowed to declare the capability on or off.
     *
     * Every reply is accepted only if its epoch *and* read sequence still match, which is what
     * keeps a slow GET from overwriting a POST that already landed, and keeps a previous
     * Session's reply from touching the next Session's chip.
     * @param props - slot props; `sessionId` identifies the Session to enable.
     */
    const updateEvent = 'dsh-computer-use-update-status';
    const marketIndexUrl = 'https://ljl454.github.io/dsh-computer-use/index.json';

    async function updateRequest(route, body, signal) {
      const response = await fetch(`${ROUTE}/${route}`, {
        credentials: 'same-origin', cache: 'no-store', signal,
        ...(body === undefined ? {} : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }),
      });
      const payload = await readJson(response);
      if (!response.ok || !payload?.ok) throw replyFailure(response, payload, '无法读取插件设置');
      return payload;
    }

    function useUpdateStatus(delay = 0) {
      const [data, setData] = React.useState(null);
      React.useEffect(() => {
        let changed = false;
        const abort = new AbortController();
        const sync = event => { changed = true; setData(event.detail); };
        const load = () => {
          changed = false;
          void updateRequest('update-status', undefined, abort.signal)
            .then(result => { if (!changed && !abort.signal.aborted) setData(result); })
            .catch(() => {});
        };
        window.addEventListener(updateEvent, sync);
        const timer = setTimeout(load, delay);
        // The first automatic check starts 30 seconds after the plugin loads.
        const refresh = delay ? setTimeout(load, 47_000) : null;
        return () => {
          clearTimeout(timer);
          clearTimeout(refresh);
          abort.abort();
          window.removeEventListener(updateEvent, sync);
        };
      }, [delay]);
      return data;
    }

    function updateNotice(data) {
      const status = data?.status;
      if (status?.restartRequired) return `插件磁盘版本已更新为 v${status.installedVersion}，请重启 DeepSeek Harness 生效`;
      if (status?.hasUpdate === true && status?.latestVersion && status.latestVersion !== data?.preferences?.dismissedVersion)
        return `发现新版本 v${status.latestVersion}（当前 v${status.runningVersion}）`;
      return '';
    }

    function UpdateControls({ settings = false }) {
      const data = useUpdateStatus();
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState('');
      const status = data?.status;
      const preferences = data?.preferences;
      const notice = updateNotice(data);
      if (!settings && !notice) return null;

      async function send(route, payload) {
        setBusy(true);
        setMessage('');
        try {
          const result = await updateRequest(route, payload);
          window.dispatchEvent(new CustomEvent(updateEvent, { detail: result }));
        } catch (error) {
          setMessage(String(error.message));
        } finally {
          setBusy(false);
        }
      }
      const h = React.createElement;
      const button = (label, onClick) => h('button', { type: 'button', className: 'dsh-cu-panel-btn', disabled: busy, onClick }, label);
      const copySource = async () => {
        try {
          await navigator.clipboard.writeText(marketIndexUrl);
          setMessage('已复制市场源，请前往插件市场。');
        } catch {
          setMessage(`请手动复制 ${marketIndexUrl}`);
        }
      };
      const notes = status?.releaseNotesSummary;
      const updateLabel = status?.restartRequired ? '等待重启' : status?.error ? '检查失败' :
        status?.hasUpdate ? '有更新' : status?.checkedAt ? '已是最新' : '尚未检查';
      const checkUpdates = button(busy ? '检查中…' : '检查更新', () => { void send('update-check', {}); });
      return h('section', { className: 'dsh-cu-update', 'aria-label': '版本与自动更新' },
        settings ? h('div', { className: 'dsh-cu-update-head' },
          h('strong', null, '版本与自动更新' + (status?.runningVersion ? ' · v' + status.runningVersion : '')),
          h('span', { className: 'dsh-cu-update-badge', 'data-new': String(status?.hasUpdate === true) }, updateLabel),
          checkUpdates) : h('strong', null, notice),
        settings && status ? h(React.Fragment, null,
          status.hasUpdate ? h('p', null, '可更新至 v' + status.latestVersion) : null,
          h('p', null, status.checkedAt ? `最近检查 ${new Date(status.checkedAt).toLocaleString()} · ${status.source === 'market-index'
            ? '插件市场' : status.source === 'github-releases' ? 'GitHub Releases' : '来源未知'}` : '尚未检查'),
          status.error ? h('p', { className: 'dsh-cu-fx-error' }, status.error) : null) : null,
        status?.compatibleWithDsh === false ? h('p', null, '当前 DSH 版本不在新版的兼容范围内。') : null,
        !settings && !status?.restartRequired && notes ? h('details', null, h('summary', null, '更新摘要'), h('p', null, notes)) : null,
        settings ? h('div', { className: 'dsh-cu-update-source' },
          h('input', { type: 'text', readOnly: true, 'aria-label': '市场源地址', value: marketIndexUrl }),
          h('button', { type: 'button', className: 'dsh-cu-panel-btn', 'aria-label': '复制市场源', title: '复制市场源',
            onClick: copySource }, '⧉')) : null,
        !settings && !status?.restartRequired ? h('div', { className: 'dsh-cu-update-actions' },
            button('复制市场源', copySource),
            status?.releaseUrl ? h('a', { href: status.releaseUrl, target: '_blank', rel: 'noopener noreferrer' }, '查看更新说明') : null,
            button('忽略此版本', () => { void send('update-preferences', { dismissedVersion: status?.latestVersion }); })) : null,
        settings && preferences ? h(React.Fragment, null,
            settingRow('自动检测更新', '', h('input', {
              type: 'checkbox', role: 'switch', checked: preferences.autoCheck, disabled: busy,
              onChange: event => { void send('update-preferences', { autoCheck: event.target.checked }); },
            })),
            settingRow('检查间隔', '', h('select', {
              value: preferences.intervalHours, disabled: busy || !preferences.autoCheck,
              onChange: event => { void send('update-preferences', { intervalHours: Number(event.target.value) }); },
            }, [...new Set([6, 12, 24, 72, preferences.intervalHours])].sort((a, b) => a - b)
              .map(hours => h('option', { key: hours, value: hours }, `${hours} 小时`))))) : null,
        message ? h('p', { role: 'status' }, message) : null);
    }

    function ComputerUseChip(props) {
      const sessionId = props?.sessionId;
      const notice = updateNotice(useUpdateStatus(600));
      const [status, setStatus] = React.useState({ phase: 'loading', enabled: false, supported: true, note: '', control: '', controlDetail: '', controlOwner: '', inFlight: 0, progress: null, switchFailed: false });
      // A3: the details popover is its own piece of state. The toggle stays a toggle — opening the panel
      // is a separate button, never a second meaning for the same click.
      const [detailsOpen, setDetailsOpen] = React.useState(false);
      const detailsButton = React.useRef(null);
      const closeDetails = React.useCallback(() => setDetailsOpen(false), []);
      const current = React.useRef({ mounted: false, epoch: 0, readId: 0, toggling: false, read: null });

      /**
       * Read the state and, if this read is still the current one, show it.
       *
       * Called by the session effect, by the sync loop, and after a failed switch. It refuses to
       * start while a switch is in flight — the POST reply is authoritative then, and a
       * concurrent GET could only race it.
       * @param options.switchFailure - when set, this read is *confirming* a switch that did not
       *   come back. Its message is carried into the confirmed status, so a successful read does
       *   not silently erase the failure; and a read that fails too leaves the failure on screen
       *   instead of replacing it with its own.
       * @returns the status it applied, or `undefined` when it declined or was superseded.
       */
      const readState = React.useCallback((options = {}) => {
        const ref = current.current;
        if (sessionId === undefined || sessionId === null || !ref.mounted) return Promise.resolve(undefined);
        if (ref.toggling) return Promise.resolve(undefined);

        const epoch = ref.epoch;
        const readId = ++ref.readId;
        // Supersede the read already on the wire: even if its abort loses the race, its reply
        // fails the `readId` check below.
        ref.read?.abort();
        const controller = new AbortController();
        ref.read = controller;

        const settle = () => {
          if (ref.read === controller) ref.read = null;
        };
        /** Only a reply whose epoch and sequence still match may write state. */
        const accepted = () => ref.mounted && ref.epoch === epoch && ref.readId === readId;

        return requestState(sessionId, controller.signal)
          .then((payload) => {
            settle();
            if (!accepted()) return undefined;
            const next = statusFrom(payload);
            if (options.switchFailure !== undefined) {
              next.switchFailed = true;
              next.note = options.switchFailure;
            }
            setStatus(next);
            return next;
          })
          .catch((error) => {
            settle();
            if (error?.name === 'AbortError') return undefined;
            if (!accepted()) return undefined;
            console.warn('[computer-use] could not read the capability state:', error);
            // The confirming read failed as well: the failure it was confirming is still the most
            // useful thing on screen, so leave it there rather than swapping in this message.
            if (options.switchFailure !== undefined) return undefined;
            const next = failedStatus(error);
            setStatus(next);
            return next;
          });
      }, [sessionId]);

      // Session identity owns the request lifecycle. Changing Session is not a re-read of the same
      // chip: it invalidates every reply still on the wire, drops any in-flight switch, and shows
      // loading until this Session's own first read lands. The cleanup is what makes an unmounted
      // chip incapable of writing state — no reply may outlive the effect that started it.
      React.useEffect(() => {
        const ref = current.current;
        if (sessionId === undefined || sessionId === null) return undefined;
        ref.mounted = true;
        ref.epoch += 1;
        ref.readId += 1;
        ref.toggling = false;
        ref.read?.abort();
        ref.read = null;
        setStatus({ phase: 'loading', enabled: false, supported: true, note: '', control: '', controlDetail: '', controlOwner: '', inFlight: 0, progress: null, switchFailed: false });
        void readState();
        return () => {
          ref.mounted = false;
          ref.epoch += 1;
          ref.readId += 1;
          ref.toggling = false;
          ref.read?.abort();
          ref.read = null;
        };
      }, [sessionId, readState]);

      // Keep syncing, not just while something is moving.
      //
      // A chip that stops reading once it sees `ready` / `off` / `stopped` goes stale the moment
      // the capability is changed anywhere else — another page on the same Session, or a
      // `computer_stop` call that disables it. So the loop always re-arms: fast while the host
      // reports `busy` / `stopping`, slow when settled, paused while the document is hidden, and
      // read immediately on focus or visibility restore rather than waiting out the interval.
      //
      // The next read is armed from *what the read returned*, never from the rendered status: a
      // read that returns the same value changes no dependency, so an effect keyed on the status
      // would poll once and then go stale. Arming after the reply also makes overlapping requests
      // impossible by construction.
      React.useEffect(() => {
        if (sessionId === undefined || sessionId === null) return undefined;
        const doc = typeof document === 'undefined' ? undefined : document;
        const win = typeof window === 'undefined' ? undefined : window;
        let stopped = false;
        let timer = null;

        const arm = (ms) => {
          if (stopped) return;
          timer = setTimeout(tick, ms);
        };
        const tick = () => {
          if (stopped) return;
          timer = null;
          if (doc?.visibilityState === 'hidden') {
            arm(IDLE_SYNC_MS);
            return;
          }
          void readState().then((next) => {
            if (stopped) return;
            const inMotion = next !== undefined && (next.control === 'busy' || next.control === 'stopping');
            arm(inMotion ? CONTROL_POLL_MS : IDLE_SYNC_MS);
          });
        };
        /** Come back from a background tab, or a window the user just refocused, right away. */
        const wake = () => {
          if (stopped) return;
          if (timer !== null) clearTimeout(timer);
          tick();
        };

        doc?.addEventListener?.('visibilitychange', wake);
        win?.addEventListener?.('focus', wake);
        arm(CONTROL_POLL_MS);
        return () => {
          stopped = true;
          if (timer !== null) clearTimeout(timer);
          doc?.removeEventListener?.('visibilitychange', wake);
          win?.removeEventListener?.('focus', wake);
        };
      }, [sessionId, readState]);

      /**
       * Switch the capability, once.
       *
       * The order here is the fix for "clicking does not reliably control the state":
       *  1. `ref.toggling` is set **synchronously**, before any React state, so a second click in
       *     the same render pass is refused — `status.phase === 'busy'` cannot do that job,
       *     because the render that would show it has not happened yet.
       *  2. The read already in flight is invalidated *before* the POST, so a slow GET cannot come
       *     back and repaint the switch with the value it read a moment ago.
       *  3. The UI shows `busy` and keeps the last *confirmed* `enabled`; it does not paint the
       *     target value as if it had already succeeded.
       *  4. The reply decides. On failure the chip says so and then asks the host what the truth
       *     is — a lost response does not mean the server did not act, so it must not "restore"
       *     the old value by guessing.
       */
      const toggle = React.useCallback(() => {
        const ref = current.current;
        if (sessionId === undefined || sessionId === null || !ref.mounted) return;

        // A chip whose host half never mounted has nothing to toggle. Re-reading the state is the
        // only useful move: it recovers on its own if the host half came up since, and it keeps
        // the failure visible instead of pretending to switch.
        if (status.phase === 'unmounted') {
          setStatus((previous) => ({ ...previous, phase: 'loading' }));
          void readState();
          return;
        }
        if (status.supported === false) return;
        if (ref.toggling) return;
        if (status.phase === 'loading') return;
        ref.toggling = true;

        const next = !status.enabled;
        ref.readId += 1;
        ref.read?.abort();
        ref.read = null;
        // Keep the last *confirmed* position and clear the previous failure: what the user is
        // looking at now is "a switch is in flight", not the outcome of the last one.
        setStatus((previous) => ({ ...previous, phase: 'busy', note: '', switchFailed: false }));

        requestToggle(sessionId, next, next ? status.mode || 'background' : undefined)
          .then((payload) => {
            if (!ref.mounted) return;
            setStatus(statusFrom(payload));
          })
          .catch((error) => {
            console.error('[computer-use] could not change the capability state:', error);
            if (!ref.mounted) return;
            const note = String(error?.message ?? error);
            setStatus((previous) => ({ ...previous, phase: 'error', note, switchFailed: true }));
            // Let the confirming read through, then ask the host what actually happened: a lost
            // response does not mean the server did not act, so the chip must not guess the old
            // value back. If that read fails too, the failure above stays on screen.
            ref.toggling = false;
            void readState({ switchFailure: note });
          })
          .finally(() => {
            ref.toggling = false;
          });
      }, [sessionId, status.enabled, status.mode, status.phase, status.supported, readState]);


      const [liveBg, setLiveBg] = React.useState(() => bgBrowserStore.get(sessionId));
      const [liveApp, setLiveApp] = React.useState(() => bgAppStore.get(sessionId));
      React.useEffect(() => {
        if (!sessionId) { setLiveBg({ active: false, instanceId: '', manual: false, viewer: 'sidebar' }); return; }
        setLiveBg(bgBrowserStore.get(sessionId));
        return bgBrowserStore.subscribe(sessionId, setLiveBg);
      }, [sessionId]);
      React.useEffect(() => {
        setLiveApp(bgAppStore.get(sessionId));
        return bgAppStore.subscribe(sessionId, setLiveApp);
      }, [sessionId]);

      if (sessionId === undefined || sessionId === null) return null;

      const unsupported = status.supported === false;
      const dataState = unsupported
        ? 'unsupported'
        : status.phase === 'ready' ? (status.enabled ? 'on' : 'off') : status.phase;
      const controlState = typeof status.control === 'string' ? status.control : '';
      const controlLabel = CONTROL_LABEL[controlState] ?? '';
      // 复核第 2 条：这一批做到第几步。只在 worker 真的报过事件时才有值——没有事件时这一句为空，
      // 芯片照旧只说"执行中"，不会凭空出现一个 0%。
      const progressText = describeProgress(status.progress);
      const progressSuffix = controlState === 'busy' && progressText !== '' ? `（${progressText}）` : '';
      // Only the control states worth saying out loud go into the tooltip: "可操作" is the
      // normal case and would just be noise next to "已开启".
      const controlSuffix = status.enabled && (controlState === 'busy' || controlState === 'stopping' || controlState === 'stopped')
        ? `（${controlLabel}${controlState === 'busy' && status.controlDetail !== '' ? `：${status.controlDetail}` : ''}${controlState === 'busy' ? progressSuffix : ''}${status.inFlight > 1 ? `，${status.inFlight} 个调用` : ''}）`
        : '';
      // "Your click did not take" and "the position is X" are two facts, and the chip can hold
      // both: a confirming read may re-establish the position, but it must not erase the failure.
      const switchFailed = status.switchFailed === true;
      const position = status.enabled ? '已开启' : '已关闭';
      const title = unsupported
        ? `${LABEL}：当前平台不支持。${status.note}`
        : status.phase === 'unmounted'
          ? `${LABEL}：主机半没有加载，所以点击不会有反应（${status.note}）。请完全退出 DSH 再重新打开——桌面端的 profile 只在启动时组合一次；若重启后仍是这个状态，控制台里的 [computer-use] 日志会写出激活失败的原因。`
          : switchFailed && status.phase === 'error'
            // The switch failed *and* nothing could be read back, so the position on screen is
            // the last one ever confirmed — not a fresh report. Say both, because "the switch did
            // not take" and "we could not check" are different things to act on.
            ? `${LABEL}：这次切换没有成功（${status.note}），随后也没能读回状态。芯片上仍是最后一次确认过的位置「${position}」，点击可以重试。`
            : switchFailed
              ? `${LABEL}：这次切换没有成功（${status.note}）。主机现在报告的是「${position}」——芯片显示的就是它。点击可以再试一次。`
              : status.phase === 'error'
                ? `${LABEL}：未能确认状态（${status.note}）。芯片上显示的仍是最后一次确认过的状态，点击可以重试。`
                : status.enabled
                  ? `${LABEL}${controlSuffix}：已开启。模型可以截屏、移动鼠标、点击和输入。点击关闭。`
                  : `${LABEL}：已关闭。点击后模型可以在本会话操作这台电脑（截屏、鼠标、键盘、窗口与 UI 自动化）。`;

      // A3: 详情是**另一个按钮**，不是原开关的第二种含义。外层是一个 span（不是 button），
      // 所以 DOM 里没有嵌套按钮：点开关只切开关，点详情只开面板。
      const chip = React.createElement(
        'button',
        {
          key: 'toggle',
          type: 'button',
          className: 'dsh-cu-chip',
          'data-state': dataState,
          'data-control': controlState,
          // Present only while the last switch attempt failed, so the dot can say so even when the
          // position itself is confirmed and the chip is otherwise rendering as on/off.
          'data-warning': switchFailed ? 'switch' : undefined,
          'aria-pressed': status.enabled === true,
          'aria-label': unsupported
            ? `${LABEL}（当前平台不支持）`
            : status.phase === 'unmounted'
              ? `${LABEL}（主机半未加载）`
              : switchFailed
                ? `${LABEL}（切换失败，当前${position}）`
                : `${LABEL}${status.enabled ? `（已开启${controlSuffix === '' ? '' : controlSuffix.slice(1, -1)}）` : '（已关闭）'}`,
          title: detailsOpen
            ? `${title}（诊断面板已打开）`
            : `${title} 右侧「详情」可看版本、当前状态与停止入口。`,
          disabled: unsupported || status.subagents?.delegated === true || status.phase === 'loading' || status.phase === 'busy',
          onClick: toggle,
        },
        React.createElement(MonitorIcon, { key: 'icon' }),
        React.createElement('span', { className: 'dsh-cu-label', key: 'label' }, LABEL),
        React.createElement('span', { className: 'dsh-cu-dot', key: 'dot' }),
      );

      const bgActive = liveBg?.active === true || status.backgroundBrowser?.active === true;
      const bgManual = liveBg?.active === true ? liveBg.manual === true : status.backgroundBrowser?.manual === true;

      const detail = React.createElement('button', {
        key: 'details', type: 'button', ref: detailsButton, className: 'dsh-cu-detail',
        'data-update': notice ? '' : undefined, 'data-open': String(detailsOpen),
        'aria-expanded': detailsOpen, 'aria-haspopup': 'dialog',
        'aria-label': detailsOpen ? '收起电脑操作详情' : '打开电脑操作详情',
        title: notice || '电脑操作详情',
        onClick: () => setDetailsOpen(previous => !previous),
      }, detailsOpen ? '⌃' : '⌄');
      return React.createElement(
        'span',
        { className: 'dsh-cu-chip-wrap', key: 'wrap' },
        React.createElement('span', { className: 'dsh-cu-chip-group' }, chip, detail),
        bgActive
          ? React.createElement(
            'button',
            {
              key: 'bg-browser',
              type: 'button',
              className: 'dsh-cu-bgb-chip-btn',
              'data-manual': bgManual ? 'true' : 'false',
              title: bgManual ? '后台浏览器已接管（点击在右侧边栏查看或交回 agent）' : '在右侧边栏打开后台浏览器实时画面',
              onClick: () => openBackgroundBrowserTab(sessionId),
            },
            React.createElement('span', { key: 'dot', className: 'dsh-cu-bgb-chip-dot' }),
            bgManual ? '接管中' : '后台网页',
          )
          : null,
        liveApp.active ? React.createElement('button', {
          key: 'bg-app', type: 'button', className: 'dsh-cu-bgb-chip-btn',
          'data-manual': String(liveApp.manual), title: '打开后台应用侧边栏',
          onClick: () => sidebarOpeners.get('app')?.(sessionId),
        }, React.createElement('span', { className: 'dsh-cu-bgb-chip-dot' }), '后台应用') : null,
        detailsOpen
          ? React.createElement(SessionDiagnosticsPanel, {
            key: 'panel',
            sessionId,
            status,
            onStateChange: async (enabled, mode, allowSubagents) => {
              const value = await requestToggle(sessionId, enabled, mode, allowSubagents);
              setStatus(statusFrom(value));
              return value;
            },
            anchorRef: detailsButton,
            onClose: closeDetails,
          })
          : null,
      );
    }

    /* ---------------------------------------------------------- diagnostics UI -- */

    /** One label/value/note row. Rendered as ARIA row cells so it reads as a table without nesting one. */
    function diagRow(key, label, value, note) {
      return React.createElement(
        'div',
        { key, className: 'dsh-cu-diag-row', role: 'row' },
        React.createElement('span', { key: 'k', className: 'dsh-cu-diag-k', role: 'rowheader' }, label),
        React.createElement('span', { key: 'v', className: 'dsh-cu-diag-v', role: 'cell' }, value),
        note === undefined || note === null || note === '' ? null : React.createElement('span', { key: 'n', className: 'dsh-cu-diag-n' }, note),
      );
    }

    /** A titled block of rows. `rows` is an array of already-built elements. */
    function diagBlock(key, title, rows, note) {
      return React.createElement(
        'div',
        { key, className: 'dsh-cu-diag-block', role: 'table', 'aria-label': title },
        React.createElement('div', { key: 'title', className: 'dsh-cu-diag-title' }, title),
        ...rows,
        note === undefined || note === null || note === '' ? null : React.createElement('div', { key: 'note', className: 'dsh-cu-diag-blocknote' }, note),
      );
    }

    /** `hh:mm:ss` for a timestamp, or `—`. Local time: the reader is the person at this machine. */
    function timeText(at) {
      const stamp = finiteNumber(at);
      if (stamp === null || stamp <= 0) return '—';
      const date = new Date(stamp);
      const pad = (value) => String(value).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    /** What went wrong on the last read, in one sentence a user can act on. */
    function diagnosticsFailureText(error) {
      if (error === null || error === undefined) return '';
      const kind = String(error.kind ?? '');
      if (kind === 'unmounted') return '主机半未加载：/computer-use/status 返回 404。完全退出 DSH 再打开一次。';
      if (kind === 'unavailable') return '主机半暂时不可用（503）。稍后重试，或查看宿主日志。';
      if (kind === 'malformed') return '宿主返回的不是 JSON：响应体损坏或被中间层改写。';
      if (kind === 'refused') return `宿主拒绝了这次读取${error.code === null || error.code === undefined ? '' : `（${error.code}）`}。`;
      if (kind === 'http') return `宿主返回 HTTP ${error.status ?? '?'}。`;
      return `网络错误：${error.message ?? '无法连接宿主'}`;
    }

    /**
     * The basics: is it on, how do I stop it, why did it fail, which build is this.
     *
     * The name `DiagnosticsBody` stays because both entry points render it by that name; the content is
     * only those four questions. Nothing here counts, averages or tries to prove anything, and "unknown"
     * is `—` rather than a zero. The header always says whether what is on screen came from this read or
     * from the last successful one.
     */
    function DiagnosticsBody(props) {
      const state = props.state ?? {};
      const model = props.model ?? state.model;
      const onRefresh = typeof props.onRefresh === 'function' ? props.onRefresh : null;
      const [copyNote, setCopyNote] = React.useState('');

      /** Copy the four facts as JSON. A missing clipboard is reported, never thrown. */
      const copyReport = () => {
        const report = {
          version: model === null || model === undefined ? null : model.version,
          buildId: model === null || model === undefined ? null : model.buildId,
          platform: model === null || model === undefined ? null : model.platform,
          availability: model === null || model === undefined ? null : model.availability,
          lastError: model === null || model === undefined ? null : model.lastError,
        };
        const copied = () => setCopyNote('已复制');
        const failed = () => setCopyNote('复制失败：剪贴板不可用，可手动选中这一页的信息');
        try {
          const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
          if (clipboard === undefined || clipboard === null || typeof clipboard.writeText !== 'function') {
            failed();
            return;
          }
          const written = clipboard.writeText(JSON.stringify(report, null, 2));
          if (written !== null && typeof written?.then === 'function') written.then(copied).catch(failed);
          else copied();
        } catch {
          failed();
        }
      };

      const refresh = () => { if (onRefresh !== null) onRefresh(); };

      const header = React.createElement(
        'div',
        { key: 'header', className: 'dsh-cu-diag-head' },
        React.createElement('span', { key: 'scope', className: 'dsh-cu-diag-scope' }, '基础信息'),
        React.createElement(
          'span',
          { key: 'when', className: `dsh-cu-diag-when${state.error === null || state.error === undefined ? '' : ' is-failed'}` },
          state.error === null || state.error === undefined
            ? `上次更新 ${timeText(state.receivedAt)}`
            : `本次读取失败（保留 ${timeText(state.receivedAt)} 的数据）：${diagnosticsFailureText(state.error)}`,
        ),
      );

      const actions = React.createElement(
        'div',
        { key: 'actions', className: 'dsh-cu-panel-bar' },
        React.createElement('button', { key: 'copy', type: 'button', className: 'dsh-cu-panel-btn', onClick: copyReport }, '复制诊断信息'),
        React.createElement('button', { key: 'refresh', type: 'button', className: 'dsh-cu-panel-btn', disabled: onRefresh === null, onClick: refresh }, '刷新'),
      );

      const notes = [
        copyNote === '' ? null : React.createElement('div', { key: 'copy', className: 'dsh-cu-diag-footnote' }, copyNote),
      ];

      if (model === null || model === undefined) {
        return React.createElement(
          'div',
          { className: 'dsh-cu-diag' },
          header,
          actions,
          ...notes,
          React.createElement('div', { key: 'empty', className: 'dsh-cu-diag-empty' }, state.phase === 'failed' ? '读不到基础信息。' : '正在读取基础信息…'),
        );
      }

      const release = model.release ?? {};
      const control = model.control ?? {};

      // a) 开没开、桌面此刻在做什么。两个事实分开说：enabled 是授权，control.state 才是"执行中/停止中"。
      const controlRows = [
        diagRow('enabled', '电脑操作', control.enabled === null ? '—' : control.enabled ? '已开启' : '未开启', ''),
        diagRow('state', '当前状态', CONTROL_LABEL[control.state] ?? control.state ?? '—', ''),
        diagRow('inflight', '处理中', control.inFlight === null ? '—' : `${control.inFlight} 个`, ''),
        diagRow('what', '最近动作', control.what ?? '—', control.owner === null ? '' : `持有者 ${control.owner}`),
      ];

      // d) 版本与构建号。缺字段就是 `—`；不拿别的构建号顶替 buildId。
      const availability = model.availability;
      const availabilityText = availability === null || availability.available === null
        ? '—'
        : `${availability.available ? '可用' : '不可用'}${availability.reason === null ? '' : `（${availability.reason}）`}`;
      const buildRows = [
        diagRow('version', '版本', model.version ?? '—', ''),
        diagRow('build', '构建 buildId', model.buildId ?? '—', ''),
        diagRow('platform', '平台', model.platform ?? '—', ''),
        diagRow('availability', '可用性', availabilityText, ''),
        diagRow('restart', '需要重启', model.restartRequired === null ? '—' : model.restartRequired ? '需要（重启 DSH 后生效）' : '不需要', ''),
        diagRow('served', '服务中的构建', release.served ?? '—', 'release-manifest 的构建号'),
        diagRow('disk', '磁盘上的构建', release.disk ?? '—', release.stale === true ? '两者不一致：重载宿主才会生效' : ''),
      ];

      // c) 失败原因与下一步。有记录就照抄，没有就直说没有。
      const failureRows = model.lastError === null
        ? [diagRow('none', '最近失败', '暂无失败记录', '')]
        : [
          diagRow('message', '最近失败', model.lastError.message, model.lastError.at === null ? '' : `发生在 ${timeText(model.lastError.at)}`),
          diagRow('code', '错误码', [model.lastError.code, model.lastError.kind].filter((one) => one !== null && one !== undefined).join(' · ') || '—', ''),
        ];

      return React.createElement(
        'div',
        { className: 'dsh-cu-diag' },
        header,
        actions,
        ...notes,
        React.createElement('section', { key: 'control', role: 'table', className: 'dsh-cu-diag-grid', 'aria-label': '运行状态概览' }, ...controlRows),
        diagBlock('failure', '诊断与排查', failureRows),
        React.createElement('details', { className: 'dsh-cu-disclosure' },
          React.createElement('summary', null, '版本构建详情'),
          diagBlock('build', '版本与构建', buildRows)),
      );
    }

    /**
     * The settings section 「诊断与更新」.
     *
     * No session is guessed here: this is the plugin-instance view, so it can say whether the capability is
     * on and which build is running, but it has no Session to stop. The Session-scoped panel is opened from
     * the chip's own 详情 button, which already has the Session id.
     */
    function DiagnosticsSettingsSection() {
      const state = useDiagnostics();
      return React.createElement(
        'div',
        { className: 'dsh-cu-settings' },
        React.createElement(UpdateControls, { settings: true }),
        React.createElement(DiagnosticsBody, { state, model: state.model, onRefresh: () => { void diagnosticsStoreFor().read(); } }),
      );
    }

    /**
     * The Session panel the chip opens.
     *
     * Same store, same projection: it differs from the settings entry only in saying which Session it
     * was opened from — and it does **not** claim the numbers are that Session's.
     */
    function HostApprovalsPanel({ sessionId }) {
      const [items, setItems] = React.useState([]);
      const [review, setReview] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const generation = React.useRef(0);
      React.useEffect(() => {
        generation.current += 1;
        setItems([]);
        setReview(null);
        setNote('');
        setBusy(false);
        return () => { generation.current += 1; };
      }, [sessionId]);
      async function request(body) {
        const response = await fetch(body ? ROUTE + '/confirm-action' : ROUTE + '/confirm-action?sessionKey=' + encodeURIComponent(sessionId), {
          method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
          ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionKey: sessionId, ...body }) } : {}),
        });
        const value = await response.json();
        if (!response.ok || !value.ok) throw new Error(value.error ?? value.code ?? '请求失败');
        return value;
      }
      async function run(body) {
        if (busy || !sessionId) return;
        const current = generation.current;
        setBusy(true);
        setNote('');
        try {
          const result = await request(body);
          if (current !== generation.current) return;
          if (body.decision === 'review') {
            setReview(result);
          } else {
            setReview(null);
            setItems(previous => previous.filter(item => item.pendingActionId !== body.pendingActionId));
            setNote(body.decision === 'deny' ? '已拒绝。' : '已批准这个动作一次，请重试原调用。');
          }
        } catch (error) {
          if (current === generation.current) {
            setReview(null);
            setNote(error.message);
          }
        } finally {
          if (current === generation.current) setBusy(false);
        }
      }
      React.useEffect(() => {
        if (!sessionId || busy || review) return;
        let disposed = false;
        let timer;
        async function refreshPending() {
          try {
            const result = await request();
            if (!disposed) setItems(result.pending.filter(item => item.expiresAt > Date.now() && !item.ticketId));
          } catch {
            if (!disposed) setItems([]);
          } finally {
            if (!disposed) timer = setTimeout(refreshPending, 2000);
          }
        }
        void refreshPending();
        return () => { disposed = true; clearTimeout(timer); };
      }, [sessionId, busy, review]);
      if (!sessionId || (!items.length && !review && !note)) return null;
      return React.createElement('section', { className: 'dsh-cu-session-card', 'aria-label': '待批准动作' },
        React.createElement('h3', null, '待批准动作'),
        ...items.map(item => React.createElement('div', { key: item.pendingActionId },
          React.createElement('div', null, item.action || item.tool),
          React.createElement('button', { type: 'button', className: 'dsh-cu-panel-btn',
            disabled: busy, onClick: () => void run({ pendingActionId: item.pendingActionId, decision: 'review' }) }, '审阅'))),
        review ? React.createElement('div', null,
          React.createElement('pre', { className: 'dsh-cu-action-review' }, JSON.stringify(review.action, null, 2)),
          React.createElement('button', { type: 'button', className: 'dsh-cu-panel-btn', 'data-variant': 'primary',
            disabled: busy || review.review.expiresAt <= Date.now(), onClick: () => void run({ pendingActionId: review.action.pendingActionId, decision: 'approve', nonce: review.review.nonce }) }, '批准此动作一次'),
          React.createElement('button', { type: 'button', className: 'dsh-cu-panel-btn', 'data-variant': 'danger',
            disabled: busy, onClick: () => void run({ pendingActionId: review.action.pendingActionId, decision: 'deny' }) }, '拒绝')) : null,
        note ? React.createElement('p', { role: 'status' }, note) : null);
    }

    /**
     * 主桌面前台许可（方案「在当前 agent 对话中批准使用主桌面」）。
     *
     * 严格后台的任务只在**确实需要**主桌面那一步提问，问题下直接给三个选项；用户不必去翻详情，也不必
     * 另发一条消息。三条约束：
     *   · 三个选项的**标签与含义由宿主给**（`options` 来自 `/computer-use/foreground`），面板只负责显示与
     *     回传选择——两边各写一份文案，迟早会出现"面板说批准一次、后端当成一直批准"这种事；
     *   · 「一直批准」旁边必须写清"仅本任务，可随时撤回"，撤回入口就在这张列表里；
     *   · 没答、过期、被拒都不算批准：面板只把宿主回执照抄出来，不自己推断结果。
     */
    function ForegroundApprovalPanel({ sessionId }) {
      const [pending, setPending] = React.useState([]);
      const [grants, setGrants] = React.useState([]);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const generation = React.useRef(0);
      React.useEffect(() => {
        generation.current += 1;
        setPending([]); setGrants([]); setNote(''); setBusy(false);
        return () => { generation.current += 1; };
      }, [sessionId]);
      async function call(method, body) {
        const query = sessionId === '' ? '' : `?sessionId=${encodeURIComponent(sessionId)}`;
        const response = await fetch(`${ROUTE}/foreground${query}`, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        });
        const value = await readJson(response);
        if (!response.ok) throw replyFailure(response, value, `HTTP ${response.status}`);
        if (value?.ok === false) throw new Error(String(value.error ?? value.code ?? '请求失败'));
        return value;
      }
      async function run(work) {
        if (busy || sessionId === '') return;
        const current = generation.current;
        setBusy(true); setNote('');
        try {
          const value = await work();
          if (current !== generation.current) return;
          setPending(Array.isArray(value?.pending) ? value.pending : []);
          setGrants(Array.isArray(value?.grants) ? value.grants : []);
          if (typeof value?.note === 'string') setNote(value.note);
        } catch (error) {
          if (current === generation.current) setNote(String(error?.message ?? error));
        } finally {
          if (current === generation.current) setBusy(false);
        }
      }
      // Pause polling while hidden; poll gently (2500ms) while idle, faster (1000ms) when an approval is active.
      React.useEffect(() => {
        if (!sessionId || busy) return;
        let disposed = false;
        let timer = null;
        let hasActive = false;
        async function update() {
          if (disposed || document.visibilityState === 'hidden') return;
          try {
            const value = await call('GET');
            if (!disposed) {
              const p = Array.isArray(value?.pending) ? value.pending : [];
              const g = Array.isArray(value?.grants) ? value.grants : [];
              hasActive = p.length > 0 || g.length > 0;
              setPending(p);
              setGrants(g);
            }
          } catch {
            if (!disposed) { hasActive = false; setPending([]); setGrants([]); }
          } finally {
            if (!disposed && document.visibilityState !== 'hidden') {
              timer = setTimeout(update, hasActive ? 1000 : 1500);
            }
          }
        }
        const onWake = () => {
          if (disposed || document.visibilityState === 'hidden') return;
          if (timer !== null) { clearTimeout(timer); timer = null; }
          void update();
        };
        if (document.visibilityState !== 'hidden') void update();
        document.addEventListener('visibilitychange', onWake);
        window.addEventListener('focus', onWake);
        return () => {
          disposed = true;
          if (timer !== null) clearTimeout(timer);
          document.removeEventListener('visibilitychange', onWake);
          window.removeEventListener('focus', onWake);
        };
      }, [sessionId, busy]);
      const decide = (pendingActionId, choice) => run(async () => {
        const value = await call('POST', { pendingActionId, choice });
        const said = choice === 'deny'
          ? '已拒绝。本次主桌面动作未派发。'
          : choice === 'always' ? '已「一直批准」：本任务内确需前台的步骤不再追问，可随时撤回。' : '已「批准此动作一次」：只放行这一步。';
        return { ...value, note: said };
      });
      const revoke = (taskId) => run(async () => {
        const query = `?sessionId=${encodeURIComponent(sessionId)}${taskId === undefined ? '' : `&taskId=${encodeURIComponent(taskId)}`}`;
        const response = await fetch(`${ROUTE}/foreground${query}`, { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' });
        const value = await readJson(response);
        if (!response.ok) throw replyFailure(response, value, `HTTP ${response.status}`);
        return { ...value, note: '已撤回：之后的每一步前台动作都要重新询问。' };
      });
      // 选项由宿主给（`item.options`）；宿主没给就退到固定的三个，标签与后端契约逐字一致。
      const optionButtons = (item) => {
        const given = Array.isArray(item.options) && item.options.length > 0
          ? item.options
          : [
            { value: 'once', label: '批准此动作一次' },
            { value: 'always', label: '一直批准', note: '仅本任务，可随时撤回' },
            { value: 'deny', label: '拒绝' },
          ];
        return given.map((option) => React.createElement('button', {
          key: `${item.pendingActionId}-${option.value}`,
          type: 'button', className: 'dsh-cu-panel-btn',
          'data-variant': option.value === 'once' ? 'primary' : option.value === 'deny' ? 'danger' : undefined,
          disabled: busy,
          ...(option.note === undefined ? {} : { title: String(option.note) }),
          onClick: () => void decide(item.pendingActionId, option.value),
        }, String(option.label ?? option.value)));
      };
      React.useEffect(() => {
        if (!note) return undefined;
        const timer = setTimeout(() => setNote(''), 4000);
        return () => clearTimeout(timer);
      }, [note]);
      if (!sessionId || (!pending.length && !grants.length && !note)) return null;
      return React.createElement('section', { className: 'dsh-cu-approval', 'aria-label': '主桌面前台许可', 'aria-live': 'polite' },
        pending.length === 0 ? null : pending.map((item) => React.createElement('div', { key: item.pendingActionId, className: 'dsh-cu-approval-card' },
          React.createElement('div', { className: 'dsh-cu-approval-question' }, String(item.question ?? item.action ?? item.tool ?? '需要主桌面')),
          React.createElement('div', { className: 'dsh-cu-approval-actions' }, ...optionButtons(item)),
          React.createElement('div', { className: 'dsh-cu-approval-muted' }, '一直批准仅对当前任务生效，可随时撤回。'))),
        grants.length === 0 ? null : grants.map((grant, idx) => {
          const rawId = String(grant.taskId ?? '').trim();
          const shortId = grants.length > 1 && /^[A-Za-z0-9_-]{1,64}$/.test(rawId) ? ` #${rawId.slice(-6)}` : '';
          return React.createElement('div', { key: `${rawId || 'grant'}-${idx}`, className: 'dsh-cu-approval-grant-row' },
            React.createElement('div', { className: 'dsh-cu-approval-grant-info' },
              React.createElement('span', { className: 'dsh-cu-approval-dot', 'aria-hidden': 'true' }),
              React.createElement('span', { className: 'dsh-cu-approval-grant-label' }, `前台「一直批准」生效中${shortId}`),
              React.createElement('span', { className: 'dsh-cu-approval-muted' }, '仅本任务，可随时撤回')),
            React.createElement('button', {
              type: 'button', className: 'dsh-cu-panel-btn', disabled: busy,
              onClick: () => void revoke(grant.taskId),
            }, '撤回一直批准'));
        }),
        note === '' ? null : React.createElement('p', { role: 'status', className: 'dsh-cu-approval-note' },
          React.createElement('span', null, note),
          React.createElement('button', {
            type: 'button', className: 'dsh-cu-approval-dismiss', 'aria-label': '关闭提示',
            onClick: () => setNote(''),
          }, '×')));
    }

    /**
     * 观察窗口（方案第 61–62 行：**任务栏只负责观看**）。
     *
     * 三条边界写在这里，因为它们决定了这个组件**不能**做什么：
     *   · **只读**：面板不提供任何写入口，也没有"点画面就等于点桌面"的映射；没有输入转发。
     *   · **有帧才画**：`list` 只回来元数据（时间/字节/是否过期），base64 要单独 `take` 一次，
     *     所以打开面板不会顺带把几兆图拉进内存。
     *   · **过期就说过期**：`stale` 是宿主算的（`ageMs > staleAfterMs`），面板不自己猜；
     *     画面不新鲜时只标出来，不阻断——观看本身不产生任何动作。
     */
    /**
     * 后台环境验收与进度状态。
     */
    function GuestEvidencePanel({ sessionId }) {
      const [chain, setChain] = React.useState(null);
      const [progress, setProgress] = React.useState(null);
      const [acceptance, setAcceptance] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const generation = React.useRef(0);
      React.useEffect(() => {
        generation.current += 1;
        setChain(null); setAcceptance(null); setNote(''); setBusy(false);
        return () => { generation.current += 1; };
      }, [sessionId]);
      /** 拿一次 `/state`（模块级 `readJson(response)` 已在文件上方定义，这里只负责 fetch）。 */
      async function readState() {
        const response = await fetch(`${ROUTE}/state?sessionId=${encodeURIComponent(sessionId)}`, { credentials: 'same-origin', cache: 'no-store' });
        const value = await readJson(response).catch(() => ({}));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return value;
      }
      async function loadChain() {
        if (busy || sessionId === '') return;
        const current = generation.current;
        setBusy(true); setNote('');
        try {
          const state = await readState();
          if (current !== generation.current) return;
          setChain(state?.guest?.chain ?? { stages: {}, lastAttempt: null });
          // 统一进度面走同一处映射：没有证据的步骤不进清单，没分母就不给百分比。
          setProgress(evidenceProgressFrom(state?.progress));
        } catch (error) {
          if (current === generation.current) setNote(String(error?.message ?? error));
        } finally {
          if (current === generation.current) setBusy(false);
        }
      }
      async function runAcceptance() {
        if (busy) return;
        const current = generation.current;
        setBusy(true); setNote('正在跑十条用例：条件不具备的会是 NOT RUN，那是结论不是失败。');
        try {
          const response = await fetch(`${ROUTE}/acceptance`, { credentials: 'same-origin', cache: 'no-store' });
          const value = await readJson(response);
          if (!response.ok) throw replyFailure(response, value, `HTTP ${response.status}`);
          if (current !== generation.current) return;
          setAcceptance(value);
          setNote('');
        } catch (error) {
          if (current === generation.current) setNote(String(error?.message ?? error));
        } finally {
          if (current === generation.current) setBusy(false);
        }
      }
      const stages = chain?.stages ?? {};
      const stageNames = Object.keys(stages);
      const last = chain?.lastAttempt ?? null;
      const cases = Array.isArray(acceptance?.cases) ? acceptance.cases : [];
      return React.createElement('section', { 'aria-label': '来宾链与验收' },
        React.createElement('h3', null, '来宾链与验收（只显示已有证据的）'),
        React.createElement('div', { className: 'dsh-cu-diag-blocknote' }, '子会话能不能用由探针决定：本插件不会因为"探针说支持"就把后台路径打开，也不会把 NOT RUN 说成通过。'),
        React.createElement('button', { type: 'button', className: 'dsh-cu-panel-btn', disabled: busy || sessionId === '', onClick: () => void loadChain() }, '读链的阶段证据'),
        chain === null ? null : React.createElement('div', { key: 'chain', className: 'dsh-cu-diag-block' },
          React.createElement('div', null, last === null
            ? '还没有尝试过：链一次都没跑。'
            : `上一次：${String(last.code ?? '')} · 停在 ${String(last.stage ?? '')} · ${String(last.reason ?? '')}`),
          stageNames.length === 0 ? null : React.createElement('ul', null, stageNames.map((name) => {
            const one = stages[name] ?? {};
            return React.createElement('li', { key: name },
              `${name}：${one.reached === true ? (one.ok === true ? '通过' : '不通过') : '未走到'}${one.code ? `（${String(one.code)}）` : ''}${Number.isFinite(Number(one.ms)) ? ` ${Number(one.ms)}ms` : ''}`);
          }))),
        React.createElement('button', { type: 'button', className: 'dsh-cu-panel-btn', disabled: busy, onClick: () => void runAcceptance() }, '跑一次十条验收'),
        // 统一进度面：只显示有证据的步骤；`paused`（等你/锁屏/待读回）与"失败"是两回事。
        progress === null || !Array.isArray(progress?.steps) || progress.steps.length === 0 ? null : React.createElement('div', { key: 'progress', className: 'dsh-cu-diag-block' },
          React.createElement('div', null, `进度：${Number.isFinite(Number(progress?.percent)) ? `${Number(progress.percent)}%` : '还没有可作分母的步数（不给假数字）'}`
            + ` · 进行中 ${Number(progress?.summary?.running ?? 0)} · 暂停 ${Number(progress?.summary?.paused ?? 0)} · 完成 ${Number(progress?.summary?.done ?? 0)}`),
          React.createElement('ul', null, progress.steps.map((one, index) => React.createElement('li', { key: `${String(one?.phase ?? '')}-${index}` },
            `${one?.state === 'paused' ? '暂停' : one?.state === 'failed' ? '失败' : one?.state === 'done' ? '完成' : one?.state === 'running' ? '进行中' : '待定'} · ${String(one?.label ?? '')}${one?.evidence ? `（${String(one.evidence)}）` : ''}`)))),
        acceptance === null ? null : React.createElement('div', { key: 'acceptance', className: 'dsh-cu-diag-block' },
          React.createElement('div', null, `PASS ${Number(acceptance?.summary?.pass ?? 0)} / FAIL ${Number(acceptance?.summary?.fail ?? 0)} / NOT RUN ${Number(acceptance?.summary?.notRun ?? 0)}`),
          React.createElement('ul', null, cases.map((one) => React.createElement('li', { key: String(one?.id ?? '') },
            `${String(one?.status ?? '')} ${String(one?.id ?? '')} ${String(one?.name ?? '')}${one?.reason ? ` · ${String(one.reason)}` : ''}`)))),
        note === '' ? null : React.createElement('p', { role: 'status' }, note));
    }

    /**
     * The Session panel the chip opens.
     *
     * Same store, same four answers; it differs from the settings entry only in knowing which Session it
     * was opened from, which is exactly what a working 停止 button needs.
     */
    function SessionDiagnosticsPanel({ sessionId = '', status = {}, onStateChange, anchorRef, onClose }) {
      const state = useDiagnostics();
      const panelRef = React.useRef(null);
      const [stopError, setStopError] = React.useState('');
      const [stopping, setStopping] = React.useState(false);
      React.useLayoutEffect(() => {
        const panel = panelRef.current;
        const anchor = anchorRef.current;
        if (!panel || !anchor) return;
        function position() {
          const rect = anchor.getBoundingClientRect();
          const root = document.documentElement;
          const { clientWidth, clientHeight } = root;
          const margin = 12;
          const gap = 8;
          const top = margin + (parseFloat(getComputedStyle(root).getPropertyValue('--dsh-frame-chrome-top')) || 0);
          const width = Math.max(0, Math.min(368, clientWidth - 2 * margin));
          const below = Math.max(top, rect.bottom + gap);
          const upper = rect.top - gap - top;
          const lower = clientHeight - below - margin;
          const above = upper >= lower;
          panel.style.width = `${width}px`;
          panel.style.left = `${Math.max(margin, Math.min(rect.right - width, clientWidth - width - margin))}px`;
          panel.style.top = above ? 'auto' : `${below}px`;
          panel.style.bottom = above ? `${clientHeight - rect.top + gap}px` : 'auto';
          panel.style.maxHeight = `${Math.max(0, above ? upper : lower)}px`;
        }
        const sync = event => { if (event.newState === 'closed') onClose(); };
        const onScroll = event => {
          if (event.target === window || !panel.contains(event.target)) position();
        };
        position();
        panel.addEventListener('toggle', sync);
        panel.showPopover({ source: anchor });
        window.addEventListener('resize', position);
        window.addEventListener('scroll', onScroll, true);
        return () => {
          panel.removeEventListener('toggle', sync);
          window.removeEventListener('resize', position);
          window.removeEventListener('scroll', onScroll, true);
        };
      }, [anchorRef, onClose]);
      return React.createElement(
        'div',
        { ref: panelRef, popover: 'auto', className: 'dsh-cu-panel', role: 'dialog', 'aria-label': '电脑操作详情' },
        React.createElement(
          'div',
          { key: 'bar', className: 'dsh-cu-panel-bar' },
          React.createElement('span', { key: 'title', className: 'dsh-cu-panel-title' }, '电脑操作详情'),
          React.createElement('button', {
            key: 'close',
            type: 'button',
            className: 'dsh-cu-panel-btn dsh-cu-panel-close',
            'aria-label': '关闭电脑操作详情',
            onClick: () => {
              panelRef.current.hidePopover();
              anchorRef.current?.focus({ preventScroll: true });
              onClose();
            },
          }, '×'),
        ),
        React.createElement('div', { className: 'dsh-cu-panel-body', tabIndex: 0 },
          React.createElement('div', { className: 'dsh-cu-session-status' },
            React.createElement('strong', null, stopping ? '正在停止…' : status.enabled
              ? (status.desktopWriter ? status.desktopWriter.label + '执行中' : status.control === 'busy' ? '正在执行' : '已开启') : '未开启'),
            status.enabled && !status.subagents?.delegated ? React.createElement('button', {
              type: 'button', className: 'dsh-cu-panel-btn', 'data-variant': status.control === 'busy' ? 'danger' : undefined,
              disabled: stopping, onClick: async () => {
                setStopError('');
                setStopping(true);
                try { await onStateChange(false); }
                catch (error) { setStopError(String(error.message)); }
                finally { setStopping(false); }
              },
            }, '停止') : null),
          stopError ? React.createElement('p', { className: 'dsh-cu-fx-error', role: 'status' }, stopError) : null,
          sessionId ? React.createElement('div', { className: 'dsh-cu-session-card' },
            React.createElement(ExecutionModeSelect, { sessionId, inherited: status.subagents?.delegated === true, onStateChange, appBackground: status.appBackground }),
            React.createElement(SubagentSessionControl, { status, onStateChange })) : null,
          React.createElement(HostApprovalsPanel, { key: sessionId, sessionId }),
          React.createElement(UpdateControls),
          React.createElement('details', { className: 'dsh-cu-disclosure' },
            React.createElement('summary', null, '高级诊断与验收'),
            React.createElement(GuestEvidencePanel, { key: 'evidence-' + sessionId, sessionId }),
            React.createElement(DiagnosticsBody, { state, model: state.model, onRefresh: () => { void diagnosticsStoreFor().read(); } })),
        ),
      );
    }

    /**
     * 「动画设置」面板的宿主分块（C1 第一刀）。
     *
     * 面板本体（七个开关的配置行、读写状态机与渲染）搬到了根目录的 client.animation-settings.js，
     * 由宿主按当前 rev 提供同目录分块，入口只在面板第一次挂载时用 `require.async` 取一次。
     *
     * 三条约束写在这里，省得后来的人再猜：
     *   * 文件名必须匹配 /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/，client.node.* 是宿主保留名；
     *   * **不做内联兜底**：两份实现迟早走偏，而且那会让所有用户继续下载本来要被拆走的代码；
     *   * 宿主的 rev 由**入口**的 mtime/ctime/size 决定并做长缓存 —— 只改分块不改入口会命中旧缓存，
     *     所以发布时入口必须被 touch。
     *
     * requestEffects / saveEffects 留在入口：读写的唯一权威是宿主的回执，分块只拿到这两个函数。
     */
    // 分块包含日常伴随、电脑控制光标和共用的防遮挡设置。
    const ANIMATION_SETTINGS_CHUNK = './client.animation-settings.js';

    /** 读一次偏好。形状不对就是错误，不当成默认值。 */
    async function requestEffects(signal) {
      const response = await fetch(`${ROUTE}/visual-preferences`, { signal, headers: { accept: 'application/json' } });
      const payload = await readJson(response);
      if (!response.ok) throw replyFailure(response, payload, `HTTP ${response.status}`);
      if (payload?.ok === false) throw replyFailure(response, payload, 'the host refused the read');
      if (payload?.values === null || typeof payload?.values !== 'object') throw new Error('the host did not report visual preferences');
      return payload;
    }

    /** 保存一处改动；宿主的回复是唯一权威。 */
    async function saveEffects(patch) {
      const response = await fetch(`${ROUTE}/visual-preferences`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values: patch }),
      });
      const payload = await readJson(response);
      if (!response.ok) throw replyFailure(response, payload, `HTTP ${response.status}`);
      if (payload?.ok === false) throw replyFailure(response, payload, 'the host refused the change');
      if (payload?.values === null || typeof payload?.values !== 'object') throw new Error('the host did not report visual preferences');
      window.dispatchEvent(new CustomEvent('dsh-computer-use-visual-preferences', { detail: payload.values }));
      return payload;
    }

    /**
     * 「动画设置」薄壳：只负责取分块、等待、报错与重试，面板本身不在这里。
     *
     * apply 阶段**不预取**（没打开设置就不下载），第一次挂载才发一次请求。三条失败路径都必须
     * 说出来，不许静默空白：宿主没有分块能力、分块加载失败（带重试）、分块导出了坏东西。
     * 它们都只影响动画设置。
     */
    function AnimationSettingsSlot({ section } = {}) {
      const canLoad = typeof require?.async === 'function';
      const [state, setState] = React.useState(() => ({ phase: canLoad ? 'loading' : 'unsupported', Component: null, error: '' }));
      // 卸载后到达的回调一律忽略：不再 setState，也不打日志噪声。
      const live = React.useRef(true);
      const started = React.useRef(false);

      const start = React.useCallback(() => {
        if (typeof require?.async !== 'function') {
          setState({ phase: 'unsupported', Component: null, error: '' });
          return;
        }
        setState({ phase: 'loading', Component: null, error: '' });
        Promise.resolve()
          .then(() => require.async(ANIMATION_SETTINGS_CHUNK))
          .then((panel) => {
            if (live.current !== true) return;
            const create = panel?.createAnimationSettingsSection;
            if (typeof create !== 'function') {
              setState({ phase: 'failed', Component: null, error: '分块没有导出 createAnimationSettingsSection' });
              return;
            }
            // 组件类型只创建一次并缓存：每次渲染新建会让面板重挂载、丢掉正在编辑的状态。
            setState({ phase: 'ready', Component: create({ requestEffects, saveEffects }), error: '' });
          })
          .catch((error) => {
            if (live.current !== true) return;
            setState({ phase: 'failed', Component: null, error: error instanceof Error ? error.message : String(error) });
          });
      }, []);

      React.useEffect(() => {
        live.current = true;
        if (started.current !== true) {
          started.current = true;
          start();
        }
        return () => { live.current = false; };
      }, [start]);

      if (state.phase === 'ready' && state.Component !== null) return React.createElement(state.Component, { section });
      if (state.phase === 'failed') {
        return React.createElement(
          'div',
          { className: 'dsh-cu-settings' },
          React.createElement('div', { className: 'dsh-cu-fx-error' }, state.error === '' ? '动画设置加载失败' : `动画设置加载失败：${state.error}`),
          React.createElement('button', { type: 'button', className: 'dsh-cu-panel-btn', onClick: () => { start(); } }, '重试'),
        );
      }
      if (state.phase === 'unsupported') {
        return React.createElement(
          'div',
          { className: 'dsh-cu-settings' },
          React.createElement('div', { className: 'dsh-cu-settings-hint' }, '当前宿主版本没有分块加载能力，动画设置不可用'),
        );
      }
      return React.createElement(
        'div',
        { className: 'dsh-cu-settings' },
        React.createElement('div', { className: 'dsh-cu-settings-hint' }, '正在加载动画设置'),
      );
    }

    const h = React.createElement;
    function settingRow(label, note, control) {
      return h('label', { className: 'dsh-cu-fx-row' },
        h('span', { className: 'dsh-cu-fx-text' },
          h('span', { className: 'dsh-cu-fx-name' }, label),
          note ? h('span', { className: 'dsh-cu-fx-note' }, note) : null),
        control);
    }

    function SubagentSettings() {
      const [values, setValues] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState('');
      React.useEffect(() => {
        const controller = new AbortController();
        updateRequest('subagent-policy', undefined, controller.signal).then(result => setValues(result.values))
          .catch(error => { if (error.name !== 'AbortError') setMessage(error.message); });
        return () => controller.abort();
      }, []);
      async function save(key, value) {
        setBusy(true);
        setMessage('');
        try { setValues((await updateRequest('subagent-policy', { [key]: value })).values); }
        catch (error) { setMessage(error.message); }
        finally { setBusy(false); }
      }
      function select(key, entries) {
        return h('select', { value: values[key], disabled: busy,
          onChange: event => { void save(key, key === 'maxDelegationDepth' ? Number(event.target.value) : event.target.value); } },
          ...entries.map(([value, title]) => h('option', { key: value, value }, title)));
      }
      return h('section', { className: 'dsh-cu-fx-group' },
        h('h3', null, '子代理与多代理'),
        settingRow('允许子代理使用电脑操作', '适用于派生子代理、分支和团队。父会话必须显式开启电脑操作。',
          h('input', { type: 'checkbox', role: 'switch', checked: values?.enabled === true, disabled: busy || !values,
            onChange: event => { void save('enabled', event.target.checked); } })),
        values?.enabled ? h(React.Fragment, null,
          settingRow('授权范围', '', select('grantScope', [['follow-parent', '跟随父会话'], ['per-session-opt-in', '需单会话勾选']])),
          settingRow('桌面有操作正在执行时', '同一时间只有一个代理能操作主桌面。',
            select('concurrencyPolicy', [['queue', '排队等待，最长 15 秒'], ['fail-fast', '立即拒绝']])),
          settingRow('最大委派深度', '', select('maxDelegationDepth', [1, 2, 3, 4, 5].map(value => [value, String(value)])))) : null,
        message ? h('p', { role: 'status', className: 'dsh-cu-fx-error' }, message) : null);
    }

    let blessingOverlayHandle = null;

    async function showBlessingPayload(payload, { onAfterClose } = {}) {
      if (!payload || !payload.pending || !Array.isArray(payload.scenes) || payload.scenes.length === 0) return false;
      if (blessingOverlayHandle) {
        try { blessingOverlayHandle.close(); } catch { /* ignore */ }
        blessingOverlayHandle = null;
      }
      const mod = await require.async('./client.blessing-card.js');
      if (typeof mod?.mountBlessingOverlay !== 'function') return false;
      blessingOverlayHandle = mod.mountBlessingOverlay(payload, {
        onSeen(body) {
          void fetch(`${ROUTE}/blessings/seen`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }).catch(() => {});
        },
        onClose(info) {
          blessingOverlayHandle = null;
          if (typeof onAfterClose === 'function') onAfterClose(info);
        },
      });
      return true;
    }

    function installBlessingWatcher() {
      if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.addEventListener !== 'function') {
        return () => {};
      }
      const MAX_SEGMENT_MS = 15 * 60_000;
      let timer = null;
      let disposed = false;
      let inflight = false;
      let lastCheckAt = 0;

      function scheduleNext(ms) {
        if (disposed) return;
        if (timer !== null) clearTimeout(timer);
        const bounded = Math.min(Math.max(15_000, Number(ms) || MAX_SEGMENT_MS), MAX_SEGMENT_MS);
        timer = setTimeout(() => { timer = null; void poll(true); }, bounded);
        timer?.unref?.();
      }

      async function poll(force = false) {
        if (disposed || inflight || blessingOverlayHandle !== null) return;
        if (document.visibilityState === 'hidden') return;
        const nowMs = Date.now();
        if (!force && nowMs - lastCheckAt < 30_000) return;
        inflight = true;
        lastCheckAt = nowMs;
        try {
          const response = await fetch(`${ROUTE}/blessings/pending`);
          const payload = await readJson(response);
          if (disposed) return;
          if (response.ok && payload?.ok === true) {
            if (payload.pending && blessingOverlayHandle === null) {
              await showBlessingPayload(payload);
            }
            scheduleNext(payload.retryAfterMs || payload.nextCheckMs || MAX_SEGMENT_MS);
          } else {
            scheduleNext(MAX_SEGMENT_MS);
          }
        } catch {
          scheduleNext(5 * 60_000);
        } finally {
          inflight = false;
        }
      }

      const onVisible = () => {
        if (document.visibilityState === 'visible') void poll(true);
      };
      const onFocus = () => { void poll(false); };

      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onFocus);
      timer = setTimeout(() => { timer = null; void poll(true); }, 2500);
      timer?.unref?.();

      return () => {
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
        document.removeEventListener('visibilitychange', onVisible);
        window.removeEventListener('focus', onFocus);
        if (blessingOverlayHandle) {
          try { blessingOverlayHandle.close(); } catch { /* ignore */ }
          blessingOverlayHandle = null;
        }
      };
    }

    function PetSettingsSlot() {
      const [Component, setComponent] = React.useState(null);
      const [error, setError] = React.useState('');
      const [attempt, setAttempt] = React.useState(0);
      React.useEffect(() => {
        let alive = true;
        Promise.resolve().then(() => require.async('./client.pet-settings.js')).then(module => {
          if (typeof module?.PetSettings !== 'function') throw new Error('桌宠设置分块不可用');
          if (alive) setComponent(() => module.PetSettings);
        }).catch(() => { if (alive) setError('桌宠设置加载失败'); });
        return () => { alive = false; };
      }, [attempt]);
      if (Component) return h(Component, { route: ROUTE, readJson, replyFailure, showBlessingPayload });
      return h('div', { className: 'dsh-cu-settings-hint', role: 'status' }, error || '正在加载桌宠设置…',
        error ? h('button', { type: 'button', className: 'dsh-cu-panel-btn', onClick: () => {
          setError('');
          setAttempt(value => value + 1);
        } }, '重试') : null);
    }

    const appBackgroundLabels = {
      checking: '检测中', ready: '已就绪', needs_setup: '待配置',
      needs_admin_restart: '需管理员启动', unsupported: '本机不支持',
    };

    function useAppBackgroundSetup(initial, load) {
      const [report, setReport] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [notice, setNotice] = React.useState('');
      React.useEffect(() => {
        if (!load) {
          setReport(initial);
          return;
        }
        const controller = new AbortController();
        fetch(`${ROUTE}/child-session/readiness`, { signal: controller.signal }).then(async response => {
          const value = await readJson(response);
          if (!response.ok || !value?.ok) throw replyFailure(response, value, '应用后台检测失败');
          if (!controller.signal.aborted) setReport(value.appBackground);
        }).catch(error => { if (!controller.signal.aborted) setNotice(error.message); });
        return () => controller.abort();
      }, [load, initial]);
      async function configure(action) {
        setBusy(true);
        setNotice('');
        try {
          const response = await fetch(`${ROUTE}/child-session/${action ? 'setup' : 'readiness?refresh=1'}`, action ? {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
          } : undefined);
          const value = await readJson(response);
          if (value?.appBackground) setReport(value.appBackground);
          if (!response.ok || !value?.ok) {
            setNotice(value?.message || replyFailure(response, value, '应用后台配置失败').message);
          }
        } catch (error) { setNotice(error.message); }
        finally { setBusy(false); }
      }
      return { report: report ?? initial, busy, notice, configure };
    }

    function AppBackgroundSettings() {
      const { report, busy, notice, configure } = useAppBackgroundSetup(null, true);
      const status = report?.status ?? 'checking';
      const canSetup = status === 'needs_setup' && report.inAdminGroup !== false;
      const canDisable = status !== 'unsupported' && report?.childSessionsEnabled && report.inAdminGroup !== false;
      const button = (label, action) => h('button', { type: 'button', className: 'dsh-cu-panel-btn', disabled: busy,
        onClick: () => { void configure(action); } }, label);
      return h('section', { className: 'dsh-cu-settings-section' },
        h('h3', null, '执行模式与后台环境'),
        settingRow('网页后台', '已就绪 · 浏览网页不占用主桌面键鼠'),
        settingRow('主桌面模式', '已就绪 · 后台自动模式下的写操作会请求许可，按 Esc 可急停'),
        settingRow('应用后台（进阶隔离）', appBackgroundLabels[status]),
        report?.supportedByBuild ? h('ul', { className: 'dsh-cu-fx-note' },
          h('li', null, `Windows 子会话：${report.childSessionsEnabled ? '已开启' : '未开启'}`),
          h('li', null, `TermService：${report.termServiceStartType === 'Disabled' ? '已禁用' : report.termServiceStatus === 'Running' ? '运行中' : report.termServiceStartType === 'Unknown' ? '状态未知' : '按需可用'}`),
          h('li', null, `运行权限：${report.isElevated ? '管理员' : '普通权限'}`)) : null,
        h('p', { className: 'dsh-cu-fx-note' }, report?.message || '正在检测应用后台环境…'),
        canSetup ? h('p', { className: 'dsh-cu-fx-note' }, 'Windows 会请求一次管理员授权。配置仅开启本机子会话和按需启动 TermService，不会开放外部远程桌面。') : null,
        status === 'needs_setup' && report.inAdminGroup === false ? h('p', { className: 'dsh-cu-fx-note' }, '当前 Windows 账号不属于管理员组。') : null,
        canSetup ? button('一键配置应用后台（需管理员授权）', 'enable') : null,
        button('重新检测'),
        canDisable ? button('关闭子会话', 'disable') : null,
        notice ? h('p', { className: 'dsh-cu-fx-note', role: 'status' }, notice) : null);
    }

    function ComputerUseSettings() {
      const [section, setSection] = React.useState('general');
      const sections = [['general', '常规与权限'], ['appearance', '外观与覆盖层'], ['status', '状态与更新'], ['pet', '桌面宠物']];
      return h('div', { className: 'dsh-cu-settings' },
        h('div', { className: 'dsh-cu-settings-nav', role: 'group', 'aria-label': '电脑控制插件设置' },
          ...sections.map(([id, label]) => h('button', { type: 'button', key: id, 'aria-pressed': section === id,
            onClick: () => setSection(id) }, label))),
        section === 'general' ? h(React.Fragment, null, h(AppBackgroundSettings), h(SubagentSettings)) : null,
        section === 'pet' ? h(PetSettingsSlot) :
          section === 'status' ? h(DiagnosticsSettingsSection) : h(AnimationSettingsSlot, { section }),
      );
    }

    function SubagentSessionControl({ status, onStateChange }) {
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const policy = status.subagents;
      if (!policy?.enabled) return null;
      if (policy.delegated) return h('p', { className: 'dsh-cu-fx-note' }, '权限由父会话管理');
      if (policy.grantScope !== 'per-session-opt-in') return h('p', { className: 'dsh-cu-fx-note' },
        status.enabled ? '子代理可跟随本会话使用电脑操作' : '开启电脑操作后允许子代理跟随使用');
      return h(React.Fragment, null,
        settingRow('允许本会话的子代理', '', h('input', {
          type: 'checkbox', role: 'switch', checked: policy.allowed === true,
          disabled: busy || !status.enabled, onChange: async event => {
            const allowed = event.target.checked;
            setBusy(true);
            setError('');
            try { await onStateChange(true, undefined, allowed); }
            catch (failure) { setError(String(failure.message)); }
            finally { setBusy(false); }
          },
        })),
        error ? h('p', { className: 'dsh-cu-fx-error', role: 'status' }, error) : null);
    }

    function ExecutionModeSelect({ sessionId, inherited, onStateChange, appBackground }) {
      const [mode, setMode] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const setup = useAppBackgroundSetup(appBackground, false);
      React.useEffect(() => {
        let alive = true;
        requestState(sessionId).then(value => { if (alive) setMode(value.mode?.mode || 'legacy'); })
          .catch(e => { if (alive) setError(e.message); });
        return () => { alive = false; };
      }, [sessionId]);
      async function choose(next) {
        setBusy(true);
        try {
          const result = await onStateChange(true, next);
          setMode(result.mode?.mode || next);
          setError('');
        } catch (failure) { setError(failure.message); }
        finally { setBusy(false); }
      }
      const appReady = setup.report?.status === 'ready';
      const choices = [['background', '后台自动（推荐）'], ['web-background', '网页后台'], ['app-background', appReady ? '应用后台（进阶隔离）' : '应用后台（需先配置）'],
        ['attached', '附着浏览器'], ['legacy', '主桌面模式']];
      return h(React.Fragment, null,
        settingRow('执行模式', inherited ? '跟随父会话' : '', h('select', { value: mode, disabled: busy || !mode || inherited,
          onChange: event => { void choose(event.target.value); } },
          ...choices.map(([value, label]) => h('option', { key: value, value }, label)))),
        mode === 'background' ? h('p', { className: 'dsh-cu-fx-note' }, appReady ? '网页与支持的应用均走后台。' : '网页走后台，桌面应用经主桌面审批。') : null,
        mode === 'app-background' && !appReady && !inherited ? h(React.Fragment, null,
          h('p', { className: 'dsh-cu-fx-note' }, setup.report?.message || '正在检测应用后台环境。'),
          setup.report?.status === 'needs_setup' && setup.report.inAdminGroup !== false ? h('button', { type: 'button', className: 'dsh-cu-panel-btn',
            disabled: setup.busy, onClick: () => { void setup.configure('enable'); } }, '一键配置（需管理员授权）') : null,
          h('button', { type: 'button', className: 'dsh-cu-panel-btn', disabled: busy, onClick: () => { void choose('legacy'); } }, '改用主桌面模式'),
          setup.notice ? h('p', { className: 'dsh-cu-fx-note', role: 'status' }, setup.notice) : null) : null,
        error ? h('p', { className: 'dsh-cu-fx-error', role: 'status' }, error) : null);
    }

    const BG_BROWSER_TAB_ID = 'dsh-computer-use-ljl454:background-browser';
    const BG_BROWSER_TAB_KIND = 'computer-use-background-browser';
    const BG_APP_TAB_ID = 'computer-use-bg-app';
    const BG_APP_TAB_KIND = 'computer-use-background-app';
    const EMPTY_BG_INFO = Object.freeze({ active: false, instanceId: '', manual: false, viewer: 'sidebar' });

    function createBackgroundStore() {
      const bySession = new Map();
      const listeners = new Map();
      return {
        get(sessionId) {
          if (!sessionId) return EMPTY_BG_INFO;
          return bySession.get(String(sessionId)) ?? EMPTY_BG_INFO;
        },
        update(sessionId, next) {
          if (!sessionId) return;
          const key = String(sessionId);
          const normalized = next && typeof next === 'object'
            ? {
              active: next.active === true,
              instanceId: String(next.instanceId ?? ''),
              manual: next.manual === true,
              viewer: String(next.viewer ?? 'sidebar'),
            }
            : EMPTY_BG_INFO;
          const prev = bySession.get(key);
          if (prev && prev.active === normalized.active && prev.instanceId === normalized.instanceId
              && prev.manual === normalized.manual && prev.viewer === normalized.viewer) return;
          bySession.set(key, normalized);
          const set = listeners.get(key);
          if (set) {
            for (const cb of [...set]) {
              try { cb(normalized); } catch { /* ignore */ }
            }
          }
        },
        subscribe(sessionId, cb) {
          const key = String(sessionId);
          let set = listeners.get(key);
          if (!set) {
            set = new Set();
            listeners.set(key, set);
          }
          set.add(cb);
          return () => {
            set.delete(cb);
            if (set.size === 0) listeners.delete(key);
          };
        },
      };
    }
    const bgBrowserStore = createBackgroundStore();
    const bgAppStore = createBackgroundStore();
    const sidebarOpeners = new Map();

    function openBackgroundBrowserTab(sessionId) {
      sidebarOpeners.get('browser')?.(sessionId);
    }

    function GlobeIcon(props) {
      return React.createElement(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: props?.size ?? 14,
          height: props?.size ?? 14,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          className: props?.className,
          'aria-hidden': 'true',
        },
        React.createElement('circle', { key: 'c', cx: 8, cy: 8, r: 6 }),
        React.createElement('ellipse', { key: 'e', cx: 8, cy: 8, rx: 2.8, ry: 6 }),
        React.createElement('path', { key: 'h', d: 'M2.3 8h11.4M3.2 5.2h9.6M3.2 10.8h9.6' }),
      );
    }

    function BackgroundBrowserTitle(props) {
      const isApp = props?.kind === 'app';
      const store = isApp ? bgAppStore : bgBrowserStore;
      const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : null;
      const sessionId = typeof props?.sessionId === 'string' && props.sessionId
        ? props.sessionId
        : (typeof props?.slotSessionId === 'string' ? props.slotSessionId : '');
      const [info, setInfo] = React.useState(() => store.get(sessionId));
      React.useEffect(() => {
        if (!sessionId) return;
        setInfo(store.get(sessionId));
        return store.subscribe(sessionId, setInfo);
      }, [sessionId, store]);
      const baseTitle = tabInfo?.tab?.title || (isApp ? '后台应用' : '后台浏览器');
      const label = info?.active && info?.manual ? `${baseTitle} · 已接管` : baseTitle;
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(isApp ? MonitorIcon : GlobeIcon, { key: 'icon', className: 'dsh-cu-bgb-title-icon' }),
        isApp && info.active ? React.createElement('span', {
          className: 'dsh-cu-bgb-status', 'data-mode': info.manual ? 'manual' : 'agent',
        }, React.createElement('span', { className: 'dsh-cu-bgb-sdot' })) : null,
        label,
      );
    }

    const SPECIAL_KEY_NAMES = new Set([
      'Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Insert',
      'Home', 'End', 'PageUp', 'PageDown',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
      'ContextMenu', 'Pause', 'PrintScreen',
    ]);

    function buildKeyCombo(event) {
      const key = String(event.key ?? '');
      if (!key || key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta' || key === 'Process') return '';
      const hasChord = event.ctrlKey || event.altKey || event.metaKey;
      const isFn = /^F([1-9]|1[0-2])$/.test(key);
      const isSpecial = SPECIAL_KEY_NAMES.has(key) || isFn;
      if (!hasChord && !isSpecial) return '';
      // Let Ctrl+V flow to native onPaste so Windows clipboard text pastes cleanly into headless Chromium.
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && key.toLowerCase() === 'v') return '';
      const parts = [];
      if (event.ctrlKey) parts.push('Ctrl');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey && (hasChord || isSpecial)) parts.push('Shift');
      if (event.metaKey) parts.push('Meta');
      parts.push(key === ' ' ? 'Space' : key);
      return parts.join('+');
    }

    function modifierMaskOf(event) {
      return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
    }

    function pointerButtonName(button) {
      if (button === 2) return 'right';
      if (button === 1) return 'middle';
      return 'left';
    }

    function VirtualCursorOverlay({ track, width, height, hidden, isApp }) {
      const layer = React.useRef(null);
      const posRef = React.useRef(null);
      const icon = React.useRef(null);
      const trail = React.useRef(null);
      const pulse = React.useRef(null);
      const pulse2 = React.useRef(null);
      const wheel = React.useRef(null);
      React.useEffect(() => {
        if (hidden || !track || !width || !height || !icon.current) {
          posRef.current = null;
          return;
        }
        layer.current.style.opacity = '1';
        layer.current.style.transitionDuration = track.reducedMotion ? '0ms' : '';
        const toPx = (nx, ny) => [nx * (width - 1) / 100000, ny * (height - 1) / 100000];
        const [fromX, fromY] = track.from;
        const targetNorm = Array.isArray(track.to) ? track.to : (Array.isArray(track.points) && track.points.length > 0 ? track.points[track.points.length - 1] : track.from);
        const startPx = (!track.reducedMotion && track.kind !== 'sync' && posRef.current)
          ? posRef.current
          : toPx(fromX, fromY);
        const endPx = toPx(targetNorm[0], targetNorm[1]);
        let xy;
        let total = 0;
        const useLocalTween = !track.reducedMotion && track.kind !== 'sync' && (track.tween === true || !Array.isArray(track.points) || track.points.length <= 1);
        if (useLocalTween) {
          const dx = endPx[0] - startPx[0];
          const dy = endPx[1] - startPx[1];
          const dist = Math.hypot(dx, dy);
          total = dist < 3 ? 0 : Math.round(Math.max(110, Math.min(240, 95 + 11 * Math.sqrt(dist))));
          const bendSign = (((Math.round(endPx[0] * 7 + endPx[1] * 13)) & 1) === 0) ? 1 : -1;
          const bend = dist < 6 ? 0 : Math.min(28, dist * 0.06) * bendSign;
          const ctrlX = (startPx[0] + endPx[0]) * 0.5 + (dist > 0 ? (-dy / dist) * bend : 0);
          const ctrlY = (startPx[1] + endPx[1]) * 0.5 + (dist > 0 ? (dx / dist) * bend : 0);
          xy = (time) => {
            if (total <= 0 || time >= total) return endPx;
            const u = Math.max(0, Math.min(1, time / total));
            const t = 1 - Math.pow(1 - u, 3); // ease-out-cubic
            const inv = 1 - t;
            return [
              inv * inv * startPx[0] + 2 * inv * t * ctrlX + t * t * endPx[0],
              inv * inv * startPx[1] + 2 * inv * t * ctrlY + t * t * endPx[1],
            ];
          };
        } else {
          const samples = [[fromX, fromY, 0]];
          for (const [x, y, dt] of (Array.isArray(track.points) ? track.points : [])) samples.push([x, y, (total += Math.max(0, dt))]);
          xy = (time) => {
            const j = samples.findIndex((p, index) => index > 0 && p[2] >= time);
            const b = samples[j < 0 ? samples.length - 1 : j];
            const a = samples[Math.max(0, j - 1)];
            const k = j <= 0 || b[2] === a[2] ? 1 : (time - a[2]) / (b[2] - a[2]);
            return toPx(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k);
          };
        }
        let raf;
        const started = track.received;
        const action = track.kind === 'pulse' ? track.pulse : track.kind;
        const click = action === 'click' || action === 'doubleClick';
        const previous = !useLocalTween && isApp && !track.reducedMotion && track.kind !== 'sync' ? posRef.current : null;
        const origin = xy(0);
        const fade = isApp ? setTimeout(() => { if (layer.current) layer.current.style.opacity = '0'; }, total + 1500) : null;
        const placeRing = (node, x, y, age) => {
          node.setAttribute('cx', x);
          node.setAttribute('cy', y);
          node.setAttribute('r', 5 + Math.max(0, age) / 11);
          node.style.opacity = click && age >= 0 && age < 250 ? String(0.75 * (1 - age / 250)) : '0';
          node.setAttribute('stroke', track.button === 'right' ? '#fbbf24' : '#60a5fa');
        };
        const draw = now => {
          if (!icon.current) return;
          const elapsed = Math.max(0, now - started);
          const [nextX, nextY] = xy(Math.min(total, elapsed));
          const blend = previous && total > 0 ? Math.max(0, 1 - elapsed / Math.min(70, total)) : 0;
          const x = nextX + (blend ? (previous[0] - origin[0]) * blend : 0);
          const y = nextY + (blend ? (previous[1] - origin[1]) * blend : 0);
          posRef.current = [x, y];
          const age = elapsed - total;
          const pressed = (click && age >= 0 && age < 90) || (isApp && track.kind === 'dragMove' && age < 0);
          icon.current.style.transform = `translate(${x}px, ${y}px) scale(${pressed && !track.reducedMotion ? .88 : 1})`;
          const path = !track.reducedMotion && elapsed < total + 180 && total > 0
            ? Array.from({ length: 10 }, (_, i) => xy(Math.min(total, Math.max(0, elapsed - 180 + i * 20))).join(',')).join(' ')
            : '';
          trail.current.setAttribute('points', path);
          trail.current.style.opacity = String(0.45 * (1 - Math.min(1, Math.max(0, age) / 180)));
          placeRing(pulse.current, x, y, age);
          placeRing(pulse2.current, x, y, action === 'doubleClick' ? age - 85 : -1);
          wheel.current.setAttribute('x', x + 14);
          wheel.current.setAttribute('y', y + 9);
          wheel.current.textContent = track.dy > 0 ? '↑' : '↓';
          wheel.current.style.opacity = action === 'scroll' && age >= 0 && age < 260 ? String(1 - age / 260) : '0';
          if (age < 335) raf = requestAnimationFrame(draw);
        };
        draw(performance.now());
        return () => { cancelAnimationFrame(raf); clearTimeout(fade); };
      }, [track, hidden, width, height, isApp]);
      if (hidden || !track) return null;
      return React.createElement('div', { ref: layer, className: 'dsh-cu-bg-cursor', 'aria-hidden': 'true' },
        React.createElement('svg', { width, height, style: { inset: 0 } },
          React.createElement('polyline', { ref: trail, fill: 'none', stroke: '#60a5fa', strokeWidth: 2, strokeLinecap: 'round' }),
          React.createElement('circle', { ref: pulse, fill: 'none', strokeWidth: 2, opacity: 0 }),
          React.createElement('circle', { ref: pulse2, fill: 'none', strokeWidth: 2, opacity: 0 }),
          React.createElement('text', { ref: wheel, fill: '#93c5fd', fontSize: 15, opacity: 0 })),
        React.createElement('svg', { ref: icon, width: 26, height: 26, viewBox: '0 0 26 26',
          style: { top: 0, left: 0, transformOrigin: '0 0', filter: 'drop-shadow(0 1px 2px #000b)' } },
        React.createElement('path', { d: 'M0 0 L6 18 L9.5 12 L16 11 Z', fill: '#f8fafc', stroke: '#60a5fa', strokeWidth: 1.2 }),
        React.createElement('rect', { x: 12, y: 13, width: 12, height: 9, rx: 3, fill: '#2563eb' }),
        React.createElement('text', { x: 14, y: 20, fill: 'white', fontSize: 7, fontFamily: 'sans-serif' }, 'AI')));
    }

    function BackgroundBrowserTab(props) {
      const isApp = props.kind === 'app';
      const channel = isApp ? 'app' : 'browser';
      const store = isApp ? bgAppStore : bgBrowserStore;
      const label = isApp ? '后台应用' : '后台浏览器';
      const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : null;
      const sessionId = typeof props?.sessionId === 'string' && props.sessionId
        ? props.sessionId
        : (typeof props?.slotSessionId === 'string' ? props.slotSessionId : '');
      const visible = tabInfo ? tabInfo.tab.visible !== false : true;

      const [connState, setConnState] = React.useState('connecting');
      const [streamError, setStreamError] = React.useState('');
      const [meta, setMeta] = React.useState({
        active: false,
        instanceId: '',
        manual: false,
        profileMode: '',
        persistent: false,
        profileDir: '',
        persistentProfile: null,
        targetId: '',
        url: '',
        title: '',
        tabs: [],
        canGoBack: false,
        canGoForward: false,
        dialog: null,
        quality: 'smooth',
      });
      const [hasFrame, setHasFrame] = React.useState(false);
      const [cursorTrack, setCursorTrack] = React.useState(null);
      const [pointerVisible, setPointerVisible] = React.useState(true);
      const [frameSize, setFrameSize] = React.useState({ width: 1600, height: 900 });
      const [fitSize, setFitSize] = React.useState({ width: 0, height: 0 });
      const fpsRef = React.useRef(null);
      const setFpsText = React.useCallback((text) => {
        if (fpsRef.current && fpsRef.current.textContent !== text) fpsRef.current.textContent = text;
      }, []);
      const [urlDraft, setUrlDraft] = React.useState('');
      const [editingUrl, setEditingUrl] = React.useState(false);
      const [toast, setToast] = React.useState('');
      const [clearConfirm, setClearConfirm] = React.useState(false);
      const [closing, setClosing] = React.useState(false);
      const [forceCloseConfirm, setForceCloseConfirm] = React.useState(false);

      const stageRef = React.useRef(null);
      const canvasRef = React.useRef(null);
      const imeRef = React.useRef(null);
      const wsRef = React.useRef(null);
      const controlQueueRef = React.useRef(Promise.resolve());
      const moveStateRef = React.useRef({ pending: null, running: false });
      const wheelStateRef = React.useRef({ pending: null, running: false });
      const layoutStateRef = React.useRef({ pending: null, running: false });
      const viewportRef = React.useRef(null);
      const hasFrameRef = React.useRef(false);
      const manualRef = React.useRef(false);
      const activeRef = React.useRef(false);
      const pressedRef = React.useRef(false);
      const composingRef = React.useRef(false);
      const lastMoveAtRef = React.useRef(0);
      const toastTimerRef = React.useRef(null);
      const clearConfirmTimerRef = React.useRef(null);
      const forceCloseTimerRef = React.useRef(null);
      const closingRef = React.useRef(false);
      const editingUrlRef = React.useRef(false);
      const instanceRef = React.useRef('');

      manualRef.current = meta.manual === true;
      activeRef.current = meta.active === true;
      instanceRef.current = meta.instanceId;
      editingUrlRef.current = editingUrl;

      const showToast = React.useCallback((message, durationMs = 2200) => {
        setToast(message);
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => {
          toastTimerRef.current = null;
          setToast('');
        }, durationMs);
      }, []);

      const clearForceCloseConfirm = React.useCallback(() => {
        if (forceCloseTimerRef.current !== null) {
          clearTimeout(forceCloseTimerRef.current);
          forceCloseTimerRef.current = null;
        }
        setForceCloseConfirm(false);
      }, []);

      React.useEffect(() => () => {
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
        if (clearConfirmTimerRef.current !== null) clearTimeout(clearConfirmTimerRef.current);
        if (forceCloseTimerRef.current !== null) clearTimeout(forceCloseTimerRef.current);
      }, []);

      React.useEffect(() => {
        const controller = new AbortController();
        const changed = event => {
          setPointerVisible(event.detail?.backgroundVirtualCursor !== false);
          if (event.detail?.backgroundVirtualCursor === false) setCursorTrack(null);
        };
        window.addEventListener('dsh-computer-use-visual-preferences', changed);
        void requestEffects(controller.signal).then(state => {
          if (!controller.signal.aborted) setPointerVisible(state.values?.backgroundVirtualCursor !== false);
        }).catch(() => {});
        return () => {
          controller.abort();
          window.removeEventListener('dsh-computer-use-visual-preferences', changed);
        };
      }, []);

      const postControl = React.useCallback(async (payload) => {
        if (!sessionId) return null;
        const response = await fetch(`${ROUTE}/${channel}-control?sessionId=${encodeURIComponent(sessionId)}`, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...payload, sessionId }),
        });
        const body = await readJson(response).catch(() => null);
        if (!response.ok) {
          throw new Error(body?.error || `HTTP ${response.status}`);
        }
        return body;
      }, [sessionId, channel]);

      const sendWs = React.useCallback((payload) => {
        if (!sessionId) return false;
        if (isApp) payload = { ...payload, instanceId: instanceRef.current };
        const action = payload?.type === 'input' ? String(payload?.params?.action ?? '') : '';
        const ws = wsRef.current;
        if (ws && ws.readyState === 1) {
          if (payload?.type === 'input' && DIRECT_INPUT_OP[action]) {
            const bin = encodeDirectInputPacket(payload.params);
            if (bin) {
              try { ws.send(bin); return true; } catch { /* fall through to HTTP */ }
            }
          }
          if (payload?.type === 'viewport' || payload?.type === 'keyframe' || payload?.type === 'layout' ||
              (payload?.type === 'input' && (action === 'key' || action === 'type'))) {
            try { ws.send(JSON.stringify(payload)); return true; } catch { /* fall through to HTTP */ }
          }
        }
        if (payload?.type === 'layout' || action === 'move' || action === 'pointerMove' || action === 'scroll') {
          const st = payload?.type === 'layout'
            ? layoutStateRef.current
            : (action === 'scroll' ? wheelStateRef.current : moveStateRef.current);
          if (action === 'scroll' && st.pending && st.pending.instanceId === payload.instanceId) {
            payload.params.dx += st.pending.params.dx;
            payload.params.dy += st.pending.params.dy;
          }
          st.pending = payload;
          if (!st.running) {
            st.running = true;
            const drain = async () => {
              try {
                while (st.pending) {
                  const next = st.pending;
                  st.pending = null;
                  await postControl(next).catch(() => {});
                }
              } finally {
                st.running = false;
              }
            };
            void drain();
          }
          return true;
        }
        controlQueueRef.current = controlQueueRef.current
          .then(async () => {
            const result = await postControl(payload);
            if (result && result.ok === false && result.error) {
              showToast(String(result.error));
            } else if (payload?.type === 'clearCookies' && result?.message) {
              showToast(String(result.message));
            }
          })
          .catch((error) => {
            if (payload?.type !== 'input') showToast(String(error?.message ?? error));
          });
        return true;
      }, [sessionId, postControl, showToast, isApp]);

      const triggerClearCookies = React.useCallback(() => {
        if (!clearConfirm) {
          setClearConfirm(true);
          if (clearConfirmTimerRef.current !== null) clearTimeout(clearConfirmTimerRef.current);
          clearConfirmTimerRef.current = setTimeout(() => {
            clearConfirmTimerRef.current = null;
            setClearConfirm(false);
          }, 4000);
          return;
        }
        if (clearConfirmTimerRef.current !== null) {
          clearTimeout(clearConfirmTimerRef.current);
          clearConfirmTimerRef.current = null;
        }
        setClearConfirm(false);
        sendWs({ type: 'clearCookies' });
      }, [clearConfirm, sendWs]);

      const triggerClose = React.useCallback(async () => {
        if (!sessionId || closingRef.current) return;
        const force = forceCloseConfirm === true;
        moveStateRef.current.pending = null;
        wheelStateRef.current.pending = null;
        pressedRef.current = false;
        closingRef.current = true;
        setClosing(true);
        if (force) clearForceCloseConfirm();
        try {
          const payload = {
            type: isApp ? 'closeApp' : 'closeBrowser',
            ...(isApp ? { instanceId: instanceRef.current } : {}),
            ...(force ? { force: true } : {}),
          };
          const result = await postControl(payload);
          if (result && result.ok === false) {
            if (result.keptOpen || result.forceAllowed) {
              setForceCloseConfirm(true);
              if (forceCloseTimerRef.current !== null) clearTimeout(forceCloseTimerRef.current);
              forceCloseTimerRef.current = setTimeout(() => {
                forceCloseTimerRef.current = null;
                setForceCloseConfirm(false);
              }, 6000);
              showToast(String(result.error || '未能常规关闭，请再次点击「确认强制关闭」直接结束。'), 4500);
            } else if (result.error) {
              showToast(String(result.error), 3200);
            }
          } else {
            clearForceCloseConfirm();
            setClearConfirm(false);
            if (result?.forced) showToast(`已强制关闭${label}`, 2000);
          }
        } catch (error) {
          showToast(String(error?.message ?? error), 3200);
        } finally {
          closingRef.current = false;
          setClosing(false);
        }
      }, [sessionId, isApp, label, forceCloseConfirm, postControl, clearForceCloseConfirm, showToast]);

      // Keep canvas CSS size locked to exact frame aspect ratio so click coordinates have 0 letterbox drift.
      React.useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return;
        let timer;
        const recompute = () => {
          const rect = stage.getBoundingClientRect();
          if (rect.width < 20 || rect.height < 20) return;
          const availW = Math.max(1, rect.width - 12);
          const availH = Math.max(1, rect.height - 12);
          const fw = Math.max(1, frameSize.width);
          const fh = Math.max(1, frameSize.height);
          const scale = Math.min(availW / fw, availH / fh);
          const size = {
            width: Math.max(1, Math.floor(fw * scale)),
            height: Math.max(1, Math.floor(fh * scale)),
          };
          setFitSize(size);
          const dpr = window.devicePixelRatio || 1;
          const align = n => Math.round(n * dpr / 16) * 16;
          const maxW = Math.max(640, Math.min(1600, align(size.width)));
          const maxH = Math.max(360, Math.min(900, align(size.height)));
          clearTimeout(timer);
          const previous = viewportRef.current;
          if (!previous) viewportRef.current = { maxW, maxH };
          else if (visible && meta.active && (Math.abs(previous.maxW - maxW) >= 64 || Math.abs(previous.maxH - maxH) >= 64)) {
            timer = setTimeout(() => {
              viewportRef.current = { maxW, maxH };
              sendWs({ type: 'viewport', maxW, maxH });
            }, 280);
          }
        };
        recompute();
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(recompute);
          ro.observe(stage);
          return () => { ro.disconnect(); clearTimeout(timer); };
        }
        window.addEventListener('resize', recompute);
        return () => { window.removeEventListener('resize', recompute); clearTimeout(timer); };
      }, [frameSize.width, frameSize.height, visible, meta.active, sendWs]);

      // On-demand DSHF v2 stream: prefers direct loopback WebSocket (127.0.0.1 fast lane with 300ms
      // timeout) and silently falls back to authenticated same-origin HTTP chunked stream.
      // Supports WebCodecs hardware H.264 (type=5/6) with automatic JPEG/PNG fallback (type=1/2).
      React.useEffect(() => {
        if (!visible || !sessionId) {
          setConnState('paused');
          setFpsText('静止');
          setCursorTrack(null);
          return;
        }
        let disposed = false;
        let controller = null;
        let activeWs = null;
        let reconnectTimer = null;
        let reconnectDelay = 500;
        let rafId = 0;
        let pendingFrame = null;
        let decoding = false;
        let latestEncoded = null;
        let frameGeneration = 0;
        let previousCanvas = null;
        let ctx2d = null;
        let videoDecoder = null;
        let videoCodec = '';
        let videoWidth = 0;
        let videoHeight = 0;
        let waitingForKey = true;
        let chunkIndex = 0;
        let activeCodecLabel = 'JPEG';
        let activeTransport = 'HTTP';
        let emaLatencyMs = -1;
        const frameTimes = [];
        const decoder = new TextDecoder();
        const canWebCodecs = typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function';

        const closePendingFrame = () => {
          if (!pendingFrame) return;
          try { pendingFrame.frame?.close?.(); } catch { /* ignore */ }
          try { pendingFrame.bitmap?.close?.(); } catch { /* ignore */ }
          pendingFrame = null;
        };

        const resetVideoDecoder = () => {
          waitingForKey = true;
          videoCodec = '';
          videoWidth = 0;
          videoHeight = 0;
          if (videoDecoder) {
            try { if (videoDecoder.state !== 'closed') videoDecoder.close(); } catch { /* ignore */ }
            videoDecoder = null;
          }
        };

        const fpsTicker = setInterval(() => {
          const cutoff = performance.now() - 1000;
          while (frameTimes.length > 0 && frameTimes[0] < cutoff) frameTimes.shift();
          if (frameTimes.length === 0) {
            setFpsText('静止');
          } else {
            const lat = emaLatencyMs >= 0 ? ` · ${Math.round(emaLatencyMs)}ms` : '';
            const cw = canvasRef.current?.width || 0;
            const ch = canvasRef.current?.height || 0;
            const dims = cw > 0 && ch > 0 ? ` · ${cw}×${ch}` : '';
            setFpsText(`${frameTimes.length} fps${dims} · ${activeCodecLabel} · ${activeTransport}${lat}`);
          }
        }, 500);

        const paintPending = () => {
          rafId = 0;
          const item = pendingFrame;
          pendingFrame = null;
          if (!item || disposed) {
            try { item?.frame?.close?.(); } catch { /* ignore */ }
            try { item?.bitmap?.close?.(); } catch { /* ignore */ }
            return;
          }
          const canvas = canvasRef.current;
          try {
            if (!canvas) return;
            const source = item.frame ?? item.bitmap;
            const width = item.frame ? (item.frame.displayWidth || item.frame.codedWidth) : item.bitmap.width;
            const height = item.frame ? (item.frame.displayHeight || item.frame.codedHeight) : item.bitmap.height;
            if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
              canvas.width = width;
              canvas.height = height;
              setFrameSize({ width, height });
            }
            if (canvas !== previousCanvas) {
              previousCanvas = canvas;
              ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
            }
            ctx2d?.drawImage(source, 0, 0);
            if (!hasFrameRef.current) {
              hasFrameRef.current = true;
              setHasFrame(true);
            }
            frameTimes.push(performance.now());
          } finally {
            try { item.frame?.close?.(); } catch { /* ignore */ }
            try { item.bitmap?.close?.(); } catch { /* ignore */ }
          }
        };

        const decodeLatest = async () => {
          decoding = true;
          while (!disposed && latestEncoded) {
            const { blob, generation } = latestEncoded;
            latestEncoded = null;
            try {
              const bitmap = await createImageBitmap(blob);
              if (disposed || generation !== frameGeneration) { bitmap.close(); continue; }
              closePendingFrame();
              pendingFrame = { bitmap };
              if (!rafId) rafId = requestAnimationFrame(paintPending);
            } catch { /* the next frame is independently decodable */ }
          }
          decoding = false;
        };

        let decodeAccel = 'prefer-hardware';
        let decodedAnyH264Frame = false;

        const ensureVideoDecoder = (codec, width, height) => {
          if (!canWebCodecs) return null;
          if (videoDecoder && videoDecoder.state === 'configured' &&
              videoCodec === codec && videoWidth === width && videoHeight === height) {
            return videoDecoder;
          }
          resetVideoDecoder();
          const gen = frameGeneration;
          const tryCreate = (accel) => {
            const vdec = new VideoDecoder({
              output: (frame) => {
                if (disposed || gen !== frameGeneration) {
                  try { frame.close(); } catch { /* ignore */ }
                  return;
                }
                decodedAnyH264Frame = true;
                closePendingFrame();
                pendingFrame = { frame };
                if (!rafId) rafId = requestAnimationFrame(paintPending);
              },
              error: () => {
                if (videoDecoder === vdec) {
                  if (decodeAccel === 'prefer-hardware' && !decodedAnyH264Frame) {
                    decodeAccel = 'no-preference';
                  }
                  resetVideoDecoder();
                  sendWs({ type: 'keyframe' });
                }
              },
            });
            vdec.configure({
              codec,
              codedWidth: width || undefined,
              codedHeight: height || undefined,
              hardwareAcceleration: accel,
              optimizeForLatency: true,
            });
            return vdec;
          };
          try {
            let vdec;
            try {
              vdec = tryCreate(decodeAccel);
            } catch {
              if (decodeAccel !== 'prefer-hardware') throw new Error('decode configure failed');
              decodeAccel = 'no-preference';
              vdec = tryCreate(decodeAccel);
            }
            videoDecoder = vdec;
            videoCodec = codec;
            videoWidth = width;
            videoHeight = height;
            return vdec;
          } catch {
            resetVideoDecoder();
            return null;
          }
        };

        let targetInStream = '';
        let instanceInStream = '';

        const handlePacket = (packetType, flags, width, height, payload) => {
          if (disposed) return;
          if (packetType === 4) return; // heartbeat
          if (packetType === 3) {
            let msg;
            try { msg = JSON.parse(decoder.decode(payload)); } catch { return; }
            if (msg?.type === 'meta') {
              setMeta(msg);
              store.update(sessionId, {
                active: msg.active === true,
                instanceId: msg.instanceId ?? '',
                manual: msg.manual === true,
                viewer: 'sidebar',
              });
              if (!msg.active || (instanceInStream && msg.instanceId !== instanceInStream) ||
                  (targetInStream && msg.targetId && msg.targetId !== targetInStream)) {
                frameGeneration++;
                latestEncoded = null;
                closePendingFrame();
                resetVideoDecoder();
                hasFrameRef.current = false;
                setHasFrame(false);
                if (!msg.active || (instanceInStream && msg.instanceId !== instanceInStream)) {
                  frameTimes.length = 0;
                  emaLatencyMs = -1;
                  setFpsText('静止');
                  pressedRef.current = false;
                  closingRef.current = false;
                  setClosing(false);
                  clearForceCloseConfirm();
                }
              }
              instanceInStream = msg.instanceId;
              if (!msg.active || msg.manual || msg.targetId !== targetInStream) setCursorTrack(null);
              targetInStream = msg.targetId;
              if (!editingUrlRef.current) setUrlDraft(String(msg.url ?? ''));
            } else if (msg?.type === 'cursor' && Array.isArray(msg.from) && (Array.isArray(msg.to) || Array.isArray(msg.points)) &&
                (!msg.targetId || !targetInStream || msg.targetId === targetInStream)) {
              setCursorTrack({ ...msg, received: performance.now() });
            } else if (msg?.type === 'error' && msg.message) {
              showToast(String(msg.message));
            }
            return;
          }

          let mediaBytes = payload;
          if ((flags & 4) !== 0 && payload.byteLength > 8) {
            const tsView = new DataView(payload.buffer, payload.byteOffset, 8);
            const captureUs = tsView.getUint32(0, true) + tsView.getUint32(4, true) * 4294967296;
            const lat = Date.now() - captureUs / 1000;
            if (lat >= 0 && lat < 5000) {
              emaLatencyMs = emaLatencyMs < 0 ? lat : emaLatencyMs * 0.8 + lat * 0.2;
            }
            mediaBytes = payload.subarray(8);
          }

          if (packetType === 5 || packetType === 6) {
            if (!canWebCodecs) return;
            activeCodecLabel = 'H.264';
            const isKey = packetType === 5;
            if (isKey) {
              const codec = parseAvcCodecFromAnnexB(mediaBytes);
              const vdec = ensureVideoDecoder(codec, width, height);
              if (!vdec) return;
              waitingForKey = false;
              try {
                vdec.decode(new EncodedVideoChunk({
                  type: 'key',
                  timestamp: (++chunkIndex) * 8333,
                  data: mediaBytes,
                }));
              } catch {
                resetVideoDecoder();
                sendWs({ type: 'keyframe' });
              }
              return;
            }
            if (!videoDecoder || videoDecoder.state !== 'configured' || waitingForKey) return;
            if (videoDecoder.decodeQueueSize > 3) {
              waitingForKey = true;
              sendWs({ type: 'keyframe' });
              return;
            }
            try {
              videoDecoder.decode(new EncodedVideoChunk({
                type: 'delta',
                timestamp: (++chunkIndex) * 8333,
                data: mediaBytes,
              }));
            } catch {
              waitingForKey = true;
              sendWs({ type: 'keyframe' });
            }
            return;
          }

          if (packetType !== 1 && packetType !== 2) return;
          activeCodecLabel = packetType === 2 ? 'PNG' : 'JPEG';
          const mime = packetType === 2 ? 'image/png' : 'image/jpeg';
          latestEncoded = { blob: new Blob([mediaBytes], { type: mime }), generation: frameGeneration };
          if (!decoding) void decodeLatest();
        };

        const tryConnectDirectWs = async (signal) => {
          if (typeof WebSocket !== 'function') return null;
          try {
            const ticketResp = await fetch(`${ROUTE}/stream-ticket`, {
              method: 'POST',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId, channel }),
              signal,
            });
            if (!ticketResp.ok) return null;
            const ticket = await readJson(ticketResp).catch(() => null);
            if (!ticket?.ok || !ticket.wsUrl || !ticket.token) return null;
            const vp = viewportRef.current ?? {};
            const qs = new URLSearchParams({
              token: ticket.token,
              sessionId,
              channel,
              ...(vp.maxW ? { maxW: String(vp.maxW) } : {}),
              ...(vp.maxH ? { maxH: String(vp.maxH) } : {}),
            });
            return await new Promise((resolveWs) => {
              let settled = false;
              const ws = new WebSocket(`${ticket.wsUrl}?${qs}`);
              ws.binaryType = 'arraybuffer';
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { ws.close(); } catch { /* ignore */ }
                resolveWs(null);
              }, 350);
              ws.onopen = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveWs(ws);
              };
              ws.onerror = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { ws.close(); } catch { /* ignore */ }
                resolveWs(null);
              };
              ws.onclose = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveWs(null);
              };
            });
          } catch {
            return null;
          }
        };

        const connect = async () => {
          if (disposed) return;
          setConnState('connecting');
          controller = new AbortController();
          try {
            const ws = await tryConnectDirectWs(controller.signal);
            if (ws && !disposed) {
              activeWs = ws;
              wsRef.current = ws;
              activeTransport = 'WS';
              reconnectDelay = 500;
              setStreamError('');
              setConnState('open');
              await new Promise((resolveDone) => {
                ws.onmessage = (ev) => {
                  if (disposed || !(ev.data instanceof ArrayBuffer)) return;
                  const bytes = new Uint8Array(ev.data);
                  if (bytes.byteLength < 16) return;
                  const view = new DataView(bytes.buffer, bytes.byteOffset, 16);
                  if (view.getUint32(0) !== 0x44534846) return;
                  const len = view.getUint32(12, true);
                  if (16 + len > bytes.byteLength) return;
                  handlePacket(
                    view.getUint8(4),
                    view.getUint8(5),
                    view.getUint16(6, true),
                    view.getUint16(8, true),
                    bytes.subarray(16, 16 + len),
                  );
                };
                ws.onclose = () => resolveDone();
                ws.onerror = () => resolveDone();
              });
              if (wsRef.current === ws) wsRef.current = null;
              if (activeWs === ws) activeWs = null;
              return;
            }

            activeTransport = 'HTTP';
            const query = new URLSearchParams({ sessionId, ...viewportRef.current });
            const response = await fetch(`${ROUTE}/${channel}-stream?${query}`, {
              credentials: 'same-origin',
              cache: 'no-store',
              signal: controller.signal,
            });
            if (!response.ok) {
              throw new Error(`推流通道返回 HTTP ${response.status}`);
            }
            if (!response.body || typeof response.body.getReader !== 'function') {
              throw new Error('当前环境不支持 HTTP 流式读取');
            }
            reconnectDelay = 500;
            setStreamError('');
            setConnState('open');

            const reader = response.body.getReader();
            const unpack = createSidebarPacketReader(handlePacket);
            while (!disposed) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value?.byteLength) unpack(value);
            }
          } catch (error) {
            if (disposed || controller?.signal?.aborted) return;
            setStreamError(String(error?.message ?? error));
          } finally {
            if (activeWs) {
              try { activeWs.close(); } catch { /* ignore */ }
              if (wsRef.current === activeWs) wsRef.current = null;
              activeWs = null;
            }
            if (!disposed) {
              setConnState('reconnecting');
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                reconnectDelay = Math.min(2500, Math.round(reconnectDelay * 1.5));
                void connect();
              }, reconnectDelay);
            }
          }
        };

        void connect();

        return () => {
          disposed = true;
          latestEncoded = null;
          clearInterval(fpsTicker);
          if (reconnectTimer !== null) clearTimeout(reconnectTimer);
          if (rafId !== 0) cancelAnimationFrame(rafId);
          closePendingFrame();
          resetVideoDecoder();
          if (activeWs) {
            try { activeWs.close(); } catch { /* ignore */ }
            if (wsRef.current === activeWs) wsRef.current = null;
            activeWs = null;
          }
          try { controller?.abort(); } catch { /* ignore */ }
          controller = null;
        };
      }, [sessionId, visible, showToast, clearForceCloseConfirm, channel, store, setFpsText, sendWs]);

      const toNormalized = React.useCallback((event) => {
        const canvas = canvasRef.current;
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const nx = Math.max(0, Math.min(100000, Math.round(((event.clientX - rect.left) / rect.width) * 100000)));
        const ny = Math.max(0, Math.min(100000, Math.round(((event.clientY - rect.top) / rect.height) * 100000)));
        return { x: nx, y: ny };
      }, []);

      // Native non-passive wheel listener so scrolling the background web page never scrolls DSH itself.
      React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const onWheel = (event) => {
          if (!activeRef.current || !manualRef.current) return;
          event.preventDefault();
          const pt = toNormalized(event);
          if (!pt) return;
          const mult = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 480 : 1;
          const dx = Math.round(event.deltaX * mult);
          const dy = Math.round(event.deltaY * mult);
          if (dx === 0 && dy === 0) return;
          sendWs({
            type: 'input',
            params: { action: 'scroll', x: pt.x, y: pt.y, dx, dy: -dy, modifiers: modifierMaskOf(event) },
          });
        };
        canvas.addEventListener('wheel', onWheel, { passive: false });
        return () => canvas.removeEventListener('wheel', onWheel);
      }, [toNormalized, sendWs]);

      const focusIme = React.useCallback(() => {
        try { imeRef.current?.focus({ preventScroll: true }); } catch { /* ignore */ }
      }, []);

      const handlePointerDown = React.useCallback((event) => {
        if (!activeRef.current) return;
        if (!manualRef.current) {
          if (meta.nativeHosted) { sendWs({ type: 'takeover' }); return; }
          showToast('当前由 agent 控制，点击上方「接管」即可直接操作');
          return;
        }
        event.preventDefault();
        focusIme();
        const pt = toNormalized(event);
        if (!pt) return;
        pressedRef.current = true;
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
        sendWs({
          type: 'input',
          params: {
            action: 'pointerDown',
            x: pt.x,
            y: pt.y,
            button: pointerButtonName(event.button),
            modifiers: modifierMaskOf(event),
          },
        });
      }, [focusIme, toNormalized, sendWs, showToast, meta.nativeHosted]);

      const handlePointerMove = React.useCallback((event) => {
        if (!activeRef.current || !manualRef.current) return;
        const now = performance.now();
        const minInterval = wsRef.current?.readyState === 1 ? 4 : 8; // 250Hz over WS, 125Hz over HTTP
        if (now - lastMoveAtRef.current < minInterval) return;
        lastMoveAtRef.current = now;
        const pt = toNormalized(event);
        if (!pt) return;
        sendWs({
          type: 'input',
          params: {
            action: pressedRef.current ? 'pointerMove' : 'move',
            x: pt.x,
            y: pt.y,
            modifiers: modifierMaskOf(event),
          },
        });
      }, [toNormalized, sendWs]);

      const handlePointerUp = React.useCallback((event) => {
        if (!pressedRef.current) return;
        pressedRef.current = false;
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
        if (activeRef.current && manualRef.current) {
          sendWs({ type: 'input', params: { action: 'pointerUp' } });
        }
      }, [sendWs]);

      const handleImeKeyDown = React.useCallback((event) => {
        if (!activeRef.current || !manualRef.current) return;
        if (event.isComposing || event.keyCode === 229 || composingRef.current) return;
        const combo = buildKeyCombo(event);
        if (!combo) return;
        event.preventDefault();
        sendWs({ type: 'input', params: { action: 'key', keys: combo } });
      }, [sendWs]);

      const handleImeInput = React.useCallback((event) => {
        if (composingRef.current) return;
        const el = event.currentTarget;
        const text = el.value;
        el.value = '';
        if (!text || !activeRef.current || !manualRef.current) return;
        sendWs({ type: 'input', params: { action: 'type', text } });
      }, [sendWs]);

      const handleImeCompositionEnd = React.useCallback((event) => {
        composingRef.current = false;
        const text = String(event.data ?? event.currentTarget.value ?? '');
        event.currentTarget.value = '';
        if (!text || !activeRef.current || !manualRef.current) return;
        sendWs({ type: 'input', params: { action: 'type', text } });
      }, [sendWs]);

      const handleImePaste = React.useCallback((event) => {
        if (!activeRef.current || !manualRef.current) return;
        const text = event.clipboardData?.getData('text/plain') ?? '';
        event.preventDefault();
        event.currentTarget.value = '';
        if (text) sendWs({ type: 'input', params: { action: 'type', text } });
      }, [sendWs]);

      const submitUrl = React.useCallback((event) => {
        event.preventDefault();
        setEditingUrl(false);
        if (!meta.active || !meta.manual) return;
        sendWs({ type: 'input', params: { action: 'navigate', url: urlDraft } });
        focusIme();
      }, [meta.active, meta.manual, urlDraft, sendWs, focusIme]);

      const modeKey = !meta.active ? 'idle' : meta.manual ? 'manual' : 'agent';
      React.useEffect(() => {
        if (!visible || !meta.nativeHosted || !meta.manual) return;
        const id = meta.instanceId;
        let layoutRaf = 0;
        const update = () => {
          if (document.hidden) sendWs({ type: 'return' });
          else sendWs({ type: 'layout' });
        };
        const scheduleLayout = () => {
          if (layoutRaf) return;
          layoutRaf = requestAnimationFrame(() => {
            layoutRaf = 0;
            update();
          });
        };
        const timer = setInterval(update, 900);
        const focusHost = event => {
          const target = event.target instanceof Element ? event.target : null;
          if (stageRef.current?.parentElement?.contains(event.target)) return;
          if (target) {
            if (target.closest('[role="separator"], [data-resize-handle], [class*="resiz"], [class*="split"]')) return;
            const cursor = getComputedStyle(target).cursor;
            if (cursor === 'col-resize' || cursor === 'ew-resize' || cursor === 'row-resize' || cursor === 'ns-resize') return;
          }
          sendWs({ type: 'return' });
        };
        const resize = new ResizeObserver(scheduleLayout);
        if (stageRef.current) resize.observe(stageRef.current);
        document.addEventListener('visibilitychange', update);
        document.addEventListener('pointerdown', focusHost, true);
        return () => {
          clearInterval(timer);
          if (layoutRaf) cancelAnimationFrame(layoutRaf);
          layoutStateRef.current.pending = null;
          resize.disconnect();
          document.removeEventListener('visibilitychange', update);
          document.removeEventListener('pointerdown', focusHost, true);
          void postControl({ type: 'return', instanceId: id }).catch(() => {});
        };
      }, [visible, meta.nativeHosted, meta.manual, meta.instanceId, postControl, sendWs]);
      const statusText = !meta.active
        ? (connState === 'connecting' ? '正在连接…' : `等待${label}`)
        : meta.manual
          ? (meta.nativeHosted ? '已接管 · 原生窗口' : '已接管（手动操作中）')
          : isApp ? `Agent 运行中 · ${meta.title}` : 'Agent 后台运行中';

      return React.createElement(
        'div',
        { className: 'dsh-cu-bgb-root' },
        React.createElement(
          'div',
          { key: 'bar', className: 'dsh-cu-bgb-bar' },
          React.createElement(
            'span',
            { key: 'status', className: 'dsh-cu-bgb-status', 'data-mode': modeKey },
            React.createElement('span', { key: 'dot', className: 'dsh-cu-bgb-sdot' }),
            React.createElement('span', { key: 'txt' }, statusText),
            meta.active && !(meta.nativeHosted && meta.manual)
              ? React.createElement('span', { key: 'fps', ref: fpsRef, className: 'dsh-cu-bgb-fps',
                title: isApp ? ({ dxgi: '独立高速流（DXGI/GPU）', wgc: '独立高速流（WGC/GPU）', gdi: '独立高速流（GDI/WIC）' }[meta.streamBackend] ??
                  '兼容通道（guest-agent）') : undefined }, '静止')
              : null,
          ),
          !isApp && meta.active
            ? React.createElement(
              'span',
              {
                key: 'cookie-badge',
                className: 'dsh-cu-bgb-cookie',
                'data-persistent': meta.persistent ? 'true' : 'false',
                title: meta.persistent
                  ? `持久 Cookie 模式：登录态与站点数据跨对话与重启自动保留${meta.profileDir ? `\n资料目录：${meta.profileDir}` : ''}`
                  : `临时会话模式：关闭后台浏览器后 Cookie 与站点数据自动清空${meta.profileDir ? `\n临时目录：${meta.profileDir}` : ''}`,
              },
              meta.persistent ? '持久 Cookie' : '临时会话',
            )
            : null,
          React.createElement('span', { key: 'sp', className: 'dsh-cu-bgb-spacer' }),
          meta.active && (!isApp || meta.interactive)
            ? React.createElement(
              'button',
              {
                key: 'toggle-owner',
                type: 'button',
                className: `dsh-cu-bgb-btn ${meta.manual ? 'is-return' : 'is-takeover'}`,
                onClick: () => {
                  if (meta.manual) {
                    pressedRef.current = false;
                    sendWs({ type: 'return' });
                  } else {
                    sendWs({ type: 'takeover', ...(meta.privateSignIn ? { signIn: true } : {}) });
                    if (!meta.nativeHosted) focusIme();
                  }
                },
              },
              meta.manual ? '交回 agent' : meta.privateSignIn ? '登录后台 ChatGPT' : '接管',
            )
            : null,
          meta.active && (!isApp || meta.interactive) && !(meta.nativeHosted && meta.manual)
            ? React.createElement(
              'select',
              {
                key: 'quality',
                className: 'dsh-cu-bgb-select',
                'aria-label': '画面质量',
                title: '画面质量',
                value: meta.quality || 'smooth',
                onChange: (event) => sendWs({ type: 'quality', quality: event.target.value }),
              },
              React.createElement('option', { key: 'smooth', value: 'smooth' }, '流畅高清'),
              React.createElement('option', { key: 'high', value: 'high' }, '超清'),
              !isApp ? React.createElement('option', { key: 'lossless', value: 'lossless' }, '无损 PNG') : null,
            )
            : null,
          !isApp && meta.active
            ? React.createElement(
              'button',
              {
                key: 'clear-cookies',
                type: 'button',
                className: `dsh-cu-bgb-btn ${clearConfirm ? 'is-warn' : ''}`,
                title: '清除当前后台浏览器的全部 Cookie 与站点登录态（需点击两次确认）',
                onClick: triggerClearCookies,
              },
              clearConfirm ? '确认清空？' : '清 Cookie',
            )
            : null,
          meta.active
            ? React.createElement(
              'button',
              {
                key: 'close-browser',
                type: 'button',
                disabled: closing,
                className: `dsh-cu-bgb-btn is-danger ${forceCloseConfirm ? 'is-warn' : ''}`,
                title: forceCloseConfirm
                  ? (isApp ? '再次点击将放弃未保存内容并强制关闭后台应用' : '再次点击将强制结束当前后台浏览器实例')
                  : (isApp ? '关闭当前应用' : '结束当前会话的后台浏览器实例（持久 Cookie 资料会自动保存）'),
                onClick: triggerClose,
              },
              closing
                ? '正在关闭…'
                : forceCloseConfirm
                  ? '确认强制关闭'
                  : (isApp ? '关闭应用' : '关闭浏览器'),
            )
            : null,
        ),
        !isApp && meta.active && Array.isArray(meta.tabs) && (meta.tabs.length > 1 || meta.manual)
          ? React.createElement(
            'div',
            { key: 'tabs', className: 'dsh-cu-bgb-tabs' },
            ...meta.tabs.map((item) => React.createElement(
              'div',
              {
                key: item.id,
                className: 'dsh-cu-bgb-tab',
                'data-active': item.id === meta.targetId ? 'true' : 'false',
                title: item.url || item.title,
                onClick: () => {
                  if (!meta.manual) {
                    showToast('请先点击「接管」再切换标签页');
                    return;
                  }
                  if (item.id !== meta.targetId) sendWs({ type: 'input', params: { action: 'switchTab', targetId: item.id } });
                },
              },
              React.createElement('span', { key: 'lbl', className: 'dsh-cu-bgb-tab-label' }, item.title || item.url || '标签页'),
              meta.manual && meta.tabs.length > 1
                ? React.createElement(
                  'button',
                  {
                    key: 'x',
                    type: 'button',
                    className: 'dsh-cu-bgb-tab-x',
                    'aria-label': '关闭标签页',
                    onClick: (event) => {
                      event.stopPropagation();
                      sendWs({ type: 'input', params: { action: 'closeTab', targetId: item.id } });
                    },
                  },
                  '×',
                )
                : null,
            )),
            meta.manual
              ? React.createElement(
                'button',
                {
                  key: 'new-tab',
                  type: 'button',
                  className: 'dsh-cu-bgb-nav-btn',
                  title: '新建标签页',
                  onClick: () => sendWs({ type: 'input', params: { action: 'newTab' } }),
                },
                '+',
              )
              : null,
          )
          : null,
        !isApp && meta.active
          ? React.createElement(
            'form',
            { key: 'nav', className: 'dsh-cu-bgb-nav', onSubmit: submitUrl },
            React.createElement('button', {
              key: 'back',
              type: 'button',
              className: 'dsh-cu-bgb-nav-btn',
              title: '后退',
              disabled: !meta.manual || !meta.canGoBack,
              onClick: () => sendWs({ type: 'input', params: { action: 'back' } }),
            }, '←'),
            React.createElement('button', {
              key: 'fwd',
              type: 'button',
              className: 'dsh-cu-bgb-nav-btn',
              title: '前进',
              disabled: !meta.manual || !meta.canGoForward,
              onClick: () => sendWs({ type: 'input', params: { action: 'forward' } }),
            }, '→'),
            React.createElement('button', {
              key: 'reload',
              type: 'button',
              className: 'dsh-cu-bgb-nav-btn',
              title: '刷新',
              disabled: !meta.manual,
              onClick: () => sendWs({ type: 'input', params: { action: 'reload' } }),
            }, '↻'),
            React.createElement('input', {
              key: 'url',
              className: 'dsh-cu-bgb-url',
              value: urlDraft,
              readOnly: !meta.manual,
              spellCheck: false,
              placeholder: meta.manual ? '输入网址并按回车访问…' : '当前页面地址（接管后可编辑）',
              onFocus: () => setEditingUrl(true),
              onBlur: () => { setEditingUrl(false); setUrlDraft(String(meta.url ?? '')); },
              onChange: (event) => setUrlDraft(event.target.value),
            }),
          )
          : null,
        !isApp && meta.active && meta.dialog
          ? React.createElement(
            'div',
            { key: 'dialog', className: 'dsh-cu-bgb-dialog', role: 'alert' },
            React.createElement('span', { key: 'msg', className: 'dsh-cu-bgb-dialog-msg' }, `网页弹窗（${meta.dialog.type}）：${meta.dialog.message}`),
            React.createElement('button', {
              key: 'ok',
              type: 'button',
              className: 'dsh-cu-bgb-btn is-takeover',
              disabled: !meta.manual,
              onClick: () => sendWs({ type: 'input', params: { action: 'dialog', accept: true } }),
            }, '确定'),
            React.createElement('button', {
              key: 'cancel',
              type: 'button',
              className: 'dsh-cu-bgb-btn',
              disabled: !meta.manual,
              onClick: () => sendWs({ type: 'input', params: { action: 'dialog', accept: false } }),
            }, '取消'),
          )
          : null,
        React.createElement(
          'div',
          { key: 'stage', ref: stageRef, className: 'dsh-cu-bgb-stage', role: meta.nativeHosted ? 'group' : undefined,
            'aria-label': meta.nativeHosted && visible ? 'DSH 原生应用视图 ' + meta.instanceId : undefined,
            style: meta.nativeHosted && meta.manual ? { background: 'Canvas' } : undefined },
          React.createElement('div', { className: 'dsh-cu-bg-surface' },
            React.createElement('canvas', {
            key: 'canvas',
            ref: canvasRef,
            className: `dsh-cu-bgb-canvas${meta.manual ? ' is-manual' : ''}`,
            style: {
              visibility: meta.active && hasFrame && !(meta.nativeHosted && meta.manual) ? 'visible' : 'hidden',
              width: fitSize.width > 0 ? `${fitSize.width}px` : undefined,
              height: fitSize.height > 0 ? `${fitSize.height}px` : undefined,
            },
            onPointerDown: handlePointerDown,
            onPointerMove: handlePointerMove,
            onPointerUp: handlePointerUp,
            onPointerCancel: handlePointerUp,
            onLostPointerCapture: handlePointerUp,
            onContextMenu: (event) => { if (meta.manual) event.preventDefault(); },
            }),
            React.createElement(VirtualCursorOverlay, {
              track: cursorTrack, width: fitSize.width, height: fitSize.height, isApp,
              hidden: !visible || !meta.active || !hasFrame || meta.manual || !pointerVisible,
            })),
          React.createElement('textarea', {
            key: 'ime',
            ref: imeRef,
            className: 'dsh-cu-bgb-ime',
            tabIndex: -1,
            'aria-hidden': 'true',
            autoComplete: 'off',
            autoCorrect: 'off',
            spellCheck: false,
            onKeyDown: handleImeKeyDown,
            onInput: handleImeInput,
            onCompositionStart: () => { composingRef.current = true; },
            onCompositionEnd: handleImeCompositionEnd,
            onPaste: handleImePaste,
          }),
          !meta.active || !hasFrame
            ? React.createElement(
              'div',
              { key: 'empty', className: 'dsh-cu-bgb-empty' },
              React.createElement(
                'div',
                { key: 'empty-msg' },
                streamError
                  ? `画面流连接异常（正在重试）：${streamError}`
                  : !meta.active
                    ? `当前会话还没有运行中的${label}。`
                    : `正在接收${label}首帧画面…`,
              ),
              !isApp && !meta.active && !streamError
                ? React.createElement(
                  'div',
                  {
                    key: 'empty-cookie',
                    className: 'dsh-cu-bgb-empty-meta',
                    title: meta.persistentProfile?.dir ? `持久资料目录：${meta.persistentProfile.dir}` : undefined,
                  },
                  React.createElement(
                    'span',
                    { key: 'cookie-info' },
                    meta.persistentProfile?.hasCookies
                      ? '持久 Cookie：已保存本机登录数据（跨对话与重启自动复用）'
                      : '持久 Cookie：已默认启用（接管登录后将跨对话与重启自动保留）',
                  ),
                  meta.persistentProfile?.exists
                    ? React.createElement(
                      'button',
                      {
                        key: 'clear-profile',
                        type: 'button',
                        className: `dsh-cu-bgb-btn ${clearConfirm ? 'is-warn' : ''}`,
                        onClick: triggerClearCookies,
                      },
                      clearConfirm ? '确认清空持久登录数据？' : '清空已存 Cookie',
                    )
                    : null,
                )
                : null,
            )
            : null,
          toast
            ? React.createElement('div', { key: 'toast', className: 'dsh-cu-bgb-toast', role: 'status' }, toast)
            : null,
        ),
      );
    }

    function removeLegacyBrowserTabs(scope) {
      const current = scope.uiSession.adapter.current;
      const tabs = scope.sidebarRight.openTabs;
      let raf;
      const schedule = () => {
        if (raf !== undefined) return;
        raf = requestAnimationFrame(() => {
          raf = undefined;
          const sessionId = current.getSnapshot().key;
          for (const tab of tabs.getSnapshot()) {
            if (tab.sessionId === sessionId && tab.kind === 'computer-use-background-page') scope.sidebarRight.close(tab.tabId);
          }
        });
      };
      const stopSession = current.subscribe(schedule);
      const stopTabs = tabs.subscribe(schedule);
      schedule();
      return () => {
        stopSession();
        stopTabs();
        if (raf !== undefined) cancelAnimationFrame(raf);
      };
    }

    function installBackgroundLifecycle(scope, channel, kind, store) {
      const current = scope.uiSession.adapter.current;
      const autoOpenedInstances = new Set();
      let source = null;
      let watchedSession = '';

      const openTab = (sid) => {
        if (!sid) return;
        try {
          if (typeof scope.sidebarRight.openTabIn === 'function') {
            scope.sidebarRight.openTabIn(sid, kind);
          } else {
            scope.sidebarRight.openTab(kind);
          }
        } catch (error) {
          console.warn('[computer-use] could not open background sidebar tab:', error);
        }
      };

      sidebarOpeners.set(channel, openTab);

      const closeSource = () => {
        if (source) {
          try { source.close(); } catch { /* ignore */ }
          source = null;
        }
      };

      const syncSession = () => {
        const sid = String(current.getSnapshot()?.key ?? '');
        if (sid === watchedSession) return;
        watchedSession = sid;
        closeSource();
        if (!sid || typeof EventSource !== 'function') return;
        const es = new EventSource(`${ROUTE}/${channel}-events?sessionId=${encodeURIComponent(sid)}`, { withCredentials: true });
        source = es;
        es.addEventListener('state', (event) => {
          if (source !== es) return;
          let payload;
          try { payload = JSON.parse(event.data); } catch { return; }
          store.update(sid, payload);
          if (payload?.active === true && payload?.viewer !== 'external' && payload?.instanceId && !autoOpenedInstances.has(payload.instanceId)) {
            autoOpenedInstances.add(payload.instanceId);
            openTab(sid);
          }
        });
      };

      const stopSession = current.subscribe(syncSession);
      syncSession();

      return () => {
        stopSession();
        closeSource();
        if (sidebarOpeners.get(channel) === openTab) sidebarOpeners.delete(channel);
      };
    }

    /**
     * Client plugin body.
     * @param ctx - the browser-side Cordis context.
     */
    function apply(ctx) {
      try {
        if (document.getElementById(CSS_ID) === null) {
          const style = document.createElement('style');
          style.id = CSS_ID;
          style.textContent = CSS;
          document.head.appendChild(style);
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'computer-use-settings', order: 30, label: () => '电脑控制插件' },
          ComputerUseSettings,
        ));
        // 合成器上**只留「电脑操作」**这一个芯片：它是本次会话的开关（开/关能力）。
        // 持久偏好放在插件设置，当前会话的诊断继续从「详情」打开。
        // Deliberately not wrapped in ctx.effect: slots.inject already runs the
        // callback inside its own effect, waits until the slot is actually
        // declared, and re-runs it whenever that declaration changes epochs. The
        // callback returns the registration disposer, which is what it expects.
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
          { name: 'conversation.input.left', id: 'computer-use', order: 40, label: LABEL },
          ComputerUseChip,
        ));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'computer-use-foreground', order: 40, inject: sid => ({ slotSessionId: sid }) },
          props => {
            const sid = props?.sessionId || props?.slotSessionId || props?.session?.id || '';
            return React.createElement(ForegroundApprovalPanel, { key: sid, sessionId: sid });
          },
        ));
        ctx.inject?.(['sidebarRight', 'uiSession'], scoped => scoped.effect(() => removeLegacyBrowserTabs(scoped)));
        ctx.inject?.(['sidebarRight', 'sidebarRightTabs', 'uiSession'], (scoped) => {
          scoped.effect(() => scoped.sidebarRightTabs.register({
            id: BG_BROWSER_TAB_ID,
            kind: BG_BROWSER_TAB_KIND,
            multiple: false,
            keepMounted: false,
            priority: 'extension',
            title: () => '后台浏览器',
            guide: [{
              id: 'open',
              order: 35,
              title: () => '后台浏览器',
              description: () => '按需实时推流观看与接管后台网页',
              icon: GlobeIcon,
            }],
          }));
          scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab', () => scoped.slots.register(
            { name: 'sidebar.right.pane.tab', key: BG_BROWSER_TAB_ID, inject: sid => ({ slotSessionId: sid }) },
            BackgroundBrowserTab,
          )));
          scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab.title', () => scoped.slots.register(
            { name: 'sidebar.right.pane.tab.title', key: BG_BROWSER_TAB_ID, inject: sid => ({ slotSessionId: sid }) },
            BackgroundBrowserTitle,
          )));
          scoped.effect(() => installBackgroundLifecycle(scoped, 'browser', BG_BROWSER_TAB_KIND, bgBrowserStore));
          scoped.effect(() => scoped.sidebarRightTabs.register({
            id: BG_APP_TAB_ID, kind: BG_APP_TAB_KIND, multiple: false, keepMounted: false, priority: 'extension',
            title: () => '后台应用',
            guide: [{ id: 'open', order: 36, title: () => '后台应用',
              description: () => '观看与接管后台应用', icon: MonitorIcon }],
          }));
          scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab', () => scoped.slots.register(
            { name: 'sidebar.right.pane.tab', key: BG_APP_TAB_ID, inject: sid => ({ slotSessionId: sid }) },
            props => React.createElement(BackgroundBrowserTab, { ...props, kind: 'app' }),
          )));
          scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab.title', () => scoped.slots.register(
            { name: 'sidebar.right.pane.tab.title', key: BG_APP_TAB_ID, inject: sid => ({ slotSessionId: sid }) },
            props => React.createElement(BackgroundBrowserTitle, { ...props, kind: 'app' }),
          )));
          scoped.effect(() => installBackgroundLifecycle(scoped, 'app', BG_APP_TAB_KIND, bgAppStore));
        });
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => installBlessingWatcher(), 'computer-use: holiday blessing watcher');
        } else {
          installBlessingWatcher();
        }
        console.info('[computer-use] settings, composer chip, and background sidebar tabs registered');
      } catch (error) {
        console.error('[computer-use] apply failed:', error);
      }
    }

    // The diagnostics store is exposed for tests and for other client halves of this plugin: it is the
    // same object the panels use, so a test can assert "opening means one read, and nothing on a timer"
    // without re-implementing the state machine.
    return { apply, inject: ['slots'], diagnosticsStore: () => diagnosticsStoreFor() };
  },
});
