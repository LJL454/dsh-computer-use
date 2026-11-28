/**
 * The confirmation panel（方案 P0-4 的宿主 UI 一半，落在插件自己能提供的范围内）.
 *
 * The plugin cannot draw the host's dialog, but it can serve the page that dialog would be: the
 * level in force, which kinds it gates, the live approvals, and two buttons that call the same
 * `/computer-use/confirm` route the rest of the system uses. That keeps the approval path single —
 * the page is a view over the route, not a second way in.
 *
 * Rules the page follows:
 *
 *   * **loopback only** — the route refuses anything else, because an approval page reachable from
 *     the network would be a remote "allow input into this desktop" button;
 *   * The session key travels in the query. This page is not a trusted human-approval channel:
 *     a local program can call the route too. Action-bound approval still needs host integration.
 *   * **self-contained** — inline style and inline script only, with a CSP that permits exactly
 *     inline assets and same-origin API calls (`connect-src 'self'`), with framing disabled;
 *   * it says what it cannot do: the host's native card is still missing, and this page is only
 *     reachable if you open it.
 */

export const CONFIRM_PANEL_PATH = '/confirm-panel';

import { panelCopy, validatePanelPayload } from './confirm-ui-contract.mjs';

/** JSON for embedding in inline script: `<` and `>` escaped so a value can never close the tag. */
function scriptJson(value) {
  return JSON.stringify(value === undefined ? '' : value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * @param options.sessionKey - whose approvals this page shows.
 * @param options.level - `confirmPolicy` in force.
 * @param options.gated - the kinds the level gates (may be empty).
 * @param options.approvals - live approvals: `[{ kind, expiresAt }]`.
 * @param options.route - base route (`/computer-use`).
 * @returns an HTML document as a string.
 */
export function renderConfirmPanel({ sessionKey = '', level = 'off', gated = [], approvals = [], route = '/computer-use', now = Date.now() } = {}) {
  const kinds = ['read', 'write', 'destructive'];
  const rows = kinds.map((kind) => {
    const gatedHere = gated.includes(kind);
    const live = approvals.find((one) => one.kind === kind);
    const until = live === undefined ? '' : new Date(live.expiresAt).toLocaleTimeString();
    const secondsLeft = live === undefined ? 0 : Math.max(0, Math.round((live.expiresAt - now) / 1000));
    return `
      <tr>
        <td><code>${escapeHtml(kind)}</code></td>
        <td>${gatedHere ? 'gated by this level' : 'not gated'}</td>
        <td>${live === undefined ? '—' : `approved until ${escapeHtml(until)} (${secondsLeft}s)`}</td>
        <td>
          <button data-kind="${escapeHtml(kind)}" data-action="grant">Approve</button>
          <button data-kind="${escapeHtml(kind)}" data-action="revoke">Revoke</button>
        </td>
      </tr>`;
  }).join('');

  const levelNote = level === 'off'
    ? 'confirmPolicy is <code>off</code>: nothing is gated, so approving anything changes nothing until a level is set below.'
    : `confirmPolicy is <code>${escapeHtml(level)}</code>. A call of a gated kind is refused with <code>[CONFIRMATION_REQUIRED]</code> until approved below for this session, and the approval expires.`;

  // 等级下拉不是装饰：选项、后果句都来自 `confirm-ui-contract`，**上屏前还要过一遍校验**。
  // 校验不过就不渲染卡片——一张说不清后果的确认卡，比没有卡片更危险。
  const copy = panelCopy({
    level,
    pending: (Array.isArray(approvals) ? approvals : []).map((one) => ({ id: String(one.kind ?? ''), kind: String(one.kind ?? ''), expiresAt: one.expiresAt })),
    now,
  });
  const verdict = validatePanelPayload(copy);
  if (verdict.ok !== true) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>电脑操作 — panel refused</title></head>
<body><h1>电脑操作 — panel refused</h1>
<p>The confirmation card was not rendered: <code>${escapeHtml(verdict.code)}</code> — ${escapeHtml(verdict.reason)}</p>
<p class="note">A card that cannot state its consequence is not shown at all.</p></body></html>`;
  }
  const levelOptions = copy.options
    .map((one) => `<option value="${escapeHtml(one.value)}"${one.selected ? ' selected' : ''}>${escapeHtml(one.label)}</option>`)
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>电脑操作 — confirmations</title>
<style>
  body { font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 24px; color: #1d1d1f; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { margin: 8px 0; }
  table { border-collapse: collapse; margin: 12px 0; }
  th, td { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid #e5e5ea; }
  code { background: #f2f2f7; padding: 1px 4px; border-radius: 4px; }
  button { font: inherit; padding: 3px 10px; margin-right: 6px; border-radius: 6px; border: 1px solid #c7c7cc; background: #fff; cursor: pointer; }
  button:active { background: #f2f2f7; }
  .note { color: #6e6e73; }
  #out { white-space: pre-wrap; font-family: ui-monospace, Consolas, monospace; }
</style>
</head>
<body>
<h1>电脑操作 — confirmations</h1>
<p>Session <code>${escapeHtml(sessionKey || '(missing — open this page with ?sessionKey=…)')}</code></p>
<p>${levelNote}</p>
<p>
  <label for="level">confirm level</label>
  <select id="level">${levelOptions}</select>
  <button id="apply-level">Apply</button>
  <span class="note">${escapeHtml(copy.levelChangedVoidsTickets)}</span>
</p>
<p class="note" id="consequence">${escapeHtml(copy.consequence)}</p>
<p class="note">This page is the plugin's own view over <code>${escapeHtml(route)}/confirm</code>. The host's native confirmation card is not part of this plugin yet; nothing here is approved unless you press it, and every approval is session-scoped and expires.</p>
<table>
  <thead><tr><th>kind</th><th>gating</th><th>approval</th><th></th></tr></thead>
  <tbody>${rows}
  </tbody>
</table>
<p id="out" class="note"></p>
<script>
  const sessionKey = ${scriptJson(String(sessionKey ?? ''))};
  const output = document.getElementById('out');
  async function call(method, kind) {
    if (sessionKey === '') { output.textContent = 'no sessionKey in this URL'; return; }
    const response = await fetch(${scriptJson(`${route}/confirm`)}, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionKey, kind }),
    });
    const body = await response.text();
    output.textContent = method + ' ' + kind + ' -> ' + response.status + ' ' + body;
    if (response.ok) setTimeout(() => location.reload(), 400);
  }
  for (const button of document.querySelectorAll('button[data-kind]')) {
    button.addEventListener('click', () => call(button.dataset.action === 'grant' ? 'POST' : 'DELETE', button.dataset.kind));
  }
  const applyLevel = document.getElementById('apply-level');
  if (applyLevel !== null) {
    applyLevel.addEventListener('click', async () => {
      if (sessionKey === '') { output.textContent = 'no sessionKey in this URL'; return; }
      const wanted = document.getElementById('level').value;
      const response = await fetch(${scriptJson(`${route}/confirm-level`)}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionKey, level: wanted }),
      });
      const body = await response.text();
      output.textContent = 'level -> ' + response.status + ' ' + body;
      if (response.ok) setTimeout(() => location.reload(), 400);
    });
  }
</script>
</body>
</html>`;
}

/** Loopback-only guard shared by the panel route. */
export function isLoopbackRequest(req) {
  const address = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? '');
  if (!(address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1')) return false;
  if (req?.headers?.['sec-fetch-site'] === 'cross-site') return false;
  const origin = req?.headers?.origin;
  if (origin !== undefined) {
    try {
      const url = new URL(String(origin));
      if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
      if (url.host !== String(req?.headers?.host ?? '')) return false;
    } catch { return false; }
  }
  // This prevents network/CSRF access; it does not prove that a human approved an action.
  return true;
}
