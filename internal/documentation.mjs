/**
 * On-demand documentation for `computer_help`（方案 P2-6）.
 *
 * Why a topic-reader rather than more prose in every tool description: the descriptions are paid
 * for on *every* model request whether or not the model needs the detail, and the errors table is
 * forty rows long. `computer_help` moves the detail behind one call the model makes when it is
 * actually stuck, while the tool descriptions keep only what a caller needs to choose a tool.
 *
 * Two rules shape this module:
 *
 *   1. **One source, not a copy.** The error table is generated from `FAILURE_RULES`, the retry
 *      table from `describeRetryPolicy()`, the policy section from the compiled rules. A second
 *      hand-written copy of any of those is a document that starts lying the first time the code
 *      changes — and a model reading it would act on the lie.
 *   2. **Bounded, and honest about it.** Topics are rendered through the same head/tail formatter
 *      the clipboard uses (方案 P1-1): a huge error table is shortened with an explicit count of
 *      what was left out, so "the help was cut" never looks like "the table is that short".
 *
 * Versioning: the result carries the plugin version and the policy/retry versions, so a caller can
 * tell one build's answer from another's. The guidance text is manual; the tables are generated.
 */

import { FAILURE_RULES } from './failures.mjs';
import { WGC_FAILURE_MAP } from './wgc-error-map.mjs';
// 帮助页只读**生产契约**：`WRITER_CODES` 是 reader 判定用的那一份。旧实现从
// `writer-acceptance.mjs`（验收夹具）里反推代码表，等于把一个每次调用都会加载的帮助页
// 绑在开发期目录上；夹具增删会改帮助内容，而帮助内容改不了判定。
import { WRITER_CODES } from './element-authority.mjs';
import { describeRetryPolicy } from './retry.mjs';
import { describePolicy } from './policy.mjs';
import { headTail } from './head-tail.mjs';

/**
 * 每个原生引用码的一行处置说明。
 *
 * 措辞与 `writer-identity.mjs` 里抛出该码的理由对应：一句"再观察一次"对断言失败没有帮助，
 * 调用方要的是"下一次读什么才不会再撞上同一个码"。
 */
const WRITER_NEXT = Object.freeze({
  WRITER_NO_RUNTIME_ID: 'no runtime id (or none declared as a substitute): re-observe and use the ref that read returned',
  WRITER_RUNTIME_ID_MISMATCH: 'the element was replaced: re-observe before acting — a click must not follow the stale path',
  WRITER_VIEW_MISMATCH: 'the writer sees a different provider view than the descriptor was recorded in: re-observe in the view the writer reports',
  WRITER_TARGET_CHANGED: 'the window or process is not the one the descriptor was committed for: re-observe that window',
  WRITER_PRUNED_DESCRIPTOR: 'the descriptor came from a pruned display row: re-read without pruning and use that ref',
  WRITER_AMBIGUOUS: 'several candidates match the search fields: add fields until exactly one does, or use an explicit ref',
  WRITER_FALLBACK_INCOMPLETE: 'one field of the declared substitute identity does not match (or cannot be evaluated here): re-observe',
  WRITER_NOT_FOUND: 'nothing matches the descriptor: re-observe instead of retrying the selector',
});

/** The writer refusal codes this build can actually answer, in one order. */
const WRITER_REFUSALS = WRITER_CODES.filter((code) => String(code) !== 'OK').map((code) => String(code));

/** The topics this build serves. Anything else gets the index, not an error. */
export const TOPICS = Object.freeze(['overview', 'workflow', 'errors', 'policy', 'observe', 'host', 'retries', 'compatibility', 'api', 'steps', 'batch']);

/** Render a `FAILURE_RULES` hint, which may be a function of the call context. */
function hintText(rule) {
  const raw = rule?.hint;
  if (typeof raw === 'function') {
    try {
      return String(raw({ idempotent: false }) ?? '');
    } catch {
      return '';
    }
  }
  return String(raw ?? '');
}

/** The retry column of `FAILURE_RULES`, in words a caller can act on. */
function retryWord(value) {
  if (value === 'retry') return 'the plugin may retry once on its own; if it still fails, observe before repeating';
  if (value === 'reobserve') return 'do not repeat it — observe again and act from the new observation';
  return 'never repeat it';
}

