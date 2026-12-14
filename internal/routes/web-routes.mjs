/**
 * HTTP routes for dsh-computer-use-ljl454 (control, streaming, diagnostics, pet, blessings).
 * Extracted from index.js in Phase 3C.
 */
import { INDICATOR_PROTOCOL_VERSION } from '../../interaction/indicator-supervisor.mjs';
import { describeActionDecisions } from '../action-decision.mjs';
import { ACTION_TABLE, previewPlan } from '../action-table.mjs';
import { resolveInstance, viewApps } from '../app-view.mjs';
import { modeAvailability } from '../background-gate.mjs';
import { changeLevel, describeLevel } from '../confirm-levels.mjs';
import { CONFIRM_PANEL_PATH, isLoopbackRequest, renderConfirmPanel } from '../confirm-panel.mjs';
import { CONFIRM_LEVELS, gatedKinds } from '../confirm-policy.mjs';
import { describeDeliveries, decodeDeliveryCursor } from '../delivery-list.mjs';
import { MAX_REPORT_BYTES, parseDiagnosticReport } from '../diagnostic-report.mjs';
import { dryValidate } from '../element-authority.mjs';
import { EXECUTION_MODES } from '../execution-mode.mjs';
import { backendMessage } from '../failures.mjs';
import { inspectProfile } from '../profile-check.mjs';
import { PACKAGE_ROOT } from '../release-manifest.mjs';
import { sessionKey } from '../sessions.mjs';
import { SUBAGENT_POLICY_DEFAULTS } from '../subagent-policy.mjs';
import { VISUAL_DEFAULTS } from '../visual-preferences.mjs';
import { readFileSync, existsSync, createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function mountWebRoutes(rt) {
  const { state, ctx, config, VERSION, ROUTE, SUPPORTED, UNSUPPORTED_REASON, readJsonBody, sendJson, instance, releaseCheck, host, updates, defaultEnabled, visualPreferences, subagentPolicy, startTimeoutMs, sessions, lineageFor, isEnabled, visibility, execution, indicatorEnabled, indicatorExePath, indicatorExeSource, pet, blessings, companionRequested, ensureIndicator, applyCompanionPreferences, refreshIndicator, deliverables, deliveryHealthCache, artifacts, confirmations, actionDecision, hostAuthority, approvals, queryTickets, registryEpochNow, writeLease, writeLog, modes, foregroundDialogs, withdrawForeground, foregroundApprovals, observer, observerReport, registryMode, identityCache, ensureBackend, warmBackend, requireEvidenceTicket, registrationFailures, registeredToolNames, runtimeSummary, call, stopChildren, revokeSession, acceptance, taskbarViews, connectorExe, appStreamHub, idlePilot, browserStreamHub, streamWs, closeManagedHeadless, disposeBrowserSessionsFor, verifyIdentity, statePayload } = rt;
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => {
      state.webServerMounted = true;
      return () => { state.webServerMounted = false; };
    }, 'computer-use: webServer presence');
    const registerRoute = route => scoped.webServer.register({ ...route, auth: 'required', handler: (req, res, peer) => {
      const suffix = route.path.slice(ROUTE.length);
      const protectedRoute = suffix === CONFIRM_PANEL_PATH || [
        '/confirm', '/confirm-level', '/confirm-action', '/evidence-ticket', '/identity', '/foreground', '/watch',
        '/browser-events', '/browser-stream', '/browser-control', '/app-events', '/app-stream', '/app-control',
        '/subagent-policy', '/update-status', '/update-check', '/update-preferences',
        '/visual-preferences', '/visual-preview', '/pet/profile', '/pet/action',
        '/blessings/pending', '/blessings/seen', '/blessings/gallery', '/blessings/config',
        '/writer-dry', '/probe', '/acceptance', '/stream-ticket',
        '/child-session/readiness', '/child-session/setup',
      ].includes(suffix)
        || (suffix === '/state' && req.method !== 'GET');
      if (protectedRoute) {
        try { hostAuthority.admit(req, peer); }
        catch (error) { sendJson(res, error.status ?? 403, { ok: false, code: error.code, error: error.message }); return; }
      }
      return route.handler(req, res);
    }});
    for (const [suffix, method] of [['readiness', 'GET'], ['setup', 'POST']]) {
      scoped.effect(() => registerRoute({
        kind: 'exact', path: `${ROUTE}/child-session/${suffix}`,
        handler: async (req, res) => {
          if (req.method !== method) return sendJson(res, 405, { ok: false, error: `use ${method}` });
          try {
            const readiness = rt.childSessionReadiness;
            if (method === 'GET') {
              const refresh = new URL(req.url ?? '/', 'http://localhost').searchParams.get('refresh') === '1';
              return sendJson(res, 200, { ok: true, appBackground: await readiness.read({ refresh }) });
            }
            const { action } = (await readJsonBody(req)) ?? {};
            if (action === 'disable' && rt.childSessionLease.current()) {
              return sendJson(res, 409, { ok: false, message: '请先结束正在使用 Windows 子会话的后台应用或浏览器。' });
            }
            const result = await readiness.configure(action);
            return sendJson(res, 200, result);
          } catch (error) {
            return sendJson(res, error instanceof TypeError || error instanceof SyntaxError ? 400 : 500, { ok: false, error: error.message });
          }
        },
      }), `computer-use: child session ${suffix}`);
    }
    scoped.effect(() => registerRoute({
      kind: 'exact', path: ROUTE + '/subagent-policy',
      handler: async (req, res) => {
        try {
          hostAuthority.provenance(req);
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const previouslyAllowed = sessions.subagents().filter(key => isEnabled(key));
            subagentPolicy.save(body);
            const affected = previouslyAllowed.filter(key => !isEnabled(key));
            await stopChildren(affected, 'subagent computer-use policy changed');
            visibility.syncAll(sessions.subagents());
          } else if (req.method !== 'GET') {
            return sendJson(res, 405, { ok: false, error: 'use GET or POST' });
          }
          const writer = writeLease.snapshot();
          sendJson(res, 200, {
            ok: true, values: subagentPolicy.current, defaults: SUBAGENT_POLICY_DEFAULTS,
            holder: writer?.isSubagent ? { label: writer.label, action: writer.action, sessionKey: writer.sessionKey } : null,
          });
        } catch (error) {
          sendJson(res, error.status ?? (error instanceof TypeError || error instanceof SyntaxError ? 400 : 500),
            { ok: false, error: String(error.message) });
        }
      },
    }), 'computer-use: subagent policy');
    for (const [suffix, method, handler] of [
      ['update-status', 'GET', () => updates.getStatus()],
      ['update-check', 'POST', () => updates.check()],
      ['update-preferences', 'POST', async req => updates.setPreferences(await readJsonBody(req))],
    ]) {
      scoped.effect(() => registerRoute({
        kind: 'exact', path: `${ROUTE}/${suffix}`,
        handler: async (req, res) => {
          if (req.method !== method) return sendJson(res, 405, { ok: false, error: `use ${method}` });
          try {
            sendJson(res, 200, { ok: true, ...await handler(req) });
          } catch (error) {
            const code = error.statusCode ?? (error instanceof TypeError || error instanceof SyntaxError ? 400 : 500);
            sendJson(res, code, { ok: false, error: code === 500 ? '无法保存更新偏好' : error.message });
          }
        },
      }), `computer-use: ${suffix} route`);
    }
    for (const [suffix, method, handler] of [
      ['app-events', 'GET', appStreamHub.handleEvents],
      ['app-stream', 'GET', appStreamHub.handleStream],
      ['app-control', 'POST', async (req, res, key) => {
        try {
          const result = await appStreamHub.handleControl(key, await readJsonBody(req));
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }],
    ]) {
      scoped.effect(() => registerRoute({
        kind: 'exact', path: `${ROUTE}/${suffix}`,
        handler: (req, res) => {
          if (req.method !== method) return sendJson(res, 405, { ok: false, error: `use ${method}` });
          const key = new URL(req.url ?? ROUTE, 'http://127.0.0.1').searchParams.get('sessionId') ?? '';
          return handler(req, res, key);
        },
      }), `computer-use: ${suffix} route`);
    }
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/browser-events`,
        handler: (req, res) => {
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'use GET' });
            return;
          }
          const sessionId = new URL(req.url ?? ROUTE, 'http://127.0.0.1').searchParams.get('sessionId') ?? '';
          browserStreamHub.handleEvents(req, res, sessionId);
        },
      }),
      'computer-use: browser lifecycle events route',
    );
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/browser-stream`,
        handler: (req, res) => {
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'use GET' });
            return;
          }
          const sessionId = new URL(req.url ?? ROUTE, 'http://127.0.0.1').searchParams.get('sessionId') ?? '';
          browserStreamHub.handleStream(req, res, sessionId);
        },
      }),
      'computer-use: browser screencast HTTP binary stream route',
    );
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/stream-ticket`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' });
            return;
          }
          try {
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            const body = await readJsonBody(req).catch(() => ({}));
            const sessionId = String(body?.sessionId ?? url.searchParams.get('sessionId') ?? '');
            const channel = String(body?.channel ?? url.searchParams.get('channel') ?? '');
            const ticket = await streamWs.mintTicket({ sessionId, channel });
            sendJson(res, ticket.ok ? 200 : 400, ticket);
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: loopback WebSocket stream ticket route',
    );
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/browser-control`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' });
            return;
          }
          try {
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            const body = await readJsonBody(req);
            const sessionId = String(body?.sessionId ?? url.searchParams.get('sessionId') ?? '');
            const result = await browserStreamHub.handleControl(sessionId, body);
            sendJson(res, 200, result);
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: browser interactive control route',
    );
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/status`,
        handler: (req, res) => {
          // 瘦身（P2-3 / P2-6 / P1-5）：/status 只回答"现在是哪一版、能不能用、要不要重启、有没有
          // 要处理的批准"。budget 表、captureCache 统计、observer 树、observerRoles、appView 计数、
          // evidenceTickets 账本与 trace/latency 聚合都已删除——它们服务的面板已经不在了，留着只是让
          // 每次状态查询多构造几个没人读的对象。
          const payload = {
            ...statePayload(undefined),
            hostAuthority: hostAuthority.describe(),
            update: updates.summary(),
            runtime: runtimeSummary(),
            registryMode,
            // 观察者的**降级证据**：卡过几次、退回宿主几次、最近一次为什么。四个标量，不是观察者树——
            // "退回是允许的降级，但必须可见"这条要求还在，树和服务细节不再随每次状态查询组装。
            observer: observer === null ? null : {
              stalls: state.observerStalls,
              fallbacks: state.observerFallbacks,
              lastStall: state.lastObserverStall,
              lastFallback: state.lastObserverFallback,
            },

            // §6 后半：上一次独立释放的结论。`confirmed: null` = 还没释放过；`false` = 键可能还按着。
            // 只在诊断面（`/status`）出现，**不进**芯片负载 `/state`——那是每次轮询都拿的东西。
            inputRelease: (() => {
              // 插件层的记录更"新"也更完整（它合并了两条释放路径），所以它优先；后端那份是兜底。
              const report = state.lastInputRelease ?? state.backend?.lastRelease ?? null;
              return {
                confirmed: report === null ? null : report.releaseConfirmed === true,
                mode: String(report?.how ?? 'independent-process'),
                expected: Number(report?.expected ?? 0),
                released: Array.isArray(report?.released) ? report.released.length : 0,
                at: state.lastInputReleaseAt,
                ...(typeof report?.note === 'string' ? { note: report.note.slice(0, 160) } : {}),
                ...(report?.releaseError === undefined ? {} : { error: String(report.releaseError).slice(0, 160) }),
              };
            })(),
            confirmation: { level: state.activeLevel, gated: [...gatedKinds(state.activeLevel)], levels: CONFIRM_LEVELS },
            // 方案 P0-4：第二根轴与它手里的账。两个轴分开报，面板才分得清"被类型门禁拦了"
            // 还是"被这一个动作的决策拦了"。
            actionDecision: {
              decision: actionDecision,
              decisions: describeActionDecisions(),
              policyVersion: state.policyVersion,
              registryEpoch: registryEpochNow(),
              ...approvals.counts(),
            },
            writes: { inFlight: writeLog.inFlight().length, recent: writeLog.recent(5) },
            // 复核第 2 条：证据查询要票。这里只说票据账本（谁签发、有没有人工确认），不给任何票据值。
            // 内容路由（/deliverable、/evidence-content）仍在用同一套票据，所以这笔账仍然是可读的事实。
            evidenceTickets: queryTickets.describe(),
            note: 'host half of the 电脑操作 capability is loaded',
          };
          // "装的比跑的新"必须能被看见，而不只是躺在一个字段里：每次状态查询都会重算，
          // 所以这里限流提醒一次（5 分钟内不重复），否则一个轮询页面会把日志刷满。
          if (payload.release?.stale === true && Date.now() - state.staleWarnedAt > 5 * 60 * 1000) {
            state.staleWarnedAt = Date.now();
            try {
              ctx?.logger?.warn?.(
                `computer-use: the running build (${payload.release.served ?? 'unknown'}) is older than the installed one (${payload.release.disk ?? 'unknown'}); reload the host to load it`,
              );
            } catch { /* 日志不是功能，写不进去也不影响回执 */ }
          }
          sendJson(res, 200, payload);
        },
      }),
      'computer-use: status route',
    );

    /**
     * 显式身份校验的入口（方案 v2.1 §4.1）。
     *
     * 启动不再哈希模块图之后，"跑的是不是磁盘上那份字节"这个问题需要一条**显式**的问路：安装/修复
     * 流程在进程外问同一次采集，人在排障时也需要能就地要一次。所以这里只回环可达、只接受 POST、
     * 走与其它受保护路由同一道宿主权威检查（`hostAuthority.admit`），并且把"读了多少个模块、哪些
     * 变了"照实报出来，而不是给一个布尔。
     *
     * GET 不执行采集：一个可被轮询的 URL 不该让人每秒付 60–110 ms 的同步 I/O。
     */
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/identity`,
        handler: (req, res) => {
          if (String(req?.method ?? '').toUpperCase() !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'this route collects and hashes the module graph; ask for it with POST' });
            return;
          }
          try {
            const verified = verifyIdentity({ force: true });
            sendJson(res, 200, {
              ok: true,
              plugin: 'dsh-computer-use-ljl454',
              version: VERSION,
              running: {
                fingerprint: verified.fingerprint,
                state: 'collected',
                collectedAt: verified.at,
                loadedAt: verified.loadedAt,
                module: verified.module,
                version: verified.version,
                scope: verified.scope,
                files: Object.keys(verified.files ?? {}).length,
                ...((verified.unreadable ?? []).length === 0 ? {} : { unreadable: verified.unreadable.map((one) => one.name) }),
              },
              diskFingerprint: verified.manifestFingerprint,
              manifestFingerprint: verified.manifestFingerprint,
              drift: verified.drift.same
                ? { same: true, basis: verified.drift.basis, changed: [], missing: [], added: [] }
                : {
                  same: false,
                  basis: verified.drift.basis,
                  changed: verified.drift.changed.slice(0, 40),
                  missing: verified.drift.missing.slice(0, 40),
                  added: verified.drift.added.slice(0, 40),
                  counts: {
                    changed: verified.drift.changed.length,
                    missing: verified.drift.missing.length,
                    added: verified.drift.added.length,
                  },
                },
              // 清单还打包了模块图之外的产物（client.js、backend、角色图、原生 EXE）。它们不参与
              // 模块图比较，但这个数字必须被报出来，免得读的人以为"清单里 176 个文件都核对过了"。
              manifestOnly: verified.drift.manifestOnly ?? 0,
              ...(verified.drift.error === '' ? {} : { note: `release-manifest.json could not be read as a reference: ${verified.drift.error}` }),
              tookMs: Math.max(0, Date.now() - verified.at),
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, code: 'IDENTITY_CHECK_FAILED', error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: identity route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}${CONFIRM_PANEL_PATH}`,
        // 方案 P0-4 的宿主 UI 一半（插件能提供的那部分）：同一个 /confirm 路由的只读视图 + 两个按钮。
        // 只回环可达——一个能从网络打开的"允许往这台桌面输入"的按钮不该存在。
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) {
            sendJson(res, 403, { ok: false, error: 'the confirmation panel is loopback-only' });
            return;
          }
          if (String(req?.method ?? 'GET').toUpperCase() !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'open this page with GET; approvals go to /computer-use/confirm' });
            return;
          }
          let sessionKey = '';
          try {
            sessionKey = new URL(String(req?.url ?? ''), 'http://localhost').searchParams.get('sessionKey') ?? '';
          } catch {
            sessionKey = '';
          }
          const html = renderConfirmPanel({
            sessionKey,
            level: state.activeLevel,
            gated: [...gatedKinds(state.activeLevel)],
            approvals: confirmations.list(sessionKey),
            route: ROUTE,
          });
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': Buffer.byteLength(html),
            'cache-control': 'no-store',
            // 页面自带样式与脚本，别的什么都不许取：没有外链，就没有可被替换的外链。
            'content-security-policy': "default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            'x-content-type-options': 'nosniff',
          });
          res.end(html);
        },
      }),
      'computer-use: confirm panel route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/confirm`,
        // 方案 P0-4：确认档位的发放与撤销。POST 批准一个种别（会话级、限时），DELETE 撤销。
        // 这里只发"可以派发"的记录；调用方仍然每次受会话授权与回合门禁约束。
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'confirmations are loopback-only' }); return; }
          const method = String(req?.method ?? 'GET').toUpperCase();
          let body = '';
          req?.on?.('data', (chunk) => { body += String(chunk); if (body.length > 8_192) body = body.slice(0, 8_192); });
          req?.on?.('end', () => {
            try { hostAuthority.provenance(req); }
            catch (error) { sendJson(res, error.status ?? 403, { ok: false, code: error.code, error: error.message }); return; }
            let parsed = {};
            try { parsed = body.trim() === '' ? {} : JSON.parse(body); } catch { parsed = null; }
            if (parsed === null) {
              sendJson(res, 400, { ok: false, error: 'body must be JSON' });
              return;
            }
            const sessionKey = String(parsed.sessionKey ?? parsed.session ?? '');
            if (sessionKey === '') {
              sendJson(res, 400, { ok: false, error: 'sessionKey is required: an approval belongs to one session' });
              return;
            }
            if (method === 'DELETE') {
              const removed = confirmations.revoke({ sessionKey, kind: parsed.kind === undefined ? undefined : String(parsed.kind) });
              sendJson(res, 200, { ok: true, revoked: removed, level: state.activeLevel, approvals: confirmations.list(sessionKey) });
              return;
            }
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'use POST to grant and DELETE to revoke' });
              return;
            }
            const kind = String(parsed.kind ?? '');
            if (!['read', 'write', 'destructive'].includes(kind)) {
              sendJson(res, 400, { ok: false, error: "kind must be 'read', 'write' or 'destructive'" });
              return;
            }
            const record = confirmations.grant({ sessionKey, kind, ttl: parsed.ttlMs, reason: parsed.reason });
            sendJson(res, 200, { ok: true, level: state.activeLevel, approval: { kind: record.kind, expiresAt: record.expiresAt }, approvals: confirmations.list(sessionKey) });
          });
        },
      }),
      'computer-use: confirm route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/confirm-level`,
        // 方案 P0-4 的等级下拉：改的是运行期等级，**并且作废手里所有票据**——那些票据是在旧等级下
        // 发的，答的是另一个问题。回执说清作废了几张，否则面板只能"好像改了"。
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'confirmation levels are loopback-only' }); return; }
          const method = String(req?.method ?? 'GET').toUpperCase();
          let body = '';
          req?.on?.('data', (chunk) => { body += String(chunk); if (body.length > 4_096) body = body.slice(0, 4_096); });
          req?.on?.('end', () => {
            try { hostAuthority.provenance(req); }
            catch (error) { sendJson(res, error.status ?? 403, { ok: false, code: error.code, error: error.message }); return; }
            let parsed = {};
            try { parsed = body.trim() === '' ? {} : JSON.parse(body); } catch { parsed = null; }
            if (parsed === null) {
              sendJson(res, 400, { ok: false, error: 'body must be JSON' });
              return;
            }
            const sessionKey = String(parsed.sessionKey ?? parsed.session ?? '');
            if (method === 'GET') {
              // 读等级不需要会话：面板先要知道当前是哪一档，才谈得上改。票据按会话列出，没给就是空。
              sendJson(res, 200, { ok: true, level: state.activeLevel, gated: [...gatedKinds(state.activeLevel)], levels: CONFIRM_LEVELS, approvals: sessionKey === '' ? [] : confirmations.list(sessionKey) });
              return;
            }
            if (sessionKey === '') {
              sendJson(res, 400, { ok: false, error: 'sessionKey is required: tickets belong to one session' });
              return;
            }
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'use POST to change the level and GET to read it' });
              return;
            }
            const wanted = String(parsed.level ?? '');
            const described = describeLevel(wanted);
            if (described.ok !== true) {
              sendJson(res, 400, { ok: false, code: described.code, error: described.reason });
              return;
            }
            const pending = confirmations.count();
            const change = changeLevel({ from: state.activeLevel, to: described.level, pendingTickets: pending });
            if (change.ok !== true) {
              sendJson(res, 400, { ok: false, code: change.code, error: change.reason });
              return;
            }
            state.activeLevel = described.level;
            const invalidated = change.code === 'LEVEL_UNCHANGED' ? 0 : confirmations.revokeAll();
            // 方案 P0-4：等级是策略的一部分。等级一变，**已经发出去的按动作票也一起作废**——它们是
            // 在旧策略下发的，答的是另一个问题。用 epoch 作废而不是逐个删除：删漏一张就是一张旧票
            // 还能用，而版本号不会漏。
            if (change.code !== 'LEVEL_UNCHANGED') {
              state.policyVersion += 1;
              approvals.revokeAll();
            }
            sendJson(res, 200, {
              ok: true,
              code: change.code,
              level: state.activeLevel,
              gated: [...gatedKinds(state.activeLevel)],
              invalidated,
              reason: change.reason,
              appliesToInFlight: change.appliesToInFlight === true,
            });
          });
        },
      }),
      'computer-use: confirm level route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/confirm-action`,
        /**
         * 方案 P0-4 第 3–4 步：批准**一个具体动作**（不是一种动作类型）。
         *
         * 只回环可达，并且**只按 id 批准已经记录的 pending action**：请求体里没有 actionHash、
         * 没有目标、没有 epoch——那些都由插件在 `beginPending` 时按真实动作算好并绑进票里。于是
         * "批准"这个动作本身不可能被用来批准另一件事。
         *
         * 说清楚它**不是**什么：这一层证明不了"有个真人坐在宿主前面点了按钮"。方案里那条可信通道
         * 要宿主提供（K00 已核实没有），本路由是**面板级**的批准，回执与文档都按这个口径写。
         */
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'action approvals are loopback-only' }); return; }
          const method = String(req?.method ?? 'GET').toUpperCase();
          let body = '';
          req?.on?.('data', (chunk) => { body += String(chunk); if (body.length > 8_192) body = body.slice(0, 8_192); });
          req?.on?.('end', () => {
            try { hostAuthority.provenance(req); }
            catch (error) { sendJson(res, error.status ?? 403, { ok: false, code: error.code, error: error.message }); return; }
            let parsed = {};
            try { parsed = body.trim() === '' ? {} : JSON.parse(body); } catch { parsed = null; }
            if (parsed === null) { sendJson(res, 400, { ok: false, error: 'body must be JSON' }); return; }
            const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
            const sessionKey = String(parsed.sessionKey ?? parsed.session ?? query.get('sessionKey') ?? '');
            if (sessionKey === '') { sendJson(res, 400, { ok: false, error: 'sessionKey is required' }); return; }
            if (method === 'GET') {
              sendJson(res, 200, {
                ok: true,
                decision: actionDecision,
                decisions: describeActionDecisions(),
        registryMode,
        observer: observerReport(),
        appView: { identities: identityCache.stats() },
                ...approvals.list(sessionKey === '' ? null : sessionKey),
              });
              return;
            }
            if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'use POST to decide a pending action and GET to list them' }); return; }
            if (sessionKey === '') { sendJson(res, 400, { ok: false, error: 'sessionKey is required: approvals belong to one session' }); return; }
            const pendingActionId = String(parsed.pendingActionId ?? '');
            if (pendingActionId === '') {
              sendJson(res, 400, { ok: false, error: 'pendingActionId is required: an approval is for one recorded action, not for a kind of action' });
              return;
            }
            const pendingRecord = approvals.list(sessionKey).pending.find(one => one.pendingActionId === pendingActionId);
            if (!pendingRecord || pendingRecord.expiresAt <= Date.now()) { sendJson(res, 409, { ok: false, code: 'APPROVAL_OWNER_CHANGED', error: 'no live pending action belongs to this session' }); return; }
            const binding = { sessionId: sessionKey, pendingActionId, actionHash: pendingRecord.actionHash,
              epochs: { authEpoch: String(sessions.epoch(sessionKey)), policyVersion: String(state.policyVersion), registryEpoch: String(registryEpochNow()) } };
            const verdict = String(parsed.decision ?? 'approve');
            if (verdict === 'review') {
              sendJson(res, 200, { ok: true, review: hostAuthority.challenge(req, binding), action: pendingRecord }); return;
            }
            if (verdict === 'deny') {
              const removed = approvals.revokeSession(sessionKey);
              sendJson(res, 200, { ok: true, decision: 'deny', removed });
              return;
            }
            if (verdict !== 'approve') {
              sendJson(res, 400, { ok: false, error: "decision must be 'approve' or 'deny'" });
              return;
            }
            let receipt;
            try { receipt = hostAuthority.decide(req, parsed.nonce, binding); }
            catch (error) { sendJson(res, error.status ?? 403, { ok: false, code: error.code, error: error.message }); return; }
            const issued = approvals.issueTicket({
              pendingActionId,
              approver: 'host-browser-owner',
              sessionId: sessionKey,
              receipt,
              epochs: { authEpoch: sessions.epoch(sessionKey), policyVersion: state.policyVersion, registryEpoch: registryEpochNow() },
            });
            if (issued.ok !== true) {
              sendJson(res, 409, { ok: false, code: issued.code, error: issued.reason });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              code: issued.code,
              reused: issued.reused === true,
              approvalEvidence: { source: 'authenticated-owner-request', physicalPresenceVerified: false, receipt },
              ticket: { id: issued.ticketId, pendingActionId, expiresAt: issued.ticket.expiresAt, actionHash: issued.ticket.actionHash },
              note: 'the ticket is consumed only by the action it was issued for, in this session and turn; a different action, target or turn is refused',
            });
          });
        },
      }),
      'computer-use: confirm action route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/deliverable`,
        // 方案 P2-7：交付物的可打开引用。只服务本店登记过、未过期的 id；不接路径、不做目录遍历。
        handler: async (req, res) => {
          let id = '';
          try {
            id = new URL(String(req?.url ?? ''), 'http://localhost').searchParams.get('id') ?? '';
          } catch {
            id = '';
          }
          const record = id === '' ? null : deliverables.get(id);
          if (record === null) {
            sendJson(res, 404, { ok: false, error: 'unknown or expired deliverable; ask for it again with `deliverable: true`' });
            return;
          }
          try {
            // A4：先把文件打开，**再**记一次"被打开"。旧顺序在读取成功之前就 `noteShown`，于是一次
            // 断流/不存在的文件也会把 `attempts` 加一——那条计数从此不能当"打开过"的证据。
            const stream = createReadStream(record.path);
            await new Promise((resolve, reject) => {
              stream.once('open', resolve);
              stream.once('error', reject);
            });
            res.writeHead(200, {
              'content-type': record.mediaType,
              'content-length': record.bytes,
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            try { deliverables.noteShown(record.id); } catch { /* 计数失败不影响这次传输 */ }
            stream.on('error', () => { try { res.destroy(); } catch { /* already gone */ } });
            stream.pipe(res);
          } catch (error) {
            // 文件打不开：明确不可用，而不是"200 之后立刻断"。
            sendJson(res, 410, { ok: false, code: 'DELIVERABLE_UNREADABLE', health: deliveryHealthCache.verify(record).health, error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: deliverable route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/writer-dry`,
        // 方案 P1-4 的 R4：派发前的干跑校验（身份 + 票据，含进程实例）。它从不派发任何输入。
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'the dry validation is loopback-only' }); return; }
          let body = '';
          req?.on?.('data', (chunk) => { body += String(chunk); if (body.length > 32_768) body = body.slice(0, 32_768); });
          req?.on?.('end', async () => {
            let parsed = null;
            try { parsed = body.trim() === '' ? {} : JSON.parse(body); } catch { parsed = null; }
            if (parsed === null) { sendJson(res, 400, { ok: false, error: 'body must be JSON' }); return; }
            const sessionKey = String(parsed.sessionKey ?? parsed.session ?? '');
            if (sessionKey === '') { sendJson(res, 400, { ok: false, code: 'TRACE_SESSION_MISMATCH', error: 'sessionKey is required: a dry validation belongs to one conversation' }); return; }
            const descriptor = parsed.descriptor ?? null;
            if (descriptor === null || typeof descriptor !== 'object') { sendJson(res, 400, { ok: false, error: 'descriptor is required' }); return; }
            let observed = parsed.observed ?? null;
            if (observed === null) {
              try {
                observed = await call({ agent: { session: { id: sessionKey } } }, 'writerresolve', {
                  windowHwnd: String(descriptor.windowHwnd ?? ''),
                  view: String(descriptor.providerView ?? descriptor.view ?? ''),
                  automationId: String(descriptor.automationId ?? ''),
                  runtimeId: String(descriptor.runtimeId ?? ''),
                  path: String(descriptor.path ?? ''),
                }, { timeoutMs: 8_000 });
              } catch (resolveFailure) {
                observed = null;
                parsed.resolveError = String(resolveFailure?.message ?? resolveFailure).slice(0, 200);
              }
            }
            const ticketId = String(parsed.ticketId ?? '');
            let ticket = null;
            if (ticketId !== '') {
              const listed = approvals.list(sessionKey);
              const found = Array.isArray(listed.tickets) ? listed.tickets.find((one) => one.ticketId === ticketId) : null;
              const wantedPending = found === null || found === undefined ? '' : String(found.pendingActionId ?? '');
              const pending = wantedPending === '' ? null : (Array.isArray(listed.pending) ? listed.pending.find((one) => String(one.pendingActionId ?? '') === wantedPending) ?? null : null);
              if (found === null || found === undefined) { sendJson(res, 404, { ok: false, code: 'DRY_NO_TICKET', error: 'no ticket with that id in this session' }); return; }
              ticket = { ticketId: found.ticketId, sessionId: sessionKey, actionHash: found.actionHash, target: pending?.target ?? null, expiresAt: found.expiresAt };
            }
            const verdict = dryValidate({
              descriptor,
              observed,
              ticket,
              sessionId: sessionKey,
              actionHash: String(parsed.actionHash ?? ''),
              requireTicket: ticketId !== '',
            });
            sendJson(res, verdict.ok === true ? 200 : 409, {
              ...verdict,
              ...(parsed.resolveError === undefined ? {} : { resolveError: parsed.resolveError }),
              note: verdict.ok === true
                ? 'dry validation passed: the element and the approval still agree. Nothing was dispatched.'
                : 'dry validation refused before any dispatch: no input was sent.',
            });
          });
        },
      }),
      'computer-use: writer-dry route',
    );

  scoped.effect(
    () => registerRoute({
      kind: 'exact',
        path: `${ROUTE}/apps`,
        // 方案 P0-5：实例视图。`?name=` 解析**恰好一个**实例，多于一个就拒绝——不猜。
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'the app view is loopback-only' }); return; }
          let params = null;
          try { params = new URL(String(req?.url ?? ''), 'http://localhost').searchParams; } catch { params = null; }
          if (params === null) { sendJson(res, 400, { ok: false, error: 'could not read the query string' }); return; }
          const rows = Array.isArray(state.lastEnumeration?.windows) ? state.lastEnumeration.windows : [];
          const identities = identityCache.asMap();
          const wanted = String(params.get('name') ?? '');
          if (wanted !== '') {
            const resolved = resolveInstance({ wanted, rows, identities });
            sendJson(res, resolved.ok === true ? 200 : (resolved.code === 'APP_AMBIGUOUS' ? 409 : 404), resolved);
            return;
          }
          const view = viewApps({ rows, identities });
          sendJson(res, 200, view);
        },
      }),
      'computer-use: apps route',
    );

  scoped.effect(
    () => registerRoute({
      kind: 'exact',
        path: `${ROUTE}/deliverables`,
        // 方案 P2-7：这个会话产出的交付物列表。id 是能力，列表不是——跨会话一律拒绝。
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'the delivery list is loopback-only' }); return; }
          let params = null;
          try { params = new URL(String(req?.url ?? ''), 'http://localhost').searchParams; } catch { params = null; }
          if (params === null) { sendJson(res, 400, { ok: false, error: 'could not read the query string' }); return; }
          const sessionKey = String(params.get('sessionKey') ?? params.get('session') ?? '');
          if (sessionKey === '') {
            sendJson(res, 400, { ok: false, code: 'DELIVERABLE_SESSION_REQUIRED', error: 'sessionKey is required: a list of deliverables belongs to one conversation' });
            return;
          }
          // 复核第 2 条：会话 id 不是秘密，票据才是所有者证明。没有票就不列。
          if (!requireEvidenceTicket(req, params, sessionKey, 'deliverables', res)) return;
          // A4：稳定游标 `(createdAt,id)`。`cursor` 传坏值就是 400——猜一个"大概是从这里开始"会让
          // 第二页与第一页重叠或漏页，而分页错了和"证据少了"在界面上长得一样。
          const rawCursor = params.get('cursor');
          if (rawCursor !== null && rawCursor !== '' && decodeDeliveryCursor(rawCursor) === null) {
            sendJson(res, 400, { ok: false, code: 'DELIVERABLE_BAD_CURSOR', error: 'cursor must be the nextCursor value from a previous page' });
            return;
          }
          const listed = describeDeliveries({
            records: deliverables.list({ sessionId: sessionKey }),
            limit: Number(params.get('limit') ?? 20),
            cursor: rawCursor === null || rawCursor === '' ? null : rawCursor,
            health: deliveryHealthCache,
          });
          const stats = deliverables.snapshot();
          sendJson(res, 200, {
            ...listed,
            store: { kept: stats.kept, gone: stats.gone, bytes: stats.bytes, ttlMs: stats.ttlMs },
            healthCache: deliveryHealthCache.stats(),
          });
        },
      }),
      'computer-use: deliverables route',
    );

  scoped.effect(
    () => registerRoute({
      kind: 'exact',
      path: `${ROUTE}/evidence-ticket`,
      /**
       * A4：只签发**读取**权限的票据。
       *
       * 这一条路由存在的理由很具体：`GET /state` 不返回票值，票只在"开启能力"的应答里出现一次；
       * 页面刷新或票用尽之后，前端要么重新关开能力（那是拿权限换便利，禁止），要么什么都读不到。
       *
       * 它**不**开启能力、不 `sessions.grant`、不 `warmBackend`、不取写租约、不改 epoch：只是
       * 在"这个会话已经开着"这个既有事实之上，再发一张有 TTL 与次数上限的读票。旧票还有剩余时
       * 可以续期（`probe` 不消耗次数），过期/用尽则明确要求重新申请。
       */
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, code: 'EVIDENCE_LOOPBACK_ONLY', error: 'evidence tickets are loopback-only' }); return; }
        const method = String(req?.method ?? 'GET').toUpperCase();
        if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'use POST to mint a read ticket' }); return; }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          const tooLarge = /too large/i.test(String(error?.message ?? ''));
          sendJson(res, tooLarge ? 413 : 400, { ok: false, code: tooLarge ? 'EVIDENCE_BODY_TOO_LARGE' : 'EVIDENCE_BAD_BODY', error: String(error?.message ?? error) });
          return;
        }
        const sessionKeyValue = String(body?.sessionKey ?? body?.session ?? '');
        if (sessionKeyValue === '') {
          sendJson(res, 400, { ok: false, code: 'EVIDENCE_SESSION_REQUIRED', error: 'sessionKey is required: a ticket speaks for one conversation' });
          return;
        }
        // 只有"已经开着"的会话才能拿读票。这里绝不顺手开启：诊断/证据不是提升权限的借口。
        if (!isEnabled(sessionKeyValue)) {
          sendJson(res, 409, { ok: false, code: 'EVIDENCE_GRANT_REQUIRED', error: '电脑操作 is not enabled in this conversation; enabling it is a separate, visible action' });
          return;
        }
        const presented = String(req?.headers?.['x-computer-use-ticket'] ?? body?.ticket ?? '');
        let renewed = false;
        if (presented !== '') {
          const probe = queryTickets.probe({ ticket: presented, sessionId: sessionKeyValue });
          // 旧票不认识/过期/换成别的会话：不是错误，只是"不能续"——下面照常签发一张新的，
          // 前提仍然是 capability 已开启。
          renewed = probe.ok === true;
        }
        const wanted = Array.isArray(body?.purposes) ? body.purposes : undefined;
        const minted = queryTickets.mint({
          sessionId: sessionKeyValue,
          ...(wanted === undefined ? {} : { purposes: wanted }),
          provenance: hostAuthority.provenance(req),
        });
        if (minted.ok !== true) {
          sendJson(res, 400, { ok: false, code: minted.code, error: minted.reason });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          ticket: minted.ticket,
          expiresAt: minted.expiresAt,
          purposes: minted.purposes,
          renewed,
          note: 'issued only to an authenticated host browser owner; this read ticket is not approval of a write action',
        });
      },
    }),
    'computer-use: evidence ticket route',
  );

  scoped.effect(
    () => registerRoute({
      kind: 'exact',
      path: `${ROUTE}/evidence-content`,
      /**
       * A4：把一份**原存档**的字节交给页面。
       *
       * 只接受 `kind` + `id`，不接受路径：id 是能力，路径不是。属主校验用 store 自己的
       * `get(id,{sessionId})`；发送前用**严格**健康检查（不是列表缓存）确认"这就是那份东西"。
       * 只内嵌明确允许的图像；文本 artifact 走 JSON（页面用 textContent 呈现，不执行 HTML）。
       */
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, code: 'EVIDENCE_LOOPBACK_ONLY', error: 'evidence content is loopback-only' }); return; }
        if (String(req?.method ?? 'GET').toUpperCase() !== 'GET') { sendJson(res, 405, { ok: false, error: 'use GET' }); return; }
        let params = null;
        try { params = new URL(String(req?.url ?? ''), 'http://localhost').searchParams; } catch { params = null; }
        if (params === null) { sendJson(res, 400, { ok: false, error: 'could not read the query string' }); return; }
        const sessionValue = String(params.get('sessionKey') ?? params.get('session') ?? '');
        if (sessionValue === '') { sendJson(res, 400, { ok: false, code: 'EVIDENCE_SESSION_REQUIRED', error: 'sessionKey is required' }); return; }
        if (!requireEvidenceTicket(req, params, sessionValue, 'content', res)) return;
        const kind = String(params.get('kind') ?? 'deliverable');
        const id = String(params.get('id') ?? '');
        if (id === '') { sendJson(res, 400, { ok: false, code: 'EVIDENCE_ID_REQUIRED', error: 'id is required' }); return; }
        if (kind === 'artifact') {
          try {
            const summary = await artifacts.summarize({ id, sessionKey: sessionValue, maxBytes: Math.min(64 * 1024, Math.max(256, Number(params.get('head') ?? 2048))) });
            sendJson(res, 200, {
              ok: true,
              kind: 'artifact',
              id: summary.id,
              coverage: summary.coverage,
              sizeKnown: summary.sizeKnown,
              originalBytes: summary.originalBytes,
              returnedBytes: summary.returnedBytes,
              truncated: summary.truncated,
              range: summary.range,
              text: summary.text,
              note: 'this is a bounded head/tail summary; the text is data, never HTML',
            });
          } catch (error) {
            const code = String(error?.code ?? '');
            sendJson(res, code === 'ARTIFACT_NOT_FOUND' || code === 'ARTIFACT_EXPIRED' ? 404 : 410, { ok: false, code: code || 'ARTIFACT_UNAVAILABLE', error: String(error?.message ?? error) });
          }
          return;
        }
        if (kind !== 'deliverable') { sendJson(res, 400, { ok: false, code: 'EVIDENCE_KIND_INVALID', error: "kind must be 'deliverable' or 'artifact'" }); return; }
        const record = deliverables.get(id, { sessionId: sessionValue });
        if (record === null) {
          sendJson(res, 404, { ok: false, code: 'DELIVERABLE_UNKNOWN', error: 'unknown or expired deliverable for this conversation' });
          return;
        }
        const verdict = deliveryHealthCache.verify(record);
        if (verdict.health !== 'ok') {
          sendJson(res, 409, { ok: false, code: 'EVIDENCE_UNAVAILABLE', health: verdict.health, error: `this deliverable is ${verdict.health}; it is not shown as the original` });
          return;
        }
        const mediaType = String(record.mediaType ?? '');
        if (!/^image\/(png|jpeg|webp)$/i.test(mediaType)) {
          sendJson(res, 415, { ok: false, code: 'EVIDENCE_MEDIA_UNSUPPORTED', error: `refusing to inline ${mediaType || 'an unknown media type'}; only png/jpeg/webp images are shown in the page` });
          return;
        }
        try {
          const stream = createReadStream(record.path);
          // 发 headers 之前先确认文件打得开：一次"200 + 立刻断"会让页面把失败当成显示成功。
          await new Promise((resolve, reject) => {
            stream.once('open', resolve);
            stream.once('error', reject);
          });
          res.writeHead(200, {
            'content-type': mediaType,
            'content-length': Number(record.bytes ?? 0),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-disposition': `inline; filename="${String(record.id).replace(/[^A-Za-z0-9._-]/g, '')}"`,
          });
          stream.on('error', () => { try { res.destroy(); } catch { /* already gone */ } });
          stream.pipe(res);
        } catch (error) {
          sendJson(res, 410, { ok: false, code: 'EVIDENCE_UNREADABLE', error: String(error?.message ?? error) });
        }
      },
    }),
    'computer-use: evidence content route',
  );

  // 瘦身（P2-3 / P2-7）：/presentation 与 /trace 两条路由已删除。它们服务的展示证明账（requested →
  // served → rendered_visible）与全量 trace（JSONL 落盘 + 查询）没有保留的必要：附件仍可打开
  // （/deliverable、/evidence-content），失败原因改由有界的内存失败摘要提供（见 failures.mjs）。
  // 旧客户端如果仍来请求这两个路径，会得到宿主的通用 404，而不是一份看起来像"记录成功"的空账。

    // B9 / 已确认缺陷：`/artifact` 的路由对象过去是作为 **register 的第二个参数**传进来的。已安装的
    // `dsh-host-webserver` 的实现是 `register(route)`，第二个参数被静默忽略，而且那个对象还缺
    // `kind: 'exact'`——于是 `/artifact` 从来没有挂上，未知 id 得到的是宿主的通用 404（无
    // content-type），而不是这里的结构化 JSON 错误。两条路由现在各自一个 effect、各一次 register。
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/artifact`,
        // 方案 P1-9：回执明细的可读引用。只按 id 取（id 就是能力），不接路径；过期/未知一律 404。
        //
        // 方案 P1-1：读回也必须有界。`?head=<bytes>` 只要首尾摘要（默认 2 KiB，回执里带省略量与
        // 可取的字节区间），`?offset=<bytes>&max=<bytes>` 取其中一段。没给参数时行为不变（整份），
        // 因为既有调用方要的就是整份，而"悄悄改掉默认响应"是另一种撒谎。
        handler: async (req, res) => {
          let id = '';
          let head = 0;
          let offset = 0;
          let max = 0;
          let record = null, count = 20;
          try {
            const params = new URL(String(req?.url ?? ''), 'http://localhost').searchParams;
            id = params.get('id') ?? '';
            head = Number(params.get('head') ?? 0);
            offset = Number(params.get('offset') ?? 0);
            max = Number(params.get('max') ?? 0);
            record = params.has('record') ? Number(params.get('record')) : null;
            count = Number(params.get('count') ?? 20);
          } catch {
            id = '';
          }
          try {
            if (record !== null) {
              const page = await artifacts.records({id,startRecord:record,count,maxBytes:max>0?max:65536,capability:true});
              sendJson(res,200,{ok:true,...page});return;
            }
            if (Number.isFinite(head) && head > 0) {
              // 路由拿不到会话身份：id 本身随机、带 TTL，够当能力用；属主校验在会话内 `get` 时生效。
              const summary = await artifacts.summarize({ id, maxBytes: Math.min(64 * 1024, Math.max(256, head)) });
              sendJson(res, 200, {
                ok: true,
                id: summary.id,
                coverage: summary.coverage,
                sizeKnown: summary.sizeKnown,
                originalBytes: summary.originalBytes,
                originalChars: summary.originalChars,
                omittedBytes: summary.omittedBytes,
                returnedBytes: summary.returnedBytes,
                truncated: summary.truncated,
                range: summary.range,
                text: summary.text,
                note: 'this is a head/tail summary: the middle was not sent. Read it with ?offset=<range.startByte>&max=<bytes>.',
              });
              return;
            }
            if (Number.isFinite(offset) && Number.isFinite(max) && max > 0) {
              const window = await artifacts.range({ id, offset, maxBytes: Math.min(64 * 1024, Math.max(1, max)) });
              sendJson(res, 200, {
                ok: true,
                id: window.id,
                startByte: window.startByte,
                bytes: window.bytes,
                last: window.bytes < window.requestedBytes,
                text: window.text,
              });
              return;
            }
            // 路由拿不到会话身份：id 本身随机、带 TTL，够当能力用；属主校验在会话内 `get` 时生效。
            const read = await artifacts.open({ id });
            res.writeHead(200, {
              'content-type': 'application/x-ndjson; charset=utf-8',
              'content-length': Buffer.byteLength(read.text, 'utf8'),
              'cache-control': 'no-store',
            });
            res.end(read.text);
          } catch (error) {
            const code = String(error?.code ?? '');
            const status = code === 'ARTIFACT_NOT_FOUND' || code === 'ARTIFACT_EXPIRED' ? 404 : code === 'BAD_REQUEST' ? 400 : 410;
            sendJson(res, status, { ok: false, error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: artifact route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/action-table`,
        // 阶段 5：动作表给设置页/诊断页用。单独一条路而不是写进状态里，
        // 是因为它是**文档**，不是运行时事实；混在一起会让"这张表说了什么"和"现在发生了什么"分不清。
        handler: (req, res) => sendJson(res, 200, {
          ok: true,
          schema: 'dsh.computer-use.action-table/v1',
          actions: ACTION_TABLE,
          preview: previewPlan(),
        }),
      }),
      'computer-use: action table route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/visual-preview`,
        // 预览只演示动画：走的是与真实工具动作**同一条**活动消息，
        // 但不派发任何桌面输入，也不申请任何控制权限。
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'POST a { "kind": "pointer_click" } to preview an action' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const kind = String(body?.kind ?? '');
            const plan = previewPlan();
            if (kind === '' || !plan.some((entry) => entry.kind === kind)) {
              sendJson(res, 400, { ok: false, error: `unknown preview kind (${kind || 'empty'})`, kinds: plan.map((entry) => entry.kind) });
              return;
            }
            const supervisor = ensureIndicator({ companion: true });
            if (supervisor === null) {
              sendJson(res, 409, { ok: false, degraded: true, reason: 'the overlay helper is not enabled' });
              return;
            }
            try {
              await supervisor.start();
            } catch (error) {
              sendJson(res, 409, { ok: false, degraded: true, reason: String(error?.message ?? error) });
              return;
            }
            // helper 在旧版本里没有活动通道：明确说"这一代不支持预览"，不要报成功。
            if (supervisor.supportsActivity !== true) {
              sendJson(res, 409, { ok: false, degraded: true, reason: 'this helper build has no visual-activity channel' });
              return;
            }
            const applied = await supervisor.activity({ kind, phase: 'start', source: 'preview' });
            // 预览是"演示一次"：给一个短的收势，不留下持续的按住状态。
            setTimeout(() => { void supervisor.activity({ kind, phase: 'end', source: 'preview' }); }, 420).unref?.();
            sendJson(res, 200, {
              ok: true,
              schema: 'dsh.computer-use.visual-preview/v1',
              kind,
              applied: applied?.applied === true,
              feedbackId: applied?.feedbackId ?? null,
              feedbackClip: applied?.feedbackClip ?? null,
              // 说清楚这条路的边界：预览不证明真实输入能到、也不证明工具动作真的发生了。
              note: 'the preview only animates the character; it sends no desktop input and is not evidence that a real action works',
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: visual preview route',
    );

    pet.registerRoutes(scoped, { registerRoute, routePrefix: ROUTE, readJsonBody, sendJson });
    blessings.registerRoutes(scoped, { registerRoute, readJsonBody, sendJson });

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/visual-preferences`,
        handler: async (req, res) => {
          try {
            if (req.method === 'GET') {
              const prefs = visualPreferences.current;
              sendJson(res, 200, {
                ok: true,
                schema: 'dsh.computer-use.visual-preferences/v1',
                values: prefs.values,
                defaults: VISUAL_DEFAULTS,
                settingsRevision: prefs.revision,
                updatedAt: prefs.updatedAt,
                degraded: prefs.degraded,
                // "视觉已应用"不等于"任务已停止"：这里如实分开说。
                overlay: state.indicator === null ? { state: 'absent' } : { state: state.indicator.state, scope: state.indicatorScope?.scopeId ?? null },
              });
              return;
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req);
              const patch = body?.values ?? body ?? {};
              const saved = visualPreferences.save(patch);
              let applied = null;
              let applyError = null;
              if (state.indicator !== null && (state.indicator.state === 'active' || state.indicator.state === 'ready')) {
                try {
                  const result = await state.indicator.setVisualPreferences(saved.values, saved.revision);
                  state.indicatorPreferenceRevision = saved.revision;
                  applied = { revision: result?.settingsRevision ?? saved.revision, applied: result?.applied === true };
                } catch (error) {
                  applyError = String(error?.message ?? error);
                }
              }
              // 伴随开关是独立消息：设置面板一改就推，别等下一次电脑控制（方案 3.5 的"立即生效"）。
              let companion = null;
              if (Object.prototype.hasOwnProperty.call(patch, 'cursorCompanion') || companionRequested()) {
                const result = await applyCompanionPreferences('settings');
                companion = result?.ok === true ? result.applied : { applied: false, error: String(result?.error ?? result?.reason ?? '') };
              }
              if (Object.hasOwn(patch, 'reducedMotion')) pet.refreshOnReducedMotion();
              if (Object.hasOwn(patch, 'overlayDisplayMode') || Object.hasOwn(patch, 'backgroundOverlay')) await refreshIndicator();
              sendJson(res, 200, {
                ok: true,
                values: saved.values,
                settingsRevision: saved.revision,
                rejected: saved.rejected,
                applied,
                applyError,
                companion,
                note: 'visual settings apply to the overlay only; the Esc cancel path and the operation banner are not affected',
              });
              return;
            }
            sendJson(res, 405, { ok: false, error: 'use GET or POST' });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
      'computer-use: visual preferences route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/state`,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            if (req.method === 'GET') {
              sendJson(res, 200, statePayload(url.searchParams.get('sessionId') ?? undefined));
              return;
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req);
              hostAuthority.provenance(req);
              const sessionId = body.sessionId ?? url.searchParams.get('sessionId') ?? undefined;
              if (typeof body.enabled !== 'boolean') {
                sendJson(res, 400, { ok: false, error: 'enabled must be a boolean' });
                return;
              }
              if (sessionId === undefined || sessionId === null || String(sessionId) === '') {
                sendJson(res, 400, { ok: false, error: 'sessionId is required' });
                return;
              }
              if (lineageFor(sessionId).isSubagent) {
                return sendJson(res, 403, { ok: false, code: 'SUBAGENT_GRANT_FORBIDDEN', error: '请在父会话管理子代理权限。' });
              }
              if (body.allowSubagents !== undefined && (typeof body.allowSubagents !== 'boolean' ||
                  subagentPolicy.current.grantScope !== 'per-session-opt-in')) {
                return sendJson(res, 400, { ok: false, error: '仅按会话授权策略接受 allowSubagents。' });
              }
              if (!SUPPORTED && body.enabled === true) {
                sendJson(res, 409, { ok: false, error: UNSUPPORTED_REASON, supported: false });
                return;
              }
              // 方案「共用的会话接口」第 1 条：`POST {sessionId, enabled, mode?}`。旧客户端省略 mode 时，
              // 已有会话保留它原来的模式（默认 legacy），不因为一次开启被悄悄改成别的东西。
              const requestedMode = typeof body.mode === 'string' && body.mode !== '' ? String(body.mode) : null;
              if (requestedMode !== null && !EXECUTION_MODES.includes(requestedMode)) {
                sendJson(res, 400, { ok: false, error: `mode must be one of ${EXECUTION_MODES.join(', ')}`, modes: [...EXECUTION_MODES] });
                return;
              }
              // 模式可用性按**证据**判定（见 internal/background-gate.mjs 的 MODE_AVAILABILITY）：
              // 没后端就明说不能开，不把"代码写完了"当成"能开了"。
              if (requestedMode !== null) {
                const availability = modeAvailability(requestedMode, requestedMode === 'app-background' ? {ok:existsSync(connectorExe), reason:'缺少子会话启动器'} : null);
                if (availability.ok !== true) {
                  ctx.logger?.warn?.('computer-use: session %s asked for mode %s, refused (%s)', sessionKey(sessionId), requestedMode, availability.code);
                  sendJson(res, 409, { ok: false, error: availability.reason, code: availability.code, requestedMode, ...statePayload(sessionId) });
                  return;
                }
              }
              if (body.enabled === true) {
                // 模式切换排在授权之前：先按旧代次把新派发关掉、等在途动作收尾、推进代次，再启用新模式。
                // 切换失败就不改模式，也不假装成功（方案第 2 条）。
                if (requestedMode !== null) {
                  const switched = await modes.switchMode({
                    sessionId,
                    mode: requestedMode,
                    timeoutMs: Number.isFinite(Number(config?.modeSwitchTimeoutMs)) && Number(config.modeSwitchTimeoutMs) > 0
                      ? Number(config.modeSwitchTimeoutMs)
                      : 5_000,
                    reason: 'the user chose an execution mode',
                    drain: async () => {
                      const key = sessionKey(sessionId);
                      execution.beginStop(key);
                      sessions.advanceEpoch(key);
                      const stoppedChildren = await stopChildren(sessions.descendants(key), 'execution mode is changing');
                      let cancelled = stoppedChildren + execution.abort(key, 'execution mode is changing');
                      try {
                        cancelled += state.backend?.cancelSession?.(key, 'execution mode is changing') ?? 0;
                      } catch {
                        // 在途计数的取消是尽力而为：拿不到就当 0，不把一次成功的切换说成失败。
                      }
                      execution.endStop(key);
                      // 旧批准、旧 ref、旧排队写入都不能跨代使用：换代次的同时把它们清掉。
                      await idlePilot.stop(key);
                      taskbarViews.close(key);
                      withdrawForeground(String(sessionId));
                      foregroundApprovals.clearGeneration({ sessionId });
                      const closing = await closeManagedHeadless(key, 'execution mode changed');
                      if (closing.attempted && !closing.closed) throw Error(closing.note || '后台浏览器退出尚未确认');
                      disposeBrowserSessionsFor(key);
                      return { cancelled, confirmed: true };
                    },
                  });
                  if (switched.ok !== true) {
                    ctx.logger?.warn?.('computer-use: session %s mode -> %s was not applied (%s)', sessionKey(sessionId), requestedMode, String(switched.code ?? ''));
                    sendJson(res, 409, {
                      ok: false,
                      error: `执行模式没有切换：${String(switched.code ?? 'MODE_UNKNOWN')}`,
                      mode: switched,
                      ...statePayload(sessionId),
                    });
                    return;
                  }
                }
                sessions.grant(sessionId);
                const descendants = sessions.descendants(sessionId);
                if (body.allowSubagents !== undefined) {
                  sessions.allowSubagents(sessionId, body.allowSubagents);
                  if (body.allowSubagents === false) await stopChildren(descendants, 'parent withdrew subagent permission');
                }
                visibility.syncAll(descendants);
                state.standbyIndicatorOwner = sessionKey(sessionId);
                await refreshIndicator();
                // Turning it on is also what un-hides the tool schemas for that session.
                // `activate` and not a bare `sync(agentOf(...))`: when no live agent is
                // registered for this session the restriction is lifted anyway. A chip the
                // user has switched on must not be able to leave its tools hidden just
                // because the agent was never registered (see schema-visibility.mjs).
                const visibilityAfter = visibility.activate(sessionKey(sessionId));
                try { ctx.emit?.('system-prompt/change'); } catch {}
                ctx.logger?.info?.('computer-use: session %s grant -> true (schemas %s)', sessionKey(sessionId), SUPPORTED ? visibilityAfter : 'n/a');
                // Turning the capability on is the moment the user has said yes; get
                // the worker ready now rather than inside the model's first click.
                // 纯网页后台是例外：后台承诺是"不碰主桌面"，先起一个桌面 worker 就把承诺变成了
                // "起来了但没动"——在证据上不是一回事，所以这个模式按需再起（方案附录第 5 条）。
                if (modes.resolve(sessionId).strictBackground !== true) warmBackend();
                // 复核第 2 条：开启这一步同时签发一张证据票据，只交给这一次应答。读 trace / 交付列表要用它；
                // 会话 id 谁都能有，票据只发给做过"开启"的人。作废随撤销（下面那条路径）。
                // 复核第 2 条：票据证明"请求来自这台机器"，不证明"某个人类批准了"。把来源记在票据上（`/status` 会报），
  // 而不是让它靠读者猜——否则一张 curl 拿到的票会被当成批准。
  const evidenceTicket = queryTickets.mint({
    sessionId,
    provenance: hostAuthority.provenance(req),
  });
                sendJson(res, 200, {
                  ...statePayload(sessionId),
                  toolSchemas: SUPPORTED ? visibilityAfter : null,
                  ...evidenceTicket.ok === true
                    ? { evidenceTicket: { ticket: evidenceTicket.ticket, expiresAt: evidenceTicket.expiresAt, purposes: evidenceTicket.purposes, how: 'send it as ?ticket= or the x-computer-use-ticket header; a sessionKey alone is a filter, not a proof of ownership' } }
                    : { evidenceTicket: null, evidenceTicketError: evidenceTicket.reason },
                });
                return;
              }
              // Turning it off is a stop, not a bookkeeping change: revoke, cancel what is
              // in flight, and unwind what the worker is still holding — and only report
              // the new state once that has actually happened.
              const outcome = await revokeSession(sessionId, 'the user turned 电脑操作 off');
              // 停止同时也是模式的终点：`revokeSession` 已经推进代次并清掉前台许可（见它自己的收尾）。
              // …and with the capability off, its schemas stop riding along in every request.
              const visibilityAfter = visibility.deactivate(sessionKey(sessionId));
              try { ctx.emit?.('system-prompt/change'); } catch {}
              ctx.logger?.info?.('computer-use: session %s grant -> false (%d cancelled, %d released)%s', sessionKey(sessionId), outcome.cancelled, outcome.released.length, outcome.error === '' ? '' : `, release failed: ${outcome.error}`);
              sendJson(res, 200, { ...statePayload(sessionId), toolSchemas: SUPPORTED ? visibilityAfter : null, revoked: { cancelled: outcome.cancelled, released: outcome.released, releaseState: outcome.releaseState ?? 'unknown', error: outcome.error === '' ? null : outcome.error, revokedTickets: outcome.revokedTickets ?? 0, revokedForeground: outcome.revokedForeground ?? 0 } });
              return;
            }
            sendJson(res, 405, { ok: false, error: 'use GET or POST' });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
      'computer-use: state route',
    );


    // 主桌面前台许可的回传口（方案「在当前 agent 对话中批准」第 2 条：复用待办与单次票据，让宿主的
    // 对话选项回调携带 pendingActionId 与用户真实选择）。三个动词就是三种事实：读还剩什么、答一次、
    // 撤回「一直批准」。只有真实用户的选择能建立许可，所以 POST 的来源固定记为 `host`。
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/foreground`,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            const sessionId = String(url.searchParams.get('sessionId') ?? url.searchParams.get('session') ?? '');
            if (!sessionId) return sendJson(res, 400, { ok: false, error: 'sessionId required' });
            if (req.method === 'GET') {
              const summary = foregroundApprovals.summary(sessionId);
              summary.pending = summary.pending.filter(item => foregroundDialogs.owns(item.pendingActionId, sessionId));
              sendJson(res, 200, { ok: true, sessionId, ...summary, mode: modes.snapshot(sessionId) });
              return;
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req);
              const pendingId = String(body?.pendingActionId ?? '');
              if (!foregroundDialogs.owns(pendingId, sessionId) || (body?.sessionId && body.sessionId !== sessionId))
                return sendJson(res, 409, { ok: false, error: '这个步骤已结束或不属于当前对话。' });
              const decided = foregroundApprovals.decide({
                pendingActionId: String(body?.pendingActionId ?? ''),
                choice: String(body?.choice ?? ''),
                sessionId: body?.sessionId === undefined || body.sessionId === null ? sessionId : String(body.sessionId),
                source: 'host',
              });
              if (decided.ok) foregroundDialogs.finish(pendingId, body.choice);
              const summary = foregroundApprovals.summary(sessionId);
              sendJson(res, decided.ok === true ? 200 : 409, { ...decided, ...summary });
              return;
            }
            if (req.method === 'DELETE') {
              const taskId = url.searchParams.get('taskId');
              const revoked = withdrawForeground(sessionId, taskId ?? undefined);
              sendJson(res, 200, { ok: true, ...revoked, ...foregroundApprovals.summary(sessionId) });
              return;
            }
            sendJson(res, 405, { ok: false, error: 'use GET (read), POST (decide) or DELETE (revoke)' });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
      'computer-use: foreground approval route',
    );

    // 轻量兼容路由：实时后台画面已统一走侧边栏高速流（/app-stream 与 /browser-stream）。
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/watch`,
        handler: async (req, res) => {
          const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
          const sessionId = String(url.searchParams.get('sessionId') ?? url.searchParams.get('session') ?? '');
          if (sessionId === '') {
            sendJson(res, 400, { ok: false, error: 'sessionId is required' });
            return;
          }
          if (req.method === 'GET' || req.method === 'DELETE') {
            sendJson(res, 200, {
              ok: true,
              sessionId,
              items: [],
              readOnly: true,
              note: '后台实时画面已统一在右侧边栏「后台应用 / 后台浏览器」高速流展示。',
            });
            return;
          }
          sendJson(res, 405, { ok: false, error: 'watch is read-only: use GET or DELETE' });
        },
      }),
      'computer-use: watch route',
    );

    // 方案第 111–120 行十条验收用例的**只读**入口：跑一次并回结构化结果。
    // 它不锁屏、不注销、不断网；条件不具备的用例一律 `NOT RUN` 并带具体缺失。
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/acceptance`,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'acceptance is read-only: use GET' });
              return;
            }
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            if (url.searchParams.get('preflight') === '1') {
              sendJson(res, 200, { ok: true, preflight: acceptance.preflight() });
              return;
            }
            const only = String(url.searchParams.get('only') ?? '')
              .split(',')
              .map((one) => one.trim())
              .filter((one) => one !== '');
            const result = await acceptance.run(only.length === 0 ? {} : { only });
            // 存一份快照：`progress-view` 只吃"已经跑出来的结果"，不会替谁去跑。
            state.lastAcceptanceResult = result;
            sendJson(res, 200, result);
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
      'computer-use: acceptance route',
    );

    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/probe`,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            const sessionId = url.searchParams.get('sessionId') ?? undefined;
            const instance = await ensureBackend();
            const info = await instance.request('ping', {}, { timeoutMs: startTimeoutMs });
            // The pacing policy and the transport's long-tail counters ride along, because
            // both decide how a call feels and neither is visible from a capture: a policy
            // that still polls for five seconds, and a queue that has been timing out and
            // restarting the worker, look the same from the outside otherwise.
            const pacing = await instance.request('pacing', {}, { timeoutMs: startTimeoutMs }).then((report) => report.after, () => null);
            // §7.4 item 7: the COM boundary's own census. Whether a long session accumulates
            // UI Automation objects is a number here rather than a guess in a comment.
            const health = await instance.request('health', {}, { timeoutMs: startTimeoutMs }).catch(() => null);
            sendJson(res, 200, {
              ok: true,
              enabled: isEnabled(sessionId),
              dpi: info.dpi,
              screens: info.screens,
              virtual: info.virtual,
              cursor: info.cursor,
              pacing,
              comObjects: health?.comObjects ?? null,
              transport: instance.stats ?? null,
              outstanding: instance.outstanding ?? 0,
            });
          } catch (error) {
            sendJson(res, 503, { ok: false, error: backendMessage(error) });
          }
        },
      }),
      'computer-use: backend probe route',
    );

    // 瘦身（E1）：/modules 路由已删除。运行时模块管理展示没有任何消费者，宿主的插件加载系统仍在
    // 原处；这里不再提供"现在有什么扩展"的第二份答案。

    // 只读自检：不启动 worker、不碰桌面、不改状态，所以用户报告问题的当下就能跑。
    // 它存在的理由见 internal/doctor.mjs 的文件头——这一类故障的特征就是"界面上什么都没有"。
    scoped.effect(
      () => registerRoute({
        kind: 'exact',
        path: `${ROUTE}/doctor`,
        handler: async (req, res) => {
          try {
            const release = await releaseCheck.ensure();
            const { collectDoctorReport } = await import('../doctor.mjs');
            const url = new URL(req.url ?? ROUTE, 'http://127.0.0.1');
            const sessionId = url.searchParams.get('sessionId') ?? undefined;
            const report = collectDoctorReport({
              mode: 'host',
              supported: SUPPORTED,
              platform: process.platform,
              version: VERSION,
              packageRoot: PACKAGE_ROOT,
              host,
              release,
              defaultEnabled,
              registrationFailures,
              registeredToolNames,
              schemaVisibility: {
                enabled: visibility.enabled,
                liveAgents: visibility.liveAgentCount(),
                restrictedSessions: visibility.restrictedCount(),
              },
              backend: state.backend === null
                ? null
                : {
                  started: true,
                  alive: state.backend.alive,
                  generation: state.backend.info?.generation ?? null,
                  pid: Number(state.backend.info?.pid ?? 0),
                },
              hideToolSchemasWhenOff: config.hideToolSchemasWhenOff !== false,
              // 覆盖层的事实：开关、helper 路径与是否存在、当前状态、首帧耗时。
              indicator: {
                enabled: indicatorEnabled,
                state: state.indicator === null ? 'absent' : state.indicator.state,
                scope: state.indicatorScope?.scopeId ?? null,
                firstPresentMs: state.indicatorScope?.firstPresentMs ?? state.lastFirstPresentMs,
                helperFound: existsSync(indicatorExePath),
                helperPath: indicatorExePath,
                helperSource: indicatorExeSource,
                protocolVersion: INDICATOR_PROTOCOL_VERSION,
                companionRequested: companionRequested(),
                companionApplied: state.lastCompanion,
                character: state.lastCharacterHealth,
                ...(state.indicator === null ? {} : state.indicator.consultation),
                ...(state.lastCharacterHealth === null ? {} : { deliveryState: state.lastCharacterHealth.deliveryState ?? null }),
              },
              // 这份报告长在宿主进程里，所以 peer 依赖那一条在这里才是真判定。
              insideHost: true,
              // 复核第 2 条：诊断页是**人**看的地方，所以"票据不是批准"这句话必须出现在这里，
              // 而不是只躺在 `/status` 的一个字段里。
              evidenceTickets: queryTickets.describe(),
            });
            sendJson(res, 200, {
              ...report,
              // 离线两件事：宿主活着时 doctor 能拿到工具与后端的事实；宿主**起不来**时，
              // 唯一还能读的只有 profile 目录与崩溃报告。这两块各自有模块、之前谁也没接。
              offline: (() => {
                try {
                  // 配置里没写 profile（或写成空串）时，用宿主自己的 profile 目录（`DSH_PROFILE_DIR`）：
                  // 否则这一块永远 requested:false —— 等于一个永远不看现场的检查。
                  // 注意 `??` 不会跳过空串，所以这里显式挑第一个非空值。
                  // 顺序：查询串（这一次问的）→ 配置（这个 profile 的）→ 宿主环境变量。
                  // 查询串排第一，是因为"我想查另一个 profile"不该逼人去改配置再重载。
                  const hint = [url.searchParams.get('profile'), config?.profile, config?.profileName, process.env.DSH_PROFILE_DIR]
                    .map((value) => (typeof value === 'string' ? value.trim() : ''))
                    .find((value) => value !== '') ?? '';
                  // 这份检查会同步读 profile 的 package.json 与 patch 文件；一个被轮询的诊断页
                  // 不该每几百毫秒去读一次磁盘。按"问的是谁"缓存 5 秒——同一份 profile 的重复追问
                  // 用同一份结论，换一个 profile 立刻重算。
                  let offline;
                  const offlineCacheMs = Number(config?.offlineCacheMs ?? 5000);
                  if (offlineCacheMs > 0 && state.offlineCache.key === hint && Date.now() - state.offlineCache.at < offlineCacheMs) {
                    offline = state.offlineCache.value;
                  } else {
                    offline = inspectProfile({ profile: hint, pluginRoot: PACKAGE_ROOT });
                    state.offlineCache = { key: hint, at: Date.now(), value: offline };
                  }
                  // 结论先行：读的人不该为了"有没有问题"去遍历 findings 数组。
                  // `PROFILE_EXTRA_MOUNT`（用户 patch 与 bundle 各插一行）正是"重复注册路由"的来源，必须显眼。
                  const findings = Array.isArray(offline.findings) ? offline.findings : [];
                  const fatal = findings.filter((one) => one.level === 'fatal');
                  const warn = findings.filter((one) => one.level !== 'fatal');
                  return {
                    ...offline,
                    summary: {
                      fatal: fatal.length,
                      warn: warn.length,
                      codes: [...new Set(findings.map((one) => String(one.code ?? '')))],
                    },
                    ...(fatal.length === 0 && warn.length === 0 ? {} : {
                      note: fatal.length > 0
                        ? `profile 检查发现 ${fatal.length} 个致命问题：${fatal.map((one) => one.code).join(', ')}`
                        : `profile 检查发现 ${warn.length} 个提醒：${warn.map((one) => one.code).join(', ')}`,
                    }),
                  };
                } catch (error) {
                  return { requested: false, dir: '', findings: [{ level: 'warn', code: 'PROFILE_INSPECT_FAILED', message: String(error?.message ?? error), action: '这一项失败不影响其它项；要查 profile 请显式指定路径' }], dependencies: {}, bundles: [], patch: null, coreCopies: [] };
                }
              })(),
              diagnostic: (() => {
                const reportPath = url.searchParams.get('report');
                if (reportPath === null || reportPath === '') return null;
                // 回环接口也不该变成"读任意文件"的通道：只允许用户自己的目录下的报告（先 resolve 再校验相对路径边界）。
                const allowedRoots = [homedir(), String(process.env.LOCALAPPDATA ?? ''), String(process.env.DSH_HOME ?? '')]
                  .filter((one) => one !== '')
                  .map((one) => resolve(one));
                const resolvedReport = resolve(reportPath);
                const inside = allowedRoots.some((root) => {
                  const rel = relative(root.toLowerCase(), resolvedReport.toLowerCase());
                  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
                });
                if (!inside) {
                  return { ok: false, code: 'REPORT_PATH_REFUSED', path: reportPath, reason: '报告的路径必须在你自己的目录下（家目录 / LOCALAPPDATA / DSH_HOME）' };
                }
                try {
                  const text = readFileSync(resolvedReport, 'utf8').slice(0, MAX_REPORT_BYTES);
                  return { ...parseDiagnosticReport(text), path: resolvedReport };
                } catch (error) {
                  return { ok: false, code: 'REPORT_UNREADABLE', path: resolvedReport, reason: String(error?.message ?? error) };
                }
              })(),
              session: sessionId === undefined
                ? null
                : {
                  sessionId,
                  enabled: SUPPORTED && isEnabled(sessionId),
                  toolSchemas: visibility.toolSchemaState(sessionKey(sessionId)),
                },
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
          }
        },
      }),
      'computer-use: doctor route',
    );



    // 可选扩展的管家（方案 4.21）。这条路由只说"现在有什么、宿主支持什么"——不提供任何安装/卸载入口，
    // 因为方案要求管理入口只给用户设置服务，不注册成模型可调用的工具。

  });
}
