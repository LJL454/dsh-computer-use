/**
 * What the confirmation card must contain and must say（方案 P0-4 的界面契约）.
 *
 * The rules already exist in `confirm-levels`; this file is about the card that lets a person apply
 * them, and it exists because interface text is where these systems quietly lie:
 *
 *   * **the consequence is stated in the card**, not implied by a dropdown — "allows writes until
 *     12:04:31" or "changing the level voids 2 tickets";
 *   * **four options are always all present**, so a person can see that a stricter level exists even
 *     while it is not the one in force;
 *   * **strings only** — no markup reaches the renderer, because a title that came from a window name
 *     is untrusted text (the panel test already caught one real `</script>` once);
 *   * **a voided ticket is shown as voided**, and a refusal names the level — silence about either is
 *     how a person ends up believing a click was approved.
 */
export const PANEL_ELEMENTS = [
  { id: 'title', required: true, note: 'what this card is about (the tool and the target)' },
  { id: 'level-select', required: true, note: 'all four levels, current one selected' },
  { id: 'ticket-list', required: false, note: 'outstanding tickets with a countdown each' },
  { id: 'approve', required: true, payloadBacked: false, note: 'grants one ticket for one kind (a control the host renders)' },
  { id: 'deny', required: true, payloadBacked: false, note: 'refuses; refusal names the level (a control the host renders)' },
  { id: 'revoke-all', required: true, payloadBacked: false, note: 'voids every outstanding ticket (a control the host renders)' },
  { id: 'consequence', required: true, note: 'one sentence: what approving allows, until when' },
];

export const UI_CODES = [
  'UI_OK',
  'UI_FIELD_MISSING',
  'UI_LEVEL_MISSING',
  'UI_MARKUP_IN_TEXT',
  'UI_CONSEQUENCE_UNCLEAR',
  'UI_COUNTDOWN_INVALID',
];

const LEVELS = ['off', 'destructive', 'writes', 'all'];

const LEVEL_LABEL = {
  off: 'off — nothing needs approval',
  destructive: 'destructive — only destructive calls ask',
  writes: 'writes — every write asks, destructive included',
  all: 'all — reads, writes and destructive calls all ask',
};

/** The four options, with the one in force marked. All of them are always offered. */
export function describeLevelOptions(current = 'off') {
  const chosen = LEVELS.includes(String(current)) ? String(current) : 'off';
  return LEVELS.map((level) => ({ value: level, label: LEVEL_LABEL[level], selected: level === chosen }));
}

/**
 * The sentences the card shows. Kept here so the words can be held still by a test.
 *
 * @param pending - outstanding tickets; `expiresAt` is an epoch millisecond (shown as a clock time).
 */
export function panelCopy({ level = 'off', pending = [], refused = null, now = 0 } = {}) {
  const options = describeLevelOptions(level);
  const active = options.find((one) => one.selected);
  const tickets = (Array.isArray(pending) ? pending : [])
    .filter((one) => one !== null && typeof one === 'object')
    .map((one) => ({
      id: String(one.id ?? ''),
      kind: String(one.kind ?? ''),
      secondsLeft: Number.isFinite(Number(one.expiresAt)) ? Math.max(0, Math.ceil((Number(one.expiresAt) - Number(now)) / 1_000)) : null,
    }));
  const consequence = refused !== null && typeof refused === 'object' && refused.code !== undefined
    ? `refused: ${String(refused.code)} — the level in force is "${String(refused.level ?? level)}"`
    : tickets.length === 0
      ? `nothing is approved right now; level "${String(level)}" means ${String(active?.label ?? '').split('— ')[1] ?? 'no approval needed'}`
      : `approved: ${tickets.map((one) => `${one.kind} until ${one.secondsLeft === null ? 'an unknown time' : `${one.secondsLeft}s`}`).join(', ')}`;
  return {
    title: String(refused?.title ?? 'confirm this desktop write'),
    level: String(level),
    options,
    tickets,
    consequence,
    levelChangedVoidsTickets: 'changing the level voids every outstanding ticket, because they were granted under the old one',
  };
}

/**
 * Validate a payload before it is rendered.
 *
 * @param payload - the object `panelCopy` produced.
 * @returns `{ok, code, reason}` — a marketing-sounding but vague consequence is a refusal, not a pass.
 */
export function validatePanelPayload(payload = {}) {
  if (payload === null || typeof payload !== 'object') {
    return { ok: false, code: 'UI_FIELD_MISSING', reason: 'there is no payload to render' };
  }
  for (const element of PANEL_ELEMENTS) {
    if (element.required !== true) continue;
    // 按钮由宿主渲染，不是 payload 的字段；缺它们不是"卡片没说清"，而是宿主没画。
    if (element.payloadBacked === false) continue;
    if (payload[element.id] === undefined || payload[element.id] === null || payload[element.id] === '') {
      // level-select 由 options 顶上，consequence 由同名字段顶上；两者缺一都算缺
      const alias = element.id === 'level-select' ? payload.options : undefined;
      if (alias === undefined) {
        return { ok: false, code: 'UI_FIELD_MISSING', reason: `the card has no "${element.id}" (${element.note})` };
      }
    }
  }
  const options = payload.options;
  if (!Array.isArray(options)) return { ok: false, code: 'UI_FIELD_MISSING', reason: 'the card has no level options' };
  const values = options.map((one) => String(one?.value ?? ''));
  if (values.length !== LEVELS.length || !LEVELS.every((level) => values.includes(level))) {
    return { ok: false, code: 'UI_LEVEL_MISSING', reason: `the card offers ${values.join('/')}; all four levels must be visible even when not in force` };
  }
  if (options.filter((one) => one?.selected === true).length !== 1) {
    return { ok: false, code: 'UI_LEVEL_MISSING', reason: 'exactly one level must be marked as in force' };
  }
  const strings = [payload.title, payload.consequence, payload.levelChangedVoidsTickets, ...options.map((one) => one?.label)]
    .filter((one) => one !== undefined && one !== null)
    .map((one) => String(one));
  const withMarkup = strings.find((one) => /[<>]/.test(one));
  if (withMarkup !== undefined) {
    return { ok: false, code: 'UI_MARKUP_IN_TEXT', reason: `"${withMarkup}" contains markup; window titles are untrusted text and stay text` };
  }
  const consequence = String(payload.consequence ?? '');
  if (consequence === '' || !/(refused|approved|nothing is approved)/.test(consequence)) {
    return { ok: false, code: 'UI_CONSEQUENCE_UNCLEAR', reason: `the card's consequence line does not say what approving does: "${consequence}"` };
  }
  for (const ticket of payload.tickets ?? []) {
    if (ticket.secondsLeft !== null && (!Number.isFinite(Number(ticket.secondsLeft)) || Number(ticket.secondsLeft) < 0)) {
      return { ok: false, code: 'UI_COUNTDOWN_INVALID', reason: `ticket "${String(ticket.id)}" has a countdown of ${String(ticket.secondsLeft)}` };
    }
  }
  return { ok: true, code: 'UI_OK', reason: `four levels offered, "${String(payload.level)}" in force, consequence stated` };
}