/**
 * Build one documentation set.
 *
 * @param options.version - the plugin version.
 * @param options.protocol - the worker protocol number this build speaks.
 * @param options.capabilities - the worker capabilities this build requires.
 * @param options.policy - the compiled application policy (or `{configured:false}`).
 * @param options.tools - the registered tool names.
 * @param options.observed - live counters worth mentioning (`retryWaits`, `retryNoops`, …).
 */
export function createDocumentation({ version = '0.0.0', protocol = 0, capabilities = [], policy = { configured: false }, tools = [], observed = {}, steps = null, describeSteps = null, describeBatch = null } = {}) {
  const table = (rows, empty) => (rows.length === 0 ? empty : rows.join('\n'));
  /** 路由前缀：帮助里的每个地址都要是真的挂在那里的那一个。 */
  const routePrefix = '/computer-use';

  /**
   * 这份构建的 `computer_actions` 参数表（`index.js` 登记的是**压缩前**的那一份，见 safeRegister）。
   *
   * 方案 v2 §4.3：帮助只讲 schema 真的声明了的东西。一个当前构建没有的参数被写进帮助，模型就会照着
   * 传，然后收到一次 `BAD_REQUEST`——那比"帮助里没有这段"更贵。
   */
  const stepSchema = () => {
    try {
      return typeof steps === 'function' ? steps() : steps;
    } catch {
      return null;
    }
  };
  /** `interaction_mode` 是否真的登记了（`game` 预设的全部说明都挂在这个判断上）。 */
  const hasInteractionMode = () => stepSchema()?.properties?.interaction_mode !== undefined;

  const sections = {
    overview: () => [
      `@local/dsh-computer-use ${version} — 电脑操作 (Windows screen, mouse, keyboard, UI Automation, browser over CDP).`,
      '',
      'Start here:',
      '  · `computer_observe` is one call for a screenshot and/or the window list and/or the UI Automation tree and/or text. Prefer it over chaining separate reads.',
      '  · Coordinates are physical desktop pixels. A capture returns its own geometry so an image coordinate can be projected back; a frame id is how you act on what you saw.',
      '  · `computer_ui` returns refs; `computer_ui_action` acts on them. Refs expire with the worker generation — re-read rather than reuse one that was refused.',
      '  · Every write is one shot: an `outcome: unknown` result is never retried blindly. Observe first.',
      '  · `computer_stop` and turning 电脑操作 off are always available; they do not wait for any business confirmation.',
      '',
      'Web pages and files — pick the cheap path first:',
      '  · Reading a URL is the host tool `web_fetch`, not this plugin and not a shell. For npm, `/<package>/latest` answers "which version" without the whole packument.',
      '  · Showing a page/file or search results: prefer `sidebar_open({target: URL})`; open a known search URL directly. `computer_browser.launch` opens an external window, never the Harness sidebar. If the user requested the sidebar and its tool is unavailable, report that limitation rather than silently substituting an external browser. Opening an HTTP(S) address never needs an interactive terminal.',
      '  · Acting on a page: `browser_actions` with the known steps in one batch, and `state: true` at the decision point instead of a second call.',
      '  · A human login or a site challenge is a separate step from "open the page": say which one is pending and stop retrying the open.',
      '',
      `Topics: ${TOPICS.filter((topic) => topic !== 'overview').join(', ')}. Ask for one by name.`,
    ].join('\n'),

    workflow: () => [
      'The loop that keeps this cheap and correct:',
      '',
      '  1. OBSERVE first when you do not already know the target: `computer_observe` with the components you need (default: just the screenshot).',
      '  2. ACT on a known target. Group known actions with `computer_actions`; ask for a trailing observation in the same call rather than a second one.',
      '  3. OBSERVE again after anything whose effect you cannot predict. Do not assume a click landed.',
      '',
      '已知步骤可以批量执行，在需要决定下一步时观察结果。',
      '',
      '  核心规则 —— 已知的一小串操作放进 `actions`（桌面：`computer_actions`，页面：`browser_actions`）；',
      '  条件等待（`wait_for`）和最终观察（`state` / `screenshot`）在同一次调用里一并返回。',
      ...(hasInteractionMode()
        ? ['  新页面/新决策点先观察。游戏短动作使用 `interaction_mode: \'game\'`；普通任务省略（预设细节见 topic `batch`）。']
        : ['  新页面/新决策点先观察。']),
      '  只要正文就读 `text`；只要画面就读 `shot`；不要默认同时取完整树和截图。',
      '',
      '  例子 1（普通任务，表单）：`computer_actions` { window, steps: [已知的点击/输入…], wait_for: { name: \'Saved\', enabled: true }, state: {} }',
      '    —— 一串已知动作 + 条件等待 + 收尾读，一次调用；不要 click → read → wait → read 四趟。',
      ...(hasInteractionMode()
        ? [
            '  例子 2（游戏短动作）：`computer_actions` { interaction_mode: \'game\', window, steps: [{ action: \'key\', keys: \'right\', hold_seconds: 0.25 }] }',
            '    —— 只影响这一次调用；目标窗口由前一次观察给出，遇到新画面就交回模型。',
          ]
        : []),
      // 浏览器侧的例子与预设无关：`browser_actions` 的字段形状是固定的（顶层没有 `wait_for`，
      // 条件也不接受 `contains`），所以这一条在两种 schema 下都出现，并且必须能被直接解析执行。
      '  在已绑定的页面等待文字出现并读回状态。浏览器批次最多 20 步，共享顶层 timeout_ms.',
      '  `browser_actions` {"steps":[{"action":"wait_for","condition":{"text":"Saved"},"timeout_ms":20000}],"state":true}',
      '  已知文本或 URL 时优先用 `wait_for`。只需短暂停顿时用 `{"action":"wait","seconds":4}` 或 `{"action":"wait","ms":500}`，均计入调用总预算。',
      '',
      '以下是 computer_actions 桌面批次的参数规则。',
      '  · `keys` is ONE string chord — \'ctrl+shift+t\', modifiers first, \'+\' between the keys. It is not an array.',
      '  · Coordinates are absolute virtual-desktop physical pixels. `region_space` \'screen\' (default) is that space,',
      '    \'window\' is pixels of `window`; `surface` \'window\' (default) vs \'client\'. A capture returns its own geometry.',
      '  · `hold_seconds` is in seconds (0 to 10) and replaces `repeat` for that step.',
      '  · One batch is at most 50 steps; a drag path is at most 64 points.',
      '  · `wait_for` is either a batch field (`timeout_ms` default 30000, max 120000; `poll_ms` default 120, range 20–2000)',
      '    or a step `{ action: \'wait_for\', condition: { ... } }` — `{ action: \'wait_for\', hwnd: 42 }` means "that window still exists";',
      '    a condition says what it is by the fields present (`name`/`automation_id` = control, `path` = file, `rect` = screen region).',
      '  · The trailing observation is returned ONCE, in that call\'s reply — do not schedule the same read again after it.',
      '',
      'Rules of thumb:',
      '  · Prefer UI Automation (`computer_ui` → `computer_ui_action`) over pixel clicks: it works while covered, sets text correctly, and does not steal focus.',
      '  · Prefer `computer_key`/`computer_paste` over typing when an application has a shortcut.',
      '  · Pass `into_hwnd` when a dialog may have appeared since you last looked: a mismatch is refused instead of typing into the wrong place.',
      '  · A batch stops at the first step whose outcome is unknown. Resume from a new observation, not from a guess.',
      '  · When a turn ends, no new call for that turn is accepted: a `TURN_CLOSED` reply means start the work again next turn.',
      '  · Application policy, when configured, is applied before dispatch: `TARGET_DENIED_BY_POLICY` means nothing was sent.',
      '',
      'Opening, reading and operating are three different jobs:',
      '  · READ a URL: `web_fetch` (host). It returns statusCode/body/truncated — 200 is a fetch, 403 is the site refusing, and neither one is "the page rendered".',
      '  · OPEN something for the user to see: `sidebar_open` (session sidebar), or `app_launch` with the URL when it is unavailable. No PowerShell, no pasted command, no Enter.',
      '  · OPERATE a page: `browser_actions` over CDP. Batch the known steps; a trailing `state: true` is one read, so do not also schedule another one.',
      '  · A login or a site challenge only a human can pass is its own step; `delivered`/`started` means the request left, never that the page loaded.',
      '  · Desktop side: one `computer_observe` (or one `computer_actions` with a trailing state) per decision — do not follow a batch with the same read again.',
    ].join('\n'),

    errors: () => {
      const rows = FAILURE_RULES.map((rule) => {
        const hint = hintText(rule);
        return `  ${rule.code}\n      retry: ${retryWord(rule.retry)}${hint === '' ? '' : `\n      next:  ${hint.replace(/\s+/g, ' ').slice(0, 400)}`}`;
      });
      // 原生侧的码是另一套词汇：模型会在线程外的回执里看到它们（`WGC_*` / `WRITER_*`），
      // 如果这里查不到，那就只能靠猜。两张表都由各自的来源生成，漂移会有测试兜住。
      const nativeRows = [
        ...Object.entries(WGC_FAILURE_MAP).map(([code, entry]) => `  ${code}\n      retry: ${entry.retryable === true ? 'retry once, then observe' : 'do not retry'}\n      next:  ${String(entry.hint).replace(/\s+/g, ' ')}`),
        ...WRITER_REFUSALS.map((code) => `  ${code}\n      retry: no — the identity check refused before any input was sent\n      next:  ${WRITER_NEXT[code] ?? 're-observe the window and use the descriptor that reply returned'}`),
      ];
      return [
        `Failure codes this build can raise (${FAILURE_RULES.length} rows; the plugin retries only what it is allowed to: see the retries topic).`,
        '',
        table(rows, '  (no failure rules are compiled into this build)'),
        '',
        `Native capture/reader codes (${nativeRows.length}): these come from the worker, and they are *not* interchangeable with the codes above.`,
        '',
        table(nativeRows, '  (this build links no native vocabulary)'),
      ].join('\n');
    },

    policy: () => {
      const rules = describePolicy(policy);
      const errors = Array.isArray(policy?.errors) ? policy.errors : [];
      const lines = [
        policy?.configured === true
          ? `Application rules are configured (${rules.length} compiled). They are checked before dispatch, for read, write and launch separately.`
          : 'No application rules are configured, so every application behaves as it did before the policy existed.',
        '',
        table(rules.map((rule) => `  ${rule.id}: ${rule.effect} ${rule.scopes.join('/')} — ${rule.match.join(' AND ')}${rule.override.length > 0 ? ` (overrides ${rule.override.join(', ')})` : ''}${rule.priority !== 0 ? ` priority ${rule.priority}` : ''}${rule.onUnknown !== 'report' ? ` onUnknown=${rule.onUnknown}` : ''}`), '  (no rules)'),
      ];
      if (errors.length > 0) {
        lines.push('', `Rules that could not be compiled (${errors.length}):`, ...errors.map((error) => `  · ${error}`));
      }
      lines.push('', 'Rules live in the trusted host configuration (`appPolicy`); a model cannot change them through a tool argument. `docs/application-policy.md` in the package documents the format.');
      return lines.join('\n');
    },

    observe: () => [
      '`computer_observe` returns one envelope with only the components you ask for:',
      '',
      '  include      shot | tree | windows | text   (deduped; default [\'shot\'])',
      '  window/app   mutually exclusive. `app` resolves to exactly one window or lists candidates; it never picks.',
      '  consistency  best_effort (default) samples now and reports any overlapping plugin write;',
      '               quiescent waits briefly for this conversation\'s own in-flight calls first.',
      '  timeout_ms   one deadline for resolution + capture + tree + text (default 20000, max 60000).',
      '  max_bytes    byte ceiling for the text parts; the window list is paged against it, the tree is not cut in half.',
      '',
      'Without `window`/`app` the scope is `mixed`: the screenshot is the desktop, while tree/text are the window that',
      'had focus at that moment. The reply names both targets rather than pretending they are one.',
      '',
      'Each component reports `ok` / `failed` / `timeout` / `not_requested`, and `actionable` says whether the refs or',
      'frame it carries can be used by the other tools right now. A failed component never empties the answer.',
      '',
      'Text only (`include: [\'text\']`): when `text_target` names one control by selector and `text` asks for `document`',
      'alone, the text is read straight from that control — no accessibility tree is collected. A `ref` target, or a request',
      'for `focused`/`selection`/`selected`, still goes through the tree read, because the targeted read cannot answer those.',
      '',
      'The envelope also carries, in every reply:',
      '',
      '  components    per-component status and the value it produced',
      '  observation_id the id this envelope\'s refs belong to; quote it when a ref is questioned',
      '  timing        startedAt/endedAt per component; tree and text share one sampling window (`tree+text`)',
      '  budget        what was spent and what was left, so "the answer was cut" is visible',
      '  sampling      when each component was true, and whether its refs are still actionable',
      '  displayOnly   true when components could not be compared at one instant',
      '  refsWithheld  refs that are not actionable, with the reason for each',
      '  plan          the dispatch plan: which components could run together (code/waves/serialized/executedAs/why)',
      '  note          one line about the reply when something needs saying',
    ].join('\n'),

    host: () => [
      'Host routes (loopback only). These are the plugin\'s own pages and JSON endpoints; none of them can be',
      'reached from the network, and none of them is a shortcut around a tool\'s own gates.',
      '',
      table([
        `  ${routePrefix}/status — the grant, the level in force, what it gates, and the overlay state; it also carries \`release\`: the build this module loaded versus the manifest on disk, with \`stale\` — read that before believing new code is running`,
        // 方案 v2.1 §4.1：启动不再哈希整个模块图，"跑的是不是磁盘上那份字节"因此需要一条显式问路。
        // 这条路由由入口注册；host-topic-test 扫的是**真实注册**，所以它的说明留在这里而不是入口里。
        `  ${routePrefix}/identity — POST only (GET answers 405: collecting and hashing the module graph is 60–110 ms of synchronous I/O, so a URL nobody should poll must not do it on a GET). It collects the **running** fingerprint and compares it with the disk, reporting \`running\`/\`diskFingerprint\`/\`drift\` (changed/missing/added, capped) and \`tookMs\` — the byte-level answer to "is the loaded code the code on disk", never a bare boolean`,
        `  ${routePrefix}/state — the same facts for the composer chip, plus screen and cursor geometry`,
        `  ${routePrefix}/probe — what the backend can do right now (alive, generation, outstanding requests)`,
        `  ${routePrefix}/doctor — the read-only self-check: tool registration, schema visibility, overlay facts, plus two offline blocks: \`offline\` (profile directory, dependencies, patch rows, and a \`summary\` of fatal/warn codes; ask about any profile with ?profile=<name-or-path>, which outranks the config and DSH_PROFILE_DIR) and \`diagnostic\` (only when ?report= names a file under your home / LOCALAPPDATA / DSH_HOME; anything else is refused with REPORT_PATH_REFUSED)`,
        `  ${routePrefix}/confirm-panel — the confirmation page: level dropdown, gated kinds, live tickets`,
        `  ${routePrefix}/confirm — POST {sessionKey, kind} to issue a session-scoped ticket for a *kind* of action, DELETE to revoke it`,
        `  ${routePrefix}/confirm-action — GET the pending actions, tickets and scope preapprovals; POST {sessionKey, pendingActionId, decision} to approve or deny **one recorded action** (the action, target and epochs are bound by the plugin, never by the request)`,
        `  ${routePrefix}/confirm-level — GET the level and what it gates; POST {sessionKey, level} to change it, which voids every outstanding ticket and reports how many`,
        `  ${routePrefix}/visual-preview — animate the overlay once, without dispatching any input`,
        `  ${routePrefix}/visual-preferences — GET the stored visual values, POST a patch to change them`,
        `  ${routePrefix}/deliverable, ${routePrefix}/artifact, ${routePrefix}/action-table — the published artefacts and the action vocabulary`,
        // B11: 这两条路由一直存在，但 host topic 里从来没写过——"注册了却没说明"和"没注册"在排障时一样难查。
        `  ${routePrefix}/writer-dry — POST {sessionKey, descriptor, observed?, ticketId?, actionHash?} for the pre-dispatch dry validation (element identity + ticket + process instance). It never dispatches input; a refusal names the code and says nothing was sent`,
        `  ${routePrefix}/apps — GET the application view (?name= resolves exactly one instance and refuses with 409 APP_AMBIGUOUS when several match; without ?name it returns the grouped view plus usage statistics)`,
        `  ${routePrefix}/deliverables?sessionKey=… — this conversation's deliverables. It needs an **owner ticket**: turning the capability on (POST ${routePrefix}/state {sessionId, enabled:true}) answers with one; send it as ?ticket= or the x-computer-use-ticket header. A sessionKey alone is a filter, not proof that the caller owns the conversation, and turning the capability off voids every ticket of that session`,
        // A4/A5: 三条新路由。写在这里而不是新开 topic：每次调用都要为声明付字节，而这几条是"同一个问题的另一半"。
        `  ${routePrefix}/evidence-ticket — POST {sessionKey} to mint a **read** ticket for a conversation that is already switched on. It never enables the capability, never takes the writer lease and never changes the auth epoch; a held ticket may be renewed (its uses are not spent by the check). 409 EVIDENCE_GRANT_REQUIRED means "turn 电脑操作 on first", which is a separate, visible action`,
        `  ${routePrefix}/evidence-content — GET ?sessionKey=…&kind=deliverable|artifact&id=… to stream **the original** (ticket purpose \`content\`). It takes an id, never a path; the owner check is the store's own; the file is verified (size + SHA-256) before a byte is sent, and a file that is missing/changed/expired answers 409 EVIDENCE_UNAVAILABLE rather than sending different bytes under the old name. Only png/jpeg/webp are inlined (415 otherwise); artifacts come back as JSON text, never HTML`,
        `  ${routePrefix}/deliverables also takes ?cursor=<nextCursor>&limit=1..100: the cursor is the sort key (createdAt,id), so paging cannot overlap or skip; a malformed cursor is 400 DELIVERABLE_BAD_CURSOR rather than a guessed restart point`,
        // 第三阶段：来宾环境的三条路由。与上面几条同理，注册了就必须写在这儿。
        `  ${routePrefix}/foreground — the main-desktop permission waiting on *this conversation*: GET the pending question, POST {sessionKey, decision: once|always|deny} to answer, DELETE to revoke a standing "always". A deny is sticky until answered again, and nothing is dispatched while a question is unanswered`,
        `  ${routePrefix}/watch — the observation window, **read-only**: GET returns per-environment metadata only (capturedAt, ageMs, stale, bytes — never the image), GET ?environmentId=…&take=1 hands the frame over once (a second take is WATCH_TAKEN), DELETE clears one. It only answers for this session's own environments; another session's environment reads as "not available"`,
        `  ${routePrefix}/acceptance — runs the plan's ten acceptance cases: PASS / FAIL / **NOT RUN** with the concrete missing prerequisite. NOT RUN is a conclusion, not a failure: the script never locks, logs off or unplugs the network to make a case look green`,
      ], '  (no routes are registered in this build)'),
      '',
      'A confirmation level is live: changing it takes effect for the next dispatch, not the next restart.',
      'Two axes, not one: the *level* (off/destructive/writes/all) says which kinds of call need a session-scoped approval;',
      '`actionDecision` (auto/preapprovable/confirm/handoff) says what one concrete action needs. A ticket for "a write" never',
      'stands in for a ticket for "this click at this point on this window", and a decision to hand off dispatches nothing at all.',
      'Neither axis can be satisfied by a tool argument: tickets are minted only for an already-recorded pending action.',
      'The offline blocks exist because the interesting failures are the ones where the host will not start:',
      'the profile directory and the crash report are all that can still be read at that moment.',
      '',
      'What an evidence ticket is and is not: it proves the request came from this machine (loopback capability). It is not a',
      'record of a human approving anything — there is no trusted principal on the host — and it cannot enable, extend or',
      're-grant the capability. Docs: docs/diagnostics-and-evidence.md.',
    ].join('\n'),

    retries: () => {
      const plan = describeRetryPolicy();
      const lines = [
        'Retries are decided in one place, before anything is dispatched:',
        '',
        table(plan.map((family) => `  ${family.family.padEnd(10)} delay ${String(family.delayMs).padStart(4)} ms  attempts ${family.maxAttempts}  requires ${family.requires}`), '  (no retry policy)'),
        '',
        'Rules that override any table:',
        '  · a write is never replayed automatically — it may already have happened;',
        '  · `delivery: dispatched` is never retried;',
        '  · a retry shares the call\'s deadline and is cancelled by a stop or a turn end;',
        '  · a retry that changes nothing is counted (`retryNoops`) rather than silently repeated.',
      ];
      if (Number.isFinite(Number(observed?.retryWaits))) lines.push('', `This instance so far: ${Number(observed.retryWaits)} wait(s), ${Number(observed.retryNoops ?? 0)} without benefit.`);
      return lines.join('\n');
    },

    compatibility: () => [
      `Plugin version: ${version}`,
      `Worker protocol this half speaks: ${protocol}`,
      `Required worker capabilities: ${capabilities.length === 0 ? '(none declared)' : capabilities.join(', ')}`,
      '',
      'The host half and the worker ship as a set: a worker that was replaced after it started, or that speaks a different',
      'protocol, is refused before the first call rather than driven with arguments it would misread.',
      '',
      'Platform: Windows only (SendInput + GDI/PrintWindow + UI Automation). Browser tools additionally need a local CDP',
      'endpoint and a Node build with a global WebSocket.',
      '',
      'Counters are live, not resident: `/computer-use/status` reports this instance\'s tool calls, refusals, guard',
      'interceptions and retry waits. This build keeps no latency histogram — a timing nobody measured is absent, never zero.',
    ].join('\n'),

    steps: () => {
      // 方案 P2-8：目录只有一份——从 computer_actions 的**完整** schema 生成（声明层收窄不影响这里）。
      const schema = typeof steps === 'function' ? steps() : null;
      if (schema === null || schema === undefined) {
        return '这个构建没有可描述的步骤目录：computer_actions 的 schema 还没有登记（工具可能未注册成功）。';
      }
      if (typeof describeSteps !== 'function') {
        return '这个构建没有装载步骤目录渲染器（describeSteps 缺失），所以只能如实说不提供，而不是编一份。';
      }
      return describeSteps(schema);
    },

    batch: () => {
      // 方案 P2-8 第二轮：批次级选项的**全文**在这里，声明层只留第一句 + 指针（同一份 schema 生成）。
      const schema = typeof steps === 'function' ? steps() : null;
      if (schema === null || schema === undefined) {
        return '这个构建没有可描述的批次选项：computer_actions 的 schema 还没有登记（工具可能未注册成功）。';
      }
      if (typeof describeBatch !== 'function') {
        return '这个构建没有装载批次选项渲染器（describeBatch 缺失），所以只能如实说不提供，而不是编一份。';
      }
      return describeBatch(schema);
    },

    api: () => [
      `Registered tools (${tools.length}):`,
      '',
      table(tools.map((name) => {
        const summary = {
          computer_observe: 'merged observation (shot/tree/windows/text) in one call',
          computer_screenshot: 'capture the screen or one window',
          computer_ui: 'read the UI Automation tree (and text) of a window',
          computer_ui_action: 'act on a control through UI Automation',
          computer_actions: 'run a batch of known actions',
          computer_windows: 'list windows, or focus one',
          computer_clipboard: 'read/write/clear the clipboard',
          computer_paste: 'paste text atomically',
          computer_launch: 'launch an application or open a document',
          computer_stop: 'stop, release held input, or turn the capability off',
          computer_help: 'this help',
          browser_state: 'read the page (tabs/ax/text)',
          browser_actions: 'run page actions over CDP',
        }[name];
        return `  ${name.padEnd(20)} ${summary ?? 'see its own description'}`;
      }), '  (no tools registered)'),
      '',
      'Ask for a topic by name for the details: overview, workflow, errors, policy, observe, retries, compatibility.',
    ].join('\n'),
  };

  /**
   * Render one topic, bounded.
   *
   * @param topic - a topic name; unknown names return the index plus the list of topics.
   * @param options.maxBytes - UTF-8 ceiling for the text.
   * @param options.maxChars - UTF-16 ceiling for the text.
   * @returns `{topic, known, version, text, bytes, chars, truncated, omittedChars, omittedBytes, topics}`.
   */
  function render(topic, { maxBytes = 32 * 1024, maxChars = Number.POSITIVE_INFINITY } = {}) {
    const requested = String(topic ?? '').trim().toLowerCase();
    const known = TOPICS.includes(requested) && requested !== 'overview';
    const body = known ? sections[requested]() : sections.overview();
    const fitted = headTail(body, { maxBytes, maxChars });
    return {
      topic: known ? requested : 'overview',
      known,
      ...(known ? {} : { note: `"${requested || '(none)'}" is not a topic; here is the index. Topics: ${TOPICS.join(', ')}` }),
      version: String(version),
      text: fitted.text,
      bytes: fitted.returnedBytes,
      chars: fitted.returnedChars,
      truncated: fitted.truncated === true,
      omittedChars: fitted.omittedChars,
      omittedBytes: fitted.omittedBytes,
      topics: [...TOPICS],
    };
  }

  /** Which topics exist, for the tool's parameter description and the docs generator. */
  return { topics: () => [...TOPICS], render, version: String(version) };
}
