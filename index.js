import { registerDesktopTools } from './internal/tools/desktop-tools.mjs';
import { mountWebRoutes } from './internal/routes/web-routes.mjs';
import { attestCdpIdentity } from './internal/cdp-identity.mjs';
// 方案 v2.1 §5.3：三条读路径的并发安全分类器。声明加在工具描述符上（`isConcurrencySafe`），
// 判据与"哪些参数才安全"集中在一个模块里，测试和 probe 用的是同一份实现。
import { isParallelWindowsRead, isParallelWindowScreenshot, isParallelTargetText, isExclusiveWrite, PARALLEL_READ_CONTRACT } from './internal/parallel-reads.mjs';
// 方案 v2.1 §6.1：`interaction_mode` 的执行预设（只补缺省值，没有任何常驻状态）。
import { resolveInteractionDefaults, describeInteractionPreset, normalizeInteractionMode } from './internal/interaction-preset.mjs';
import { createHostAuthority } from './internal/host-authority.mjs';
import { boundedStage } from './internal/bounded-stage.mjs';
/**
 * Host half of dsh-computer-use-ljl454 — the "电脑操作" capability.
 *
 * It owns three things:
 *   1. a lazy singleton PowerShell backend (screenshots, SendInput, UI Automation);
 *   2. the `computer_*` tools the model calls, each gated on a per-Session grant;
 *   3. two small JSON routes the composer chip uses to read and flip that grant.
 *
 * The grant is deliberately per Session and off by default. Handing a model the
 * mouse and keyboard is a bigger step than reading files, so it is something the
 * user turns on for one conversation and can turn off again, which is exactly
 * what the chip in the composer expresses.
 */
import { importHostModule, describeHostEntry } from './internal/host-packages.mjs';
import { readConnectedChild, readDesktopCursor, readInputDesktop } from './internal/windows-desktop.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, lstatSync, existsSync, createReadStream, rmSync } from 'node:fs';
import { execFile, spawn as spawnProcess } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PowerShellBackend, ComputerUseBackendError } from './backend/bridge.js';
import { prepareNativeExecutable } from './internal/native-runtime.mjs';
import { registerBrowserTools, resolveBrowserTab } from './internal/browser-tools.mjs';
// `resolveBrowserTab` 的实现已经搬到 internal/browser-tools.mjs（选页只有一个实现）；入口继续
// 导出同一个名字，批准侧（enforceActionDecision）和外部探针读到的符号不变。
export { resolveBrowserTab };
import { applyAppLaunch } from './internal/app-launch.mjs';
// 方案 P1-5 / P1-1 / P1-9 的三个基础模块。它们只做纯计算，不碰 worker：指标怎么算、长文本怎么截、
// 返回怎么分页，都不该和一条命令的派发路径纠缠在一起，否则每次改预算都要重新论证派发顺序。
// 瘦身（P1-5）：常驻延迟直方图（internal/metrics.mjs）已删除。
// 瘦身（P1-5）：常驻延迟直方图（internal/metrics.mjs）已删除。
import { headTail } from './internal/head-tail.mjs';
import { createReturnBudget, createSnapshotStore, fitRecords } from './internal/return-budget.mjs';
import { compilePolicy, decide as decideAppPolicy, describePolicy } from './internal/policy.mjs';
// 方案 P1-7 / P1-8：重试计划与轮次生命周期。都只回答"这一步该不该继续"，不碰后端句柄。
import { retryPlan, awaitRetry, describeRetryPolicy } from './internal/retry.mjs';
import { createLifecycle, turnIdOf } from './internal/lifecycle.mjs';
// 方案 P0-4：动作决策轴与批准票据。两个模块都是纯逻辑：一个回答"这个动作是什么、需要什么"，
// 一个回答"这张票是不是为这个动作发的、还能不能用"。
import { ACTION_DECISIONS, normalizeIntent, targetFingerprint, decideAction, sameTarget, describeActionDecisions } from './internal/action-decision.mjs';
import { createApprovalStore } from './internal/approval-store.mjs';
// 瘦身（P1-4）：版本化 DTO 的**影子**登记表已删除；host 权威表（下面两行）是唯一权威。
import { createHostRegistry } from './internal/host-authority-registry.mjs';
import { createHostFrameAuthority, gateFrameUse, landingScope, recheckFrameAgainstLive } from './internal/frame-authority.mjs';
import { createHostElementAuthority, dryValidate, checkDispatch, createWindowMemory } from './internal/element-authority.mjs';
// 方案 P0-5 / P1-6：进程实例身份（pid + 创建时间 + 映像路径 + 签名），宿主侧缓存带年龄。
import { IDENTITY_COMMAND, createIdentityCache, normalizeIdentity } from './internal/process-identity.mjs';
// 方案 P0-5：实例视图 + 使用统计 + 唯一解析。
import { resolveInstance, viewApps } from './internal/app-view.mjs';
// 方案 P1-4 的 R6：角色与只读白名单（observer 不接受任何会发输入的命令）。
import { commandAllowed, describeRole, roleOf } from './internal/role-policy.mjs';
// 复核第 2 条：证据查询的所有者票据。`sessionKey` 是筛选条件，不是身份认证。
import { createQueryTickets, TICKET_CODES } from './internal/query-tickets.mjs';
// 方案 P1-4 的 R6：读类命令可以走一个只读 worker，卡死也不牵连宿主的存活与停止。
import { createObserverInstance } from './internal/observer-instance.mjs';
// 方案 P2-8：声明层收窄、目录搬到 computer_help（同一份 schema 生成，不各写一份）。
import { compactBatchOptions, compactStepsSchema, describeBatch, describeSteps } from './internal/advertise.mjs';
import { compactToolDescriptions } from './internal/description-copy.mjs';
// 瘦身（P2-3）：browser-before / trace-store / trace-spill / trace-resources / desktop-before 已删除。
// 动作前采样、全量 trace 与证据装配都不再随包运行；派发前必需的检查留在各自的门禁里。
import { summarizeUiTextFields } from './internal/ui-text-summary.mjs';
// 方案 §7.4：文本-only 观察什么时候可以走 worker 的定向文本读（判定单独成模块，便于逐条测）。
import { shouldUseTargetedText } from './internal/text-targeted.mjs';
import { buildFrame, targetIdentity } from './internal/registry-dtos.mjs';
// 方案 P0-1 / K02：provider（怎么取像素）与 surface（观察什么）是两件事。规则模块决定谁答，
// 公共 capture 只负责把决定执行完并把"知道什么/不知道什么"写进回执。
import { normalizeProvider, backendRequestFor, classifyWgcFailure, resolveGeometry, captureReceipt, worthFallbackToWgc, describeRefusal } from './internal/capture-provider.mjs';
import { selectCaptureBackend } from './internal/capture-backend.mjs';
// 方案 K01 / 4.3：一次公开调用只有一个预算。准入、排队、启动、采集、编码、附件、重试都从同一个
// 单调时钟截止时间里花，任何阶段都不许把剩余时间"至少补到一秒"。
import { createCallContext, createDeadlineError, monotonicClock, resolveTotalBudget, DEADLINE_CODE } from './internal/call-context.mjs';
// 方案 P2-6：按需自述。文档的内容来自同一份规则表，不手抄第二份。
import { createDocumentation, TOPICS as DOC_TOPICS } from './internal/documentation.mjs';
// 方案 P0-2：图像 detail 与字节预算。策略在这里，像素仍在 worker 里生成。
import { planCapture, nextAttempt, budgetReceipt, nativeEncodingReceipt, normalizeDetail, DEFAULT_MAX_EDGE, DEFAULT_MAX_BYTES, MAX_REENCODES } from './internal/image-budget.mjs';
// 瘦身（P2-3）：审计轨迹（internal/audit.mjs）已删除。
// 方案 P2-7：交付物。复制到独立目录、有 id/hash/期限，并通过插件自己的路由可打开。
import { createDeliverableStore } from './internal/deliverables.mjs';
// 方案 P2-7：交付列表（按会话归属、带健康状态与展示计数）。
import { describeDeliveries, createDeliveryHealthCache, decodeDeliveryCursor } from './internal/delivery-list.mjs';
import { createArtifactStore } from './internal/artifact-store.mjs';
import { compactReceipt, planReceiptBudget } from './internal/receipt-budget.mjs';
import { appIdentityFor, foldWindowsByApp } from './internal/app-identity.mjs';
import { resolveAppTarget, revalidateWindow } from './internal/app-resolver.mjs';
import { summariseFields } from './internal/field-summary.mjs';
import { CONFIRM_LEVELS, classifyCall, createConfirmations, gatedKinds } from './internal/confirm-policy.mjs';
import { CONFIRM_PANEL_PATH, isLoopbackRequest, renderConfirmPanel } from './internal/confirm-panel.mjs';
import { changeLevel, describeLevel } from './internal/confirm-levels.mjs';
import { createWriteLease } from './internal/write-lease.mjs';
import { createWriteLog, WRITE_OUTCOMES } from './internal/write-log.mjs';
// 后台执行模式（方案「共用的会话接口和工具范围」＋「在当前 agent 对话中批准使用主桌面」）。
import { createExecutionModes, DEFAULT_BACKGROUND_MODE, EXECUTION_MODES, isAppBackground, isWebBackground } from './internal/execution-mode.mjs';
import { createForegroundDialogs } from './internal/foreground-dialog.mjs';
import { withPrivateDesktop } from './internal/private-desktop.mjs';
import { createIdleSessions } from './internal/idle-session.mjs';
import { APP_OPEN_TIMEOUT_MS, createChildSessionProvisioner } from './internal/child-session-provisioner.mjs';
import { createTaskbarViews } from './internal/taskbar-view.mjs';
import { createBackgroundBrowserControl, readBackgroundFrame } from './internal/background-view.mjs';
import { createBrowserStreamHub } from './internal/browser-stream.mjs';
import { createAppStreamHub } from './internal/app-stream.mjs';
import { createStreamWsServer } from './internal/stream-ws.mjs';
import { generateHumanTrajectory } from './internal/mouse-trajectory.mjs';
import { createForegroundApprovals } from './internal/foreground-approval.mjs';
import { createEnvironmentBindings } from './internal/environment-binding.mjs';
import { createAppSessions } from './internal/app-session.mjs';
import { resolveWin32App } from './internal/background-apps.mjs';
import { isBackgroundGuiRequest, isBackgroundLaunchRequest, blocksBackgroundShell } from './internal/background-shell-guard.mjs';
import { createAppSessionTool } from './internal/app-session-tool.mjs';
import { createChildSessionReadiness, shouldAdvertiseAppBackground, shouldUseForegroundFallback } from './internal/child-session-readiness.mjs';
import { gateForeground, needsMainDesktop, surfaceFor, foregroundRefusal, foregroundOutput, markForegroundReceipt, dispatchRefusal, modeAvailability } from './internal/background-gate.mjs';
// 第二阶段：无头实例生命周期、CDP 探针、严格派发许可、子会话能力探针。
import { createHeadlessInstances } from './internal/headless-instance.mjs';
import { probeCdpEndpoint } from './internal/cdp-probe.mjs';
import { createStrictDispatch } from './internal/strict-dispatch.mjs';
import { decideEndpoint } from './internal/browser-endpoint.mjs';
import { createWebPolicy } from './internal/web-policy.mjs';
import { createGuestBridge } from './internal/guest-bridge.mjs';
import { createGuestDelivery } from './internal/guest-delivery.mjs';
import { createEnvironmentPolicy } from './internal/environment-policy.mjs';
import { createEnvironmentOps } from './internal/environment-ops.mjs';
import { createParentState, resolveParentStateExecutable } from './internal/parent-state.mjs';
import { createAcceptance } from './internal/acceptance.mjs';
import { createSubmitGuard } from './internal/submit-guard.mjs';
import { createProgressView } from './internal/progress-view.mjs';
import { createStepDispatch } from './internal/guest-step-dispatch.mjs';
import { hashCanonical } from './internal/action-decision.mjs';
import { closeHeadlessForSession } from './internal/headless-close.mjs';
import { createExitWaiter } from './internal/generation.mjs';
import { createChildSessionProbe, createNativeProbeRunner, resolveProbeExecutable } from './internal/child-session-probe.mjs';
import { mergeObservation } from './internal/observation-merge.mjs';
import { planParallelObservation } from './internal/parallel-observation.mjs';
// 瘦身（P2-3）：batch before 应答者（internal/batch-before-responder.mjs）已删除。
import { inspectProfile } from './internal/profile-check.mjs';
import { MAX_REPORT_BYTES, parseDiagnosticReport } from './internal/diagnostic-report.mjs';
// 方案 P2-2：CDP 事件游标。动作之后"发生了什么"用它回答，而不是再拍一张图。
import { createBrowserEvents } from './internal/browser-events.mjs';
// 方案 P2-5（显隐部分）：只控制本插件启动的那个浏览器窗口，且只恢复自己隐藏过的。
import { createBrowserWindowControl, matchWindowToBounds, restoreRecorded } from './internal/browser-window.mjs';
import { createBrowserWindowStore } from './internal/browser-window-store.mjs';
import {
  browserExecutableCandidates,
  ensureProfileDir,
  planManagedLaunch,
  planStrictHeadlessLaunch,
  readManagedEndpoint,
  resolveBrowserExecutable,
  waitForWindowRow,
} from './internal/browser-instance.mjs';
import {
  WORKER_PATH,
  workerBuildOnDiskAsync,
  buildReadsCount,
  setBuildCacheEnabled,
} from './internal/build-check.mjs';
import {
  PACKAGE_ROOT,
  readPackageManifest,
  summarizeRelease,
} from './internal/release-manifest.mjs';
import { createBackgroundReleaseCheck, deferStartupWork } from './internal/startup-work.mjs';
// 复核第 2 条：运行中的插件要能说出"我加载的是哪些字节"，而不只是"启动时清单说是哪一版"。
import { captureLoadedIdentity, declaredIdentity, compareIdentity, fingerprintOf } from './internal/loaded-identity.mjs';
import { createCaptureCache } from './internal/capture-cache.mjs';
import { createCaptureSessionPool } from './internal/capture-session-pool.mjs';
import { createObservationLanes } from './internal/observation-lanes.mjs';
// 瘦身（P2-3）：调用节奏统计（internal/call-cadence.mjs）随 trace 一起删除。
import { claimInstance, describeInstance, releaseInstance } from './internal/instance-registry.mjs';
import { detectHost } from './internal/preflight.mjs';
import { createUpdateChecker } from './internal/update-checker.mjs';
import {
  backendMessage,
  decorateFailure,
  withOutcomeNote,
  isIdempotentCall,
  READ_ONLY_ACTIONS,
  READ_ONLY_STEPS,
  STEP_ACTION_LIST,
  UIA_ACTION_LIST,
} from './internal/failures.mjs';
import {
  CONTROLLER_IDLE_MS,
  movesDesktop,
  claimController,
  noteAction,
  beginWrite,
  finishWrite,
  leaseReport,
} from './internal/lease.mjs';
import { sessionKey, createSessions } from './internal/sessions.mjs';
import { createSubagentPolicyStore, SUBAGENT_POLICY_DEFAULTS } from './internal/subagent-policy.mjs';
import { capture as captureAdmission, check as checkAdmission } from './internal/admission.mjs';
import { INDICATOR_PROTOCOL_VERSION, IndicatorSupervisor } from './interaction/indicator-supervisor.mjs';
import { createCaptureExclusion } from './internal/capture-exclusion.mjs';
import { VISUAL_DEFAULTS, createVisualPreferencesStore } from './internal/visual-preferences.mjs';
import { createPetModule } from './internal/modules/pet-module.mjs';
import { createBlessingsModule } from './internal/modules/blessings-module.mjs';
import { ACTION_TABLE, previewPlan } from './internal/action-table.mjs';
import { buildVisualEffectsConfig, visualEffectsPatch } from './internal/visual-effects-config.mjs';
import { combineSignals, describeCall, createExecutionRegistry } from './internal/execution.mjs';
import { normalizeCaptureSpec, resolveFormat, screenshotEnvelope, createCaptureService, saveWorkspaceJpeg } from './internal/capture.mjs';
import { createRefRegistry, MUTATING_UIA_ACTIONS } from './internal/refs.mjs';
import {
  IMAGE_VALUE_SCHEMA,
  STABILITY_VALUE_SCHEMA,
  SCREENSHOT_VALUE_SCHEMA,
  FRAME_ITEM_PROPERTIES,
  UIA_NODE_SCHEMA,
  UIA_WINDOW_SCHEMA,
  UIA_TEXT_RANGE_SCHEMA,
  UIA_TEXT_SCHEMA,
  UIA_STATE_SCHEMA,
  WAIT_CONDITION_SCHEMA,
  BATCH_STEP_SCHEMA,
  BATCH_VALUE_SCHEMA,
  STEP_PASSTHROUGH,
  compactCapture,
  formatDisplays,
  stabilityValue,
  captureTiming,
  shotValue,
  textFieldValue,
  textObservationValue,
  digestOfNodes,
  digestOfText,
  stateValue,
  renderTextObservation,
  renderState,
  // 内容摘要 memo 与它的上限：`markObservation` 留在入口（它是"这次观察是否重复上次"的记账，
  // 属于会话级逻辑），而 memo 本身按内容寻址，放在契约层。
  observedDigests,
  OBSERVED_DIGEST_LIMIT,
  // 第二阶段：严格网页后台的回执契约（`strict`/`binding`/`code`/`refused` 四个可选字段与它们的文案）
  // 与 `computer_browser` 的 launch 参数（mode / profile_mode）。字段只在这一处定义，工具不抄第二份。
  applyBrowserReceiptContract,
  COMPUTER_BROWSER_LAUNCH_PARAMETERS,
} from './internal/tool-contracts.mjs';
import { createSchemaVisibility } from './internal/schema-visibility.mjs';
import { applyDegraded } from './internal/degraded.mjs';

let browserRuntime = null;
function loadBrowserRuntime() {
  return browserRuntime ??= Promise.all([
    import('./browser/connection.mjs'), import('./browser/state.mjs'), import('./browser/actions.mjs'),
  ]).then(([connection, state, actions]) => ({ ...connection, ...state, ...actions })).catch(error => {
    browserRuntime = null;
    throw error;
  });
}

/**
 * 宿主自带的 `defineTool`，按**绝对路径**解析后取用。
 *
 * 不能写成静态 `import ... from '@deepseek-ai/dsh-tools'`：`dsh plugin add` 用的是 `link:`，
 * 模块位于解压目录（`D:\DSH-Plugins\...`），Node 会从那里逐级向上找 `node_modules`，永远
 * 找不到应用里那份；整行随之导入失败，宿主本身却一切正常——用户看到的只是"装好了，但输入框
 * 里没有「电脑操作」按钮"，没有任何报错。解析策略见 internal/host-packages.mjs。
 *
 * 失败时**先留一条结构化诊断再抛**（研究报告 P1-A 的短期要求）：此时 `apply()` 还一行都没跑，
 * 宿主日志里只有一句 import 失败；把 stage / code / 尝试过的候选 / 运行时类型打出来，离线也能
 * 定位，而不用靠"再装一遍看看"。
 *
 * 1.40.3 起不再直接抛出：失败会走 `internal/degraded.mjs` 的**降级挂载**——不带任何工具、
 * 不启动 worker，只把 `/computer-use/status` 与 `/computer-use/doctor` 挂成 503 + 结构化
 * 失败原因。"整个 404"与"装好了但没反应"之间，至少要留下一条能读的入口。
 */
let hostTools = null;
let bootstrapError = null;
try {
  hostTools = await importHostModule('@deepseek-ai/dsh-tools');
} catch (error) {
  bootstrapError = error;
  const diagnostic = {
    stage: 'resolve/import',
    specifier: '@deepseek-ai/dsh-tools',
    code: error?.code ?? 'HOST_PACKAGE_IMPORT_FAILED',
    message: String(error?.message ?? error),
    resolution: error?.resolution ?? null,
    executable: process.execPath ?? '',
    electron: process.versions.electron ?? null,
    node: process.versions.node ?? '',
    at: new Date().toISOString(),
  };
  try {
    console.error(`computer-use: BOOTSTRAP_FAILED ${JSON.stringify(diagnostic)}`);
  } catch { /* stderr may be gone; the degraded row below still records it */ }
}
const defineTool = hostTools?.defineTool;

/** Stable Loader identity. */
export const name = 'computer-use';

/**
 * Services this plugin cannot work without.
 *
 * `webServer` is deliberately NOT listed: it exists only to carry the composer
 * chip's state route, and a headless or scripted profile has no chip. Requiring
 * it there would block the tools too, in exactly the deployment where unattended
 * computer control is most useful. The routes register through a scoped
 * `ctx.inject` when a web server is actually present.
 *
 * 降级挂载时 `tools` 不可用（正是它导入失败的），所以这里必须为空：否则 row 会停在
 * PENDING 等一个永远不会出现的服务，连那条只读路由都挂不上。
 */
export const inject = bootstrapError === null ? ['tools'] : [];

/**
 * Plugin version echoed by the status route.
 *
 * Read from package.json rather than written here a second time (8.txt §3): the two
 * copies had already drifted apart once — the package said 1.19.1 while the chip and
 * every diagnostic still reported 1.19.0 — and "which build is this?" is exactly the
 * question a version is for. An unreadable manifest degrades to a version that is
 * obviously not a release rather than to a plausible wrong number.
 */
const PACKAGE_MANIFEST = readPackageManifest(PACKAGE_ROOT).manifest;
const VERSION = PACKAGE_MANIFEST?.version || '0.0.0-unversioned';

/**
 * 这个进程**声明的构建身份**（方案 v2.1 §4.1 修订版）。
 *
 * 旧实现在这一行调用 `captureLoadedIdentity`：启动即同步遍历、读取并哈希 106 个模块（本机微基准
 * 60.68–112.83 ms），只为回答一个"跑的是不是清单打包的那份字节"的问题。方案复核把它归到"
 * 安装/修复或显式检查"，因为每次启动都要付的钱只该付在真正要看字节的地方。
 *
 * 现在这里是空壳身份：`fingerprint: null`、`state: 'not_collected'`、`files: {}`，字段形状保持
 * 不变，读取方可以把"没检查"和"检查了、一致"分开。真正要证据的地方调用
 * {@link collectLoadedIdentity}——导出它是给 `tools/install-loop.mjs` 的受控加载校验用的同一份实现。
 *
 * 这里**不能**把 `release-manifest.json` 的 buildId 冒充成内存执行字节的证明：那份 id 回答的是
 * "磁盘上的清单说是哪一版"，而清单与运行代码分叉（改了模块没重生成清单）正是当初引入指纹的原因。
 */
export const loadedIdentity = declaredIdentity({ packageRoot: PACKAGE_ROOT, version: VERSION });

/**
 * 显式采集一次真实身份：读并哈希入口静态可达的每个模块。
 *
 * 只在安装、修复或用户/诊断显式要求时调用；不要在模块初始化或每次 `/status` 里调用。
 * @returns `captureLoadedIdentity` 的答案（带 `fingerprint`、`files`、`collected: true`）。
 */
export const collectLoadedIdentity = () => captureLoadedIdentity({ packageRoot: PACKAGE_ROOT, version: VERSION });

/**
 * The behaviour contract these two halves speak.
 *
 * Bumped when the arguments or the meaning of a reply changes in a way an older worker
 * would misread. The worker publishes its own number at startup and the host refuses to
 * drive one that answers differently, because the alternative is a model discovering a
 * half-applied upgrade three actions into a task.
 *
 * 方案 P1-3 第 8 条：从"一个数"改成"一组受支持的数"。新宿主必须能跑受支持的 v2 worker（旧批次照常，
 * 能力上报 `progressStreaming: false`），也必须拒绝不在集合里的版本；把所有 v2 一刀切拒绝同样违反
 * 这一条。真正的分流在 `startBridge` 之后的协商里（`internal/protocol-mux.mjs`），这里只回答
 * "这个版本号我读不读得懂"。
 */
const WORKER_PROTOCOL = 3;
const SUPPORTED_WORKER_PROTOCOLS = [2, 3, 4, 5];

/**
 * The worker capabilities this host cannot do its job without.
 *
 * Every name here is something this work added to the worker's own behaviour, and the host
 * reports or acts on each one: without it the reply would be read as if it meant something else
 * (a read with no `traversal`, a batch with no `progress`). §13.7 asks that host and worker roll
 * back as a set; this list is how a half-applied rollback is refused instead of tolerated.
 */
const REQUIRED_WORKER_CAPABILITIES = ['reply.traversal', 'reply.pushdown', 'input.partial', 'deadline.enforced', 'release.independent'];

/** Route prefix owned by this plugin. */
const ROUTE = '/computer-use';

/** Chip label, kept in one place because the host reports it to the client. */
const LABEL = '电脑操作';

/**
 * Whether this build can actually drive the desktop.
 *
 * The backend is SendInput + GDI + UI Automation, so it is Windows-only. On any
 * other platform the plugin still loads (it is a normal profile row) but must
 * report itself unavailable and refuse every call, rather than offering tools
 * that fail at execution time with a confusing internal error. This mirrors the
 * "not-applicable / below-minimum / supported" three-state capability gate that
 * the reference design uses: an unsupported platform is a state the chip shows,
 * not a surprise the model discovers.
 */
const SUPPORTED = process.platform === 'win32';

/** Why the capability is unavailable, phrased for both the chip and the model. */
const UNSUPPORTED_REASON = `电脑操作目前只实现了 Windows（SendInput + GDI + UI Automation），当前平台是 ${process.platform}。`;

/** How the model is told to obtain the grant. */
const GRANT_HINT = '若要使用电脑操作，请让用户在输入框工具栏点击「电脑操作」开启该能力，然后重试。';

/**
 * Why a subagent can never drive the desktop, however the deployment is configured.
 *
 * Delegated subagents run with the scope they were started with; a capability that
 * moves the mouse and keyboard is exactly the kind of thing that must not be
 * reachable by widening a scope from the inside. The message tells the child what to
 * do instead — hand the step back to the parent — rather than just denying it.
 */
const SUBAGENT_REFUSAL = '电脑操作不对子代理开放。请在「设置 → 电脑控制插件」中开启子代理电脑操作权限。';

/** Cap on a JSON request body accepted from the chip. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Human-readable message for a backend failure, with the two cases the model can
 * actually act on called out.
 * @param error - the thrown value.
 * @returns model-facing text.
 */

/**
 * Read and parse a bounded JSON body.
 * @param req - the incoming request stream.
 * @returns the parsed object, or an empty object for an empty body.
 */
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text === '' ? {} : JSON.parse(text);
}

/**
 * Send one JSON response.
 * @param res - the response to write.
 * @param status - HTTP status code.
 * @param payload - JSON-serializable body.
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 写账本终态：**回执是事实来源**。
 *
 * 正常返回不等于"写成功了"：一次浏览器批次可以正常返回一个回执，里面写着 `outcome: 'unknown'`
 * （动作已发出、结果没读到）或 `'failed'`。旧实现在这种情况下把账本记成 `ok`，于是状态面板和模型
 * 手里的回执互相矛盾——观察侧据此判断"这块地方刚被写过"，依据就错了。
 *
 * `outcome` 是**声明字段**，两套词表都要认：写账本自己的 `WRITE_OUTCOMES`、回执里的 `completed`
 * （对账本而言就是 `ok`），以及桌面批量自己的终态（见下面的表）。没有声明终态的工具（大多数桌面
 * 工具只返回结构化结果）照旧记 `ok`；无法识别的字符串也回落 `ok` —— 不抛错，也不猜成 `unknown`。
 */
const RECEIPT_WRITE_OUTCOMES = new Map([
  ['completed', 'ok'],
  ...WRITE_OUTCOMES.map((outcome) => [outcome, outcome]),
  // 桌面批次（`computer_actions`）的终态词表，出处 internal/tool-contracts.mjs 的 `outcome` 字段
  // 说明：ok / step-failed / condition-timeout / condition-unobservable / reobserve-required /
  // deadline-partial / deadline / cancelled。其中 ok、cancelled 已由 `WRITE_OUTCOMES` 覆盖，
  // deadline 家族由下面的 `deadlineOutcome()` 单独判定，这里只列"一批没做完"的换名映射。
  //   · 只有 `deadline` 家族要看回执的 `actionSent`（见下面 `deadlineOutcome`）：它的"停"发生在
  //     派发之后、结果读回来之前，同一份回执里既有"发过了"也有"不知道结果"。
  //   · `step-failed` / `condition-*` / `reobserve-required` 即使是 `actionSent: true` 也记
  //     `failed`：这几种停法是**确定**的，回执说得出是哪一步、为什么停，没有"发出去还没读到"的
  //     写悬着。账本记 `unknown` 只表示"别重放，去看"，把它用在这里会让真正的未知变廉价。
  ['step-failed', 'failed'],
  ['condition-timeout', 'failed'],
  ['condition-unobservable', 'failed'],
  ['reobserve-required', 'failed'],
]);

/**
 * `deadline` 在两套词表里同名不同义，所以由回执自己的 `actionSent` 决定，而不是按工具名猜：
 *   · 桌面批次（`computer_actions`）—— 预算在某个步骤开始前就耗尽，那一步没有派发；
 *   · 浏览器批次（`browser_actions`）—— 预算把一个等待截断，前面的步骤可能已经派发。
 * 判据用回执已经声明的 `actionSent`：发过东西而结果没读到就是 `unknown`（这是方案 §5 要求的
 * "已派发、结果未知"），什么都没发就是 `failed`。`deadline-partial` 同义处理。
 */
const DEADLINE_WRITE_OUTCOMES = new Set(['deadline', 'deadline-partial']);

function deadlineOutcome(value) {
  return value?.actionSent === true ? 'unknown' : 'failed';
}

/**
 * @param {{ value?: any, failed?: boolean, error?: any }} result
 *   `failed: true` 表示这条调用是抛出来的（没有回执可读），此时看 `error`；否则 `value` 是回执。
 * @returns 写账本终态，必是 `WRITE_OUTCOMES` 之一。
 */
export function resolveWriteOutcome({ value, failed = false, error } = {}) {
  if (failed !== true) {
    const declared = typeof value?.outcome === 'string' ? value.outcome.trim().toLowerCase() : '';
    if (DEADLINE_WRITE_OUTCOMES.has(declared)) return deadlineOutcome(value);
    return RECEIPT_WRITE_OUTCOMES.get(declared) ?? 'ok';
  }
  // 取消有自己的标记，比正则猜更可靠：先认标记，再退回文案。
  if (error?.cancelled === true || error?.canceled === true) return 'cancelled';
  // 结果未知不能记成失败：那条回执自己说了 actionSent/unknown 的时候，日志也这么说。
  const message = String(error?.message ?? error);
  return /\bactionSent[^]*unknown|outcome: 'unknown'/i.test(message) ? 'unknown' : 'failed';
}


/**
 * Host half entry point.
 * @param ctx - the plugin context carrying `tools` and `webServer`.
 * @param config - deployment configuration for this plugin row.
 */
/** Config 由宿主读取以生成本插件的设置页（schemastery）。拿不到宿主包时它是 undefined，
 * 插件照常加载，只是没有自动设置页 —— 见 internal/visual-effects-config.mjs 的两条保守规则。 */
export let Config;
try {
  const built = await buildVisualEffectsConfig();
  Config = built.Config;
} catch {
  Config = undefined;
}

export function apply(ctx, config = {}) {
  // 降级挂载：宿主依赖没导入成功时，只挂两条只读路由，不注册工具、不启动 worker。
  if (bootstrapError !== null) {
    applyDegraded(ctx, config, bootstrapError);
    return;
  }

  /**
   * §A: one owner per host.
   *
   * Every `apply()` used to create its own grant table, visibility manager, backend state and
   * the same fixed `/computer-use/*` routes. A second mount therefore failed on the duplicate
   * status route — after it had already registered tools — and the preset that carried it
   * broke. The claim below happens **before** any of that. It is keyed on the Cordis root (or a
   * per-context fallback for test contexts), so two module copies in one host see the same
   * registry while two independent hosts in one process stay isolated.
   */
  const claim = claimInstance({
    ctx,
    packageName: 'dsh-computer-use-ljl454',
    version: VERSION,
    root: PACKAGE_ROOT,
  });
  if (!claim.ok) {
    const existing = claim.existing;
    ctx?.logger?.error?.(
      `computer-use: DUPLICATE_INSTANCE — ${existing.packageName}@${existing.version} is already mounted from ${existing.root}; this copy ${VERSION}@${PACKAGE_ROOT} was not mounted. Remove the duplicate bundle/preset row; the first instance keeps its tools and routes.`,
    );
    return;
  }
  /** This instance's slot in the host-wide registry. */
  const instance = claim.record;
  const releaseOwnership = () => releaseInstance(claim.registry, instance);
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => releaseOwnership, 'computer-use: single-instance ownership');
    } catch (error) {
      // A host without a working effect surface cannot tell us when to release. The record
      // would then outlive the plugin; say so rather than pretending the claim is durable.
      ctx?.logger?.warn?.(`computer-use: could not register instance ownership (${String(error)}); duplicate-mount detection may report a stale owner until restart`);
    }
  } else if (typeof ctx?.on === 'function') {
    ctx.on('dispose', releaseOwnership);
  }

  /**
   * §G: the whole release identity, not just dsh-worker.exe.
   *
   * Mounting reads `release-manifest.json` and nothing else: status says `not_requested` because no
   * comparison was asked for, and no timer is armed behind the user's back. The full file/hash
   * comparison is started explicitly — `/doctor`, or the install/repair flow — and that one is what
   * `onComplete` reports on, so "nobody checked" can never be printed as "your files are broken".
   */
  const releaseCheck = createBackgroundReleaseCheck({
    root: PACKAGE_ROOT,
    version: VERSION,
    onComplete: (release) => {
      // Only a *completed* comparison may call the files broken. `matches: false` before anyone asked
      // is the shape of "not looked at", and turning that into an error log would invent a fault.
      if (release.verification === 'complete' && release.present && !release.matches) {
        ctx?.logger?.error?.(
          `computer-use: RELEASE_BUILD_MISMATCH — installed files do not match ${release.manifestPath} (computed ${release.buildId}, manifest ${release.manifest?.releaseBuildId ?? '?'}). This is a half-applied upgrade; reinstall the whole package and restart. Details: ${JSON.stringify(release.checks ?? {})}${release.error ? `; ${release.error}` : ''}`,
        );
      }
    },
  });
  // Run the non-blocking release verification ~2s after mount so /status reports a verified
  // buildId without blocking host startup or requiring a manual /doctor visit.
  const cancelDeferredRelease = deferStartupWork(() => releaseCheck.ensure(), 2000);
  ctx.effect(() => () => {
    cancelDeferredRelease();
    releaseCheck.dispose();
  }, 'computer-use: background release verification');
  const host = detectHost();
  const updates = createUpdateChecker({
    directory: join(process.env.LOCALAPPDATA || homedir(), 'dsh-computer-use'),
    packageFile: join(PACKAGE_ROOT, 'package.json'),
    name: PACKAGE_MANIFEST?.name,
    runningVersion: VERSION,
    hostVersion: host.runtimeVersion ?? host.hostPackages.toolsVersion,
  });
  ctx.effect(() => () => updates.dispose(), 'computer-use: update checker');
  const defaultEnabled = config.defaultEnabled === true;
  /** 视觉效果的偏好（方案 4.18.8 / PR17）：与截图目录同级，原子写入，坏文件回到默认值。 */
  const visualPreferences = createVisualPreferencesStore({
    filePath: typeof config.visualPreferencesPath === 'string' && config.visualPreferencesPath.trim() !== ''
      ? config.visualPreferencesPath
      : join(config.shotDir ?? join(tmpdir(), 'dsh-computer-use'), 'visual-preferences.json'),
  });
  visualPreferences.load();
  const subagentPolicy = createSubagentPolicyStore(join(dirname(visualPreferences.filePath), 'subagent-policy.json'));
  // `config.visualEffects` 是**出厂初值**，不是每次启动的主宰。
  //
  // 它只在存储里从来没有过用户选择时写入（revision 0）。否则用户上次在「效果」面板或宿主设置页里改的
  // 值，会在下一次启动被配置文件**覆盖回去** —— 那种"设置自己变回去了"的 bug，用户很难相信是程序干的。
  const hostVisualEffects = visualEffectsPatch(config.visualEffects);
  if (Object.keys(hostVisualEffects).length > 0 && visualPreferences.current.revision === 0) {
    try {
      visualPreferences.save(hostVisualEffects);
    } catch (error) {
      ctx.logger?.warn?.('computer-use: the host visual settings could not be saved: %s', String(error?.message ?? error));
    }
  }

  const shotRoot = typeof config.shotDir === 'string' && config.shotDir.trim() !== ''
    ? config.shotDir
    : join(tmpdir(), 'dsh-computer-use');
  const actionTimeoutMs = Number.isFinite(config.actionTimeoutMs) ? config.actionTimeoutMs : 20_000;
  const startTimeoutMs = Number.isFinite(config.startTimeoutMs) ? config.startTimeoutMs : 30_000;
  /**
   * 图像策略（方案 P0-2）。
   *
   * 默认 `high`（最长边上限 1440 px，默认字节上限 750 KB）：在 2K/4K 屏上单次直接按比例下采样编码，
   * 兼顾界面文字清晰度与多模态 TTFT/token 预算；需要原分辨率可显式传 `scale: 1` / `detail: 'original'`
   * 或在插件配置里设 `imageDetail: 'legacy'`。
   */
  const imageDetailDefault = normalizeDetail(config.imageDetail, 'high');
  const imageMaxEdge = Number.isFinite(Number(config.imageMaxEdge)) && Number(config.imageMaxEdge) > 0
    ? Math.floor(Number(config.imageMaxEdge))
    : DEFAULT_MAX_EDGE;
  const imageMaxBytes = Number.isFinite(Number(config.imageMaxBytes)) && Number(config.imageMaxBytes) > 0
    ? Math.floor(Number(config.imageMaxBytes))
    : DEFAULT_MAX_BYTES;
  /**
   * 应用准入（方案 P1-6）。
   *
   * 配置为空时 `configured` 为 false，`enforceAppPolicy` 直接返回 —— 老行为一字不改，这是升级能
   * 被回退的前提。配置了规则，规则就在**派发之前**生效，历史上"提示里写了别碰银行窗口"这种
   * 只能靠模型自觉的约束，从这一步起变成代码里的一道门。
   */
  const appPolicy = compilePolicy(config.appPolicy);
  const policyCounters = { allowed: 0, denied: 0, unknownTargets: 0 };
  if (appPolicy.errors.length > 0) {
    ctx.logger?.warn?.('computer-use: %d application-policy rule(s) could not be compiled: %s', appPolicy.errors.length, appPolicy.errors.join(' | '));
  }
  /**
   * 窗口 → 应用身份的小缓存。
   *
   * 刻意不是"进程身份缓存"：这一版 worker 的 `windows` 回复里没有进程创建时间和映像路径，
   * 所以这里能保证的只有"同一个 hwnd 在 TTL 内、且 pid/进程名没变时仍是同一个窗口"。创建时间
   * 缺失这件事写进状态里（`identityConfidence`），不用一个看起来更权威的键去冒充它没有的证据。
   */
  const WINDOW_IDENTITY_TTL_MS = 15_000;
  const WINDOW_IDENTITY_LIMIT = 256;
  const windowIdentities = new Map();  // §13.6: the read optimisation has a controlled off switch, so a regression can be attributed
  // rather than guessed at. Turning it on changes only whether the digest is remembered.
  setBuildCacheEnabled(config.verifyWorkerBuildEveryCall !== true);
  /**
   * This plugin instance's own directory and identity (§6 ⑧).
   *
   * The cancel and held-input markers used to be named after the *process id* alone, so two
   * plugin instances in one process -- two scopes in a test run, two mounts in one host -- wrote
   * to the same file: a cancel meant for one worker cancelled the other, and a force-kill could
   * release input recorded by a different worker. The identity is per instance and random, and
   * every marker lives under it, so instances cannot reach into each other.
   */
  const instanceId = randomBytes(6).toString('hex');
  const instanceRoot = join(shotRoot, `instance-${instanceId}`);
  const markerPath = (name) => join(instanceRoot, `${name}-${process.pid}.flag`);
  // The markers are written by the bridge on its cancel path, which is best effort and does not
  // create directories: the instance's own directory has to exist first, or a cancel would be a
  // silent no-op. Failure here is not fatal — the timeout path still stops the worker — so it is
  // reported rather than thrown.
  try {
    mkdirSync(instanceRoot, { recursive: true });
  } catch (error) {
    ctx?.logger?.warn?.(`computer-use: could not create the instance directory ${instanceRoot} (${String(error?.message ?? error)}); cancel markers will be best effort`);
  }

  // 瘦身（E2）：token-guard 的 shell 输出接管已移除。pwsh/shell 的返回由宿主自己的截断路径处理；
  // 本插件只负责电脑操作结果自己的预算（P1-1/P1-9），不再插一层"结构化摘要"改写别人的工具输出。
  // 旧配置里只属于被删功能的键：读一次、给一条迁移提示，然后忽略——不每次调用重复警告。
  {
    const retired = ['tokenGuard', 'auditBefore', 'auditLimit', 'auditTtlMs', 'beforeText', 'batchBefore', 'beforeStepMode', 'beforeStepMaxAgeMs', 'traceSpill', 'traceDir', 'usageSignalLimit'];
    const present = retired.filter((key) => config !== null && typeof config === 'object' && Object.prototype.hasOwnProperty.call(config, key));
    if (present.length > 0) {
      ctx.logger?.info?.(
        `computer-use: ignoring retired config key(s) ${present.join(', ')} — token-guard, the automatic before-audit, batch step-gate, trace spilling and usage counting were removed in 2.91.0; nothing in this plugin needs them now`,
      );
    }
  }

  // 注意：app-launch 的挂载放在下面 `defineTracedTool` 定义之后 —— 那里要用它包一层，
  // 让这两个工具与其它工具一样出现在 trace 里。

  /** 会话登记与授权：见 internal/sessions.mjs（§10 宿主半边拆分）。 */
  const sessions = createSessions({ defaultEnabled });
  const backgroundGuiRequests = new Map();
  const isolatedAppTasks = new Map();
  function backgroundUserText(event) {
    const message = event?.data;
    if (event?.type !== 'user/message' || message?.role !== 'user' ||
        (message.source && message.source.kind !== 'user')) return null;
    return Array.isArray(message.content)
      ? message.content.filter(item => item?.type === 'text').map(item => item.text).join('\n')
      : String(message.content ?? '');
  }
  const backgroundContinuation = /^(?:继续|已同意|我已同意|交回|好了)[。！!]?$/u;
  function backgroundRequestText(exec) {
    const self = exec?.agent?.session;
    const owner = ownerFor(self?.id);
    const session = owner === sessionKey(self?.id) ? self : visibility.agentOf(owner)?.session ?? lookupSession(owner);
    const last = session?.log?.findLast?.(event => {
      const text = backgroundUserText(event);
      return text !== null && !backgroundContinuation.test(text.trim());
    });
    return last ? backgroundUserText(last) : backgroundGuiRequests.get(owner) ?? '';
  }
  function appTaskFor(exec) {
    const owner = String(exec?.agent?.session?.id ?? '');
    const attempt = isolatedAppTasks.get(owner);
    return attempt?.taskId === taskIdOf(exec) ? attempt : null;
  }
  const childSessionReadiness = createChildSessionReadiness({
    exe: join(PACKAGE_ROOT, 'native', 'child-session-setup', 'build', 'child-session-setup.exe'),
    onChange: () => {
      visibility.syncAll();
      ctx.emit?.('system-prompt/change');
    },
  });
  const appBackgroundReady = () => childSessionReadiness.current().status === 'ready';
  function desktopFallback(exec) {
    const attempt = appTaskFor(exec);
    return shouldUseForegroundFallback(modes?.mode(exec?.agent?.session?.id), childSessionReadiness.current().status,
      attempt?.opening || (attempt?.environmentId && idlePilot.owns(attempt.environmentId)));
  }
  function forceBackgroundFor(exec) {
    if (modes?.mode(exec?.agent?.session?.id) === 'legacy') return false;
    return isBackgroundGuiRequest(backgroundRequestText(exec)) || !!appTaskFor(exec);
  }
  function backgroundRouteIssue(exec, name, args) {
    if (!name.startsWith('computer_') && name !== 'app_launch') return null;
    if (surfaceFor(name) !== 'desktop') return null;
    if (modes?.mode(exec?.agent?.session?.id) === 'legacy' || desktopFallback(exec)) return null;
    if ((name === 'computer_launch' || name === 'app_launch') && args?.foreground !== true) return null;
    const attempt = appTaskFor(exec);
    if (!attempt && !isBackgroundLaunchRequest(backgroundRequestText(exec))) return null;
    if (attempt?.foregroundReason) return null;
    if (attempt?.environmentId && idlePilot.owns(attempt.environmentId)) {
      return '后台应用已打开。用 computer_app_session 的 watch/step 并传入 environment_id=' + attempt.environmentId + '。';
    }
    if (attempt?.opening) return '后台应用正在启动。请等待 computer_app_session 的启动回执。';
    return '当前请求要求后台运行。应用先调用 computer_app_session(op=open, app=应用名)，网页先调用 computer_browser 无头启动。';
  }
  ctx.tools?.guard?.(exec => {
    const isolatedLaunch = isBackgroundLaunchRequest(backgroundRequestText(exec)) || !!appTaskFor(exec);
    if (blocksBackgroundShell(exec.name, exec.arguments, isolatedLaunch) && forceBackgroundFor(exec)) {
      return {
        reason: desktopFallback(exec)
          ? '网页使用无头 computer_browser。桌面应用使用电脑操作工具，首次写入会向用户请求主桌面许可。'
          : '本轮应用用 computer_app_session，网页用无头 computer_browser。保存后台应用截图可传 computer_app_session 的 watch 与 save_path。',
        info:{name:'BackgroundGuiToolGuard',code:'BACKGROUND_GUI_SHELL_BLOCKED'},
      };
    }
    const reason = backgroundRouteIssue(exec, exec.name, exec.arguments);
    if (reason) return { reason, info: { name:'BackgroundGuiToolGuard', code:'BACKGROUND_ROUTE_REQUIRED' } };
  });
  let modes = null;
  ctx.inject?.(['systemPrompt'], scope => {
    scope.systemPrompt.section({
      name:'tool:computer-use-background', order:3000, interpolate:false,
      text: (context) => {
        const sid = context?.agent?.session?.id;
        if (sid === undefined || sid === null) return '';
        if (!isEnabled(sid)) return '';
        const resolved = modes ? modes.resolve(sid) : { mode: DEFAULT_BACKGROUND_MODE, strictBackground: true };
        if (!resolved.strictBackground) {
          return '当前会话处于「主桌面」模式：直接操作主桌面应用与窗口（使用 computer_launch、computer_windows、computer_ui、computer_ui_action、computer_actions、computer_screenshot 等；网页可按需使用 computer_browser）。不要调用 computer_app_session，也不必等待主桌面批准。效率要求：把连续确定的步骤（聚焦/点击输入框/输入/回车）合并到同一次 computer_actions 中；普通点击或输入后短等 0.3–1s 即可，等待窗口或控件出现优先用 wait_for，避免盲等 4–8s；点击截图目标优先传 from_frame 与图内坐标 (x,y)，已锁定窗口时优先传 window 截图以减少延迟和 token。';
        }
        if (!isAppBackground(resolved.mode)) {
          return '当前会话处于「网页后台」模式：网页使用无头 computer_browser（省略 profile_mode 即默认 persistent 持久保存登录与 Cookie，除非用户明确要求无痕/清空否则勿传 temporary）。不要调用 computer_app_session；仅在确需使用主桌面时走当前对话的前台批准。';
        }
        if (resolved.mode === 'background' && !appBackgroundReady()) {
          return '当前为「后台自动」。网页用无头 computer_browser，默认保留浏览器资料。桌面应用直接用 computer_launch、computer_windows、computer_ui、computer_ui_action 或 computer_actions。观察自动放行，首次写入由系统向用户请求主桌面许可。获本任务持续许可后可合并连续确定的步骤。暂不调用 computer_app_session。';
        }
        return '后台应用使用 computer_app_session(op=open, app=应用名)，省略 diagnostics。只在返回已核验的 environmentId 后用同一工具 watch/step；不能用 computer_windows、computer_ui_action 或最小化的主桌面窗口代替。网页使用无头 computer_browser（省略 profile_mode 即默认 persistent 持久保存登录与 Cookie，除非用户明确要求无痕/清空否则勿传 temporary）。后台资料默认保留，主桌面原实例保留。后台失败请如实报告。仅在确需使用主桌面时走当前对话的前台批准。';
      },
    });
  });
  // `sessionKey` 是模块级导出（归一化不属于某个实例），授权查询才在实例上。
  const lookupSession = key => {
    if (!key) return undefined;
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents;
      const agent = agents?.get?.(key);
      return agent?.session ?? agent;
    } catch {
      return undefined;
    }
  };
  const lineageFor = key => sessions.resolveLineage(key, lookupSession);
  const ownerFor = key => lineageFor(key).ownerKey ?? sessionKey(key);
  const isEnabled = (key) => grantFailure(lineageFor(key)) === null;

  let backend = null;
  /**
   * 上一次独立释放的结论与时刻（§6 后半）。
   *
   * 为什么要在插件这一层留一份：`backend` 在拆卸后会被置空，而"刚才那一下键到底松没松"恰恰是
   * 拆卸之后才需要回答的问题。`/status` 读的就是这一份。
   */
  let lastInputRelease = null;
  let lastInputReleaseAt = null;
  /** When the worker was last replaced because it was serving the legacy accessibility bridge. */
  let lastLegacyRestartMs = 0;


  /**
   * 会话的 schema 可见性：能力关着时把这一族的 schema 从该会话的视野里摘掉（§9 表那行 /
   * 见 internal/schema-visibility.mjs）。主桌面 / 网页后台模式下同步隐藏 `computer_app_session`，
   * 避免模型在主桌面模式里误先调后台应用工具。
   */
  const visibility = createSchemaVisibility({
    enabled: config.hideToolSchemasWhenOff !== false,
    isEnabled,
    isAgentAuthorized: agent => {
      sessions.remember(agent?.session);
      return isEnabled(agent?.session?.id);
    },
    deniedToolsForAgent: agent => {
      if (!modes) return [];
      const currentMode = modes.mode(agent?.session?.id);
      return shouldAdvertiseAppBackground(currentMode, childSessionReadiness.current().status) ? [] : ['computer_app_session'];
    },
    logger: ctx.logger,
    onSessionDisposed: (sessionId) => {
      if (!managedBrowsers.get(sessionId)?.headless) disposeBrowserSessionsFor(sessionId);
      // 会话收尾：这次任务抓过的图与派生帧一起删（只删本插件自己产出的，`save_path` 存的动不了）。
      // 排在会话真正释放之后，所以此刻不会再有人来读这些文件。
      void releaseSessionCaptures(sessionId);
    },
  });
  if (visibility.enabled && typeof ctx.on !== 'function') {
    // 没有事件面的组合观察不到 agent；这时工具保持"可见但被拒"，而不是悄悄丢掉能力。
    ctx.logger?.warn?.('computer-use: ctx.on is unavailable; tool schemas stay advertised for every session');
  }
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }) => {
      sessions.remember(agent?.session);
      visibility.remember(agent);
      visibility.syncAll(sessions.descendants(agent?.session?.id));
    });
    ctx.on('agent/disposed', ({ agent }) => visibility.forget(agent));
    ctx.effect(() => () => visibility.releaseAll(), 'computer-use: tool-schema visibility');
  }

  /** 执行协调（在飞登记 / 停止状态 / 浏览器通道的会话上下文）：见 internal/execution.mjs。 */
  const execution = createExecutionRegistry();

  /* ------------------------------------------------- interaction indicator -- */

  /**
   * 交互提示覆盖层（方案 4.13–4.16 / PR10）。
   *
   * 边界先说清楚：helper 只回答"视觉是否就绪"和"Esc 是否被按下"；它**不**判定动作成败、
   * 不释放 held input。真正的停止仍然走 `backend/supervisor.mjs` 的六步协议。
   *
   * 默认关闭：O2 还没接入截图排除与降级提示，发布默认值要到 O5 按方案 4.18.8 翻转。测试与
   * 部署可以用 `interactionIndicator.enabled: true` 打开，并用 `indicatorExePath` /
   * `indicatorSpawn` 注入一个可控 helper。
   */
  // 瘦身（E1）：可选扩展管家（internal/module-host.mjs）与 /modules 展示已移除。宿主自己的插件加载
  // 系统不受影响；本插件不再维护第二张"可扩展模块"表。

  const indicatorOptions = config.interactionIndicator ?? {};
  const indicatorEnabled = indicatorOptions.enabled === true;
  // `exePath: ''` 表示"用包内那一个"，与"没写"同义。此前 `?? ` 把空串当成显式路径，于是配置文件里
  // 留空会让 helper 被判成"没构建"（state: unavailable）——写操作会降级继续，但覆盖层永远不出现，
  // 而且状态里只写 unavailable，很难看出是这里的问题。
  const indicatorDefaultExePath = join(PACKAGE_ROOT, 'native', 'indicator-helper', 'build', 'dsh-interaction-indicator.exe');
  /**
   * 正式 helper 的安装位置（阶段 1）。
   *
   * 源码树带可继承的 Low 完整性标签，从树里启动的 helper 会继承它：钩子装得上、输入收不到，
   * 表现就是"只有待机和移动"。所以解析顺序是：
   *   1. 配置里显式写的 `exePath`（最高优先级，便于注入测试用 helper）；
   *   2. 随包发布的 helper，由 prepareNativeExecutable 拷到普通用户缓存再启动；
   *   3. 包内没有二进制时，使用 tools/deploy-helper.ps1 写入的兼容副本。
   */
  const indicatorInstalledExePath = join(
    process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
    'dsh-computer-use',
    'helper',
    'dsh-interaction-indicator.exe',
  );
  const indicatorExplicitExePath = typeof indicatorOptions.exePath === 'string' && indicatorOptions.exePath.trim() !== ''
    ? indicatorOptions.exePath
    : '';
  const indicatorExePath = indicatorExplicitExePath !== ''
    ? indicatorExplicitExePath
    : (!existsSync(indicatorDefaultExePath) && existsSync(indicatorInstalledExePath)
      ? indicatorInstalledExePath : indicatorDefaultExePath);
  /** helper 来自哪一层：`explicit` / `installed` / `development`。doctor 用它区分部署与开发运行。 */
  const indicatorExeSource = indicatorExplicitExePath !== ''
    ? 'explicit'
    : (indicatorExePath === indicatorInstalledExePath ? 'installed' : 'development');
  let indicator = null;
  /** 最近一次 scope 的首帧耗时（scope 结束后仍保留，供 status/doctor 事后查看）。 */
  let lastFirstPresentMs = null;
  /** 最近一次问到的角色健康度（surface / frames）。 */
  let lastCharacterHealth = null;
  /** 最近一次日常伴随的回执（设置面板与 doctor 用它回答"角色到底显示了没有"）。 */
  let lastCompanion = null;
  let cancelCompanionStartup = () => {};
  /** 物理 Esc 之后的通知闩锁：不清掉它，新的派发一律被拒（见 assertAdmissible）。 */
  let emergencyLatch = null;
  let indicatorScope = null;
  let indicatorScopeTimer = null;
  let indicatorCommands = Promise.resolve();
  let foregroundIndicatorWrites = 0;
  const backgroundIndicatorActivity = new Map();
  let standbyIndicatorOwner = null;
  const pet = createPetModule({
    preferencesFilePath: visualPreferences.filePath,
    visualPreferences,
    getIndicator: () => indicator,
    ensureIndicator: (opts) => ensureIndicator(opts),
    getLifecycle: () => lifecycle,
    sessionKey,
    isBusyExternal: () => foregroundIndicatorWrites > 0 || backgroundIndicatorActivity.size > 0,
    logger: ctx.logger,
  });
  const blessings = createBlessingsModule({
    preferencesFilePath: visualPreferences.filePath,
    packageRoot: PACKAGE_ROOT,
    routePrefix: ROUTE,
    petProfile: pet.profile,
    isOperating: pet.isOperating,
    onCelebrate: line => pet.celebrateLine(line),
    logger: ctx.logger,
  });
  const notePetTask = (sessionId, turn, successful = false) => pet.noteTask(sessionId, turn, successful);
  const restorePetAfterHelperStart = (supervisor) => pet.restoreAfterHelperStart(supervisor);

  function serializeIndicator(run) {
    const result = indicatorCommands.then(run);
    indicatorCommands = result.catch(() => {});
    return result;
  }
  let indicatorPreferenceRevision = null;
  function endIndicatorScope(owner) {
    return serializeIndicator(async () => {
      if (!indicatorScope || (owner !== undefined && indicatorScope.owner !== sessionKey(owner))) return;
      clearTimeout(indicatorScopeTimer);
      indicatorScopeTimer = null;
      indicatorScope = null;
      await indicator?.endScope();
    });
  }
  /** helper 崩溃后的准入关闭标记：恢复只恢复可用性，不解除用户的取消（方案 4.15.3）。 */
  let indicatorFault = null;

  /** 截图期间的视觉排除（引用计数 + 代次核对 + finally 恢复）。 */
  const captureExclusion = createCaptureExclusion({
    suspend: async () => {
      const supervisor = indicator;
      if (supervisor?.visualGeneration == null) return;
      await supervisor.suspendVisual();
    },
    resume: async () => {
      const supervisor = indicator;
      if (supervisor === null) return;
      await supervisor.resumeVisual();
    },
    trace: (name, detail) => ctx.logger?.info?.('computer-use: %s %o', name, detail ?? {}),
  });

  async function withCaptureExclusion(captureOnScreen) {
    const generation = indicator?.visualGeneration;
    const token = generation == null || indicator.hardwareCaptureExcluded
      ? null : await captureExclusion.begin(generation);
    try {
      return await captureOnScreen();
    } finally {
      if (token !== null) await captureExclusion.end(token);
    }
  }

  /** 懒启动：没启用或没构建就返回 null，不阻塞任何工具。
   *
   * 两种准入（方案 3.5）：
   *   - 电脑控制：`interactionIndicator.enabled` 才起 helper（默认路径）；
   *   - 日常伴随：用户打开 `cursorCompanion` 就起 helper —— 只画鼠标角色，不建 scope、不申请权限。
   */
  function companionRequested() {
    try {
      return visualPreferences.current.values.cursorCompanion === true;
    } catch {
      return false;
    }
  }

  function ensureIndicator(options = {}) {
    const allowCompanion = options.companion === true;
    if (!indicatorEnabled && !(allowCompanion && companionRequested()) &&
        !(options.pet === true && (pet.requested() || indicator?.petVisible))) return null;
    if (indicator === null) {
      indicator = new IndicatorSupervisor({
        exePath: indicatorOptions.spawn || !existsSync(indicatorExePath)
          ? indicatorExePath : prepareNativeExecutable(indicatorExePath),
        // 角色图集在包内；不传这一项，helper 就算画得出横幅也不会画角色（--assets= 是唯一开关）。
        assetsDir: existsSync(join(PACKAGE_ROOT, 'assets', 'character', 'pack.json'))
          ? join(PACKAGE_ROOT, 'assets', 'character')
          : '',
        petAssetsDir: join(PACKAGE_ROOT, 'assets', 'pet'),
        onPetEvent: payload => { void pet.onEvent(payload).catch(pet.reportError); },
        spawn: indicatorOptions.spawn,
        onCancelRequested: (payload) => { void emergencyStop(payload); },
        onFault: detail => {
          pet.onHelperDown();
          if (indicatorEnabled || companionRequested()) void indicatorFaulted(detail);
        },
        trace: (name, detail) => ctx.logger?.info?.('computer-use: %s %o', name, detail ?? {}),
      });
    }
    return indicator;
  }

  /**
   * 把日常伴随开关推给 helper（方案 3.5 / 7.1）。
   *
   * 回执里的 `effectiveVisible` 才是"角色现在真的在鼠标旁"的答案；`requestedEnabled` 是用户的选择。
   * 失败只记日志：伴随是装饰，坏了不该拦住任何工具。
   *
   * @param reason - `startup` | `settings` | `resume`（只用于日志与诊断）。
   */
  async function applyCompanionPreferences(reason) {
    cancelCompanionStartup();
    const supervisor = ensureIndicator({ companion: true });
    if (supervisor === null) return { ok: false, reason: 'the overlay helper is not enabled' };
    try {
      const current = visualPreferences.current;
      await supervisor.start();
      if (indicatorPreferenceRevision !== current.revision) {
        await supervisor.setVisualPreferences(current.values, current.revision);
        indicatorPreferenceRevision = current.revision;
      }
      const applied = await supervisor.setCompanionPreferences({
        enabled: companionRequested(),
        hostInstanceId: instanceId,
        settingsRevision: current.revision,
        helperGeneration: supervisor.generation,
      });
      restorePetAfterHelperStart(supervisor);
      lastCompanion = { at: Date.now(), reason, ...applied };
      return { ok: true, applied };
    } catch (error) {
      lastCompanion = { at: Date.now(), reason, error: String(error?.message ?? error), effectiveVisible: false };
      ctx.logger?.warn?.('computer-use: the cursor companion could not be applied: %s', String(error?.message ?? error));
      return { ok: false, error };
    }
  }

  /**
   * 派发前确保覆盖层就绪（方案 4.15.2 的派发顺序：取资源 → 准备驱动与覆盖层 → 等 scopeReady →
   * **再次**核验授权/租约/epoch/取消 → 驱动准入）。
   *
   * helper 没构建（`unavailable`）时返回 `{ ok: false, degraded: true }`，调用方继续 —— 覆盖层是
   * 提示能力，缺它不该让整个电脑操作瘫痪；但"构建了却说自己没就绪"是另一回事，那种情况必须拒绝。
   *
   * @param sessionId - 会话标识。
   * @param epoch - 当前授权代次。
   */
  function ensureIndicatorScope(sessionId, epoch, { operating = true, showOverlay = true, subagent = false } = {}) {
    return serializeIndicator(() => applyIndicatorScope(sessionId, epoch, operating, showOverlay, subagent));
  }

  async function applyIndicatorScope(sessionId, epoch, operating, showOverlay, subagent = false) {
    const supervisor = ensureIndicator();
    if (supervisor === null) return { ok: true, skipped: true };
    // 上一次崩溃之后还没恢复：先试着起回来；失败就拒绝这次写（"无法确认覆盖层可见时暂停新的交互写入"）。
    if (indicatorFault !== null || supervisor.state === 'faulted') {
      try {
        await supervisor.start();
        indicatorFault = null;
        indicatorPreferenceRevision = null;
      } catch (error) {
        return { ok: false, error };
      }
    }
    const scopeId = `${sessionKey(sessionId)}#${epoch}`;
    try {
      if (indicatorScope?.scopeId === scopeId && supervisor.state === 'active') {
        if (indicatorScope.operating === operating && indicatorScope.showOverlay === showOverlay && indicatorScope.subagent === subagent) return { ok: true, reused: true };
        const applied = await supervisor.updateState({ operating, showOverlay, subagent });
        if (applied?.visualReady === false) throw new Error('the overlay could not show its windows');
        Object.assign(indicatorScope, { operating, showOverlay, subagent });
        return { ok: true, reused: true };
      }
      const current = visualPreferences.current;
      await supervisor.start();
      if (indicatorPreferenceRevision !== current.revision) {
        await supervisor.setVisualPreferences(current.values, current.revision);
        indicatorPreferenceRevision = current.revision;
      }
      const ready = await supervisor.beginScope({ scopeId, epoch, operating, showOverlay, subagent });
      restorePetAfterHelperStart(supervisor);
      indicatorScope = { scopeId, owner: sessionKey(sessionId), operating, showOverlay, subagent, at: Date.now(), firstPresentMs: Number.isFinite(ready?.firstPresentMs) ? ready.firstPresentMs : null };
      // 另记一份在 scope 之外：scope 关掉之后 firstPresentMs 仍可查 —— "首帧多久"恰恰是事后最想知道的数字。
      if (Number.isFinite(ready?.firstPresentMs)) lastFirstPresentMs = ready.firstPresentMs;
      // 角色的健康度只在 `health` 里报；开 scope 后顺手问一次，这样 status 能回答
      // "角色到底加载了没有" —— 没有它，`characterSurface: degraded` 这种"开关开着但什么都没画"
      // 只能靠猜。
      void supervisor.health().then(health => {
        if (health !== null && health !== undefined) {
          lastCharacterHealth = {
            surface: String(health.characterSurface ?? 'unknown'),
            frames: Number.isFinite(health.characterFrames) ? health.characterFrames : null,
            // 复核结论第 3 条：钩子装上了但系统不投递（工作区树内启动就是）时，
            // helper 会报 hookSilent。把它带进状态里，用户与 doctor 才看得到"输入被静默吞掉"。
            hookSilent: health.hookSilent === true,
            hookSilentMs: Number.isFinite(health.hookSilentMs) ? health.hookSilentMs : null,
            // 阶段 1/2/3：投递状态、身份、反馈账。doctor 与 /status 都要能分开看到这四件事，
            // 否则"只有待机和移动"只能靠猜。
            deliveryState: typeof health.deliveryState === 'string' ? health.deliveryState : null,
            hookReinstalls: Number.isFinite(health.hookReinstalls) ? health.hookReinstalls : null,
            escapeReady: health.escapeReady === true,
            feedbackCreated: Number.isFinite(health.feedbackCreated) ? health.feedbackCreated : null,
            feedbackPresented: Number.isFinite(health.feedbackPresented) ? health.feedbackPresented : null,
            feedbackDropReason: typeof health.feedbackDropReason === 'string' ? health.feedbackDropReason : null,
            activityApplied: Number.isFinite(health.activityApplied) ? health.activityApplied : null,
            integrityName: typeof health.integrityName === 'string' ? health.integrityName : null,
          };
        }
      }).catch(() => {});
      return { ok: true, ready };
    } catch (error) {
      if (supervisor.state === 'unavailable') return { ok: true, skipped: true, degraded: 'the overlay helper is not built' };
      return { ok: false, error };
    }
  }

  function refreshIndicator() {
    return serializeIndicator(async () => {
      if (foregroundIndicatorWrites > 0 || emergencyLatch !== null) return;
      const values = visualPreferences.current.values;
      const running = [...backgroundIndicatorActivity.keys()].at(-1);
      const owner = running ?? standbyIndicatorOwner ?? indicatorScope?.owner;
      if (owner == null || !isEnabled(owner)) return;
      const background = running !== undefined || modes.resolve(owner).strictBackground;
      const enabledForMode = !background || values.backgroundOverlay;
      const operating = running !== undefined;
      if (operating || (values.overlayDisplayMode === 'session' && enabledForMode)) {
        await applyIndicatorScope(ownerFor(owner), sessions.epoch(ownerFor(owner)), operating, enabledForMode, lineageFor(owner).isSubagent);
      } else if (indicatorScope !== null) {
        indicatorScope = null;
        await indicator?.endScope();
      }
    });
  }

  function scheduleScopeEnd(owner, { immediate = false } = {}) {
    clearTimeout(indicatorScopeTimer);
    const { overlayDisplayMode, backgroundOverlay } = visualPreferences.current.values;
    const background = modes.resolve(owner).strictBackground;
    const delay = immediate || (background && !backgroundOverlay) ? 0 :
      overlayDisplayMode === 'session' ? 3500 : 45_000;
    indicatorScopeTimer = setTimeout(() => { void refreshIndicator(); }, delay);
    indicatorScopeTimer.unref?.();
  }

  function trackBackgroundIndicator(sessionId) {
    const owner = sessionKey(sessionId);
    backgroundIndicatorActivity.set(owner, (backgroundIndicatorActivity.get(owner) ?? 0) + 1);
    const ready = refreshIndicator();
    return { ready, done() {
      const active = backgroundIndicatorActivity.get(owner) ?? 0;
      if (active > 1) backgroundIndicatorActivity.set(owner, active - 1);
      else backgroundIndicatorActivity.delete(owner);
      scheduleScopeEnd(owner);
    } };
  }

  /**
   * 宿主启动：上次开着的日常伴随自动恢复；让出最初 2 秒给宿主装配，避免图集解码争抢资源。
   * 不依赖第一条工具调用；用户主动操作或设置仍立即执行。这里只起视觉 helper 并推一次伴随开关；
   * 不建 TaskScope、不申请电脑操作权限、不启动 UIA/PowerShell/CDP worker。
   */
  pet.startDeferred();
  if (companionRequested()) {
    cancelCompanionStartup = deferStartupWork(() => {
      // The user may have switched it off while the shell was still opening.
      if (companionRequested()) return applyCompanionPreferences('startup');
    });
    ctx.effect(() => cancelCompanionStartup, 'computer-use: deferred companion startup');
  }

  /**
   * 物理 Esc：紧急停止（方案 4.16.2）。
   *
   * 顺序：先置闩锁（之后任何派发都被拒），再中止所有在飞调用，最后请求独立释放并让 worker 停到
   * 下一个步骤边界。不用 `revokeSession`：Esc 不是"用户关了能力"，它是"这一刻停手"，会话授权
   * 保持不变；闩锁只能由用户明确恢复（关掉再打开 电脑操作）清除。
   *
   * @param payload - helper 发来的 `cancelRequested`。
   */
  async function emergencyStop(payload) {
    const reason = 'the user pressed Esc';
    // 方案 4.9 的两个 trace 字段：闩锁时刻，以及"从取消到准入关闭"的耗时。
    // 后者应当接近 0 —— 闩锁是在这里同步置上的，先于任何 await。
    const cancelledAt = Date.now();
    emergencyLatch = { at: cancelledAt, scopeId: String(payload?.scopeId ?? ''), reason, cancelToAdmissionClosedMs: Date.now() - cancelledAt };
    ctx.logger?.warn?.('computer-use: physical Esc — closing admission for every computer interaction and stopping in-flight calls');
    const cancelled = execution.abortAll(reason);
    visibility.syncAll(sessions.subagents());
    for (const key of activeBrowserActions.keys()) browserManualControl.abortFor(key);
    for (const key of backgroundIndicatorActivity.keys()) void idlePilot.stop(key).catch(() => {});
    if (indicator !== null) {
      endIndicatorScope();
      void indicator.updateState({ active: false });
    }
    try {
      const target = backend;
      if (target === null) return { cancelled };
      await target.request('release', {}, { timeoutMs: 5000 });
      target.cancelAll(reason);
    } catch (error) {
      ctx.logger?.warn?.('computer-use: releasing held input after Esc failed: %s', String(error?.message ?? error));
    }
    return { cancelled };
  }

  /**
   * helper 崩了（不是 Esc、也不是正常停止）。
   *
   * 方案 4.15.3：崩溃时关闭新的交互准入，并请求当前参与驱动停止；恢复只恢复"可用性"，
   * **不**解除用户已经做出的取消，也不自动重放任何结果未知的动作。
   *
   * @param detail - { generation, code, signal }。
   */
  async function indicatorFaulted(detail) {
    indicatorFault = { at: Date.now(), code: detail?.code ?? null, signal: detail?.signal ?? null, generation: detail?.generation ?? null };
    ctx.logger?.warn?.('computer-use: the interaction indicator died (code %s); closing admission for new writes', String(indicatorFault.code));
    execution.abortAll('the interaction indicator stopped');
    try {
      const target = await ensureBackend();
      await target.request('release', {}, { timeoutMs: 5000 });
      target.cancelAll('the interaction indicator stopped');
    } catch {
      /* the backend may never have started; nothing to release */
    }
    // 恢复只恢复可用性：**不在故障回调里重启**。helper 一启动就崩时，"崩溃→重启→再崩溃"会变成
    // 一个自我驱动的循环（测试里一次写操作触发了 45 次 release）。改由**下一次派发**去尝试重启：
    // 那次失败会被如实拒绝，成功才继续 —— 与"不自动重放未知写操作"是同一条原则。
    indicatorScope = null;
    ctx.logger?.info?.('computer-use: the interaction indicator is marked faulted; the next write will try to restart it once');
  }

  /** 用户的明确恢复动作（关掉 电脑操作）解除 Esc 闩锁。 */
  function clearEmergencyLatch() {
    if (emergencyLatch === null) return;
    emergencyLatch = null;
    ctx.logger?.info?.('computer-use: the Esc latch was cleared by the user turning 电脑操作 off');
  }

  /** 截图服务（规范化 / 命名 / 去重入库 / 信封）：见 internal/capture.mjs。 */
  const captureService = createCaptureService({ sessionKey });
  /**
   * 轮次生命周期（方案 P1-8）：每个在飞调用记下它属于哪个会话、哪个 turn、哪个授权代次。
   *
   * `turn/end` 以前只清图，于是"这一轮已经结束了"只影响文件、不影响调用：迟到的调用照样会驱动
   * 桌面，收尾也分不清哪些调用属于刚结束的那一轮。现在结束顺序是"先关这一轮的门，再中止它的调用"。
   */
  const lifecycle = createLifecycle({});
  /**
   * 瘦身（P2-3）：动作前状态与审计轨迹（`internal/audit.mjs`）已删除——不再自动 before 采样、不再
   * 保留审计环、不再把 before 交给 trace。动作本身的目标检查（帧门、元素权威、写租约、授权代次）
   * 一行没动，它们决定"能不能发"，不是记录。
   */
  /** The most recent window enumeration: 应用视图与画像提示都读这一份，不额外读一次。 */
  let lastEnumeration = { at: 0, windows: [] };
  /**
   * 交付物（方案 P2-7）：临时截图在回合结束时会被清掉，而"给用户看的证据"必须活过那个清理。
   * 所以它被**复制**到插件自己的目录，有 id、hash、字节数、属主会话与到期时间；引用通过
   * `/computer-use/deliverable?id=…` 真正可打开，不是一个看起来像链接的字符串。
   */
  const deliverables = createDeliverableStore({
    root: join(shotRoot, 'deliverables'),
    ttlMs: Number.isFinite(Number(config.deliverableTtlMs)) ? Number(config.deliverableTtlMs) : 24 * 60 * 60 * 1000,
    maxCount: Number.isFinite(Number(config.deliverableMaxCount)) ? Number(config.deliverableMaxCount) : 64,
    maxBytes: Number.isFinite(Number(config.deliverableMaxBytes)) ? Number(config.deliverableMaxBytes) : 64 * 1024 * 1024,
  });
  /**
   * A4：交付列表的健康检查缓存。
   *
   * 列表每刷新一次就给每一行算一遍整份 SHA-256，等于"面板一打开就把磁盘读满"。这里先 stat：
   * 大小与 mtime 没变、缓存未过期就复用上次结论；打开原存档时另走 `verify()` 现算一次
   * （缓存不是内容证明）。
   */
  const deliveryHealthCache = createDeliveryHealthCache({ ttlMs: 5_000, limit: 256 });
  /**
   * 回执明细（方案 P1-9）：太长的一行不裁成"看着像整句"的东西，而是移进可读的 artifact。
   * 有 id、属主会话、到期时间与容量上限；`/computer-use/artifact?id=…` 只按 id 取，不接路径。
   */
  const artifacts = createArtifactStore({
    root: join(shotRoot, 'artifacts'),
    ttlMs: Number.isFinite(Number(config.artifactTtlMs)) ? Number(config.artifactTtlMs) : 24 * 60 * 60 * 1000,
    maxEntries: Number.isFinite(Number(config.artifactMaxEntries)) ? Number(config.artifactMaxEntries) : 48,
    maxBytes: Number.isFinite(Number(config.artifactMaxBytes)) ? Number(config.artifactMaxBytes) : 8 * 1024 * 1024,
  });
  /**
   * 方案 P0-4：确认档位与批准记录。`off` 是出厂默认——升级不会让既有调用突然被拒；`destructive`
   * 只拦"会让桌面进到需要人工恢复的状态"的调用，`writes` 拦所有写入，`all` 连读也拦。
   * 批准是会话级、限时的，由 `/computer-use/confirm` 发放，`DELETE` 撤销。
   */
  const confirmPolicy = CONFIRM_LEVELS.includes(String(config?.confirmPolicy ?? 'off')) ? String(config?.confirmPolicy ?? 'off') : 'off';
  // 运行期生效的确认等级：配置只是起点，面板上的下拉框改的是这个变量，改完立刻对下一次派发生效。
  let activeLevel = confirmPolicy;
  const confirmations = createConfirmations({
    ttlMs: Number.isFinite(Number(config?.confirmTtlMs)) && Number(config.confirmTtlMs) > 0 ? Number(config.confirmTtlMs) : 5 * 60 * 1000,
  });
  /**
   * 方案 P0-4 的**第二个轴**：对具体动作作什么决定。
   *
   * `confirmPolicy` 回答"哪些**类型**要人工门禁"（off/destructive/writes/all）；这里回答"这**一个**
   * 动作需要什么"（auto/preapprovable/confirm/handoff）。两轴分开实现，不是把四个值改名。
   * 出厂仍为 `auto`：升级不会让既有调用突然开始申请批准。
   */
  const actionDecision = ACTION_DECISIONS.includes(String(config?.actionDecision ?? '')) ? String(config?.actionDecision ?? 'auto') : 'auto';
  // DSH 0.3 resolves connection.authentication on the calling Cordis context.
  // Keep this optional so older and headless profiles can still mount tools.
  let desktopConnection;
  ctx.inject?.(['connection', 'connection.authentication'], scoped => {
    scoped.effect(() => {
      desktopConnection = scoped.connection;
      return () => { desktopConnection = undefined; };
    }, 'computer-use: desktop authentication');
  });
  const hostAuthority = createHostAuthority({ connection: () => desktopConnection ?? ctx.get?.('connection') });
  const approvals = createApprovalStore({
    verifyReceipt: hostAuthority.verifyReceipt,
    ttlMs: Number.isFinite(Number(config?.approvalTtlMs)) && Number(config.approvalTtlMs) > 0 ? Number(config.approvalTtlMs) : 120_000,
  });
  /**
   * 证据查询的所有者票据（复核第 2 条）。
   *
   * 签发点是**开启电脑操作**那一步：那已经是用户做过的、会被记录的动作，票据只出现在那一次应答里。
   * 读 `/trace` 与 `/deliverables` 没有票据就是 403——不管调用方把 `sessionKey` 写得多正确。
   * 会话被撤销时票据一起作废：授权与证据是一件事的两半。
   */
  const queryTickets = createQueryTickets({
    ttlMs: Number.isFinite(Number(config?.evidenceTicketTtlMs)) && Number(config.evidenceTicketTtlMs) > 0 ? Number(config.evidenceTicketTtlMs) : 30 * 60_000,
    maxUses: Number.isFinite(Number(config?.evidenceTicketMaxUses)) && Number(config.evidenceTicketMaxUses) > 0 ? Number(config.evidenceTicketMaxUses) : 200,
  });
  /** 策略版本：策略一变，所有旧票立即作废（在下一次派发时以 APPROVAL_POLICY_STALE 拒掉）。 */
  let policyVersion = 1;
  /**
   * 引用登记表代次 = 当前 worker 的代次。用它而不是一个自增数：登记表里的每个 frame/snapshot 都带着
   * 同一串代次，换一个 worker 就等于换了一张登记表。没有 worker 时是 `no-worker`（"当时不知道"）。
   */
  const registryEpochNow = () => String(backend?.info?.generation ?? 'no-worker');
  /** 方案 P1-4.6：单写租约与写日志，供派发包装使用，并在状态路由里可见。 */
  const writeLease = createWriteLease({
    ttlMs: Number.isFinite(Number(config?.writeLeaseTtlMs)) && Number(config.writeLeaseTtlMs) > 0 ? Number(config.writeLeaseTtlMs) : 30_000,
  });
  const writeLog = createWriteLog({ limit: 128, ttlMs: 30 * 60_000 });
  /**
   * 后台执行模式（方案「共用的会话接口」第 1 条）。
   *
   * 会话默认走后台自动。模式由后端保存，工具参数只能请求
   * **更严格**的执行方式（见 `internal/background-gate.mjs` 与 `modes.clamp`），不能把用户选定的约束放宽。
   */
  const sessionModes = createExecutionModes({
    defaultMode: DEFAULT_BACKGROUND_MODE,
    appBackend: owner => idlePilot.runtime(owner),
  });
  modes = {
    ...sessionModes,
    resolve: key => sessionModes.resolve(ownerFor(key)),
    mode: key => sessionModes.mode(ownerFor(key)),
    generation: key => sessionModes.generation(ownerFor(key)),
    snapshot: key => sessionModes.snapshot(ownerFor(key)),
    checkDispatch: request => sessionModes.checkDispatch({ ...request, sessionId: ownerFor(request.sessionId) }),
    clamp: request => sessionModes.clamp({ ...request, sessionId: ownerFor(request.sessionId) }),
  };
  /**
   * 主桌面前台许可（方案「在当前 agent 对话中批准使用主桌面」）。
   *
   * 只有宿主收到的真实用户选择能建立许可：`auto`、模型生成的文字、看画面都不算。一次性的票用完即废，
   * 「一直批准」绑定 sessionId + taskId + generation，任务结束/停止/换代次时清除。
   */
  const foregroundDialogs = createForegroundDialogs();
  const foregroundPeriods = new Map();
  const foregroundCalls = new WeakMap();
  let lastDesktopWriter = null;
  function withdrawForeground(sessionId, taskId) {
    const period = foregroundPeriods.get(sessionId);
    if (period && (!taskId || period.taskId === taskId)) {
      foregroundPeriods.delete(sessionId);
      scheduleScopeEnd(sessionId, { immediate: true });
      const holder = writeLease.snapshot();
      if (holder?.ownerSessionKey === sessionId && holder.sessionKey === lastDesktopWriter) {
        execution.abort(holder.sessionKey, 'foreground permission withdrawn');
        backend?.cancelSession?.(holder.sessionKey, 'foreground permission withdrawn');
      }
    }
    foregroundDialogs.cancel(sessionId, taskId);
    return taskId ? foregroundApprovals.revoke({ sessionId, taskId }) : foregroundApprovals.revokeSession(sessionId);
  }
  function assertDesktopPermission(exec) {
    const key = ownerFor(exec?.agent?.session?.id);
    const period = foregroundCalls.get(exec);
    if (!period && !modes.resolve(key).strictBackground && !forceBackgroundFor(exec)) return;
    if (!period || foregroundPeriods.get(key) !== period || period.taskId !== foregroundTaskOf(exec) || exec.signal?.aborted ||
        !modes.checkDispatch({ sessionId: key, generation: period.generation }).ok) {
      throw Object.assign(new Error('主桌面使用许可已失效，动作未派发。'), { code: 'FOREGROUND_REVOKED', delivery: 'not_sent' });
    }
  }
  const foregroundApprovals = createForegroundApprovals({
    ttlMs: Number.isFinite(Number(config?.foregroundApprovalTtlMs)) && Number(config.foregroundApprovalTtlMs) > 0
      ? Number(config.foregroundApprovalTtlMs)
      : 120_000,
  });
  /** 隔离环境绑定（方案第二阶段）：没有已验证的辅助程序就报 unsupported，绝不静默回退主桌面。 */
  const environments = createEnvironmentBindings({});
  const appSessions = createAppSessions({ bindings: environments, modes });
  /**
   * 一"任务"= 一次 agent 回合。「一直批准」只在这个范围里有效：同一对话里的新任务会重新询问（方案第 2 条）。
   * @param exec - 工具执行上下文。
   * @returns 稳定的任务标识。
   */
  const taskIdOf = (exec) => {
    const session = exec?.agent?.session;
    const turn = turnIdOf(exec) ?? lifecycle.turnFor(session?.id) ??
      session?.log?.findLast?.(event => event.type === 'turn/start')?.data?.turn;
    return turn === null || turn === undefined || String(turn) === '' ? 'task' : String(turn);
  };
  /**
   * 子会话能力探针（方案第二阶段第 1 条：**先验证**）。
   *
   * 它不启动来宾、不改策略，只把"这台机器到底有没有子会话能力"变成一份可核对的证据；`backend()`
   * 返回的探针信息不认证执行通道，IDLE 的 open 还须完成实际来宾握手、启动和取帧。
   */
  function foregroundTaskOf(exec) {
    const lineage = lineageFor(exec?.agent?.session?.id);
    if (!lineage.isSubagent) return taskIdOf(exec);
    const owner = visibility.agentOf(lineage.ownerKey) ?? { session: lookupSession(lineage.ownerKey) };
    return taskIdOf({ agent: owner });
  }

  const childSessionProbe = createChildSessionProbe({
    runProbe: createNativeProbeRunner({ exePath: resolveProbeExecutable() }),
  });
  /**
   * 方案 P0-5 第 5 步：派发前核验。枚举过的窗口身份按会话记着，写动作点名句柄时再比一次——
   * 句柄被回收给另一个进程是最安静的"操作错了窗口"。
   */
  const windowMemory = createWindowMemory({
    limit: Number.isFinite(Number(config.windowMemoryLimit)) ? Number(config.windowMemoryLimit) : 256,
    ttlMs: Number.isFinite(Number(config.windowMemoryTtlMs)) ? Number(config.windowMemoryTtlMs) : 10 * 60 * 1000,
  });
  let windowSnapshot = null;
  let interactiveHealth = null;
  let lastForegroundCursor = null;

  /**
   * Re-check one handle right before a write is dispatched.
   * @returns `{ ok, verified, row?, reason? }` — `ok: false` means nothing may be sent.
   */
  async function guardWindow(exec, hwnd, workflow = 'call', { allowMinimized = false } = {}) {
    const wanted = Number(hwnd);
    if (!(wanted > 0)) return { ok: true, verified: false, reason: 'no handle was named' };
    const sessionId = String(exec?.agent?.session?.id ?? '');
    // 先取出"上次看到的样子"，再去枚举并记录：顺序反了就等于拿本次的观察去核对本次的观察，
    // 检查形同虚设。
    const remembered = windowMemory.get(sessionId, wanted);
    let rows;
    try {
      const cached = windowSnapshot;
      const row = cached?.includeMinimized && cached.rows.find(window => Number(window.hwnd) === wanted);
      if (cached?.sessionId === sessionId && cached.generation === backend?.info?.generation &&
          Date.now() - cached.at < 1500 && remembered?.startedAt && row?.startedAt &&
          Number(row.pid) === remembered.pid && String(row.startedAt) === remembered.startedAt) {
        rows = cached.rows;
      } else {
        const listing = await call(exec, 'windows', { includeMinimized: true }, { timeoutMs: 5_000 });
        rows = Array.isArray(listing?.windows) ? listing.windows : [];
      }
    } catch (listingFailure) {
      // 门禁类失败要原样抛回去：回合已结束、会话被撤销、策略拒绝都和"窗口列表读不到"是两件事，
      // 把它们改写成 WINDOW_REUSED 会让调用方以为问题出在句柄上。
      const code = String(listingFailure?.code ?? '');
      if (['TURN_CLOSED', 'CANCELLED', 'SESSION_REVOKED', 'NOT_GRANTED', 'POLICY_DENIED', 'APP_DENIED'].includes(code)) throw listingFailure;
      return {
        ok: false,
        code: 'WINDOW_LIST_UNAVAILABLE',
        verified: false,
        reason: `the window list could not be read (${String(listingFailure?.message ?? listingFailure).slice(0, 120)}), so hwnd ${wanted} could not be re-checked. Nothing was dispatched — retry, or observe the window again first.`,
      };
    }
    const verdict = checkDispatch({ memory: windowMemory, sessionKey: sessionId, hwnd: wanted, rows, workflow, remembered, allowMinimized });
    if (!verdict.ok) windowSnapshot = null;
    else if (verdict.row && !remembered?.startedAt) windowMemory.note(sessionId, [verdict.row]);
    return verdict;
  }
  // The host retains agents between turns. Disposal alone is not task cleanup.
  // Snapshot and detach that session's paths before async removal, so a new turn
  // can register fresh captures without an older cleanup deleting them.
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const text = backgroundUserText(event);
      if (text !== null) {
        const owner = String(session?.id ?? '');
        if (isBackgroundGuiRequest(text)) backgroundGuiRequests.set(owner, text);
        else if (!backgroundContinuation.test(text.trim())) backgroundGuiRequests.delete(owner);
      }
      if (text?.trim() === '撤回一直批准') {
        withdrawForeground(String(session.id));
      }
      const normalized = lifecycle.observe(session?.id, event);
      if (normalized === null || normalized.kind !== 'turn/end') return;
      const endedSession = String(normalized.sessionId);
      const endedTurn = normalized.turnId == null ? null : String(normalized.turnId);
      pet.onTurnEnded({ endedSession, endedTurn, reason: normalized.reason, emergencyLatch });
      const closedBrowserTurn = closedBrowserTasks.get(endedSession);
      if (closedBrowserTurn !== undefined && (endedTurn === null || closedBrowserTurn === endedTurn || closedBrowserTurn === 'task')) {
        closedBrowserTasks.delete(endedSession);
      }
      const isolatedTask = isolatedAppTasks.get(endedSession);
      if (isolatedTask && (endedTurn === null || isolatedTask.taskId === endedTurn || isolatedTask.taskId === 'task')) {
        isolatedAppTasks.delete(endedSession);
      }
      if (endedTurn !== null) {
        withdrawForeground(endedSession, endedTurn);
        foregroundApprovals.endTask({ sessionId: normalized.sessionId, taskId: normalized.turnId });
      }
      void idlePilot.stop(endedSession, endedTurn ?? undefined, { respectManual: true })
        .catch(error => ctx.logger?.warn?.(String(error)));
      const closed = lifecycle.closeTurn({
        sessionId: normalized.sessionId,
        turnId: normalized.turnId,
        reason: normalized.reason,
      });
      // 方案 P1-8：只在真的中止了调用时记一条；正常一轮结束、没有在飞调用是常态，不该刷日志。
      if (closed.aborted > 0) {
        ctx.logger?.info?.(
          'computer-use: turn %s ended (%s); cancelled %d in-flight call(s) belonging to it',
          closed.turnId ?? '(unknown)',
          closed.reason,
          closed.aborted,
        );
      }
      void releaseSessionCaptures(session?.id);
    });
    ctx.on('session/disposed', (session) => {
      const key = String(session?.id ?? '');
      if (standbyIndicatorOwner === key) standbyIndicatorOwner = null;
      pet.clearSession(key);
      endIndicatorScope(key);
      const descendants = sessions.descendants(key);
      if (descendants.length > 0) void stopChildren(descendants, 'parent conversation disposed')
        .catch(error => ctx.logger?.warn?.(String(error)));
      backgroundGuiRequests.delete(key);
      isolatedAppTasks.delete(key);
      closedBrowserTasks.delete(key);
      void idlePilot.stop(key).catch(error => ctx.logger?.warn?.(String(error)));
      taskbarViews.close(key);
      void closeManagedHeadless(key, 'conversation disposed').catch(error => ctx.logger?.warn?.(String(error)));
      withdrawForeground(key);
      foregroundApprovals.clearGeneration({ sessionId: session?.id });
      const aborted = lifecycle.forgetSession(session?.id);
      if (aborted > 0) ctx.logger?.info?.('computer-use: session disposed; cancelled %d in-flight call(s)', aborted);
      // 方案 P0-5：窗口记忆按会话建表，会话没了要整表释放，否则持续新建会话会把它喂成一张
      // 只增不减的表。`forgetSession(sessionKey)` 由 internal/window-guard.mjs 提供（返回释放条数），
      // 用可选链调用：两侧可以各自落地，谁先到都不会把一个活着的插件打成加载失败。
      const forgottenWindows = windowMemory.forgetSession?.(session?.id) ?? 0;
      if (forgottenWindows > 0) ctx.logger?.info?.('computer-use: session disposed; released %d remembered window(s)', forgottenWindows);
      void releaseSessionCaptures(session?.id);
    });
  }

  /**
   * worker 抓关联帧时，若请求里没带落盘基名，它会退回系统临时目录。那些文件不在截图目录下，登记表
   * 也管不到它们，所以按前缀扫一次临时目录。
   *
   * 只删本插件的帧（前缀是插件专有的），并且只删**已经过时**的那些 —— 正在进行的抓取可能刚好写了
   * 一帧还没回传，按时间把它排除掉。
   */
  async function releaseStrayFrames({ olderThanMs = 15 * 60 * 1000 } = {}) {
    try {
      const { readdir, stat, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const dir = tmpdir();
      const cutoff = Date.now() - olderThanMs;
      const entries = await readdir(dir).catch(() => []);
      await Promise.all(entries
        .filter((name) => name.startsWith('dsh-frame-'))
        .map(async (name) => {
          const full = join(dir, name);
          try {
            const info = await stat(full);
            if (info.mtimeMs >= cutoff) return; // 可能正被用着
            await rm(full, { force: true });
          } catch {
            /* best effort */
          }
        }));
    } catch {
      /* best effort */
    }
  }

  /**
   * 会话收尾：删掉这次任务产出的图与派生帧。失败不抛 —— 收尾本身不该成为新的失败来源。
   */
  async function releaseSessionCaptures(sessionId) {
    try {
      await captureService.releaseSession(sessionId, { waitForWrites: async () => {
        const deadline = Date.now() + 35_000;
        while ((backend?.outstanding > 0 || readBackend?.outstanding > 0) && Date.now() < deadline) {
          await new Promise((resolve) => { const timer = setTimeout(resolve, 50); timer.unref?.(); });
        }
      } });
      await releaseStrayFrames();
    } catch (error) {
      ctx.logger?.warn?.(`computer-use: capture cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** 引用注册表（哪个会话被展示过哪次观察/哪一帧）：见 internal/refs.mjs。 */
  const refs = createRefRegistry({ sessionKey, generationOf: () => backend?.info?.generation });

  // 瘦身（P1-4）：影子登记表（internal/registry-service.mjs 的 registryShadow）已删除。host 权威表是
  // 唯一权威，不再维护"第二套判定 + 分歧计数"。
  // 方案 P1-4 的 W02/W05：host 模式下的**权威**表。bootId 把这一进程的 token 与重启后的 token 分开，
  // 于是"上次会话留下的 token"不会被当成这一代的东西继续用。
  const hostFrameRegistry = createHostRegistry({ bootId: `host-${process.pid}-${Date.now().toString(36)}`, now: () => Date.now() });
  const hostFrames = createHostFrameAuthority({ registry: hostFrameRegistry, now: () => Date.now(), defaultTtlMs: 15_000 });
  // 方案 §4.2 / §4.5（W05 的 `ui / observe.tree` 一行）：树节点也可以有宿主权威 token。
  // 与帧共用一张登记表，但 kind 分开——元素没有"附件尺寸"，它的可行动性来自身份与定位提示。
  // 寿命由每次 `noteFromTree({ttlMs})` 决定（见下面的 `elementAuthorityTtlMs`），这里的值只是构造默认。
  const hostElements = createHostElementAuthority({ registry: hostFrameRegistry, now: () => Date.now(), defaultTtlMs: 30_000 });
  /**
   * 元素权威的三态（与 `registryMode` 同一种做法）：`off` 不登记；`shadow`（默认）照常登记并把
   * verdict 写进回执，但**不改变**派发与否；`host` 才在派发前因 verdict 失败而拒绝。
   *
   * 默认 shadow 的理由：这条链是新的，而 ref 写路径已经有一条被验证的 v4 prepare/commit。
   * 直接把新门设成默认，等于把"还没在真机上跑过的判断"当成唯一闸门。
   */
  /**
   * 元素权威的三态：`off` 不登记；`shadow` 只登记并把 verdict 写进回执、不拦；`host`（默认）在
   * **身份不再成立**（会话/代次/窗口变了、或 token 过期）时于派发前拒绝。
   *
   * 为什么现在敢把默认设成 `host`：`tools/element-authority-live.mjs` 在真窗口 + 真 worker 上验过——
   * 一次树读之后立刻 ref 动作照常派发（回执 `actionable`，真窗口真的收到点击）；同一 ref 过期后被
   * `[STALE_ELEMENT]` 拒在派发之前，计数器不动；重新读一次就恢复。没有这份证据之前默认是 `shadow`，
   * 因为那时"更严"只是一句声明。
   *
   * `host` 只拦身份，不拦 preview：`preview` 的意思是"没有可再次定位的提示"，不是"这个元素不对"。
   * 一个没有 automationId 的控件照样有 runtimeId，v4 的 prepare/commit 会用它复核。
   */
  const elementAuthorityMode = (() => {
    const raw = String(config?.elementAuthority ?? 'host').toLowerCase();
    if (raw === 'off') return 'off';
    return raw === 'shadow' ? 'shadow' : 'host';
  })();
  /**
   * 元素 token 的寿命。控件树比一帧图变得快，但比画面慢：默认 30 s——短到"读一次、想一会儿、再动手"
   * 不会横生拒绝，长到不该被当成永久引用。
   *
   * 注意 ref 写操作本身还是**一次性**的（`REF_ALREADY_CONSUMED`），所以这条寿命管的是"读到用之间隔了多久"，
   * 不是"能用几次"。调小到秒级会让每个慢回合都 fail-closed，调大就等于取消这道门。
   */
  const elementAuthorityTtlMs = (() => {
    const raw = Number(config?.elementAuthorityTtlMs);
    return Number.isFinite(raw) && raw > 0 ? Math.min(600_000, Math.max(1, Math.floor(raw))) : 30_000;
  })();
  /** `computer_actions` 的完整参数 schema（声明层已收窄）；`computer_help` 的 steps topic 由它生成。 */
  let stepsSchemaForHelp = null;
  /**
   * 方案 P1-4 的 R5：登记表三态。legacy（默认）= 只看旧 refs 表；shadow = 两张表都看、影子只比较；
   * host = 写类动作必须有**已提交**的宿主观察记录，否则拒绝（不回退选择器猜测）。
   */
  /**
   * 方案 P1-4 的 R6：读类命令走只读 worker（独立进程）。默认 off——它不是默认路径，只有明确开启才隔离。
   */
  const observerRole = String(config?.observerRole ?? 'off').toLowerCase() === 'auto' ? 'auto' : 'off';  /** 只把**纯读、且不铸造 ref/frame** 的命令交给观察者；其余一律留在宿主 worker。 */
  const OBSERVER_READS = new Set(['windows', 'screens']);
  const textObserver=createObserverInstance({spawn:()=>new PowerShellBackend({timeoutMs:10000,startTimeoutMs,cancelFilePath:markerPath('cancel-text-observer'),role:'observer'})});
  const observer = observerRole === 'auto'
    ? createObserverInstance({
      spawn: () => new PowerShellBackend({
        timeoutMs: Math.max(actionTimeoutMs, startTimeoutMs),
        startTimeoutMs,
        // 独立的取消文件：观察者被停掉时，不能把宿主 worker 的 marker 一起清掉。
        cancelFilePath: markerPath('cancel-observer'),
        role: 'observer',
      }),
    })
    : null;
  /** 观察者卡住 / 退回宿主 worker 的次数与最近一次——挂死隔离的证据，不能只活在日志里。 */
  let observerStalls = 0;
  let observerFallbacks = 0;
  let lastObserverStall = null;
  let lastObserverFallback = null;
  /** `/status` 与 `/state` 共用的那一块：观察者自己的统计 + 宿主这边的两个计数。 */
  const observerReport = () => (observer === null
    ? null
    : {
      ...observer.stats(),
      stalls: observerStalls,
      fallbacks: observerFallbacks,
      lastStall: lastObserverStall,
      lastFallback: lastObserverFallback,
    });
  /**
   * 逐角色的只读后端状态（A3）。
   *
   * `observer: null` 不等于"整套隔离没启用"：文本读走 `textObserver`（另一个进程），窗口/树读还有一条
   * 惰性启动的 `readBackend`。把三者分开报出来，面板才不会用"主观察者没配"概括全部。
   * 每个角色都只说得出**进程**层面的事实；"活着"不是"答得上来"（那要靠一次真实的读），所以这里绝不写
   * `healthy: true`。
   */
  const observerRolesReport = () => ({
    main: observer === null
      ? { configured: false, role: 'off', state: 'not_configured' }
      : { configured: true, role: observerRole, state: observer.stats().instance === null ? 'not_started' : (observer.stats().instance.alive === true ? 'process_alive' : 'process_exited'), ...observer.stats(), stalls: observerStalls, fallbacks: observerFallbacks, lastStall: lastObserverStall },
    text: (() => {
      const stats = textObserver.stats();
      return {
        configured: true,
        role: String(textObserver.stats()?.instance?.role ?? 'observer'),
        state: stats.instance === null ? 'not_started' : (stats.instance.alive === true ? 'process_alive' : 'process_exited'),
        ...stats,
      };
    })(),
    read: readBackend === null
      ? { configured: true, started: false, role: 'read', state: 'not_started' }
      : {
        configured: true,
        started: true,
        role: roleOf(readBackend.info ?? null),
        state: readBackend.alive === true ? 'process_alive' : 'process_exited',
        pid: Number(readBackend.info?.pid ?? 0),
        generation: readBackend.info?.generation ?? null,
        outstanding: readBackend.outstanding,
      },
    note: 'a read worker that is alive is not a read worker that answered: liveness is reported separately from health, and no role here claims healthy:true',
  });

  /* ---------------------------------------- B6/B7: 动作前采样（瘦身删除） -- */

  /**
   * 瘦身（P2-3）：desktop-before 采样整条链已删除——`readForAudit` / `readStateForAudit` /
   * `createDesktopBeforeSampler` / `batchBeforeMode` / `startBatchBeforeGate` / `sampleTextActionBefore`
   * 及其配套预算（`auditBeforeMaxMs`）。
   *
   * 为什么可以删：这些读取**不参与**动作的定位与派发，只为"动作前状态"留账。派发仍然依赖真实的
   * 定位读取（uitree/uitext/uiaprops 与 writerprepare 的复核），那些一行没动。
   *
   * 下面保留 `selectorDescriptor`：批次在派发前的元素权威复核仍要把调用方的选择器当成弱身份描述符。
   */

  /**
   * 没有 ref 时，把调用方的选择器当成"要说的是哪个控件"的描述符。
   *
   * 这是诚实的弱身份：选择器可能匹配多个元素，所以采样器在**多于一个**候选时拒绝给出控件级样本
   * （`CONTROL_AMBIGUOUS`），而不是挑第一个当"就是这个"。
   */
  function selectorDescriptor(args) {
    const pick = (value) => (typeof value === 'string' && value !== '' ? value : undefined);
    const descriptor = {
      automationId: pick(args?.automation_id),
      name: pick(args?.name),
      controlType: pick(args?.control_type),
      className: pick(args?.class_name),
    };
    return Object.values(descriptor).some((value) => value !== undefined) ? descriptor : null;
  }

  /**
   * 复核第 4 条 / 方案 P1-2 的 C1+C2：**编码前**的内容判定。
   *
   * 一张没变的画面不该被采两次、编码两次。键是这次捕获的全部相关参数 + 会话，值是 worker 的逐像素摘要；
   * 摘要没变就复用上一次那一帧（见 `internal/capture-cache.mjs` 的文件头）。`captureCache: 'off'` 关掉它。
   */
  const captureCache = createCaptureCache({ ttlMs: Math.max(1000, Number(config?.captureCacheTtlMs ?? 20_000)) });

  /**
   * S2：WGC 的热会话与它的账本。
   *
   * 键是 hwnd，值是这一会话最后交付的那一帧（源帧时间 + 尺寸 + 是否入池）。会话本身在 worker 里；
   * 这里只记住"它还在、它最后给的是哪一帧"，因为复用要的正是这两件事：**同一个会话**、**没有新帧**。
   *
   * 复用的三个前提缺一不可：帧时间没动（`wgcfresh` 的答案）、年龄不超过 150 ms、以及池里还有它。
   * 只凭"没等到新帧"就复用，会把一个刚被写操作改过的窗口说成"没变"——那是错的图，不是省下的时间。
   *
   * 方案 §八.1–§八.2（WGC/DXGI 接入并发）之后，这个 Map 从"一次一个所有者"变成"共享对象"：两个读槽
   * 同时开着时，同一个 hwnd 会同时有两条请求。每个条目因此只多三件事：
   *
   *   * `users`：当前正在用这个会话的请求数（探新鲜度与抓图都算）。归零才谈关闭。
   *   * `retired`：明确失效（会话没了、设备错误、换代、池驱逐）之后不再交付；最后一个使用者关它。
   *   * `closePromise`：共享的关闭 Promise，保证只发一次 `wgcclose`。
   *
   * 会话的打开仍然是"一个 hwnd 一次"：`wgcOpening` 让并发的冷启动共用同一个 open 的 Promise。
   */
  const wgcWarm = new Map();
  /**
   * 正在进行的 open（单飞）：`${generation}:${hwnd}` → Promise。
   *
   * 方案 §八.1：两个读槽同时开着时，同一窗口的两条请求会各自发现"没有热会话"，然后各开一个——既多花
   * 一次 CreateForWindow，也在 worker 里留下一条没人认领的会话。这里让它们等同一个 open。
   * 只包 open 这一段，**不**把整条 wgcgrab 包进来：那等于把同一窗口的抓图又串回一条队列。
   */
  const wgcOpening = new Map();
  const capturePool = createCaptureSessionPool({
    maxTargets: Math.max(1, Number(config?.captureSessionMaxTargets ?? 2)),
    maxImagesPerTarget: Math.max(1, Number(config?.captureSessionMaxImages ?? 2)),
    maxBytes: Math.max(1, Number(config?.captureSessionMaxBytes ?? 64 * 1024 * 1024)),
    idleMs: Math.max(1_000, Number(config?.captureSessionIdleMs ?? 30_000)),
  });
  const WGC_REUSE_MAX_AGE_MS = Math.max(0, Number(config?.wgcReuseMaxAgeMs ?? 150));

  /**
   * 会话会以哪些方式失效（方案 §八.2）——只有这一类失败才把 warm 标成退休。
   *
   * 取消、预算、参数、窗口暂时不可捕获都只是**本次请求**的结局。一条被取消的请求顺手关掉同窗口另一条
   * 正在用的会话，是并发接进来之后最容易发生、也最难解释的那种破坏：B 看到的是自己无法解释的中断。
   */
  const WGC_SESSION_DEAD_CODES = new Set([
    'WGC_SESSION_UNKNOWN',
    'WGC_POOL_UNAVAILABLE',
    'WGC_CLOSED_DURING_CAPTURE',
    'WGC_GEOMETRY_MISMATCH',
  ]);

  /** 这次失败是不是"这个会话已经不能再用"（看回执的 code，也看 worker 的 `WGC_*` 错误文本）。 */
  function wgcSessionIsDead(receipt) {
    const code = String(receipt?.code ?? '');
    if (WGC_SESSION_DEAD_CODES.has(code)) return true;
    const text = String(receipt?.error ?? '');
    for (const one of WGC_SESSION_DEAD_CODES) {
      if (text.includes(one)) return true;
    }
    return false;
  }

  /** 这次公开调用是否已经被取消/超时（只读判定，不抛；判定依据与 `assertLive` 同源）。 */
  function callIsDead(exec) {
    const context = callContextOf(exec);
    if (context?.signal?.aborted === true || exec?.signal?.aborted === true) return true;
    if (context === null || context === undefined) return false;
    try {
      context.assertLive?.();
    } catch {
      return true;
    }
    return false;
  }

  /**
   * 关掉一个**具体**的热会话对象（方案 §八.2）。
   *
   * 三条纪律就是"关闭"这件事的全部：
   *
   *   1. **按对象身份**：只有 `wgcWarm` 里现在还是这一个对象时才删记录、才还池位。按 hwnd 重新查再关，
   *      会关掉同窗口的**新**会话（旧对象退休、新对象刚建好时正好是这个形状）。
   *   2. **只关一次**：`closePromise` 让并发的关闭者共享同一次 `wgcclose`。
   *   3. **跨代不发命令**：worker 换代之后那条会话已经随进程走了，发 `wgcclose` 只会等到一条"没有这个会话"。
   */
  async function closeWarmObject(warm) {
    if (warm === null || warm === undefined) return false;
    if (warm.closePromise !== null && warm.closePromise !== undefined) return await warm.closePromise;
    const current = wgcWarm.get(Number(warm.hwnd)) === warm;
    if (current) {
      wgcWarm.delete(Number(warm.hwnd));
      if (warm.pooled === true) capturePool.release(`hwnd:${Number(warm.hwnd)}`);
    }
    warm.closePromise = (async () => {
      try {
        if (backend?.alive === true && String(backend.info?.generation ?? '') === warm.generation) {
          await backend.request('wgcclose', { sessionId: warm.sessionId }, { timeoutMs: 500, deadlineAt: performance.now() + 500, expectedGeneration: warm.generation });
        }
      } catch {
        // 会话已经随进程走了；这里没有可补救的事。
      }
      return true;
    })();
    return await warm.closePromise;
  }

  /**
   * 让一个会话退休：不再被交付（`ensureWarmSession` 不会再返回它），但**不**在还有别人在用时关掉它。
   * 最后一个使用者归还时（`users` 归零）由它自己关（方案 §八.2）。
   */
  function retireWarm(warm) {
    if (warm === null || warm === undefined) return Promise.resolve(false);
    warm.retired = true;
    if (Number(warm.users ?? 0) > 0) return Promise.resolve(false);
    return closeWarmObject(warm);
  }

  /** 关掉一个 hwnd 名下的会话（空闲、池驱逐、失败、worker 换代）。关闭失败只记录，不影响调用结果。 */
  async function closeWarmSession(hwnd) {
    const warm = wgcWarm.get(Number(hwnd));
    if (warm === undefined) return false;
    return await retireWarm(warm);
  }

  /**
   * 换代之后，上一代的 warm/opening 记录都属于一个已经不存在的进程（方案 §八.1）。
   *
   * 只清记录与标记：还有使用者的对象由最后一个使用者关；没人用的当场退休，而"跨代不发 wgcclose"
   * 让这一步是纯本地操作，不会为上一代付一次 500 ms 的等待。
   */
  function forgetWarmGeneration(generation) {
    for (const [, warm] of [...wgcWarm]) {
      if (warm.generation === generation) continue;
      void retireWarm(warm);
    }
    for (const key of [...wgcOpening.keys()]) {
      if (key.startsWith(`${generation}:`) !== true) wgcOpening.delete(key);
    }
  }

  /**
   * 拿到这个窗口**当前可用**的热会话（没有就开一个）。方案 §八.1 的单飞写法，逐条对应：
   *
   *   * 已经有当前代、未退休的记录 → 直接返回；
   *   * 有别人正在开同一个 `generation:hwnd` → 等那个 Promise（失败了就一起收到同一次失败）；
   *   * 否则这次调用负责开，并把 Promise 挂进 `wgcOpening`，结束后按身份摘掉。
   *
   * 共享 open 用的是**首次调用**的预算：等待者一起收到这次 open 的结局，后台不会另跑一条脱离调用
   * 生命周期的任务。
   *
   * @param exec - 调用上下文（预算/取消/会话都在里面）。
   * @param hwnd - 目标窗口。
   * @param generation - 这一代 worker 的代次。
   * @param providerRequested - 只用于拒绝时的文案（`auto` 与点名 `wgc` 的解释不同）。
   */
  async function ensureWarmSession(exec, hwnd, generation, providerRequested = 'wgc') {
    const key = `${generation}:${hwnd}`;
    const warm = wgcWarm.get(hwnd);
    if (warm?.generation === generation && warm.retired !== true) return warm;
    const existing = wgcOpening.get(key);
    if (existing !== undefined) return await existing;
    const opening = openAndRememberSession(exec, hwnd, generation, providerRequested);
    wgcOpening.set(key, opening);
    try {
      return await opening;
    } finally {
      if (wgcOpening.get(key) === opening) wgcOpening.delete(key);
    }
  }

  /**
   * 真正开一个 WGC 会话并记进账本（方案 §八.1 里那个"局部 helper"）。
   *
   * 它只覆盖**开会话**：不抓图、不重试、不猜。两处清理最要紧：
   *
   *   * **池位要还**——池的容量按目标算，占着不放会让下一个窗口被拒；
   *   * **取消/换代之后才成功返回的 open 要关掉**——那条会话没有任何人会交付，留着它就是在 worker 里
   *     泄漏一条会话，直到进程重启。
   */
  async function openAndRememberSession(exec, hwnd, generation, providerRequested) {
    // 同一个 hwnd 上旧的记录先让位（换代/退休之后重新开会话）。不能先删再退休：`closeWarmObject`
    // 靠"仍是我的记录"判断要不要还池位，先删会让那个池位永久占着。
    const previous = wgcWarm.get(hwnd);
    if (previous !== undefined) await retireWarm(previous);
    const admitted = capturePool.acquire({ target: `hwnd:${hwnd}`, imageBytes: 0 });
    if (admitted.ok !== true) {
      // 池满时不假装"没有会话"：照样采，但这一次的会话用完就关，且日志说明为什么没留下。
      ctx.logger?.info?.('computer-use: wgc session not pooled (%s)', admitted.code);
    }
    /** 只还这一次**新占**的位：`POOL_REUSED` 说明那个目标本来就在池里（旧会话还在用），不归我删。 */
    const releasePoolSlot = () => {
      if (admitted.code === 'POOL_OK') capturePool.release(`hwnd:${hwnd}`);
    };
    let opened;
    try {
      opened = await call(exec, 'wgcopen', { hwnd }, { timeoutMs: 15_000, expectedGeneration: generation });
    } catch (error) {
      releasePoolSlot();
      throw error;
    }
    if (opened?.ok !== true) {
      releasePoolSlot();
      throw wgcRefusal(opened?.error, 'wgcopen', providerRequested);
    }
    const warm = {
      hwnd,
      sessionId: Number(opened.sessionId),
      generation: String(opened.__bridgeTiming?.generation ?? generation),
      width: Number(opened.width ?? 0),
      height: Number(opened.height ?? 0),
      frameTime: null,
      /** 这一帧**真正被采下来**的本机时刻（复用不刷新它，方案 §六.3 / §八.3）。 */
      sourceSampledAt: null,
      /** worker 报的设备代次，只用于回执溯源。 */
      deviceGeneration: null,
      lastUsedAt: Date.now(),
      pooled: admitted.ok === true,
      /** 正在用这个会话的请求数（方案 §八.2）。归零才谈关闭。 */
      users: 0,
      /** 明确失效之后不再交付；最后一个使用者关它。 */
      retired: false,
      /** 共享的关闭 Promise：并发关闭者只发一次 `wgcclose`。 */
      closePromise: null,
    };
    wgcWarm.set(hwnd, warm);
    if (String(backend?.info?.generation ?? '') !== warm.generation || callIsDead(exec) === true) {
      // 这条 open 的成功已经没人要了：取消/预算结束，或者 worker 在这一刻换了代。先关再抛，
      // 不能让它以"没有所有者的会话"的形式留在 worker 里（方案 §八.1）。
      await retireWarm(warm);
      if (callIsDead(exec) === true) {
        try {
          callContextOf(exec)?.assertLive?.();
        } catch (error) {
          throw error;
        }
        const error = new Error('the call was cancelled while this window\'s capture session was being opened, so the session was closed instead of being handed out; nothing was captured');
        error.code = 'ABORTED';
        error.delivery = 'not_sent';
        throw error;
      }
      const error = new Error('the worker generation changed while this window\'s capture session was being opened, so the session was closed instead of being handed out; nothing was captured');
      error.code = 'WORKER_GENERATION_CHANGED';
      error.delivery = 'not_sent';
      throw error;
    }
    return warm;
  }

  /**
   * S3 的第一刀：截图与只读枚举各走一条道。`windows` 本来就走独立的只读 worker（A10），
   * 所以这里的"并行"是两个真实执行流的重叠，而不是两个 Promise 挤在同一个串行队列里。
   *
   * 方案 §八.4：前端在途容量默认由 1 改为 2——一次 `computer_observe` 里截图与枚举本来就该同时在飞，
   * 而默认 1 会让第二个组件的 `observationLanes.run` 在到达 bridge **之前**就拿到 `LANE_BUSY`，
   * 于是"底层能并发"这件事在公开入口上永远看不见。用户显式把它设成 1 时仍然只跑一个（那是他的话）。
   * 这里只是宿主侧的**在途上限**，真正的槽数仍由 bridge/worker 协商决定，旧单槽 worker 照旧顺序派发。
   */
  const observationLanes = createObservationLanes({ limit: Math.max(1, Number(config?.observationLaneLimit ?? 2)) });

  const registryMode = (() => {
    const wanted = String(config?.registryMode ?? 'host').toLowerCase();
    return wanted === 'shadow' || wanted === 'host' ? wanted : 'legacy';
  })();
  /** 身份采样不是免费的（要打开进程），所以按 pid 缓存一小会儿，并且每次都带年龄。 */
  const identityCache = createIdentityCache({ ttlMs: 15_000, maxEntries: 64 });
  /** 瘦身（P0-5）：长期使用计数与使用画像已删除；应用选择只按当前窗口信息排序。 */
  /**
   * 瘦身（P2-3）：全量 trace（`internal/trace-store.mjs` / `trace-spill.mjs` / `trace-resources.mjs`）
   * 已删除——不再保留逐调用记录、不再追加 JSONL、不在启动时接回尾部。
   *
   * 用户需要看见的失败信息改由一处有界的内存摘要承担（见 `internal/failures.mjs` 的最近失败环），
   * 它只记工具名、时间、错误码与投递状态，不记输入文本、页面内容或截图。
   */

  /**
   * What the desktop control is doing for one session.
   *
   * The states are deliberately separate, because they call for different user
   * reactions: 未开启 (never turned on), 仅观察 (allowed, nothing driven yet), 可操作
   * (this session holds the desktop), 执行中 (a call is in flight), 停止中 (a revoke is
   * draining), 已停止 (the user turned it off).
   * @param sessionId - the Session the chip is mounted in.
   * @returns the control block the chip renders.
   */
  function controlState(sessionId) {
    const key = sessionKey(sessionId);
    const enabled = SUPPORTED && isEnabled(sessionId);
    const delegatedCalls = sessions.descendants(key).reduce((count, child) => count + execution.count(child), 0);
    const inFlight = execution.count(sessionId) + delegatedCalls;
    const busy = inFlight > 0;
    const writer = writeLease.snapshot();
    const leaseState = leaseReport(key);
    const desktopWriter = writer && (key === '' || writer.ownerSessionKey === key || writer.sessionKey === key)
      ? { label: writer.label, isSubagent: writer.isSubagent, action: writer.action }
      : null;
    let state = 'off';
    if (execution.isStopping(key)) state = 'stopping';
    else if (!enabled) state = sessions.hasExplicit(key) ? 'stopped' : 'off';
    else if (busy) state = 'busy';
    else if (leaseState.owns && leaseState.idleMs !== null && leaseState.idleMs < CONTROLLER_IDLE_MS) state = 'ready';
    else state = 'observing';
    return {
      state,
      enabled,
      inFlight,
      desktopWriter,
      // 复核第 2 条：v3 事件一直有人解析、没人读。这个字段是它们唯一的读者：只在 worker **真的报过**
      // 事件的请求上出现，"第几步 / 共几步"来自事件本身；没有事件就是 null，而不是一个没人测过的 0%。
      progress: progressForSession(sessionId),
      // Whether this session currently pays for the computer_* schemas. The chip
      // shows it, and the paired test reads it instead of guessing.
      toolSchemas: visibility.toolSchemaState(key),
      lease: leaseState.lease,
      lastAction: leaseState.lastAction,
    };
  }

  /**
   * Lazily create the backend and wait for it to answer.
   * @returns the started backend.
   */
  async function ensureBackend() {
    if (!SUPPORTED) throw new ComputerUseBackendError(UNSUPPORTED_REASON, 'UNSUPPORTED_PLATFORM');
    if (backend === null) {
      backend = new PowerShellBackend({
        timeoutMs: Math.max(actionTimeoutMs, startTimeoutMs),
        startTimeoutMs,
        cancelFilePath: markerPath('cancel-main'),
      });
    }
    await backend.start();
    return backend;
  }

  /**
   * Replace the worker process.
   *
   * The reason this exists: the UI Automation *core* inside the worker can end up serving the
   * MSAA-to-UIA bridge for a process instead of that process's own provider, and it then stays
   * that way -- every control comes back as a generic `Pane` with a numeric automation id, the
   * real control types and ids are gone. Re-creating the client object inside the same process
   * does not clear it (verified), while a freshly started worker reads the same window natively
   * (also verified), so the process is what has to go. Refs from before the restart are refused
   * by generation, which is the documented behaviour and the honest one.
   * @returns the started replacement.
   */
  async function restartBackend() {
    const previous = backend;
    backend = null;
    try {
      previous?.dispose();
    } catch {
      /* best effort: the replacement is what matters */
    }
    return await ensureBackend();
  }

  /**
   * Check that the worker implements the same action set this half declares.
   *
   * The two halves ship together but run as separate processes, so a half-applied
   * upgrade is possible. Without this check the failure it produces is the worst kind: a
   * documented action that the schema accepts and the dispatcher rejects, discovered by
   * the model three actions into a task. The worker publishes its list at startup, so the
   * mismatch is reported once, before anything is dispatched.
   * @param instance - the started backend.
   */
  function assertActionContract(instance) {
    const reported = instance.info?.actions;
    if (!Array.isArray(reported)) return; // an older worker publishes no list: nothing to compare
    if (reported.map(String).join(',') === STEP_ACTION_LIST.join(',')) return;
    throw new Error(`[BAD_REQUEST] the computer-use backend worker implements a different action set than this plugin declares (worker: ${reported.join(', ')}). Restart the desktop app so both halves come from the same install.`);
  }

  /**
   * Check that the running worker is the one this half was built to talk to.
   *
   * Three questions, all asked before the first call is dispatched, because each of them
   * otherwise surfaces as a mystery refusal three actions into a task:
   *
   *   actions    does it implement the same step actions (the original check)?
   *   protocol   does it speak the same behaviour contract? A worker that answers with an
   *              older meaning is refused rather than driven with arguments it will misread.
   *   build      is the process running the dsh-worker.exe that is on disk now? A file replaced
   *              after the worker started is a half-applied upgrade, and the two halves would
   *              then disagree about behaviour with nothing in the conversation to explain it.
   *
   * A worker that publishes none of this is an older build: it is left to the action check
   * (which it also fails to publish), exactly as before.
   * @param instance - the started backend.
   */
  async function assertWorkerContract(instance) {
    assertActionContract(instance);
    const protocol = Number(instance.info?.protocol);
    if (Number.isFinite(protocol) && !SUPPORTED_WORKER_PROTOCOLS.includes(protocol)) {
      throw new Error(`[PROTOCOL_MISMATCH] the computer-use worker speaks protocol ${protocol} and this plugin speaks ${SUPPORTED_WORKER_PROTOCOLS.join(' or ')}, so they were not shipped together. The worker may be an older or newer copy than index.js — restart the desktop app (or reinstall the plugin) so both halves come from the same install.`);
    }
    // §13.7: host and worker roll back **as a set**, and this is what makes that checkable.
    // Matching build hashes only prove "the running process matches the file on disk" — a new
    // host with a 1.39.1 worker satisfies that and then disagrees with it about every reply it
    // reads. The capabilities this host relies on are therefore required by name.
    //
    // A worker that publishes *no* list at all is a different case: it is a minimal worker (the
    // fixtures the test suite uses, or an install from before the list existed), and the action
    // contract below still applies to it. The 1.39.1 worker does publish a list — it just does
    // not contain these — so the rollback this check exists for is still refused.
    const published = Array.isArray(instance.info?.capabilities) ? instance.info.capabilities.map(String) : [];
    if (published.length > 0) {
      const missing = REQUIRED_WORKER_CAPABILITIES.filter((one) => !published.includes(one));
      if (missing.length > 0) {
        throw new Error(`[PROTOCOL_MISMATCH] this host needs worker capabilities that the running computer-use worker does not have: ${missing.join(', ')} (the worker publishes ${published.length} capabilities, and these are not among them). That is a half-applied upgrade or rollback — index.js and backend/dsh-worker.exe are not from the same install — so the two halves would disagree about what a reply means. Restore both together (or reinstall the plugin) and restart the desktop app.`);
      }
    }
    const reported = typeof instance.info?.build === 'string' ? instance.info.build : '';
    // §7.2: the digest is read asynchronously and reused while the file's identity is
    // unchanged, so the hot path no longer pays a synchronous 606 KB read per call — and a
    // file that really changed still produces a mismatch here.
    const onDisk = await workerBuildOnDiskAsync();
    if (reported !== '' && onDisk !== '' && reported !== onDisk) {
      throw new Error(`[PROTOCOL_MISMATCH] the running computer-use worker was started from a different build of dsh-worker.exe than the one on disk now (worker ${reported}, disk ${onDisk}). That is a half-applied upgrade: the file changed after the worker started. Restart the desktop app so both halves load from the same file.`);
    }
    // The worker and the independent --release-input mode share one executable digest.
    const releaseReported = typeof instance.info?.releaseBuild === 'string' ? instance.info.releaseBuild : '';
    const releaseOnDisk = onDisk; // --release-input is a mode of this same executable.
    if (releaseReported !== '' && releaseOnDisk !== '' && releaseReported !== releaseOnDisk) {
      throw new Error(`[PROTOCOL_MISMATCH] the running computer-use worker was started from a different build of dsh-worker.exe than the one on disk now (worker ${releaseReported}, disk ${releaseOnDisk}). That is a half-applied upgrade — and this is the executable that releases held input when a worker is killed, so a mismatch here could press the wrong keys. Restart the desktop app so both halves load from the same files.`);
    }
    // The environment half of the capability model: the DPI awareness this process actually got.
    // A process that is not per-monitor aware has its screen coordinates virtualized, which
    // changes what every capture and every click means -- worth knowing once, per worker.
    const awareness = String(instance.info?.dpiActual ?? instance.info?.dpi ?? '');
    if (awareness !== '') {
      noteCapability('env', 0, awareness.includes('per-monitor') ? 'available' : 'degraded', `dpi awareness: ${awareness}`);
    }
  }

  /**
   * Start the worker in the background so the first real action is not the one
   * paying for `Add-Type`. Spawning it costs ~0.7 s once per host process; the
   * model should never be the one waiting for it.
   */
  function warmBackend() {
    if (!SUPPORTED) return;
    void ensureBackend().catch(() => {
      // Swallowed on purpose: the first real call re-runs this path and reports the
      // failure with the context the model needs to act on it.
    });
  }

  function grantFailure(lineage) {
    const { isSubagent, ownerKey, depth } = lineage;
    if (!isSubagent) return sessions.isEnabled(ownerKey) ? null : 'NOT_AUTHORIZED';
    const policy = subagentPolicy.current;
    if (!policy.enabled) return 'SUBAGENT_COMPUTER_USE_UNAVAILABLE';
    if (ownerKey === null) return 'SUBAGENT_LINEAGE_UNRESOLVED';
    if (depth > policy.maxDelegationDepth) return 'SUBAGENT_DEPTH_EXCEEDED';
    if (!sessions.isExplicitlyGranted(ownerKey) ||
        (policy.grantScope === 'per-session-opt-in' && !sessions.isSubagentAllowed(ownerKey))) {
      return 'SUBAGENT_PARENT_NOT_AUTHORIZED';
    }
    if (emergencyLatch !== null || execution.isStopping(ownerKey) || execution.isStopping(lineage.selfKey)) return 'ABORTED';
    return null;
  }

  /**
   * Refuse when the calling Session has not been granted computer control.
   *
   * Every entry point runs this before it validates its own arguments, so a
   * disabled capability reports the same actionable message no matter what the
   * model passed.
   * @param exec - the tool execution carrying the calling agent.
   */
  function requireGrant(exec) {
    // B8: a refusal here happens **before any input**, so it is structurally `not_sent`.
    // The bracketed code in the message is for a human; `code`/`delivery` on the error object are
    // what the evidence table reads. The old shape carried only the message, so a gate refusal was
    // recorded as "a failure with an unknown delivery" - worse than not recording it at all.
    const refuse = (code, message) => {
      const error = new Error(`[${code}] ${message}`);
      error.code = code;
      error.delivery = 'not_sent';
      return error;
    };
    if (!SUPPORTED) {
      throw refuse('UNSUPPORTED_PLATFORM', UNSUPPORTED_REASON);
    }
    sessions.remember(exec?.agent?.session);
    const lineage = lineageFor(exec?.agent?.session?.id);
    const code = grantFailure(lineage);
    if (code !== null) {
      visibility.sync(exec?.agent);
      const reason = {
        SUBAGENT_COMPUTER_USE_UNAVAILABLE: SUBAGENT_REFUSAL,
        SUBAGENT_LINEAGE_UNRESOLVED: '找不到可验证的父会话。',
        SUBAGENT_DEPTH_EXCEEDED: '子代理已超过允许的委派深度。',
        SUBAGENT_PARENT_NOT_AUTHORIZED: '需要在父会话显式开启电脑操作，并启用该会话所需的子代理授权。',
        ABORTED: '电脑操作正在停止或已急停。',
        NOT_AUTHORIZED: '电脑操作尚未在本会话开启（在合成器上打开「电脑操作」，或用 POST /computer-use/state 开启）。' + GRANT_HINT,
      };
      throw refuse(code, reason[code]);
    }
    return lineage;
  }

  /* ------------------------------------------- V01: the task-level trace ----- */

  /**
   * One record per tool call, kept in this process.
   *
   * The plan asks for a trace whose stages can be related to each other (V01) and for the
   * five numbers a fixed task set produces: tool calls, inputs that reached the wrong target
   * versus inputs a guard stopped, how much observation cost, how each wait ended, and how
   * often a call had to recover. None of them can be reconstructed after the fact from the
   * conversation, because the conversation keeps only what the tools returned — and a tool
   * that returned nothing is exactly the case worth counting.
   *
   * Deliberately *not* here: model round trips and wall-clock task time. Those belong to the
   * host, which is the only half that can see them; guessing them here would produce numbers
   * that look authoritative and are wrong.
   */
  /**
   * 瘦身（P2-3 / P1-5）：常驻 trace 环、逐调用 span 记录、调用节奏统计与延迟直方图都已删除。
   *
   * 保留下来的只有几个**低成本计数**：每次调用加一，不分配对象、不保留样本、不落盘。它们只服务于
   * 重试与状态里的少量数字，不再作为面板内容。
   */
  const metrics = {
    toolCalls: 0,
    refusals: 0,
    /** Inputs a guard stopped *before* they were sent (方案 §9.1: counted apart from delivered ones). */
    guardInterceptions: 0,
    readRetries: 0,
    /** 方案 P1-7：真的等过退避的次数，以及"重试了但结果一样"的次数。 */
    retryWaits: 0,
    retryNoops: 0,
  };

  /**
   * 瘦身（P1-5）：常驻延迟直方图（`internal/metrics.mjs` 的 createLatencyMetrics：p50/p95、缺失阶段、
   * 覆盖表）已删除。要性能对照就写开发脚本跑同条件多次，而不是让每次工具调用都养一份样本窗口。
   */
  /**
   * Snapshot cursors for the one list this plugin returns (方案 P1-9): live window enumeration
   * changes between two calls, so a cursor into a captured list is the only way page 2 can mean
   * the same thing as page 1.
   */
  const windowSnapshots = createSnapshotStore({ ttlMs: 5 * 60 * 1000, limit: 16 });
  /** 方案 P1-9：标签页列表也会很长，快照与窗口列表分开记，避免一次「读标签」把窗口快照挤掉。 */
  const tabSnapshots = createSnapshotStore({ ttlMs: 5 * 60 * 1000, limit: 16 });
  const frameFreshnessMs = Number.isFinite(Number(config?.frameFreshnessMs)) && Number(config.frameFreshnessMs) > 0
    ? Number(config.frameFreshnessMs) : 5 * 60_000;

  /**
   * 方案 P1-4.6 第 4 步的统一入口：帧门（有记录/够新/严格模式要几何）+ 可选的实时重核。
   *
   * 四个接受 `from_frame` 的入口都调它，规则只有一份；`label` 用来在批处理里点名第几步。
   */
  function assertFrameUsable(exec, frameId, label = '') {
    if (typeof frameId !== 'string' || frameId.trim() === '') return;
    const sessionKey = exec?.agent?.session?.id;
    const recorded = refs.getFrame(sessionKey, frameId);
    const gate = gateFrameUse({
      frame: recorded,
      maxAgeMs: frameFreshnessMs,
      requireGeometry: config?.frameGateStrict === true,
    });
    // 瘦身（P1-4）：影子比较已删除——旧表刚刚给出的 `gate` 就是判定，不再独立算第二遍。
    if (gate.ok !== true) {
      throw new Error(`[${gate.code}]${label === '' ? '' : ` ${label}:`} ${gate.reason} (action_sent=false, recovery=computer_screenshot)`);
    }
    // 实时重核默认关闭；打开时必须能拿到实时表，否则拒绝——不假装核对过。
    if (config?.frameLiveCheck === true) {
      const provider = typeof config?.frameLiveWindows === 'function' ? config.frameLiveWindows : null;
      const liveWindows = provider === null ? null : provider({ sessionKey, hwnd: recorded?.hwnd ?? null });
      if (liveWindows === null) {
        throw new Error(`[FRAME_NO_EVIDENCE]${label === '' ? '' : ` ${label}:`} frameLiveCheck is on but no live window list is available, so the frame cannot be re-checked (action_sent=false, recovery=computer_screenshot)`);
      }
      const recheck = recheckFrameAgainstLive({ frame: recorded, liveWindows });
      if (recheck.ok !== true) {
        throw new Error(`[${recheck.code}]${label === '' ? '' : ` ${label}:`} ${recheck.reason} (action_sent=false, recovery=computer_screenshot)`);
      }
    }
  }

  function mouseGlideEnabled() {
    const { humanMouseMode, reducedMotion } = visualPreferences.current.values;
    return humanMouseMode !== 'off' && !reducedMotion;
  }

  async function foregroundCursor(exec, localDesktop = true) {
    const session = sessionKey(exec?.agent?.session?.id);
    const generation = backend?.info?.generation;
    if (lastForegroundCursor?.session === session && lastForegroundCursor.generation === generation &&
        Date.now() - lastForegroundCursor.at < 3000) return lastForegroundCursor;
    return (localDesktop ? readDesktopCursor() : null) ?? call(exec, 'cursor', {}, { timeoutMs: 2000 });
  }

  function foregroundGlideSteps(from, x, y, remainingMs) {
    const bounds = backend?.info?.virtual;
    if (![from?.x, from?.y, x, y].every(Number.isFinite) ||
        (bounds && (x < bounds.x || y < bounds.y || x >= bounds.x + bounds.width || y >= bounds.y + bounds.height))) return [];
    const dist = Math.hypot(x - from.x, y - from.y);
    const { points, durationMs } = generateHumanTrajectory({
      fromX: from.x, fromY: from.y, toX: x, toY: y,
      // The Windows worker runs a separate wait and move for every point; Windows timer
      // resolution (~15.6 ms) quantizes short sleeps upward, so keep waypoints compact.
      speed: visualPreferences.current.values.humanMouseMode, maxDurationMs: remainingMs,
      stepIntervalMs: dist < 24 ? 18 : 34,
    });
    if (!durationMs || points.length < 2) return [];
    return points.flatMap((point) => {
      const px = bounds ? Math.max(bounds.x, Math.min(bounds.x + bounds.width - 1, point.x)) : point.x;
      const py = bounds ? Math.max(bounds.y, Math.min(bounds.y + bounds.height - 1, point.y)) : point.y;
      const waitMs = point.dtMs > 16 ? Math.max(10, point.dtMs - 10) : point.dtMs;
      return [{ action: 'wait', seconds: waitMs / 1000 }, { action: 'move', x: px, y: py }];
    });
  }

  async function glideForegroundCursor(exec, x, y, { remainingMs, uia = false, localDesktop = false } = {}) {
    if (!mouseGlideEnabled() || ![x, y].every(Number.isFinite) ||
        (uia && !visualPreferences.current.values.glideBeforeUiaAction)) return;
    const from = await foregroundCursor(exec, localDesktop);
    const budget = Math.min(remainingMs ?? Infinity, callContextOf(exec)?.remainingMs() ?? Infinity);
    const steps = foregroundGlideSteps(from, x, y, Math.max(0, budget - 100));
    if (!steps.length) return;
    const result = await call(exec, 'batch', {
      steps, evidence: false, screenshot: false, settleMs: 0, stopOnWindowChange: true,
      deadlineMs: Math.min(2000, budget),
    }, { interactive: true, timeoutMs: 2500, cursorGlide: true, localDesktop });
    if (result.canceled || result.error || Number(result.failedAt) >= 0) {
      lastForegroundCursor = null;
      throw Object.assign(new Error(result.error || '鼠标滑动已中止，目标动作未执行。'), {
        code: result.canceled ? 'CANCELLED' : 'CURSOR_GLIDE_FAILED', delivery: 'not_sent',
      });
    }
    lastForegroundCursor = { x, y, at: Date.now(), session: sessionKey(exec?.agent?.session?.id), generation: backend?.info?.generation };
  }

  /**
   * 已登记在当前 worker 的帧可直接点击，落子前仍由原帧做最终复核。
   * 其余窗口帧或多点手势走方案 §4.4 / W04 的两段提交。
   *
   * 单段路径（派发 `click` 带 `fromFrame`）里，"这一帧还是不是那一帧"只在派发前被问过一次，真正的投影由
   * worker 用自己的帧表算。两段提交把这件事拆成两半：
   *
   *   1. **宿主**用主机权威 token 解出 descriptor，把附件空间的点投影成桌面点（`imageToDesktop` 是同一套
   *      约定：`sx = bounds.x + px / scale`，附件被重采样时先按 raster/attached 的比例换回 raster 空间）；
   *   2. **native** 的 commit 在消费票据之前重跑 `FrameValidator`（过期/几何/变换）与落点复核，然后才真的
   *      执行一次输入。
   *
   * 三条拒绝，都是"不发"而不是"夹一下"：
   *   * 没有 host token（host 模式查不到）→ `TOKEN_UNKNOWN`，禁止把坐标当裸桌面点；
   *   * 点不在**附件**尺寸内 → `POINT_OUTSIDE`（夹边会让点击落到没瞄准的地方）；
   *   * `actionability` 不是 actionable（附件尺寸未知）→ `PREVIEW_ONLY`。
   *
   * @returns `null` 表示这一代 worker 不支持两段提交，调用方继续走原来的单段路径（不是降级，是不适用）。
   */
  async function dispatchFrameAction(exec, { frameId, hwnd, action, points, argsFor, prepareOnly = false }) {
    const capabilities = Array.isArray(backend?.info?.capabilities) ? backend.info.capabilities : [];
    if (capabilities.includes('writer.frame-transaction.v1') !== true) {if(registryMode==='host')return {ok:false,code:'FEATURE_UNSUPPORTED',reason:'host frames require v5 transactions'};return null;}
    const session = sessionKey(exec?.agent?.session?.id);
    const generation = String(backend?.info?.generation ?? '');
    const token = hostFrames.tokenFor(frameId);
    const refuse = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });
    if (token === '') return refuse('TOKEN_UNKNOWN','this frame has no committed host authority; observe again');
    const authority = hostFrames.authorize({ token, session, generation, hwnd: Number(hwnd ?? 0), forAction: true });
    if (authority.ok !== true) return refuse(authority.code, authority.reason);
    const descriptor = authority.descriptor ?? null;
    const attached = descriptor?.attachedSizePx ?? null;
    if (attached === null || !(Number(attached.width) > 0) || !(Number(attached.height) > 0)) {
      return refuse('MAPPING_UNKNOWN', 'this frame has no attachment size, so no point in it can be placed on the desktop');
    }
    if (!Array.isArray(points) || points.length === 0) {
      return refuse('POINT_INVALID', 'a frame action needs at least one point in the image');
    }
    // 每个点都验：drag 有起点与终点（还有一条路径），方案要求"drag 两端分别验证"。一个越界点就整体拒绝，
    // 不夹边、不只验第一个。
    const projectedPoints = [];
    for (const [index, point] of points.entries()) {
      const px = Number(point?.x);
      const py = Number(point?.y);
      const label = points.length === 1 ? 'the point' : `point ${index}`;
      if (!Number.isFinite(px) || !Number.isFinite(py)) {
        return refuse('POINT_INVALID', `${label} (${String(point?.x)}, ${String(point?.y)}) is not two finite numbers`);
      }
      if (px < 0 || py < 0 || px > Number(attached.width) - 1 || py > Number(attached.height) - 1) {
        return refuse('POINT_OUTSIDE', `${label} (${px},${py}) is outside this frame's ${attached.width}x${attached.height} attachment; nothing was sent`);
      }
      projectedPoints.push({ x: px, y: py });
    }
    // 附件空间 → raster 空间（附件是采集图的重采样时，两者不是同一个比例），再用同一份仿射投影到桌面。
    const raster = descriptor?.rasterSizePx ?? { width: attached.width, height: attached.height };
    const transform = Array.isArray(descriptor?.imageToDesktop) ? descriptor.imageToDesktop : null;
    if (transform === null || transform.length !== 6 || !transform.every((one) => Number.isFinite(Number(one)))) {
      return refuse('MAPPING_UNKNOWN', 'this frame has no usable imageToDesktop transform, so no point can be placed on the desktop');
    }
    const project = ({ x, y }) => {
      const rx = x;
      const ry = y;
      return {
        x: Math.round(Number(transform[0]) * rx + Number(transform[1]) * ry + Number(transform[2])),
        y: Math.round(Number(transform[3]) * rx + Number(transform[4]) * ry + Number(transform[5])),
      };
    };
    const desktopPoints = projectedPoints.map(project);
    const desktop = desktopPoints[0];
    const targetHwnd = Number(descriptor?.target?.hwnd ?? 0) > 0 ? String(descriptor.target.hwnd) : String(Math.max(0, Number(hwnd ?? 0)));
    const payload = {
      action,
      // 交给输入链的是**桌面**坐标，不是图上的像素：投影已经在这里做完，worker 不再去查自己的帧表。
      args: { ...argsFor(desktopPoints, projectedPoints), fromFrame: undefined },
      // 落点复核用的是图上那些像素：commit 时按同一份 descriptor 再核一次，越界的桌面点才会被抓住。
      framePoint: { x: projectedPoints[0].x, y: projectedPoints[0].y },
      ...(projectedPoints.length > 1 ? { framePoints: projectedPoints.map((one) => ({ x: one.x, y: one.y })) } : {}),
    };
    if(prepareOnly)return {ok:true,session,generation,descriptor,payload,target:{hwnd:targetHwnd},ttlMs:15000,hostToken:token};
    const clickUsesUia = action === 'click' && payload.args.preferA11y !== false &&
      (payload.args.clicks ?? 1) === 1 && (payload.args.button ?? 'left') === 'left' && !payload.args.modifiers;
    const snapshot = descriptor.nativeSnapshot;
    const frameRecord = action === 'click' ? refs.getFrame(session, frameId) : null;
    const nativeFrame = frameRecord && String(snapshot?.producerGeneration) === generation &&
      snapshot.sourceSequence === frameId && String(snapshot.hwnd) === targetHwnd &&
      frameRecord.attachedWidth === attached.width && frameRecord.attachedHeight === attached.height;
    const finalClickChecksContent = action === 'click' && (nativeFrame || Number(targetHwnd) > 0);
    const smooth = mouseGlideEnabled() && (!clickUsesUia || visualPreferences.current.values.glideBeforeUiaAction);
    const first = projectedPoints[0];
    let projected = null;
    if (snapshot?.surface && snapshot?.crop && snapshot?.encoded &&
        (nativeFrame ? smooth : !payload.args.allowActivate && (action === 'click' || (smooth && !payload.args.fromLast)))) {
      const frame = {
        ...snapshot, attached: { ...attached, transformKnown: true },
        effectiveScale: snapshot.encoded.width / snapshot.crop.width,
        ageMs: Math.max(0, Date.now() - Number(snapshot.capturedAt)),
      };
      const projection = await call(exec, 'frameproject', {
        frame, x: first.x, y: first.y,
        verifyContent: finalClickChecksContent ? false : payload.args.verifyContent,
        allowWindows: payload.args.allowWindows,
      }, { timeoutMs: 5000, expectedGeneration: generation, readLane: false });
      if (projection.ok) {
        projected = projection;
        await glideForegroundCursor(exec, projected.x, projected.y, { uia: clickUsesUia });
      } else {
        const reason = String(projection.error ?? 'the frame could not be projected');
        const code = reason.match(/^\[([A-Z_]+)\]/)?.[1] ?? 'FRAME_STALE';
        if (!(nativeFrame && payload.args.allowActivate && code === 'TARGET_OCCLUDED')) {
          return refuse(code, reason.replace(/^\[[A-Z_]+\]\s*/, ''), { delivery: 'not_sent' });
        }
      }
    }
    if (nativeFrame) {
      // Native click checks the original frame, content and landing immediately before input.
      const result = await call(exec, 'click', {
        ...payload.args, ...first, fromFrame: frameId,
        hwnd: Number(targetHwnd) || undefined,
      }, { interactive: true, expectedGeneration: generation, retryRead: false });
      return { ok: true, result, frame: { ...result.frame, source: 'host-token' } };
    }
    if (action === 'click' && Number(targetHwnd) === 0 && projected) {
      const result = await call(exec, 'click', { ...payload.args, x: projected.x, y: projected.y },
        { interactive: true, expectedGeneration: generation });
      return {
        ok: true, result,
        frame: { id: String(frameId), fromImage: first, projected: { x: projected.x, y: projected.y },
          scale: Number(raster.width) / Number(attached.width), source: 'host-token',
          mapping: projected.mapping, guard: projected.guard, drift: projected.drift },
      };
    }
    let prepared;
    try {
      prepared = await call(exec, 'writerframeprepare', {
        session,
        descriptor,
        payload,
        target: { hwnd: targetHwnd },
        generation,
        ttlMs: Math.min(15_000, Number(config?.frameTransactionTtlMs) > 0 ? Number(config.frameTransactionTtlMs) : 15_000),
      }, { timeoutMs: 8_000, retryRead: false });
    } catch (error) {
      return refuse(String(error?.code ?? 'FRAME_PREPARE_FAILED'), String(error?.message ?? error), { delivery: error?.delivery ?? 'not_sent' });
    }
    if (prepared?.ok !== true || typeof prepared?.ticket !== 'string' || prepared.ticket === '') {
      return refuse(String(prepared?.code ?? 'FRAME_PREPARE_FAILED'), String(prepared?.reason ?? 'the worker did not prepare a frame ticket'), { delivery: 'not_sent' });
    }
    let committed;
    try {
      committed = await call(exec, 'writerframecommit', { ticket: prepared.ticket, session, generation, descriptorHash:prepared.descriptorHash, payloadHash:prepared.payloadHash, targetHash:prepared.targetHash }, { timeoutMs: 15_000, retryRead: false });
    } catch (error) {
      // commit 已经发出但没拿到终态：这一写永远是 unknown，不补"没发生"、也不重发。
      return refuse(String(error?.code ?? 'DELIVERY_UNKNOWN'), String(error?.message ?? error), { delivery: 'unknown', ticket: prepared.ticket });
    }
    if (committed?.ok !== true) {
      return refuse(String(committed?.code ?? 'FRAME_COMMIT_FAILED'), String(committed?.reason ?? 'the frame commit was refused'), {
        delivery: String(committed?.delivery ?? 'not_sent'),
        ticket: prepared.ticket,
      });
    }
    return {
      ok: true,
      code: 'OK',
      delivery: String(committed.delivery ?? 'executed'),
      result: committed.result ?? {},
      frame: {
        id: String(frameId),
        fromImage: { x: projectedPoints[0].x, y: projectedPoints[0].y },
        projected: desktop,
        scale: Number(attached.width) > 0 && Number(raster.width) > 0 ? Number((Number(raster.width) / Number(attached.width)).toFixed(6)) : 1,
        source: 'host-token',
        mapping: 'two-phase',
        // drag 的第二端（或整条路径）也报出来：只报起点会让回执看起来像"只验了一个点"。
        ...(desktopPoints.length > 1
          ? { points: desktopPoints.map((one, index) => ({ fromImage: { x: projectedPoints[index].x, y: projectedPoints[index].y }, projected: one })) }
          : {}),
      },
      tokenDigest: authority.tokenDigest ?? null,
      descriptorHash: committed.descriptorHash ?? null,
    };
  }

  /** 每会话最近一次元素登记的摘要：诊断用，不含节点正文。 */
  const elementMints = new Map();
  function noteElementMint(exec, minted) {
    const key = String(exec?.agent?.session?.id ?? '');
    elementMints.set(key, {
      at: Date.now(),
      observationId: String(minted.observationId ?? ''),
      committed: Number(minted.counts?.committed ?? 0),
      refused: Number(minted.counts?.refused ?? 0),
      truncated: Number(minted.counts?.truncated ?? 0),
    });
    while (elementMints.size > 64) elementMints.delete(elementMints.keys().next().value);
  }

  /**
   * 把一次树读的节点登记成宿主元素 token（方案 §4.5 的 `ui / observe.tree / text` 一行）。
   *
   * 三条读路径（`computer_ui`、`computer_observe`、`computer_actions` 的收尾 state）都走这里，
   * 免得三处各写一份 try/catch——一处漏了，"这一代有没有 token"就会变成看运气的事。
   *
   * 逐节点拒绝只进诊断：一次读能给出多少节点由 provider 决定，不由权威层决定。登记失败也不影响这次读。
   *
   * @param input.nodes - the tree rows the read returned.
   * @param input.hwnd / input.pid - the target the rows belong to.
   * @returns the mint summary, or null when the authority is off or nothing was registered.
   */
  function mintElementTokens(exec, { nodes = [], hwnd = 0, pid = 0, processCreatedAt } = {}) {
    if (elementAuthorityMode === 'off') return null;
    if (!Array.isArray(nodes) || nodes.length === 0) return null;
    if (!(Number(hwnd) > 0)) return null;
    try {
      const minted = hostElements.noteFromTree({
        nodes,
        session: String(exec?.agent?.session?.id ?? ''),
        generation: String(backend?.info?.generation ?? ''),
        target: { hwnd: Number(hwnd), pid: Number(pid ?? 0), processCreatedAt },
        // uitree 的默认视图就是 control：它决定"controlType 这些名字是哪一套"，不是身份的另一半。
        providerView: 'control',
        ttlMs: elementAuthorityTtlMs,
      });
      if (minted.ok === true) noteElementMint(exec, minted);
      return minted.ok === true ? minted : null;
    } catch {
      return null;
    }
  }

  /**
   * 缓存命中时这张图在这一轮交付里的帧 id。
   *
   * 必须是新的：帧 id 是"这一次交付"的身份，而权威表用 token + 采集时刻 + 附件尺寸描述它。沿用上一次的 id
   * 就是给旧帧换一个时间戳，会让"这张 token 什么时候拍的"变成一个骗自己的字段（方案 §4.5 明确禁止）。
   * 单调、进程内唯一、不透露任何内容。
   */
  let reusedFrameSeq = 0;
  function nextReusedFrameId() {
    reusedFrameSeq += 1;
    return `frame-cache-${Date.now().toString(36)}-${reusedFrameSeq.toString(36)}`;
  }

  /**
   * 方案 P1-4.6：把一次捕获的窗口身份、几何与采样时刻记进帧表。
   *
   * 这是唯一能记下"这一帧拍的是哪扇窗、多大、什么时候"的时机；漏了它，派发前的严格模式只能
   * 一律返回 `OK_NO_GEOMETRY`，`frameGateStrict` 也就没有意义。
   */
  function noteFrameGeometry(exec, frameId, args, value) {
    if (typeof frameId !== 'string' || frameId === '' || hostFrames.tokenFor(frameId)) return;
    const rect = value?.windowRect;
    const bounds = rect !== null && rect !== undefined && Number.isFinite(Number(rect.width))
      ? { x: Number(rect.x ?? 0), y: Number(rect.y ?? 0), width: Number(rect.width), height: Number(rect.height) }
      : (Number.isFinite(Number(value?.width)) && Number.isFinite(Number(value?.height))
        ? { x: Number(value.x ?? 0), y: Number(value.y ?? 0), width: Number(value.width), height: Number(value.height) }
        : null);
    const native=value?.frameIdentity??null;
    const hwnd = Number(native?.hwnd ?? args?.window ?? 0);
    // 方案 P1-4 的 W05：把采集**当时**知道的 surface 信息一起记下来。附件实际尺寸还没到这一步，
    // 所以 attachedWidth/Height 留空——那正是"只能 preview"的来源，而不是让帧假装已经映射好了。
    const imageWidth = Number(value?.imageWidth ?? value?.width);
    const imageHeight = Number(value?.imageHeight ?? value?.height);
    const scale = Number.isFinite(Number(value?.scale)) && Number(value.scale) > 0
      ? Number(value.scale)
      : (bounds !== null && Number.isFinite(imageWidth) && imageWidth > 0 && Number(bounds.width) > 0
        ? Number((imageWidth / Number(bounds.width)).toFixed(6))
        : null);
    // provider 的真值在回执的 `capture.backend` 里（真实的那个 backend，不是请求的那个）。旧实现只读
    // `value.provider`，而回执映射从来不产这个字段——于是每一帧都被判成 `provider "(none)"`，
    // 权威帧表永远是空的，"采集时即登记 preview"这句从来没有真的发生过。缓存命中那一支同样靠它。
    const provider = native?.provider ?? (typeof value?.provider === 'string' && value.provider !== ''
      ? value.provider
      : (typeof value?.capture?.backend === 'string' && value.capture.backend !== '' && value.capture.backend !== 'unknown'
        ? value.capture.backend
        : (typeof value?.backend === 'string' && value.backend !== '' ? value.backend : null)));
    refs.noteFrame(exec?.agent?.session?.id, frameId, {
      hwnd,
      bounds,
      capturedAt: Number(native?.capturedAt ?? Date.now()),
      provider,
      scale,
      imageWidth: Number.isFinite(imageWidth) ? imageWidth : null,
      imageHeight: Number.isFinite(imageHeight) ? imageHeight : null,
      expiresAt: Number(native?.capturedAt ?? Date.now()) + frameFreshnessMs,
    });
    // 方案 P1-4 的 W05：采集**当时**就登记 host 权威记录（此刻附件尺寸还未知，所以是 preview）。
    // 附件层随后报告实际尺寸时由 reportAttachment 升级成 actionable——这才是"先有帧，再有可行动 token"。
    try {
      hostFrames.noteFromFrame({
        frameId,
        recorded: { hwnd, bounds, provider, scale, imageWidth, imageHeight,
          pid:native?.pid, processCreatedAt:native?.processStart, source:hwnd>0?'window':'screen',
          capturedAt:Number(native?.capturedAt??Date.now()),
          // Keep the coordinate record through model reasoning; native dispatch still checks the live target/content.
          expiresAt:Number(native?.capturedAt??Date.now()) + frameFreshnessMs,
          ...(native?{nativeSnapshot:native,sourceRectPx:native.surface,
            cropRectSourcePx:{x:Number(native.surface.x)+Number(native.crop.x),y:Number(native.surface.y)+Number(native.crop.y),width:Number(native.crop.width),height:Number(native.crop.height)},
            imageToDesktop:[Number(native.crop.width)/Number(native.encoded.width),0,Number(native.surface.x)+Number(native.crop.x),0,Number(native.crop.height)/Number(native.encoded.height),Number(native.surface.y)+Number(native.crop.y)],
            imageWidth:Number(native.encoded.width),imageHeight:Number(native.encoded.height)}:{}) },
        freshness: 'fresh',
        session: String(exec?.agent?.session?.id ?? ''),
        generation: String(backend?.info?.generation ?? ''),
      });
    } catch { /* 登记失败不影响这次采集 */ }
  }



  /**
   * How a call ended, in the vocabulary the histogram uses.
   *
   * `delivery` matters as much as the exception: a driver exit and a refusal both throw, but only
   * one of them means the input may have reached the desktop, and the latency report is where
   * that difference has to stay visible.
   */
  function latencyOutcome(error) {
    const code = String(error?.code ?? '');
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (code === 'ABORTED' || code === 'CANCELLED' || message.includes('[CANCELLED]')) return 'cancelled';
    // 方案 K01：预算用光（`DEADLINE_EXCEEDED`）与 worker 自己超时（`TIMEOUT`）在统计里是同一类
    // 终态——"这次没有在给它的时间里完成"，两者都不该被记成 rejected。
    if (/TIMEOUT|DEADLINE/.test(code) || /timed out|timeout/i.test(message)) return 'timeout';
    if (['WORKER_EXITED', 'SPAWN_FAILED', 'NO_WORKER_SCRIPT', 'DRIVER_EXIT'].includes(code)) return 'driver_exit';
    return 'rejected';
  }

  /**
   * 证据查询的所有者票据：从请求里取、验、并把拒绝写回去（复核第 2 条）。
   *
   * 两个名字都接受：`?ticket=` 便于 curl / 日志里复现，`x-computer-use-ticket` 头便于一个真正的客户端
   * 不把票据留在 URL 里。**`sessionKey` 仍然要，但它只是筛选**：票据决定"你能不能读这个会话的证据"。
   *
   * 拒绝一律带码：`EVIDENCE_TICKET_REQUIRED / UNKNOWN / EXPIRED / SESSION_MISMATCH / PURPOSE_MISMATCH /
   * EXHAUSTED`。403 用于"你不是所有者"，401 用于"你的票过期了"——后者是可以靠重新开启开关解决的那一种。
   *
   * @returns `true` when the caller may read; `false` after the refusal has been written.
   */
  function requireEvidenceTicket(req, params, sessionKey, purpose, res, bodyTicket = '') {
    const header = req?.headers?.['x-computer-use-ticket'] ?? req?.headers?.['X-Computer-Use-Ticket'];
    // POST 路由拿不到查询串时，票据也可以放在 body 里（`/presentation` 就是这么用的）。
    const ticket = String(params?.get?.('ticket') ?? header ?? bodyTicket ?? '');
    const verdict = queryTickets.redeem({ ticket, sessionId: sessionKey, purpose });
    if (verdict.ok === true) return true;
    // 401 vs 403 是两种不同的下一步：
    //   * 401（过期 / 用尽）——票本身该换了，用户重新申请即可；
    //   * 403（没带 / 不认识 / 换会话 / 换用途）——这张票根本不属于这个请求，重试没有意义。
    const notOwner = [TICKET_CODES.REQUIRED, TICKET_CODES.UNKNOWN, TICKET_CODES.SESSION, TICKET_CODES.PURPOSE].includes(verdict.code);
    const status = notOwner ? 403 : 401;
    // 拒绝要留痕：谁在什么时候拿着一张不行（或没有）的票问哪个会话的证据。日志里没有票据值本身。
    try {
      ctx?.logger?.warn?.('computer-use: evidence query refused (%s) for session %s: %s', verdict.code, sessionKey, verdict.reason);
    } catch {
      /* a logger must not turn a refusal into a crash */
    }
    sendJson(res, status, { ok: false, code: verdict.code, error: verdict.reason, purpose });
    return false;
  }

  /**
   * 这次公开调用自己的预算（方案 K01 / 4.3）。
   *
   * 关键区别是"命名"与"默认"：调用方明确给了 `timeout_ms` / `deadline_ms`，那个数**就是总额**——
   * 再往上加启动时间正是旧实现被 800 ms 预算放大成 800+启动+800 的原因。没命名时，工具自身的
   * 上限加上它可能要花的启动时间，于是未命名的调用不会比以前更短。
   */
  function publicCallBudgetMs(name, args) {
    const num = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
    if (name === 'computer_observe') {
      const asked = Math.min(60_000, num(args?.timeout_ms)) || 0;
      return resolveTotalBudget({
        named: asked,
        ownDefaultMs: 20_000,
        startupMs: startTimeoutMs,
      });
    }
    if (name === 'computer_actions') {
      const asked = num(args?.deadline_ms);
      return resolveTotalBudget({
        named: asked,
        ownDefaultMs: 60_000,
        startupMs: startTimeoutMs,
        // 批次自己的 deadline 不含传输与附件那一段；给它的余量是明说的，不是悄悄补的。
        extraMs: asked > 0 ? 20_000 : 0,
        maximumMs: 600_000,
      });
    }
    if ((name === 'computer_app_session' && String(args?.op ?? 'state') === 'open') ||
        ((name === 'computer_launch' || name === 'app_launch') && args?.foreground !== true)) {
      return resolveTotalBudget({
        named: 0,
        ownDefaultMs: APP_OPEN_TIMEOUT_MS,
        startupMs: 0,
        maximumMs: 600_000,
      });
    }
    const asked = num(args?.deadline_ms) || num(args?.timeout_ms);
    return resolveTotalBudget({
      named: asked,
      ownDefaultMs: Math.max(actionTimeoutMs, 45_000),
      startupMs: startTimeoutMs,
      maximumMs: 600_000,
    });
  }

  /**
   * 每个 `exec` 对象对应的公开调用上下文。
   *
   * 用 WeakMap 而不是给 `exec` 加字段：宿主传进来的对象不属于本插件，往上面塞属性既可能被冻结，
   * 也会让"这个字段是谁写的"变成下一个人的考古工作。同一次公开调用里所有 `call()` 都拿到同一个
   * 上下文，于是"一个预算"不是靠调用方自觉传参维持的。
   */
  const CALL_CONTEXTS = new WeakMap();
  const CALL_CLEANUPS = new WeakMap();

  /** 公开调用入口处建立（恰好一次）这次调用的上下文。 */
  function openPublicCallContext(name, args, exec) {
    if (exec === null || typeof exec !== 'object') return null;
    const existing = CALL_CONTEXTS.get(exec);
    if (existing !== undefined) return existing;
    let publicTurnFailure = null;
    sessions.remember(exec?.agent?.session);
    const owner = ownerFor(exec?.agent?.session?.id);
    const ownerEpoch = sessions.epoch(owner);
    const context = createCallContext({
      sessionId: exec?.agent?.session?.id ?? '',
      turnId: (turnIdOf(exec) ?? lifecycle.turnFor(exec?.agent?.session?.id)),
      authEpoch: sessions.epoch(sessionKey(exec?.agent?.session?.id)),
      timeoutMs: publicCallBudgetMs(name, args),
      signal: exec?.signal ?? null,
      // Keep authorization and turn cancellation alive across worker calls and attachment awaits.
      // The dispatch gate still performs its command-specific checks immediately before sending.
      authorize: name === 'computer_stop' ? null : () => {
        requireGrant(exec);
        if (sessions.epoch(sessionKey(exec?.agent?.session?.id)) !== context.authEpoch || sessions.epoch(owner) !== ownerEpoch) throw Object.assign(new Error('[NOT_AUTHORIZED] authorization changed during the call'), {code:'NOT_AUTHORIZED',delivery:'not_sent'});
      },
      turnOpen: () => { if (publicTurnFailure) throw publicTurnFailure; },
    });
    if (name !== 'computer_stop') {
      const untrack = execution.track(context.sessionId, {abort:reason=>context.abort(reason)});
      const turn = lifecycle.beginCall({sessionId:context.sessionId,turnId:context.turnId,epoch:context.authEpoch,label:name,onAbort:reason=>context.abort(reason)});
      if (!turn.ok) publicTurnFailure = Object.assign(new Error(`[TURN_CLOSED] ${turn.message}`), {code:'TURN_CLOSED',delivery:'not_sent'});
      CALL_CLEANUPS.set(context, () => { untrack(); if (turn.ok) lifecycle.endCall(turn.context); });
    }
    CALL_CONTEXTS.set(exec, context);
    return context;
  }

  /**
   * 这次公开调用结束时解绑上下文。
   *
   * `exec` 是宿主的对象，它的**身份不等于一次调用的身份**：同一个 `exec` 对象被两个工具调用复用
   * 是允许的（测试里就发生了），而按对象缓存上下文会让第二次调用继承第一次的预算——第一次
   * `timeout_ms: 500` 的观察因此可能拿到上一次 50 s 的预算。只按调用解绑，才叫"一次调用一个预算"。
   */
  function closePublicCallContext(exec, context) {
    if (context === null || exec === null || typeof exec !== 'object') return;
    CALL_CLEANUPS.get(context)?.();
    CALL_CLEANUPS.delete(context);
    if (CALL_CONTEXTS.get(exec) === context) CALL_CONTEXTS.delete(exec);
  }

  /** 某次公开调用的上下文；没有（例如内部直调）时返回 null。 */
  function callContextOf(exec) {
    if (exec === null || typeof exec !== 'object') return null;
    return CALL_CONTEXTS.get(exec) ?? null;
  }

  /**
   * 瘦身（方案 §6.3）：有界的最近失败摘要，替代原来的全量 trace。
   *
   * 规则就是边界：每会话最多 10 条、全插件最多 20 条、10 分钟 TTL、只在内存里；只记工具名、时间、
   * 错误码与投递状态。**不**记输入文本、页面内容、完整路径或截图，也**不**记成功的调用。
   * 面板把错误码映射成一句短中文，详细调试仍用开发运行或宿主自己的日志。
   */
  const recentErrors = (() => {
    let rows = [];
    const ttlMs = 10 * 60_000;
    const limit = 20;
    const now = () => Date.now();
    const prune = () => { rows = rows.filter((row) => now() - row.at < ttlMs); };
    return {
      add({ sessionId, tool, code, delivery }) {
        const owner = String(sessionId ?? '');
        prune();
        rows.push({
          sessionId: owner,
          tool: String(tool ?? ''),
          code: String(code ?? 'UNKNOWN').slice(0, 48),
          delivery: String(delivery ?? 'unknown').slice(0, 16),
          at: now(),
        });
        const own = rows.filter((row) => row.sessionId === owner).slice(-10);
        rows = rows.filter((row) => row.sessionId !== owner).concat(own).sort((a, b) => a.at - b.at).slice(-limit);
      },
      read(sessionId) {
        const owner = String(sessionId ?? '');
        prune();
        return rows.filter((row) => row.sessionId === owner).map((row) => ({ ...row }));
      },
      forget(sessionId) {
        const owner = String(sessionId ?? '');
        rows = rows.filter((row) => row.sessionId !== owner);
      },
    };
  })();

  /**
   * 工具调用的最外层包装（瘦身版）。
   *
   * 以前这一层同时做五件事：预算上下文、延迟直方图、证据收集器、trace 记录与调用节奏统计。现在只留
   * **预算上下文**——每次公开调用有自己的总时限与取消归属（P1-8/P1-9），拒绝/取消/超时都只在
   * `finally` 里收尾一次；不再为每次调用构造审计对象，也不写任何落盘记录。
   *
   * 仍然保留的一件事是窗口画像：一次读或写告诉我们"这个窗口能不能读、输入有没有送到"。它只写内存里
   * 的有界表（见 `noteCapability`），不产生 trace、不改调用结果。
   */
  function withTrace(definition) {
    const original = definition.execute;
    return {
      ...definition,
      async execute(args, exec) {
        // One context per invocation, including concurrent tools sharing the host exec object.
        if (exec !== null && typeof exec === 'object') exec = Object.create(exec);
        const callContext = openPublicCallContext(definition.name, args, exec);
        const observed = {
          tool: definition.name,
          session: sessionKey(exec?.agent?.session?.id),
          args: { hwnd: Number(args?.hwnd ?? args?.window ?? 0) },
        };
        metrics.toolCalls += 1;
        const petWasEnabled = pet.beginPublicCall();
        try {
          const value = await original.call(this, args, exec);
          callContext?.finishOnce('success');
          try {
            noteCapabilityFromValue(observed, value);
            noteCapabilityFromCapture(observed, value);
            noteCapabilityFromWaits(observed, value);
          } catch {
            // 画像只是下一次的提示，失败不改结果。
          }
          return value;
        } catch (error) {
          metrics.refusals += 1;
          const message = error instanceof Error ? error.message : String(error);
          // "它可能已经到了桌面"是最贵的一种错，单独计数，不并进拒绝总数。
          if (message.includes('[TARGET_OCCLUDED]')) metrics.guardInterceptions += 1;
          // 失败摘要：只留工具名、错误码与投递状态，不记参数与页面内容（方案 §6.3）。
          try {
            recentErrors.add({ sessionId: observed.session, tool: definition.name, code: error?.code, delivery: error?.delivery });
          } catch {
            // 摘要失败不改结果。
          }
          try {
            noteCapabilityFromFailure(observed, message);
          } catch {
            // 同上。
          }
          callContext?.finishOnce(latencyOutcome(error));
          throw error;
        } finally {
          pet.endPublicCall(petWasEnabled);
          callContext?.dispose();
          // 解绑按**这次调用**而不是这个 `exec` 对象：下一次公开调用要拿它自己的预算。
          closePublicCallContext(exec, callContext);
        }
      },
    };
  }
  const defineTracedTool = (definition) => defineTool(withTrace(definition));

  /**
   * 这一个插件实例里，被宿主拒绝过的工具描述符。
   *
   * 存在的理由就是本文件开头那段事故：`defineTool` 抛了一句
   * `unsupported JSON schema: parameters.region.additionalProperties must be explicitly true or false`，
   * `apply()` 整体中断，**工具与路由一个都没注册**；而客户端半走另一条加载路径，于是
   * 「电脑操作」芯片照常显示、点下去毫无反应，界面上没有任何东西说明为什么。
   *
   * 一个工具的描述符不该有权把整个能力带走。所以十六处注册逐条兜住，失败的留在这里，
   * 由 `/computer-use/status` 的 `runtime.registrationFailures` 报出来——同样的症状下一次
   * 会自己说出是哪个工具、哪一句。
   */
  const registrationFailures = [];
  /** 注册成功的工具名。与失败清单凑成"这一版到底装上了哪些工具"的完整答案。 */
  const registeredToolNames = [];

  /**
   * 注册一个工具，只让失败留在它自己身上。
   * @param definition - 已经过 `defineTracedTool` 的描述符。
   * @returns 注册成功与否。
   */
  /**
   * 方案 P0-4 第 1–2 步：把一次调用规范成"一个动作"，并按动作决策判断能不能派发。
   *
   * 与 `confirmPolicy` 的区别见 `actionDecision` 的注释。这里做三件事：
   *   1. 规范化：tool + action + 会改变效果的参数 + 目标指纹 → `actionHash`（文本类参数只进长度与
   *      指纹，原文不进票）；
   *   2. 找票：同会话里有没有一张**没用过**、hash 相符的票 → 用 `consume` 原子消费（并发只有一个
   *      成功）；
   *   3. 没有票就**不派发**：confirm 记一条 pending 并报 `APPROVAL_PENDING`，preapprovable 报
   *      `APPROVAL_REQUIRED`，handoff 报 `HANDOFF_REQUIRED`（连 pending 都不记：那不是等我们做）。
   *
   * 等待人类批准时**没有**租约、没有 held input：这一步发生在 `writeLease.acquire` 之前，所以一个
   * 挂着的批准不会挡住别人的写（方案 P0-4 第 6 条）。
   */
  /**
   * 方案 P0-5：这一次动作指向的到底是哪一个进程实例？
   *
   * 先看缓存（带年龄），需要时用 worker 的 `procident` 采一次；旧 EXE 没有这条命令时返回 null，
   * 目标指纹就保持原来的弱标签——**不猜、不补**。
   */
  async function identityFor(exec, hwnd) {
    const handle = Number(hwnd) || 0;
    if (handle <= 0) return null;
    const row = Array.isArray(lastEnumeration?.windows) ? lastEnumeration.windows.find((one) => Number(one?.hwnd) === handle) : null;
    const pid = Number(row?.pid ?? 0);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const cached = identityCache.lookup(pid);
    if (cached !== null && (cached.ageMs ?? 0) <= 7_500) return cached;
    try {
      const reply = await call(exec, IDENTITY_COMMAND, { pid }, { timeoutMs: 2_000 });
      const identity = identityCache.note(normalizeIdentity({ ...reply, sampledAt: Date.now() }));
      return identity === null ? cached : identity;
    } catch {
      // 采不到就用手里的（可能过期），标签会如实是老样子。
      return cached;
    }
  }

  function actionIntentFor(toolName, args, kind, identity = null) {
    const hwnd = targetHwndFor(args) || Number(args?.window ?? 0) || 0;
    const target = targetFingerprint({
      hwnd,
      enumeration: lastEnumeration?.windows ?? null,
      observedAt: lastEnumeration?.at ?? null,
      frame: typeof args?.from_frame === 'string' ? args.from_frame : '',
      identity,
    });
    return normalizeIntent({ tool: toolName, args, kind, target, basis: `confirm-policy classified "${toolName}" as ${kind}` });
  }

  const approvedBrowserDialogs = new WeakMap();

  function approvalEpochs(exec) {
    return {
      authEpoch: sessions.epoch(sessionKey(exec?.agent?.session?.id)),
      policyVersion,
      // 用 worker 的代次而不是一个自增数：登记表里的每个 frame/snapshot 都带着同一串代次，换一个
      // worker 就等于换了一张登记表，旧票必须跟着失效。
      registryEpoch: registryEpochNow(),
    };
  }

  /** 找到并消费一张绑定了这个动作的票。返回 `{ ok, code, reason }`。 */
  function consumeTicketFor({ sessionId, turnId, intent, epochs }) {
    const listing = approvals.list(sessionId);
    const candidate = listing.tickets.find((one) => one.consumedAt === null && one.actionHash === intent.actionHash);
    if (candidate === undefined) return { ok: false, code: 'APPROVAL_PENDING', reason: 'no usable ticket is bound to this action yet' };
    return approvals.consume({ ticketId: candidate.ticketId, intent, sessionId, turnId, epochs });
  }

  /**
   * 门禁的第二个轴。返回 null 表示"可以派发"，否则返回要抛的错误。
   * @param input.tool, input.args, input.exec, input.kind
   */
  async function enforceActionDecision({ tool, args, exec, kind }) {
    if (kind === 'read') return null;
    const decision = actionDecision;
    if (decision === 'auto') return null;
    const sessionId = String(exec?.agent?.session?.id ?? '');
    const turnId = (turnIdOf(exec) ?? lifecycle.turnFor(exec?.agent?.session?.id));
    // 方案 P1-6：批准之前先问清楚"是哪个进程实例"，采不到就按弱身份走。
    let intent;
    if (tool === 'browser_actions') {
      const endpoint = resolveBrowserEndpoint(sessionId);
      const browser = await browserSessionFor(sessionId, endpoint, exec, 'write');
      const tabs = await browser.session.tabs({ timeoutMs: 2000 });
      // 方案高优先级第 1 条：批准侧和读写两条路径共用 `resolveBrowserTab`。旧代码在这里用
      // `/^\d+$/` + `tabs[index]`，同一份输入在两侧会落到不同页面：`'007'` 在批准侧是第 8 页，
      // 在派发侧什么都不是——票据描述的目标因此可以和真正被写的页面不是同一个。
      // 只有"没有点名"才允许既有的单标签兜底；显式点名的值解析不出来就是拒发，绝不回落。
      const namedTab = args?.tab !== undefined && args?.tab !== null && `${args?.tab}` !== '';
      const requested = namedTab ? `${args?.tab}` : (browser.session.boundTargetId === undefined ? '' : `${browser.session.boundTargetId}`);
      const target = resolveBrowserTab({ tabs, wanted: requested, allowIndex: namedTab }).target
        ?? (requested === '' && tabs.length === 1 ? tabs[0] : null);
      if (!target) return Object.assign(new Error('Read and select a browser tab before requesting approval'), { code: 'APPROVAL_BROWSER_TARGET_REQUIRED', delivery: 'not_sent' });
      const attached = await browser.session.prepare(target.id, ['Page'], { timeoutMs: 2000 });
      const dialog = String(args?.steps?.[0]?.action ?? '') === 'dialog' ? browser.connection.dialogs.get(attached) : undefined;
      let documentGeneration;
      if (dialog !== undefined) {
        // A modal blocks renderer queries. Bind approval to the live dialog event instead.
        approvedBrowserDialogs.set(exec, dialog);
        documentGeneration = `dialog:${dialog.id}`;
      } else {
        const tree = await browser.connection.send('Page.getFrameTree', {}, { sessionId: attached, timeoutMs: 2000 });
        documentGeneration = String(tree.frameTree?.frame?.loaderId ?? '');
      }
      const identity = browser.identity ?? browserSessions.get(sessionId + '|' + endpoint)?.identity;
      intent = normalizeIntent({ tool, args, kind, target: { hwnd: 0, frame: '', source: 'signed-cdp-process',
        pid: identity.pid, processCreatedAt: identity.creationTime, imagePath: identity.image, imageSha256: identity.sha256,
        signed: true, signerThumbprint: identity.signerThumbprint, endpoint,
        browserId: browser.connection.negotiated.webSocketDebuggerUrl, targetId: target.id,
        documentGeneration }, basis: dialog === undefined ? 'OS-verified browser process and live CDP document' : 'OS-verified browser process and open CDP dialog' });
    } else {
      const identity = await identityFor(exec, Number(args?.window ?? 0) || targetHwndFor(args) || 0);
      intent = actionIntentFor(tool, args, kind, identity);
    }
    const epochs = approvalEpochs(exec);

    // confirm：只有"这张票就是这个动作"才算数。preapprovable 也接受一张精确的票（更窄总是可以的）。
    if (decision === 'confirm' || decision === 'preapprovable') {
      const consumed = consumeTicketFor({ sessionId, turnId, intent, epochs });
      if (consumed.ok === true) return null;
      // 票存在但用不了（换参、换目标、换轮次、epoch 过期）时，必须把**真实的**理由报出来，
      // 不能落到"请先申请批准"——那会让用户以为他没批准过。
      if (consumed.code !== 'APPROVAL_PENDING' && consumed.code !== 'APPROVAL_UNKNOWN_TICKET') {
        const mismatch = new Error(`[${consumed.code}] ${consumed.reason}. Nothing was dispatched; the approval in hand does not cover this action, so decide again from what is on screen.`);
        mismatch.code = consumed.code;
        mismatch.delivery = 'not_sent';
        mismatch.actionHash = intent.actionHash;
        return mismatch;
      }
    }

    if (decision === 'preapprovable') {
      const covered = approvals.findPreapproval({ sessionId, intent });
      if (covered !== null) {
        const used = approvals.usePreapproval({ preapprovalId: covered.preapprovalId, intent, sessionId });
        if (used.ok === true) return null;
      }
    }

    const verdict = decideAction({ decision, kind, hasPreapproval: false, hasTicket: false });
    if (verdict.needs === 'handoff') {
      const handoff = new Error(`[HANDOFF_REQUIRED] ${verdict.reason}. Nothing was dispatched — this one is the user's to perform; do it (or ask them to), then observe again to see the result.`);
      handoff.code = 'HANDOFF_REQUIRED';
      handoff.delivery = 'not_sent';
      return handoff;
    }

    // 记一条 pending（同一个动作只记一条），把 id 交给调用方/面板。
    const existing = approvals.findPending({ sessionId, actionHash: intent.actionHash });
    const record = existing ?? approvals.beginPending({ sessionId, turnId, intent, steps: Array.isArray(args?.steps) ? args.steps.length : 1 }).record;
    const pendingActionId = record.pendingActionId;
    const pending = new Error(
      verdict.needs === 'preapproval'
        ? `[APPROVAL_REQUIRED] ${verdict.reason}. A pending action is recorded as ${pendingActionId} (action ${intent.actionHash.slice(0, 12)}, target hwnd ${intent.targetFingerprint?.hwnd ?? 'unknown'}); nothing was dispatched. Approve that scope in the 电脑操作 panel (or by the trusted host channel when it exists), then repeat this same call.`
        : `[APPROVAL_PENDING] ${verdict.reason}. It is recorded as ${pendingActionId} (action ${intent.actionHash.slice(0, 12)}, target hwnd ${intent.targetFingerprint?.hwnd ?? 'unknown'}); nothing was dispatched. Approve that exact action in the 电脑操作 panel, then repeat this same call — a ticket for a different action, target or turn is refused.`,
    );
    pending.code = verdict.code;
    pending.delivery = 'not_sent';
    pending.pendingActionId = pendingActionId;
    pending.actionHash = intent.actionHash;
    pending.needs = verdict.needs;
    return pending;
  }

  /**
   * 前台闸门（方案「在当前 agent 对话中批准使用主桌面」第 3 条：每次派发都先选可用的后台路径）。
   *
   * 返回 `null` 表示这一笔根本不碰主桌面（页面内动作、来宾环境，或纯读）；返回一个 decision 表示它确实
   * 用了主桌面，回执按方案标「前台执行」。没有有效许可时**抛错**——闸门在派发之前，所以 `delivery`
   * 就是 `not_sent`，问题（待办 id 与三个选项）跟着错误一起交给对话。
   */
  async function enforceForegroundGate(definition, args, exec, kind) {
    const { ownerKey: sessionId, selfKey, isSubagent } = lineageFor(exec?.agent?.session?.id);
    const generation = modes.generation(sessionId);
    // 切换模式期间新派发一律关闭；已停止的会话与旧代次的派发同样一律拒——否则"停止之后还能派发一次"
    // 就成了最糟糕的那种竞态。判定与文案在 internal/background-gate.mjs 里，可单测。
    const dispatchStop = dispatchRefusal(modes.checkDispatch({ sessionId, generation }));
    if (dispatchStop !== null) throw dispatchStop;
    const tool = String(definition.name ?? '');
    const issue = backgroundRouteIssue(exec, tool, args);
    if (issue) throw Object.assign(new Error(issue), { code:'BACKGROUND_ROUTE_REQUIRED', delivery:'not_sent' });
    if (kind === 'read') return null;
    const taskId = foregroundTaskOf(exec);
    const forceBackground = forceBackgroundFor(exec);
    const strict = forceBackground || modes.resolve(sessionId).strictBackground;
    const managed = managedBrowsers.get(selfKey);
    if (tool === 'computer_browser' && args?.op === 'launch' && closedBrowserTasks.get(selfKey) === taskId)
      throw Object.assign(new Error('[HEADLESS_CLOSED_BY_USER] 用户已关闭本任务的后台浏览器。停止本次网页操作。'),
        { code: 'HEADLESS_CLOSED_BY_USER', delivery: 'not_sent' });
    if (managed?.headless && managed.inputOwner === 'manual') {
      if (tool === 'browser_actions') {
        throw Object.assign(new Error('[BROWSER_MANUAL_CONTROL] 用户正在接管后台浏览器，等待用户点击「交回 agent」后再继续执行网页动作。'),
          { code: 'BROWSER_MANUAL_CONTROL', delivery: 'not_sent' });
      }
      if (tool === 'computer_browser' && args?.op === 'close') {
        throw Object.assign(new Error('[BROWSER_MANUAL_CONTROL] 用户正在接管后台浏览器，暂不关闭；请等待用户点击「交回 agent」或由用户关闭查看器。'),
          { code: 'BROWSER_MANUAL_CONTROL', delivery: 'not_sent' });
      }
    }
    if (strict && definition.name === 'computer_browser' && args?.op === 'close' && (!managed || managed.headless)) return null;
    if (strict && definition.name === 'computer_browser' && (args?.op ?? 'launch') === 'launch' && !args?.mode) {
      args = { ...args, mode: 'headless' };
    }
    if (managed?.headless && ((['show', 'hide'].includes(args?.op) && definition.name === 'computer_browser') ||
        (definition.name === 'browser_actions' && (args?.op === 'window' || args?.steps?.some(step => step.action === 'window'))))) {
      throw Object.assign(new Error('请从任务栏打开或收起「后台浏览器」查看器。'), { code: 'HEADLESS_NO_WINDOW', delivery: 'not_sent' });
    }
    const needsPermission = strict && needsMainDesktop({ tool, args, kind }).required;
    const persistentApproval = needsPermission && foregroundApprovals.summary(sessionId).grants
      .some(grant => grant.taskId === taskId && grant.generation === generation);
    if (needsPermission && (taskId === 'task' || (args?.steps?.length > 1 && !persistentApproval && !desktopFallback(exec)))) {
      throw Object.assign(new Error('前台操作需要绑定当前任务，以单步派发。'), { code: 'FOREGROUND_STEP_REQUIRED', delivery: 'not_sent' });
    }
    const step = args?.steps?.[0];
    const hwnd = targetHwndFor(args) || targetHwndFor(step);
    if (needsPermission && ((!hwnd && ['computer_key', 'computer_type', 'computer_paste'].includes(tool)) ||
        (tool === 'computer_actions' && args.steps?.some(one => ['key', 'type', 'paste'].includes(one?.action) && !targetHwndFor(one))))) {
      throw Object.assign(new Error('先用 computer_windows 确定接收键盘的窗口，再在步骤中指定 into_hwnd。'),
        { code: 'FOREGROUND_TARGET_REQUIRED', delivery: 'not_sent' });
    }
    async function sampleTarget() {
      if (!needsPermission || !hwnd) return targetFingerprint({ hwnd });
      const checked = await guardWindow(exec, hwnd, 'foreground approval', { allowMinimized: true });
      const identity = checked.ok && checked.row?.pid
        ? normalizeIdentity(await call(exec, IDENTITY_COMMAND, { pid: checked.row.pid }, { timeoutMs: 2000 }))
        : null;
      if (!identity?.strong) throw Object.assign(new Error('无法核实前台目标窗口及其进程实例，请重新观察。'),
        { code: 'FOREGROUND_TARGET_CHANGED', delivery: 'not_sent' });
      const fingerprint = targetFingerprint({ hwnd, enumeration: [checked.row], identity });
      delete fingerprint.observedAt;
      return fingerprint;
    }
    const initial = await sampleTarget();
    const intent = normalizeIntent({ tool, args, kind, target: initial, basis: 'foreground-gate' });
    const evaluate = () => gateForeground({
      modes,
      approvals: foregroundApprovals,
      forceBackground,
      backgroundFailure: appTaskFor(exec)?.foregroundReason,
      foregroundReason: desktopFallback(exec) ? '本机应用后台暂不可用，可在「设置 → 电脑控制插件 → 常规与权限」查看环境状态' : '',
      sessionId,
      taskId: foregroundTaskOf(exec),
      generation,
      sourceLabel: isSubagent ? '来自子代理 ' + selfKey.slice(-8) : '',
      tool: String(definition?.name ?? ''),
      args,
      kind,
      actionHash: isSubagent ? intent.actionHash + ':' + selfKey : String(intent.actionHash ?? ''),
      targetFingerprint: intent.targetFingerprint ?? null,
    });
    let decision = evaluate();
    if (decision.code === 'FOREGROUND_REQUIRED' && decision.pendingActionId) {
      const answer = await foregroundDialogs.wait({ id: decision.pendingActionId, sessionId, taskId,
        expiresAt: decision.expiresAt, signal: callContextOf(exec)?.signal ?? exec?.signal });
      if (!answer || exec?.signal?.aborted) throw foregroundRefusal(decision);
      requireGrant(exec);
      const stopped = dispatchRefusal(modes.checkDispatch({ sessionId, generation }));
      if (stopped) throw stopped;
      if (foregroundTaskOf(exec) !== taskId) throw foregroundRefusal(decision);
      if (hwnd && !sameTarget(initial, await sampleTarget())) {
        throw Object.assign(new Error('批准期间窗口或进程身份已改变，请重新观察。'),
          { code: 'FOREGROUND_TARGET_CHANGED', delivery: 'not_sent' });
      }
      decision = evaluate();
    }
    if (decision.ok !== true) throw foregroundRefusal(decision);
    if (!decision.foreground) return null;
    let period = foregroundPeriods.get(sessionId);
    if (!period || period.taskId !== taskId || period.generation !== generation) {
      period = { taskId, generation };
      foregroundPeriods.set(sessionId, period);
    }
    foregroundCalls.set(exec, period);
    return decision;
  }

  /**
   * 方案 P0-4 的派发侧门禁：按 `confirmPolicy`（类型轴）与 `actionDecision`（动作轴）决定这次调用
   * 是否需要事先批准。
   *
   * 旧轴（覆盖范围）保留原样：会话级、限时、带种别。新轴见 `enforceActionDecision`。
   * 两条轴都在 `writeLease.acquire` 之前：被拒的调用不占控制权、不启动 worker、**什么都不发**。
   */
  let backgroundAppTool;
  async function routeDesktopLaunch(args, exec) {
    const id = String(exec?.agent?.session?.id ?? '');
    const mode = modes.resolve(id);
    if (!mode.strictBackground && !forceBackgroundFor(exec)) return null;
    if (args?.foreground === true) return null;
    if (mode.mode === 'background') await childSessionReadiness.read();
    if (desktopFallback(exec)) return null;
    if (!isAppBackground(mode.mode)) {
      return {status:'unsupported', note:'这轮要求后台应用操作。请使用当前会话的「后台（自动）」或「应用后台」模式。'};
    }
    const name = typeof args?.target === 'string' ? args.target.trim() : '';
    const document = /^[a-z][a-z0-9+.-]{1,}:|^\\\\/i.test(name) ||
      (/\.[a-z0-9]{1,6}$/i.test(name) && !/\.exe$/i.test(name));
    if (!name || document || args.cwd || args.kind || args.arguments?.length ||
        args.verifyWindow === false || args.detach === false) {
      return {status:'unsupported', note:'后台应用请只提供已安装应用名称或本机 .exe 路径；网页请使用无头浏览器。后台资料由插件默认保留。'};
    }
    if (!backgroundAppTool) return {status:'unsupported', note:'当前 Harness 未加载后台应用工具。'};
    return backgroundAppTool.execute({op:'open',app:name}, exec);
  }
  const launchBackgroundNote = result => result.status === 'opened'
    ? ((result.backend === 'native-sidebar' || result.backend === 'private-desktop') && result.note
      ? result.note
      : '已在后台子会话启动。使用 computer_app_session 和 environment_id 查看并继续操作。')
    : result.note + ' 如确需使用主桌面，请通过 foreground=true 请求对话批准。';

  function withConfirmationGate(definition) {
    const original = definition?.execute;
    if (typeof original !== 'function') return definition;
    const receipt = foregroundOutput(definition);
    return {
      ...definition,
      ...(receipt.output ? { output: receipt.output } : {}),
      async execute(args, exec) {
        // Stop still checks session ownership, but must not wait for approval or the writer.
        if (definition.name === 'computer_stop') return original.call(definition, args, exec);
        const lineage = requireGrant(exec);
        const publicCall = callContextOf(exec);
        const assertLive = () => {
          publicCall?.assertLive();
          requireGrant(exec);
          if (emergencyLatch !== null) throw Object.assign(new Error('[ABORTED] 电脑操作已急停。'), { code: 'ABORTED', delivery: 'not_sent' });
        };
        assertLive();
        if (definition.name === 'computer_launch') {
          const routed = await routeDesktopLaunch(args, exec);
          if (routed) {
            const routedBackend = routed.backend || 'child-session';
            return {
              resolvedAs: routedBackend, file: routed.result?.executable ?? args.target, pid: routed.result?.pid ?? 0,
              process: routed.result?.process ?? '', hwnd: 0, title: routed.result?.title ?? '', waitedMs: 0,
              matchedBy: routed.verified ? routedBackend : 'none', note: launchBackgroundNote(routed),
              wasRunning: false, useCount: 0, useCountKnown: false,
              ...(routed.environmentId ? { environmentId: routed.environmentId } : {}),
            };
          }
        }
        // 等级是**活的**：`/computer-use/confirm-level` 改了它之后，下一次派发就按新等级判断。
        // 在包装时把等级捕获成常量，等于让面板上的下拉框只影响"下次重启"。
        const level = activeLevel;
        // 授权/回合门禁先跑：没开启会话时该报的是 `电脑操作尚未在本会话开启`，不是"请先批准"。
        const sessionKey = lineage.selfKey;
        const kind = classifyCall(definition.name, args);
        // 后台模式：严格后台的任务不许在主桌面上注入输入。要么已有前台许可（放行，回执标「前台执行」），
        // 要么在对话里提问并**保持暂停**。它在确认与租约之前：被暂停的调用不占控制权、不启动 worker。
        const foregroundDecision = await enforceForegroundGate(definition, args, exec, kind);
        if (gatedKinds(level).has(kind)) {
          const check = confirmations.check({ sessionKey: lineage.ownerKey, kind });
          if (!check.ok) {
            // 稳定 code 挂在错误上（旧实现只有消息里有 `[CONFIRMATION_REQUIRED]`）：调用方要能按码分支，
            // 而不是正则匹配一句人话。
            const refused = new Error(
              `[CONFIRMATION_REQUIRED] confirmPolicy is "${level}" and this call is a ${kind}, so a session-scoped ${kind} approval is needed before anything is dispatched. Open the 电脑操作 panel and allow ${kind}s for this session (it expires). Nothing was dispatched.`,
            );
            refused.code = 'CONFIRMATION_REQUIRED';
            refused.delivery = 'not_sent';
            throw refused;
          }
        }
        // 方案 P0-4：第二个轴。`auto`（出厂值）时这一行什么都不做。
        // 方案 P1-4 的 R5/W05：host 模式下，没有**已提交的宿主 token** 就不派发——不猜、不回退。
        // 旧实现问的是"这个 hwnd 有没有一条 committed observation"，那是一个诊断，不是权限：同一个句柄可以
        // 属于另一代进程、另一次观察。这里改成 token + 会话 + producer 代次 + 目标窗口 + actionability 的联合检查；
        // 请求里没带 token 时明确报 TOKEN_UNKNOWN，而不是拿 hwnd 顶上去。
        if (registryMode === 'host' && kind !== 'read' && (args?.from_frame || args?.frame_token)) {
          const handle = targetHwndFor(args) || Number(args?.window ?? 0) || 0;
          const namedFrame = typeof args?.from_frame === 'string' ? args.from_frame.trim() : '';
          const namedToken = typeof args?.frame_token === 'string' && args.frame_token.trim() !== '' ? args.frame_token.trim() : '';
          const token = namedToken !== '' ? namedToken : (namedFrame !== '' ? hostFrames.tokenFor(namedFrame) : '');
          const authority = hostFrames.authorize({ token, session: sessionKey, generation: String(backend?.info?.generation ?? ''), hwnd: handle });
          if (authority.ok !== true) {
            const refused = new Error(
              `[REGISTRY_NO_RECORD] registryMode is "host" and the host frame authority answered ${authority.code}${handle > 0 ? ` for hwnd ${handle}` : ''}: ${String(authority.reason ?? '')} Observe again and act on a frame from that read (action_sent=false, element_lookup=no_record, recovery=computer_ui).`,
            );
            refused.code = 'REGISTRY_NO_RECORD';
            refused.authority = String(authority.code ?? '');
            refused.delivery = 'not_sent';
            throw refused;
          }
        }
        const refused = await enforceActionDecision({ tool: definition.name, args, exec, kind });
        if (refused !== null) throw refused;
        assertLive();
        if (kind === 'read') return original.call(definition, args, exec);
        // 方案 P1-4.6 第 6 步：写类调用**在派发之前**进写日志，派发之后按结果收尾；租约在同一段里
        // 获取与释放，于是"谁在写""写到一半没有""这次写成功了没有"读的是同一份状态。
        const label = lineage.isSubagent ? '子代理 ' + sessionKey.slice(-8) : '主代理';
        const leaseRequest = { sessionKey, ownerSessionKey: lineage.ownerKey, isSubagent: lineage.isSubagent, label,
          action: String(definition.name ?? ''), ttl: config?.writeLeaseTtlMs, retainUntilRelease: true };
        const policy = subagentPolicy.current;
        const desktop = needsMainDesktop({ tool: definition.name, args, kind }).required;
        const lease = !desktop && policy.enabled ? null : policy.enabled && policy.concurrencyPolicy === 'queue'
          ? await writeLease.acquireWithWait({ ...leaseRequest, signal: publicCall?.signal ?? exec?.signal,
            maxWaitMs: Math.min(policy.queueTimeoutMs, publicCall?.remainingMs() ?? Infinity), assertLive })
          : writeLease.acquire(leaseRequest);
        if (lease !== null && lease.ok !== true) {
          // 拒绝要说清"谁在写"，而不只是"有东西在飞"：旧文案把持有者省掉了，用户只看到一句
          // "another write is still in flight"，既不知道等谁，也不知道是不是自己上一次调用。
          const holder = lease.holder ?? null;
          const who = holder === null
            ? 'this desktop is already being written to'
            : (holder.isSubagent ? holder.label : 'another conversation (' + holder.sessionKey + ')') + ' is writing (' + holder.action + ') right now';
          const refused = new Error(`[${lease.code}] ${who}; nothing was dispatched. Wait for it to finish, or stop it with computer_stop.`);
          refused.code = lease.code;
          refused.delivery = 'not_sent';
          if (holder !== null) refused.holder = { ...holder };
          throw refused;
        }
        // 方案 P1-4.6 第 6 步的"影响范围"：这一笔到底落在哪。引用了帧就记帧+图像坐标，否则记绝对坐标；
        // 两样都没有就记 null——写日志里宁可空一格，也不写一个自己编的位置。
        const scope = typeof args?.from_frame === 'string' && args.from_frame.trim() !== ''
          ? { kind: 'frame', frame: args.from_frame, image: { x: Number(args?.x ?? Number.NaN), y: Number(args?.y ?? Number.NaN) } }
          : (Number.isFinite(Number(args?.x)) && Number.isFinite(Number(args?.y))
            ? { kind: 'absolute', screen: { x: Number(args.x), y: Number(args.y) } }
            : null);
        const ticket = writeLog.begin({
          sessionKey,
          action: String(definition.name ?? ''),
          leaseId: lease?.leaseId ?? '',
          scope,
          // 方案 v2.1 §5.3 第 4 条：写账本必须说得出"这次写落在哪个窗口"。观察侧的
          // `relatedInFlightWrites()` 与 `observationLanes.decide()` 都只问这条记录——没有它，
          // 判断就退化成"有没有写"，一次写别的窗口也会让定向读白等。hwnd 未知（整屏坐标、键盘）
          // 时写 0，语义是"影响所有目标"。
          target: { hwnd: targetHwndFor(args) || Number(args?.window ?? 0) || 0 },
        });
        try {
          assertLive();
          if (foregroundDecision) assertDesktopPermission(exec);
          const value = await original.call(definition, args, exec);
          // 回执是事实来源：工具正常返回不等于"写成功了"。一次浏览器批次可以带着
          // `outcome: 'unknown'`（已发出、结果没读到）或 `'failed'` 返回，账本若一律记 `ok`，
          // 状态面板就会和模型手里的回执互相矛盾。判断只有一个出口。
          writeLog.end({ id: ticket.id, outcome: resolveWriteOutcome({ value }) });
          // 方案：每个实际使用主桌面的步骤都标「前台执行」。后台步骤不带这个字段。
          return markForegroundReceipt(value, foregroundDecision ?? {}, receipt.field);
        } catch (error) {
          // 抛出来的调用没有回执可读：只能看错误自身的标记与文案（原来的正则猜测保留）。
          writeLog.end({ id: ticket.id, outcome: resolveWriteOutcome({ failed: true, error }) });
          throw error;
        } finally {
          foregroundCalls.delete(exec);
          if (lease?.ok === true) writeLease.release({ leaseId: lease.leaseId, sessionKey });
        }
      },
    };
  }

  /**
   * 方案 K01 / P1-5：trace **在外、门禁在内**。
   *
   * 旧顺序是 `register(gate(trace(body)))`：确认、写租约、grant 的拒绝发生在 trace 之外，于是
   * "被拒绝的调用"在延迟统计里根本不存在——状态面板于是能显示 0 次拒绝而用户明明刚被拒过一次。
   * 现在反过来：最外层量时间与终态，内层做准入/确认/租约，两者各司其职。
   */
  const defineGatedTracedTool = (definition) => defineTool(withTrace(withConfirmationGate(definition)));

  /**
   * `computer_actions` 的 `interaction_mode` 预设包装（方案 v2.1 §6.1）。
   *
   * 位置是这条链的全部要点：`withTrace`（在 `defineTool` 里面）**先**建立公开调用上下文，预算是从
   * 那份上下文的 `budgetMs` 算的。所以预设必须在最外层解析，让上下文看到的是"补齐之后的参数"。
   *
   * 三条边界，逐条对应方案原文：
   *   · 只补缺省（见 internal/interaction-preset.mjs），显式参数永远优先，steps 一个字不改；
   *   · 不就地改写宿主传进来的对象，也不改 `exec`——参数日志里仍然是模型的原始输入；
   *   · 不在这里做超时/并发/模型相关的任何决定。
   * @param tool - 已经过 `defineTool` 的工具描述符。
   * @returns 同样的描述符，`execute` 之前先解析预设。
   */
  function withInteractionPreset(tool) {
    const original = tool?.execute;
    if (typeof original !== 'function') return tool;
    return {
      ...tool,
      async execute(args, exec) {
        return original.call(tool, resolveInteractionDefaults(args), exec);
      },
    };
  }

  function safeRegister(definition) {
    const toolName = String(definition?.name ?? '(unnamed tool)');
    try {
      // 方案 K01：`definition` 已经是 `defineGatedTracedTool(...)` 的产物——trace 在外、门禁在内、
      // 预算上下文在 trace 里建立。这里再包一层门禁只会把 trace 又塞回门禁里面。
      // 方案 P2-8：仅压缩声明说明，保留全部 schema 约束与完整 steps/batch 帮助。
      let toRegister = definition;
      if (toolName === 'computer_actions' && definition?.parameters !== undefined) {
        stepsSchemaForHelp = definition.parameters;
        toRegister = { ...definition, parameters: compactBatchOptions(compactStepsSchema(definition.parameters)) };
      }
      ctx.tools.register(compactToolDescriptions(toRegister));
      registeredToolNames.push(toolName);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      registrationFailures.push({ name: toolName, message: message.slice(0, 400) });
      ctx.logger?.error?.(
        'computer-use: tool %s was refused by the host (%s); the other tools and the chip keep working',
        toolName,
        message,
      );
      return false;
    }
  }

  // app-launch 原本也是独立插件（@local/dsh-app-launch），现并入本插件：用它启动 GUI 应用可以避开
  // 本会话环境里的 ELECTRON_RUN_AS_NODE 等变量（否则 Electron 应用会静默退化成 Node 解释器）。
  // 与"电脑操作"相互独立，只有自己的开关（config.appLaunch.enabled，默认 true）。
  // 放在这里是因为要借用刚定义的 defineTracedTool —— 这两个工具因此与其它工具一样进 trace。
  if (typeof ctx.tools?.register === 'function') {
    try {
      // `app_launch` 自己直接起进程，不走 `call`，所以策略得在这一层再包一次——
      // 否则"deny launch regedit"对 app_launch 无效，只对 computer_launch 有效。
      const launchGuarded = (definition) => {
        const original = definition?.execute;
        if (typeof original !== 'function' || String(definition?.name ?? '') !== 'app_launch') return definition;
        const receipt = foregroundOutput(definition);
        return {
          ...definition,
          ...(receipt.output ? { output: receipt.output } : {}),
          async execute(args, exec) {
            const routed = await routeDesktopLaunch(args, exec);
            if (routed) return {
              ok:routed.verified === true, target:args.target, resolved:routed.result?.executable ?? args.target,
              viaExplorer:false, pid:routed.result?.pid ?? 0, stripped:[],
              state:routed.verified ? 'window' : 'launch-failed', windows:[], durationMs:0, hint:launchBackgroundNote(routed),
              ...(routed.environmentId ? {environmentId:routed.environmentId} : {}),
            };
            await enforceAppPolicy('launch', args, exec, exec?.signal);
            // 方案「首版工具范围」：`app_launch` 经 `defineTracedTool` 注册、另有 `enforceAppPolicy`，
            // 所以模式判断要在这里也接一次——否则严格后台的任务可以绕开闸门在主桌面起一个窗口。
            const foreground = await enforceForegroundGate({ name: 'app_launch' }, args, exec, 'write');
            try {
              if (foreground) assertDesktopPermission(exec);
              const value = await original.call(definition, args, exec);
              return markForegroundReceipt(value, foreground ?? {}, receipt.field);
            } finally { foregroundCalls.delete(exec); }
          },
        };
      };
      applyAppLaunch(ctx, config?.appLaunch ?? {}, { defineTool: (definition) => compactToolDescriptions(defineTracedTool(launchGuarded(definition))) });
    } catch (error) {
      ctx.logger?.warn?.(`computer-use: app-launch could not mount (${String(error)})`);
    }
  }

  /**
   * 1.40.1 安全网：只要**这个 profile 自己带了一份** `@deepseek-ai/dsh-tools`（1.39.x 与
   * 1.40.0 把它声明成 `optional: false` 的 peer，包管理器就会在 profile 里落一份实体），
   * 宿主就会优先加载那一份；版本一旦与桌面版不一致，loader 会禁用 `tools` 这一行，所有注入
   * 它的 row 一起挂起，`agent-loop` 是 required → 整机起不来，而且报错里不点名任何插件。
   *
   * 判据用 Node 原生解析（不走宿主的适配层）：插件被装进 profile 时，`@deepseek-ai/dsh-tools`
   * 会解析到 `...\profiles\<name>\node_modules\...`；干净机器上这条解析根本不存在，直接抛错。
   * 所以「解析成功且落在 profiles 下」精确等于「profile 里有一份会抢在宿主前面的副本」。
   * 只报警、不改文件；任何异常都不许打断启动。
   */
  let profileShadowNotice = null;
  try {
    const resolver = import.meta.resolve;
    if (typeof resolver === 'function') {
      const resolved = resolver('@deepseek-ai/dsh-tools');
      if (/[\\/]profiles[\\/][^\\/]+[\\/]node_modules[\\/]/.test(resolved)) {
        profileShadowNotice = resolved;
        ctx.logger?.error?.(
          'computer-use: this profile carries its own copy of @deepseek-ai/dsh-tools (%s). '
          + 'The host loads that copy first, so a version mismatch makes the whole app refuse to start '
          + '("agent-loop (required) tools", no plugin named). Run tools/fix-profile-links.ps1 to turn it '
          + 'into a junction to the app copy, then restart DSH.',
          resolved,
        );
      }
    }
  } catch {
    // 原生解析找不到该包 = 这一台机器没有那份副本，正常
  }

  /** The runtime summary the status route exposes: counters, recent spans, profiles, workers. */
  /**
   * 运行时摘要（瘦身版）。
   *
   * 只回答"插件这一刻能不能用、是哪一版在跑、有没有装配期失败"：计数器保持很小，进程与释放身份
   * 各一行。交付物仓库、浏览器事件环、受管浏览器列表、窗口画像、重试策略表、回执存储占用都不再
   * 逐次状态查询重新组装——那张诊断面板已经删掉了。
   */
  function runtimeSummary() {
    const describe = (instance) => (instance === null
      ? null
      : {
        pid: Number(instance.info?.pid ?? 0),
        role: roleOf(instance.info ?? null),
        generation: instance.info?.generation ?? null,
        alive: instance.alive,
        outstanding: instance.outstanding,
        transport: instance.stats ?? null,
        // 方案 4.19.3：被安全软件拦下的诊断跟着 backend 一起报，字段与错误里的一致。
        securityBlock: instance.lastSecurityBlock ?? null,
      });
    return {
      metrics: {
        toolCalls: metrics.toolCalls,
        refusals: metrics.refusals,
        guardInterceptions: metrics.guardInterceptions,
        readRetries: metrics.readRetries,
        retryWaits: metrics.retryWaits,
        retryNoops: metrics.retryNoops,
        // §7.2's counter: how many times dsh-worker.exe was actually read and hashed. It stays because it is
        // one number that proves the build cache is doing what it claims, not a per-call sample.
        buildReads: buildReadsCount(),
      },
      // §A/§G: which instance owns this host, and which release identity is actually loaded.
      instance: describeInstance(instance),
      // 发行校验现在是**显式**的（`/doctor` 或安装/修复流程）。没人查过时 `verification` 是
      // `not_requested`，而 `matches: false` 只说明"没比过"——那不是"文件损坏"的结论。同一个字段名
      // 装两种结论会让人做出相反的下一步，所以没查过就把 matches 报成 null，让读的人先看 verification。
      release: (() => {
        const summary = summarizeRelease(releaseCheck.current);
        return summary.verification === 'complete' ? summary : { ...summary, matches: null };
      })(),
      host,
      // 装配期的失败：被宿主拒绝的工具描述符（工具名 + 原话）。它解释"芯片亮着、工具却没有"。
      registrationFailures: registrationFailures.map((entry) => ({ ...entry })),
      // 1.40.1：profile 里自带的那份 @deepseek-ai/dsh-tools 抢在了宿主前面。非 null 时宿主的
      // `tools` 行来自这份副本，版本一旦与桌面版不一致，整机下一次启动就会起不来。
      profileShadow: profileShadowNotice,
      schemaVisibility: {
        enabled: visibility.enabled,
        liveAgents: visibility.liveAgentCount(),
        restrictedSessions: visibility.restrictedCount(),
      },
      // 方案 P1-6：应用准入的现状。规则与拒绝计数是"为什么这次被拒"的唯一答案。
      policy: {
        configured: appPolicy.configured,
        version: appPolicy.version,
        identityConfidence: 'partial',
        rules: describePolicy(appPolicy),
        errors: appPolicy.errors.slice(),
        decisions: { ...policyCounters },
      },
      // 方案 P1-8：这一轮里有谁在飞、属于哪个 turn。只在这一层，不写盘。
      lifecycle: lifecycle.snapshot(),
      // 交付物只报占用与容量，不列最近几条（列表本身走 /deliverables）。
      ...(() => {
        const snapshot = deliverables.snapshot();
        return { deliverables: { kept: snapshot.kept, gone: snapshot.gone, unindexed: snapshot.unindexed, bytes: snapshot.bytes, maxBytes: snapshot.maxBytes, ttlMs: snapshot.ttlMs } };
      })(),
      backends: { main: describe(backend), read: describe(readBackend) },
    };
  }

  /* -------------------------------------- B02: what we have seen about a window -- */

  /**
   * What this plugin has *observed* about how a particular window can be driven.
   *
   * The point of keeping this at all is to stop one expensive failure from being generalised
   * into a policy: "the QQ group panel exposed no usable controls" says nothing about QQ's
   * dialogs, and a single bad read of a page says nothing about the next page. So the key is
   * the *window* (application + handle), the value is an observation with its evidence and
   * the moment it was made, and the entry expires — a window that was unreadable five minutes
   * ago is probed again rather than written off forever.
   *
   * Statuses are the four the plan asks for: available / degraded / unavailable / unknown.
   * `unknown` is the honest one for "the read returned nothing usable, and that is all we
   * know" — it does not justify skipping the next attempt.
   */
  const PROFILE_TTL_MS = 10 * 60 * 1000;
  const PROFILES_LIMIT = 64;
  /**
   * How long a degraded conclusion may stop an *optional* expensive probe (§5.3: "对于重复得到
   * 相同退化结果的同一页面，暂时跳过昂贵探测"). Only the explicit `skip_if_degraded` path uses
   * it — an ordinary read always reads, because the caller asking is new evidence.
   */
  const PROFILE_COOLDOWN_MS = 90 * 1000;
  const profiles = new Map();
  let profilesGeneration = '';

  function capabilityKey(appName, hwnd) {
    return `${appName}|${Math.trunc(Number(hwnd) || 0)}`;
  }

  function noteCapability(appName, hwnd, state, evidence, identity = {}) {
    // `hwnd` may be 0: some capabilities are about the desktop or about the session rather than
    // about one window (whether synthesized input is being delivered at all, whether a local
    // file can be read). Those get their own key instead of being dropped.
    //
    // The entry also carries *which process instance* and *which conversation* it was observed
    // in. The plan asks for the cache key to include the application's identity and the session
    // (§5.3), and the cheapest honest form of "application identity" here is the process behind
    // the handle: a restarted or upgraded application is a different process, so its old
    // conclusions stop applying without anyone having to version the key itself.
    if (typeof appName !== 'string' || appName === '') return;
    profilesGeneration = String(backend?.info?.generation ?? '');
    const key = capabilityKey(appName, hwnd);
    const previous = profiles.get(key);
    profiles.delete(key);
    profiles.set(key, {
      key,
      app: appName,
      hwnd: Number(hwnd),
      state,
      evidence: String(evidence ?? ''),
      // Kept so a caller can see whether an entry is a fresh probe or an old conclusion.
      observedAt: Date.now(),
      probes: Number(previous?.probes ?? 0) + 1,
      generation: profilesGeneration,
      pid: Number(identity.pid ?? previous?.pid ?? 0),
      session: typeof identity.session === 'string' ? identity.session : String(previous?.session ?? ''),
    });
    while (profiles.size > PROFILES_LIMIT) {
      const oldest = profiles.keys().next().value;
      if (oldest === undefined) break;
      profiles.delete(oldest);
    }
  }

  /**
   * The profile for this window, or undefined when it has never been observed (or has expired).
   *
   * `session` is checked when both sides have one: a conclusion reached while driving a window in
   * one conversation is not carried into another one, which is what §5.3 asks the cache key to
   * carry. The check is optional on purpose — the render path has no conversation in hand and
   * shows the remembered observation as the *history* it is, while the path that *decides*
   * something (skipping a probe) always knows who is asking.
   */
  function capabilityFor(hwnd, appName, pid, session) {
    const entry = profiles.get(capabilityKey(appName, hwnd));
    if (entry === undefined) return undefined;
    if (Date.now() - entry.observedAt > PROFILE_TTL_MS) return undefined;
    if (entry.generation !== String(backend?.info?.generation ?? '')) return undefined;
    // A different process behind the same handle means a different application instance: the
    // old conclusion was about something that is no longer running (§5.3).
    if (Number.isFinite(Number(pid)) && Number(pid) > 0 && Number(entry.pid) > 0 && Number(entry.pid) !== Number(pid)) return undefined;
    if (typeof session === 'string' && session !== '' && String(entry.session ?? '') !== '' && String(entry.session) !== session) return undefined;
    return entry;
  }

  /**
   * The profile for a window the caller named only by handle.
   *
   * Used where the handle is known before anything has been read (the `skip_if_degraded` path),
   * so there is no process name to key on yet — and no live pid either, which is why the pid is
   * passed as 0 here: comparing the entry against its own recorded pid would be a check that can
   * only agree with itself. What this path can verify is the conversation and the age of the
   * conclusion, and those are what it does verify.
   *
   * @param hwnd - the window handle.
   * @param session - the conversation asking, when it is known.
   * @returns the entry, or undefined.
   */
  function capabilityForHwnd(hwnd, session) {
    const wanted = Math.trunc(Number(hwnd) || 0);
    if (wanted === 0) return undefined;
    for (const entry of profiles.values()) {
      if (Number(entry.hwnd) !== wanted) continue;
      return capabilityFor(entry.hwnd, entry.app, 0, session);
    }
    return undefined;
  }

  /** One line for a read that this window has a history, or ''. */
  function capabilityNote(hwnd, appName, pid) {
    const entry = capabilityFor(hwnd, appName, pid);
    if (entry === undefined || entry.state === 'available') return '';
    const age = Math.round((Date.now() - entry.observedAt) / 1000);
    if (entry.state === 'degraded') {
      return `this window was read before as *degraded* ${age}s ago (${entry.evidence}): the control types and ids here may be approximate. Verify with a read-back before acting on an id, or fall back to a capture and pixels.`;
    }
    if (entry.state === 'unavailable') {
      return `this window was *unavailable* to the accessibility layer ${age}s ago (${entry.evidence}): if this read is empty again, the window is not the problem to keep retrying — capture it and work from pixels, or drive it from the keyboard.`;
    }
    return `this window was last read as *unknown* ${age}s ago (${entry.evidence}).`;
  }

  /**
   * 窗口画像的四个喂料点（B02）。它们只写内存里的有界表：一次读/写告诉我们"这个窗口能不能读、能不能
   * 写、输入有没有送到"，下一次就给出更准确的提示。瘦身只删掉了带它们的那层 span 包装，这四件事本身
   * 是给模型的实用信息，原样保留。
   */
  function noteCapabilityFromValue(record, value) {
    if (record.tool !== 'computer_ui') return;
    const window = value?.window;
    if (window === undefined || window === null) return;
    const nodes = Array.isArray(value.nodes) ? value.nodes.length : 0;
    if (value.legacy === true) {
      noteCapability(String(window.process ?? ''), window.hwnd, 'degraded', 'the tree came through the MSAA bridge, so control types and ids are generic', { pid: window.pid, session: record?.session });
      return;
    }
    if (nodes === 0) {
      noteCapability(String(window.process ?? ''), window.hwnd, 'unknown', 'the read covered the window and returned no nodes', { pid: window.pid, session: record?.session });
      return;
    }
    noteCapability(String(window.process ?? ''), window.hwnd, 'available', `${nodes} node(s) with their own control types`, { pid: window.pid, session: record?.session });
  }

  function noteCapabilityFromCapture(record, value) {
    // The visual half of the capability model: can this window be captured as *itself*, or does
    // it only come back as whatever is on top of it? A window that cannot render itself is not
    // a broken window -- it is a window whose captures must be read differently.
    const shot = value?.shot ?? (value?.imageWidth === undefined ? undefined : value);
    if (shot === undefined || shot === null) return;
    const hwnd = Number(shot.window?.hwnd ?? 0);
    const app = String(shot.window?.process ?? 'desktop');
    const identity = { pid: shot.window?.pid, session: record?.session };
    if (shot.source === 'window') {
      noteCapability(app, hwnd, 'available', 'the window rendered its own pixels for a capture', identity);
      return;
    }
    if (hwnd !== 0) {
      noteCapability(app, hwnd, 'degraded', 'the capture fell back to the screen, so it holds whatever was in front of the window', identity);
      return;
    }
    noteCapability(app, 0, 'available', 'screen pixels could be read at those coordinates', identity);
  }

  function noteCapabilityFromWaits(record, value) {
    // The "can this task observe its own result" half: a file condition that can read the
    // artefact is evidence for it, and one that cannot look at the path at all is evidence
    // against it. Either way it is recorded per observation, not turned into a policy.
    for (const report of Array.isArray(value?.waits) ? value.waits : []) {
      const what = String(report?.what ?? '');
      if (!what.startsWith("the file '")) continue;
      if (report?.satisfied === true) noteCapability('local-file', 0, 'available', 'the artefact could be read from disk');
      else if (String(report?.status) === 'unknown') noteCapability('local-file', 0, 'degraded', 'the path could not be looked at (permissions, or a share that went away)');
    }
  }

  function noteCapabilityFromFailure(record, message) {
    const hwnd = Number(record?.args?.hwnd ?? record?.args?.window ?? 0);
    // The input half: whether synthesized input is being delivered at all, and whether it is
    // going where it was aimed. These are session-level facts, so they get the session key.
    if (/\[SEND_INPUT_BLOCKED\]|SendInput delivered no|pointer did not reach|nothing moved/i.test(message)) {
      noteCapability('input', 0, 'unavailable', 'Windows discarded the synthesized input (a locked session, a secure desktop, or UIPI)');
      return;
    }
    if (/\[FRONT_NOT_TARGET\]/i.test(message)) {
      noteCapability('input', hwnd, 'degraded', 'the foreground was not the window this input was aimed at');
      return;
    }
    if (hwnd === 0) return;
    if (/\[ELEMENT_UNAVAILABLE\]|\[TREE_UNAVAILABLE\]|\[ACTION_UNAVAILABLE\]/.test(message)) {
      noteCapability(appForHwnd(hwnd), hwnd, 'degraded', 'an accessibility action on this window was refused');
      return;
    }
    if (/\[CAPTURE_SURFACE_UNAVAILABLE\]|\[WINDOW_MINIMIZED\]/.test(message)) {
      noteCapability(appForHwnd(hwnd), hwnd, 'degraded', 'the window would not render for a capture');
    }
  }

  /**
   * The process name last seen for a handle — enough for a profile key.
   *
   * 瘦身：以前它从 trace 环里倒着找；trace 删掉之后改查最近一次窗口枚举（本来就已经为审计和
   * apps 视图缓存着），不额外读一次。
   */
  function appForHwnd(hwnd) {
    const rows = Array.isArray(lastEnumeration?.windows) ? lastEnumeration.windows : [];
    for (const row of rows) {
      if (Number(row?.hwnd) !== Number(hwnd)) continue;
      const process = String(row?.process ?? '');
      if (process !== '') return process;
    }
    return `hwnd:${Number(hwnd)}`;
  }

  /* ----------------------------- A10: reads run somewhere they can be recovered */

  /**
   * Read-only commands that keep no cross-call state in the worker, and are therefore safe
   * to run in a *second* worker process: a stuck accessibility or graphics call in the main
   * worker then cannot delay the caller's next look at the window list, the cursor or a
   * pixel fingerprint.
   *
   * What is deliberately NOT in this list, and why it matters: `screenshot` and `uitree`
   * mint a frame / a snapshot into the worker's own registry, and a frame cited by id is
   * only meaningful in the process that took it. Moving them to another process would trade
   * a delay for a broken citation, so they stay where their registry is — they get the other
   * half of A10 instead (a read may be retried, because a read cannot be half-done).
   */
  const ISOLATED_READ_COMMANDS = new Set(['digest', 'windows', 'cursor', 'health', 'pacing', 'frameproject']);
  /**
   * 能放到只读通道上的命令：与 `RolePolicy.ReadOnly` 对齐（observer 角色只接受这些）。
   * `uitree`/`uitext`/`uiaprops`/`uiastate` 在这里是因为它们不写桌面；它们的快照/ref 只在那条通道的
   * 进程里有效，所以调用方必须自己保证"读到的 ref 不在另一条通道上按 ref 再用一次"。
   */
  const READ_LANE_COMMANDS = new Set([...ISOLATED_READ_COMMANDS, 'screens', 'uitree', 'uitext', 'uiaprops', 'uiastate']);
  let readBackend = null;

  /**
   * 后端命令 → 角色动作类别（阶段 4 第 2 条）。
   *
   * 这里只回答"用户看得到哪一类动作"，不回答成败。UIA 的 `uiact` 用 `args.action` 细分：
   * `invoke` 与 `set_value` 在视觉上是两件事，`set_value` 更像打字而不是点击。
   * `batch` 取**第一步**的类别：整批一个动作正是阶段 4 第 4 条要避免的粗粒度，但比整批不上报要好；
   * 每一步的细化留到 worker 逐步回执之后。
   *
   * @param cmd - 后端命令名。
   * @param args - 该命令的参数。
   * @returns 动作类别，或空串（不需要视觉反馈的读命令）。
   */
  function activityKindFor(cmd, args) {
    const action = String(args?.action ?? '').toLowerCase();
    switch (cmd) {
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'middle_click':
        return 'pointer_click';
      case 'drag':
        return 'pointer_drag';
      case 'scroll':
        return 'scroll';
      case 'type':
      case 'key':
      case 'paste':
        return 'type';
      case 'uiact':
        if (action === 'set_value') return 'set_value';
        if (action === 'type' || action === 'select_text') return 'type';
        return 'invoke';
      case 'batch': {
        const step = Array.isArray(args?.steps) && args.steps.length > 0 ? args.steps[0] : null;
        if (step === null) return 'invoke';
        return activityKindFor(String(step?.action ?? '').toLowerCase(), step);
      }
      default:
        return '';
    }
  }

  /**
   * 浏览器（CDP）步骤 → 角色动作类别（阶段 4 第 6 条）。
   *
   * CDP 的 `Input.dispatchMouseEvent` / `Input.insertText` 不会产生系统低级鼠标钩子事件，
   * 所以视觉只能靠活动消息驱动：这里给出类别，主流程负责发 start/end。
   * `navigate` / `state` / `wait_for` 这类没有"手上动作"的步骤不上报。
   *
   * @param step - `runActions` 的单步描述。
   * @returns 动作类别，或空串。
   */
  function browserActivityKind(step) {
    switch (String(step?.action ?? '').toLowerCase()) {
      case 'click':
        return 'pointer_click';
      case 'type':
      case 'fill':
      case 'press':
        return 'type';
      case 'scroll':
        return 'scroll';
      default:
        return '';
    }
  }

  /**
   * 把一条活动发给覆盖层（阶段 4 第 1/3/7 条）。
   *
   * 三条约束：只在真正派发之后发；**不 await、不抛**（视觉慢一秒不能拖住真实操作）；
   * helper 不支持活动通道时什么都不发，并在 supervisor 里记 `activityDropped`。
   *
   * @param kind - 动作类别。
   * @param phase - `start` | `end` | `failed` | `cancelled`。
   * @param detail - `{ epoch }`（用于旧代次过滤）。
   */
  function noteActivity(kind, phase, detail = {}) {
    const supervisor = indicator;
    if (supervisor === null || kind === '') return;
    if (supervisor.supportsActivity !== true) return;
    void supervisor.activity({
      kind,
      phase,
      source: detail.source ?? 'tool',
      operationId: detail.operationId,
      epoch: Number.isFinite(detail.epoch) ? detail.epoch : undefined,
    });
  }


  /**
   * The worker that serves the isolated read commands. Started on first use, kept for the
   * life of the plugin, and verified against the same protocol/build contract as the main
   * one: two processes that disagree about the wire are worse than one.
   * @returns the started backend.
   */
  async function ensureReadBackend() {
    if (!SUPPORTED) throw new ComputerUseBackendError(UNSUPPORTED_REASON, 'UNSUPPORTED_PLATFORM');
    if (readBackend === null) {
      readBackend = new PowerShellBackend({
        timeoutMs: Math.max(actionTimeoutMs, startTimeoutMs),
        startTimeoutMs,
        cancelFilePath: markerPath('cancel-read'),
      });
    }
    await readBackend.start();
    await assertWorkerContract(readBackend);
    return readBackend;
  }

  /**
   * 这一会话此刻能显示的进度（方案 P1-3 / 复核第 2 条）。
   *
   * 两个 worker 都可能有一条属于这个会话的记录（写命令在主 worker，隔离读在另一个），而一个芯片只能
   * 显示一条：优先"还在跑"的那条，其次最近更新的一条。
   *
   * 只把账本里已有的字段搬出来，不在这里补 `percent`、不补 `total`——补出来的数字没有任何东西测过。
   * 也没有事件时返回 `null`：这既表示"没有在跑"，也表示"跑了但没报"，两者的界面表现都是"没有进度"，
   * 而 0% 会让人以为有人量过。
   * @param sessionId - 芯片所在的会话。
   * @returns 进度块或 null。
   */
  function progressForSession(sessionId) {
    const key = sessionKey(sessionId);
    const found = [];
    for (const instance of [backend, readBackend]) {
      if (instance === null || instance === undefined) continue;
      // 一个后端不认识进度（旧模块、测试替身）不是错误：它只是没有进度可说。
      if (typeof instance.progressFor !== 'function') continue;
      const block = instance.progressFor(key);
      if (block !== null && block !== undefined) found.push(block);
    }
    if (found.length === 0) return null;
    found.sort((left, right) => (Number(right.live === true) - Number(left.live === true)) || (right.updatedAt - left.updatedAt));
    const best = found[0];
    return {
      source: String(best.source ?? 'worker-events'),
      tool: String(best.tool ?? ''),
      stage: String(best.stage ?? ''),
      step: best.step ?? null,
      completed: best.completed ?? null,
      total: best.total ?? null,
      percent: best.percent ?? null,
      events: Number(best.events ?? 0),
      live: best.live === true,
      ageMs: Number(best.ageMs ?? 0),
      stale: best.stale === true,
      ...(best.finishedAt === undefined || best.finishedAt === null ? {} : { finishedAt: best.finishedAt, outcome: String(best.outcome ?? '') }),
    };
  }

  /* ------------------------------------------------------------------- V01 end */

  /** 需要"坐标必须是数字"的命令 → 它们各自的坐标字段。 */
  const COORDINATE_FIELDS = {
    click: ['x', 'y'],
    move: ['x', 'y'],
    drag: ['fromX', 'fromY', 'toX', 'toY'],
    scroll: ['x', 'y'],
  };
  /**
   * 坐标字段缺省时是否算错。
   *
   * `move`/`scroll` 的坐标是可选的（"在当前位置滚"、相对移动用 `dx`/`dy`）；`click` 不是——
   * 缺坐标时 worker 按 0 处理，那就是一次没人要求的左上角点击。
   * `drag` 也不是，**但**有一条例外：只给 `path`（waypoint 列表）的拖拽是合法的（worker 支持），
   * 所以它在下面单独判断。
   */
  const COORDINATES_REQUIRED = new Set(['click', 'drag']);

  /**
   * 派发前的参数护栏。
   *
   * 两件事，都是"宿主本该挡住、但挡住比漏过去便宜"的：
   *
   *   1. **`hwnd` 必须是能转成整数的非负数字**（或数字字符串）。worker 用 `[int]` 接它：字符串垃圾
   *      会得到一句 PowerShell 原生异常，负数会得到一句 COM 异常——两者都既没有失败码也没有下一步。
   *   2. **坐标类命令的坐标必须是有限数字**；`click` 要求它们**存在**。缺坐标时 worker 会按 0 处理，
   *      于是"没给坐标的点击"真的点到屏幕左上角——那不是拒绝，是一次真实的误操作。
   *
   * 批量步骤（`batch`）走同一套规则，所以"步骤 6 缺坐标"会在**第一步执行之前**被拒
   * （与 worker 的"整批先校验"一致）。
   * @param cmd - 后端命令。
   * @param args - 后端参数。
   */
  function assertBackendArgs(cmd, args) {
    const isFiniteNumber = (value) => value !== null && value !== '' && Number.isFinite(Number(value));
    const checkCoordinates = (command, target, where) => {
      const fields = COORDINATE_FIELDS[command];
      if (fields === undefined) return;
      // 只给 path 的拖拽是合法的（worker 接受 waypoint 列表）——别把这条路挡掉。
      if (command === 'drag' && Array.isArray(target?.path) && target.path.length > 0) return;
      // 接着画（`fromLast` / `continueFrom`）时起点来自上一次的句柄，本来就不该有 fromX/fromY。
      // 以前这里会把它们当"缺坐标"拒掉，于是"用句柄接着画"这条能力在插件层根本走不到 worker。
      const continuation = command === 'drag' && (target?.fromLast === true || (typeof target?.continueFrom === 'string' && target.continueFrom !== ''));
      const required = COORDINATES_REQUIRED.has(command);
      for (const field of fields) {
        if (continuation && (field === 'fromX' || field === 'fromY')) continue;
        const value = target?.[field];
        const missing = value === undefined || value === null;
        if (missing && !required) continue;
        if (missing || !isFiniteNumber(value)) {
          throw new Error(`[BAD_REQUEST] ${where} needs a numeric ${field} (got ${JSON.stringify(value ?? null)}). Coordinates are absolute virtual-desktop pixels: read a window with computer_ui (or take a capture) and use the coordinates from that, rather than calling ${command} with no position.`);
        }
      }
    };

    const checkHwnd = (target, where) => {
      const hwnd = target?.hwnd;
      if (hwnd === undefined || hwnd === null || hwnd === '') return;
      if (!isFiniteNumber(hwnd)) {
        throw new Error(`[BAD_REQUEST] ${where} hwnd must be a window handle number (got ${JSON.stringify(hwnd)}). Get one from computer_windows (or computer_ui's reply) and pass that number.`);
      }
      // 负数不是"某个窗口"：worker 会拿它去走 UIA，然后回一句 COM 的原始异常
      // （"事件无法调用任何订户"），既看不出是参数问题、也没有下一步。
      if (Number(hwnd) < 0) {
        throw new Error(`[BAD_REQUEST] ${where} hwnd must not be negative (got ${JSON.stringify(hwnd)}). Window handles are positive numbers from computer_windows; omit hwnd entirely to mean "the foreground window".`);
      }
    };

    checkHwnd(args, 'this call\'s');

    if (cmd === 'batch') {
      const steps = Array.isArray(args?.steps) ? args.steps : [];
      steps.forEach((step, index) => {
        const action = String(step?.action ?? '').toLowerCase();
        // 步骤可以各自带 `hwnd`（`STEP_PASSTHROUGH` 里就有它），所以每一步都要过同一道检查。
        checkHwnd(step, `step ${index + 1} (${action})'s`);
        const coordinates = action === 'drag' ? {
          ...step, fromX: step.from_x, fromY: step.from_y,
          toX: step.to_x, toY: step.to_y,
          fromLast: step.from_last, continueFrom: step.continue_from,
        } : step;
        checkCoordinates(action, coordinates, `step ${index + 1} (${action})`);
      });
      return;
    }
    checkCoordinates(cmd, args, `a ${cmd} call`);
  }

  /**
   * The application identity behind one window handle（方案 P1-6）.
   *
   * Read through the isolated read worker rather than the main one: resolving who owns a window
   * is a read, and it must not queue behind the long write the caller is about to be allowed to
   * do. The reply is cached for a short TTL, and the cache entry is discarded whenever the
   * process behind the handle changed — a reused handle then gets re-resolved instead of
   * inheriting the previous owner's permissions.
   *
   * What this build cannot see is named, not invented: the worker's `windows` reply carries no
   * process creation time and no image path, so `identityConfidence` in the status payload says
   * `partial` and rules that need those fields follow their own `onUnknown`.
   *
   * @param hwnd - the window handle, when the call names one.
   * @param signal - the caller's abort signal.
   * @returns the identity, or null when it could not be read.
   */
  async function windowIdentityFor(hwnd, signal) {
    const key = Number(hwnd);
    if (!Number.isFinite(key) || key <= 0) return null;
    const cached = windowIdentities.get(key);
    if (cached !== undefined && Date.now() - cached.at <= WINDOW_IDENTITY_TTL_MS) return cached;
    let reply = null;
    try {
      const instance = ISOLATED_READ_COMMANDS.has('windows') ? await ensureReadBackend() : await ensureBackend();
      reply = await instance.request('windows', {}, { timeoutMs: 5_000, signal });
    } catch {
      return null;
    }
    const row = (reply?.windows ?? []).find((one) => Number(one.hwnd) === key);
    if (row === undefined) return null;
    const identity = {
      hwnd: key,
      pid: Number(row.pid ?? 0),
      process: String(row.process ?? ''),
      title: String(row.title ?? ''),
      at: Date.now(),
    };
    windowIdentities.delete(key);
    windowIdentities.set(key, identity);
    while (windowIdentities.size > WINDOW_IDENTITY_LIMIT) {
      const oldest = windowIdentities.keys().next().value;
      if (oldest === undefined) break;
      windowIdentities.delete(oldest);
    }
    return identity;
  }

  /**
   * Which window a command is about, from whichever argument names one.
   *
   * Both spellings are listed because the tools translate the public snake_case parameters into
   * the worker's camelCase ones before they get here (`into_hwnd` → `intoHwnd`), and a policy
   * that only understood one of the two would be bypassed by calling the other tool.
   */
  const TARGET_HWND_FIELDS = ['hwnd', 'window', 'into_hwnd', 'intoHwnd', 'focus_hwnd', 'focusHwnd', 'owner_hwnd', 'ownerHwnd'];

  function targetHwndFor(args) {
    for (const field of TARGET_HWND_FIELDS) {
      const value = Number(args?.[field]);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  }


  /**
   * Preserve one capture as a deliverable（方案 P2-7）.
   *
   * The copy is what makes the promise keepable: the temporary capture this came from is deleted
   * when the turn ends, so the answer has to point at something that will still be there.
   *
   * @param exec - the tool execution (owner session and turn).
   * @param input.path - the file to preserve.
   * @param input.mediaType - the file's media type.
   * @param input.caption - a short description shown next to the reference.
   * @returns the declared `deliverable` value.
   */
  function registerDeliverable(exec, { path, mediaType, caption = '' } = {}) {
    const record = deliverables.register({
      sourcePath: path,
      mediaType,
      sessionId: String(exec?.agent?.session?.id ?? ''),
      turnId: (turnIdOf(exec) ?? lifecycle.turnFor(exec?.agent?.session?.id)),
      caption,
    });
    return {
      id: record.id,
      url: record.url,
      path: record.path,
      bytes: record.bytes,
      sha256: record.sha256,
      mediaType: record.mediaType,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * 应用准入（方案 P1-6）.
   *
   * Runs after the cheap argument checks and before the controller lease is claimed, so a denied
   * action neither takes the desktop nor starts a worker. `delivery` is `not_sent` on purpose:
   * nothing was dispatched, and the receipt has to be able to say so.
   *
   * @param cmd - backend command.
   * @param args - backend arguments.
   * @param exec - the tool execution (for the session, in future rules).
   * @param signal - the caller's abort signal.
   */
  /**
   * The name a launch target should be judged by: the file name without a directory, so a rule written for
   * `regedit` matches `C:\Windows\regedit.exe` too. An empty target stays empty — the policy then decides by
   * `onUnknown`, which is the honest answer when there is nothing to match on.
   */
  function launchTargetName(target) {
    const text = typeof target === 'string' ? target.trim() : '';
    if (text === '') return '';
    const tail = text.split(/[\\/]/).pop() ?? text;
    return tail.replace(/\.exe$/i, '');
  }

  async function enforceAppPolicy(cmd, args, exec, signal, explicit) {
    if (appPolicy.configured !== true) return;
    // 启动走 `launch` 这个 scope：它既不是"读窗口"也不是"往窗口写"，规则表里本来就给它留了位置，
    // 只是以前没有派发点用上它——写了 `deny launch X` 的规则会安静地什么也不做。
    const isLaunch = cmd === 'launch';
    const scope = explicit?.scope ?? (isLaunch ? 'launch' : (movesDesktop(cmd, args) ? 'write' : 'read'));
    let target;
    if (explicit?.target !== undefined) {
      target = explicit.target;
    } else if (isLaunch) {
      target = { process: launchTargetName(args?.target), title: '', pid: 0, image: '' };
    } else {
      const hwnd = targetHwndFor(args);
      const identity = hwnd > 0 ? await windowIdentityFor(hwnd, signal) : null;
      if (identity === null && scope !== 'read') {
        // Only writes are counted as "we acted without knowing who we were acting on": a read that
        // names no window is a normal desktop-wide read, not a blind write.
        policyCounters.unknownTargets += 1;
      }
      target = identity === null
        ? {}
        : { process: identity.process, title: identity.title, pid: identity.pid, image: '' };
    }
    const decision = decideAppPolicy(appPolicy, { target, scope });
    if (decision.allowed === true) {
      policyCounters.allowed += 1;
      return;
    }
    policyCounters.denied += 1;
    const error = new Error(`[TARGET_DENIED_BY_POLICY] ${decision.reason}. Nothing was sent; adjust the target, or change the rule in the trusted settings if this was intentional.`);
    error.code = 'TARGET_DENIED_BY_POLICY';
    error.delivery = 'not_sent';
    error.dispatchBlocked = true;
    error.policy = { ruleId: decision.ruleId, scope, version: decision.version, target };
    ctx.logger?.warn?.('computer-use: policy denied %s (%s) via rule %s', cmd, scope, String(decision.ruleId));
    throw error;
  }

  /**
   * Run one backend command, refusing when the Session has no grant.
   *
   * The call is registered as in-flight for its session and carries a signal that aborts
   * when either the caller or a revoke says so, which is what makes "turn it off" reach
   * the worker instead of stopping at the host's own bookkeeping.
   * @param exec - the tool execution carrying the calling agent.
   * @param cmd - backend command name.
   * @param args - backend arguments.
   * @param options - `timeoutMs` override and `interactive` preflight.
   * @returns the backend result.
   */
  async function call(exec, cmd, args, options = {}) {
    const lineage = requireGrant(exec);
    const writing = movesDesktop(cmd, args);
    if (writing) assertDesktopPermission(exec);
    // 派发准入（方案 4.5 / PR07）：在**这一行**记下会话与授权代次，在真正写进驱动之前再比一次。
    // 中间可能发生的 await（启动 worker、契约检查、interactive 健康检查）正是旧实现被撤权之后
    // 仍然继续写入的窗口；记录放前面、复核放派发前，中间不留保护缺口。
    const admission = captureAdmission(lineage.ownerKey, sessions.epoch(lineage.ownerKey));
    /** 派发前的最后一次复核；不通过就抛，且此时什么都没写出去。 */
    const assertAdmissible = () => {
      // 物理 Esc 的闩锁先于一切：用户按下 Esc 之后，任何新的派发都必须被拒，直到用户明确恢复
      // （关掉再打开 电脑操作）。模型换一个 sessionId 或 epoch 都不该绕过它（方案 4.16.3）。
      if (emergencyLatch !== null) {
        const error = new Error('the last computer interaction was cancelled with Esc, so nothing more will be sent to the desktop until 电脑操作 is turned off and on again');
        error.code = 'ABORTED';
        error.delivery = 'not_sent';
        throw error;
      }
      const failure = checkAdmission(admission, {
        enabled: isEnabled(lineage.selfKey),
        epoch: sessions.epoch(admission.sessionId),
        stopping: execution.isStopping(admission.sessionId) || execution.isStopping(lineage.selfKey),
      });
      if (failure !== null) {
        const error = new Error(failure.message);
        error.code = failure.code;
        error.delivery = 'not_sent';
        throw error;
      }
      // 方案 K01 / P1-8：取消也是一道准入检查。
      //
      // 旧代码只把 signal 交给传输层，于是在"等启动/等契约/等覆盖层"这段 await 里被撤权或被取消的
      // 调用，仍会走到 `instance.request` 那一行——启动越慢，这个窗口越大，而 `control.signal`
      // 恰恰是在这个窗口里被 abort 的。这里在**每一次**准入复核时看一次，紧邻派发那一次也走这里。
      if (signal !== null && signal !== undefined && signal.aborted === true) {
        const error = new Error('the call was cancelled while it was waiting, so nothing was sent to the desktop');
        error.code = 'ABORTED';
        error.delivery = 'not_sent';
        throw error;
      }
    };
    // 参数护栏（本仓库自己的检查，不依赖宿主）：两类值在这里就挡掉，因为它们进了 worker 会以两种
    // 都不好看的方式失败——
    //   · `hwnd` 不是数字：worker 的 `[int]` 转换会抛 PowerShell 原生错误（"无法将值…转换为类型
    //     System.Int64"），模型看到的是一句既没有失败码、也没有下一步的报错；
    //   · 坐标不是数字/缺失：坐标类命令会按 0 处理，于是"没给坐标的点击"真的点到屏幕左上角。
    // 两道检查都在派发之前，所以拒绝是**廉价**的（不启动 worker、不占用租约）。
    assertBackendArgs(cmd, args);
    // 方案 K01 / 4.3：这次 `call` 自己的上限与**公开调用**的剩余预算取更小者。
    //
    // 旧实现把总额写成 `(timeoutMs ?? actionTimeout) + startTimeout`，然后每个阶段（启动、请求、
    // 重试）各花各的：于是一个 800 ms 的公开调用可以先花 500 ms 启动、再花满 800 ms 请求，最后
    // 重试时又把 800 ms 重新算一遍。现在启动、契约检查、健康检查、退避、重试都从同一个截止时间里
    // 花；`publicContext` 是那次公开工具调用在入口处建立的，所以"命名预算就是总额"。
    const publicContext = callContextOf(exec);
    const callClock = monotonicClock();
    const callStartedAt = callClock.now();
    const ownTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : actionTimeoutMs;
    const ownDeadlineAt = callStartedAt + ownTimeoutMs + startTimeoutMs;
    const remainingBudget = () => {
      const own = Math.max(0, ownDeadlineAt - callClock.now());
      return publicContext === null ? own : Math.min(own, publicContext.remainingMs());
    };
    /** 这一阶段还能花多少：只会比 `wanted` 小。没有 `Math.max(1000, …)` 这种"至少一秒"的补足。 */
    const budgetFor = (wanted) => Math.max(0, Math.min(Number(wanted) || 0, remainingBudget()));
    /** 派发前必须还有时间：0 预算不再启动任何后台工作（方案 K01 第 3 条）。 */
    const assertBudget = (floorMs = 1) => {
      const left = remainingBudget();
      if (left < floorMs) throw createDeadlineError(left);
      return left;
    };
    // 方案 P1-6：应用准入在租约之前。被拒绝的动作不占控制权、不启动 worker；`delivery` 记为
    // not_sent，回执里"什么都没发"和其他失败区分得开。
    await boundedStage(() => enforceAppPolicy(cmd, args, exec, publicContext?.signal ?? exec?.signal), {signal:publicContext?.signal ?? exec?.signal,remainingMs:remainingBudget,assertLive:()=>publicContext?.assertLive()});
    const legacyController = !subagentPolicy.current.enabled;
    if (legacyController) claimController(lineage.selfKey, cmd, args);
    const sessionId = exec?.agent?.session?.id;
    const control = new AbortController();
    const untrack = publicContext === null ? execution.track(sessionId, control) : () => {};
    // 方案 P1-8：把这次调用登记到它所属的轮次。已经结束的那一轮不再接受新调用——迟到的派发
    // 在这里就被拒，而不是在用户以为这一轮已经停下来之后再去驱动桌面。
    const turnGate = lifecycle.beginCall({
      sessionId: String(sessionId ?? ''),
      turnId: (turnIdOf(exec) ?? lifecycle.turnFor(exec?.agent?.session?.id)),
      epoch: admission.epoch,
      label: cmd,
      onAbort: (reason) => control.abort(new Error(reason)),
    });
    if (turnGate.ok !== true) {
      untrack();
      const error = new Error(`[TURN_CLOSED] ${turnGate.message}`);
      error.code = 'TURN_CLOSED';
      error.delivery = 'not_sent';
      throw error;
    }
    const signal = combineSignals(exec?.signal, control.signal, publicContext?.signal);
    if (movesDesktop(cmd, args)) noteAction(lineage.ownerKey, describeCall(cmd, args));
    // Where this command runs (A10): a command that keeps no cross-call state in the worker
    // goes to the isolated read worker, so a stuck graphics or accessibility call in the main
    // one cannot delay the caller's next look at the window list or a fingerprint. Everything
    // else — every write, and the reads that mint a frame or a snapshot into the worker's own
    // registry — stays in the main worker, where those citations mean something.
    //
    // S3：`readLane: true` 让调用方把一条**明确只读**的命令放到那条通道上（`computer_observe`
    // 的树读取用它）。允许的命令是白名单：observer 角色本来就只接受这些，前端不该出现"我以为是读、
    // 结果被角色拒绝"的第二种失败。
    const isolated = options?.readLane ?? ISOLATED_READ_COMMANDS.has(cmd);
    if (options?.readLane === true && !READ_LANE_COMMANDS.has(cmd)) {
      const error = new Error(`[READ_LANE_REFUSED] "${cmd}" is not a read-lane command; the read worker runs only ${[...READ_LANE_COMMANDS].join(', ')}.`);
      error.code = 'READ_LANE_REFUSED';
      error.delivery = 'not_sent';
      throw error;
    }
    const pickBackend = () => (isolated ? ensureReadBackend() : ensureBackend());

    /**
     * 一次完整尝试：启动 → 契约检查 → 覆盖层 → 交互健康 → 最终复核 → 派发（方案 K01 / P1-7）.
     *
     * 启动被放在**同一个 try 里、同一个截止时间内**，所以"worker 起不来"和"worker 起来了但没答"
     * 走同一条有限重试循环；旧实现里重试分支只重发请求，启动失败一次就结束，而 `retryPlan` 里那条
     * 2000 ms 的 transport 退避根本没机会被执行。
     */
    async function attemptDispatch() {
      assertBudget(1);
      assertAdmissible();
      // 方案 P1-4 的 R6：纯读命令优先交给只读 worker；它起不来/答不上来就退回宿主 worker，并且不声称隔离过。
      //
      // 复核第 3 条（挂死隔离）：**"卡住"和"没起来"必须分开**。一次超时的读如果照旧重放到宿主 worker 上，
      // 就等于把"读把进程卡住"这件事原样搬给那个还负责 liveness / stop / 写入的进程——R6 存在的理由正好被抹掉。
      // 所以：超时类失败不再重放（带码拒绝，让调用方缩小范围）；只有"观察者根本不可用"才退回，并且**记下来**。
      if ((observer !== null && OBSERVER_READS.has(cmd)) || cmd === 'uitext') {
        try {
          const value = await (cmd === 'uitext' ? textObserver : observer).read(cmd, args, { timeoutMs: budgetFor(ownTimeoutMs), deadlineAt: publicContext === null ? ownDeadlineAt : Math.min(ownDeadlineAt, publicContext.deadlineAt), signal, sessionKey:sessionKey(sessionId), assertLive:()=>{assertAdmissible();assertBudget();} });
          assertAdmissible(); assertBudget();
          return value;
        } catch (observerFailure) {
          if (['ABORTED','CANCELLED','DEADLINE_EXCEEDED','NOT_AUTHORIZED','TURN_CLOSED'].includes(observerFailure?.code)) throw observerFailure;
          const kind = String(observerFailure?.observer?.kind ?? 'failed');
          if (kind === 'stalled') {
            observerStalls += 1;
            lastObserverStall = { cmd, at: Date.now(), message: String(observerFailure?.message ?? observerFailure).slice(0, 200) };
            const stalled = new Error(`[OBSERVER_STALLED] the isolated read worker did not answer '${cmd}' in time, and the read was NOT replayed on the worker that also drives input — a read that hangs a process would hang that one too, taking liveness and stop with it. Ask for less in one read (smaller max_nodes / max_depth, or a filter), or call again to get a fresh read worker. (action_sent=false)`);
            stalled.code = 'OBSERVER_STALLED';
            stalled.delivery = 'not_sent';
            stalled.observer = { kind: 'stalled', cmd };
            throw stalled;
          }
          // 观察者不可用（起不来 / 角色不对 / 重启预算用尽）：退回宿主 worker 是允许的降级，但必须可见。
          if (kind !== 'unavailable' || cmd === 'uitext') throw observerFailure;
          observerFallbacks += 1;
          lastObserverFallback = { cmd, at: Date.now(), code: String(observerFailure?.code ?? kind), message: String(observerFailure?.message ?? observerFailure).slice(0, 200) };
        }
      }
      const guard = {signal,remainingMs:remainingBudget,assertLive:()=>{assertAdmissible();publicContext?.assertLive();}};
      const instance = await boundedStage(() => pickBackend(), guard);
      await boundedStage(() => assertWorkerContract(instance), guard);
      // 启动与契约检查都可能花掉大半预算，所以每一次 await 之后都要问一次"还有时间吗"。
      assertBudget(1);
      // §6 item 9: while this write is really executing, the lease is *held*, not merely
      // stamped. The idle clock is restarted when the write finishes, so a long drag or a batch
      // with waits inside it cannot have its ownership expire underneath it.
      if (writing) {
        assertDesktopPermission(exec);
        if (legacyController) beginWrite();
        foregroundIndicatorWrites += 1;
        notePetTask(sessionId, publicContext?.turnId ?? turnIdOf(exec) ?? lifecycle.turnFor(sessionId));
        clearTimeout(indicatorScopeTimer);
      }
      try {
        // 方案 4.15.2 的派发顺序：先让覆盖层就绪（scopeReady 的两个 ready 都为真），**再**复核
        // 授权/租约/epoch/取消，最后才写进驱动。等待首帧期间按 Esc 或撤权，都会让下一行拒绝派发。
        if (writing && indicatorEnabled) {
          const overlay = await boundedStage(() => ensureIndicatorScope(lineage.ownerKey, admission.epoch, { subagent: lineage.isSubagent }), guard);
          if (overlay.ok !== true) {
            const error = new Error(`the interaction overlay is not ready (` + String(overlay.error?.message ?? 'unknown') + `), so nothing was sent to the desktop`);
            error.code = 'OVERLAY_NOT_READY';
            error.delivery = 'not_sent';
            throw error;
          }
          // 等待之后必须再次复核：这中间可能被撤权、被停止，或用户按了 Esc。
          assertAdmissible();
          assertBudget(1);
        }
        if (options.interactive === true) {
          // Sample after overlay readiness so a cold start doesn't age the sample before dispatch.
          const generation = instance.info?.generation;
          let health = interactiveHealth?.instance === instance && interactiveHealth.generation === generation &&
            Date.now() - interactiveHealth.at < 1500 ? interactiveHealth.health : null;
          if (!health) {
            health = (options.localDesktop ? readInputDesktop() : null) ?? await instance.request('health', {}, {
              timeoutMs: Math.max(1, budgetFor(8_000)), signal,
              deadlineAt: callClock.now() + remainingBudget(), sessionKey: sessionKey(sessionId),
            });
            if (!health.interactive || interactiveHealth?.health.foregroundHwnd !== health.foregroundHwnd) windowSnapshot = null;
            interactiveHealth = health.interactive ? { instance, generation, at: Date.now(), health } : null;
          }
          if (health.interactive !== true) throw new Error(`无法操作电脑：${health.note}`);
        }
        // 最后复核与派发之间不允许插入 await：这一行之前的一切都已经等完了（启动、契约、健康检查）。
        assertAdmissible();
        assertBudget(1);
        // 阶段 4：动作的视觉语义只在这里发——已经通过准入、正要真的派发。
        // 发完不等待：动画消息超时不能拖慢真实操作，也不能把"动画播了"当成"操作成功"。
        const activityKind = writing ? activityKindFor(cmd, args) : '';
        if (activityKind !== '') noteActivity(activityKind, 'start', { epoch: admission.epoch });
        // 瘦身（P2-3）：派发前的 before 采样已删除。它不参与定位，只为审计留一条"动作前状态"；
        // 真正决定能不能发的复核（准入、预算、角色、代次、写租约）仍在下面逐条执行。
        assertAdmissible();
        // 方案 P1-4 的 R6：后端是 observer 时，绝不把会发输入的命令递出去（worker 自己也会拒，这里是第二层）。
        const backendRole = roleOf(instance.info ?? null);
        if (commandAllowed(backendRole, cmd) !== true) {
          const roleFailure = new Error(`[ROLE_FORBIDDEN] this worker is ${describeRole(backendRole)} and does not accept '${cmd}'; a read-only worker can only observe. (action_sent=false, recovery=host-role)`);
          roleFailure.code = 'ROLE_FORBIDDEN';
          roleFailure.delivery = 'not_sent';
          throw roleFailure;
        }
        assertBudget(1);
        publicContext?.assertLive();
        if (options.expectedGeneration !== undefined && String(instance.info?.generation ?? '') !== String(options.expectedGeneration)) throw Object.assign(new Error('[WORKER_GENERATION_CHANGED] capture session belongs to a retired worker'), {code:'WORKER_GENERATION_CHANGED',delivery:'not_sent'});
        const dispatchBudgetMs = Math.max(1, budgetFor(ownTimeoutMs));
        const dispatchStartedAt = Date.now();
        try {
          if (writing) { assertDesktopPermission(exec); lastDesktopWriter = sessionKey(sessionId); }
          const result = await instance.request(cmd, args, {
            // 只把**剩余**预算交给 backend：不再 "max(1000, remaining)" 补一秒。
            timeoutMs: dispatchBudgetMs,
            expectedGeneration: options.expectedGeneration,

            // 复核第 1 条：给的是**绝对截止时间**，不是再一个时长。于是排队等 worker 的那一段也在
            // 花同一份预算——否则一次调用可以"前置 3 秒 + 排队 8 秒 + 自身 5 秒"，每一段看都合规。
            deadlineAt: publicContext === null ? ownDeadlineAt : Math.min(ownDeadlineAt, publicContext.deadlineAt),
            signal,
            sessionKey: sessionKey(exec?.agent?.session?.id),
          });
          if (cmd === 'windows' && Array.isArray(result?.windows)) {
            lastEnumeration = { at: Date.now(), windows: result.windows };
            windowSnapshot = { rows: result.windows, sessionId: sessionKey(sessionId), generation: backend?.info?.generation,
              at: Date.now(), includeMinimized: args.includeMinimized === true && !args.filter };
          }
          if (['screenshot', 'wgcgrab', 'dxgigrab'].includes(cmd) && [result?.cursor?.x, result?.cursor?.y].every(Number.isFinite)) {
            lastForegroundCursor = { ...result.cursor, at: dispatchStartedAt,
              session: sessionKey(sessionId), generation: backend?.info?.generation };
          }
          if (writing && !options.cursorGlide) {
            const point = cmd === 'click' ? result
              : cmd === 'drag' ? result?.to
                : cmd === 'scroll' ? result?.frame?.projected ?? args : null;
            if ([point?.x, point?.y].every(Number.isFinite)) {
              lastForegroundCursor = { x: point.x, y: point.y, at: Date.now(),
                session: sessionKey(sessionId), generation: instance.info?.generation };
            } else if (cmd !== 'uiact' || !['set_value', 'focus', 'invoke', 'toggle', 'select'].includes(args.action)) {
              lastForegroundCursor = null;
            }
            const foreground = Number(result?.foreground?.hwnd);
            if (cmd !== 'uiact' || args.action !== 'set_value' ||
                (Number.isFinite(foreground) && foreground !== Number(interactiveHealth?.health.foregroundHwnd))) windowSnapshot = null;
          }
          if (writing && (result?.error || result?.canceled || result?.ok === false)) {
            windowSnapshot = null;
            interactiveHealth = null;
          }
          if (writing && !result?.error && !result?.canceled && result?.ok !== false) {
            notePetTask(sessionId, publicContext?.turnId ?? turnIdOf(exec) ?? lifecycle.turnFor(sessionId), true);
          }
          if (activityKind !== '') noteActivity(activityKind, 'end', { epoch: admission.epoch });
          return result;
        } catch (activityFailure) {
          if (writing) {
            windowSnapshot = null;
            interactiveHealth = null;
            lastForegroundCursor = null;
          }
          if (activityKind !== '') noteActivity(activityKind, 'failed', { epoch: admission.epoch });
          throw activityFailure;
        }
      } finally {
        // The idle window starts *now*, not when the call was accepted: "quiet for N seconds"
        // has to mean the desktop has been quiet for N seconds.
        if (writing) {
          if (legacyController) finishWrite();
          foregroundIndicatorWrites -= 1;
          scheduleScopeEnd(lineage.ownerKey);
        }
      }
    }

    try {
      // 方案 P1-7 第 3 条：一个有界的尝试循环，而不是"一次失败后手工再发一次"。
      // `attempt` 是**已经做过的额外尝试数**，直接交给 retry.mjs，于是"helper 最多两次额外尝试"
      // 由生产循环执行，而不是只写在模块里。
      let attempt = 0;
      for (;;) {
        assertAdmissible();
        try {
          return await attemptDispatch();
        } catch (failure) {
          // "重试没换来任何改变"本身是可统计的事实（方案 P1-7 第 5 条），不是无声的重来一次。
          if (attempt > 0) metrics.retryNoops += 1;
          const plan = retryPlan({
            command: cmd,
            code: failure?.code,
            delivery: failure?.delivery ?? 'unknown',
            idempotent: isIdempotentCall(cmd, args),
            readOnly: !movesDesktop(cmd, args),
            attempt,
            remainingMs: remainingBudget(),
          });
          if (failure !== null && typeof failure === 'object') {
            // 不重试的原因跟着错误走，回执与诊断才解释得清"为什么这次只试了一次"。
            try {
              Object.defineProperty(failure, 'retryPlan', { value: plan, enumerable: false, configurable: true });
              if (plan.retry === true) {
                Object.defineProperty(failure, 'retried', { value: attempt + 1, enumerable: false, configurable: true });
              }
            } catch {
              /* a frozen error keeps its message */
            }
          }
          if (options.retryRead === false || plan.retry !== true) {
            // 方案 P1-7 第 5 条：重试过之后仍然失败，"为什么不再试"必须写进模型看到的那句话。
            // 只把 plan 挂成不可枚举属性，人在回执里看不到任何线索——那句报错和"根本没重试"一模一样。
            if (attempt > 0 && failure !== null && typeof failure === 'object') {
              try {
                Object.defineProperty(failure, 'retryNote', {
                  value: ` [RETRY_EXHAUSTED] ${attempt} extra attempt(s) changed nothing: ${plan.reason}`,
                  enumerable: false,
                  configurable: true,
                });
              } catch {
                /* a frozen error keeps its message */
              }
            }
            throw failure;
          }
          metrics.readRetries += 1;
          if (plan.delayMs > 0) {
            metrics.retryWaits += 1;
            // 等待是可取消的：停止、撤权、这一轮结束都会让等待以 ABORTED 结束，而不是等满 2 秒。
            await awaitRetry(plan, { signal });
          }
          attempt += 1;
          // 退避之后重新检查：这段时间里可能被撤权、被停止、这一轮结束，或者预算已经用光。
          // 这里不再重新验一遍 target/rule version：那两件事由 `attemptDispatch` 内部的
          // `assertAdmissible` 和策略层负责，重复写第二套判断只会多出第二个真相。
          assertAdmissible();
          assertBudget(1);
        }
      }
    } catch (error) {
      // The retry guidance depends on whether this call could have happened: a read can
      // be repeated for free, a click cannot.
      const context = { idempotent: isIdempotentCall(cmd, args) };
      // 重试耗尽/拒绝重试的原因跟着最终消息一起给模型看（方案 P1-7 第 5 条）。
      const retryNote = typeof error?.retryNote === 'string' ? error.retryNote : '';
      const rethrown = new Error(retryNote === ''
        ? withOutcomeNote(decorateFailure(backendMessage(error), context), error, cmd, args)
        : `${withOutcomeNote(decorateFailure(backendMessage(error), context), error, cmd, args)}${retryNote}`);
      // 失败码跟着重抛走：调用方（以及 `computer_observe` 这类把多个子调用组合起来的工具）要能按
      // 码分支，而不是去正则匹配一句人话。旧代码只搬了回执，于是码在这一层就丢了。
      if (error !== null && typeof error === 'object' && error.code !== undefined && error.code !== null) {
        try {
          rethrown.code = String(error.code);
        } catch {
          /* a frozen error keeps its message */
        }
      }
      // 方案 4.3 / PR05：旧工具的输出 schema 不变，但"这次到底派发了没有"必须能被诊断读到 ——
      // 回执以非枚举属性挂在抛出的错误上，不进入任何工具返回值。
      if (error !== null && typeof error === 'object' && error.receipt !== undefined) {
        try {
          Object.defineProperty(rethrown, 'receipt', { value: error.receipt, enumerable: false, configurable: true });
          rethrown.delivery = error.receipt.delivery;
          rethrown.recovery = error.receipt.recovery;
        } catch {
          /* a frozen error keeps its message */
        }
      }
      throw rethrown;
    } finally {
      untrack();
      // 方案 P1-8：注销这个调用在轮次表里的登记，无论它是成功、失败还是被取消。
      lifecycle.endCall(turnGate.context);
    }
  }

  /**
   * Revoke a session's grant and make the stop real.
   *
   * Order is the whole point, and it is the order the review asked for:
   *
   *   1. the grant goes first, so nothing new can start while the stop is happening;
   *   2. every in-flight call of that session is aborted — the transport drops anything
   *      still queued (an action that was never written will never happen) and tells the
   *      worker to stop at its next step boundary (a batch stops between steps);
   *   3. the worker is asked to release whatever it is still holding down, because a
   *      cancelled drag or key hold that is not unwound leaves the desktop stuck;
   *   4. only then is the session reported as stopped.
   * @param sessionId - the Session to revoke.
   * @param reason - text recorded on the aborted calls.
   * @returns `{ cancelled, released, error }` for the caller to report.
   */
  function cancelSessionCalls(key, reason) {
    const aborted = execution.abort(key, reason);
    browserManualControl.abortFor(key);
    return aborted + (backend?.cancelSession?.(key, reason) ?? 0);
  }

  async function stopChildren(keys, reason, { releaseInput = true } = {}) {
    if (keys.length === 0) return 0;
    const writer = writeLease.snapshot();
    const ownsDesktop = releaseInput && keys.includes(writer?.sessionKey ?? lastDesktopWriter);
    const resumeWriters = ownsDesktop ? writeLease.pause() : null;
    let cancelled = 0;
    for (const key of keys) {
      sessions.advanceEpoch(key);
      execution.beginStop(key);
      cancelled += cancelSessionCalls(key, reason);
      backgroundIndicatorActivity.delete(key);
    }
    visibility.syncAll(keys);
    try {
      const cleanup = keys.map(async key => {
        await idlePilot.stop(key);
        taskbarViews.close(key);
        const closing = await closeManagedHeadless(key, reason);
        disposeBrowserSessionsFor(key, closing.keepRecord === true);
        submitGuard.clear({ sessionId: key });
      });
      if (ownsDesktop && backend !== null) {
        cleanup.push((async () => {
          await backend.request('release', {}, { timeoutMs: 5000 });
          if (keys.includes(lastDesktopWriter)) lastDesktopWriter = null;
        })());
      }
      for (const result of await Promise.allSettled(cleanup)) {
        if (result.status === 'rejected') ctx.logger?.warn?.('computer-use: delegated stop cleanup failed: %s', backendMessage(result.reason));
      }
      return cancelled;
    } finally {
      for (const key of keys) execution.endStop(key);
      resumeWriters?.();
    }
  }

  async function revokeSession(sessionId, reason = 'the capability was turned off') {
    const key = sessionKey(sessionId);
    const children = sessions.descendants(key);
    const owns = candidate => candidate === key || children.includes(candidate);
    const holder = writeLease.snapshot();
    const heldByAnother = holder !== null && !owns(holder.sessionKey);
    const skipHostRelease = heldByAnother || (lastDesktopWriter !== null ? !owns(lastDesktopWriter) : modes.resolve(key).strictBackground);
    const resumeWriters = skipHostRelease ? null : writeLease.pause();
    sessions.revoke(key);
    execution.beginStop(key);
    let cancelled = cancelSessionCalls(key, reason);
    if (standbyIndicatorOwner === key) standbyIndicatorOwner = null;
    endIndicatorScope(key);
    const childStop = stopChildren(children, reason, { releaseInput: false });
    if (windowSnapshot?.sessionId === key) windowSnapshot = null;
    withdrawForeground(key);
    await idlePilot.stop(key).catch(error => ctx.logger?.warn?.(String(error)));
    taskbarViews.close(key);
    cancelled += await childStop;
  // 提交幂等的记忆跟着授权走：撤权后再拿旧记录挡派发，等于用一张作废的票拦住新任务。
  try {
    submitGuard.clear({ sessionId: key });
  } catch {
    // 清不掉不影响撤权本身：权已经撤了，挡的是"以后不会再放行"。
  }
    // 复核第 2 条：证据票据是那次授权的一部分。授权没了，票也就不该再能读到 trace / 交付列表。
    const revokedTickets = queryTickets.revokeSession(key);
    // 用户的明确动作：关掉 电脑操作 也解除 Esc 闩锁（这是唯一允许清除它的入口）。
    clearEmergencyLatch();
    visibility.syncAll(sessions.subagents());
    // 撤权要**真的把无头浏览器关掉**：只删记录、断 CDP 会留下一个还在跑的进程——用户以为停了，
    // 机器上还有一个浏览器。顺序很关键：先关（记录是它的归属证据），再清理 CDP 会话。
    // `error` 在下面才声明，所以这一段只把结论留在 `headlessClose` 里，最后一起并进回执。
    let headlessClose = { attempted: false, closed: false, code: 'NOT_HEADLESS', note: '' };
    try {
      headlessClose = await closeManagedHeadless(key, reason);
    } catch (failure) {
      // 关闭通道自己出错不等于"没有实例"：记录留着，原因照实带出去。
      headlessClose = { attempted: true, closed: false, code: 'HEADLESS_CLOSE_FAILED', keepRecord: true, note: `关闭无头实例时出错：${backendMessage(failure)}` };
    }
    // The browser channel belongs to the session as well: aborting its calls above stops the
    // steps, and closing the channel stops anything else this session could still ask of it
    // without a fresh grant (§5.1: 撤销会话时清理对应浏览器资源).
    disposeBrowserSessionsFor(key, headlessClose.keepRecord === true);
    let released = [];
    let error = '';
    if (headlessClose.attempted === true && headlessClose.closed !== true) error = String(headlessClose.note ?? '');
    // 方案第二阶段「取消、恢复、诊断」：现有撤权会先取消指定会话，再请求一个**没有会话参数**的
    // `release`。A 没有持键记录时，即使 B 正写入，关掉 A 也不能释放 B 的输入——否则 B 的拖拽会被
    // 别人的一次关闭打断，而 B 的回执里没有任何线索。持有者是谁，只有写租约知道。
    let releaseState = skipHostRelease ? 'not_owned' : 'pending';
    try {
      const instance = skipHostRelease ? backend : await ensureBackend();
      // 方案 4.5 / PR07：只取消**这个会话**的请求。旧实现调 `cancelAll`，于是一个宿主里两个会话
      // 同时用电脑时，关掉 A 会把 B 正在跑的调用一起打断，而 B 的解释里没有任何线索。
      if (skipHostRelease || (lastDesktopWriter !== null && !owns(lastDesktopWriter))) {
        // 输入归别人：取消本会话的请求已经足够，释放这一步跳过，并如实说明为什么。
        released = [];
        releaseState = 'not_owned';
      } else {
        // Give the worker a moment to unwind the step it is in: a release that arrives
        // while a drag is mid-move would be undone by the drag's own finally block.
        const deadline = Date.now() + 800;
        while (Date.now() < deadline && instance.outstanding > 0) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        if (!owns(writeLease.snapshot()?.sessionKey ?? key) || (lastDesktopWriter && !owns(lastDesktopWriter))) {
          throw Error('输入持有者已变化，无法确认此任务的释放状态');
        }
        const result = await instance.request('release', {}, { timeoutMs: 5_000 });
        if (owns(lastDesktopWriter)) lastDesktopWriter = null;
        released = Array.isArray(result.released) ? result.released.map(String) : [];
        releaseState = 'confirmed';
      }
    } catch (failure) {
      error = backendMessage(failure);
      // 释放失败时状态是"待确认"，不是"没有持键"：这两句话在用户那里完全不是一回事。
      releaseState = heldByAnother ? 'not_owned' : 'pending';
    } finally {
      execution.endStop(key);
      resumeWriters?.();
    }
    // 停止是模式的终点：新派发关闭（推进代次），并把前台许可连同待办一起清掉。
    // 这里带上**真实**的三段事实：取消了几笔、输入释放是"已确认"还是"待确认"。
    const stoppedMode = modes.stop({
      sessionId: key,
      reason,
      inFlight: cancelled > 0 ? 'cancelled' : 'none',
      input: releaseState === 'confirmed' ? 'confirmed' : (releaseState === 'not_owned' ? 'not_owned' : 'pending'),
    });
    foregroundDialogs.cancel(key);
    const revokedForeground = foregroundApprovals.clearGeneration({ sessionId: key });
    return { cancelled, released, error, revokedTickets, releaseState, stoppedMode, revokedForeground, headless: headlessClose };
  }


  /**
   * Capture one display into an image under the plugin's shot directory.
   *
   * `scale` and `format` are spent here rather than downstream: the host's
   * attachment layer passes an image through untouched only when it already
   * satisfies its limits, and the model pays for whatever resolution it is handed.
   * @param exec - the tool execution.
   * @param options - display/region selection, scale, format, path, and the pacing arguments
   *   (`settleMs`, `stabilityMs`, `stable`) forwarded to the worker unchanged: the host has
   *   no pacing policy of its own, and inventing one here is how the two halves drift apart.
   * @returns `{ shot, path, captureMs, queueMs }`.
   */
  /**
   * WGC 可用性（方案 P0-1 第 4 条：auto 只在能用时回退）。
   *
   * 按 **worker 代次**缓存：一个刚重启的 worker 可能换了一个 D3D 设备，"上次能截"不是这一代的
   * 事实。TTL 只是防止在同一次会话里反复问；代次变化优先。
   */
  let wgcCapability = { generation: null, at: 0, value: null };

  async function wgcAvailability(exec) {
    const generation = String(backend?.info?.generation ?? '');
    const cached = wgcCapability.value;
    if (cached !== null && wgcCapability.generation === generation && Date.now() - wgcCapability.at < 60_000) return cached;
    let value;
    try {
      const caps = await call(exec, 'wgccaps', {}, { timeoutMs: 8_000 });
      value = {
        available: caps?.available === true,
        reason: String(caps?.reason ?? ''),
        capabilities: caps?.capabilities ?? null,
      };
    } catch (error) {
      // 探测失败不是"没有 WGC"，而是"这次没问到"：原因照实带出去，别把一次拒绝说成硬件缺失。
      value = { available: false, reason: `wgccaps could not be answered: ${String(error?.code ?? '')} ${backendMessage(error)}`.trim(), capabilities: null };
    }
    wgcCapability = { generation, at: Date.now(), value };
    return value;
  }

  /**
   * 这扇窗在桌面上的矩形（方案 P0-1 第 5 条：几何要么真、要么说不知道）。
   *
   * 取自同一份窗口枚举，而不是"再截一张 GDI 图看看它说窗口在哪"——后者对被遮挡的窗口正是会失败
   * 的那条路，而 WGC 的存在理由就是那条路走不通。
   */
  async function windowRectFor(exec, hwnd) {
    try {
      const listing = await call(exec, 'windows', {}, { timeoutMs: 12_000 });
      const rows = Array.isArray(listing?.windows) ? listing.windows : [];
      const row = rows.find((one) => Number(one.hwnd) === Number(hwnd));
      if (row === undefined) {
        return { rect: null, reason: `hwnd ${hwnd} is not among the ${rows.length} visible windows, so its rectangle on the desktop is unknown` };
      }
      return {
        rect: { x: Number(row.x ?? Number.NaN), y: Number(row.y ?? Number.NaN), width: Number(row.width ?? 0), height: Number(row.height ?? 0) },
        title: String(row.title ?? ''),
        process: String(row.process ?? ''),
        pid: Number(row.pid ?? 0),
      };
    } catch (error) {
      return { rect: null, reason: `the window list could not be read (${backendMessage(error)}), so the window rectangle is unknown` };
    }
  }

  /** 把一次 provider 拒绝变成错误：code、`delivery: not_sent`、以及下一步。 */
  function providerRefusal({ provider, code, reason }) {
    const refusal = describeRefusal({ provider, code, reason });
    const error = new Error(refusal.message);
    error.code = refusal.code;
    error.delivery = 'not_sent';
    if (refusal.hint !== '') error.hint = refusal.hint;
    return error;
  }

  /** 把一次 `WGC_*` 拒绝变成公共错误；点名要 wgc 时绝不悄悄换引擎。 */
  function wgcRefusal(errorText, stage, providerRequested) {
    const failure = classifyWgcFailure(errorText, stage);
    const error = new Error(`${failure.message}. Nothing was captured.${providerRequested === 'auto'
      ? ' Auto had already failed on the PrintWindow path, so there was no further backend to try.'
      : ' provider "wgc" was asked for by name, so this is the answer rather than a silent substitution — retry with provider "printwindow" if a GDI frame is acceptable.'}${failure.hint === '' ? '' : ` ${failure.hint}`}`);
    error.code = failure.code;
    error.delivery = 'not_sent';
    error.captureStage = stage;
    if (failure.detail !== '') error.nativeDetail = failure.detail;
    return error;
  }

  /**
   * 一次 WGC 采集：拿到（或开一个）热会话 → 探新鲜度 → grab。
   *
   * 三个命令必须落在同一个 worker 进程里——会话表是进程内的——所以它们都不在
   * `ISOLATED_READ_COMMANDS` 里，走主 worker。
   *
   * 方案 §八（WGC/DXGI 接入并发）之后这一段的形状变了三处，都只为让两条请求能**同时**用同一个会话
   * 而互相不踩：
   *
   *   1. 开会话单飞（`ensureWarmSession`），抓图仍然每次请求自己的；
   *   2. 会话有了使用期（`users`）与退休标记（`retired`）：失败/取消不再顺手关掉别人正在用的会话；
   *   3. 回执的真值全部来自**本次** `wgcgrab`，不再从共享的 warm 记录里回读。
   */
  async function captureWithWgc(exec, options) {
    const hwnd = Number(options.window ?? 0);
    if (!(hwnd > 0)) {
      const error = new Error('[CAPTURE_BACKEND_UNAVAILABLE] provider "wgc" captures a **window**: pass `window` (a window handle). A desktop or display capture has no window to attach a graphics-capture item to — use provider "printwindow" for the screen.');
      error.code = 'CAPTURE_BACKEND_UNAVAILABLE';
      error.delivery = 'not_sent';
      throw error;
    }
    if (options.region !== undefined && options.region !== null) {
      // 这条拒绝理论上已经由 `selectCaptureBackend` 在派发前给出；留在这里是因为
      // `captureWithWgc` 是一个可以被别的入口直接调用的函数，而"wgc 不能做子矩形"是它的
      // 属性，不该依赖调用方记得先问一遍。
      const error = new Error('[CAPTURE_BACKEND_UNAVAILABLE] provider "wgc" cannot serve a sub-rectangle: Windows Graphics Capture reads a whole window. Capture the window and crop in your head, or ask for provider "printwindow" with a region (a covered window will have to be raised first).');
      error.code = 'CAPTURE_BACKEND_UNAVAILABLE';
      error.delivery = 'not_sent';
      throw error;
    }
    const started = Date.now();
    const captureBackend = backend;
    const generation = String(captureBackend?.info?.generation ?? '');
    const providerRequested = options.providerRequested ?? 'wgc';
    // 换代之后，上一代的 warm/opening 记录都属于一个已经不存在的进程（方案 §八.1）。
    forgetWarmGeneration(generation);
    // S2：会话不再"一次采集开一次"。先看池里的账本能不能复用，再决定要不要 wgcopen。
    const poolEvent = capturePool.sweep();
    for (const closed of poolEvent.closed) await closeWarmSession(String(closed).replace(/^hwnd:/, ''));
    // 方案 §八.1：同一窗口的冷启动共用一次 open。这条等待只覆盖"开会话"，**不**覆盖抓图——
    // 把整条 wgcgrab 包进去，同一窗口的两条请求就又变回串行了。
    const warm = await ensureWarmSession(exec, hwnd, generation, providerRequested);
    // —— 使用期从这里开始。`users++` 与"仍是当前对象"的判定落在**同一个同步片段**里（到下面第一个
    //    await 之间没有 await）：否则另一条请求可能正好在这个缝隙里把它退休掉，而我们拿着一个
    //    已经不该再用的对象继续抓图（方案 §八.2）。
    if (wgcWarm.get(hwnd) !== warm || warm.retired === true) {
      throw wgcRefusal('WGC_SESSION_UNKNOWN this window\'s capture session had already been retired when the request was ready to use it', 'wgcgrab', providerRequested);
    }
    warm.users = Number(warm.users ?? 0) + 1;
    warm.lastUsedAt = Date.now();
    // 忙着的会话不能被容量回收挑走（方案 §八.2）：`pin` 只决定"能不能被淘汰/空闲关闭"，不动字节账。
    if (warm.pooled === true) capturePool.pin(`hwnd:${hwnd}`, 1);
    try {
      const sessionId = warm.sessionId;
      // 探新鲜度：`hasNewFrame === false` 且帧时间没动、源图还够新，才把"复用意图"交给 worker。
      // 最终能不能复用由 worker 在会话锁内的当前状态决定（方案 §六.3），所以这里只是意图。
      //
      // 探测失败**不等于抓不到图**：`wgcfresh` 只是复用意图的探测，真正的采集是 `wgcgrab`（它自己等帧、
      // 自己花预算）。所以这里只有"会话/设备真没了"那几类才退休并拒绝；其余（旧 worker 没有这条命令、
      // 超时、没有帧、参数类）一律继续抓，只是 `reuse:false`。也不恢复"探测失败就透明重开会话再抓"。
      const fresh = await call(exec, 'wgcfresh', { sessionId, waitMs: 0 }, { timeoutMs: 3_000, expectedGeneration: warm.generation, retryRead: false })
        .catch((error) => ({ ok: false, error: backendMessage(error), code: error?.code }));
      const freshOk = fresh?.ok === true;
      if (freshOk !== true && wgcSessionIsDead(fresh) === true) {
        // 会话/设备真没了：这条会话不再交付，但**不**在这里关它——也许另一条请求正拿着它（方案 §八.2）。
        void retireWarm(warm);
        throw wgcRefusal(fresh?.error, 'wgcfresh', providerRequested);
      }
      const reuseWanted = freshOk
        && fresh.hasNewFrame === false
        && warm.frameTime !== null
        && Number(fresh.lastFrameTime) === Number(warm.frameTime)
        && Number.isFinite(Number(warm.sourceSampledAt))
        && Number(warm.sourceSampledAt) > 0
        && Date.now() - Number(warm.sourceSampledAt) <= WGC_REUSE_MAX_AGE_MS;
      const grabbed = await call(exec, 'wgcgrab', {
        sessionId,
        path: options.path,
        detail: options.detail ?? imageDetailDefault,
        maxEdge: imageMaxEdge,
        maxBytes: imageMaxBytes,
        window: hwnd,
        reuse: reuseWanted,
        frameTime: warm.frameTime ?? 0,
        timeoutMs: Math.max(1, Math.floor(Math.min(5_000, options.grabTimeoutMs ?? 5_000, callContextOf(exec)?.remainingMs() ?? Infinity))),
      }, { timeoutMs: 20_000, expectedGeneration: warm.generation, retryRead:false });
      // 方案 §八.2：这里**不再** `await closeWarmSession(hwnd)`。旧实现在任何失败上都关会话——两个读槽
      // 同时开着时，那等于用一条请求的失败去关掉另一条正在用的会话。取消/预算只是本次请求的结局。
      callContextOf(exec)?.assertLive();
      if (grabbed?.ok !== true) {
        // 只有"会话/设备已经不能用"这一类才退休；参数、取消、预算、窗口暂时不可捕获都不退休。
        if (wgcSessionIsDead(grabbed) === true) void retireWarm(warm);
        throw wgcRefusal(grabbed?.error, 'wgcgrab', providerRequested);
      }
      // 方案 §八.3：回执真值只取**本次**回执——尺寸、帧时间、reused/stale 都不从共享 warm 回读。
      const reusedNow = grabbed.reused === true;
      const staleNow = grabbed.stale === true;
      const frameTime = Number(grabbed.frameTime ?? 0);
      const width = Number(grabbed.width ?? 0);
      const height = Number(grabbed.height ?? 0);
      const encodedWidth = Number(grabbed.encodedWidth ?? width);
      const encodedHeight = Number(grabbed.encodedHeight ?? height);
      const bytes = Number(grabbed.bytes ?? 0);
      const sampledAtNow = Date.now();
      // 这一帧**真正被采下来**的本机时刻。复用的那一帧还停在更早的时刻：年龄只能继续变老，
      // 复用不刷新源采样时间（方案 §六.3 / §八.3）。
      const sourceSampledAt = reusedNow === true && Number(warm.sourceSampledAt) > 0
        ? Number(warm.sourceSampledAt)
        : sampledAtNow;
      // 同步片段：仍是当前对象、尚未退休，才把这些元数据写回共享账本；帧时间只许前进（方案 §六.2）。
      if (wgcWarm.get(hwnd) === warm && warm.retired !== true
        && (warm.frameTime === null || frameTime >= Number(warm.frameTime))) {
        if (frameTime > 0) warm.frameTime = frameTime;
        warm.width = width;
        warm.height = height;
        warm.sourceSampledAt = sourceSampledAt;
        if (Number.isFinite(Number(grabbed.deviceGeneration))) warm.deviceGeneration = Number(grabbed.deviceGeneration);
        warm.lastUsedAt = sampledAtNow;
      }
      const pooled = warm.pooled === true;
      if (pooled) capturePool.touch(`hwnd:${hwnd}`);
      const enumerated = options.windowRect === undefined || options.windowRect === null
        ? await windowRectFor(exec, hwnd)
        : { rect: options.windowRect };
      callContextOf(exec)?.assertLive();
      const geometry = resolveGeometry({ wgc: { width, height }, windowRect: enumerated.rect });
      // 设备在这一次采样里丢过并重建：属于这一帧的来源事实，写进同一个 note，不新造字段。
      const rebuiltNote = grabbed.deviceRebuilt === true
        ? ` The graphics device was lost during this sample and was rebuilt once (device generation ${Number(grabbed.deviceGeneration ?? 0)}).`
        : '';
      const shot = {
        path: String(grabbed.path ?? options.path),
        width,
        height,
        encodedWidth,
        encodedHeight,
        scale: encodedWidth / width,
        effectiveScale: encodedWidth / width,
        nativeEncoding: grabbed.nativeEncoding,
        format: 'png',
        bytes,
        // 只有映射已知时才写原点；否则**省略**，让 `capture.geometryKnown` 说话。
        ...geometry.known === true ? { x: geometry.sourceRect.x, y: geometry.sourceRect.y } : {},
        source: 'window',
        windowRect: enumerated.rect === null ? undefined : { ...enumerated.rect },
        foreground: enumerated.title === undefined ? undefined : { title: enumerated.title, process: enumerated.process ?? '', pid: enumerated.pid ?? 0, hwnd },
        capture: captureReceipt({
          providerRequested,
          backend: 'wgc',
          sourceKind: 'window',
          fallbackReason: options.fallbackReason ?? null,
          geometry,
          contentSize: { width, height },
          encodedSize: { width: encodedWidth, height: encodedHeight },
          spanMs: Date.now() - started,
          // 复用的那一帧不是"刚采的"：采样时刻仍然是那次真正的采样。
          sampledAt: new Date(sourceSampledAt).toISOString(),
          producerGeneration: warm.generation,
          // 方案 §八.3：这一帧是采来的还是复用的、是否已经比最新源帧旧、编码策略是否与本次请求不同，
          // 全部来自**本次**回执，只在为真时写进 capture 块（结构事实，不靠一句 note 去解释）。
          reused: reusedNow,
          stale: staleNow,
          policyAdjusted: grabbed.policyAdjusted === true,
          note: reusedNow
            ? `reused the frame this session last delivered, so nothing was sampled or encoded for this call.${rebuiltNote}`
            : `kept the graphics-capture session warm (${pooled ? 'pooled' : 'not pooled — the pool was full'}); the next request may reuse this frame if the source reports no new one.${rebuiltNote}`,
        }),
      };
      if (frameTime > 0) shot.frameTime = frameTime;
      return { shot, path: shot.path, captureMs: Date.now() - started, queueMs: 0 };
    } finally {
      // 归还使用期：归零且（已退休 或 没入池）才关；健康且入池的会话留给下一次（方案 §八.2）。
      warm.users = Math.max(0, Number(warm.users ?? 0) - 1);
      if (warm.pooled === true) capturePool.pin(`hwnd:${hwnd}`, -1);
      if (warm.users === 0 && (warm.retired === true || warm.pooled !== true)) await closeWarmObject(warm);
    }
  }

  function autoScaleForCapture(spec = {}, { detail = imageDetailDefault, scale, windowRow } = {}) {
    if (Number.isFinite(Number(scale)) && Number(scale) > 0) return Number(scale);
    if (normalizeDetail(detail, imageDetailDefault) !== 'high') return undefined;
    let width = 0;
    let height = 0;
    if (spec?.region && Number(spec.region.width) > 0 && Number(spec.region.height) > 0) {
      width = Number(spec.region.width);
      height = Number(spec.region.height);
    } else if (Number(spec?.window ?? 0) > 0) {
      if (Number(windowRow?.width) > 0 && Number(windowRow?.height) > 0) {
        width = Number(windowRow.width);
        height = Number(windowRow.height);
      }
    } else {
      const info = backend?.info;
      const screens = Array.isArray(info?.screens) ? info.screens : [];
      if (spec?.display === 'all' && Number(info?.virtual?.width) > 0) {
        width = Number(info.virtual.width);
        height = Number(info.virtual.height);
      } else {
        const idx = Number.isInteger(Number(spec?.display)) ? Number(spec.display) : -1;
        const screen = idx >= 0 && idx < screens.length
          ? screens[idx]
          : (screens.find((s) => s?.primary) ?? screens[0] ?? info?.virtual);
        if (Number(screen?.width) > 0 && Number(screen?.height) > 0) {
          width = Number(screen.width);
          height = Number(screen.height);
        }
      }
    }
    const longest = Math.max(width, height);
    if (longest > imageMaxEdge) {
      return Math.max(0.25, Math.min(1, Number((imageMaxEdge / longest).toFixed(4))));
    }
    return undefined;
  }

  async function capture(exec, options) {
    await mkdir(shotRoot, { recursive: true });
    const format = resolveFormat(options.format, options.path);
    const shotPath = options.path ?? captureService.nextCapturePath(shotRoot, format, exec?.agent?.session?.id);
    // 方案 P0-1 / K02：provider 先归一化。一个不认识的词是**拒绝**，不是"当作 auto"。
    const providerChoice = normalizeProvider(options.provider);
    if (providerChoice.ok !== true) {
      const error = new Error(`[${providerChoice.code}] ${providerChoice.message}`);
      error.code = providerChoice.code;
      error.delivery = 'not_sent';
      throw error;
    }
    const provider = providerChoice.provider;
    if (provider === 'dxgi') {
      const started=Date.now();
      // S2：把复用窗口交给 worker。0 表示不复用（每次都等新帧），默认 150 ms。
      const reuseMaxAgeMs=Math.max(0,Number(config?.dxgiReuseMaxAgeMs??150));
      const shot=await withCaptureExclusion(() => call(exec,'dxgigrab',{...options,path:shotPath,format,detail:options.detail??imageDetailDefault,maxEdge:imageMaxEdge,maxBytes:imageMaxBytes,reuseMaxAgeMs},{timeoutMs:10000,retryRead:false}));
      const dxgi=shot?.dxgi??null;
      shot.capture=captureReceipt({providerRequested:provider,backend:'dxgi',sourceKind:'screen',geometry:{known:true,sourceRect:{x:shot.x,y:shot.y,width:shot.width,height:shot.height}},contentSize:{width:shot.width,height:shot.height},encodedSize:{width:shot.encodedWidth,height:shot.encodedHeight},spanMs:shot.captureSpanMs,producerGeneration:backend?.info?.generation,
        // 方案 §八.3：DXGI 的复用/陈旧来自 dxgigrab 的本次回执；`policyAdjusted` 是 WGC 编码策略的概念，
        // DXGI 没有它（不传 = 不写）。采样时刻由 worker 的 captureSpanMs/duplication 事实承载，这里不改。
        reused: shot?.reused===true, stale: shot?.stale===true,
        note:dxgi===null
        ? 'DXGI desktop duplication; pointer shape is not composited'
        : `DXGI desktop duplication: ${Number(dxgi.newFrames??0)} new frame(s), ${Number(dxgi.reusedFrames??0)} reused from the live session (${Number(dxgi.liveSessions??0)} session(s) kept, ${Number(dxgi.sessionsReused??0)} already warm); pointer shape is not composited`});
      return {shot,path:shot.path,captureMs:Date.now()-started,queueMs:0};
    }
    // 点名 wgc：直接走它，不问 PrintWindow，也不在它失败后用 GDI 顶替。
    if (provider === 'wgc') {
      const available = await wgcAvailability(exec);
      // 一个权威源回答"这个请求能不能由 wgc 服务"（`capture-backend.mjs`）；这里只补上更具体的
      // 原因，避免同一件事出现两套判断。
      const decision = selectCaptureBackend({
        requested: backendRequestFor(provider),
        available: available.available === true ? ['gdi', 'wgc'] : ['gdi'],
        needsRegion: options.region !== undefined && options.region !== null,
      });
      if (decision.ok !== true) {
        const reason = options.region !== undefined && options.region !== null
          ? 'Windows Graphics Capture reads a whole window, so a sub-rectangle is not something it can serve'
          : (available.reason !== '' ? available.reason : decision.reason);
        throw providerRefusal({ provider, code: decision.code, reason });
      }
      // Native WGC applies the shared encoder budget to one captured sample.
      const wgcShot = await captureWithWgc(exec, { path: shotPath, window: options.window, providerRequested: provider, fallbackReason: null, windowRect: options.windowRect, detail:options.detail, scale:options.scale });
      if (options.detail !== 'legacy') {
        wgcShot.shot.__imageBudget = budgetReceipt({
          detail: options.detail ?? imageDetailDefault,
          attempts: 0,
          maxEdge: imageMaxEdge,
          maxBytes: imageMaxBytes,
          reasons: ['worker encodes size/byte variants from one WGC sample'],
          scale: wgcShot.shot.effectiveScale ?? 1,
        });
      }
      return wgcShot;
    }
    // 方案 P0-2：当已知目标表面尺寸超过 `imageMaxEdge` 且未显式指定 scale 时，首帧直接按预算比例采样，
    // 省掉 2K/4K 屏上的第二次重采样；仅在未知窗口尺寸或字节超预算时才回退重编。
    const effectiveDetail = options.detail ?? imageDetailDefault;
    const windowRow = Number(options.window ?? 0) > 0
      ? windowMemory.get(String(exec?.agent?.session?.id ?? ''), Number(options.window))
      : null;
    const preScale = autoScaleForCapture(options, { detail: effectiveDetail, scale: options.scale, windowRow });
    const policy = planCapture({ detail: effectiveDetail, scale: preScale ?? options.scale });
    let scale = policy.scale;
    let attempt = 0;
    const reasons = [];
    let shot = null;
    // Measured rather than guessed: "the capture is slow" and "attaching it is slow" are
    // different problems (a slow GDI/PrintWindow path vs. an oversized image crossing the
    // attachment layer), and without the split the only visible number is the whole call.
    const started = Date.now();
    try {
      for (;;) {
        const sample = (deferScreenFallback = false) => call(exec, 'screenshot', {
            deferScreenFallback,
            path: shotPath,
            window: options.window,
            requireWindow: options.requireWindow,
            display: options.display,
            region: options.region,
            regionSpace: options.regionSpace,
            surface: options.surface,
            clip: options.clip === true,
            scale,
            detail: policy.detail,
            maxEdge: imageMaxEdge,
            maxBytes: imageMaxBytes,
            format,
            quality: options.quality,
            settleMs: options.settleMs ?? Number(config?.defaultSettleMs ?? 50),
            stabilityMs: options.stabilityMs,
            stable: options.stable,
        }, { timeoutMs: Math.max(actionTimeoutMs, 25_000) });
        if (Number(options.window) > 0 && (options.requireWindow ||
            (!indicator?.hardwareCaptureExcluded && indicator?.visualGeneration != null))) {
          try {
            shot = await sample(true);
          } catch (error) {
            if (!String(error?.message ?? error).includes('[CAPTURE_SCREEN_FALLBACK_REQUIRED]')) throw error;
            if (options.requireWindow) {
              throw Object.assign(new Error('[CAPTURE_SURFACE_UNAVAILABLE] the window did not supply a usable frame'), {
                code: 'CAPTURE_SURFACE_UNAVAILABLE', delivery: 'not_sent',
              });
            }
            shot = await withCaptureExclusion(() => sample());
          }
        } else {
          shot = await withCaptureExclusion(() => sample());
        }
        const decision = nextAttempt({
          detail: policy.detail,
          attempt,
          scale,
          sourceWidth: shot?.width,
          sourceHeight: shot?.height,
          imageWidth: shot?.encodedWidth ?? shot?.imageWidth,
          imageHeight: shot?.encodedHeight ?? shot?.imageHeight,
          bytes: shot?.bytes,
          maxEdge: imageMaxEdge,
          maxBytes: imageMaxBytes,
        });
        reasons.push(decision.reason);
        // S1：worker 报了 `nativeEncoding`，就说明这一份样本还能自己往下缩，不需要第二次采样；
        // 旧 worker 没有这个字段，循环照旧——那是回退路径，不是默认路径。
        if (shot?.nativeEncoding !== undefined || decision.again !== true || attempt >= MAX_REENCODES) break;
        scale = decision.scale;
        attempt += 1;
      }
    } catch (failure) {
      // 方案 P0-1 第 4 条：auto 只在**验证过的快路径真的失败**之后才换引擎，并且把原因写进回执。
      // 点名 printwindow 时连这一步也没有：那就是它给的答案。
      if (provider === 'auto' && worthFallbackToWgc(failure?.code) && Number(options.window ?? 0) > 0 && options.region === undefined) {
        const available = await wgcAvailability(exec).catch(() => ({ available: false, reason: 'the availability probe itself failed' }));
        if (available.available === true) {
          const viaWgc = await captureWithWgc(exec, {
            path: shotPath,
            window: options.window,
            providerRequested: 'auto',
            fallbackReason: String(failure?.code ?? 'CAPTURE_FAILED'),
            windowRect: options.windowRect,
          });
          if (options.detail !== 'legacy') {
            viaWgc.shot.__imageBudget = budgetReceipt({
              detail: options.detail ?? imageDetailDefault,
              attempts: 0,
              maxEdge: imageMaxEdge,
              maxBytes: imageMaxBytes,
              reasons: [`provider "wgc" answered after the PrintWindow path failed with ${String(failure?.code ?? 'CAPTURE_FAILED')}; it returns the window's own pixels at 1:1 and does not re-encode`],
              scale: 1,
            });
          }
          return viaWgc;
        }
        // 没有 WGC 可退时，原始失败照原样抛出——不要把它换成一句"WGC 也不行"。
        if (failure !== null && typeof failure === 'object') {
          try {
            Object.defineProperty(failure, 'wgcReason', { value: available.reason, enumerable: false, configurable: true });
          } catch {
            /* a frozen error keeps its message */
          }
        }
      }
      throw failure;
    }
    if (shot !== null && shot.capture === undefined) {
      // PrintWindow 的成功回执也要说清"这是哪个引擎给的像素"，否则 auto 下的两个字面值无法区分。
      shot.capture = captureReceipt({
        providerRequested: provider,
        backend: 'printwindow',
        sourceKind: shot.source === 'screen' ? 'desktop' : 'window',
        fallbackReason: null,
        geometry: Number.isFinite(Number(shot.x)) && Number.isFinite(Number(shot.y))
          ? { known: true, sourceRect: { x: Number(shot.x), y: Number(shot.y), width: Number(shot.width ?? 0), height: Number(shot.height ?? 0) } }
          : { known: false, reason: 'the backend reported no desktop origin for this frame' },
        contentSize: { width: Number(shot.width ?? 0), height: Number(shot.height ?? 0) },
        encodedSize: { width: Number(shot.encodedWidth ?? shot.width ?? 0), height: Number(shot.encodedHeight ?? shot.height ?? 0) },
        spanMs: Date.now() - started,
        sampledAt: new Date().toISOString(),
        producerGeneration: String(backend?.info?.generation ?? ''),
      });
    }
    if (policy.detail !== 'legacy' && shot !== null) {
      // 回执与图一起走：调用方能看见"为什么这张图是 2048 而不是 2560"，而不是自己猜。
      //
      // S1：worker 报了 `nativeEncoding` 就说清"这一次只采了一次样"——预算是在编码阶段按实际字节收缩的，
      // `attempts` 记的是 worker 编了几个变体，不是宿主重取了几张图。旧 worker 没有这个字段时沿用原来的
      // `attempt`，所以回退路径不会被说成新路径。
      const native = nativeEncodingReceipt(shot.nativeEncoding);
      shot.__imageBudget = budgetReceipt({
        detail: policy.detail,
        attempts: native === null ? attempt : native.attempts,
        maxEdge: imageMaxEdge,
        maxBytes: imageMaxBytes,
        reasons: native === null ? reasons : [native.reason],
        scale: Number(shot.effectiveScale ?? scale),
      });
    }
    // How long this call sat in the transport queue before the worker got it. That time is
    // part of the call's wall time and none of the capture's own time: without it, a capture
    // that waited five seconds behind another call looks like a slow capture.
    const queueMs = Number(shot?.__bridgeTiming?.queueMs ?? 0);
    return { shot, path: shotPath, captureMs: Date.now() - started, queueMs };
  }

  /**
   * Tell the worker what the host actually delivered for a frame (A04).
   *
   * The worker encodes an image and registers a frame for it; the attachment layer then
   * takes that file into the session store and is free to resize or re-encode it on the way.
   * Once that has happened the paperwork has to say so: otherwise a coordinate the model reads
   * off *its* copy gets projected as if it were a pixel of the file the worker wrote, which is
   * off by the ratio between the two — a small error that lands on the wrong control and looks
   * like a bad guess.
   *
   * Best effort on purpose. A frame whose size never gets reported is still projected 1:1
   * (which is what happens in practice), and the receipt says which of the two it was; a
   * failure here must never turn a successful capture into a failed call.
   * @param exec - the tool execution, for the backend handle.
   * @param shot - the backend's capture reply.
   * @param admitted - the admitted attachment fields, when there are any.
   */
  async function reportAttachment(exec, shot, admitted) {
    const frame = typeof shot?.frame === 'string' ? shot.frame : '';
    if (frame === '') return;
    if(!hostFrames.tokenFor(frame))noteFrameGeometry(exec,frame,{window:shot?.frameIdentity?.hwnd??shot?.windowHwnd??shot?.window?.hwnd??0},shot);
    const width = Number(admitted?.image?.width ?? 0);
    const height = Number(admitted?.image?.height ?? 0);
    const encodedWidth = Number(shot?.encodedWidth ?? shot?.imageWidth ?? 0);
    const encodedHeight = Number(shot?.encodedHeight ?? shot?.imageHeight ?? 0);
    // A delivered image is a downscale of the capture, never a bigger one. When the reported
    // size cannot be a rescale of this frame — a host whose attachment layer answers with a
    // placeholder (a test double does exactly that) or a size from a different image — the
    // report is dropped rather than passed on: the frame then keeps its 1:1 mapping, which is
    // what every real capture does, instead of having every projected point moved by the
    // ratio between a placeholder and this capture.
    const plausible = width > 0 && height > 0
      && (encodedWidth <= 0 || width <= encodedWidth + 2)
      && (encodedHeight <= 0 || height <= encodedHeight + 2)
      && (encodedWidth <= 0 || width / encodedWidth >= 0.05)
      && (encodedHeight <= 0 || height / encodedHeight >= 0.05);
    if (!plausible) return;
    try {
      const attached = await call(exec, 'frameattach', { frame, width, height, transformKnown: true }, { timeoutMs: 5_000 });
      const owner = exec?.agent?.session?.id;
      const recorded = refs.getFrame(owner, frame);
      if (attached?.ok && attached.known && recorded) {
        refs.noteFrame(owner, frame, { ...recorded, attachedWidth: width, attachedHeight: height });
      }
    } catch {
      // Bookkeeping, not the capture: a capture that worked is not turned into a failure by it.
    }
    // 方案 P1-4 的 W05：附件的**实际**显示尺寸是这一帧能不能变成 actionable 的唯一依据。
    // 报告晚到、尺寸不合理或没有任何权威记录时，noteAttachment 会明确拒绝，帧继续当一个 preview——
    // 绝不默认"附件大小等于编码大小"。
    try {
      hostFrames.noteAttachment({ frameId: frame, width, height, session: String(exec?.agent?.session?.id ?? '') });
    } catch { /* 记账失败不影响这张图 */ }
  }


  /**
   * Turn a backend capture reply plus its admitted image into the declared value.
   * @param shot - the backend's screenshot result.
   * @param admitted - `{ image?, unchanged?, note? }` from admitCapture.
   * @returns the value `SCREENSHOT_VALUE_SCHEMA` describes.
   */
  // A related capture returns one envelope per frame, described by this same schema: the
  // value carries the first frame's own envelope (so a reader that knew only the single-shot
  // shape still sees one) plus the whole array, each entry carrying its own `frame` id —
  // never the array index (8.txt §7).
  //
  // The item schema is a *copy* of the properties rather than the schema itself: the host's
  // compiler refuses a schema that contains itself (`schema.properties.frames.items is
  // circular`), and it says so at load time — which is how this was caught, by the one test
  // that mounts the plugin against the real `@deepseek-ai/dsh-tools` rather than a stub.
  SCREENSHOT_VALUE_SCHEMA.properties.frames = {
    type: 'array',
    items: { type: 'object', additionalProperties: false, properties: FRAME_ITEM_PROPERTIES },
    description: 'With captures: related, one entry per frame, in capture order; each has its own `frame` id, its `windowHwnd`, `relation` and real `zRank`.',
  };


  /* ------------------------------------------------------- UI Automation -- */


  /**
   * One observation of a window: the tree, plus what it is a tree *of*.
   *
   * `window` is not decoration. The most expensive mistake in this loop is acting
   * on a tree that turns out to be a different window than the one the last click
   * went to — a modal that appeared since the previous read shows up here rather
   * than as "my element vanished". `unchanged` is the cheap half of a diff
   * protocol: byte-for-byte the same tree as the previous read of the same query in
   * this session means the model's action did nothing to this window, which is
   * worth knowing before repeating it.
   */


  /**
   * Note whether this observation repeats the last one for the same query.
   * @param exec - the tool execution carrying the calling agent.
   * @param key - a stable description of the query (window plus filters).
   * @param value - the observation value, mutated in place.
   */
  function markObservation(exec, key, value) {
    const sessionKey = String(exec?.agent?.session?.id ?? '');
    const mapKey = `${sessionKey}|${key}`;
    const previous = observedDigests.get(mapKey);
    if (previous !== undefined && previous === value.digest) value.unchanged = true;
    observedDigests.delete(mapKey);
    observedDigests.set(mapKey, value.digest);
    if (observedDigests.size > OBSERVED_DIGEST_LIMIT) {
      const oldest = observedDigests.keys().next().value;
      if (oldest !== undefined) observedDigests.delete(oldest);
    }
  }

  /**
   * Render an observation for the model.
   *
   * `compact` is the default because of what the model actually does with a tree: it
   * picks a control and acts on it. That needs the ref, the type, the name and the
   * patterns — not the rectangle of every row, nor the diagnostics that explain how the
   * rows were folded. Geometry and diagnostics are one flag away (`compact: false`), and
   * the ref carries the position anyway: acting by ref makes the numbers unnecessary.
   * @param value - the observation value.
   * @param compact - whether to render the short form (default true).
   * @returns the text the model reads.
   */
  /**
   * Render the text block a read carried (8.txt §5 / B1).
   *
   * It is rendered after the rows rather than inside them: the tree already names the
   * controls, and the text is the extra thing this read learned about one of them. The
   * document is spelled out in full up to the budget — a caller that asked for the text
   * and got a 400-character teaser would have paid for a call it cannot use.
   * @param text - the mapped text block.
   * @returns the lines to append to the observation.
   */
  /**
   * Validate the `text_target` argument of a text-carrying read.
   *
   * A ref and a selector are mutually exclusive by construction (8.txt §5): a ref names one
   * element this session actually read, a selector names a rule. Accepting both would mean
   * the backend silently preferring one, which is the kind of substitution a caller only
   * discovers when the wrong control has been read.
   * @param spec - the raw argument.
   * @returns the argument to forward, or undefined when none was given.
   */
  function normalizeTextTarget(spec) {
    if (spec === undefined || spec === null) return undefined;
    if (typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error('[BAD_REQUEST] text_target must be an object: a `ref`, or an exact selector.');
    }
    if (typeof spec.ref === 'string' && spec.ref.trim() === '') {
      throw new Error('[BAD_REQUEST] text_target.ref was given but is empty; pass a [s#.#] marker from a computer_ui read, or leave text_target out and let the read resolve the target itself.');
    }
    const hasSelector = [spec.automation_id, spec.name, spec.control_type, spec.class_name]
      .some((value) => typeof value === 'string' && value !== '');
    if (typeof spec.ref === 'string' && hasSelector) {
      throw new Error('[BAD_REQUEST] text_target takes either `ref` or a selector, not both: a ref names one element this session already read, a selector names a rule. Pass the ref alone when you have one.');
    }
    if (typeof spec.ref !== 'string' && !hasSelector) {
      throw new Error('[BAD_REQUEST] text_target needs a `ref` or at least one selector (automation_id, name, control_type, class_name).');
    }
    return spec;
  }


  /* ------------------------------------------------------------------ tools -- */

  /* ------------------------------------------------------------------ browser tools -- */

  /**
   * The browser half has its own switch (8.txt §10, C5): a deployment that never drives a
   * browser does not pay for its schema at all, and the session gate above still governs
   * whether a granted session may actually use it.
   */
  const BROWSER_TOOLS_ENABLED = config?.browser !== false;

  /**
   * Whether this host can speak CDP at all (8.txt §10).
   *
   * The browser module runs in this Node host, not through PowerShell, and it needs two
   * globals the desktop half never used. A host without them is not broken: the desktop tools
   * keep working, and the browser tools answer with a capability state instead of failing at
   * the first use.
   */
  const BROWSER_CAPABLE = typeof fetch === 'function' && typeof WebSocket === 'function';
  const BROWSER_CAPABILITY_NOTE = BROWSER_CAPABLE
    ? ''
    : 'this host has no global fetch/WebSocket, so the browser channel cannot run here. The desktop tools are unaffected.';

  /** 最后一次"严格模式下拿不到自己的端点"的记录：面板与 /state 要能说清为什么连不上。 */
  let strictEndpointRefusal = null;
  /**
   * The endpoint, from the plugin configuration or the environment. Never scanned for.
   *
   * 严格后台（`web-background`）走另一条判定：**只认本会话自己的托管记录**。旧兜底（本会话没记录就退到
   * 任意会话的第一条、再退到全局 profile 目录）在严格模式下会让一次动作落到别人的浏览器上——方案第 3 条
   * 明令"缺记录即停止，不回退全局端点或他人记录"。判定本身在 `internal/browser-endpoint.mjs`，可单测。
   */
  function resolveBrowserEndpoint(sessionKey = '') {
    const key = String(sessionKey ?? '');
    const resolvedMode = modes.resolve(key);
    const strict = isWebBackground(resolvedMode.mode);
    if (resolvedMode.mode === 'app-background') return '';
    const own = managedBrowsers.get(key) ?? null;
    if (own?.closing) return '';
    const foreign = [...managedBrowsers.entries()].find(([entryKey]) => entryKey !== key)?.[1] ?? null;
    const decision = decideEndpoint({
      strict,
      configured: String(config?.browserEndpoint ?? process.env.DSH_BROWSER_CDP_ENDPOINT ?? ''),
      session: strict && !(own?.headless && own.generation === resolvedMode.generation) ? null : own,
      other: foreign,
      globalProfileDir: String(config?.browserUserDataDir ?? process.env.DSH_BROWSER_USER_DATA_DIR ?? ''),
      endpointFromProfileDir: (dir) => endpointFromProfileDir(dir) ?? '',
    });
    if (decision.refused === true) {
      // 严格模式：缺记录就是停。把原因留下来（面板要能回答"为什么连不上"），并且**不**返回任何别人的端点。
      strictEndpointRefusal = { at: new Date().toISOString(), sessionId: key, reason: decision.reason, skipped: decision.skipped, source: decision.source };
      ctx.logger?.warn?.('computer-use: session %s is in web-background but has no endpoint of its own (%s)', key, decision.reason);
      return '';
    }
    strictEndpointRefusal = null;
    return String(decision.endpoint ?? '');
  }

  /** Browsers this plugin launched, by session: `{ endpoint, profileDir, port, pid, hwnd, title, hidden }`. */
  const managedBrowsers = new Map();
  const closedBrowserTasks = new Map();
  /**
   * 无头浏览器实例的生命周期（方案附录"需要独立执行网页时的无头浏览器路径"）。
   *
   * 五个真实注入里**最关键的是 `readIdentity`**：`spawn` 只给一个 pid，而 pid 会被复用，
   * 所以"进程创建身份可核"必须真读一次创建时间/镜像路径。拿不到身份时 `awaitReady` 永远不会
   * 记 ready——这是"连上就算自己的"唯一防线，这里不给自己留后门。
   */
  const headlessIdentities = new Map();
  function cdpBrowserToken(socketUrl) {
    try { return new URL(socketUrl).pathname; }
    catch { return ''; }
  }
  function cachedHeadlessIdentity(endpoint, record) {
    const identity = headlessIdentities.get(Number(record?.pid));
    if (!identity || !record?.browserToken || identity.browserToken !== record.browserToken ||
        identity.endpoint !== endpoint || identity.trustSignature !== browserTrustSignature() ||
        identity.child.exitCode !== null || identity.child.signalCode !== null || !isProcessAlive(identity.pid)) return null;
    const startedAt = record.processIdentity?.startedAt ?? record.startedAt;
    return startedAt != null && String(identity.createdAt) !== String(startedAt) ? null : identity;
  }
  const headless = createHeadlessInstances({
    spawn: (file, args, options) => spawnProcess(file, args, options),
    readPreviousEndpoint: async profileDir => (await readManagedEndpoint({profileDir,timeoutMs:0})).browserPath,
    readEndpoint: async ({ profileDir, timeoutMs, previousBrowserPath }) => {
      const found = await readManagedEndpoint({ profileDir, timeoutMs, previousBrowserPath });
      return found ?? null;
    },
    probeCdp: async (endpoint, _timeoutMs, processRecord) => {
      const probed = await probeCdpEndpoint({ endpoint, timeoutMs: 2_500 });
      const targets = Array.isArray(probed.targets) ? probed.targets : [];
      const page = targets.find((one) => String(one?.type ?? '') === 'page') ?? null;
      // 进程身份：先记下来，`readIdentity(pid)` 才有东西可答。取不到就是取不到——不编一个。
      const browserToken = cdpBrowserToken(probed.webSocketDebuggerUrl);
      const matchesToken = browserToken && browserToken === processRecord?.browserToken;
      try {
        if (probed.ok && matchesToken && !cachedHeadlessIdentity(endpoint, processRecord)) {
          const trustSignature = browserTrustSignature();
          const identity = await attestCdpIdentity(endpoint, {
            expectedPid: processRecord.pid,
            publishers: Array.isArray(config?.browserTrustedPublishers) ? config.browserTrustedPublishers : undefined,
          });
          headlessIdentities.set(identity.pid, {
            ...identity, ok: true, createdAt: identity.creationTime, imagePath: identity.image,
            endpoint, browserToken, trustSignature, at: Date.now(), child: processRecord.child,
          });
        }
      } catch {
        // 身份核验失败不是"没有浏览器"，是"这一次没核出来"：留给 awaitReady 报 missing。
      }
      return {
        ok: probed.ok === true && Boolean(matchesToken),
        code: String(probed.code ?? ''),
        reason: String(probed.reason ?? ''),
        browser: probed.browser ?? null,
        targets,
        page: page === null ? { ok: false } : { ok: true, targetId: String(page.id ?? ''), url: String(page.url ?? ''), title: String(page.title ?? '') },
      };
    },
    readIdentity: (pid) => {
      const identity = headlessIdentities.get(Number(pid));
      const strict = cachedHeadlessIdentity(identity?.endpoint, identity);
      if (strict) return strict;
      if (identity && identity.child && identity.child.exitCode === null && identity.child.signalCode === null && isProcessAlive(identity.pid)) {
        return { ok: true, pid: identity.pid, createdAt: identity.createdAt, imagePath: identity.imagePath, source: 'cached-attestation' };
      }
      return { ok: false, reason: '还没有为这个 pid 核到进程创建身份（CDP 身份核验未完成）' };
    },
    removeDir: (dir) => { rmSync(dir, { recursive: true, force: true }); },
    ensureDir: (dir) => { ensureProfileDir(dir); },
  });
  /**
   * 通过同一安装目录的来宾程序只读核对管道对端进程实例及会话。
   *
   * 为什么必须给 `createdAt` + `imagePath`：`spawn` 只给一个 pid，而 pid 会被复用；只比 pid 的
   * "身份核验"等于没核。取不到就说取不到——`guest-bridge` 会因此拒绝握手，而不是当成自己人。
   */
  async function guestIdentityOf(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: 'invalid peer PID' };
    return new Promise(resolveIdentity => {
      execFile(guestAgentExe, ['--peer-identity', String(pid)], { windowsHide: true, timeout: 3000, maxBuffer: 8192 },
        (error, stdout) => {
          try {
            if (error) throw error;
            const identity = JSON.parse(stdout);
            resolveIdentity(identity.ok && identity.pid === pid && identity.sessionId > 0
              ? identity : { ok: false, reason: 'peer identity changed' });
          } catch { resolveIdentity({ ok: false, reason: '无法独立核对来宾进程实例' }); }
        });
    });
  }
  /**
   * 来宾连接（方案第二阶段「来宾请求、回执和停止」）。
   *
   * 这一层只负责通道与账：握手校验、请求记账、取消、释放、关闭。**它不提供任何"子会话可用"的证据**——
   * 应用模式由实时父子会话探针判定，打开 IDLE 还须完成身份握手和第一帧校验。
   */
  const guestBridge = createGuestBridge({
    spawn: ({ exe, args }) => {
      const diagnostic = args[0] === '--attach-child' && args.length === 2;
      const editor = ['--attach-idle', '--attach-paint', '--attach-notepad', '--attach-win32'].includes(args[0]) && args.length === 3 && /^[a-f0-9]{32}$/.test(args[2]);
      if (exe !== guestAgentExe || !(diagnostic || editor) || !/^[1-9][0-9]*$/.test(args[1])) {
        throw new Error('只允许使用已验证的子会话诊断通道或专用 IDLE 通道。');
      }
      const relay = spawnProcess(exe, args, { shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      relay.on('error', () => relay.stdout.destroy());
      relay.stdin.on('error', () => relay.stdout.destroy());
      // The relay validates the guest hello PID against GetNamedPipeServerProcessId.
      // Its own PID belongs to the parent session and must never be used as the guest identity.
      return {
        stdin: relay.stdin, stdout: relay.stdout, kill: () => relay.kill(),
        get exitCode() { return relay.exitCode; },
        on: relay.on.bind(relay), off: relay.off.bind(relay), once: relay.once.bind(relay),
      };
    },
    readIdentity: (pid) => guestIdentityOf(pid),
    // 来宾的 `capture` 会回一帧 base64（一张 2560×1440 的 jpeg 约 470 K 字符，png 更大）。
    // 默认 1 MiB 的行上限会把这种回执当超长帧丢掉，所以这里给通道放宽到 8 MiB——
    // 放宽的是**帧长**，不是"能发多大就发多大"：capture 仍受自己的 maxBytes 约束。
    limits: { maxFrameBytes: 8 << 20 },
  });
  /**
   * 来宾产物交接目录（方案第 91 行）：宿主分配、来宾只往里写、宿主**校验后才发布**。
   * 根目录在插件的 shot 根下单独一层，与交付账自己的目录分开——两套账不走同一条路径。
   */
  const guestDelivery = createGuestDelivery({
    root: join(shotRoot, 'guest-handover'),
    deliverables,
  });
  /**
   * 环境策略与操作层（方案第 62、107 行）：锁屏/注销/断连/帧过期 → 暂停；观察只读；释放三档。
   * `ops` 是 `computer_app_session` 的 watch / release / deliver 三个 op 的落点。
   */
  const environmentPolicy = createEnvironmentPolicy({});
  const environmentOps = createEnvironmentOps({
    policy: environmentPolicy,
    bridge: guestBridge,
    delivery: guestDelivery,
  });
  const parentState = createParentState({ exe: resolveParentStateExecutable() });
  const streamerExe = join(PACKAGE_ROOT, 'native', 'app-streamer', 'build', 'app-streamer.exe');
  const guestAgentExe = join(PACKAGE_ROOT, 'native', 'guest-agent', 'build', 'guest-agent.exe');
  const acceptance = createAcceptance({
    probe: childSessionProbe,
    parentState,
    streamerExe,
    guestAgentExe,
  });
  const submitGuard = createSubmitGuard({});
  const progressView = createProgressView({});
  let lastAcceptanceResult = null;
  const stepDispatch = createStepDispatch({
    bridge: guestBridge,
    guard: submitGuard,
    policy: environmentPolicy,
  });
  /**
   * 把 step 派发包成工具层要的形状：父桌面与来宾事实都在这里取真值，
   * `frameAgeMs` 取观察帧的真实年龄——没有帧就是 `null`，判定层会因此暂停（先看再点）。
   */
  const runStep = async (input) => {
    const overlay = trackBackgroundIndicator(input.sessionId);
    try {
      await overlay.ready;
      if (emergencyLatch !== null) return { ok: false, code: 'ABORTED', reason: '电脑操作已急停。', actionSent: false };
      const turn = lifecycle.turnFor(input.sessionId);
      notePetTask(input.sessionId, turn);
      const result = await dispatchGuestStep(input);
      if (result?.ok === true) notePetTask(input.sessionId, turn, true);
      return result;
    } finally {
      overlay.done();
    }
  };

  const dispatchGuestStep = async (input) => {
    const { sessionId, taskId, environmentId, connectionId, step, timeoutMs } = input;
    if (idlePilot.owns(environmentId)) return idlePilot.step(input);
    if (input.steps) return { ok: false, code: 'STEP_BATCH_UNSUPPORTED', reason: '此来宾连接使用单步派发。', actionSent: false };
    const parent = await parentFactsNow();
    const frameAgeMs = null;
    const status = connectionId === '' ? null : guestBridge.status({ connectionId });
    return stepDispatch.dispatch({
      sessionId,
      taskId,
      // 守卫的键含 tool：这个值必须与其它派发路径一致，否则防线分裂成两半。
      tool: 'computer_app_session',
      connectionId,
      step,
      parent: parent.facts,
      guest: {
        connectionHealthy: status?.connectionHealthy === true,
        frameAgeMs,
        outcomeConfirmed: status?.outcomeConfirmed === true,
      },
      actionHash: hashCanonical({ step }),
      targetFingerprint: null,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  };
  const parentFactsNow = async () => {
    try {
      const read = await parentState.read({});
      if (read?.ok !== true) return { facts: null, code: String(read?.code ?? 'PARENT_PROBE_FAILED'), reason: String(read?.reason ?? '') };
      const facts = parentState.facts({ report: read.report });
      // `decide()` 只认数字年龄：`facts.at` 是 ISO 串，所以额外给 `at` 的毫秒值。
      return { facts: { ...facts, hostSessionId: read.report.sessionId, at: facts?.atMs ?? Date.parse(String(facts?.at ?? '')) }, code: String(read.code ?? 'PARENT_OK'), reason: '' };
    } catch (error) {
      return { facts: null, code: 'PARENT_PROBE_FAILED', reason: String(error?.message ?? error) };
    }
  };
  /**
   * 指定应用时使用真实来宾链。兼容旧的只读诊断调用。
   */
  const appSessionsWired = {
    ...appSessions, needsContext: true,
    state: input => idlePilot.owns(input.environmentId) ? idlePilot.state(input) : appSessions.state(input),
    close: input => {
      if (idlePilot.owns(input.environmentId)) return idlePilot.close(input);
      const result = appSessions.close(input);
      if (result.ok && !result.keptOpen && result.record?.status === 'closed') taskbarViews.close(input.ownerSession, input.environmentId);
      return result;
    },
    open: async (input) => {
      const named = typeof input.args?.app === 'string' && input.args.app.trim();
      // 兼容模型在明确的启动命令里误用旧诊断参数。其他 diagnostics=true 调用继续只读。
      const launch = named && (!input.args.diagnostics || isBackgroundLaunchRequest(backgroundRequestText(input.exec)));
      if (['child-session', 'private-desktop', 'native-sidebar'].includes(input.backend) && launch) {
        if (!isAppBackground(modes.mode(input.ownerSession))) {
          if (!modes.resolve(input.ownerSession).strictBackground) {
            return {
              ok: false,
              code: 'ENV_FOREGROUND_MODE',
              reason: '当前会话处于「主桌面」模式，无需打开独立后台环境，请直接使用 computer_launch、computer_windows、computer_ui 或 computer_actions 操作主桌面应用。',
            };
          }
          return { ok: false, code: 'ENV_UNSUPPORTED', reason: '请先在电脑操作详情中选择「后台（自动）」或「应用后台」' };
        }
        const active = appTaskFor(input.exec);
        if (active?.opening || (active?.environmentId && idlePilot.owns(active.environmentId))) {
          return { ok: false, code:'ENV_BUSY', reason:'本任务已有后台应用正在启动或运行。', environmentId:active.environmentId };
        }
        const attempt = { taskId:input.taskId, opening:true };
        isolatedAppTasks.set(input.ownerSession, attempt);
        try {
          const { diagnostics, ...args } = input.args;
          const outcome = await idlePilot.open({ ...input, args });
          attempt.environmentId = outcome.environmentId;
          if (outcome.ok && outcome.backend === 'child-session') childSessionLease.markReady('app', input.ownerSession);
          else if (input.backend === 'child-session') childSessionLease.release('app', input.ownerSession);
          if (outcome.foregroundCandidate) attempt.foregroundReason = outcome.reason;
          return outcome;
        } finally {
          attempt.opening = false;
        }
      }
      const base = appSessions.open(input);
      if (base.ok && base.environmentId) {
        const owner = { sessionId: String(input.ownerSession), environmentId: base.environmentId };
        const bound = resolveGuest({ ...owner, generation: input.generation });
        if (!bound.ok) return bound;
        taskbarViews.open({ ...owner, title: '后台应用 · ' + String(input.args?.app ?? ''),
          onUserClose: async () => {
            const closed = appSessions.close({ ownerSession: owner.sessionId, environmentId: owner.environmentId });
            if (closed.ok) await guestBridge.close({connectionId:bound.connectionId,reason:'viewer closed by user'});
          },
        });
        return base;
      }
      if (String(base?.code ?? '') !== 'ENV_UNSUPPORTED' || input.backend !== 'child-session') return base;
      if (input.backend === 'child-session' && input.args?.diagnostics === true) {
        const parent = await parentFactsNow();
        const hostId = parent.facts?.hostSessionId;
        const observed = await childSessionProbe.read({ force: true });
        const childId = observed.report?.childSessions?.activeChildSessionId;
        if (parent.facts?.locked === false && parent.facts?.sessionEnded === false &&
            Number.isInteger(hostId) && hostId > 0 && Number.isInteger(childId) && childId > 0 && childId !== hostId) {
          const remote = await guestBridge.connect({ backend: 'child-session', expectedSessionId: childId, hostSessionId: hostId,
            exe: guestAgentExe, args: ['--attach-child', String(childId)], helloTimeoutMs: 5000 });
          if (!remote.ok) return { ...base, chain: { stage: 'handshake', code: remote.code, reason: remote.reason } };
          try {
            const ping = await guestBridge.request({ connectionId: remote.connectionId, method: 'ping', timeoutMs: 2000 });
            const good = ping.ok && ping.result?.sessionId === childId;
            return { ...base, chain: { stage: 'handshake', code: good ? 'CHILD_OBSERVATION_READY' : 'CHILD_PING_FAILED',
              reason: good ? '子会话只读诊断已通过身份核对与 ping。要编辑文本，请在应用后台模式单独打开 IDLE。' : '未收到同一子会话的 ping 回执。' } };
          } finally { await guestBridge.close({ connectionId: remote.connectionId, reason: 'read-only diagnosis finished' }); }
        }
      }
      return base;
    },
  };
  function resolveGuest({ sessionId, generation, environmentId }) {
    const binding = environments.resolve({ ownerSession: sessionId, generation, environmentId });
    if (!binding.ok) return binding;
    const id = binding.record.identity;
    if (['private-desktop','native-sidebar'].includes(id.kind) && idlePilot.privateBinding(sessionId, environmentId, generation)) return { ok: true, connectionId: '' };
    const connectionId = id.connectionId;
    const live = connectionId ? guestBridge.status({ connectionId }) : null;
    if (id.kind !== 'windows-session' || !id.wtsConfirmed || !id.parentSession || id.parentSession === id.sessionId ||
        !live?.connectionHealthy || live.sessionId !== id.sessionId) {
      return { ok: false, code: 'ENV_DISCONNECTED', reason: '尚无属于本任务的已核实独立 Windows 会话连接。' };
    }
    return { ok: true, connectionId };
  }
  const taskbarViews = createTaskbarViews({
    spawnView: (title, interactive) => spawnProcess(join(PACKAGE_ROOT, 'native', 'app-viewer', 'build', 'app-viewer.exe'),
      interactive ? [title, '--interactive'] : [title], { shell: false, windowsHide: false, stdio: ['pipe', 'pipe', 'ignore'] }),
    capture: async ({ sessionId, environmentId, manual, signal }) => {
      if (idlePilot.owns(environmentId)) return idlePilot.capture({ sessionId, environmentId, manual, signal });
      const bound = resolveGuest({ sessionId, environmentId, generation: modes.generation(sessionId) });
      if (!bound.ok || guestBridge.status({ connectionId: bound.connectionId }).state !== 'idle') return null;
      const result = await environmentOpsWired.watch({ sessionId, environmentId, connectionId: bound.connectionId });
      return result.ok && result.frame?.dataBase64 ? Buffer.from(result.frame.dataBase64, 'base64') : null;
    },
  });
  const idlePython = join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe');
  const connectorExe = join(PACKAGE_ROOT, 'native', 'child-session-connector', 'build', 'child-session-connector.exe');
  const childProvisioner = createChildSessionProvisioner({
    launch: key => spawnProcess(connectorExe, [String(process.pid), key], {shell:false, windowsHide:true, stdio:['pipe','pipe','ignore']}),
    signalStop: key => new Promise(resolve => {
      const stopper = spawnProcess(connectorExe, ['--stop', key], {shell:false, windowsHide:true, stdio:'ignore'});
      stopper.once('error', () => resolve(false));
      stopper.once('close', code => resolve(code === 0));
    }),
    inspect: () => probeChildSession(undefined, true),
  });
  // Mutual-exclusion lease for the single Windows WTS child desktop (shared between Tier 1 GPU browser and background apps).
  const childSessionLease = (() => {
    let holder = null; // { kind: 'app' | 'browser', sessionId: string }
    const isStale = () => {
      if (!holder) return true;
      if (holder.kind === 'browser') {
        const rec = managedBrowsers.get(holder.sessionId);
        return (!rec || rec.closing || rec.engine !== 'child-gpu') && !holder.opening;
      }
      if (holder.kind === 'app') {
        return !idlePilot?.runtime?.(holder.sessionId)?.verified && !holder.opening;
      }
      return true;
    };
    return {
      current() {
        if (holder && isStale()) holder = null;
        return holder;
      },
      tryAcquire(kind, sessionId, opening = false) {
        if (childSessionReadiness.disabling) return false;
        if (holder && isStale()) holder = null;
        if (holder && (holder.kind !== kind || holder.sessionId !== sessionId)) return false;
        holder = { kind, sessionId, opening };
        return true;
      },
      markReady(kind, sessionId) {
        if (holder && holder.kind === kind && holder.sessionId === sessionId) holder.opening = false;
      },
      release(kind, sessionId) {
        if (holder && holder.kind === kind && (!sessionId || holder.sessionId === sessionId)) holder = null;
      },
    };
  })();
  const appStreamHub = createAppStreamHub({
    resolveSession: key => idlePilot.sidebarSession(key),
    streamerExe,
    logger: ctx.logger,
  });
  const pilotOptions = {
    bridge: guestBridge, exe: guestAgentExe, sessions: appSessions, guestDelivery, viewer: taskbarViews,
    appStream: appStreamHub,
    useSidebar: () => webServerMounted && config?.backgroundAppViewer !== 'external',
    mousePreferences: () => visualPreferences.current.values,
    active: (owner, generation) => isEnabled(owner) && isAppBackground(modes.mode(owner)) &&
      modes.checkDispatch({ sessionId: owner, generation }).ok,
    resolveApp: (name, signal) => resolveWin32App({exe:guestAgentExe,name,signal}),
    policy: (exec, scope, app, info) => {
      const target = {process:info.process, title:info.title, pid:0, ...(app === 'idle' ? {image:idlePython} : info.image ? {image:info.image} : {})};
      return enforceAppPolicy(scope, { target: target.image || target.process }, exec, exec?.signal, { scope, target });
    },
    probe: probeChildSession,
    warmProbe: app => probeChildSession(app, false),
    reportStartup: timings => ctx.logger?.info?.('computer-use: app startup %s', JSON.stringify(timings)),
    onCleanupError: error => ctx.logger?.warn?.('computer-use: child session cleanup failed: %s', String(error)),
    provision: async ({ app, signal, ownerSession }) => {
      if (app === 'idle' && !existsSync(idlePython)) return { ok: false, code: 'ENV_UNSUPPORTED', reason: '缺少 Harness Python 运行时' };
      const leaseOwner = String(ownerSession ?? '');
      if (!childSessionLease.tryAcquire('app', leaseOwner, true)) {
        const lease = childSessionLease.current();
        return {
          ok: false,
          code: 'ENV_BUSY',
          reason: lease?.kind === 'browser'
            ? '后台 GPU 浏览器正在使用子会话桌面；请先关闭后台浏览器再打开后台应用。'
            : '子会话桌面正在被另一个任务占用；请等待其结束或先关闭后再试。',
        };
      }
      try {
        const parent = (await parentFactsNow()).facts;
        if (!parent || parent.locked !== false || parent.sessionEnded !== false || !(parent.hostSessionId > 0)) {
          childSessionLease.release('app', leaseOwner);
          return { ok: false, code: 'ENV_UNSUPPORTED', reason: '用户的 Windows 交互会话尚未就绪' };
        }
        const facts = await childProvisioner.start({ signal });
        if (!facts?.ok) {
          childSessionLease.release('app', leaseOwner);
          return facts;
        }
        const rawClose = facts.close;
        return {
          ...facts,
          async close(opts) {
            try { return await rawClose?.(opts); }
            finally { childSessionLease.release('app', leaseOwner); }
          },
        };
      } catch (error) {
        childSessionLease.release('app', leaseOwner);
        throw error;
      }
    },
  };
  const idlePilot = withPrivateDesktop(createIdleSessions(pilotOptions), {
    root: PACKAGE_ROOT, sessions: appSessions, hub: appStreamHub, active: pilotOptions.active,
    policy: pilotOptions.policy, sidebarEnabled: pilotOptions.useSidebar, resolveApp: pilotOptions.resolveApp,
  });
  function parseEnumeratedSessionIds(evidence) {
    if (!Array.isArray(evidence)) return null;
    const line = evidence.find(item => typeof item === 'string' && item.startsWith('WTSEnumerateSessions('));
    if (!line || /调用失败/.test(line)) return null;
    const ids = [];
    const re = /\bid=(\d+)\s+name="[^"]*"\s+state=(-?\d+)/g;
    let match;
    while ((match = re.exec(line)) !== null) ids.push(Number(match[1]));
    return ids;
  }
  async function probeChildSession(app, force = false) {
      if (app === 'idle' && !existsSync(idlePython)) return { ok: false, reason: '缺少 Harness Python 运行时' };
    if (!force) {
      const live = readConnectedChild();
      if (live !== null) return live;
    }
      const [parentOutcome, read] = await Promise.all([
        parentFactsNow(),
        childSessionProbe.read({ force }),
      ]);
      const parent = parentOutcome.facts;
      const child = read?.report?.childSessions?.activeChildSessionId;
      const enumerated = read?.ok === true ? parseEnumeratedSessionIds(read?.report?.evidence) : null;
      const otherSessionIds = Array.isArray(enumerated) && parent?.hostSessionId > 0
        ? enumerated.filter(id => id > 0 && id < 65536 && id !== parent.hostSessionId)
        : undefined;
      if (!parent || parent.locked !== false || parent.sessionEnded !== false || !(parent.hostSessionId > 0) ||
          !read.ok || !Number.isInteger(child) || child <= 0 || child === parent.hostSessionId) {
        const confirmedNoChild = read?.ok === true && !(Number.isInteger(child) && child > 0);
        return {
          ok: false,
          ...(confirmedNoChild ? {} : { probeFailed: true }),
          ...(otherSessionIds ? { otherSessionIds } : {}),
          reason: read?.report?.childSessions?.error || '没有可核实的活动子会话，或父会话状态不允许操作',
        };
      }
      if (read.report.account?.isInteractive !== true)
        return { ok: false, ...(otherSessionIds ? { otherSessionIds } : {}), reason: '应用后台需要 Harness 运行在用户的 Windows 交互会话中' };
      return { ok: true, child, parent: parent.hostSessionId, ...(otherSessionIds ? { otherSessionIds } : {}) };
  }
  ctx.effect(() => async () => {
    streamWs.dispose();
    browserStreamHub.dispose();
    await appStreamHub.dispose();
    taskbarViews.close();
    await Promise.allSettled([
      idlePilot.stop(),
      ...[...managedBrowsers.keys()].map(key => closeManagedHeadless(key, 'plugin unloaded')),
    ]);
    await childProvisioner.dispose?.().catch(error =>
      ctx.logger?.warn?.('computer-use: child session dispose failed: %s', String(error)));
  }, 'computer-use: taskbar views');
  const environmentOpsWired = {
    ...environmentOps,
    release: input => idlePilot.owns(input.environmentId) ? idlePilot.release(input) : environmentOps.release(input),
    watch: async (input) => {
      if (idlePilot.owns(input.environmentId)) {
        const frame = await idlePilot.watch(input);
        if (!frame?.bytes) return { ok: false, code: 'APP_CAPTURE_FAILED', reason: '未取到任务应用画面' };
        let saved;
        if (input.savePath !== undefined) {
          saved = await saveWorkspaceJpeg({ workspace: input.exec?.agent?.session?.header?.cwd,
            savePath: input.savePath, bytes: frame.bytes, signal: input.exec?.signal });
          if (!saved.ok) return saved;
        }
        const file = saved ? { savedPath: saved.path, bytes: saved.bytes, sha256: saved.sha256 } : {};
        const savedNote = saved ? '截图已保存到工作区。' : '';
        const dir = join(shotRoot, 'guest');
        await mkdir(dir, {recursive:true});
        const path = captureService.nextCapturePath(dir, 'jpeg', input.sessionId);
        await writeFile(path, frame.bytes);
        const admitted = await captureService.admit(ctx, path, 'image/jpeg', frame.app + '.jpg', input.sessionId, {context:callContextOf(input.exec)});
        const manualNote = frame.manual === true ? '当前处于用户人工接管状态，暂未签发坐标 frame_id；用户交回控制后重新 watch 即可操作。' : '';
        return {ok:true, readOnly:!saved, code:frame.app === 'idle' ? 'IDLE_FRAME' : frame.app === 'paint' ? 'GUEST_PAINT_FRAME' : 'GUEST_APP_FRAME',
          reason:[savedNote, manualNote].filter(Boolean).join(' ') || admitted?.note, image:admitted?.image,
          result:{...(frame.id ? { frame_id:frame.id } : {}),...(frame.manual === true ? { manual:true } : {}),width:frame.width,height:frame.height,x:frame.x,y:frame.y,...file}};

      }
      if (input.savePath !== undefined)
        return { ok: false, code: 'APP_FRAME_SAVE_FAILED', reason: '这个后台应用环境不支持将截图保存到工作区。' };
      const received = await guestBridge.request({ connectionId: input.connectionId, method: 'capture',
        params: { format: 'jpeg', quality: 88, maxBytes: 740_000 }, timeoutMs: 3000 });
      if (!received.ok) return received;
      const bound = resolveGuest({ sessionId: input.sessionId, environmentId: input.environmentId,
        generation: modes.generation(input.sessionId) });
      if (!bound.ok || bound.connectionId !== input.connectionId) return { ok: false, code: 'ENV_DISCONNECTED' };
      input = { ...input, frame: received.result };
      return environmentOps.watch(input);
    },
    // 交接是**宿主侧写**（往交付账落文件），所以父桌面锁屏/注销时同样要停：那条路径会碰宿主的盘。
    // 这里只按**父桌面事实**判，不顺手编一份"来宾健康"的证据——`decide()` 需要两边都真，
    // 而交付这一步与来宾连接无关，所以直接看事实更诚实。
    deliver: async (input) => {
      if (idlePilot.owns(input.environmentId)) return idlePilot.deliver(input);
      const parent = await parentFactsNow();
      if (parent.facts !== null) {
        if (parent.facts.locked === true) {
          return { ok: false, code: 'ENV_PARENT_LOCKED_SUSPEND', reason: '父桌面锁屏中：交接会碰宿主的盘，暂停。', actionSent: false };
        }
        if (parent.facts.sessionEnded === true) {
          return { ok: false, code: 'ENV_PARENT_LOGGED_OFF', reason: '父会话已注销：交接无从落地，暂停。', actionSent: false };
        }
      } else {
        // 探针读不到就说读不到：不因为"没看到锁屏"就当没锁屏。
        return { ok: false, code: String(parent.code ?? 'PARENT_PROBE_FAILED'), reason: `父桌面状态未知（${String(parent.reason ?? '')}）：交接暂停。`, actionSent: false };
      }
      return environmentOps.deliver(input);
    },
  };
  /**
   * 后台浏览器的用户接管状态与在途动作取消跟踪：用户点击「接管」时立即中止 agent 的网页动作并交出控制权。
   */
  const activeBrowserActions = new Map();
  const browserManualControl = {
    isManual: (sessionId) => managedBrowsers.get(String(sessionId ?? ''))?.inputOwner === 'manual',
    track: (sessionId, controller) => {
      const key = String(sessionId ?? '');
      let set = activeBrowserActions.get(key);
      if (!set) {
        set = new Set();
        activeBrowserActions.set(key, set);
      }
      set.add(controller);
      const overlay = modes.resolve(key).strictBackground ? trackBackgroundIndicator(key) : null;
      const untrack = () => {
        overlay?.done();
        set.delete(controller);
        if (set.size === 0) activeBrowserActions.delete(key);
        browserStreamHub.notifyTargetSwitch(key);
      };
      untrack.ready = overlay?.ready;
      return untrack;
    },
    abortFor: (sessionId) => {
      const key = String(sessionId ?? '');
      const set = activeBrowserActions.get(key);
      if (!set) return;
      for (const controller of [...set]) {
        try { controller.abort(); } catch { /* ignore */ }
      }
    },
  };
  /**
   * 严格派发许可（附录第 4 条：发送每个有关命令前再检查模式/代次/目标/取消/ref）。
   * `endpointOf` 读的是**本会话**的托管记录：没有自己的端点就不许严格派发。
   */
  const strictDispatch = createStrictDispatch({
    modes,
    endpointOf: (exec) => {
      const record = managedBrowsers.get(String(exec?.agent?.session?.id ?? '')) ?? null;
      return String(record?.endpoint ?? '');
    },
    manualOf: (exec) => browserManualControl.isManual(exec?.agent?.session?.id),
  });
  /**
   * 无头实例关闭的两个真实注入（撤权与 `computer_browser(op=close)` 共用同一份）。
   * `Browser.close` 走 CDP；等退出走既有的 exit waiter。两处若各写一份，迟早有一处忘掉"先查进程"。
   */
  const headlessCloseHooks = {
    sendBrowserClose: async (endpoint, record) => {
      const runtime = await loadBrowserRuntime();
      const version = await runtime.discoverEndpoint(endpoint, { timeoutMs: 2_000 });
      const socketUrl = String(version?.webSocketDebuggerUrl ?? '');
      if (!socketUrl || !record.browserToken || new URL(socketUrl).pathname !== record.browserToken) {
        return { ok: false, reason: '浏览器实例身份已变化，未发送关闭命令。' };
      }
      const connection = new runtime.CdpConnection({ endpoint, connectTimeoutMs: 3_000, defaultTimeoutMs: 3_000 });
      try {
        const connected = await connection.connect();
        if (new URL(connected.webSocketDebuggerUrl).pathname !== record.browserToken)
          return { ok: false, reason: '建立关闭连接时浏览器实例已变化。' };
        const current = cachedHeadlessIdentity(endpoint, record) ?? await attestCdpIdentity(endpoint, { expectedPid: record.pid,
          publishers: Array.isArray(config?.browserTrustedPublishers) ? config.browserTrustedPublishers : undefined });
        if (String(current.creationTime) !== record.processIdentity?.startedAt) return { ok: false, reason: '浏览器进程已更换。' };
        await connection.send('Browser.close', {}, { timeoutMs: 2_000 });
        return { ok: true };
      } finally {
        try { connection.close('closed after Browser.close'); } catch { /* 通道关闭失败不影响关闭结论 */ }
      }
    },
    waitExit: async (child, ms) => createExitWaiter({ timeoutMs: Number(ms) > 0 ? Number(ms) : 5_000 }).waitForExit(child),
  };
  let webServerMounted = false;
  function isProcessAlive(pid) {
    const numeric = Number(pid);
    if (!Number.isInteger(numeric) || numeric <= 0) return false;
    try {
      process.kill(numeric, 0);
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  }
  function defaultProfileRoot() {
    return String(
      config?.browserProfileRoot
      ?? join(process.env.LOCALAPPDATA ?? join(tmpdir(), 'dsh-computer-use'), 'dsh-computer-use', 'browser-profiles'),
    );
  }
  function persistentProfileIdentityFor(browserPath) {
    return 'desktop-' + createHash('sha256')
      .update(homedir().toLowerCase() + '\0' + resolve(String(browserPath)).toLowerCase())
      .digest('hex')
      .slice(0, 24);
  }
  let persistentProfileCache = { key: '', at: 0, value: null };
  function invalidatePersistentProfileCache() { persistentProfileCache = { key: '', at: 0, value: null }; }
  function inspectPersistentProfile(browserPathOverride = '') {
    const cacheKey = `${String(browserPathOverride ?? '')}|${String(config?.browserExecutable ?? '')}|${String(config?.browserProfileRoot ?? '')}`;
    if (persistentProfileCache.value !== null && persistentProfileCache.key === cacheKey && Date.now() - persistentProfileCache.at < 5000) {
      return persistentProfileCache.value;
    }
    const resolved = browserPathOverride
      ? { path: browserPathOverride }
      : resolveBrowserExecutable({ requested: String(config?.browserExecutable ?? '') });
    if (!resolved?.path) {
      const empty = { exists: false, hasCookies: false, updatedAt: null, dir: '' };
      persistentProfileCache = { key: cacheKey, at: Date.now(), value: empty };
      return empty;
    }
    const root = resolve(defaultProfileRoot());
    const identity = persistentProfileIdentityFor(resolved.path);
    const dir = resolve(root, 'strict', 'persistent', identity);
    const exists = existsSync(dir);
    if (!exists) {
      const missing = { exists: false, hasCookies: false, updatedAt: null, dir };
      persistentProfileCache = { key: cacheKey, at: Date.now(), value: missing };
      return missing;
    }
    let hasCookies = false;
    let updatedAt = null;
    for (const rel of [join('Default', 'Network', 'Cookies'), join('Default', 'Cookies')]) {
      const cookiePath = join(dir, rel);
      try {
        const st = lstatSync(cookiePath);
        if (st.isFile() && st.size > 0) {
          hasCookies = true;
          updatedAt = Math.round(st.mtimeMs);
          break;
        }
      } catch { /* ignore */ }
    }
    const result = { exists: true, hasCookies, updatedAt, dir };
    persistentProfileCache = { key: cacheKey, at: Date.now(), value: result };
    return result;
  }
  function resolveHeadlessStreamSession(rawSessionId) {
    const key = sessionKey(rawSessionId);
    if (!key) return null;
    const record = managedBrowsers.get(key);
    if (!record?.headless || record.closing || !isEnabled(key) ||
        !modes.checkDispatch({ sessionId: key, generation: record.generation }).ok) return null;
    const entry = browserSessions.get(key + '|' + record.endpoint);
    const targetId = entry?.session.boundTargetId;
    if (!targetId || entry.connection.connected !== true || (record.pid > 0 && entry.identity.pid !== record.pid) ||
        entry.connection.generation !== entry.admittedGeneration) return null;
    return { entry, record, targetId, browserControl: record.browserControl };
  }
  function summarizeBackgroundBrowser(rawSessionId) {
    const key = sessionKey(rawSessionId);
    const record = key ? managedBrowsers.get(key) : null;
    const persistentProfile = inspectPersistentProfile();
    if (!record?.headless || record.closing || !isEnabled(key)) {
      return { active: false, persistentProfile };
    }
    const persistent = record.persistent === true;
    return {
      active: true,
      instanceId: String(record.instanceId ?? ''),
      manual: record.inputOwner === 'manual',
      profileMode: persistent ? 'persistent' : 'temporary',
      persistent,
      profileDir: String(record.profileDir ?? ''),
      persistentProfile,
      viewer: record.viewerMode || (webServerMounted && config?.backgroundBrowserViewer !== 'external' ? 'sidebar' : 'external'),
    };
  }
  async function clearBackgroundBrowserCookies(rawSessionId) {
    const key = sessionKey(rawSessionId);
    if (!key) return { ok: false, error: '缺少会话标识' };
    const active = resolveHeadlessStreamSession(key);
    if (active) {
      const { entry, record, targetId } = active;
      try {
        const cdpSid = await entry.session.prepare(targetId, ['Network', 'Page'], { timeoutMs: 2500 });
        await entry.connection.send('Network.clearBrowserCookies', {}, { sessionId: cdpSid, timeoutMs: 3000 });
        const origins = new Set();
        let activeOrigin = '';
        try {
          const tabs = await entry.session.tabs({ timeoutMs: 1500 });
          for (const tab of tabs) {
            try {
              const parsed = new URL(String(tab?.url ?? ''));
              if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                origins.add(parsed.origin);
                if (String(tab?.id ?? '') === String(targetId)) activeOrigin = parsed.origin;
              }
            } catch { /* ignore non-http URLs */ }
          }
        } catch { /* ignore */ }
        for (const origin of origins) {
          await entry.connection.send('Storage.clearDataForOrigin', {
            origin,
            storageTypes: 'cookies,local_storage,session_storage,indexeddb,cache_storage',
          }, { sessionId: cdpSid, timeoutMs: 2500 }).catch(() => {});
        }
        entry.session.invalidateTarget?.(targetId, '用户清除了后台浏览器的 Cookie 与站点数据，请重新观察页面。');
        entry.session.axBaselines?.clear?.();
        if (activeOrigin && record.inputOwner === 'manual') {
          await entry.connection.send('Page.reload', { ignoreCache: true }, { sessionId: cdpSid, timeoutMs: 2500 }).catch(() => {});
        }
        invalidatePersistentProfileCache();
        return {
          ok: true,
          scope: 'active',
          message: record.inputOwner === 'manual'
            ? '已清除当前浏览器的 Cookie 与站点登录态并刷新页面'
            : '已清除当前浏览器的 Cookie 与站点登录态',
        };
      } catch (error) {
        return { ok: false, error: `清除 Cookie 失败：${String(error?.message ?? error)}` };
      }
    }
    const info = inspectPersistentProfile();
    if (!info.dir || !info.exists) {
      return { ok: true, scope: 'profile', message: '持久资料目录中暂无已保存的 Cookie' };
    }
    const snap = headless.snapshot();
    const inUse = (snap?.instances ?? []).some((inst) => inst.state !== 'closed' && resolve(String(inst.profileDir ?? '')) === resolve(info.dir));
    if (inUse) {
      return { ok: false, error: '另一会话正在使用持久浏览器，请先关闭后再清空已存 Cookie' };
    }
    const expectedPrefix = resolve(defaultProfileRoot(), 'strict', 'persistent').toLowerCase();
    const targetLower = resolve(info.dir).toLowerCase();
    if (!targetLower.startsWith(expectedPrefix + '\\') && !targetLower.startsWith(expectedPrefix + '/')) {
      return { ok: false, error: '持久资料路径校验未通过，未执行删除' };
    }
    try {
      rmSync(info.dir, { recursive: true, force: true });
      invalidatePersistentProfileCache();
      return { ok: true, scope: 'profile', message: '已清空已保存的持久 Cookie 与站点资料' };
    } catch (error) {
      return { ok: false, error: `清空持久资料目录失败：${String(error?.message ?? error)}` };
    }
  }
  const browserStreamHub = createBrowserStreamHub({
    resolveSession: resolveHeadlessStreamSession,
    summarizeSession: summarizeBackgroundBrowser,
    closeBrowser: async (sid, options = {}) => {
      const key = sessionKey(sid);
      const record = key ? managedBrowsers.get(key) : null;
      if (!record?.headless) {
        if (key) browserStreamHub.notifyLifecycle(key);
        return { ok: true, alreadyClosed: true };
      }
      if (record.taskId && record.taskId !== 'task' && lifecycle.activeFor(key).length > 0) {
        closedBrowserTasks.set(key, record.taskId);
      }
      const outcome = await closeManagedHeadless(key, 'browser viewer closed by user', record, { force: options?.force === true });
      if (!outcome.closed) {
        ctx.logger?.warn?.('computer-use: browser viewer cleanup failed: %s', outcome.note || outcome.code);
        return {
          ok: false,
          code: String(outcome.code ?? 'HEADLESS_CLOSE_UNKNOWN'),
          forceAllowed: true,
          error: outcome.note || '后台浏览器未能确认关闭，请再次点击「确认强制关闭」重试。',
        };
      }
      return { ok: true, closed: true, forced: options?.force === true };
    },
    clearCookies: clearBackgroundBrowserCookies,
    streamerExe,
    logger: ctx.logger,
  });
  const streamWs = createStreamWsServer({
    logger: ctx.logger,
    onConnect: (channel, sessionId, wsClient, viewport) => {
      if (channel === 'app') return appStreamHub.attachWsClient(sessionId, wsClient, viewport);
      if (channel === 'browser') return browserStreamHub.attachWsClient(sessionId, wsClient, viewport);
      return false;
    },
    onControl: (channel, sessionId, msg) => {
      if (channel === 'app') return appStreamHub.handleControl(sessionId, msg);
      if (channel === 'browser') return browserStreamHub.handleControl(sessionId, msg);
    },
    onInput: (channel, sessionId, msg) => {
      if (channel === 'app') return appStreamHub.handleControl(sessionId, msg);
      if (channel === 'browser') return browserStreamHub.handleControl(sessionId, msg);
    },
  });
  function quoteWinArg(value) {
    const str = String(value ?? '');
    if (str === '' || /[\s"&()^<>|]/.test(str)) {
      return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    }
    return str;
  }
  async function tryLaunchChildGpuBrowser({ key, launchGeneration, resolved, startArgs, budget, signal }) {
    if (process.platform !== 'win32' || config?.backgroundBrowserEngine === 'headless' || !existsSync(streamerExe) ||
        (await childSessionReadiness.read()).status !== 'ready') {
      return null;
    }
    if (!childSessionLease.tryAcquire('browser', key, true)) {
      return null;
    }
    let specFile = '';
    let childPid = 0;
    let closeChildSession = null;
    const abortCleanup = async () => {
      if (specFile) { try { rmSync(specFile, { force: true }); } catch { /* ignore */ } specFile = ''; }
      if (childPid > 0) { try { process.kill(childPid); } catch { /* ignore */ } childPid = 0; }
      const closer = closeChildSession;
      closeChildSession = null;
      if (closer) { try { await closer(); } catch { /* ignore */ } }
      childSessionLease.release('browser', key);
    };
    try {
      const plan = planStrictHeadlessLaunch({
        sessionId: key,
        generation: launchGeneration,
        profileMode: startArgs.profileMode,
        profileRoot: startArgs.profileRoot,
        browserPath: startArgs.browserPath,
        profileIdentity: startArgs.profileIdentity,
        extraArgs: startArgs.extraArgs,
        visible: startArgs.window?.visible === true,
        activeProfiles: [...managedBrowsers.values()].filter(r => !r.closing).map(r => r.profileDir),
      });
      if (plan.ok !== true) {
        await abortCleanup();
        return null;
      }
      const parent = (await parentFactsNow()).facts;
      if (!parent || parent.locked !== false || parent.sessionEnded !== false || !(parent.hostSessionId > 0)) {
        await abortCleanup();
        return null;
      }
      // The optional GPU backend already has an unattended headless fallback.
      const facts = await childProvisioner.start({ signal, allowSignIn: false });
      if (!facts?.ok || !(facts.child > 0)) {
        await abortCleanup();
        return null;
      }
      closeChildSession = typeof facts.close === 'function' ? facts.close : null;
      ensureProfileDir(plan.profileDir);
      const portFile = join(plan.profileDir, 'DevToolsActivePort');
      let previousBrowserPath = '';
      try {
        const prev = readFileSync(portFile, 'utf8').split(/\r?\n/);
        previousBrowserPath = String(prev[1] ?? '').trim();
        rmSync(portFile, { force: true });
      } catch { /* ignore */ }

      const gpuArgs = [
        ...plan.argv.filter(a => !a.startsWith('--headless')),
        '--start-maximized',
        '--window-position=0,0',
        'about:blank',
      ];
      specFile = join(tmpdir(), `dsh-gpu-browser-${randomUUID()}.json`);
      await writeFile(specFile, JSON.stringify({
        executable: resolved.path,
        arguments: gpuArgs.map(quoteWinArg).join(' '),
      }), 'utf8');

      const launched = await new Promise((resolveSpawn) => {
        const p = spawnProcess(streamerExe, ['--launch-in-child', String(facts.child), String(process.pid), specFile], {
          shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let done = false;
        const finish = (ok) => { if (!done) { done = true; resolveSpawn(ok); } };
        const t = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } finish(false); }, 5000);
        t.unref?.();
        p.once('error', () => { clearTimeout(t); finish(false); });
        p.once('close', (code) => { clearTimeout(t); finish(code === 0); });
      });
      try { rmSync(specFile, { force: true }); } catch { /* ignore */ }
      specFile = '';
      if (!launched) {
        await abortCleanup();
        return null;
      }

      const ep = await readManagedEndpoint({
        profileDir: plan.profileDir,
        timeoutMs: Math.min(budget, 6500),
        pollMs: 80,
        previousBrowserPath,
      });
      if (!ep?.endpoint || !ep.browserPath) {
        await abortCleanup();
        return null;
      }
      const runtime = await loadBrowserRuntime();
      const version = await runtime.discoverEndpoint(ep.endpoint, { timeoutMs: 2500 });
      const wsUrl = String(version?.webSocketDebuggerUrl ?? '');
      if (!wsUrl) {
        await abortCleanup();
        return null;
      }
      const browserToken = new URL(wsUrl).pathname;
      const attested = await attestCdpIdentity(ep.endpoint, {
        publishers: Array.isArray(config?.browserTrustedPublishers) ? config.browserTrustedPublishers : undefined,
      }).catch(() => null);
      childPid = Number(attested?.pid ?? 0);
      const listRes = await fetch(`${ep.endpoint}/json/list`, { signal: AbortSignal.timeout(2500) });
      const pages = listRes.ok ? await listRes.json().catch(() => []) : [];
      const firstPage = Array.isArray(pages) ? pages.find(p => p?.type === 'page' && p?.id) ?? null : null;
      if (!firstPage) {
        await abortCleanup();
        return null;
      }
      const handoffClose = closeChildSession;
      closeChildSession = null;
      ctx.logger?.info?.('computer-use: Tier 1 child-session GPU browser ready (session=%d pid=%d endpoint=%s)', facts.child, childPid, ep.endpoint);
      return {
        instanceId: `gpu-${randomUUID().slice(0, 8)}`,
        endpoint: ep.endpoint,
        port: ep.port,
        profileDir: plan.profileDir,
        profileMode: plan.profileMode,
        persistent: plan.profileMode === 'persistent',
        pid: childPid,
        startedAt: attested?.creationTime ? String(attested.creationTime) : undefined,
        browserToken,
        childSessionId: facts.child,
        closeChildSession: handoffClose,
        engine: 'child-gpu',
        page: { id: String(firstPage.id), url: String(firstPage.url ?? ''), title: String(firstPage.title ?? '') },
      };
    } catch (error) {
      await abortCleanup();
      ctx.logger?.debug?.('computer-use: Tier 1 child-session GPU browser unavailable, falling back to headless: %s', String(error?.message ?? error));
      return null;
    }
  }
  async function closeManagedHeadless(key, reason, expected = managedBrowsers.get(key), { force = false } = {}) {
    if (!expected?.headless || managedBrowsers.get(key) !== expected)
      return { attempted:false, closed:false, code:'NOT_HEADLESS' };
    if (expected.closePromise) return expected.closePromise;
    expected.closing = true;
    expected.inputOwner = 'agent';
    browserManualControl.abortFor(key);
    try { expected.browserControl?.dispose?.(); } catch { /* ignore */ }
    expected.browserControl = null;
    if (expected.viewerId) taskbarViews.close(key, expected.viewerId);
    browserStreamHub.notifyLifecycle(key);
    disposeBrowserSessionsFor(key, true);
    const job = (async () => {
      let outcome;
      if (expected.engine === 'child-gpu') {
        let closedOk = false;
        try {
          if (expected.endpoint) {
            const runtime = await loadBrowserRuntime();
            const conn = new runtime.CdpConnection({ endpoint: expected.endpoint, connectTimeoutMs: 2500, defaultTimeoutMs: 2500 });
            try {
              const info = await conn.connect();
              if (!expected.browserToken || new URL(info.webSocketDebuggerUrl).pathname === expected.browserToken) {
                await conn.send('Browser.close', {}, { timeoutMs: 2000 });
                closedOk = true;
              }
            } finally {
              try { conn.close('child-gpu close'); } catch { /* ignore */ }
            }
          }
        } catch { /* fallback to pid check */ }
        const deadline = Date.now() + 2500;
        while (expected.pid > 0 && isProcessAlive(expected.pid) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 100));
        }
        if (expected.pid > 0 && isProcessAlive(expected.pid) && (force === true || closedOk)) {
          try { process.kill(expected.pid); } catch { /* ignore */ }
        }
        const stillAlive = expected.pid > 0 && isProcessAlive(expected.pid);
        const closed = !stillAlive || closedOk;
        let tempRemoved = false;
        if (closed) {
          if (managedBrowsers.get(key) === expected) managedBrowsers.delete(key);
          const closer = expected.closeChildSession;
          expected.closeChildSession = null;
          try { await closer?.(); } catch (error) {
            ctx.logger?.warn?.('computer-use: child-gpu session cleanup failed: %s', String(error?.message ?? error));
          } finally {
            childSessionLease.release('browser', key);
          }
          if (!expected.persistent && expected.profileDir) {
            try { rmSync(expected.profileDir, { recursive: true, force: true }); tempRemoved = true; } catch { /* ignore */ }
          }
        }
        outcome = {
          attempted: true,
          closed,
          code: closed ? 'CHILD_GPU_CLOSED' : 'CHILD_GPU_CLOSE_PENDING',
          instanceId: expected.instanceId,
          tempRemoved,
          keepRecord: !closed,
        };
      } else {
        outcome = await closeHeadlessForSession({
          records: managedBrowsers,
          headless,
          sessionId: key,
          instanceId: expected.instanceId,
          reason,
          force: force === true,
          ...headlessCloseHooks,
        });
      }
      if (outcome.closed) {
        if (headlessIdentities.get(expected.pid)?.createdAt === expected.startedAt) headlessIdentities.delete(expected.pid);
      } else if (managedBrowsers.get(key) === expected) {
        expected.closing = false;
        expected.closePromise = null;
      }
      browserStreamHub.notifyLifecycle(key);
      return outcome;
    })();
    expected.closePromise = job;
    return job;
  }
  function openHeadlessViewer(key, record) {
    record.viewerId = 'browser:' + record.instanceId;
    record.inputOwner = 'agent';
    const currentTarget = () => {
      if (record.closing || managedBrowsers.get(key) !== record || !isEnabled(key) ||
          !modes.checkDispatch({ sessionId: key, generation: record.generation }).ok) return null;
      const entry = browserSessions.get(key + '|' + record.endpoint);
      const targetId = entry?.session.boundTargetId;
      if (!targetId || entry.connection.connected !== true || entry.identity.pid !== record.pid ||
          entry.connection.generation !== entry.admittedGeneration) return null;
      return { entry, record, targetId };
    };
    const browserControl = createBackgroundBrowserControl({
      current: currentTarget,
      onTakeover: () => {
        record.inputOwner = 'manual';
        browserManualControl.abortFor(key);
        browserStreamHub.notifyLifecycle(key);
      },
      onReturn: () => {
        record.inputOwner = 'agent';
        browserStreamHub.notifyLifecycle(key);
      },
      onTargetSwitch: () => {
        taskbarViews.refresh(record.viewerId);
        browserStreamHub.notifyTargetSwitch(key);
      },
    });
    record.browserControl = browserControl;
    // Prefer DSH's built-in right sidebar tab backed by on-demand CDP Page.startScreencast over
    // WebSocket (zero WinForms GDI+ overhead, 0% idle CPU when closed/hidden, native IME/GPU canvas).
    if (webServerMounted && config?.backgroundBrowserViewer !== 'external') {
      record.viewerMode = 'sidebar';
      browserStreamHub.notifyLifecycle(key);
      return true;
    }
    record.viewerMode = 'external';
    return taskbarViews.open({
      sessionId: key,
      environmentId: record.viewerId,
      title: '后台浏览器',
      control: event => browserControl.handle(event),
      captureFrame: (signal, meta) => readBackgroundFrame({
        signal,
        current: currentTarget,
        manual: meta?.manual === true,
        lastInputAt: meta?.lastInputAt ?? 0,
        onViewport: vp => browserControl.noteViewport(vp),
      }),
      onUserClose: async () => {
        if (managedBrowsers.get(key) !== record) return;
        if (record.taskId && record.taskId !== 'task' && lifecycle.activeFor(key).length > 0) {
          closedBrowserTasks.set(key, record.taskId);
        }
        const outcome = await closeManagedHeadless(key, 'browser viewer closed by user', record);
        if (!outcome.closed) ctx.logger?.warn?.('computer-use: browser viewer cleanup failed: %s', outcome.note || outcome.code);
      },
    });
  }
  // 宿主重启之后：本任务留下的临时 profile 回收掉，persistent 保留，身份不明的记录留待人工。
  // 放在延迟启动工作里，启动路径上不多读一次盘。`recycle()` 是同步的：只记回收结果，不返回 Promise。
  deferStartupWork(() => {
    try {
      headless.recycle();
    } catch {
      // 回收失败不该影响插件启动：留着记录，等下一次 recycle 或人工处理。
    }
  });
  ctx.effect(() => deferStartupWork(() => childSessionReadiness.read(), 0), 'computer-use: application background readiness');
  async function identifyManagedBrowser(plan, profileEndpoint, signal) {
    if (!profileEndpoint?.endpoint || !BROWSER_CAPABLE) return null;
    const { discoverEndpoint } = await loadBrowserRuntime();
    const version = await discoverEndpoint(profileEndpoint.endpoint, { timeoutMs: 600 }).catch(() => null);
    if (!version || new URL(version.webSocketDebuggerUrl).pathname !== profileEndpoint.browserPath) return null;
    const identity = await attestCdpIdentity(profileEndpoint.endpoint, {
      signal,
      publishers: Array.isArray(config.browserTrustedPublishers) ? config.browserTrustedPublishers : undefined,
    });
    if (isAbsolute(plan.executable) && resolve(identity.image).toLowerCase() !== resolve(plan.executable).toLowerCase()) {
      throw new Error('[BROWSER_PROFILE_IN_USE] the managed profile is in use by a different browser executable.');
    }
    return identity;
  }
  function managedBrowserFor(key) {
    const record = managedBrowsers.get(key);
    if (record?.persistent && !record.headless && record.pid > 0) {
      try { process.kill(record.pid, 0); }
      catch (error) {
        if (error?.code === 'ESRCH') {
          managedBrowsers.delete(key);
          if (record.hidden?.hwnd) browserWindowStore.remove(record.hidden.hwnd);
          return null;
        }
      }
    }
    return record ?? null;
  }
  /**
   * 方案 P2-5 的启动恢复检查：把"我隐藏过哪个窗口"落盘。进程在内存里记着就够用，宿主可能重启，
   * 重启后没人知道那个被最小化的窗口是谁藏的——用户只会看到一个消失的窗口。
   */
  const browserWindowStore = createBrowserWindowStore({ file: join(shotRoot, 'browser-windows.json') });
  let lastWindowRestore = null;

  /**
   * Restore the windows a previous run hid. Runs once, deferred, and only when the record is not
   * empty; it never scans and never touches a handle it did not record.
   */
  async function runWindowRestorePass() {
    const records = browserWindowStore.list();
    if (records.length === 0) {
      lastWindowRestore = { checkedAt: Date.now(), restored: [], gone: [], failed: [], pending: 0, note: 'no hidden browser window was recorded' };
      return lastWindowRestore;
    }
    const outcome = await restoreRecorded({
      records,
      listWindows: async () => {
        const instance = await ensureReadBackend();
        return await instance.request('windows', { includeMinimized: true }, { timeoutMs: 8_000 });
      },
      uiact: async (action, hwnd) => {
        const instance = await ensureBackend();
        await assertWorkerContract(instance);
        return await instance.request('uiact', { action, hwnd, controlType: 'Window' }, { timeoutMs: Math.max(actionTimeoutMs, 20_000) });
      },
    });
    for (const entry of outcome.restored) browserWindowStore.remove(entry.hwnd);
    // A window that is gone, or whose handle now belongs to another process, will never come back
    // through this record: forgetting it is what keeps the next start from retrying forever.
    for (const entry of outcome.gone) browserWindowStore.remove(entry.hwnd);
    lastWindowRestore = { ...outcome, pending: browserWindowStore.list().length };
    if (outcome.restored.length > 0) {
      ctx.logger?.info?.('computer-use: restored %d browser window(s) hidden by an earlier run', outcome.restored.length);
    }
    if (outcome.failed.length > 0) {
      ctx.logger?.warn?.('computer-use: %d hidden browser window(s) could not be restored: %s', outcome.failed.length, outcome.failed.map((entry) => `hwnd ${entry.hwnd}: ${entry.reason}`).join('; '));
    }
    return lastWindowRestore;
  }

  if (SUPPORTED && config?.restoreHiddenBrowserWindows !== false) {
    const restoreTimer = setTimeout(() => { void runWindowRestorePass().catch(() => {}); }, 1500);
    if (typeof restoreTimer.unref === 'function') restoreTimer.unref();
    ctx.effect?.(() => () => clearTimeout(restoreTimer), 'computer-use: restore hidden browser windows');
  }

  /**
   * The window control the browser action layer calls for `window`（方案 P2-5）.
   *
   * The ownership decision lives here, not in the action layer: this is the half that knows which
   * browser the plugin launched and with which pid, so "is this window ours to hide" has one
   * answer. The desktop side is reached through the same `call()` every other write uses, which
   * means policy, lease, turn gate and the audit trail apply to it unchanged.
   *
   * @param exec - the tool execution.
   * @param request - `{ op, hwnd, allowForeign }`.
   */
  async function browserWindowOp(exec, request = {}) {
    const key = String(exec?.agent?.session?.id ?? '');
    // 方案「首版工具范围」：`browser_actions(window)` 会直接回调到这里，所以在回调前复核模式——
    // 最小化/还原观察窗口是**主桌面**上的窗口操作，不能因为"这是个网页工具"就放过。
    if (String(request.op ?? '') !== 'map' && String(request.op ?? '') !== 'state') {
      const foreground = await enforceForegroundGate({ name: 'browser_actions' }, { op: 'window', window: request.hwnd }, exec, 'write');
      const decision = foreground ?? null;
      const result = await browserWindowOpGuarded(exec, request);
      return decision === null ? result : markForegroundReceipt(result, decision);
    }
    return browserWindowOpGuarded(exec, request);
  }

  /**
   * 真正执行窗口动作的部分（闸门已在上面的包装里判过）。
   * @param exec - the tool execution.
   * @param request - `{ op, hwnd, allowForeign, bounds, cdpWindowId }`.
   * @returns 窗口控制的回执。
   */
  async function browserWindowOpGuarded(exec, request = {}) {
    const key = String(exec?.agent?.session?.id ?? '');
    const control = createBrowserWindowControl({
      managed: () => managedBrowsers.get(key) ?? null,
      listWindows: () => call(exec, 'windows', { includeMinimized: true }, { timeoutMs: 8_000 }),
      uiact: (action, hwnd) => call(exec, 'uiact', { action, hwnd, controlType: 'Window' }, { timeoutMs: Math.max(actionTimeoutMs, 20_000) }),
    });
    if (request.op === 'map') {
      // 方案 P2-5：CDP 说这个 target 在哪块矩形里，桌面窗口表说哪块矩形是哪个句柄——在这里对上。
      const record = managedBrowsers.get(key) ?? null;
      if (record === null) return { status: 'not_managed', verified: false, note: 'no managed browser in this session, so there is no process to map a window to' };
      const listing = await call(exec, 'windows', {}, { timeoutMs: 8_000 });
      const matched = matchWindowToBounds({ rows: Array.isArray(listing?.windows) ? listing.windows : [], pid: Number(record.pid ?? 0), bounds: request.bounds });
      if (matched.row === null) {
        return { status: 'not_found', verified: false, cdpWindowId: Number(request.cdpWindowId ?? 0), note: 'the browser reported a window, but no desktop window of its process matches that rectangle; the window may be hidden or still being created' };
      }
      if (Number(request.cdpWindowId ?? 0) > 0) managedBrowsers.get(key).cdpWindowId = Number(request.cdpWindowId);
      return {
        status: 'ok',
        verified: true,
        hwnd: Number(matched.row.hwnd ?? 0),
        title: String(matched.row.title ?? ''),
        pid: Number(matched.row.pid ?? 0),
        cdpWindowId: Number(request.cdpWindowId ?? 0),
        matchedBy: matched.matchedBy,
        note: matched.matchedBy === 'rectangle'
          ? 'the handle shares the rectangle the browser reported for this target'
          : 'this process has one window, so it is the one the target is in',
      };
    }
    const result = await control.run(request.op, { hwnd: request.hwnd, allowForeign: request.allowForeign === true });
    // 落盘的时机与内存记账一致：只有真正隐藏成功才记，恢复成功/窗口已消失才忘。
    if (request.op === 'minimize' && result?.hidden === true) {
      browserWindowStore.add({ pid: Number(result.managedPid ?? 0), hwnd: Number(result.hwnd ?? 0), title: String(result.title ?? '') });
    } else if (request.op === 'restore' && Number(result?.hwnd) > 0) {
      browserWindowStore.remove(Number(result.hwnd));
    }
    return result;
  }

  /** Read the port a browser wrote into its profile directory, briefly cached. */
  function endpointFromProfileDir(profileDir) {
    const cached = endpointFromPortFile;
    if (cached !== null && cached.profileDir === profileDir && Date.now() - cached.at < 2000) return cached.endpoint;
    try {
      const lines = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
      const port = Number.parseInt(String(lines[0] ?? '').trim(), 10);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new Error('the port line is not a port');
      const endpoint = `http://127.0.0.1:${port}`;
      endpointFromPortFile = { endpoint, profileDir, at: Date.now() };
      return endpoint;
    } catch {
      endpointFromPortFile = null;
      return null;
    }
  }

  /** The last endpoint read out of a profile's `DevToolsActivePort`, with when it was read. */
  let endpointFromPortFile = null;


  /**
   * The page's own pixels, through the attachment pipeline（方案 P2-1）.
   *
   * Three things this is careful about, because each one has caused a wrong click somewhere:
   * the image is admitted through the same store as every other image (so the model sees what the
   * host actually delivered); the reply says `coordinateSpace: 'css'` (a CSS pixel is not a
   * desktop pixel); and an unknown `devicePixelRatio` stays unknown instead of being assumed 1.
   *
   * @param exec - the tool execution (owner session for the attachment).
   * @param session - the BrowserSession.
   * @param targetId - which page.
   * @param args - `{ format, quality, timeout_ms, signal }`.
   * @returns `{ value, image }`.
   */
  async function captureBrowserScreenshot(exec, session, targetId, args = {}) {
    const format = args.format === 'jpeg' ? 'jpeg' : 'png';
    const captured = await session.captureScreenshot({
      targetId,
      format,
      quality: args.quality,
      timeoutMs: Number.isFinite(Number(args.timeout_ms)) ? Number(args.timeout_ms) : undefined,
      signal: args.signal,
    });
    const buffer = Buffer.from(captured.base64, 'base64');
    const dir = join(shotRoot, 'browser');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `browser-${randomBytes(6).toString('hex')}.${format === 'jpeg' ? 'jpg' : 'png'}`);
    await writeFile(path, buffer);
    const mediaType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const admitted = await captureService.admit(ctx, path, mediaType, `browser.${format === 'jpeg' ? 'jpg' : 'png'}`, exec?.agent?.session?.id, { context: callContextOf(exec) });
    const viewport = captured.metrics?.cssLayoutViewport ?? {};
    const content = captured.metrics?.cssContentSize ?? {};
    const scale = Number(captured.deviceScaleFactor);
    const value = {
      mediaType,
      bytes: buffer.byteLength,
      width: Number(viewport.clientWidth ?? 0),
      height: Number(viewport.clientHeight ?? 0),
      contentWidth: Number(content.width ?? 0),
      contentHeight: Number(content.height ?? 0),
      coordinateSpace: 'css',
      ...(Number.isFinite(scale) && scale > 0 ? { deviceScaleFactor: scale } : {}),
      documentGeneration: String(captured.documentGeneration ?? ''),
    };
    return { value, image: admitted?.image };
  }


  /** Per-session browser state; one connection per session, torn down with the session. */
  const browserSessions = new Map();
  /**
   * 事件游标（方案 P2-2）：有界环形缓冲，按连接代次隔离。动作之后可以用 `events_since` 只读新增
   * 事件（导航、对话框、控制台、异常），不必为了解发生了什么再取一次整棵状态树。
   */
  const browserEvents = createBrowserEvents({});
  /**
   * 正在建立中的连接（方案 v2.1 §4.2）：`key -> { promise, cancel, waiters }`。
   *
   * 只为了防一件事——**并发首次读取**。两个模型调用同时要读同一个标签页时，旧实现会各自走一遍
   * `attestCdpIdentity`（起一个 helper 进程、读浏览器 EXE、算 SHA-256、验签名）并各开一条 WebSocket，
   * 结果是一条连接被另一条覆盖、先建的那条成了游离资源。这里保留一个共享 Promise：后来者等它，不
   * 再各建一次。
   *
   * 取消语义按 §4.2 写：**单个等待者取消只停止它自己的等待**，共享建连继续；会话停止/撤销才取消
   * 共享建连（`disposeBrowserSessionsFor` 调 `cancel`）。即使所有等待者都取消了，建成的连接仍会归入
   * `browserSessions`，由会话清理收走——不留游离连接。
   */
  const browserConnects = new Map();

  /** 取消用的错误：与既有取消语义一致（`ABORTED` + 未投递）。 */
  function browserCancelled(message = 'the call was cancelled while the browser connection was being established') {
    const error = new Error(message);
    error.code = 'ABORTED';
    error.delivery = 'not_sent';
    error.actionSent = false;
    return error;
  }

  /**
   * 等一个共享 Promise，但只用自己的取消信号退出。
   * @param promise - 共享建连的 Promise。
   * @param signal - 这次调用的取消信号（可为空）。
   * @returns Promise 的结果，或在不属于自己失败时照原样抛出。
   */
  function waitAbortable(promise, signal) {
    if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') return promise;
    if (signal.aborted === true) return Promise.reject(browserCancelled());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(browserCancelled());
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => { signal.removeEventListener?.('abort', onAbort); resolve(value); },
        (error) => { signal.removeEventListener?.('abort', onAbort); reject(error); },
      );
    });
  }

  /**
   * 信任策略的签名：发布者名单变了，上一份已核实的身份就不再代表当前策略。
   * @returns 一份可以按等值比较的字符串。
   */
  function browserTrustSignature() {
    const publishers = Array.isArray(config.browserTrustedPublishers) ? config.browserTrustedPublishers : null;
    return JSON.stringify(publishers);
  }

  /**
   * The browser session for a tool call, connecting on first use.
   *
   * 方案 v2.1 §4.2 的改法与它的边界：
   *   1. **新建**连接仍然走连接前 + 连接后的两次身份验证；
   *   2. 会话、endpoint、连接对象都还在且仍 `connected`、托管浏览器 pid 没变、信任策略没变时，
   *      复用这条连接**建立时**已核实的 identity —— 不再每次调用起一个 helper 去重算浏览器 EXE 的
   *      摘要与签名；
   *   3. 每次调用仍然做**授权与策略判断**（`enforceAppPolicy`）：连接复用不是复用授权；
   *   4. 断线、托管浏览器换进程、endpoint/信任策略改变 → 清掉旧项，下一次重验；
   *   5. 正在建连时只保留一个共享 Promise（见 {@link browserConnects}）。
   *
   * 每个等待者分别检查取消和调用策略；某个调用被取消或拒绝，不关闭其他调用正在复用的连接。
   * 会话停止才取消共享建连任务，禁止晚到的结果重新写回缓存。断线或连接代次改变后不可复用，
   * 下一次调用重新建立连接；这里不重放动作，写入结果未知时仍由上层按 `actionSent` 禁止重放。
   *
   * @param sessionKey - the session id.
   * @param endpoint - the configured endpoint.
   * @param exec - the tool execution (for policy and cancellation).
   * @param scope - 'read' or 'write', for the app policy.
   * @returns the BrowserSession.
   */
  async function browserSessionFor(sessionKey, endpoint, exec, scope = 'read') {
    const { CdpConnection, BrowserSession } = await loadBrowserRuntime();
    const managed = managedBrowsers.get(String(sessionKey));
    if (managed?.headless && (managed.closing || managed.endpoint !== endpoint))
      throw Object.assign(new Error('[HEADLESS_UNAVAILABLE] 当前的后台浏览器连接已失效。'), {code:'HEADLESS_UNAVAILABLE', delivery:'not_sent'});
    const key = sessionKey + '|' + endpoint;
    const managedPidNow = () => {
      const managed = managedBrowsers.get(String(sessionKey));
      return managed?.endpoint === endpoint ? Number(managed.pid) : 0;
    };
    const managedPid = managedPidNow();
    const trust = browserTrustSignature();
    const publishers = Array.isArray(config.browserTrustedPublishers) ? [...config.browserTrustedPublishers] : undefined;
    const cancelled = () => { throw browserCancelled(); };
    const admit = async entry => {
      if (exec?.signal?.aborted) cancelled();
      const identity = entry.identity;
      await enforceAppPolicy('cdp', {}, exec, exec?.signal, { scope, target: {
        pid: identity.pid, image: identity.image, process: identity.image.split(/[\\/]/).pop().replace(/\.exe$/i, ''),
        publisher: identity.signerSubject, title: '', class_name: '',
      } });
      if (exec?.signal?.aborted || browserSessions.get(key) !== entry) cancelled();
      if (!entry.connection.connected || entry.connection.generation !== entry.admittedGeneration)
        throw Object.assign(new Error('browser disconnected while admitting this call'), { code: 'CDP_DISCONNECTED' });
      if (managed?.headless && managedBrowsers.get(String(sessionKey)) === managed) managed.taskId = taskIdOf(exec);
      return entry;
    };
    const existing = browserSessions.get(key);
    if (existing !== undefined) {
      if (existing.connection?.connected === true && existing.trust === trust
          && existing.connection.generation === existing.admittedGeneration
          && existing.managedPid === managedPid) {
        // A caller's cancellation/policy denial must not close another caller's connection.
        return admit(existing);
      }
      existing.detachEvents?.();
      Promise.resolve(existing.session.dispose()).catch(() => {});
      existing.connection.close('the browser connection is no longer reusable', 'CDP_IDENTITY_CHANGED');
      if (browserSessions.get(key) === existing) browserSessions.delete(key);
    }
    if (exec?.signal?.aborted) cancelled();
    let record = browserConnects.get(key);
    if (record && (record.trust !== trust || record.managedPid !== managedPid)) {
      record.cancel();
      if (browserConnects.get(key) === record) browserConnects.delete(key);
      record = null;
    }
    if (!record) {
      const controller = new AbortController();
      const next = { promise: null, cancel: null, trust, managedPid, connection: null };
      next.cancel = () => {
        controller.abort(browserCancelled());
        next.connection?.close('the session stopped while connecting', 'CDP_CANCELLED');
      };
      browserConnects.set(key, next);
      const assertActive = () => {
        if (controller.signal.aborted || browserConnects.get(key) !== next) cancelled();
        if (browserTrustSignature() !== trust || managedPidNow() !== managedPid)
          throw Object.assign(new Error('browser identity policy changed while connecting'), { code: 'CDP_IDENTITY_CHANGED' });
      };
      next.promise = Promise.resolve().then(async () => {
        let session, detachEvents;
        try {
          assertActive();
          const cached = managed?.headless ? cachedHeadlessIdentity(endpoint, managed) : null;
          let identity = cached ?? await attestCdpIdentity(endpoint, { signal: controller.signal, expected: null,
            expectedPid: managedPid, ...(publishers === undefined ? {} : { publishers }) });
          assertActive();
          const connection = new CdpConnection({ endpoint });
          next.connection = connection;
          const connected = await connection.connect();
          assertActive();
          if (cached) {
            if (cdpBrowserToken(connected.webSocketDebuggerUrl) !== cached.browserToken || cachedHeadlessIdentity(endpoint, managed) !== cached)
              throw Object.assign(new Error('后台浏览器实例已变更。'), { code: 'CDP_IDENTITY_CHANGED' });
          } else {
            identity = await attestCdpIdentity(endpoint, { signal: controller.signal, expected: identity,
              ...(publishers === undefined ? {} : { publishers }) });
          }
          assertActive();
          session = new BrowserSession({ connection, sessionKey });
          detachEvents = browserEvents.attach(connection, { label: key });
          const entry = { connection, session, detachEvents, identity, trust, managedPid,
            admittedGeneration: connection.generation };
          browserSessions.set(key, entry);
          return entry;
        } catch (error) {
          detachEvents?.();
          if (session) Promise.resolve(session.dispose()).catch(() => {});
          next.connection?.close('browser connection setup failed', error?.code ?? 'CDP_UNAVAILABLE');
          throw error;
        } finally {
          if (browserConnects.get(key) === next) browserConnects.delete(key);
        }
      });
      // Session-owned work may outlive an individual cancelled waiter.
      next.promise.catch(() => {});
      record = next;
    }
    const entry = await waitAbortable(record.promise, exec?.signal);
    // Every waiter runs its own policy, including callers joining an in-flight connect.
    return admit(entry);
  }

  /** Tear down every browser session of one session id (a stopped session keeps no channel).
   * @returns how many channels were closed.
   */
  function disposeBrowserSessionsFor(sessionKey, keepRecord = false) {
    if (!keepRecord) managedBrowsers.delete(String(sessionKey));
    let closed = 0;
    for (const [key, entry] of browserSessions) {
      if (!key.startsWith(`${sessionKey}|`)) continue;
      entry.detachEvents?.();
      // `dispose()` 现在返回"恢复会话改过的外部状态"的 promise（方案 P2-5 的恢复栈）。这里不等它：
      // 调用点是同步的，而恢复是幂等的、失败也只记录。但**必须**挂一个 catch——否则一次失败的恢复
      // 会变成 unhandled rejection，把真正的原因埋掉。
      Promise.resolve(entry.session.dispose()).catch(() => {});
      entry.connection.close('the session was disposed', 'CDP_SESSION_DISPOSED');
      browserSessions.delete(key);
      closed += 1;
    }
    // 会话停止也要取消**正在建立**的连接：一个还没交付的连接同样是这个会话的资源。
    for (const [key, record] of browserConnects) {
      if (!key.startsWith(`${sessionKey}|`)) continue;
      record.cancel?.();
      browserConnects.delete(key);
    }
    return closed;
  }

  /**
   * 把一次局部读（`root_ref`）的结论翻成回执字段（方案 v2.1 §5.1）。
   *
   * 两件事必须分开：**根没了**（`status: 'root_gone'`）与**通道没了**（`CdpError` 走 `detachedNote`）。
   * 前者是一个正常结果——元素被替换或删掉了——所以它回结果、并要求"重新观察"，而不是抛错；后者是
   * 连接问题，抛错由既有 catch 处理。
   *
   * 反过来也重要：根没了的时候**不要**自动扩大成整页读。把"小读"悄悄换成"大读"是这条路径最容易
   * 犯的错，模型会以为拿到的是那个元素。
   * @param read - `readAx`/`readText`/`readDom` 的返回值。
   * @returns 需要并进回执的字段（没有局部读取时为空对象）。
   */
  function rootRefReply(read) {
    if (read === null || typeof read !== 'object') return {};
    if (read.status === 'root_gone') {
      return {
        status: 'root_gone',
        observeAgain: true,
        ...(typeof read.note === 'string' && read.note !== '' ? { note: read.note } : {}),
        ...(read.root === undefined ? {} : { root: read.root }),
      };
    }
    return {
      ...(read.scope === undefined ? {} : { scope: read.scope }),
      ...(read.root === undefined ? {} : { root: read.root }),
    };
  }

  /**
   * 这次会话的模型路由能不能**真的看到图**（方案 v2.1 §6.3）。
   *
   * 为什么需要它：`dsh-llm` 的纯文本路由可能只收到一个图片占位符。界面上能看到截图，不代表模型
   * 收到了一张可读的图——于是"看着画面决定下一步"这件事在那种路由上根本不成立，而插件如果照旧
   * 连着发按键，就会变成一串盲操作。
   *
   * 三条纪律：
   *   · 复用当前 agent 的模型选择（`exec.agent.model.current()`），不自己挑模型；
   *   · 拿不到能力信息时**不猜**——`known: false` 不等于"不支持"，也不等于"支持"；
   *   · 每个 会话+路由 只问一次（5 分钟缓存），不每帧联网查询，也不按模型名字猜。
   *
   * @param exec - 工具执行，用来读路由与取消信号。
   * @returns `{ known, seesImage, reason, route }`
   */
  const imageCapabilityCache = new Map();
  async function modelVisionCapability(exec) {
    let route = null;
    try {
      route = exec?.agent?.model?.current?.() ?? null;
    } catch {
      route = null;
    }
    const provider = String(route?.provider ?? '');
    const model = String(route?.model ?? '');
    if (provider === '' || model === '') return { known: false, seesImage: false, reason: 'no-route', route: null };
    const key = `${sessionKey(exec?.agent?.session?.id)}|${provider}/${model}`;
    const cached = imageCapabilityCache.get(key);
    if (cached !== undefined && Date.now() - cached.at < 300_000) return cached.value;
    const llm = (() => { try { return ctx.get?.('llm'); } catch { return undefined; } })();
    if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') {
      return { known: false, seesImage: false, reason: 'llm-unavailable', route: { provider, model } };
    }
    let info;
    try {
      info = await llm.resolveModelInfo(provider, model, exec?.signal);
    } catch (error) {
      const code = String(error?.code ?? '');
      const value = { known: false, seesImage: false, reason: code === 'NO_ADAPTER' ? 'provider-unmounted' : `resolve-failed:${code || String(error?.message ?? error).slice(0, 80)}`, route: { provider, model } };
      // `NO_ADAPTER` 是部署事实，不是瞬时故障：缓存它，别每一帧都问一次。
      if (code === 'NO_ADAPTER') imageCapabilityCache.set(key, { at: Date.now(), value });
      return value;
    }
    const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : null;
    const value = modalities === null
      ? { known: false, seesImage: false, reason: 'undisclosed', route: { provider, model } }
      : { known: true, seesImage: modalities.includes('image'), reason: '', modalities, route: { provider, model } };
    imageCapabilityCache.set(key, { at: Date.now(), value });
    return value;
  }

  /**
   * 游戏预设开跑前的**一次性**能力确认（方案 v2.1 §2.2 / §6.3）。
   *
   * 只拦"明确了不支持"这一种：它意味着后面每一个按键都是盲的，所以不出手，并把可执行的下一步写在
   * 拒绝里。`known: false`（读不到能力）不拦——方案要求的是"没确认前不连续盲发"，而调用方每次只发
   * 一小段动作；这里把它降级成一条附在结果上的说明，而不是让整个能力不可用。
   * @param exec - 工具执行。
   * @returns `{ blocked: boolean, note: string }`
   */
  async function eyeCheckForGame(exec) {
    const capability = await modelVisionCapability(exec);
    if (capability.known === true && capability.seesImage === false) {
      return {
        blocked: true,
        note: `当前模型（${capability.route?.provider ?? '?'}/${capability.route?.model ?? '?'}）不支持看图：它只会收到图片占位符，所以游戏里的盲操作不会发生。请在 Harness 里选择一个支持图片输入的模型，然后重试。普通的 DOM/UIA 文本任务不受影响，可以继续。`,
      };
    }
    return { blocked: false, note: '' };
  }

  if (BROWSER_TOOLS_ENABLED) {
    // 方案 §5 第一刀：两个浏览器工具的注册体在 internal/browser-tools.mjs，入口只保留"注册不注册、
    // 按什么顺序注册"以及这些服务本身。顺序与回执字段没有变化。
    registerBrowserTools({
      safeRegister,
      defineGatedTracedTool,
      config,
      sessions,
      execution,
      callContextOf,
      requireGrant,
      // 提交幂等（方案第 14 行）：网页提交也在守卫之下——第二次同一动作会被 `SUBMIT_ALREADY_SENT` 挡住，
      // 且守卫拒绝时一次 CDP 输入都不发。`taskIdOf` 与工具层用的是同一个函数，键才对得上。
      submitGuard,
      taskIdOf,
      approvedBrowserDialogs,
      browserEvents,
      tabSnapshots,
      browserSessionFor,
      backgroundPointerFor: sessionId => managedBrowsers.get(sessionId)?.headless ? {
        mousePreferences: visualPreferences.current.values,
        onCursorTrack: track => browserStreamHub.pushCursor(sessionId, track),
      } : null,
      loadBrowserRuntime,
      captureBrowserScreenshot,
      resolveBrowserEndpoint,
      browserWindowOp,
      noteActivity,
      browserActivityKind,
      rootRefReply,
      BROWSER_CAPABLE,
      BROWSER_CAPABILITY_NOTE,
      // 严格网页后台：由 execution-mode 决定这一次要不要按严格语义派发。注入的是**整包钩子**
      // （描述符 + assertDispatch + recheckBinding）——只给描述符会被 browser-tools 判成"钩子缺失"而拒绝，
      // 那正是对的：一次严格会话不能因为少了个钩子就悄悄退回非严格。
      strictFor: strictDispatch.hooksFor,
      manualControl: browserManualControl,
      // 网页副作用边界（方案附录第 144 行）：导航目标先过策略。`file://`/`data:`/外部协议默认拒绝，
      // `about:blank` 是受控例外。主机白名单可选（`browserAllowedHosts`），不给就不限主机但如实标注。
      webPolicy: createWebPolicy({
        allowedHosts: Array.isArray(config?.browserAllowedHosts) ? config.browserAllowedHosts.map((one) => String(one)) : [],
        downloads: 'disabled',
      }),
    });
  }

  const rtState = {
    get backend() { return backend; }, set backend(v) { backend = v; },
    get lastInputRelease() { return lastInputRelease; }, set lastInputRelease(v) { lastInputRelease = v; },
    get lastInputReleaseAt() { return lastInputReleaseAt; }, set lastInputReleaseAt(v) { lastInputReleaseAt = v; },
    get indicator() { return indicator; }, set indicator(v) { indicator = v; },
    get lastFirstPresentMs() { return lastFirstPresentMs; }, set lastFirstPresentMs(v) { lastFirstPresentMs = v; },
    get lastCharacterHealth() { return lastCharacterHealth; }, set lastCharacterHealth(v) { lastCharacterHealth = v; },
    get lastCompanion() { return lastCompanion; }, set lastCompanion(v) { lastCompanion = v; },
    get indicatorScope() { return indicatorScope; }, set indicatorScope(v) { indicatorScope = v; },
    get standbyIndicatorOwner() { return standbyIndicatorOwner; }, set standbyIndicatorOwner(v) { standbyIndicatorOwner = v; },
    get indicatorPreferenceRevision() { return indicatorPreferenceRevision; }, set indicatorPreferenceRevision(v) { indicatorPreferenceRevision = v; },
    get lastEnumeration() { return lastEnumeration; }, set lastEnumeration(v) { lastEnumeration = v; },
    get activeLevel() { return activeLevel; }, set activeLevel(v) { activeLevel = v; },
    get policyVersion() { return policyVersion; }, set policyVersion(v) { policyVersion = v; },
    get observerStalls() { return observerStalls; }, set observerStalls(v) { observerStalls = v; },
    get observerFallbacks() { return observerFallbacks; }, set observerFallbacks(v) { observerFallbacks = v; },
    get lastObserverStall() { return lastObserverStall; }, set lastObserverStall(v) { lastObserverStall = v; },
    get lastObserverFallback() { return lastObserverFallback; }, set lastObserverFallback(v) { lastObserverFallback = v; },
    get lastAcceptanceResult() { return lastAcceptanceResult; }, set lastAcceptanceResult(v) { lastAcceptanceResult = v; },
    get webServerMounted() { return webServerMounted; }, set webServerMounted(v) { webServerMounted = v; },
    get offlineCache() { return offlineCache; }, set offlineCache(v) { offlineCache = v; },
    get staleWarnedAt() { return staleWarnedAt; }, set staleWarnedAt(v) { staleWarnedAt = v; },
    get lastLegacyRestartMs() { return lastLegacyRestartMs; }, set lastLegacyRestartMs(v) { lastLegacyRestartMs = v; },
    get stepsSchemaForHelp() { return stepsSchemaForHelp; }, set stepsSchemaForHelp(v) { stepsSchemaForHelp = v; },
  };
  registerDesktopTools({
    state: rtState,
    ctx, config, name, VERSION, WORKER_PROTOCOL, REQUIRED_WORKER_CAPABILITIES, ROUTE, shotRoot, actionTimeoutMs, imageDetailDefault, autoScaleForCapture, appPolicy, instanceId, sessions, isEnabled, execution, endIndicatorScope, withCaptureExclusion, captureService, lifecycle, artifacts, writeLease, writeLog, modes, taskIdOf, windowMemory, guardWindow, refs, hostFrames, hostElements, elementAuthorityMode, captureCache, observationLanes, registryMode, restartBackend, requireGrant, metrics, windowSnapshots, assertFrameUsable, mouseGlideEnabled, foregroundCursor, foregroundGlideSteps, glideForegroundCursor, dispatchFrameAction, mintElementTokens, nextReusedFrameId, noteFrameGeometry, callContextOf, registeredToolNames, defineGatedTracedTool, withInteractionPreset, safeRegister, PROFILE_COOLDOWN_MS, capabilityForHwnd, capabilityNote, targetHwndFor, registerDeliverable, enforceAppPolicy, call, cancelSessionCalls, stopChildren, revokeSession, capture, reportAttachment, markObservation, normalizeTextTarget, managedBrowsers, headless, taskbarViews, childSessionLease, headlessCloseHooks, isProcessAlive, defaultProfileRoot, persistentProfileIdentityFor, browserStreamHub, tryLaunchChildGpuBrowser, closeManagedHeadless, openHeadlessViewer, identifyManagedBrowser, managedBrowserFor, browserWindowStore, browserWindowOp, browserSessionFor, disposeBrowserSessionsFor, eyeCheckForGame,
  });
  if (typeof ctx.tools?.register === 'function') {
    backgroundAppTool = defineGatedTracedTool(createAppSessionTool({ appSessions: appSessionsWired, modes, taskIdOf, ops: environmentOpsWired, stepRunner: runStep, resolveGuest, readiness: childSessionReadiness }));
    safeRegister(backgroundAppTool);
  }

  /* ----------------------------------------------------------------- routes -- */

  /**
   * The id of the manifest **on disk right now**, as opposed to the one this module read when it loaded.
   *
   * Why both: a host that serves an older build is a normal state (it reloads plugins on its own schedule),
   * and the only way to see it from inside is to compare "what I loaded" with "what is installed". Reading a
   * few kilobytes per status call is cheap; guessing is not.
   */
  let diskReleaseCache = { at: 0, id: null, error: '' };
  /** 上一次离线 profile 检查的结论与它对应的 hint：5 秒内同一份 profile 不重复读盘。 */
  let offlineCache = { key: null, at: 0, value: null };
  /** 上一次就"装的比跑的新"发出提醒的时间：日志提醒限流，但字段每次都算。 */
  let staleWarnedAt = 0;
  // 这份模块**加载时**读到的 id：之后磁盘怎么变都不影响它，它才代表"宿主现在served的是谁"。
  const SERVED_RELEASE_ID = (() => {
    try {
      const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'release-manifest.json'), 'utf8'));
      return String(manifest?.releaseBuildId ?? '') || null;
    } catch {
      return null;
    }
  })();
  /**
   * 显式身份校验（方案 v2.1 §4.1）：只有被要求时才读并哈希整个模块图。
   *
   * 这是旧"启动时全量扫描"搬到的位置。搬过来之后必须把**比较基准**也改对，否则这个字段会变成
   * 一句假话：如果拿"刚采集的字节"去比"刚刚从同一批文件读出来的字节"，`same` 永远为真——采集与
   * 比较变成同一个动作，漂移就再也不可能被发现。
   *
   * 所以基准是**发布清单**：`release-manifest.json` 里记录的逐文件 SHA-256。它回答的问题才是用户
   * 真正会遇到的："磁盘上的源码是不是清单打包的那一份"（改了模块却没重生成清单，是本仓库每一轮
   * 开发都发生的事）。清单 id 单独看不能当执行字节证明，但把**当前源码的摘要**和**清单记录的摘要**
   * 逐文件对上，就是一个可以拿证据说话的比较。
   *
   * 结果缓存 30 秒：一次检查要读 106 个模块（本机 60–110 ms），而 `/status` 可能被轮询；缓存只服务
   * 显式检查，不影响启动。
   * @returns 显式校验结果：当前源码指纹、清单侧指纹，以及逐文件漂移。
   */
  let verifiedIdentity = { at: 0, value: null };
  /** 清单侧的身份：`name -> sha256`。读不到就空表，并把这个事实写进 `note`。 */
  const manifestIdentity = () => {
    try {
      const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'release-manifest.json'), 'utf8'));
      const byName = new Map();
      for (const entry of Array.isArray(manifest?.files) ? manifest.files : []) {
        const name = String(entry?.name ?? '');
        const sha256 = String(entry?.sha256 ?? '');
        if (name !== '' && /^[a-f0-9]{64}$/i.test(sha256)) byName.set(name, sha256);
      }
      return { byName, buildId: String(manifest?.releaseBuildId ?? '') || null, error: '' };
    } catch (error) {
      return { byName: new Map(), buildId: null, error: String(error?.message ?? error) };
    }
  };
  const verifyIdentity = ({ force = false } = {}) => {
    if (force !== true && verifiedIdentity.value !== null && Date.now() - verifiedIdentity.at < 30_000) return verifiedIdentity.value;
    const loaded = collectLoadedIdentity();
    const manifest = manifestIdentity();
    // 只对**模块图里也有**的清单条目比较：清单还打包了 client.js、backend、角色图与原生 EXE，
    // 它们不是 `index.js` 静态可达的模块，拿它们去比模块图只会造出一串"added"噪声。
    const recorded = {};
    let manifestOnly = 0;
    for (const [name, sha256] of manifest.byName) {
      if (loaded.files[name] !== undefined) recorded[name] = { sha256 };
      else manifestOnly += 1;
    }
    const value = {
      at: Date.now(),
      fingerprint: loaded.fingerprint,
      loadedAt: loaded.loadedAt,
      module: loaded.module,
      version: loaded.version,
      scope: loaded.scope,
      files: loaded.files,
      unreadable: loaded.unreadable,
      manifestFingerprint: fingerprintOf(recorded),
      drift: { ...compareIdentity(loaded, recorded), basis: 'release-manifest', manifestOnly, error: manifest.error },
      buildId: manifest.buildId,
    };
    verifiedIdentity = { at: value.at, value };
    return value;
  };
  const readDiskReleaseId = () => {
    if (Date.now() - diskReleaseCache.at < 2000) return diskReleaseCache;
    try {
      const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'release-manifest.json'), 'utf8'));
      diskReleaseCache = { at: Date.now(), id: String(manifest?.releaseBuildId ?? '') || null, error: '' };
    } catch (error) {
      diskReleaseCache = { at: Date.now(), id: null, error: String(error?.message ?? error) };
    }
    return diskReleaseCache;
  };

  /**
   * Current capability snapshot for one Session.
   * @param sessionId - the Session the chip is mounted in.
   * @returns the JSON payload the chip renders.
   */
  const statePayload = (sessionId) => {
    const ownerKey = sessionKey(sessionId);
    const listedEnvs = environments.list();
    const ownedEnvs = (Array.isArray(listedEnvs) ? listedEnvs : (listedEnvs?.items ?? []))
      .filter((one) => String(one?.ownerSession ?? '') === ownerKey);
    const ownedConnectionIds = new Set(ownedEnvs.map((one) => String(one?.identity?.connectionId ?? one?.connectionId ?? '')).filter(Boolean));
    const diskRelease = readDiskReleaseId();
    return ({
    subagents: {
      enabled: subagentPolicy.current.enabled,
      grantScope: subagentPolicy.current.grantScope,
      allowed: sessions.isSubagentAllowed(sessionId),
      delegated: lineageFor(sessionId).isSubagent,
    },
    ok: true,
    plugin: 'dsh-computer-use-ljl454',
    version: VERSION,
    // **已验证**的构建号：只有显式校验（`/doctor`、安装/修复流程）逐文件哈希之后才有值，挂载后是
    // `null`。`null` 表示"还没人查过"，不是"这一版坏了"；想知道清单自称是哪一版，看
    // `release.declaredBuildId`。基础芯片刷新只读缓存，不会顺手触发一次整包校验。
    buildId: releaseCheck.current.buildId,
    // 瘦身（P2-6）：界面只需要回答"能不能用 / 要不要重启 / 上一次为什么失败"。
    // `availability` 缺信息时不猜：平台不支持才说 available:false，其余照实说可用。
    availability: { available: SUPPORTED === true, reason: SUPPORTED === true ? '' : String(UNSUPPORTED_REASON ?? '') },
    // 后台执行模式：模式、代次与能力表。`app.stepGate` 恒为 false 是桌面 v5 的事实，写在这里是为了让
    // 面板与客户端不必猜；`desktop.escCapture` 为 false 表示纯后台任务不建立主桌面的 Esc 捕获范围。
    mode: modes.snapshot(sessionId),
    appBackground: childSessionReadiness.current(),
    // 能力表 + 当前模式的**限制清单**：开一个后台模式时，用户应该看得见它还没做到什么。
    // `endpointStrictness` 回答"严格模式下为什么连不上"：缺本会话记录时这里会给出原因与被跳过的来源。
    background: {
      ...modes.capabilities(sessionId),
      limitations: modes.mode(sessionId) === 'app-background' ? ['画图和 IDLE 使用独立 Windows 子会话'] : modeAvailability(modes.mode(sessionId)).limitations,
      endpointStrictness: strictEndpointRefusal !== null && String(strictEndpointRefusal.sessionId ?? '') === ownerKey
        ? { refused: true, reason: String(strictEndpointRefusal.reason ?? ''), skipped: strictEndpointRefusal.skipped ?? [], at: strictEndpointRefusal.at }
        : { refused: false },
    },
    // 主桌面前台许可：谁在这个任务里被"一直批准"过、还有哪些问题没答。
    foregroundApproval: foregroundApprovals.summary(sessionId),
    // 本会话的隔离环境（别人的不列）：没有就是空数组，不拿 null 冒充"支持"。
    environments: ownedEnvs,
    // 无头实例：本会话自己那个的端点/状态/页面，加全表计数。面板不必再去猜"到底起没起来"。
    headless: (() => {
      const snapshot = headless.snapshot();
      const instances = Array.isArray(snapshot?.instances) ? snapshot.instances : [];
      return {
        ...snapshot,
        instances: instances.filter((one) => String(one?.sessionId ?? '') === ownerKey),
      };
    })(),
    backgroundBrowser: summarizeBackgroundBrowser(sessionId),
    // 子会话能力探针：**只报上次读到的结论**（不在这里起进程）。`verified` 恒 false 是事实。
    childSession: (() => {
      try {
        const backend = childSessionProbe.backend();
        const snapshot = childSessionProbe.snapshot();
        return { backend, code: snapshot?.code ?? '', at: snapshot?.at ?? null, cached: snapshot?.cached === true, verified: false };
      } catch (error) {
        return { backend: null, code: 'PROBE_FAILED', at: null, cached: false, verified: false, error: String(error?.message ?? error) };
      }
    })(),
    // 来宾连接（第二阶段通道层）：只报事实——有几条连接、它们健康不健康、有没有在途请求。
    // 当前任务有实测窗口、已绑定的子会话及健康连接时，才标记 verified。
    guest: {
      verified: idlePilot.runtime(sessionId).verified,
      connections: (() => {
        try {
          const rows = guestBridge.list();
          const owned = Array.isArray(rows) ? rows : (rows?.connections ?? []);
          if (!ownerKey) return owned;
          return owned.filter((one) => {
            const cid = String(one?.connectionId ?? one?.id ?? '');
            return (cid !== '' && ownedConnectionIds.has(cid))
              || String(one?.ownerSession ?? '') === ownerKey;
          });
        } catch {
          return [];
        }
      })(),
      limits: guestBridge.limits ?? null,
      chain: { verified: false, stages: {}, lastAttempt: null },
      note: '后台应用运行在独立的 WTS 子会话桌面并通过 app-streamer 高速推流展示。',
    },
    watch: { readOnly: true, items: [] },
    // 待读回的提交：面板要能回答"有没有一笔发出去了但还没核实的动作"。
    submits: (() => {
      try {
        const pending = submitGuard.pending({ sessionId });
        return { pending: Array.isArray(pending) ? pending : [], count: Array.isArray(pending) ? pending.length : 0 };
      } catch (error) {
        return { pending: [], count: 0, error: String(error?.message ?? error) };
      }
    })(),
    // 统一进度面：`steps` 只含"有证据"的步骤，`percent` 没据就是 null（不拿步数当分母）。
    progress: (() => {
      try {
        return progressView.read({
          sessionId,
          sources: {
            execution,
            writes: writeLog,
            guest: guestBridge,
            headless,
            acceptance: lastAcceptanceResult,
          },
        });
      } catch (error) {
        return { steps: [], percent: null, summary: { running: 0, paused: 0, failed: 0, done: 0 }, notes: [String(error?.message ?? error)] };
      }
    })(),
    // `restartRequired` 只在**真的核对过**磁盘与加载身份时给布尔值；读不到就不写这个字段，让读取方
    // 退回到 `release.stale`，而不是用一个假 false 冒充"已经对齐"。
    ...(() => {
      try {
        if (diskRelease.id === null || SERVED_RELEASE_ID === null) return {};
        return { restartRequired: SERVED_RELEASE_ID !== diskRelease.id };
      } catch {
        return {};
      }
    })(),
    // 最近一次失败（本会话）：有界摘要里最末一条，只带工具名、错误码、投递状态与时刻。
    lastError: (() => {
      const rows = recentErrors.read(sessionId);
      if (rows.length === 0) return null;
      const row = rows[rows.length - 1];
      return {
        message: `${row.tool || '电脑操作'} 返回 ${row.code}（投递 ${row.delivery}）`,
        code: row.code,
        kind: row.delivery,
        at: row.at,
      };
    })(),
    // 服务的构建 vs 磁盘上的构建：宿主重新加载有自己的节奏，"装的比跑的新"是正常状态而不是故障，
    // 但它必须能被看见——否则读的人会以为新代码在跑。
    release: (() => {
      const disk = diskRelease;
      const served = SERVED_RELEASE_ID;
      // 发行校验是**显式**的（`/doctor` 或安装/修复流程），所以这份报告里同时住着两种"构建号"：
      //   · declaredBuildId —— 这份模块加载时清单上写的 id：它**自称**是哪一版；
      //   · verifiedBuildId —— 显式校验逐文件哈希算出来的 id：**比对之后**确实是哪一版。
      // 没人查过时后者是 null、`matches` 是 null（不是 false，更不是"损坏"）。`false` 只留给真的
      // 比过且不一致，`verification` 则是这句话的字段化：not_requested / running / complete / error。
      const release = releaseCheck.current;
      // 方案 v2.1 §4.1：`/status` **不再**顺手哈希整个模块图。只有调用过 `verifyIdentity()`（显式
      // 检查或安装/修复）时才填字节级指纹，否则如实说 `not_collected`。
      const verified = verifiedIdentity.value;
      const drift = verified === null ? null : verified.drift;
      return {
        served,
        disk: disk.id,
        // 声明 vs 已验证：见上面那段注释。这两个字段是这个 IIFE 存在的理由，不再是"一个 matches 布尔
        // 想同时回答两个问题"。
        declaredBuildId: served,
        verifiedBuildId: release.buildId,
        verification: release.verification,
        matches: release.verification === 'complete' ? release.matches === true : null,
        // `served`/`disk` 比的是清单 id；`running`/`drift` 比的是**字节**。改了一个模块却没重生成清单时，
        // 前者说"一致"，后者才说得出"跑着的那份 index.js 已经不是磁盘上的了"。
        //
        // 反过来说：没做过显式校验时，清单 id **不能**被当成"内存执行字节"的证明。`state` 就是这句话
        // 的字段化——`not_collected` 表示没检查过，不是"检查过、一致"。
        running: {
          fingerprint: verified === null ? null : verified.fingerprint,
          state: verified === null ? 'not_collected' : 'collected',
          collectedAt: verified === null ? null : verified.at,
          loadedAt: loadedIdentity.loadedAt,
          module: loadedIdentity.module,
          version: loadedIdentity.version,
          scope: verified === null ? loadedIdentity.scope : verified.scope,
          files: verified === null ? 0 : Object.keys(verified.files ?? {}).length,
          ...(verified === null || (verified.unreadable ?? []).length === 0 ? {} : { unreadable: verified.unreadable.map((one) => one.name) }),
        },
        diskFingerprint: verified === null ? null : verified.manifestFingerprint,
        manifestFingerprint: verified === null ? null : verified.manifestFingerprint,
        drift: drift === null
          ? {
            same: null,
            state: 'not_collected',
            basis: 'release-manifest',
            changed: [],
            missing: [],
            added: [],
            note: '启动时不再哈希全部模块（方案 v2.1 §4.1）。要字节级证据就显式检查：POST /computer-use/identity，或运行 tools/install-loop.mjs。',
          }
          : drift.same
            ? { same: true, state: 'collected', basis: drift.basis, changed: [], missing: [], added: [] }
            : {
              same: false,
              state: 'collected',
              basis: drift.basis,
              changed: drift.changed.slice(0, 8),
              missing: drift.missing.slice(0, 8),
              added: drift.added.slice(0, 8),
              // 计数不封顶：界面上看到的列表可以截断，"一共有多少处"不能。
              counts: { changed: drift.changed.length, missing: drift.missing.length, added: drift.added.length },
            },
        // `stale` 只回答一个问题：**装的比跑的新**（清单 id 变了，宿主还没重载）。它以前还把
        // 字节级漂移算进来，但那是两份文件的事，提示的下一步也不同：
        //   · 清单 id 变了  → "重载宿主才会生效"（`client.js` 的原话）；
        //   · 源码与清单不符 → "重生成清单"（见下面的 `rebuildRequired`）。
        // 混在一个布尔里会让日志给出错误的建议，所以拆开。
        stale: served !== null && disk.id !== null && served !== disk.id,
        // 源码与发布清单是否对得上。`null` = 没做过显式检查，不是"对得上"。
        rebuildRequired: verified === null ? null : drift.same !== true,
        ...(disk.error === '' ? {} : { note: `release-manifest.json could not be read: ${disk.error}` }),
      };
    })(),
    label: LABEL,
    platform: process.platform,
    supported: SUPPORTED,
    ...SUPPORTED ? {} : { reason: UNSUPPORTED_REASON },
    defaultEnabled,
    // An unsupported platform can never be enabled, whatever the grant says; the
    // chip reads `supported` first and never shows an on state it cannot honour.
    enabled: SUPPORTED && isEnabled(sessionId),
    // What the control is doing, in the states a user has to be able to tell apart:
    // 仅观察 / 可操作 / 执行中 / 停止中 / 已停止 (plus 未开启). A single on/off bit cannot
    // express "stopping", which is exactly the state a user needs to see after pressing
    // stop on something that is mid-batch.
    control: controlState(sessionId),
    // 覆盖层的开关状态（方案 4.18）：配置里写没写、helper 起没起、当前有没有 scope。
    // 这三件事在界面上分别是三处，合成一个字段是为了排障时不用翻三个地方。
    indicator: {
      enabled: indicatorEnabled,
      state: indicator === null ? 'absent' : indicator.state,
      scope: indicatorScope?.scopeId ?? null,
      // 首帧耗时（helper 在 `scopeReady` 里报），以及 Esc 闩锁时刻 —— 都是方案 4.9 的关键 trace 字段。
      firstPresentMs: indicatorScope?.firstPresentMs ?? lastFirstPresentMs,
      latch: emergencyLatch === null ? null : { at: emergencyLatch.at, scopeId: emergencyLatch.scopeId, cancelToAdmissionClosedMs: emergencyLatch.cancelToAdmissionClosedMs ?? null },
      // 用的是哪一份 helper、它在不在。`state: unavailable` 时这一行直接说明是"路径错了"还是"没构建"。
      character: lastCharacterHealth,
      helper: { path: indicatorExePath, found: existsSync(indicatorExePath), source: indicatorExeSource },
      // 日常伴随（方案 3.5）：用户的选择 + helper 的实测回执。两者分开写，避免"开关是开的但
      // 角色没出现"被读成同一种状态。
      companion: {
        requested: companionRequested(),
        applied: lastCompanion,
      },
    },
    backend: backend === null
      ? { started: false }
      : { started: true, alive: backend.alive, outstanding: backend.outstanding, dpi: backend.info?.dpi, screens: backend.info?.screens, generation: backend.info?.generation },
    });
  };

  // The chip's routes need a web server, but the tools must not. Registering
  // through a scoped inject means a profile without one still gets computer
  // control, and a profile that gains or replaces its web server re-registers
  // these routes without restarting the plugin.
  mountWebRoutes({
    childSessionReadiness,
    childSessionLease,
    state: rtState,
    ctx, config, VERSION, ROUTE, SUPPORTED, UNSUPPORTED_REASON, readJsonBody, sendJson, instance, releaseCheck, host, updates, defaultEnabled, visualPreferences, subagentPolicy, startTimeoutMs, sessions, lineageFor, isEnabled, visibility, execution, indicatorEnabled, indicatorExePath, indicatorExeSource, pet, blessings, companionRequested, ensureIndicator, applyCompanionPreferences, refreshIndicator, deliverables, deliveryHealthCache, artifacts, confirmations, actionDecision, hostAuthority, approvals, queryTickets, registryEpochNow, writeLease, writeLog, modes, foregroundDialogs, withdrawForeground, foregroundApprovals, observer, observerReport, registryMode, identityCache, ensureBackend, warmBackend, requireEvidenceTicket, registrationFailures, registeredToolNames, runtimeSummary, call, stopChildren, revokeSession, acceptance, taskbarViews, connectorExe, appStreamHub, idlePilot, browserStreamHub, streamWs, closeManagedHeadless, disposeBrowserSessionsFor, verifyIdentity, statePayload,
  });

  /**
   * Drop captures belonging to this process when the plugin unloads. Leaves the
   * directory itself alone — the user may have asked for a screenshot inside the
   * workspace, and deleting a whole directory the plugin does not exclusively own
   * would be rude.
   */
  ctx.effect(() => async () => {
    pet.dispose();
    const indicatorStop = (() => {
      if (indicator === null) return Promise.resolve();
      const supervisor = indicator;
      indicator = null;
      if (indicatorScopeTimer !== null) clearTimeout(indicatorScopeTimer);
      indicatorScopeTimer = null;
      indicatorScope = null;
      return Promise.resolve(supervisor.stop()).catch(() => {});
    })();
    observer?.dispose();
    textObserver.dispose();
    readBackend?.dispose();
    readBackend = null;
    releaseOwnership();
    // 卸载时先还原隐藏窗口，再拆 worker 并等待独立释放按住按键完成，避免退出后按键卡死或窗口失踪。
    try {
      if (browserWindowStore.list().length > 0) await runWindowRestorePass();
    } catch (error) {
      lastWindowRestore = {
        checkedAt: Date.now(),
        restored: [],
        gone: [],
        failed: [{ reason: String(error?.message ?? error) }],
        pending: browserWindowStore.list().length,
        note: 'the restore pass failed during unload; the record is kept for the next start',
      };
    }
    const stopping = backend;
    try { stopping?.dispose(); } catch { /* best effort */ }
    backend = null;
    try {
      const report = await stopping?.disposeRelease;
      if (report !== null && report !== undefined) {
        lastInputRelease = report;
        lastInputReleaseAt = new Date().toISOString();
      }
    } catch { /* 释放失败已经在 lastRelease 里记着 */ }
    await indicatorStop;
    try {
      await captureService.releaseAll().catch(() => {});
      const { readdir } = await import('node:fs/promises');
      const entries = await readdir(shotRoot).catch(() => []);
      await Promise.all(entries
        .filter((entry) => captureService.ownsName(entry))
        .map((entry) => rm(join(shotRoot, entry), { force: true }).catch(() => {})));
      await releaseStrayFrames({ olderThanMs: 0 });
      await rm(instanceRoot, { recursive: true, force: true }).catch(() => {});
    } catch {
      /* best effort */
    }
  }, 'computer-use: backend lifetime');
}
