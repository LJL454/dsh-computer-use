window.__ModuleLoader__.load({
  id: 'dsh-computer-use-ljl454',
  chunk: 'client.blessing-card.js',
  factory(require) {
    const reactModule = require('react');
    const React = reactModule?.createElement ? reactModule : reactModule?.default;
    const STYLE_ID = 'dsh-cu-blessing-card-style';
    const SVG_NS = 'http://www.w3.org/2000/svg';

    const CARD_CSS = `
.dsh-cu-blessing-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--dsh-b-backdrop, radial-gradient(circle at 50% 44%, rgba(220, 38, 38, 0.22), rgba(15, 18, 28, 0.74) 68%));
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  animation: dsh-cu-blessing-fade 240ms ease-out;
  transition: background 280ms ease;
}
@keyframes dsh-cu-blessing-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes dsh-cu-blessing-rise {
  from { opacity: 0; transform: translateY(14px) scale(0.975); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes dsh-cu-blessing-scene-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}
.dsh-cu-blessing-card {
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 20px;
  box-shadow:
    0 30px 84px rgba(6, 10, 22, 0.56),
    0 0 0 1px var(--dsh-b-border, rgba(255, 255, 255, 0.24));
  background: var(--dsh-b-surface-grad, var(--dsh-b-surface, #fffaf5));
  color: var(--dsh-b-text, #2b1613);
  max-height: calc(100vh - 48px);
  animation: dsh-cu-blessing-rise 280ms cubic-bezier(0.22, 1, 0.36, 1);
  transition: width 220ms ease, height 220ms ease, background 260ms ease, color 220ms ease;
  font-family: "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
}
.dsh-cu-blessing-backdrop[data-lightbox="true"] .dsh-cu-blessing-card {
  display: none;
}
/* Landscape: card width tracks exact artwork aspect ratio * available media height so 16:9 and 3:2 both fill edge-to-edge with zero bars and zero crop */
.dsh-cu-blessing-card[data-layout="landscape"] {
  width: min(
    840px,
    calc(100vw - 48px),
    calc(min(490px, 56vh) * var(--dsh-b-ratio, 1.5))
  );
}
/* Portrait: media box tracks exact artwork aspect ratio * card height so 4:5 fills edge-to-edge with zero bars and zero crop */
.dsh-cu-blessing-card[data-layout="portrait"] {
  display: flex;
  flex-direction: row;
  height: min(
    580px,
    calc(100vh - 48px),
    calc((100vw - 48px - 310px) / var(--dsh-b-ratio, 0.8))
  );
  width: auto;
  max-width: calc(100vw - 48px);
}
.dsh-cu-blessing-media {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(10, 12, 18, 0.16);
  overflow: hidden;
  flex-shrink: 0;
  cursor: zoom-in;
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-media {
  width: 100%;
  aspect-ratio: var(--dsh-b-ratio, 1.5);
  max-height: min(490px, 56vh);
  border-bottom: 1px solid var(--dsh-b-frame, rgba(196, 134, 62, 0.32));
}
.dsh-cu-blessing-card[data-layout="portrait"] .dsh-cu-blessing-media {
  height: 100%;
  width: auto;
  aspect-ratio: var(--dsh-b-ratio, 0.8);
  flex: 0 0 auto;
  border-right: 1px solid var(--dsh-b-frame, rgba(196, 134, 62, 0.32));
}
.dsh-cu-blessing-media img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  user-select: none;
  -webkit-user-drag: none;
  transition: opacity 220ms ease, transform 320ms cubic-bezier(0.22, 1, 0.36, 1);
}
.dsh-cu-blessing-media[data-switching="true"] img {
  opacity: 0.25;
  transform: scale(1.015);
}
.dsh-cu-blessing-media-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  z-index: 3;
  width: 36px;
  height: 36px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(15, 23, 42, 0.44);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: #ffffff;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.72;
  transition: opacity 160ms ease, background-color 160ms ease, transform 160ms ease;
}
.dsh-cu-blessing-media-nav:hover {
  opacity: 1;
  background: rgba(15, 23, 42, 0.74);
  transform: translateY(-50%) scale(1.06);
}
.dsh-cu-blessing-media-nav[data-dir="prev"] { left: 12px; }
.dsh-cu-blessing-media-nav[data-dir="next"] { right: 12px; }
.dsh-cu-blessing-zoom {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 3;
  height: 30px;
  padding: 0 10px;
  gap: 5px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.26);
  background: rgba(15, 23, 42, 0.48);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: rgba(255, 255, 255, 0.94);
  font-size: 11.5px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0.72;
  transition: opacity 160ms ease, background-color 160ms ease, transform 160ms ease;
}
.dsh-cu-blessing-media:hover .dsh-cu-blessing-zoom,
.dsh-cu-blessing-zoom:hover {
  opacity: 1;
}
.dsh-cu-blessing-zoom:hover {
  background: rgba(15, 23, 42, 0.76);
  transform: scale(1.03);
}
.dsh-cu-blessing-close-float {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 4;
  width: 32px;
  height: 32px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(15, 23, 42, 0.46);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: #ffffff;
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
  display: none;
  align-items: center;
  justify-content: center;
  transition: background-color 150ms ease, transform 150ms ease;
}
.dsh-cu-blessing-close-float:hover {
  background: rgba(15, 23, 42, 0.76);
  transform: scale(1.06);
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-close-float {
  display: flex;
}
.dsh-cu-blessing-content {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
  padding: 24px 28px 22px;
  overflow-y: auto;
  min-width: 0;
}
.dsh-cu-blessing-card[data-layout="portrait"] .dsh-cu-blessing-content {
  width: 356px;
  flex: 0 1 356px;
  padding: 28px 30px 26px;
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-content {
  padding: 20px 28px 20px;
}
.dsh-cu-blessing-frame {
  position: absolute;
  inset: 10px;
  border-radius: 12px;
  border: 1px solid var(--dsh-b-frame, rgba(196, 134, 62, 0.32));
  pointer-events: none;
  z-index: 0;
}
.dsh-cu-blessing-frame::before,
.dsh-cu-blessing-frame::after {
  content: '';
  position: absolute;
  width: 14px;
  height: 14px;
  border-color: var(--dsh-b-accent, #c8232c);
  border-style: solid;
  opacity: 0.45;
}
.dsh-cu-blessing-frame::before {
  top: -1px;
  left: -1px;
  border-width: 2px 0 0 2px;
  border-top-left-radius: 10px;
}
.dsh-cu-blessing-frame::after {
  right: -1px;
  bottom: -1px;
  border-width: 0 2px 2px 0;
  border-bottom-right-radius: 10px;
}
.dsh-cu-blessing-inner {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}
.dsh-cu-blessing-main {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-cu-blessing-card[data-layout="portrait"] .dsh-cu-blessing-main {
  flex: 1 1 auto;
}
.dsh-cu-blessing-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.dsh-cu-blessing-badge-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-cu-blessing-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 11px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.06em;
  background: var(--dsh-b-badge-bg, rgba(200, 35, 44, 0.10));
  color: var(--dsh-b-badge-text, #a81c24);
  border: 1px solid color-mix(in srgb, var(--dsh-b-accent, #c8232c) 18%, transparent);
}
.dsh-cu-blessing-badge::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--dsh-b-accent, #c8232c);
}
.dsh-cu-blessing-close-inline {
  width: 30px;
  height: 30px;
  border-radius: 999px;
  border: 1px solid var(--dsh-b-frame, rgba(196, 134, 62, 0.34));
  background: transparent;
  color: var(--dsh-b-muted, #7c5d54);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background-color 150ms ease, color 150ms ease, border-color 150ms ease, transform 150ms ease;
}
.dsh-cu-blessing-close-inline:hover {
  background: var(--dsh-b-badge-bg, rgba(200, 35, 44, 0.10));
  border-color: var(--dsh-b-accent, #c8232c);
  color: var(--dsh-b-accent, #c8232c);
  transform: scale(1.05);
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-close-inline {
  display: none;
}
.dsh-cu-blessing-prose {
  display: flex;
  flex-direction: column;
  gap: 12px;
  animation: dsh-cu-blessing-scene-in 240ms ease-out;
}
.dsh-cu-blessing-card[data-layout="portrait"] .dsh-cu-blessing-prose {
  margin: auto 0;
  padding: 4px 0;
  gap: 14px;
}
.dsh-cu-blessing-title-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-cu-blessing-title {
  margin: 0;
  font-size: 25px;
  font-weight: 700;
  letter-spacing: 0.08em;
  line-height: 1.28;
  color: var(--dsh-b-text, #2b1613);
  font-family: "Noto Serif SC", "Source Han Serif SC", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-title {
  font-size: 23px;
}
.dsh-cu-blessing-ornament {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-cu-blessing-ornament-line {
  width: 44px;
  height: 1.5px;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--dsh-b-accent, #c8232c), transparent);
  opacity: 0.68;
}
.dsh-cu-blessing-ornament-diamond {
  width: 5px;
  height: 5px;
  transform: rotate(45deg);
  background: var(--dsh-b-accent, #c8232c);
  opacity: 0.58;
}
.dsh-cu-blessing-couplet {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 14px;
  border-left: 2.5px solid var(--dsh-b-accent, #c8232c);
  border-radius: 0 10px 10px 0;
  background: color-mix(in srgb, var(--dsh-b-accent, #c8232c) 6%, transparent);
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-couplet {
  flex-direction: row;
  flex-wrap: wrap;
  gap: 0 12px;
  padding: 8px 14px;
}
.dsh-cu-blessing-couplet-line {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 1.82;
  letter-spacing: 0.06em;
  color: var(--dsh-b-text, #2b1613);
  font-family: "Noto Serif SC", "Source Han Serif SC", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
}
.dsh-cu-blessing-card[data-layout="landscape"] .dsh-cu-blessing-couplet-line {
  font-size: 15.5px;
  line-height: 1.68;
}
.dsh-cu-blessing-body {
  margin: 0;
  font-size: 14px;
  line-height: 1.82;
  color: var(--dsh-b-text, #2b1613);
  opacity: 0.86;
  text-wrap: pretty;
}
.dsh-cu-blessing-side {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: 100%;
}
.dsh-cu-blessing-tabs {
  display: flex;
  gap: 7px;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 2px 2px 6px;
  width: 100%;
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--dsh-b-accent, #c8232c) 35%, transparent) transparent;
}
.dsh-cu-blessing-tabs::-webkit-scrollbar {
  height: 4px;
}
.dsh-cu-blessing-tabs::-webkit-scrollbar-track {
  background: transparent;
}
.dsh-cu-blessing-tabs::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsh-b-accent, #c8232c) 32%, transparent);
}
.dsh-cu-blessing-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px 3px 4px;
  border-radius: 10px;
  border: 1px solid var(--dsh-b-frame, rgba(148, 163, 184, 0.32));
  background: color-mix(in srgb, var(--dsh-b-surface, #fffaf5) 70%, transparent);
  color: var(--dsh-b-muted, #64748b);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 150ms ease, color 150ms ease, border-color 150ms ease, transform 150ms ease, box-shadow 150ms ease;
}
.dsh-cu-blessing-tab:hover {
  color: var(--dsh-b-text, #1e293b);
  border-color: var(--dsh-b-accent, #c8232c);
  transform: translateY(-1px);
}
.dsh-cu-blessing-tab[aria-pressed="true"] {
  background: var(--dsh-b-badge-bg, rgba(200, 35, 44, 0.12));
  color: var(--dsh-b-badge-text, #a81c24);
  border-color: var(--dsh-b-accent, #c8232c);
  font-weight: 600;
  box-shadow: 0 3px 10px color-mix(in srgb, var(--dsh-b-accent, #c8232c) 18%, transparent);
}
.dsh-cu-blessing-tab-thumb {
  width: 24px;
  height: 19px;
  border-radius: 5px;
  object-fit: cover;
  object-position: center 22%;
  flex-shrink: 0;
  background: rgba(15, 23, 42, 0.12);
}
.dsh-cu-blessing-missed-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #f59e0b;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.28);
  flex-shrink: 0;
}
.dsh-cu-blessing-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-cu-blessing-foot-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
/* Clean refined "< 2 / 2 >" pager */
.dsh-cu-blessing-pager {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  user-select: none;
}
.dsh-cu-blessing-pager-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--dsh-b-muted, #7c5d54);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background-color 140ms ease, color 140ms ease, transform 140ms ease;
}
.dsh-cu-blessing-pager-btn:hover {
  background: var(--dsh-b-badge-bg, rgba(200, 35, 44, 0.10));
  color: var(--dsh-b-text, #2b1613);
}
.dsh-cu-blessing-pager-btn:active {
  transform: scale(0.92);
}
.dsh-cu-blessing-pager-count {
  min-width: 44px;
  text-align: center;
  font-family: Georgia, "Times New Roman", "Noto Serif SC", serif;
  font-size: 15px;
  letter-spacing: 0.08em;
  color: var(--dsh-b-muted, #7c5d54);
  font-variant-numeric: tabular-nums;
}
.dsh-cu-blessing-hint {
  font-size: 12px;
  color: var(--dsh-b-muted, #7c5d54);
}
.dsh-cu-blessing-missed-hint {
  font-size: 11.5px;
  color: #b45309;
  font-weight: 500;
}
.dsh-cu-blessing-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 22px;
  border: none;
  border-radius: 999px;
  background: var(--dsh-b-btn-bg, linear-gradient(135deg, #d92d20, #b41d1d));
  color: var(--dsh-b-btn-text, #fffbeb);
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.05em;
  cursor: pointer;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.28),
    0 8px 22px var(--dsh-b-btn-shadow, rgba(185, 28, 28, 0.34));
  transition: transform 150ms ease, filter 150ms ease, box-shadow 150ms ease;
}
.dsh-cu-blessing-cta:hover {
  transform: translateY(-1px);
  filter: brightness(1.06);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.34),
    0 12px 26px var(--dsh-b-btn-shadow, rgba(185, 28, 28, 0.42));
}
.dsh-cu-blessing-cta:active {
  transform: translateY(0) scale(0.98);
}

/* Pure artwork lightbox mode */
.dsh-cu-blessing-lightbox {
  display: none;
  position: relative;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 48px);
  animation: dsh-cu-blessing-rise 220ms ease-out;
}
.dsh-cu-blessing-backdrop[data-lightbox="true"] .dsh-cu-blessing-lightbox {
  display: flex;
}
.dsh-cu-blessing-lightbox-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
}
.dsh-cu-blessing-lightbox img {
  display: block;
  max-width: calc(100vw - 88px);
  max-height: calc(100vh - 112px);
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: 14px;
  box-shadow: 0 32px 96px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.16);
  cursor: zoom-out;
  user-select: none;
  -webkit-user-drag: none;
}
.dsh-cu-blessing-lightbox-bar {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 6px 14px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.68);
  border: 1px solid rgba(255, 255, 255, 0.18);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: rgba(255, 255, 255, 0.92);
  font-size: 12px;
}
.dsh-cu-blessing-lightbox-back {
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
  font-size: 11.5px;
  cursor: pointer;
}
.dsh-cu-blessing-lightbox-back:hover {
  background: rgba(255, 255, 255, 0.24);
}

@media (max-width: 760px) {
  .dsh-cu-blessing-card[data-layout="portrait"] {
    width: min(500px, calc(100vw - 32px));
    height: auto;
    display: flex;
    flex-direction: column;
  }
  .dsh-cu-blessing-card[data-layout="portrait"] .dsh-cu-blessing-media {
    width: 100%;
    height: auto;
    max-height: 50vh;
    border-right: none;
    border-bottom: 1px solid var(--dsh-b-frame, rgba(196, 134, 62, 0.32));
  }
  .dsh-cu-blessing-card[data-layout="portrait"] .dsh-cu-blessing-content {
    width: 100%;
    flex: 1 1 auto;
  }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-cu-blessing-backdrop,
  .dsh-cu-blessing-card,
  .dsh-cu-blessing-prose,
  .dsh-cu-blessing-lightbox,
  .dsh-cu-blessing-media img,
  .dsh-cu-blessing-tab,
  .dsh-cu-blessing-cta {
    animation: none !important;
    transition: none !important;
  }
}
`;

    /**
     * Split traditional "couplet；blessing wish" copy into structured couplet lines + wish body.
     * Falls back cleanly to a plain single wish paragraph if no semicolon is present.
     */
    function splitBlessingBody(body) {
      const text = String(body ?? '').trim();
      if (!text) return { coupletLines: [], wish: '' };
      const splitIdx = text.search(/[；;]/);
      if (splitIdx <= 0 || splitIdx >= text.length - 1) {
        return { coupletLines: [], wish: text };
      }
      const coupletRaw = text.slice(0, splitIdx).trim();
      const wish = text.slice(splitIdx + 1).trim();
      const rawParts = coupletRaw.split(/[，,]/).map(part => part.trim()).filter(Boolean);
      const coupletLines = rawParts.length === 2
        ? [`${rawParts[0]}，`, /[。！？!?]$/.test(rawParts[1]) ? rawParts[1] : `${rawParts[1]}。`]
        : [/[。！？!?]$/.test(coupletRaw) ? coupletRaw : `${coupletRaw}。`];
      return { coupletLines, wish };
    }

    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head) return;
      const existing = document.getElementById(STYLE_ID);
      if (existing) {
        existing.textContent = CARD_CSS;
        return;
      }
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CARD_CSS;
      document.head.appendChild(style);
    }

    function applyThemeVars(backdrop, card, theme) {
      if (!theme) return;
      if (backdrop && theme.backdropGlow) {
        backdrop.style.setProperty('--dsh-b-backdrop', theme.backdropGlow);
      }
      if (!card) return;
      const pairs = [
        ['--dsh-b-accent', theme.accent],
        ['--dsh-b-badge-bg', theme.badgeBg],
        ['--dsh-b-badge-text', theme.badgeText],
        ['--dsh-b-surface', theme.surface],
        ['--dsh-b-surface-grad', theme.surfaceGradient || theme.surface],
        ['--dsh-b-frame', theme.frame || theme.border],
        ['--dsh-b-text', theme.text],
        ['--dsh-b-muted', theme.muted],
        ['--dsh-b-border', theme.border],
        ['--dsh-b-btn-bg', theme.buttonBg],
        ['--dsh-b-btn-text', theme.buttonText],
        ['--dsh-b-btn-shadow', theme.buttonShadow || 'rgba(15, 23, 42, 0.25)'],
      ];
      for (const [key, value] of pairs) {
        if (value) card.style.setProperty(key, value);
      }
    }

    function makeChevronSvg(direction, size = 18) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      svg.setAttribute('viewBox', '0 0 20 20');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', direction === 'prev' ? 'M12.5 4.5L7 10l5.5 5.5' : 'M7.5 4.5L13 10l-5.5 5.5');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      return svg;
    }

    function makeExpandSvg() {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('width', '13');
      svg.setAttribute('height', '13');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', 'M10 2h4v4M14 2l-4.5 4.5M6 14H2v-4M2 14l4.5-4.5');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.6');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      return svg;
    }

    /**
     * Mount a zero-crop full-bleed collector postcard modal directly on document.body.
     * Supports pure-artwork lightbox view and returns a disposer `{ close() }`.
     */
    function mountBlessingOverlay(payload, { onSeen = () => {}, onClose = () => {} } = {}) {
      if (typeof document === 'undefined' || !document.body) return { close() {} };
      const scenes = Array.isArray(payload?.scenes) ? payload.scenes : [];
      if (scenes.length === 0) return { close() {} };
      ensureStyle();

      const isPurePreview = payload.preview === true;

      let index = Math.max(0, scenes.findIndex(scene =>
        (payload.activeArtId && scene.artId === payload.activeArtId) || scene.id === payload.activeSceneId));
      const viewedKeys = new Set();
      const seenLocal = new Set(scenes.filter(scene => scene.seen).map(scene => scene.artId));
      const preloaded = new Set();
      let closed = false;
      let lightbox = false;
      let switchTimer = null;

      const backdrop = document.createElement('div');
      backdrop.className = 'dsh-cu-blessing-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('data-lightbox', 'false');

      const card = document.createElement('div');
      card.className = 'dsh-cu-blessing-card';

      const media = document.createElement('div');
      media.className = 'dsh-cu-blessing-media';
      const img = document.createElement('img');
      img.decoding = 'async';
      media.appendChild(img);

      const closeFloat = document.createElement('button');
      closeFloat.type = 'button';
      closeFloat.className = 'dsh-cu-blessing-close-float';
      closeFloat.setAttribute('aria-label', '关闭祝福贺卡');
      closeFloat.textContent = '×';
      media.appendChild(closeFloat);

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'dsh-cu-blessing-media-nav';
      prevBtn.setAttribute('data-dir', 'prev');
      prevBtn.setAttribute('aria-label', '上一张插画');
      prevBtn.appendChild(makeChevronSvg('prev'));

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'dsh-cu-blessing-media-nav';
      nextBtn.setAttribute('data-dir', 'next');
      nextBtn.setAttribute('aria-label', '下一张插画');
      nextBtn.appendChild(makeChevronSvg('next'));

      if (scenes.length > 1) {
        media.append(prevBtn, nextBtn);
      }

      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'dsh-cu-blessing-zoom';
      zoomBtn.setAttribute('aria-label', '纯净赏画');
      zoomBtn.append(makeExpandSvg(), document.createTextNode('赏画'));
      media.appendChild(zoomBtn);

      const content = document.createElement('div');
      content.className = 'dsh-cu-blessing-content';
      const frame = document.createElement('div');
      frame.className = 'dsh-cu-blessing-frame';
      frame.setAttribute('aria-hidden', 'true');

      const inner = document.createElement('div');
      inner.className = 'dsh-cu-blessing-inner';

      const mainCol = document.createElement('div');
      mainCol.className = 'dsh-cu-blessing-main';

      const topbar = document.createElement('div');
      topbar.className = 'dsh-cu-blessing-topbar';
      const badgeGroup = document.createElement('div');
      badgeGroup.className = 'dsh-cu-blessing-badge-group';
      const badge = document.createElement('span');
      badge.className = 'dsh-cu-blessing-badge';
      badgeGroup.appendChild(badge);
      const closeInline = document.createElement('button');
      closeInline.type = 'button';
      closeInline.className = 'dsh-cu-blessing-close-inline';
      closeInline.setAttribute('aria-label', '关闭祝福贺卡');
      closeInline.textContent = '×';
      topbar.append(badgeGroup, closeInline);

      const prose = document.createElement('div');
      prose.className = 'dsh-cu-blessing-prose';

      const titleRow = document.createElement('div');
      titleRow.className = 'dsh-cu-blessing-title-row';
      const title = document.createElement('h2');
      title.className = 'dsh-cu-blessing-title';
      titleRow.appendChild(title);

      const ornament = document.createElement('div');
      ornament.className = 'dsh-cu-blessing-ornament';
      ornament.setAttribute('aria-hidden', 'true');
      const ornamentDiamond = document.createElement('span');
      ornamentDiamond.className = 'dsh-cu-blessing-ornament-diamond';
      const ornamentLine = document.createElement('span');
      ornamentLine.className = 'dsh-cu-blessing-ornament-line';
      ornament.append(ornamentDiamond, ornamentLine);

      const coupletBox = document.createElement('div');
      coupletBox.className = 'dsh-cu-blessing-couplet';

      const body = document.createElement('p');
      body.className = 'dsh-cu-blessing-body';

      prose.append(titleRow, ornament, coupletBox, body);
      mainCol.append(topbar, prose);

      const sideCol = document.createElement('div');
      sideCol.className = 'dsh-cu-blessing-side';

      const tabsWrap = document.createElement('div');
      tabsWrap.className = 'dsh-cu-blessing-tabs';

      const foot = document.createElement('div');
      foot.className = 'dsh-cu-blessing-foot';
      const footLeft = document.createElement('div');
      footLeft.className = 'dsh-cu-blessing-foot-left';

      const pager = document.createElement('div');
      pager.className = 'dsh-cu-blessing-pager';
      pager.setAttribute('role', 'group');
      pager.setAttribute('aria-label', '切换插画');
      const pagerPrev = document.createElement('button');
      pagerPrev.type = 'button';
      pagerPrev.className = 'dsh-cu-blessing-pager-btn';
      pagerPrev.setAttribute('data-dir', 'prev');
      pagerPrev.setAttribute('aria-label', '上一张');
      pagerPrev.appendChild(makeChevronSvg('prev', 15));
      const pagerCount = document.createElement('span');
      pagerCount.className = 'dsh-cu-blessing-pager-count';
      const pagerNext = document.createElement('button');
      pagerNext.type = 'button';
      pagerNext.className = 'dsh-cu-blessing-pager-btn';
      pagerNext.setAttribute('data-dir', 'next');
      pagerNext.setAttribute('aria-label', '下一张');
      pagerNext.appendChild(makeChevronSvg('next', 15));
      pager.append(pagerPrev, pagerCount, pagerNext);

      const hint = document.createElement('span');
      hint.className = 'dsh-cu-blessing-hint';

      const missedHint = document.createElement('span');
      missedHint.className = 'dsh-cu-blessing-missed-hint';

      if (scenes.length > 1) {
        footLeft.append(pager, missedHint);
      } else {
        footLeft.appendChild(hint);
      }

      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'dsh-cu-blessing-cta';
      cta.textContent = isPurePreview ? '关闭预览' : '✦ 收下祝福';
      foot.append(footLeft, cta);

      if (scenes.length > 1) sideCol.appendChild(tabsWrap);
      sideCol.appendChild(foot);

      inner.append(mainCol, sideCol);
      content.append(frame, inner);
      card.append(media, content);

      // Pure artwork lightbox DOM
      const lightboxWrap = document.createElement('div');
      lightboxWrap.className = 'dsh-cu-blessing-lightbox';
      const lightboxStage = document.createElement('div');
      lightboxStage.className = 'dsh-cu-blessing-lightbox-stage';
      const lightboxImg = document.createElement('img');
      lightboxImg.decoding = 'async';
      lightboxStage.appendChild(lightboxImg);

      const lbPrev = document.createElement('button');
      lbPrev.type = 'button';
      lbPrev.className = 'dsh-cu-blessing-media-nav';
      lbPrev.setAttribute('data-dir', 'prev');
      lbPrev.setAttribute('aria-label', '上一张插画');
      lbPrev.appendChild(makeChevronSvg('prev'));

      const lbNext = document.createElement('button');
      lbNext.type = 'button';
      lbNext.className = 'dsh-cu-blessing-media-nav';
      lbNext.setAttribute('data-dir', 'next');
      lbNext.setAttribute('aria-label', '下一张插画');
      lbNext.appendChild(makeChevronSvg('next'));

      if (scenes.length > 1) lightboxStage.append(lbPrev, lbNext);

      const lightboxBar = document.createElement('div');
      lightboxBar.className = 'dsh-cu-blessing-lightbox-bar';
      const lightboxCaption = document.createElement('span');
      const lightboxBack = document.createElement('button');
      lightboxBack.type = 'button';
      lightboxBack.className = 'dsh-cu-blessing-lightbox-back';
      lightboxBack.textContent = '返回贺卡';
      lightboxBar.append(lightboxCaption, lightboxBack);

      lightboxWrap.append(lightboxStage, lightboxBar);
      backdrop.append(card, lightboxWrap);

      function preloadAdjacent(center) {
        if (typeof Image === 'undefined' || scenes.length <= 1) return;
        for (const offset of [-1, 1]) {
          const neighbor = scenes[(center + offset + scenes.length) % scenes.length];
          if (neighbor?.artUrl && !preloaded.has(neighbor.artUrl)) {
            preloaded.add(neighbor.artUrl);
            const loader = new Image();
            loader.src = neighbor.artUrl;
          }
        }
      }

      function setLightbox(next) {
        lightbox = Boolean(next);
        backdrop.setAttribute('data-lightbox', String(lightbox));
      }

      function recordCurrent(celebrate = false) {
        const scene = scenes[index];
        if (!scene) return;
        seenLocal.add(scene.artId);
        if (scene.fullKey) viewedKeys.add(scene.fullKey);
        if (!isPurePreview && (viewedKeys.size > 0 || celebrate)) {
          onSeen({
            keys: [...viewedKeys],
            festivalKey: payload.festivalKey || '',
            celebrate,
            artId: scene.artId,
            preview: false,
          });
        }
      }

      function centerTab(btn) {
        if (!btn || !tabsWrap) return;
        const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn => setTimeout(fn, 0));
        schedule(() => {
          const target = btn.offsetLeft - (tabsWrap.clientWidth - btn.offsetWidth) / 2;
          const clamped = Math.max(0, Math.min(target, Math.max(0, tabsWrap.scrollWidth - tabsWrap.clientWidth)));
          if (typeof tabsWrap.scrollTo === 'function') {
            tabsWrap.scrollTo({ left: clamped, behavior: 'smooth' });
          } else {
            tabsWrap.scrollLeft = clamped;
          }
        });
      }

      function renderScene(animate = false) {
        const scene = scenes[index];
        if (!scene) return;
        seenLocal.add(scene.artId);
        if (scene.fullKey) viewedKeys.add(scene.fullKey);

        const layout = scene.orientation === 'portrait' ? 'portrait' : 'landscape';
        const ratio = (scene.width > 0 && scene.height > 0)
          ? (scene.width / scene.height)
          : (layout === 'portrait' ? 0.8 : 1.5);
        card.setAttribute('data-layout', layout);
        card.style.setProperty('--dsh-b-ratio', String(ratio));
        backdrop.setAttribute('aria-label', `${scene.badge} ${scene.title}`);
        applyThemeVars(backdrop, card, scene.theme);

        if (animate) {
          clearTimeout(switchTimer);
          media.setAttribute('data-switching', 'true');
          prose.style.animation = 'none';
          void prose.offsetWidth;
          prose.style.animation = '';
        }
        img.src = scene.artUrl;
        img.alt = `${scene.badge} - ${scene.title}`;
        lightboxImg.src = scene.artUrl;
        lightboxImg.alt = `${scene.badge} - ${scene.title}`;
        if (animate) {
          switchTimer = setTimeout(() => media.removeAttribute('data-switching'), 80);
        }

        badge.textContent = scene.badge;
        title.textContent = scene.title;

        const { coupletLines, wish } = splitBlessingBody(scene.body);
        coupletBox.replaceChildren();
        if (coupletLines.length > 0) {
          coupletBox.style.display = 'flex';
          for (const line of coupletLines) {
            const p = document.createElement('p');
            p.className = 'dsh-cu-blessing-couplet-line';
            p.textContent = line;
            coupletBox.appendChild(p);
          }
        } else {
          coupletBox.style.display = 'none';
        }
        body.textContent = wish;

        const captionPrefix = scene.festivalName ? `${scene.festivalName} · ` : '';
        lightboxCaption.textContent = scenes.length > 1
          ? `${captionPrefix}${scene.title}（${index + 1} / ${scenes.length}）`
          : `${captionPrefix}${scene.title}`;

        if (scenes.length > 1) {
          const prevScroll = tabsWrap.scrollLeft;
          tabsWrap.replaceChildren();
          let activeTabBtn = null;
          for (let i = 0; i < scenes.length; i += 1) {
            const item = scenes[i];
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'dsh-cu-blessing-tab';
            btn.setAttribute('aria-pressed', String(i === index));
            if (item.artUrl) {
              const thumb = document.createElement('img');
              thumb.className = 'dsh-cu-blessing-tab-thumb';
              thumb.src = item.artUrl;
              thumb.alt = '';
              thumb.setAttribute('aria-hidden', 'true');
              btn.appendChild(thumb);
            }
            const isMissed = item.status === 'missed' && !seenLocal.has(item.artId);
            if (isMissed) {
              const dot = document.createElement('span');
              dot.className = 'dsh-cu-blessing-missed-dot';
              dot.setAttribute('aria-hidden', 'true');
              btn.appendChild(dot);
            }
            btn.appendChild(document.createTextNode(isMissed ? `${item.tabLabel}·补看` : item.tabLabel));
            btn.addEventListener('click', () => switchTo(i));
            tabsWrap.appendChild(btn);
            if (i === index) activeTabBtn = btn;
          }
          tabsWrap.scrollLeft = prevScroll;
          centerTab(activeTabBtn);
        }

        if (scenes.length > 1) {
          pagerCount.textContent = `${index + 1} / ${scenes.length}`;
          const remainingMissed = scenes.filter(item => item.status === 'missed' && !seenLocal.has(item.artId));
          missedHint.textContent = remainingMissed.length > 0 ? `有 ${remainingMissed.length} 张可补看` : '';
          missedHint.style.display = remainingMissed.length > 0 ? 'inline' : 'none';
        } else {
          hint.textContent = payload.festival?.name || scene.festivalName || '';
        }

        preloadAdjacent(index);
      }

      function switchTo(nextIndex) {
        const normalized = (nextIndex + scenes.length) % scenes.length;
        if (normalized === index) return;
        index = normalized;
        renderScene(true);
        recordCurrent(false);
      }

      function close(celebrate = false) {
        if (closed) return;
        closed = true;
        clearTimeout(switchTimer);
        document.removeEventListener('keydown', onKeyDown);
        recordCurrent(celebrate);
        backdrop.remove();
        onClose({ celebrated: celebrate, index, artId: scenes[index]?.artId ?? '' });
      }

      function onKeyDown(event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          if (lightbox) setLightbox(false);
          else close(false);
        } else if (scenes.length > 1 && event.key === 'ArrowRight') {
          switchTo(index + 1);
        } else if (scenes.length > 1 && event.key === 'ArrowLeft') {
          switchTo(index - 1);
        }
      }

      tabsWrap.addEventListener('wheel', event => {
        if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
          event.preventDefault();
          tabsWrap.scrollLeft += event.deltaY;
        }
      }, { passive: false });

      img.addEventListener('load', () => media.removeAttribute('data-switching'));
      media.addEventListener('click', event => {
        if (event.target === img || event.target === media) setLightbox(true);
      });
      zoomBtn.addEventListener('click', event => {
        event.stopPropagation();
        setLightbox(true);
      });
      prevBtn.addEventListener('click', event => {
        event.stopPropagation();
        switchTo(index - 1);
      });
      nextBtn.addEventListener('click', event => {
        event.stopPropagation();
        switchTo(index + 1);
      });
      pagerPrev.addEventListener('click', () => switchTo(index - 1));
      pagerNext.addEventListener('click', () => switchTo(index + 1));
      lbPrev.addEventListener('click', event => {
        event.stopPropagation();
        switchTo(index - 1);
      });
      lbNext.addEventListener('click', event => {
        event.stopPropagation();
        switchTo(index + 1);
      });
      lightboxImg.addEventListener('click', () => setLightbox(false));
      lightboxBack.addEventListener('click', () => setLightbox(false));

      backdrop.addEventListener('click', event => {
        if (event.target === backdrop) {
          if (lightbox) setLightbox(false);
          else close(false);
        }
      });
      closeFloat.addEventListener('click', event => {
        event.stopPropagation();
        close(false);
      });
      closeInline.addEventListener('click', () => close(false));
      cta.addEventListener('click', () => close(!isPurePreview));
      document.addEventListener('keydown', onKeyDown);

      renderScene(false);
      document.body.appendChild(backdrop);
      return { close: () => close(false) };
    }

    /** Pure React rendering helper (useful for unit tests and embedded previews). */
    function BlessingCard({ payload, initialIndex = 0 }) {
      const h = React.createElement;
      const scenes = Array.isArray(payload?.scenes) ? payload.scenes : [];
      const [index, setIndex] = React.useState(initialIndex);
      const scene = scenes[index] || scenes[0];
      if (!scene) return null;
      const layout = scene.orientation === 'portrait' ? 'portrait' : 'landscape';
      const ratio = (scene.width > 0 && scene.height > 0)
        ? (scene.width / scene.height)
        : (layout === 'portrait' ? 0.8 : 1.5);
      const { coupletLines, wish } = splitBlessingBody(scene.body);
      return h('div', {
        className: 'dsh-cu-blessing-card',
        'data-layout': layout,
        role: 'dialog',
        'aria-modal': 'true',
        style: { '--dsh-b-ratio': String(ratio) },
      },
      h('div', { className: 'dsh-cu-blessing-media' },
        h('img', { src: scene.artUrl, alt: `${scene.badge} - ${scene.title}` })),
      h('div', { className: 'dsh-cu-blessing-content' },
        h('div', { className: 'dsh-cu-blessing-title-row' },
          h('span', { className: 'dsh-cu-blessing-badge' }, scene.badge),
          h('h2', { className: 'dsh-cu-blessing-title' }, scene.title)),
        coupletLines.length > 0
          ? h('div', { className: 'dsh-cu-blessing-couplet' },
            ...coupletLines.map((line, i) => h('p', { key: i, className: 'dsh-cu-blessing-couplet-line' }, line)))
          : null,
        h('p', { className: 'dsh-cu-blessing-body' }, wish),
        scenes.length > 1 ? h('div', { className: 'dsh-cu-blessing-tabs' },
          ...scenes.map((item, i) => h('button', {
            type: 'button',
            key: item.artId,
            className: 'dsh-cu-blessing-tab',
            'aria-pressed': String(i === index),
            onClick: () => setIndex(i),
          },
          item.artUrl ? h('img', { className: 'dsh-cu-blessing-tab-thumb', src: item.artUrl, alt: '' }) : null,
          item.status === 'missed' ? `${item.tabLabel}·补看` : item.tabLabel))) : null,
        scenes.length > 1 ? h('div', { className: 'dsh-cu-blessing-pager', role: 'group', 'aria-label': '切换插画' },
          h('button', { type: 'button', className: 'dsh-cu-blessing-pager-btn', 'data-dir': 'prev',
            onClick: () => setIndex((index - 1 + scenes.length) % scenes.length) }, '‹'),
          h('span', { className: 'dsh-cu-blessing-pager-count' }, `${index + 1} / ${scenes.length}`),
          h('button', { type: 'button', className: 'dsh-cu-blessing-pager-btn', 'data-dir': 'next',
            onClick: () => setIndex((index + 1) % scenes.length) }, '›')) : null));
    }

    return { mountBlessingOverlay, BlessingCard, splitBlessingBody };
  },
});
