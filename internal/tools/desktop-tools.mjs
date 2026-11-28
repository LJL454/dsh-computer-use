/**
 * Desktop, UI Automation, Clipboard, Launch, Browser Lifecycle, and Stop tool registrations.
 * Extracted from index.js in Phase 3C.
 */
import { APP_OPEN_TIMEOUT_MS } from '../child-session-provisioner.mjs';
import { describeBatch, describeSteps } from '../advertise.mjs';
import { foldWindowsByApp } from '../app-identity.mjs';
import { resolveAppTarget } from '../app-resolver.mjs';
import { browserExecutableCandidates, ensureProfileDir, planManagedLaunch, readManagedEndpoint, resolveBrowserExecutable, waitForWindowRow } from '../browser-instance.mjs';
import { normalizeCaptureSpec, resolveFormat, screenshotEnvelope } from '../capture.mjs';
import { classifyCall } from '../confirm-policy.mjs';
import { createDocumentation, TOPICS as DOC_TOPICS } from '../documentation.mjs';
import { dryValidate } from '../element-authority.mjs';
import { isWebBackground } from '../execution-mode.mjs';
import { decorateFailure, UIA_ACTION_LIST } from '../failures.mjs';
import { summariseFields } from '../field-summary.mjs';
import { headTail } from '../head-tail.mjs';
import { describeInteractionPreset } from '../interaction-preset.mjs';
import { mergeObservation } from '../observation-merge.mjs';
import { planParallelObservation } from '../parallel-observation.mjs';
import { isParallelWindowsRead, isParallelWindowScreenshot, isParallelTargetText, isExclusiveWrite } from '../parallel-reads.mjs';
import { compactReceipt, planReceiptBudget } from '../receipt-budget.mjs';
import { MUTATING_UIA_ACTIONS } from '../refs.mjs';
import { createReturnBudget, fitRecords } from '../return-budget.mjs';
import { sessionKey } from '../sessions.mjs';
import { shouldUseTargetedText } from '../text-targeted.mjs';
import { SCREENSHOT_VALUE_SCHEMA, UIA_STATE_SCHEMA, WAIT_CONDITION_SCHEMA, BATCH_STEP_SCHEMA, BATCH_VALUE_SCHEMA, compactCapture, captureTiming, shotValue, stateValue, renderState, applyBrowserReceiptContract, COMPUTER_BROWSER_LAUNCH_PARAMETERS } from '../tool-contracts.mjs';
import { summarizeUiTextFields } from '../ui-text-summary.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

export function registerDesktopTools(rt) {
  const { state, ctx, config, name, VERSION, WORKER_PROTOCOL, REQUIRED_WORKER_CAPABILITIES, ROUTE, shotRoot, actionTimeoutMs, imageDetailDefault, autoScaleForCapture, appPolicy, instanceId, sessions, isEnabled, execution, endIndicatorScope, withCaptureExclusion, captureService, lifecycle, artifacts, writeLease, writeLog, modes, taskIdOf, windowMemory, guardWindow, refs, hostFrames, hostElements, elementAuthorityMode, captureCache, observationLanes, registryMode, restartBackend, requireGrant, metrics, windowSnapshots, assertFrameUsable, mouseGlideEnabled, foregroundCursor, foregroundGlideSteps, glideForegroundCursor, dispatchFrameAction, mintElementTokens, nextReusedFrameId, noteFrameGeometry, callContextOf, registeredToolNames, defineGatedTracedTool, withInteractionPreset, safeRegister, PROFILE_COOLDOWN_MS, capabilityForHwnd, capabilityNote, targetHwndFor, registerDeliverable, enforceAppPolicy, call, cancelSessionCalls, stopChildren, revokeSession, capture, reportAttachment, markObservation, normalizeTextTarget, managedBrowsers, headless, taskbarViews, childSessionLease, headlessCloseHooks, isProcessAlive, defaultProfileRoot, persistentProfileIdentityFor, browserStreamHub, tryLaunchChildGpuBrowser, closeManagedHeadless, openHeadlessViewer, identifyManagedBrowser, managedBrowserFor, browserWindowStore, browserWindowOp, browserSessionFor, disposeBrowserSessionsFor, eyeCheckForGame } = rt;
  safeRegister(defineGatedTracedTool({
    name: 'computer_screenshot',
    description:
      'Capture the screen so you can see the desktop before deciding what to click. Returns the image plus capture geometry, cursor position and the active window. Use it first, and again after any action whose effect you cannot predict. Requires 电脑操作.',
    parameters: {
      window: {
        type: 'integer',
        description: 'Capture one window instead of the screen: it renders itself, so whatever covers it is irrelevant, and no foreground is needed. The result says how the pixels were obtained in `source` ("window", or "screen" after a fallback).',
      },
      require: { type: 'string', enum: ['window'], description: "Only with `window`: refuse rather than fall back to the screen if that window cannot render its own pixels — a fallback silently downgrades the very guarantee a window capture gives." },
      display: {
        type: 'integer',
        description: 'Which display to capture, by index as reported in the envelope (0 is the primary display). Omit to capture the primary display.',
      },
      all_displays: {
        type: 'boolean',
        description: 'Capture the whole virtual desktop, spanning every monitor, instead of a single display.',
      },
      region: {
        type: 'object',
        additionalProperties: false,
        description: '只抓这个矩形而不是整屏，按原分辨率重读一个面板。默认绝对虚拟桌面坐标（region_space: "screen"），越界会裁剪；与 `window` 同用时若传入窗口内坐标，必须显式写 region_space: "window"。',
        properties: {
          x: { type: 'integer', required: true, description: 'Left edge.' },
          y: { type: 'integer', required: true, description: 'Top edge.' },
          width: { type: 'integer', required: true, description: 'Width in pixels.' },
          height: { type: 'integer', required: true, description: 'Height in pixels.' },
        },
      },
      region_space: {
        type: 'string',
        enum: ['screen', 'window'],
        description: "`region`'s space: 'screen' (default) = absolute virtual-desktop pixels; 'window' = pixels of `window`. A bare number never says which.",
      },
      surface: {
        type: 'string',
        enum: ['window', 'client'],
        description: "配合 `window`：'window'（默认）整扇窗，'client' 只给客户区。坐标属于应用自己的空间而不是外壳框架时用 'client'。`windowRect` 仍描述整扇窗。",
      },
      clip: {
        type: 'boolean',
        description: "With `window` + region: keep the part inside the window rather than refusing when it runs past the edge (default false). The reply says what was captured.",
      },
      provider: {
        type: 'string',
        enum: ['auto', 'printwindow', 'wgc', 'dxgi'],
        description: "How the pixels are obtained, separate from `surface` (what is observed). 'auto' (default) uses PrintWindow and falls back to Windows Graphics Capture only when it fails, naming it in `capture.fallbackReason`. 'wgc' reads a covered window but cannot serve a region or display. A named provider that cannot serve is refused, not swapped.",
      },
      save_path: {
        type: 'string',
        description: 'Optional absolute path to also write the image to, e.g. inside the workspace when the user asked for a saved screenshot. The extension picks the format unless `format` is given.',      },
      scale: {
        type: 'number',
        description: 'Downscale before encoding: 1 (default) keeps screen pixels, 0.5 halves both edges and roughly quarters bytes and vision tokens. The envelope reports the mapping back to click coordinates.',
      },
      format: {
        type: 'string',
        enum: ['jpeg', 'png'],
        description: "Image format. 'jpeg' (default) is a quarter of the bytes at a quality that keeps screen text readable; 'png' when you need lossless fine detail or exact colors.",
      },
      captures: {
        type: 'string',
        enum: ['self', 'related'],
        description: "What to capture: 'self' (default) is that window; 'related' also its owned windows (dialog, popup menu, tool window), one frame each. Needs `window`; popups first, 2 frames by default, max 3, each with a frame id.",
      },
      max_captures: { type: 'integer', description: "With captures:'related', frames to take (default 2, max 3). Popups first, so 1 gives the thing in front." },
      delay_seconds: {
        type: 'number',
        description: 'Wait this many seconds before capturing, so an application can finish opening or rendering after your previous action (maximum 30).',
      },
      settle_ms: {
        type: 'integer',
        description: 'With a write just before this capture: the floor on how old that write must be (default 90, max 5000). Not an extra sleep — time already spent by the action, the transport or your turn counts. 0 takes the frame immediately.',
      },
      stability_ms: {
        type: 'number',
        description: 'After a write, how long to keep re-checking that the picture stopped changing before encoding (default 0 = off, max 30000). Reported as `stability.state`: `stable`, `timeout`, `disabled`, `none`.',
      },
      stable: {
        type: 'boolean',
        description: 'A plain switch for the same wait: false skips the check whatever `stability_ms` says; true asks for the backend\'s default budget. An explicit `stability_ms` wins, and `stability.resolvedBy` names which argument decided.',
      },
      detail: {
        type: 'string',
        enum: ['high', 'original', 'legacy'],
        description: "Image policy: `high` caps the longest edge and the bytes, re-capturing smaller if needed; `original` keeps the resolution, yielding only to the safety ceiling; `legacy` is the deployment default. The reply's `imageBudget` says what happened.",
      },
      deliverable: {
        type: 'boolean',
        description: 'Keep this image as evidence: copied into the plugin\'s store with an id, a sha256, an owner and an expiry; the reply carries `deliverable.url`. Temporary captures are deleted at turn end — a deliverable is not.',
      },
      caption: { type: 'string', description: 'With `deliverable`: a short description shown next to the reference instead of a filename.' },
    },
    output: {
      schema: SCREENSHOT_VALUE_SCHEMA,
      render: (_args, value) => {
        if (Array.isArray(value.frames)) {          const blocks = [{ type: 'text', text: `${value.frames.length} related frame(s) of hwnd ${value.frames[0].windowHwnd}. Each one is its own frame id: pass it as from_frame to click inside that window.` }];
          for (const frame of value.frames) {
            const rank = frame.zRankKnown === true ? `z=${frame.zRank}` : 'z=unknown';
            blocks.push({
              type: 'text',
              text: `[${frame.frame}] ${frame.relation ?? 'self'} ${rank} hwnd=${frame.windowHwnd}${frame.windowTitle === undefined ? '' : ` "${frame.windowTitle}"`} at (${frame.x},${frame.y}) ${frame.width}x${frame.height}${frame.imageWidth === undefined ? '' : ` -> ${frame.imageWidth}x${frame.imageHeight}`}`,
            });
            if (frame.image === undefined) blocks.push({ type: 'text', text: `  (no image for this frame: ${frame.note ?? `it is at ${frame.path}`})` });
            else blocks.push({ type: 'image', attachment: frame.image });
          }
          if (Array.isArray(value.omitted) && value.omitted.length > 0) {
            blocks.push({ type: 'text', text: `not captured: ${value.omitted.map((one) => `hwnd ${one.hwnd} (${one.relation ?? 'unknown'}) — ${one.reason}`).join('; ')}` });
          }
          return blocks;
        }
        const kept = value.deliverable;
        const envelope = { type: 'text', text: screenshotEnvelope(value) + (kept ? `\nKept evidence: ${kept.url} (expires ${new Date(kept.expiresAt).toISOString()}).` : '') };
        // The image itself rides the adjacent block, exactly as read_image does;
        // a capture that could not be admitted degrades to a path the model can
        // hand to read_image instead of silently dropping the observation.
        if (value.image === undefined) {
          return [envelope, { type: 'text', text: value.note ?? `The image is at ${value.path}.` }];
        }
        return [envelope, { type: 'image', attachment: value.image }];
      },
    },
    // 方案 v2.1 §5.3：**指定窗口的单窗口临时截图**可以与别的读并行派发；整屏、显式 `save_path`、
    // `captures:'related'` 多帧、持久 `deliverable` 一律保持独占（判据见 internal/parallel-reads.mjs）。
    // 声明加在描述符上、与 name/parameters/execute 同级：宿主的 executionMode 只读已注册工具的
    // `isConcurrencySafe(args)`，且只认严格 true。
    isConcurrencySafe: isParallelWindowScreenshot,
    async execute(args, exec) {
      // Checked before the delay below, so a disabled capability never makes the
      // caller sit through a wait it was never going to be allowed to use.
      requireGrant(exec);
      const delay = Math.min(30, Math.max(0, args.delay_seconds ?? 0));
      if (delay > 0) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delay * 1000);
          exec.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('the call was cancelled'));
          }, { once: true });
        });
      }
      // One normalisation for both capture tools, so the same arguments mean the same thing
      // whether they are asked for here or inside computer_actions (A01).
      const spec = normalizeCaptureSpec({
        window: args.window,
        region: args.region,
        regionSpace: args.region_space,
        surface: args.surface,
        display: args.all_displays === true ? 'all' : args.display,
        clip: args.clip,
      });
      // A related capture is one worker call that returns one frame per related window
      // (8.txt §7). Each of them goes through the whole attachment pipeline — admitted,
      // reported back, `noteFrame`d — exactly like a single capture does, because a frame
      // that skipped any of that would be a frame the model cannot click through.
      if (args.captures === 'related') {
        if (!Number.isFinite(Number(args.window)) || Number(args.window) <= 0) {
          throw new Error("[BAD_REQUEST] captures: 'related' needs `window`: it captures that window and the windows that belong to it (a dialog, a popup menu, a tool window).");
        }
        await mkdir(shotRoot, { recursive: true });
        const relatedPath = args.save_path ?? captureService.nextCapturePath(shotRoot, resolveFormat(args.format, args.save_path), exec?.agent?.session?.id);
        const related = await withCaptureExclusion(() => call(exec, 'screenshot', {
          window: Number(args.window),
          captures: 'related',
          maxCaptures: args.max_captures,
          path: relatedPath,
          scale: args.scale,
          format: resolveFormat(args.format, args.save_path),
          clip: args.clip === true,
          surface: args.surface,
          settleMs: args.settle_ms,
          stabilityMs: args.stability_ms,
        }, { timeoutMs: Math.max(actionTimeoutMs, 45_000) }));
        const listed = Array.isArray(related?.captures) ? related.captures : [];
        if (listed.length === 0) {
          const why = (Array.isArray(related?.omitted) ? related.omitted : [])
            .map((one) => `hwnd ${one.hwnd}: ${one.reason}`).join('; ');
          throw new Error(`[CAPTURE_SURFACE_UNAVAILABLE] hwnd ${Number(args.window)} and the windows that belong to it could not be captured${why === '' ? '' : ` — ${why}`}. A window that is minimized renders the shell's placeholder rather than its content; restore it first (computer_ui_action with control_type Window and action restore).`);
        }
        const frames = [];
        for (const one of listed) {
          const frameType = one.format === 'jpeg' ? 'image/jpeg' : 'image/png';
          const frameAdmitted = await captureService.admit(ctx, one.path, frameType, one.format === 'jpeg' ? 'screen.jpg' : 'screen.png', exec?.agent?.session?.id, { context: callContextOf(exec) });
          await reportAttachment(exec, one, frameAdmitted);
          const entry = shotValue(one, frameAdmitted);
          const frameHwnd = Number(one.windowHwnd ?? one.window ?? args.window);
          if (Number.isFinite(frameHwnd) && frameHwnd > 0) entry.windowHwnd = frameHwnd;
          if (typeof one.relation === 'string' && one.relation !== '') entry.relation = one.relation;
          if (Number.isFinite(Number(one.ownerHwnd))) entry.ownerHwnd = Number(one.ownerHwnd);
          if (Number.isFinite(Number(one.zRank))) entry.zRank = Number(one.zRank);
          entry.zRankKnown = one.zRankKnown === true;
          if (typeof one.windowTitle === 'string' && one.windowTitle !== '') entry.windowTitle = one.windowTitle;
          noteFrameGeometry(exec, entry.frame, { window: entry.windowHwnd }, entry);
          frames.push(entry);
        }
        // The value is the first frame's own envelope (the popup, when there is one) plus the
        // whole array: an existing reader still sees an envelope, and the new one sees every
        // frame with its own id.
        const value = { ...frames[0], frames };
        if (Array.isArray(related.related)) value.related = related.related.map((row) => ({ ...row }));
        if (Array.isArray(related.omitted) && related.omitted.length > 0) value.omitted = related.omitted.map((row) => ({ ...row }));
        return value;
      }
      // 复核第 4 条 / 方案 P1-2 的 C1+C2：**采之前**先问一次内容摘要。摘要没变就不采、不编码、不重新 admit。
      //
      // 为什么这一步是净赚：编码是这条路径上最贵的一段（几十毫秒，随像素面积走），而 `digest` 只是把像素
      // 读一遍算哈希。模型"先看一眼、做完一步再看一眼"时，第二次的画面常常一个字都没变。
      const captureSpec = {
        window: spec.window,
        requireWindow: args.require === 'window',
        display: spec.display,
        region: spec.region,
        regionSpace: spec.regionSpace,
        surface: spec.surface,
        clip: spec.clip,
        savePath: args.save_path,
        scale: args.scale,
        format: args.format,
        settleMs: args.settle_ms,
        stabilityMs: args.stability_ms,
        detail: args.detail ?? imageDetailDefault,
        provider: args.provider,
      };
      const cacheSessionKey = sessionKey(exec?.agent?.session?.id);
      const cacheKey = captureCache.keyFor(captureSpec, cacheSessionKey);
      const cacheUsable = String(config?.captureCache ?? 'on') !== 'off' && captureCache.cacheable(captureSpec);
      /** 这一帧的内容摘要（320 px 缩略图哈希，与 worker 的 `surfaceDigest` 口径一致、耗时 ~15 ms 而非整图 4+ s）。 */
      const contentDigest = async () => {
        if (!cacheUsable) return null;
        try {
          const hasWin = Number(spec.window ?? 0) > 0;
          let region = spec.region ?? undefined;
          if (!hasWin && !region) {
            const info = state.backend?.info;
            const screens = Array.isArray(info?.screens) ? info.screens : [];
            const target = spec.display === 'all'
              ? info?.virtual
              : (Number.isInteger(Number(spec.display)) && screens[Number(spec.display)]
                ? screens[Number(spec.display)]
                : (screens.find((s) => s?.primary) ?? screens[0] ?? info?.virtual));
            if (Number(target?.width) > 0 && Number(target?.height) > 0) {
              region = { x: Number(target.x ?? 0), y: Number(target.y ?? 0), width: Number(target.width), height: Number(target.height) };
            } else {
              return null;
            }
          }
          const reply = await call(exec, 'digest', {
            hwnd: hasWin ? Number(spec.window) : undefined,
            region,
            maxSide: 320,
          }, { timeoutMs: 4_000 });
          return typeof reply?.digest === 'string' && reply.digest !== '' ? reply.digest : null;
        } catch {
          return null;
        }
      };
      // 仅在缓存中已有新鲜条目时才先问摘要，避免未命中（首次抓图）时白付额外 digest IPC。
      const cachedProbe = cacheUsable
        ? captureCache.probe(cacheKey, { fileExists: (candidate) => existsSync(candidate) })
        : { hit: false };
      const digestBefore = cachedProbe.hit ? await contentDigest() : null;
      if (cachedProbe.hit && digestBefore !== null && cachedProbe.digest === digestBefore) {
        const probe = cachedProbe;
        if (probe.hit && probe.digest === digestBefore) {
          // 命中：把上一次那一帧原样交回去，并**说出来**这是复用。
          const value = { ...probe.value };
          value.reused = true;
          value.unchanged = true;
          value.cache = { hit: true, digest: digestBefore, ageMs: probe.ageMs };
          value.timing = { ...(value.timing ?? {}), captureMs: 0, admitMs: 0, cached: true };
          // 方案 §4.5 的 capture cache hit 一行：**复用字节，但重新发 observation/token**。
          // 直接把上一次的 frame id 交回去，再给它记一个新的 capturedAt，等于"给旧 frame 换时间戳"——
          // 那张 token 的权威身份与这一次交付不是同一件事。所以这里铸一个新的宿主帧 id，把旧的记在
          // `cache.reusedFrom` 里（可追），并立刻按同一份图登记成 esta 次调用的帧。
          const previousFrame = typeof value.frame === 'string' ? value.frame : '';
          if (previousFrame !== '') {
            value.frame = nextReusedFrameId();
            value.cache.reusedFrom = previousFrame;
          }
          // 交付物属于**这一次调用**：缓存里那一份是上一次调用铸的，直接照抄等于替一次没要证据的调用
          // 凭空声称有证据。所以先去掉，再按这次的要求重新登记（K55）。
          delete value.deliverable;
          if (args.deliverable === true) {
            value.deliverable = registerDeliverable(exec, {
              path: probe.path,
              mediaType: String(value.format === 'jpeg' ? 'image/jpeg' : 'image/png'),
              caption: typeof args.caption === 'string' && args.caption !== '' ? args.caption : 'screenshot',
            });
          }
          noteFrameGeometry(exec, value.frame, args, value);
          // 同一个文件、同样的重采样参数，所以附件的显示尺寸与上一次相同：这条复用帧因此可以直接是
          // actionable，而不是永远停在 preview。尺寸靠不住（不是正数）时什么都不做——那就继续预览。
          if (Number(value.width) > 0 && Number(value.height) > 0 && value.frame !== undefined) {
            try {
              hostFrames.noteAttachment({ frameId: value.frame, width: Number(value.width), height: Number(value.height), session: String(exec?.agent?.session?.id ?? '') });
            } catch { /* 记账失败不影响这张图 */ }
          }
          return value;
        }
      }
      const { shot, path, captureMs, queueMs } = await capture(exec, {
        window: spec.window,
        requireWindow: args.require === 'window',
        display: spec.display,
        region: spec.region,
        regionSpace: spec.regionSpace,
        surface: spec.surface,
        clip: spec.clip,
        path: args.save_path,
        scale: args.scale,
        format: args.format,
        settleMs: args.settle_ms,
        stabilityMs: args.stability_ms,
        stable: args.stable,
        detail: args.detail ?? imageDetailDefault,
        // 方案 P0-1 / K02：provider 走同一条 capture 路径，不另开一个"只给 WGC 用的"入口。
        provider: args.provider,
      });
      const mediaType = shot.format === 'jpeg' ? 'image/jpeg' : 'image/png';
      const admitStarted = Date.now();
      const admitted = await captureService.admit(ctx, path, mediaType, shot.format === 'jpeg' ? 'screen.jpg' : 'screen.png', exec?.agent?.session?.id, { context: callContextOf(exec) });
      // Say back what was delivered, so citing a coordinate from this image is arithmetic
      // rather than an assumption (A04).
      const value = shotValue(shot, admitted);
      // 先登记"这一帧存在（此刻只能说 preview）"，再报告附件尺寸把它升级成 actionable。
      // 反过来做的话，noteAttachment 会因为没有这条记录而拒绝，于是每一帧都停在 preview——
      // 权威表建得起来，却永远不能据以落点。
      noteFrameGeometry(exec, value.frame, args, shot);
      await reportAttachment(exec, shot, admitted);
      if (shot.__imageBudget !== undefined) value.imageBudget = shot.__imageBudget;
      if (args.deliverable === true) {
        value.deliverable = registerDeliverable(exec, {
          path,
          mediaType,
          caption: typeof args.caption === 'string' && args.caption !== '' ? args.caption : 'screenshot',
        });
      }
      value.timing = captureTiming({ captureMs, admitMs: Date.now() - admitStarted, queueMs, startMs: Number(shot?.__bridgeTiming?.startMs ?? 0), shot });
      // 记录本帧内容摘要供后续同参数抓图判重：直接复用 worker 随帧返回的 `surfaceDigest`（零额外 IPC），
      // 绝不在截完图后再阻塞补采一次全屏 `digest`。
      if (cacheUsable) {
        const shotDigest = typeof shot?.surfaceDigest === 'string' && shot.surfaceDigest !== ''
          ? shot.surfaceDigest
          : (typeof shot?.digest === 'string' && shot.digest !== '' ? shot.digest : null);
        if (shotDigest !== null) {
          captureCache.remember(cacheKey, { digest: shotDigest, value: { ...value }, path, sessionKey: cacheSessionKey });
          value.cache = { hit: false, digest: shotDigest, ageMs: 0 };
        }
      }
      return value;
    },
  }));


  // 方案 v2.1 §6.1：`interaction_mode` 的缺省值要在这个专用包装里解析，**再**进入既有包装——
  // `withTrace` 在入口处建立公开调用上下文（预算就是从这里算的），所以预设必须在它外面；
  // 参数日志仍保留模型给的原始输入（不改 `exec`、不改宿主对象），预设只补这一次调用的缺省值。
  safeRegister(withInteractionPreset(defineGatedTracedTool({
    name: 'computer_actions',
    description:
      '一次调用执行一小串已知的桌面动作：聚焦、输入、按键——到下一个目标要重新观察时停下。`wait_for` 覆盖已知条件；`state: {}`/`screenshot: true` 在同一次调用里看结果。步骤按序执行，后面的失败不撤销前面已完成的。`evidence` 报告画面变化：别重放未变的坐标，也别重放结果未知的写入。需要 电脑操作。',
    parameters: compactCapture({
      steps: {
        type: 'array',
        required: true,
        description: 'The actions to perform, in order (maximum 50).',
        items: BATCH_STEP_SCHEMA,
      },
      // 方案 v2.1 §2.3 / §6.1：**一次调用的执行预设**，不是常驻开关。缺省 normal，行为与以前完全
      // 相同；game 只补三处缺省（末尾截图、settle_ms 0、关掉稳定等待），显式参数永远优先，steps 不动。
      interaction_mode: {
        type: 'string',
        enum: ['normal', 'game'],
        description: "Execution preset for this one call (default `normal`). `game` only fills defaults: `screenshot:true`, `settle_ms:0`, and `stable:false` + `stability_ms:0` when neither is given. Explicit arguments always win, `steps` never change, and nothing is remembered.",
      },
      max_chars: {
        type: 'integer',
        description: "回执预算（字符）。低于「每步一行 + 头部」的最低量时，调用在派发前被拒——事后裁剪等于抹掉已经发生的副作用。默认取 `actionsReceiptMaxChars`，可按调用覆盖；超长的一行移进 artifact，回执里给 id/URL/到期时间。",
      },
      screenshot: {
        type: 'boolean',
        description: 'Set true when the next decision needs a visual observation: capture after the steps in this same call instead of calling computer_screenshot separately. Omitted means no trailing capture; implied by a screenshot step.',
      },
      state: {
        type: 'object',
        additionalProperties: false,
        description: 'End the call with an accessibility read too, so one round trip returns what your steps did. Same keys as computer_ui; `{}` reads the focused window.',
        properties: {
          hwnd: { type: 'integer', description: 'Window to read; omit for the window that has focus.' },
          filter: { type: 'string', description: 'Case-insensitive substring over name, automation id and control type.' },
          name: { type: 'string', description: 'Substring match against the accessible name.' },
          control_type: { type: 'string', description: "Control type to require, e.g. 'Button', 'Document'." },
          automation_id: { type: 'string', description: 'Exact automation id.' },
          max_depth: { type: 'integer', description: 'Tree depth to walk, 1 to 10.' },
          max_nodes: { type: 'integer', description: 'Node budget, 10 to 1500.' },
          patterns: { type: 'boolean', description: 'Probe each node for the patterns it supports (default true).' },
          skip_empty: { type: 'boolean', description: 'Omit anonymous container nodes (default true).' },
          since: { type: 'string', description: '更早一次读取的 snapshot id（`snapshot` 字段）。只回传此后变动的部分，附 `delta` 摘要——用于盯一个长操作，而不必重读一棵没动过的树。worker 已不再持有的快照不会被猜：整棵树重新返回，`delta.known` 说明原因。' },
          prune: { type: 'boolean', description: "Same as computer_ui's `prune`." },
          text: {
            type: 'object',
            additionalProperties: false,
            description: "Same as computer_ui's `text`, applied to this trailing observation: `{}` = the focused control and its selection, `document`/`selected` on request, all sharing `max_text_chars`. A field that could not be read reports why instead of coming back empty.",
            properties: {
              focused: { type: 'boolean', description: 'As in computer_ui: the focused control as one line.' },
              selection: { type: 'boolean', description: 'As in computer_ui: the text selected inside the target.' },
              document: { type: 'boolean', description: 'As in computer_ui: the document behind the target.' },
              selected: { type: 'boolean', description: 'As in computer_ui: what a list or tree has selected.' },
            },
          },
          text_target: {
            type: 'object',
            additionalProperties: false,
            description: "Same as computer_ui's `text_target`: a `ref` from a read, or an exact selector.",
            properties: {
              ref: { type: 'string', description: 'A [s#.#] marker from a read.' },
              automation_id: { type: 'string', description: 'Exact AutomationId.' },
              name: { type: 'string', description: 'Accessible name substring.' },
              control_type: { type: 'string', description: 'Control type, e.g. Edit.' },
              class_name: { type: 'string', description: 'Exact window class.' },
              index: { type: 'integer', description: 'Which match, 0-based.' },
              hwnd: { type: 'integer', description: 'Window to look in.' },
            },
          },
          max_text_chars: { type: 'integer', description: 'Shared text budget (default 2000, maximum 16000).' },
          max_selected: { type: 'integer', description: 'Selected items listed (default 20, maximum 100).' },
        },
      },
      evidence: {
        type: 'boolean',
        description: 'When true, fingerprint the screen before and after the steps and report whether it changed.',
      },
      stop_on_window_change: {
        type: 'boolean',
        description: 'Stop the batch when the window in front changes (default true): the remaining steps would go into a window you never chose, and the reply names the step not run. A change you expected belongs in expected_transitions.',
      },
      expected_transitions: {
        type: 'array',
        description: "Windows this sequence may end up in. Entries match by `to` (hwnd), `title`, `process` or `pid`; 'any' takes whatever comes forward. A match is reported in `transitions`; a non-matching change still stops the batch.",
        items: { type: 'object', additionalProperties: true },
      },
      deadline_ms: {
        type: 'integer',
        description: "One budget for this whole call, shared by every wait inside it (default: none). Without it each wait is bounded only by its own timeout_ms, so five 30 s waits quietly claim two and a half minutes. A wait cut short reports `timeoutFrom: 'deadline'`.",
      },
      settle_ms: {
        type: 'integer',
        description: 'Batch-wide settle floor for every capture in this call — see computer_screenshot.settle_ms.',
      },
      stability_ms: {
        type: 'number',
        description: 'Batch-wide stability budget for every capture here; see computer_screenshot.stability_ms.',
      },
      stable: {
        type: 'boolean',
        description: 'The same wait as a switch, for every capture here: false skips it, true takes the backend\'s default budget. An explicit `stability_ms` wins.',
      },
      save_path: {
        type: 'string',
        description: 'Absolute path for the capture — see computer_screenshot.save_path. The extension picks the format unless `format` is given.',
      },
      scale: {
        type: 'number',
        description: 'Downscale the capture before encoding (default 1). 0.5 halves both edges; the envelope reports the mapping back to click coordinates.',
      },
      format: {
        type: 'string',
        enum: ['jpeg', 'png'],
        description: "Capture format — see computer_screenshot.format.",
      },
      wait_for: {
        ...WAIT_CONDITION_SCHEMA,
        description: "Wait for a condition after the steps, before the trailing capture: one call replaces the click / read / wait / read-again loop. The reply's `waits` says what it saw and how long it took; give it a `timeout_ms` (default 30000).",
      },
      timeout_ms: { type: 'integer', description: 'For the batch-level `wait_for`: how long to keep checking before giving up (default 30000, maximum 120000). A timeout is reported in `waits`, not thrown.' },
      poll_ms: { type: 'integer', description: 'For the batch-level `wait_for`: how often to check (default 120, range 20 to 2000).' },
      window: {
        type: 'integer',
        description: '把捕获对准一扇窗而不是整屏：窗口自己渲染，被别的窗口盖住时帧仍是那扇窗。窗口捕获会忽略 `display`；若同时传 `region`，其默认仍是屏幕坐标（region_space: "screen"），传窗口内坐标须显式指定 region_space: "window"。',
      },
      require_window: {
        type: 'boolean',
        description: 'Only meaningful together with `window`: refuse rather than fall back to the screen if that window cannot render its own pixels, because a fallback shows whatever covers it.',
      },
      display: {
        type: 'integer',
        description: 'Aim this call\'s captures at one display, by index as reported by computer_screenshot. Ignored when `window` is given.',
      },
      region: {
        type: 'object',
        additionalProperties: false,
        description: 'Aim this call\'s captures at one rectangle: absolute virtual-desktop pixels (the same meaning computer_screenshot gives it), cut out of the window\'s own pixels when `window` is also given, so a covered window\'s panel can still be read. Pass region_space: \'window\' to give the numbers inside the window instead.',
        properties: {
          x: { type: 'integer', required: true, description: 'Left edge.' },
          y: { type: 'integer', required: true, description: 'Top edge.' },
          width: { type: 'integer', required: true, description: 'Width in pixels.' },
          height: { type: 'integer', required: true, description: 'Height in pixels.' },
        },
      },
      region_space: {
        type: 'string',
        enum: ['screen', 'window'],
        description: "Which space `region` is in, spelled the same way computer_screenshot spells it: 'screen' (the default) is absolute virtual-desktop pixels; 'window' is pixels of the window named by `window`, which then has to be given.",
      },
      surface: {
        type: 'string',
        enum: ['window', 'client'],
        description: "配合 `window`：'window'（默认）整扇窗，'client' 只给客户区。坐标属于应用自己的空间而不是外壳框架时用 'client'。`windowRect` 仍描述整扇窗。",
      },
      clip: {
        type: 'boolean',
        description: "With `window` + region: keep the part inside the window rather than refusing when it runs past the edge (default false). The reply says what was captured.",
      },
    }),
    output: {
      schema: BATCH_VALUE_SCHEMA,
      render: (_args, value) => {
        const head = value.failedAt >= 0
          ? `${value.canceled === true ? 'Cancelled at' : 'Performed'} ${value.count} step(s), then step ${value.failedAt} ${value.canceled === true ? 'was not run' : 'failed'}: ${value.error ?? 'unknown error'}`
          : `Performed ${value.count} step(s) in one call`;
        const blocks = [{ type: 'text', text: `${head}\n${value.performed.map((line, index) => `  ${index}. ${line}`).join('\n')}` }];
        if (value.timing !== undefined) {
          const queued = value.timing.queueMs === undefined ? '' : `, ${value.timing.queueMs} ms of it queued behind another call`;
          const starting = value.timing.startMs === undefined ? '' : `, ${value.timing.startMs} ms of it waiting for the worker to start`;
          blocks.push({
            type: 'text',
            text: `timing: ${value.timing.workerMs} ms inside the backend (every step, plus any capture and its encoding)${starting}${queued}, ${value.timing.admitMs} ms to attach the image`,
          });
        }
        if (value.canceled === true) {
          blocks.push({
            type: 'text',
            text: 'The call was cancelled, so the steps after this point did not run. The steps that did run were really performed — observe the screen before deciding what to do next, and do not assume a cancellation means nothing happened.',
          });
        }
        // The budget, said in the caller's terms (§5.7): "the deadline was spent" and "a
        // blocking call ran longer than the deadline" are different facts, and only the second
        // one means the plugin did not stop in time.
        if (value.outOfBudget === true) {
          blocks.push({
            type: 'text',
            text: `The call stopped because its ${value.deadlineMs ?? 'given'} ms deadline was spent before step ${value.failedAt} could start. The ${value.count} step(s) listed above really ran. Nothing was sent for the step that refused, so decide from what is on screen now (computer_screenshot or computer_ui) and give the next call a larger deadline_ms (or split the sequence) — repeating this call with the same budget will stop in the same place.`,
          });
        } else if (value.partial === true) {
          blocks.push({
            type: 'text',
            text: `Step ${value.failedAt} (${value.progress?.[value.failedAt]?.action ?? 'the step'}) landed only partly: the input it sent did not all reach the desktop, so the application is now in a state that is neither "before" nor "after" that step. Observe it (computer_screenshot or computer_ui) before sending anything else — repeating the step as it stands would apply the part that already landed a second time.`,
          });
        } else if (value.deadlineMet === false && value.overDeadlineMs !== undefined && value.overDeadlineMs > 0) {
          blocks.push({
            type: 'text',
            text: `This call ran ${value.overDeadlineMs} ms past its ${value.deadlineMs} ms deadline before it returned. A blocking call inside the worker cannot be interrupted from here, so the number is real rather than clamped to the budget — check whether it was still on the right side of what you asked for.`,
          });
        }
        if (value.evidence !== undefined && value.failedAt < 0) {
          const how = value.evidence.reused === true
            ? ' The "after" reading came from a frame this call had already taken, so no second frame was grabbed for it.'
            : '';
          blocks.push({
            type: 'text',
            text: (value.evidence.changed
              ? `evidence: the region (${value.evidence.x},${value.evidence.y}) ${value.evidence.width}x${value.evidence.height} is not pixel-identical to before the steps. That is weak evidence — a blinking caret, an animation or a clock changes it too — so treat "changed" as inconclusive and read the state instead.`
              : `evidence: the region (${value.evidence.x},${value.evidence.y}) ${value.evidence.width}x${value.evidence.height} is pixel-identical to before the steps — the input was delivered but produced no visible difference at all. Do not simply repeat the same coordinate: observe with computer_ui, act on a control instead, or drive the app from the keyboard.`) + how,
          });
        }
        if (value.state !== undefined) blocks.push({ type: 'text', text: renderState(value.state) });
        if (value.observation !== undefined) {
          const which = value.observation.what === 'capture' ? 'capture' : 'read';
          blocks.push({
            type: 'text',
            text: `The ${which} at the end of this call failed (${value.observation.error}). ${value.observation.note ?? 'The steps above did run — what the window looks like now is simply not known from here.'}`,
          });
        }
        for (const report of value.waits ?? []) {
          const budget = report.timeoutFrom === 'default' ? ' (default budget)' : report.timeoutFrom === 'deadline' ? " (this call's deadline, not the step's own timeout)" : '';
          const held = report.heldMs === undefined || report.stableMs === undefined ? '' : ` It held for ${report.heldMs} ms of the ${report.stableMs} ms asked for.`;
          if (report.outcome === 'unavailable') {
            blocks.push({
              type: 'text',
              text: `wait_for: ${report.what} — it could not be observed at all: ${report.polls} check(s) over ${report.waitedMs} ms${budget}. The last check said: ${report.observed}. That is not the same statement as the condition being false — the provider would not answer, or the read was cut short — so look at the window yourself (computer_ui or computer_screenshot) instead of waiting longer.`,
            });
            continue;
          }
          blocks.push({
            type: 'text',
            text: report.satisfied
              ? `wait_for: ${report.what} — it became true after ${report.waitedMs} ms (${report.polls} check(s) inside a ${report.timeoutMs} ms budget${budget}). ${report.observed}.${held}`
              : `wait_for: ${report.what} — it never became true: ${report.polls} check(s) over ${report.waitedMs} ms${budget}, and the last one saw this: ${report.observed}.${report.heldMs !== undefined && report.stableMs !== undefined ? ' It was seen true, but not for the whole time asked for.' : ''} ${value.nextStep !== undefined ? `The steps after it were not run (the batch stopped at step ${value.nextStep}); the steps before it did run.` : 'The steps before it did run;'} decide whether to wait longer (raise timeout_ms), look at the window (computer_ui or computer_screenshot), or act on what is there now.`,
          });
        }
        for (const transition of value.transitions ?? []) {
          blocks.push({
            type: 'text',
            text: `window transition: step ${transition.atStep} moved the front from hwnd ${transition.from} to hwnd ${transition.to} ('${transition.title}' [${transition.process}]) — followed because expected_transitions matched it by ${transition.matchedBy}.`,
          });
        }
        if (value.failedAt >= 0 && value.actionSent === false) {
          blocks.push({
            type: 'text',
            text: 'nothing was sent to the desktop by this call: the steps that ran were reads, and the step that stopped it failed before it sent anything. That is the one failure mode where repeating the call cannot double an effect.',
          });
        }
        if (value.failedAt >= 0 && value.nextStep !== undefined) {
          blocks.push({
            type: 'text',
            text: `continue from step ${value.nextStep} once you have looked — \`wroteSteps\` lists the steps that did send input, so you know what the desktop has already been told.`,
          });
        }
        if (value.captureUsed !== undefined && value.captureUsed.from === 'retaken') {
          blocks.push({
            type: 'text',
            text: 'the frame below was captured after the last step: a screenshot step earlier in the batch had already produced one, but a write came after it, so the older frame would have shown the state before your steps finished.',
          });
        }
        if (value.captureUsed !== undefined && value.captureUsed.from === 'step-stale') {
          blocks.push({
            type: 'text',
            text: 'the frame below came from a screenshot step that ran before this batch\'s last write, so it shows the state before the steps finished. Pass screenshot: true with a save_path (or add a screenshot step at the end) if you need the state after them.',
          });
        }
        if (value.shot === undefined) return blocks;
        blocks.push({ type: 'text', text: screenshotEnvelope(value.shot) });
        if (value.shot.image === undefined) {
          blocks.push({ type: 'text', text: value.shot.note ?? `The image is at ${value.shot.path}.` });
          return blocks;
        }
        blocks.push({ type: 'image', attachment: value.shot.image });
        return blocks;
      },
    },
    async execute(args, exec) {
      requireGrant(exec);
      // 方案 v2.1 §6.3：进入视觉游戏操作前确认一次"模型真的看得到图"。只在 game 预设下问，普通
      // 任务不问（它们本来就可以只走 DOM/UIA 文本）；能力未知时不拦，回答照常给。
      const preset = describeInteractionPreset(args);
      if (preset.mode === 'game') {
        const eye = await eyeCheckForGame(exec);
        if (eye.blocked === true) {
          const refused = new Error(`[MODEL_NO_VISION] ${eye.note}`);
          refused.code = 'MODEL_NO_VISION';
          refused.delivery = 'not_sent';
          refused.actionSent = false;
          throw refused;
        }
      }
      const steps = Array.isArray(args.steps) ? args.steps.map(raw=>{const step={...raw};for(const key of ['stepAudit','auditDescriptor','frameAuthority','elementAuthority','preparedFrame','preparedElement','commitTicket','commitSession'])delete step[key];return step;}) : [];
      if (steps.length === 0) throw new Error('[BAD_REQUEST] computer_actions needs at least one step');
      if (steps.length > 50) throw new Error('[BAD_REQUEST] computer_actions accepts at most 50 steps per call');
      // 方案 P1-9：预算必须先放得下**不可省略**的那部分回执。放不下就在派发前拒绝：事后再裁短，
      // 等于把"这一步到底跑没跑"抹掉，而调用方可能因此重复一次已经发生的写入。
      const receiptPlan = planReceiptBudget({ steps, maxChars: args.max_chars });
      if (!receiptPlan.ok) throw new Error(`[BAD_REQUEST] ${receiptPlan.reason}`);
      // 方案 P0-5 第 5 步：批次里任何一步点名了窗口/句柄，都在派发**之前**再核验一次身份。
      // 一步走错会让后面的每一步都作用在别的窗口上。
      const namedWindows = new Map();
      for (const step of steps) {
        const hwnd = targetHwndFor(step);
        if (hwnd > 0 && !namedWindows.has(hwnd)) namedWindows.set(hwnd, step);
      }
      const minimizedFocusHwnds = [];
      for (const [hwnd, firstStep] of namedWindows) {
        const firstAction = String(firstStep.action ?? '').toLowerCase();
        const guard = await guardWindow(exec, hwnd, 'batch step', { allowMinimized: firstAction === 'focus' || firstAction === 'restore' });
        if (guard.ok !== true) throw new Error(`[${guard.code ?? 'WINDOW_REUSED'}] ${guard.reason}`);
        if (firstAction === 'focus' && guard.row?.minimized === true) minimizedFocusHwnds.push(hwnd);
      }
      // Same rule as computer_click: a frame id that is present but empty was meant to be
      // cited, and clicking absolute coordinates instead is a substitution nobody notices.
      const emptyFrameStep = steps.findIndex((step) => typeof step?.from_frame === 'string' && step.from_frame.trim() === '');
      if (emptyFrameStep >= 0) {
        throw new Error(`[BAD_REQUEST] step ${emptyFrameStep} has an empty from_frame; pass a frame id from computer_screenshot, or omit it to use absolute coordinates.`);
      }
      // A step names one way to move: a point, a delta, or a path. Accepting two of them
      // would mean the worker quietly preferring one, which is the kind of substitution a
      // caller only discovers after the pointer has moved somewhere it did not choose.
      steps.forEach((step, index) => {
        const action = String(step?.action ?? '').toLowerCase();
        const hasDelta = Number.isFinite(Number(step?.dx)) || Number.isFinite(Number(step?.dy));
        if (action === 'move' && hasDelta) {
          if (Number.isFinite(Number(step?.x)) || Number.isFinite(Number(step?.y))) {
            throw new Error(`[BAD_REQUEST] step ${index} is a relative move (dx/dy) and also gives x/y: pick one — a delta or a destination point.`);
          }
          if (typeof step?.from_frame === 'string' && step.from_frame !== '') {
            throw new Error(`[BAD_REQUEST] step ${index} is a relative move (dx/dy) and also cites from_frame: a frame names a point in an image, which a delta is not.`);
          }
        }
        if (action === 'drag' && Array.isArray(step?.path) && step.path.length > 0) {
          const alsoCorners = ['from_x', 'from_y', 'to_x', 'to_y'].filter((name) => step[name] !== undefined);
          if (alsoCorners.length > 0) {
            throw new Error(`[BAD_REQUEST] step ${index} is a path drag and also gives ${alsoCorners.join('/')}: a path already names where the gesture starts and ends.`);
          }
          if (step.path.length < 2) throw new Error(`[BAD_REQUEST] step ${index} has a drag path of one point, so there is nothing to drag.`);
          if (step.path.length > 64) throw new Error(`[BAD_REQUEST] step ${index} has a drag path of ${step.path.length} points; the most is 64.`);
        }
      });
      // A frame is a citation of a capture, and the pixels belong to the conversation that
      // took it: the worker is shared between conversations, the images are not (A08).
      steps.forEach((step) => {
        if (typeof step?.from_frame === 'string') refs.assertFrameOwnership(exec?.agent?.session?.id, step.from_frame);
      });
      // 方案 P1-4.6：批量里提交的帧逐条过帧门与（可选的）实时重核，拒绝时点名第几步。
      steps.forEach((step, index) => assertFrameUsable(exec, step?.from_frame, `step ${index}`));
      // Every step's target protection is checked before the first one runs, for the same
      // reason the worker validates the whole batch up front: a step 6 that cannot be
      // allowed must not be discovered after steps 1-5 have already moved the desktop.
      steps.forEach((step, index) => {
        if (typeof step?.ref === 'string' && step.ref !== '') refs.assertRefOwnership(exec?.agent?.session?.id, step.ref);
      });
      // 复核第 3 条 / K45 的那条权威链，批次这一半：每一步的 ref 在**整批发出之前**就要有一个结论。
      // 之前这里只有归属检查，于是"第 3 步用了一张已经花掉的票"要等第 1、2 步把桌面改完才被发现。
      const stepRefVerdicts = steps.map((step, index) => {
        const ref = typeof step?.ref === 'string' ? step.ref : '';
        if (ref === '') return null;
        const verdict = refs.resolveRef(exec?.agent?.session?.id, ref, {
          target: Number(step?.hwnd ?? 0) > 0 ? { hwnd: step.hwnd } : null,
        });
        if (verdict.ok !== true) {
          const error = new Error(`[${verdict.code}] step ${index} uses ref '${ref}': ${verdict.reason} (action_sent=false, element_lookup=not_found, recovery=computer_ui)`);
          error.code = verdict.code;
          error.delivery = 'not_sent';
          throw error;
        }
        return { index, ref };
      });
      const format = resolveFormat(args.format, args.save_path);
      const wantsShot = args.screenshot === true || steps.some((step) => step?.action === 'screenshot');
      let shotPath;
      if (wantsShot) {
        await mkdir(shotRoot, { recursive: true });
        shotPath = args.save_path ?? captureService.nextCapturePath(shotRoot, format, exec?.agent?.session?.id);
      }
      // A batch that waits for a condition must not be killed by the transport while it
      // waits. The worker owns the budget, so its own report is what says whether that
      // budget was respected; this is only the ceiling above it. A step-level budget counts
      // too, and the batch default fills in for a condition that names none.
      const waitBudget = (waitFor) => (
        waitFor?.timeout_ms ?? (waitFor === undefined ? undefined : args.timeout_ms)
      );
      const batchWaits = [waitBudget(args.wait_for), ...steps.filter((step) => step?.action === 'wait_for').map(waitBudget)]
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0);
      // One budget for the whole call, shared by every wait inside it (C04). The transport
      // timeout is what would otherwise cut a batch off from the outside with nothing in the
      // reply to show for it, so the worker's own deadline is set inside it, and a wait ended
      // by that deadline says so (`timeoutFrom: 'deadline'`) instead of pretending the step's
      // own timeout expired.
      const transportMs = Math.max(actionTimeoutMs, 60_000, batchWaits.length === 0 ? 0 : Math.max(...batchWaits) + 20_000);
      const deadlineMs = Number.isFinite(Number(args.deadline_ms)) && Number(args.deadline_ms) > 0
        ? Number(args.deadline_ms)
        : Math.max(5_000, transportMs - 10_000);
      // Same normalisation as the single-shot capture: with `window`, a region is that
      // window's own pixels; without it, screen pixels (A01).
      const spec = normalizeCaptureSpec({
        window: args.window,
        region: args.region,
        regionSpace: args.region_space,
        surface: args.surface,
        display: args.display,
        clip: args.clip,
      });
      const preparedSteps=[];
      const batchPermissionId=randomUUID();
      let result;
      let committed = false;
      try {
        for(const [index,step] of steps.entries()) {
          if(Number(state.backend?.info?.protocol)>=4 && step.ref && MUTATING_UIA_ACTIONS.includes(step.action)) {
            const descriptor=refs.descriptorFor(exec?.agent?.session?.id,step.ref);
            if(!descriptor?.runtimeId)throw new Error('[WRITER_NO_RUNTIME_ID] re-observe before batch writes');
            const session=sessionKey(exec?.agent?.session?.id);
            const token=hostElements.tokenFor(descriptor.runtimeId,session,step.ref);
            const verdict=hostElements.authorize({token,session,generation:String(state.backend?.info?.generation??''),hwnd:Number(descriptor.windowHwnd)});
            if(elementAuthorityMode==='host' && !verdict.ok)throw new Error('['+verdict.code+'] batch element authority refused (action_sent=false)');
            const payload={action:step.action,hwnd:Number(descriptor.windowHwnd),automationId:descriptor.automationId,name:descriptor.name,controlType:descriptor.controlType,className:descriptor.className,index:0,value:step.value,text:step.text,prefix:step.prefix,suffix:step.suffix,selectionType:step.selection_type};
            if(Number(state.backend?.info?.protocol)>=5)step.elementAuthority={session,reference:step.ref+'#'+batchPermissionId+'/'+index,generation:descriptor.generation,descriptor,payload,ttlMs:1000};
            else {const p=await call(exec,'writerprepare',{session,reference:step.ref,generation:descriptor.generation,descriptor,payload},{timeoutMs:8000,retryRead:false});step.commitTicket=p.ticket;step.commitSession=session;preparedSteps.push(step);}
          }
          if(step.from_frame && registryMode==='host') {
            const action=String(step.action);let points;
            if(action==='drag'){
              if(step.from_last || step.continue_from){
                const known=dragHandles.get(String(exec?.agent?.session?.id??''));
                if(!known || (step.continue_from && step.continue_from!==known))throw new Error('[DRAG_HANDLE_MISSING] no owned current drag handle (action_sent=false)');
                step.continue_from=known;points=[{x:step.to_x,y:step.to_y}];
              }else points=step.path??[{x:step.from_x,y:step.from_y},{x:step.to_x,y:step.to_y}];
            }else points=[{x:step.x,y:step.y}];
            const prepared=await dispatchFrameAction(exec,{frameId:step.from_frame,hwnd:step.hwnd,action,points,prepareOnly:true,argsFor:ps=>({
              x:ps[0].x,y:ps[0].y,button:step.button,clicks:step.clicks,modifiers:step.modifiers,preferA11y:step.prefer_a11y,
              direction:step.direction,horizontal:['left','right'].includes(step.direction),durationMs:step.duration_ms,allowActivate:step.allow_activate===true,verifyContent:step.verify_content,allowWindows:step.allow_windows,
              ...(action==='drag'?(step.path?{path:ps}:step.continue_from?{fromLast:true,continueFrom:step.continue_from,toX:ps[0].x,toY:ps[0].y}:{fromX:ps[0].x,fromY:ps[0].y,toX:ps[1].x,toY:ps[1].y}):{})})});
            if(!prepared?.ok)throw new Error('['+(prepared?.code??'FRAME_PREPARE_FAILED')+'] '+(prepared?.reason??'no host frame transaction'));
            step.frameAuthority=prepared;
          }
        }
        // 瘦身（P2-3）：逐步 before 审计已删除——没有 `batch.step-gate.v1` 门、没有 journal 刷盘、没有
        // 每一步的 desktopBefore 采样、没有 before 行账。批次仍在每个写步骤真正派发**之前**做动作必需
        // 的复核：帧权威与元素权威。这两条判定直接决定"这一步能不能发"，不是审计，不能跟着一起删。
        //
        const workerSteps = [];
        const owners = [];
        const visibleSteps = [];
        let cursor;
        const maxGlideMs = Math.min(deadlineMs, callContextOf(exec)?.remainingMs() ?? deadlineMs) / steps.length;
        const WINDOW_LEVEL_UIA_ACTIONS = new Set(['restore', 'minimize', 'maximize', 'close']);
        for (const [index, rawStep] of steps.entries()) {
          const stepActionLower = String(rawStep?.action ?? '').toLowerCase();
          const hasStepSelector = rawStep?.ref !== undefined || rawStep?.automation_id !== undefined || rawStep?.name !== undefined || rawStep?.control_type !== undefined || rawStep?.class_name !== undefined;
          const step = WINDOW_LEVEL_UIA_ACTIONS.has(stepActionLower) && !hasStepSelector && Number(rawStep?.hwnd ?? 0) > 0
            ? { ...rawStep, control_type: 'Window' }
            : rawStep;
          const { action } = step;
          const dragging = action === 'drag' && !step.from_last && !step.continue_from;
          const start = dragging ? step.path?.[0] ?? { x: step.from_x, y: step.from_y }
            : ['move', 'click', 'scroll'].includes(action) ? step : null;
          // The worker validates a cited frame at its own step boundary, after any earlier writes.
          if (mouseGlideEnabled() && !step.from_frame && start && [start.x, start.y].every(Number.isFinite)) {
            cursor ??= await foregroundCursor(exec);
            const glides = foregroundGlideSteps(cursor, start.x, start.y, Math.max(0, maxGlideMs - 100));
            for (const glide of glides) {
              workerSteps.push(glide);
              owners.push(index);
            }
          }
          visibleSteps.push(workerSteps.length);
          workerSteps.push(step);
          owners.push(index);
          if (['drag', 'move', 'click', 'scroll'].includes(action)) {
            cursor = step.from_frame ? null : action === 'drag'
              ? step.path?.at(-1) ?? { x: step.to_x, y: step.to_y }
              : start && [start.x, start.y].every(Number.isFinite) ? { x: start.x, y: start.y } : null;
          }
        }
        for (const minimizedHwnd of minimizedFocusHwnds) {
          try {
            await call(exec, 'uiact', {
              action: 'restore',
              hwnd: minimizedHwnd,
              controlType: 'Window',
              index: 0,
            }, { interactive: true, timeoutMs: 5_000, retryRead: false });
          } catch {
            // Best-effort pre-restore before a batch focus step; proceed to the batch itself.
          }
        }
        const lastStep = steps.at(-1);
        const endsWithWait = String(lastStep?.action ?? '').toLowerCase() === 'wait' && Number(lastStep?.seconds ?? 0) > 0;
        const batchWindowRow = Number(spec.window ?? 0) > 0
          ? windowMemory.get(String(exec?.agent?.session?.id ?? ''), Number(spec.window))
          : null;
        const batchScale = wantsShot && typeof autoScaleForCapture === 'function'
          ? autoScaleForCapture(spec, { detail: imageDetailDefault, scale: args.scale, windowRow: batchWindowRow })
          : args.scale;
        result = await call(exec, 'batch', {
          steps: workerSteps,
          surface: spec.surface,
          settleMs: args.settle_ms ?? (endsWithWait ? 0 : Number(config?.defaultSettleMs ?? 50)),
          stabilityMs: args.stability_ms,
          stable: args.stable,
          screenshot: args.screenshot === true,
          evidence: args.evidence === true,
          stopOnWindowChange: args.stop_on_window_change !== false,
          expectedTransitions: Array.isArray(args.expected_transitions) ? args.expected_transitions : undefined,
          deadlineMs,
          // A trailing observation takes the same text configuration as a standalone read
          // (B1): the whole point is that "do these steps, then tell me what the field says"
          // does not need a second call. `text_target` is validated here as well, so a
          // contradictory target is refused before anything on the desktop is touched.
          state: args.state === undefined ? undefined : { ...args.state, text_target: normalizeTextTarget(args.state.text_target) },
          path: shotPath,
          scale: batchScale,
          format,
          // Where the captures point, and the condition the call waits for. Both are the
          // same thing the single-step tools take, spelled the way the worker reads it.
          window: spec.window,
          requireWindow: args.require_window === true ? true : undefined,
          display: spec.display,
          region: spec.region,
          regionSpace: spec.regionSpace,
          clip: spec.clip,
          // A step's own `timeout_ms` / `poll_ms` win; the batch-level ones are the default for
          // conditions that name none. `computer_actions` owns both spellings, so the
          // resolution happens here rather than in the worker.
          waitFor: args.wait_for === undefined ? undefined : {
            ...args.wait_for,
            timeout_ms: args.wait_for.timeout_ms ?? args.timeout_ms,
            poll_ms: args.wait_for.poll_ms ?? args.poll_ms,
          },
          // A step-level wait is forwarded as it is; the worker reads `timeout_ms`/`poll_ms`
          // off the step, and the step's own default is the same 30 s the schema documents.
        }, { interactive: true, timeoutMs: transportMs });
        committed = !result.canceled && !result.error && Number(result.failedAt) < 0;
        if (workerSteps.length !== steps.length) {
          const publicIndex = index => owners[index] ?? index;
          const visible = new Set(visibleSteps);
          const performed = result.performed ?? [];
          result = {
            ...result,
            performed: visibleSteps.filter(index => index < performed.length).map(index => performed[index]),
            failedAt: publicIndex(result.failedAt),
            progress: result.progress?.filter(row => visible.has(row.step)).map(row => ({ ...row, step: publicIndex(row.step) })),
            partialSteps: result.partialSteps?.filter(index => visible.has(index)).map(publicIndex),
            wroteSteps: result.wroteSteps?.filter(index => visible.has(index)).map(publicIndex),
            transitions: result.transitions?.map(row => ({ ...row, atStep: publicIndex(row.atStep) })),
            nextStep: publicIndex(result.nextStep),
            captureUsed: result.captureUsed && { ...result.captureUsed, stepIndex: publicIndex(result.captureUsed.stepIndex) },
          };
          result.count = result.performed.length;
        }
      } finally {
        if (!committed) for(const step of preparedSteps) await state.backend?.request('writerabort',{ticket:step.commitTicket,session:step.commitSession},{timeoutMs:500}).catch(()=>{});
      }
      // The batch's own captures use the pacing arguments above, and the queue time is what
      // the call spent waiting for the worker before any of it started.
      const queueMs = Number(result?.__bridgeTiming?.queueMs ?? 0);
      // §7.5: a batch that spent seconds waiting for the worker to start is not a batch whose
      // steps were slow, and the reply has to be able to say which of the two happened.
      const startMs = Number(result?.__bridgeTiming?.startMs ?? 0);
      const value = {
        performed: Array.isArray(result.performed) ? result.performed.map((line) => String(line)) : [],
        count: Number(result.count ?? 0),
        failedAt: Number(result.failedAt ?? -1),
      };
      // 方案 R6/R10：一批里"读能不能一起跑、写是不是必须排后面"是**计划出来的**，
      // 不是"恰好按参数顺序"。回执把那个决定写出来，调用方不必猜为什么第三步被推迟。
      {
        const planned = (Array.isArray(args?.steps) ? args.steps : []).map((step) => {
          const name = String(step?.action ?? '');
          return { name, kind: classifyCall(name, step) };
        });
        const plan = planParallelObservation({ components: planned });
        value.plan = {
          code: plan.code,
          waves: plan.waves,
          serialized: plan.serialized,
          reason: plan.reason,
          executedAs: 'sequential',
        };
      }
      if (typeof result.error === 'string' && result.error !== '') value.error = decorateFailure(result.error);
      if (result.canceled === true) value.canceled = true;
      // Running out of budget is its own fact (§5.7): the step that refused did so because the
      // call was over, not because its arguments were wrong, and the two call for different
      // next moves. `outOfBudget` is what the worker sets on the step that refused; the three
      // deadline numbers are measured, never clamped to the budget.
      if (typeof result.outOfBudget === 'boolean') value.outOfBudget = result.outOfBudget;
      if (typeof result.partial === 'boolean') value.partial = result.partial;
      if (Array.isArray(result.partialSteps) && result.partialSteps.length > 0) {
        value.partialSteps = result.partialSteps.map((n) => Number(n)).filter((n) => Number.isFinite(n));
      }
      // §5.2: what became of every step, not just the ones that "performed" something.
      if (Array.isArray(result.progress) && result.progress.length > 0) {
        value.progress = result.progress.map((one) => ({
          step: Number(one?.step ?? 0),
          action: String(one?.action ?? ''),
          state: String(one?.state ?? 'not-run'),
        }));
      }
      // 复核第 3 条 / K45 的权威链，批次这一半：**只有真的跑过的变更步骤**才花掉它的票。
      //
      // 之前一张票在批次里用几次都不会被花掉；现在按 worker 自己的 progress 结账——中止之后那些
      // `not-run` 的步骤，它们的 ref 仍然可用（它们没有改过任何东西）。`action_sent === false` 时
      // 整批什么都没发，一张都不花。
      if (stepRefVerdicts.some((one) => one !== null)) {
        const ranState = new Map();
        for (const one of Array.isArray(result.progress) ? result.progress : []) {
          ranState.set(Number(one?.step ?? -1), String(one?.state ?? 'not-run'));
        }
        const spent = [];
        for (const verdict of stepRefVerdicts) {
          if (verdict === null) continue;
          const step = steps[verdict.index];
          const action = String(step?.action ?? '').toLowerCase();
          if (!MUTATING_UIA_ACTIONS.includes(action)) continue;
          const state = ranState.get(verdict.index);
          // worker 的 progress 状态词是 completed / not-run / <失败状态>（见 New-BatchProgress）。
          // 没有 progress 的旧 worker 退回到"整批发出去了、而且没有在第 index 步之前中止"。
          const ran = state !== undefined
            ? state === 'completed' || state === 'ok' || state === 'performed'
            : result.action_sent !== false && (Number(result.failedAt ?? -1) < 0 || Number(result.failedAt) > verdict.index);
          if (!ran) continue;
          if (refs.consumeRef(verdict.ref) !== null) spent.push(verdict.index);
        }
        if (spent.length > 0) value.consumedRefs = spent;
      }
      if (result.observation !== null && result.observation !== undefined && result.observation.failed === true) {
        value.observation = {
          failed: true,
          error: String(result.observation.error ?? 'the observation at the end of the call failed'),
        };
        if (typeof result.observation.what === 'string' && result.observation.what !== '') value.observation.what = result.observation.what;
        if (typeof result.observation.note === 'string' && result.observation.note !== '') value.observation.note = result.observation.note;
      }
      if (Number.isFinite(Number(result.deadlineMs)) && Number(result.deadlineMs) > 0) value.deadlineMs = Number(result.deadlineMs);
      if (Number.isFinite(Number(result.overDeadlineMs)) && Number(result.overDeadlineMs) >= 0) value.overDeadlineMs = Number(result.overDeadlineMs);
      if (typeof result.deadlineMet === 'boolean') value.deadlineMet = result.deadlineMet;
      // The ActionReceipt (B07): what was sent, what happened, and where to continue are
      // three separate facts, and a failure that hides the first two is the kind a caller
      // retries blindly.
      if (typeof result.outcome === 'string' && result.outcome !== '') value.outcome = result.outcome;
      if (typeof result.action_sent === 'boolean') value.actionSent = result.action_sent;
      if (Array.isArray(result.wroteSteps)) value.wroteSteps = result.wroteSteps.map((n) => Number(n)).filter((n) => Number.isFinite(n));
      if (Number.isFinite(Number(result.nextStep)) && Number(result.nextStep) >= 0) value.nextStep = Number(result.nextStep);
      if (Array.isArray(result.transitions) && result.transitions.length > 0) {
        value.transitions = result.transitions.map((one) => {
          const entry = {
            atStep: Number(one?.atStep ?? 0),
            from: Number(one?.from ?? 0),
            to: Number(one?.to ?? 0),
            title: String(one?.title ?? ''),
            process: String(one?.process ?? ''),
            matchedBy: String(one?.matchedBy ?? ''),
          };
          if (typeof one?.note === 'string' && one.note !== '') entry.note = one.note;
          return entry;
        });
      }
      if (result.captureUsed !== null && result.captureUsed !== undefined) {
        const used = result.captureUsed;
        value.captureUsed = {
          from: String(used.from ?? 'step'),
          stepIndex: Number.isFinite(Number(used.stepIndex)) ? Number(used.stepIndex) : -1,
          afterLastWrite: used.afterLastWrite === true,
        };
        if (typeof used.note === 'string' && used.note !== '') value.captureUsed.note = used.note;
      }
      if (Array.isArray(result.waits) && result.waits.length > 0) {
        value.waits = result.waits.map((report) => {
          const one = {
            what: String(report?.what ?? ''),
            satisfied: report?.satisfied === true,
            waitedMs: Number(report?.waitedMs ?? 0),
            polls: Number(report?.polls ?? 0),
            timeoutMs: Number(report?.timeoutMs ?? 0),
            timeoutFrom: String(report?.timeoutFrom ?? 'explicit'),
            pollMs: Number(report?.pollMs ?? 0),
            observed: String(report?.observed ?? ''),
          };
          if (Number.isFinite(Number(report?.stableMs)) && Number(report.stableMs) > 0) one.stableMs = Number(report.stableMs);
          if (Number.isFinite(Number(report?.heldMs)) && Number(report.heldMs) >= 0 && one.stableMs !== undefined) one.heldMs = Number(report.heldMs);
          if (typeof report?.status === 'string' && report.status !== '') one.status = report.status;
          if (typeof report?.outcome === 'string' && report.outcome !== '') one.outcome = report.outcome;
          if (typeof report?.timeoutKind === 'string' && report.timeoutKind !== '') one.timeoutKind = report.timeoutKind;
          if (Number.isFinite(Number(report?.pollBackoffTo)) && Number(report.pollBackoffTo) > 0) one.pollBackoffTo = Number(report.pollBackoffTo);
          if (typeof report?.error === 'string' && report.error !== '') one.error = report.error;
          if (report?.window !== null && report?.window !== undefined) {
            one.window = {
              hwnd: Number(report.window.hwnd ?? 0),
              title: String(report.window.title ?? ''),
              process: String(report.window.process ?? ''),
              pid: Number(report.window.pid ?? 0),
            };
          }
          if (report?.control !== null && report?.control !== undefined) {
            const n = report.control;
            one.control = {
              depth: Number(n.depth ?? 0),
              name: String(n.name ?? ''),
              controlType: String(n.controlType ?? 'ControlType.Unknown'),
              automationId: String(n.automationId ?? ''),
      runtimeId: String(n.runtimeId ?? ''),
              className: String(n.className ?? ''),
              enabled: n.enabled === true,
              offscreen: n.offscreen === true,
              x: Number(n.x ?? 0),
              y: Number(n.y ?? 0),
              width: Number(n.width ?? 0),
              height: Number(n.height ?? 0),
              patterns: Array.isArray(n.patterns) ? n.patterns.map((p) => String(p)) : [],
              ref: String(n.ref ?? ''),
            };
          }
          return one;
        });
      }
      if (result.evidence !== null && result.evidence !== undefined) {
        value.evidence = {
          changed: result.evidence.changed === true,
          before: String(result.evidence.before ?? ''),
          after: String(result.evidence.after ?? ''),
          x: Number(result.evidence.x ?? 0),
          y: Number(result.evidence.y ?? 0),
          width: Number(result.evidence.width ?? 0),
          height: Number(result.evidence.height ?? 0),
        };
        if (result.evidence.reused === true) value.evidence.reused = true;
      }
      if (result.state !== null && result.state !== undefined) {
        // `searched` is the caller's intent, not something the backend reports: it is
        // what tells the model whether it is looking at a match list or a whole tree.
        const stateArgs = args.state ?? {};
        const searched = [stateArgs.filter, stateArgs.name, stateArgs.control_type, stateArgs.automation_id]
          .some((value) => typeof value === 'string' && value !== '');
        const state = stateValue(result.state, searched, undefined);
        markObservation(exec, `ui|${state.window.hwnd}|${state.mode}|batch-state|${JSON.stringify(args.state ?? {})}`, state);        // The batch's trailing read mints refs too, so the session owns them the same way
        // it owns the ones computer_ui returned.
        refs.noteSnapshot(exec?.agent?.session?.id, state.snapshot);
        // …and their descriptors, for the same reason as in computer_ui: without them the
        // pre-dispatch recheck has nothing to compare and silently skips.
        refs.noteDescriptors(exec?.agent?.session?.id, { hwnd: state.window.hwnd, processId: state.window.pid, processCreatedAt:result.state?.window?.processCreatedAt, view: result.state?.engine === 'com' ? 'uia' : String(result.state?.engine ?? 'uia') }, state.nodes);
        // 方案 §4.5：一批动作的收尾读也是一次树读，节点同样要能变成宿主元素 token。
        mintElementTokens(exec, { nodes: state.nodes ?? [], hwnd: state.window?.hwnd ?? 0, pid: state.window?.pid ?? 0,processCreatedAt:result.state?.window?.processCreatedAt });
        value.state = state;
      }
      if (result.shot !== null && result.shot !== undefined) {
        const shotMedia = result.shot.format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const admitStarted = Date.now();
        const admitted = await captureService.admit(ctx, result.shot.path, shotMedia, result.shot.format === 'jpeg' ? 'screen.jpg' : 'screen.png', exec?.agent?.session?.id, { context: callContextOf(exec) });
        const workerMs = Number(result.elapsedMs ?? 0);
        const admissionMs = Date.now() - admitStarted;
        value.shot = shotValue(result.shot, admitted);
        noteFrameGeometry(exec, value.shot.frame, args, value.shot);
        await reportAttachment(exec, result.shot, admitted);
        const timing = { workerMs, admitMs: admissionMs };
        if (queueMs > 0) timing.queueMs = Math.round(queueMs);
        if (startMs > 0) timing.startMs = Math.round(startMs);
        value.timing = timing;
      } else if (Number.isFinite(result.elapsedMs)) {
        const timing = { workerMs: Number(result.elapsedMs), admitMs: 0 };
        if (queueMs > 0) timing.queueMs = Math.round(queueMs);
        if (startMs > 0) timing.startMs = Math.round(startMs);
        value.timing = timing;
      }
      // 方案 P1-9：回执预算的结算。`performed` 里过长的一行移到 artifact，回执里保留指针、条数与
      // 字节数；没有 artifact 可写时如实报 storeError，而不是把那行悄悄丢掉。
      const receiptBudget = Number.isFinite(Number(args.max_chars)) ? Number(args.max_chars) : Number(config?.actionsReceiptMaxChars);
      if (!Number.isFinite(receiptBudget) || receiptBudget <= 0) return value;
      const compacted = compactReceipt({ value, maxChars: receiptBudget });
      const settlement = { movedLines: compacted.movedLines, movedBytes: compacted.movedBytes, inlineBytes: compacted.inlineBytes };
      if (compacted.movedLines > 0) {
        try {
          const stored = await artifacts.put({ text: compacted.artifactText, sessionKey: String(exec?.agent?.session?.id ?? ''), name: 'receipt-detail' });
          settlement.artifact = { id: stored.id, url: `${ROUTE}/artifact?id=${stored.id}`, bytes: stored.bytes, expiresAt: stored.expiresAt, records: stored.records };
        } catch (artifactFailure) {
          settlement.storeError = String(artifactFailure?.message ?? artifactFailure);
        }
      }
      compacted.value.receipt = settlement;
      return compacted.value;
    },
    // 方案 v2.1 §5.3：写通道**显式**声明独占——游戏短动作也走同一条通道。写成声明而不是「恰好没写」，
    // 是为了让平台屏障成为注册表上的事实：别人复制粘贴一个 true 也不会静默改掉先写后采样的顺序。
    isConcurrencySafe: isExclusiveWrite,
  })));

  safeRegister(defineGatedTracedTool({
    name: 'computer_click',
    description:
      '在屏幕绝对坐标上点击。默认先试无障碍：落点下若有可按控件，就走 UI Automation 调用——更可靠、不动鼠标、连桌面不肯抬起的窗口也能用。`prefer_a11y: false` 强制合成点击。坐标是虚拟桌面像素。需要 电脑操作。',
    parameters: {
      x: { type: 'integer', required: true, description: 'Absolute screen x in virtual-desktop pixels.' },
      y: { type: 'integer', required: true, description: 'Absolute screen y in virtual-desktop pixels.' },
      button: { type: 'string', description: "Mouse button: 'left' (default), 'right', or 'middle'." },
      clicks: { type: 'integer', description: 'Click count: 1 (default), 2 for a double click, 3 for a triple click.' },
      modifiers: { type: 'string', description: "A '+' separated chord held down for the duration of the click, e.g. 'ctrl' to add to a selection or 'shift' to extend one. Released afterwards even if the click fails.", },
      prefer_a11y: { type: 'boolean', description: 'Try the accessibility press first when a pressable control is under the point (default true). A chorded or multi-click is always a real click — there is no accessibility equivalent.' },
      allow_activate: { type: 'boolean', description: '配合 `from_frame`：落点下是另一个进程（目标被盖住）时，把目标窗口提到前面一次、再看一眼，然后才决定是否拒绝（默认 false）。`frame.recovered` 说明是否用到了它。' },
      verify_content: { type: 'boolean', description: 'With `from_frame`: set false to skip the content check against what the surface looks like now — an animated surface always reads as changed. Default true.' },
      allow_windows: { type: 'array', items: { type: 'integer' }, description: '配合 `from_frame`：这次点击允许落在哪些句柄上——你预期的对话框或第二个窗口。落点下其它任何窗口（包括同进程的另一个窗口）都以 `[TARGET_OCCLUDED]` 拒绝；`frame.guard` 说明是那条规则放行的。' },
      from_frame: { type: 'string', description: 'A frame id from computer_screenshot: x and y are pixels *in that image*, projected for you. The frame is checked first — gone, re-owned or moved so far that the point falls outside it is refused rather than clicked.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
          clicks: { type: 'integer', required: true },
          button: { type: 'string', required: true },
          via: { type: 'string', required: true },
          modifiers: { type: 'string' },
          frame: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              fromImage: {
                type: 'object', additionalProperties: false, required: true,
                properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } },
              },
              projected: {
                type: 'object', additionalProperties: false, required: true,
                properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } },
              },
              scale: { type: 'number', required: true },
              source: { type: 'string', required: true },
              drift: { type: 'integer' },
              note: { type: 'string' },
              mapping: { type: 'string', description: "Which transform projected this point: 'encoded-1:1' when the delivered image is the encoded one, 'attached-rescaled(...)' when the host resized it on the way to the model, or 'attached-ignored(...)' when the reported size could not be a rescale of this capture." },
              guard: { type: 'string', description: "Why the point was allowed: 'root' (the target window, or a child of it), 'owned-by-target' (a dialog or popup menu that belongs to the target), 'allowed-transition' (a window this call named in allow_windows), 'uia-agrees' (the accessibility element under the point belongs to the target window although WindowFromPoint named something else), 'unavailable' (nothing could be read under the point, so it was not verified) or 'no-target' (a screen frame names no window). A point covered by a different window of the *same process* is not in this list — it is refused as [TARGET_OCCLUDED], because a shared pid does not make it the same window." },
              recovered: { type: 'boolean', description: 'True when the target window had to be brought forward once for this point to be legal — set only when allow_activate was asked for and the guard had seen another process under the point.' },
            },
          },
          element: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', required: true },
              controlType: { type: 'string', required: true },
              automationId: { type: 'string', required: true },
            },
          },
        },
      },
      render: (_args, value) => {
        const chord = value.modifiers === undefined ? '' : `${value.modifiers}+`;
        if (value.via === 'a11y') {
          const element = value.element ?? { name: '', controlType: 'ControlType.Unknown', automationId: '' };
          const type = element.controlType.replace('ControlType.', '');
          const label = element.name ? `"${element.name}"` : `(unnamed ${type})`;
          return [{ type: 'text', text: `Pressed the ${type} ${label} at (${value.x}, ${value.y}) through UI Automation.` }];
        }
        return [{ type: 'text', text: `${value.button} ${chord}click x${value.clicks} at (${value.x}, ${value.y}).` }];
      },
    },
    async execute(args, exec) {
      // A frame id that is present but empty is not "no frame given": the caller meant to
      // cite one and the value did not survive. Falling back to absolute coordinates
      // instead is a substitution nobody notices until the wrong thing has been clicked.
      if (typeof args.from_frame === 'string' && args.from_frame.trim() === '') {
        throw new Error('[BAD_REQUEST] from_frame was given but is empty; pass the frame id from computer_screenshot, or omit it entirely to use absolute coordinates.');
      }
      refs.assertFrameOwnership(exec?.agent?.session?.id, args.from_frame);
      // 方案 P1-4.6 第 4 步：这一帧属于本会话吗？记录够新吗？（严格模式下还要求记了窗口与几何。）
      // 判定不动桌面、不发输入；失败就是拒绝，不夹取坐标、也不退回绝对坐标。
      assertFrameUsable(exec, args.from_frame);
      if (!args.from_frame) {
        const uia = args.prefer_a11y !== false && (args.clicks ?? 1) === 1 && (args.button ?? 'left') === 'left' && !args.modifiers;
        await glideForegroundCursor(exec, args.x, args.y, { uia });
      }
      // 方案 §4.4 / W04：这一帧有宿主权威 token、而 worker 也支持两段提交时，坐标动作走 prepare→commit。
      // `null` = 这一代不支持（不是"降级"）：那就继续走原来那条已被验证的单段路径。
      const transactional = typeof args.from_frame === 'string' && args.from_frame.trim() !== ''
        ? await dispatchFrameAction(exec, {
          frameId: args.from_frame,
          hwnd: Number(args.hwnd ?? 0),
          action: 'click',
          points: [{ x: args.x, y: args.y }],
          // 投影后的桌面点由 helper 交回来；其余参数原样带过去。
          argsFor: ([desktop]) => ({
            button: args.button ?? 'left',
            clicks: args.clicks ?? 1,
            ...(typeof args.modifiers === 'string' ? { modifiers: args.modifiers } : {}),
            ...(args.prefer_a11y === undefined ? {} : { preferA11y: args.prefer_a11y }),
            ...(args.allow_activate === true ? { allowActivate: true } : {}),
            ...(args.verify_content === false ? { verifyContent: false } : {}),
            ...(Array.isArray(args.allow_windows) && args.allow_windows.length > 0 ? { allowWindows: args.allow_windows.map((one) => Number(one)) } : {}),
            x: desktop.x,
            y: desktop.y,
          }),
        })
        : null;
      if (transactional !== null && transactional.ok !== true) {
        throw new Error(`[${transactional.code}] ${transactional.reason} (action_sent=${transactional.delivery === 'unknown' ? 'unknown' : 'false'}, recovery=${transactional.delivery === 'unknown' ? 'computer_screenshot' : 'computer_screenshot'})`);
      }
      const result = transactional !== null
        ? { ...transactional.result, frame: transactional.frame }
        : await call(exec, 'click', {
        x: args.x,
        y: args.y,
        fromFrame: args.from_frame,
        button: args.button ?? 'left',
        clicks: args.clicks ?? 1,
        modifiers: args.modifiers,
        preferA11y: args.prefer_a11y,
        allowActivate: args.allow_activate === true ? true : undefined,
        verifyContent: args.verify_content === false ? false : undefined,
        allowWindows: Array.isArray(args.allow_windows) && args.allow_windows.length > 0 ? args.allow_windows.map((one) => Number(one)) : undefined,
      }, { interactive: true });
      // Map explicitly: the backend also reports an event count, and the declared
      // output schema rejects any property it does not name.
      const value = {
        x: Number(result.x),
        y: Number(result.y),
        clicks: Number(result.clicks),
        button: String(result.button ?? 'left'),
        via: String(result.via ?? 'mouse'),
      };
      if (typeof result.modifiers === 'string' && result.modifiers !== '') value.modifiers = result.modifiers;
      // Which frame the coordinates came from, and where they landed: the caller handed
      // over image pixels, so it should get back the screen pixels it actually clicked.
      if (result.frame !== null && result.frame !== undefined) {
        value.frame = {
          id: String(result.frame.id ?? ''),
          fromImage: { x: Number(result.frame.fromImage?.x ?? 0), y: Number(result.frame.fromImage?.y ?? 0) },
          projected: { x: Number(result.frame.projected?.x ?? 0), y: Number(result.frame.projected?.y ?? 0) },
          scale: Number(result.frame.scale ?? 1),
          source: String(result.frame.source ?? ''),
        };
        if (Number.isFinite(result.frame.drift) && Number(result.frame.drift) > 0) value.frame.drift = Number(result.frame.drift);
        if (typeof result.frame.note === 'string' && result.frame.note !== '') value.frame.note = String(result.frame.note);
        if (typeof result.frame.mapping === 'string' && result.frame.mapping !== '') value.frame.mapping = String(result.frame.mapping);
        if (typeof result.frame.guard === 'string' && result.frame.guard !== '') value.frame.guard = String(result.frame.guard);
        if (result.frame.recovered === true) value.frame.recovered = true;
      }
      if (value.via === 'a11y' && result.element !== null && result.element !== undefined) {
        value.element = {
          name: String(result.element.name ?? ''),
          controlType: String(result.element.controlType ?? 'ControlType.Unknown'),
          automationId: String(result.element.automationId ?? ''),
        };
      }
      return value;
    },
  }));

  // 每个会话最近一次拖拽的句柄（§8 的"接着画"）：只为在派发前拒绝确定性的错，不参与定位。
  const dragHandles = new Map();

  safeRegister(defineGatedTracedTool({
    name: 'computer_drag',
    description:
      '在一处按下左键、移到另一处、松开——用于选文本、移动窗口或拖滑块。给 `path` 而不是四个坐标，就沿一条形状拖（画一笔、绕某物框选、把它放到目标上）。坐标是虚拟桌面像素。需要 电脑操作。',
    parameters: {
      from_x: { type: 'integer', description: 'Absolute start x (or an image pixel when `from_frame` is set). Required unless `path` is given.' },
      from_y: { type: 'integer', description: 'Absolute start y (or an image pixel when `from_frame` is set). Required unless `path` is given.' },
      to_x: { type: 'integer', description: 'Absolute end x (or an image pixel when `from_frame` is set). Required unless `path` is given.' },
      to_y: { type: 'integer', description: 'Absolute end y (or an image pixel when `from_frame` is set). Required unless `path` is given.' },
      from_last: { type: 'boolean', description: '从本会话上一次拖拽的终点开始，而不是再给 from_x/from_y——用来接着画第二笔，不必先找回第一笔的位置。这时只需要终点坐标。句柄会过期，过期了就拒绝，而不是从一个猜出来的点继续。' },
      continue_from: { type: 'string', description: 'The `handle` from an earlier drag receipt: same as `from_last` but for that specific drag. A handle that is not the most recent one, or is past its lifetime, is refused (`DRAG_HANDLE_MISSING` / `DRAG_HANDLE_STALE`).' },
      path: {
        type: 'array',
        description: 'The waypoints to drag through, as `{x, y}` in the space the four coordinates use (screen pixels, or image pixels with `from_frame`). Two to 64 points; duplicates are dropped and the gesture sampled smoothly, so a point every few pixels is not needed. Excludes the four corners.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            x: { type: 'integer', required: true },
            y: { type: 'integer', required: true },
          },
        },
      },
      duration_ms: { type: 'integer', description: 'How long the whole gesture takes, 100–5000 (default 400). The motion is spread over the path by arc length, so a long and a short segment each get the time they need. Ignored by the two-point form, which uses its own pacing.' },
      modifiers: { type: 'string', description: "A '+' separated chord held across the whole gesture, e.g. 'shift' to extend a selection or 'ctrl' to copy rather than move. A drag has no accessibility equivalent, so this is the only way to express it." },
      allow_activate: { type: 'boolean', description: 'With `from_frame`: allow one attempt at bringing the target window forward when the guard finds another process under the start point (default false).' },
      verify_content: { type: 'boolean', description: 'With `from_frame`: set false to skip the content check on an old frame (an animated surface always reads as changed). Default true.' },
      allow_windows: { type: 'array', items: { type: 'integer' }, description: "With `from_frame`: window handles this drag may land on besides the frame's own — see computer_click for the occlusion rule. Both ends are checked." },
      from_frame: { type: 'string', description: 'A frame id from computer_screenshot — see computer_click.from_frame. Both ends are projected before anything moves, so a stale frame refuses the whole gesture instead of half-executing it.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          from: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
          to: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
          handle: { type: 'string', description: 'The handle for this drag (8.txt §8)：把它交给下一次 computer_drag 的 `continue_from` 就能接着画，省掉重新定位起点。短时有效，过期或不是最近一个都会被拒绝。' },
          path: {
            type: 'object',
            additionalProperties: false,
            description: 'Present when the gesture followed a path rather than a straight line.',
            properties: {
              points: { type: 'integer', required: true, description: 'Waypoints after duplicates were dropped.' },
              samples: { type: 'integer', required: true, description: 'Mouse moves the gesture actually walked the path in.' },
              durationMs: { type: 'integer', required: true },
              paceMs: { type: 'integer', required: true, description: 'Delay between two samples, derived from duration_ms.' },
            },
          },
          modifiers: { type: 'string' },
          frame: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              fromImage: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
              projected: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
              scale: { type: 'number', required: true },
              source: { type: 'string', required: true },
              drift: { type: 'integer' },
              note: { type: 'string' },
              mapping: { type: 'string', description: "Which transform projected this point: 'encoded-1:1' when the delivered image is the encoded one, 'attached-rescaled(...)' when the host resized it on the way to the model, or 'attached-ignored(...)' when the reported size could not be a rescale of this capture." },
              guard: { type: 'string', description: "Why the point was allowed: 'root' (the target window, or a child of it), 'owned-by-target' (a dialog or popup menu that belongs to the target), 'allowed-transition' (a window this call named in allow_windows), 'uia-agrees' (the accessibility element under the point belongs to the target window although WindowFromPoint named something else), 'unavailable' (nothing could be read under the point, so it was not verified) or 'no-target' (a screen frame names no window). A point covered by a different window of the *same process* is not in this list — it is refused as [TARGET_OCCLUDED], because a shared pid does not make it the same window." },
              recovered: { type: 'boolean', description: 'True when the target window had to be brought forward once for this point to be legal — set only when allow_activate was asked for and the guard had seen another process under the point.' },
              // 一条 path 会投影多个点，而"只验了两端"与"每一个点都验了"在回执里必须能分开：
              // 没有这个字段，调用方无法判断中间那一段是不是被跳过了。
              points: {
                type: 'array',
                description: 'Every waypoint of the path, projected: `fromImage` is the pixel in the capture, `projected` is the desktop point the landing check saw.',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    fromImage: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
                    projected: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.path === undefined
          ? `Dragged ${value.modifiers === undefined ? '' : `${value.modifiers}+`}from (${value.from.x}, ${value.from.y}) to (${value.to.x}, ${value.to.y}).`
          : `Dragged ${value.modifiers === undefined ? '' : `${value.modifiers}+`}through ${value.path.points} waypoint(s) (${value.path.samples} mouse moves, ${value.path.durationMs} ms) from (${value.from.x}, ${value.from.y}) to (${value.to.x}, ${value.to.y}).`}${value.frame === undefined ? '' : ` (from frame ${value.frame.id}: image (${value.frame.fromImage.x},${value.frame.fromImage.y}) -> screen (${value.frame.projected.x},${value.frame.projected.y})${value.frame.note === undefined ? '' : `; ${value.frame.note}`})`}${value.handle === undefined ? '' : `\n这段的落点已记为句柄 ${value.handle}：接着画就用 continue_from: "${value.handle}"（或 from_last: true），句柄过期会被拒而不是猜一个点。`}`,
      }],
    },
    async execute(args, exec) {
      // The grant comes before everything else: a session that never turned 电脑操作 on should
      // hear that, not a complaint about the shape of arguments it was never allowed to use.
      requireGrant(exec);
      refs.assertFrameOwnership(exec?.agent?.session?.id, args.from_frame);
      assertFrameUsable(exec, args.from_frame);
      const hasPath = Array.isArray(args.path) && args.path.length > 0;
      // §8 后半：起点可以来自上一次拖拽的落点，这时四个角点里只有终点是必需的。
      const continueFromLast = args.from_last === true || (typeof args.continue_from === 'string' && args.continue_from !== '');

      const corners = ['from_x', 'from_y', 'to_x', 'to_y'];
      if (hasPath) {
        const alsoCorners = corners.filter((name) => args[name] !== undefined);
        if (alsoCorners.length > 0) {
          throw new Error(`[BAD_REQUEST] computer_drag takes either \`path\` or ${corners.join('/')}, not both: a path already names where the gesture starts and ends (got ${alsoCorners.join(', ')} as well).`);
        }
        if (args.path.length < 2) throw new Error('[BAD_REQUEST] a drag path needs at least two points.');
        if (args.path.length > 64) throw new Error(`[BAD_REQUEST] a drag path takes at most 64 points (got ${args.path.length}); simplify it — the gesture is sampled smoothly, so vertices every few pixels are not needed.`);
        for (const [index, point] of args.path.entries()) {
          if (point === null || typeof point !== 'object' || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) {
            throw new Error(`[BAD_REQUEST] drag path point ${index} needs numeric x and y.`);
          }
        }
      } else {
        const required = continueFromLast ? ['to_x', 'to_y'] : corners;
        const missing = required.filter((name) => !Number.isFinite(Number(args[name])));
        if (missing.length > 0) {
          throw new Error(`[BAD_REQUEST] computer_drag needs ${missing.join(', ')} — or a \`path\` of waypoints instead.`);
        }
      }      // 句柄校验放在**派发之前**：没有句柄却要"接着画"是个确定性错误，没有必要让 worker 先起一次
      // 桌面调用再失败。`[DRAG_HANDLE_MISSING]` 与 `action_sent=false` 是给调用方的两个明确信号。
      if (continueFromLast) {
        const key = String(exec?.agent?.session?.id ?? '');
        const known = dragHandles.get(key);
        const asked = typeof args.continue_from === 'string' && args.continue_from !== '' ? args.continue_from : '';
        if (known === undefined) {
          throw new Error('[DRAG_HANDLE_MISSING] no drag has been performed in this session yet, so there is nothing to continue from; nothing was sent (action_sent=false). Call computer_drag with from_x/from_y first.');
        }
        if (asked !== '' && asked !== known) {
          throw new Error(`[DRAG_HANDLE_MISSING] ${asked} is not the most recent one (the handle you can continue from is ${known}); nothing was sent (action_sent=false). Handles are short-lived: after a while, or after another drag, the old one is refused rather than guessed.`);
        }
      }
      // 方案 §4.4 / W04：有宿主 token 且 worker 支持两段提交时，drag 也走 prepare→commit。
      // 起点与终点（或整条 `path`）**两端分别验证**：一个越界点就整体拒绝，不做"夹到边上"。
      // `from_last` / `continue_from` 仍然留在单段路径：那种手势的起点是上一次拖拽留下的桌面点，
      // 宿主这一侧没有它的图内像素，不能假装有一个可以对上的 `framePoint`。
      const dragPoints = hasPath
        ? args.path.map((point) => ({ x: Number(point.x), y: Number(point.y) }))
        : (continueFromLast ? [{x:Number(args.to_x),y:Number(args.to_y)}] : [{ x: Number(args.from_x), y: Number(args.from_y) }, { x: Number(args.to_x), y: Number(args.to_y) }]);
      if (!args.from_frame && !continueFromLast) await glideForegroundCursor(exec, dragPoints[0].x, dragPoints[0].y);
      const transactional = typeof args.from_frame === 'string' && args.from_frame.trim() !== '' && dragPoints !== null
        ? await dispatchFrameAction(exec, {
          frameId: args.from_frame,
          hwnd: Number(args.hwnd ?? 0),
          action: 'drag',
          points: dragPoints,
          argsFor: (desktopPoints) => {
            const base = {
              durationMs: args.duration_ms,
              ...(typeof args.modifiers === 'string' ? { modifiers: args.modifiers } : {}),
              ...(args.allow_activate === true ? { allowActivate: true } : {}),
              ...(args.verify_content === false ? { verifyContent: false } : {}),
              ...(Array.isArray(args.allow_windows) && args.allow_windows.length > 0 ? { allowWindows: args.allow_windows.map((one) => Number(one)) } : {}),
            };
            return hasPath
              ? { ...base, path: desktopPoints.map((one) => ({ x: one.x, y: one.y })) }
              : (continueFromLast ? {...base,fromLast:true,continueFrom:dragHandles.get(String(exec?.agent?.session?.id??'')),toX:desktopPoints[0].x,toY:desktopPoints[0].y} : { ...base, fromX: desktopPoints[0].x, fromY: desktopPoints[0].y, toX: desktopPoints[1].x, toY: desktopPoints[1].y });
          },
        })
        : null;
      if (transactional !== null && transactional.ok !== true) {
        throw new Error(`[${transactional.code}] ${transactional.reason} (action_sent=${transactional.delivery === 'unknown' ? 'unknown' : 'false'}, recovery=computer_screenshot)`);
      }
      const result = transactional !== null
        ? { ...transactional.result, frame: transactional.frame }
        : await call(exec, 'drag', {
        fromX: hasPath || continueFromLast ? undefined : args.from_x,
        fromY: hasPath || continueFromLast ? undefined : args.from_y,
        toX: hasPath ? undefined : args.to_x,
        toY: hasPath ? undefined : args.to_y,
        fromLast: continueFromLast ? true : undefined,
        continueFrom: typeof args.continue_from === 'string' && args.continue_from !== '' ? args.continue_from : undefined,
        path: hasPath ? args.path.map((point) => ({ x: Number(point.x), y: Number(point.y) })) : undefined,
        durationMs: args.duration_ms,
        fromFrame: args.from_frame,
        modifiers: args.modifiers,
        allowActivate: args.allow_activate === true ? true : undefined,
        verifyContent: args.verify_content === false ? false : undefined,
        allowWindows: Array.isArray(args.allow_windows) && args.allow_windows.length > 0 ? args.allow_windows.map((one) => Number(one)) : undefined,
      }, { interactive: true });
      // `steps` from the backend is not declared, so it is dropped here.
      const value = { from: { x: Number(result.from.x), y: Number(result.from.y) }, to: { x: Number(result.to.x), y: Number(result.to.y) } };
      if (result.path !== null && result.path !== undefined) {
        value.path = {
          points: Number(result.path.points ?? 0),
          samples: Number(result.path.samples ?? 0),
          durationMs: Number(result.path.durationMs ?? 0),
          paceMs: Number(result.path.paceMs ?? 0),
        };
      }
      if (typeof result.modifiers === 'string' && result.modifiers !== '') value.modifiers = result.modifiers;
      // §8 后半：回执把句柄交回调用方，下一次就能用它（或 from_last）接着画。
      if (typeof result.handle === 'string' && result.handle !== '') {
        value.handle = result.handle;
        // 记下来，下一次 from_last / continue_from 才有的可接（也只接这一个）。
        dragHandles.set(String(exec?.agent?.session?.id ?? ''), result.handle);
      }
      if (result.frame !== null && result.frame !== undefined) {
        value.frame = {
          id: String(result.frame.id ?? ''),
          fromImage: { x: Number(result.frame.fromImage?.x ?? 0), y: Number(result.frame.fromImage?.y ?? 0) },
          projected: { x: Number(result.frame.projected?.x ?? 0), y: Number(result.frame.projected?.y ?? 0) },
          scale: Number(result.frame.scale ?? 1),
          source: String(result.frame.source ?? ''),
        };
        if (Number.isFinite(result.frame.drift) && Number(result.frame.drift) > 0) value.frame.drift = Number(result.frame.drift);
        if (typeof result.frame.note === 'string' && result.frame.note !== '') value.frame.note = String(result.frame.note);
        if (typeof result.frame.mapping === 'string' && result.frame.mapping !== '') value.frame.mapping = String(result.frame.mapping);
        if (typeof result.frame.guard === 'string' && result.frame.guard !== '') value.frame.guard = String(result.frame.guard);
        if (result.frame.recovered === true) value.frame.recovered = true;
        // 多点的投影结果原样带回去：调用方据此判断"每一个点都验过"，还是只验了两端。
        if (Array.isArray(result.frame.points) && result.frame.points.length > 0) {
          value.frame.points = result.frame.points.map((one) => ({
            fromImage: { x: Number(one?.fromImage?.x ?? 0), y: Number(one?.fromImage?.y ?? 0) },
            projected: { x: Number(one?.projected?.x ?? 0), y: Number(one?.projected?.y ?? 0) },
          }));
        }
      }
      return value;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_scroll',
    description:
      'Scroll the mouse wheel, optionally after moving the pointer over the surface to scroll. Requires 电脑操作.',
    parameters: {
      direction: { type: 'string', required: true, description: "Scroll direction: 'up', 'down', 'left', or 'right'." },
      clicks: { type: 'integer', description: 'Number of wheel notches, 1 to 20 (default 3).' },
      x: { type: 'integer', description: 'Optional absolute x to move the pointer to first (or an image pixel when `from_frame` is set).' },
      y: { type: 'integer', description: 'Optional absolute y to move the pointer to first (or an image pixel when `from_frame` is set).' },
      from_frame: { type: 'string', description: 'A frame id from computer_screenshot — see computer_click.from_frame. The wheel goes to whatever is under the pointer, so this is how a scroll is aimed at a panel measured on a capture.' },
      allow_activate: { type: 'boolean', description: 'With `from_frame`: allow one attempt at bringing the target window forward when the guard finds another process under the point (default false).' },
      verify_content: { type: 'boolean', description: 'With `from_frame`: set false to skip the content check on an old frame (an animated surface always reads as changed). Default true.' },
      allow_windows: { type: 'array', items: { type: 'integer' }, description: "With `from_frame`: window handles this scroll may aim at besides the frame's own — see computer_click for the occlusion rule." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          direction: { type: 'string', required: true },
          clicks: { type: 'integer', required: true },
          horizontal: { type: 'boolean', required: true },
          frame: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              fromImage: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
              projected: { type: 'object', additionalProperties: false, required: true, properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } } },
              scale: { type: 'number', required: true },
              source: { type: 'string', required: true },
              drift: { type: 'integer' },
              note: { type: 'string' },
              mapping: { type: 'string', description: "Which transform projected this point: 'encoded-1:1' when the delivered image is the encoded one, 'attached-rescaled(...)' when the host resized it on the way to the model, or 'attached-ignored(...)' when the reported size could not be a rescale of this capture." },
              guard: { type: 'string', description: "Why the point was allowed: 'root' (the target window, or a child of it), 'owned-by-target' (a dialog or popup menu that belongs to the target), 'allowed-transition' (a window this call named in allow_windows), 'uia-agrees' (the accessibility element under the point belongs to the target window although WindowFromPoint named something else), 'unavailable' (nothing could be read under the point, so it was not verified) or 'no-target' (a screen frame names no window). A point covered by a different window of the *same process* is not in this list — it is refused as [TARGET_OCCLUDED], because a shared pid does not make it the same window." },
              recovered: { type: 'boolean', description: 'True when the target window had to be brought forward once for this point to be legal — set only when allow_activate was asked for and the guard had seen another process under the point.' },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Scrolled ${value.direction} by ${value.clicks} notches.` }],
    },
    async execute(args, exec) {
      refs.assertFrameOwnership(exec?.agent?.session?.id, args.from_frame);
      assertFrameUsable(exec, args.from_frame);
      const direction = String(args.direction ?? 'down').toLowerCase();
      const horizontal = direction === 'left' || direction === 'right';
      const clicks = Math.min(20, Math.max(1, args.clicks ?? 3));
      // 滚动位置也能是"图上的某个点"。有宿主 token 时同样两段提交；没有坐标（滚在指针当前位置）时
      // 就没有落点可核，继续走单段路径。
      const scrollPoint = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))
        ? { x: Number(args.x), y: Number(args.y) }
        : null;
      if(args.from_frame && scrollPoint===null && registryMode==='host')throw new Error('[POINT_REQUIRED] scrolling from an image requires x/y in that image (action_sent=false)');
      if (!args.from_frame && scrollPoint) await glideForegroundCursor(exec, scrollPoint.x, scrollPoint.y);
      const transactional = typeof args.from_frame === 'string' && args.from_frame.trim() !== '' && scrollPoint !== null
        ? await dispatchFrameAction(exec, {
          frameId: args.from_frame,
          hwnd: Number(args.hwnd ?? 0),
          action: 'scroll',
          points: [scrollPoint],
          argsFor: ([desktop]) => ({
            direction,
            clicks,
            horizontal,
            x: desktop.x,
            y: desktop.y,
            ...(args.allow_activate === true ? { allowActivate: true } : {}),
            ...(args.verify_content === false ? { verifyContent: false } : {}),
            ...(Array.isArray(args.allow_windows) && args.allow_windows.length > 0 ? { allowWindows: args.allow_windows.map((one) => Number(one)) } : {}),
          }),
        })
        : null;
      if (transactional !== null && transactional.ok !== true) {
        throw new Error(`[${transactional.code}] ${transactional.reason} (action_sent=${transactional.delivery === 'unknown' ? 'unknown' : 'false'}, recovery=computer_screenshot)`);
      }
      const result = transactional !== null
        ? { ...transactional.result, frame: transactional.frame }
        : await call(exec, 'scroll', { direction, clicks, horizontal, x: args.x, y: args.y, fromFrame: args.from_frame, allowActivate: args.allow_activate === true ? true : undefined, verifyContent: args.verify_content === false ? false : undefined, allowWindows: Array.isArray(args.allow_windows) && args.allow_windows.length > 0 ? args.allow_windows.map((one) => Number(one)) : undefined }, { interactive: true });
      const value = { direction: result.direction, clicks: result.clicks, horizontal: result.horizontal };
      if (result.frame !== null && result.frame !== undefined) {
        value.frame = {
          id: String(result.frame.id ?? ''),
          fromImage: { x: Number(result.frame.fromImage?.x ?? 0), y: Number(result.frame.fromImage?.y ?? 0) },
          projected: { x: Number(result.frame.projected?.x ?? 0), y: Number(result.frame.projected?.y ?? 0) },
          scale: Number(result.frame.scale ?? 1),
          source: String(result.frame.source ?? ''),
        };
        if (Number.isFinite(result.frame.drift) && Number(result.frame.drift) > 0) value.frame.drift = Number(result.frame.drift);
        if (typeof result.frame.note === 'string' && result.frame.note !== '') value.frame.note = String(result.frame.note);
        if (typeof result.frame.mapping === 'string' && result.frame.mapping !== '') value.frame.mapping = String(result.frame.mapping);
        if (typeof result.frame.guard === 'string' && result.frame.guard !== '') value.frame.guard = String(result.frame.guard);
        if (result.frame.recovered === true) value.frame.recovered = true;
      }
      return value;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_type',
    description:
      'Type text into whatever currently has keyboard focus, using Unicode input so any language works. Focus the target field first. For a known focus/type/key sequence use computer_actions and request a trailing observation, saving model round trips. Requires 电脑操作.',
    parameters: {
      text: { type: 'string', required: true, description: 'The exact text to type. Newlines press Enter.' },
      into_hwnd: { type: 'integer', description: 'Only send if this window (an hwnd from computer_windows) would receive it. A dialog that appeared since the last click is how text ends up in the wrong place; with this set a mismatch is refused before anything is sent.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          typed: { type: 'integer', required: true },
          foreground: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Typed ${value.typed} characters into ${value.foreground}.` }],
    },
    async execute(args, exec) {
      const result = await call(exec, 'type', { text: args.text, intoHwnd: args.into_hwnd }, { interactive: true });
      const fg = result.foreground ?? {};
      return { typed: result.typed, foreground: `${fg.title ? `"${fg.title}"` : '(untitled window)'}${fg.process ? ` [${fg.process}]` : ''}` };
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_key',
    description:
      "Press a key or key chord on the keyboard focus, e.g. 'enter', 'esc', 'tab', 'ctrl+c', 'ctrl+shift+t', 'alt+f4', 'win'. Prefer computer_actions when this is part of a known sequence, returning an observation at its decision boundary. Requires 电脑操作.",
    parameters: {
      keys: { type: 'string', required: true, description: "Chord with '+' between keys, e.g. 'ctrl+s'. Modifiers come first." },
      into_hwnd: { type: 'integer', description: 'Only send if this window (an hwnd from computer_windows) is the one that would receive it; a mismatch is refused before anything is sent. Same guard as computer_type.' },
      repeat: { type: 'integer', description: 'How many times to press the chord, 1 to 100 (default 1). Ignored when hold_seconds is set.' },
      hold_seconds: {
        type: 'number',
        description: 'Press the chord down, hold it (maximum 10 s), then release — for applications that must see one continuous press.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          keys: { type: 'string', required: true },
          repeat: { type: 'integer', required: true },
          heldMs: { type: 'integer', required: true },
          foreground: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.heldMs > 0
          ? `Held ${value.keys} for ${(value.heldMs / 1000).toFixed(1)}s in ${value.foreground}.`
          : `Pressed ${value.keys}${value.repeat > 1 ? ` x${value.repeat}` : ''} into ${value.foreground}.`,
      }],
    },
    async execute(args, exec) {
      const holdMs = args.hold_seconds === undefined ? 0 : Math.min(10, Math.max(0, args.hold_seconds)) * 1000;
      const result = await call(exec, 'key', {
        intoHwnd: args.into_hwnd,
        keys: args.keys,
        repeat: args.repeat ?? 1,
        holdMs,
      }, { interactive: true, timeoutMs: Math.max(actionTimeoutMs, holdMs + 10_000) });
      const fg = result.foreground ?? {};
      return {
        keys: result.keys,
        repeat: result.repeat,
        heldMs: result.heldMs ?? 0,
        foreground: `${fg.title ? `"${fg.title}"` : '(untitled window)'}${fg.process ? ` [${fg.process}]` : ''}`,
      };
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_windows',
    description:
      'List the visible top-level windows with their titles, owning process, and screen rectangles, or bring one to the foreground. Prefer this over guessing from a screenshot when you need to switch applications. Requires 电脑操作.',
    parameters: {
      filter: { type: 'string', description: 'Case-insensitive substring matched against the window title or process name.' },
      focus_hwnd: { type: 'integer', description: 'Window handle from a previous listing to activate and bring to the foreground.' },
      include_minimized: { type: 'boolean', description: 'Include minimized windows in the enumeration.' },
      // 方案 P1-9：显式预算与快照游标。两个参数都不给时输出形状与以前完全一致，老调用不受影响。
      max_bytes: { type: 'integer', description: 'With a long window list: return only as many whole records as fit this UTF-8 byte budget, plus a cursor for the rest. Omit for the whole list (the old behaviour).' },
      snapshot: { type: 'string', description: 'A snapshot id from an earlier paged reply. Pages are cut from the captured list, so windows appearing or closing meanwhile cannot make a page skip or repeat a record.' },
      cursor: { type: 'integer', description: 'Where to resume inside `snapshot`; take it from the previous reply. Requires `snapshot`.' },
      group_by: { type: 'string', enum: ['window', 'app'], description: "`window`（默认）是原来的扁平窗口列表；`app` 折叠成「应用 → 进程 → 窗口」，按可执行文件路径分组（同名不同 exe 是两个应用；同一 exe 的多个 PID 各自保留），并带本插件的启动/使用信号。分组模式下分页分的是应用记录，不会把一个应用劈成两页。" },
      limit: { type: 'integer', description: '采集层上限：最多取多少条记录（默认取 `windowCollectionLimit`，未配置则不截断）。截断时 `collected`/`collectionTruncated` 会说明，并给出继续读取的办法。' },
      ndjson: { type: 'boolean', description: '按行渲染：首行 meta，之后每行一条完整窗口记录；value 与游标协议不变，仅扁平模式可用。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          windows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                hwnd: { type: 'integer', required: true },
                title: { type: 'string', required: true },
                process: { type: 'string', required: true },
                pid: { type: 'integer', required: true },
                x: { type: 'integer', required: true },
                y: { type: 'integer', required: true },
                width: { type: 'integer', required: true },
                height: { type: 'integer', required: true },
                foreground: { type: 'boolean', required: true },
                minimized: { type: 'boolean' },
                image: { type: 'string', description: '方案 P0-5：可执行文件路径（读不到时省略）。' },
                startedAt: { type: 'string', description: '进程启动时间（ISO 8601，读不到时省略）。' },
                className: { type: 'string' },
              },
            },
          },
          apps: {
            type: 'array',
            description: '方案 P0-5：仅 `group_by: "app"` 时出现——应用 → 进程 → 窗口。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                key: { type: 'string', required: true },
                label: { type: 'string', required: true },
                basis: { type: 'string', required: true, enum: ['image', 'aumid', 'process'] },
                image: { type: 'string' },
                aumid: { type: 'string' },
                unknownIdentity: { type: 'boolean', required: true },
                reason: { type: 'string' },
                running: { type: 'boolean', required: true },
                windowCount: { type: 'integer', required: true },
                processes: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      pid: { type: 'integer', required: true },
                      image: { type: 'string' },
                      startedAt: { type: 'string' },
                      windowCount: { type: 'integer', required: true },
                      windows: {
                        type: 'array',
                        required: true,
                        items: {
                          type: 'object',
                          additionalProperties: false,
                          properties: {
                            hwnd: { type: 'integer', required: true },
                            title: { type: 'string', required: true },
                            process: { type: 'string', required: true },
                            pid: { type: 'integer', required: true },
                            x: { type: 'integer', required: true },
                            y: { type: 'integer', required: true },
                            width: { type: 'integer', required: true },
                            height: { type: 'integer', required: true },
                            foreground: { type: 'boolean', required: true },
                            minimized: { type: 'boolean' },
                            image: { type: 'string' },
                            startedAt: { type: 'string' },
                            className: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          appCount: { type: 'integer' },
          windowCount: { type: 'integer' },
          collected: { type: 'integer', description: '方案 P1-9：这次枚举一共看到多少条窗口记录（截断前）。与 `windows.length` 不同时才说明发生过采集层截断。' },
          collectionTruncated: { type: 'boolean', description: '为 true 表示 `limit`/`windowCollectionLimit` 截掉了后面的记录；`note` 给出继续读取的办法，不要把截断当成"只有这么多窗口"。' },
          fieldDetails: { type: 'array', description: '方案 P1-9：单字段超过摘要上限时，这里给出字段级摘要（index/field/chars/kept/marker），原文进本会话可读的 artifact（`artifactId`）。记录里保留 preview + `… [+N chars]`，不把值悄悄砍断，也不静默丢字段。', items: { type: 'object', additionalProperties: true } },
          unknown: { type: 'array', description: '窗口存在、但应用身份读不出来的项；它们不会被并进任何应用。', items: { type: 'object', additionalProperties: true } },
          focused: { type: 'string' },
          focusSucceeded: { type: 'boolean' },
          focusedWindowVisible: { type: 'boolean' },
          focusNote: { type: 'string' },
          foreground: { type: 'string' },
          // 分页信息只在 paged 模式下出现；字段名与 return-budget.mjs 的快照契约一致。
          snapshot: { type: 'string' },
          cursor: { type: 'integer' },
          total: { type: 'integer' },
          hasMore: { type: 'boolean' },
          expiresAt: { type: 'integer' },
          note: { type: 'string' },
          budget: {
            type: 'object',
            additionalProperties: false,
            properties: {
              bytes: { type: 'integer', required: true },
              maxBytes: { type: 'integer' },
              truncated: { type: 'boolean', required: true },
            },
          },
        },
      },
      render: (args, value) => {
        // 方案 P1-9：按行渲染。每行一条完整记录（JSON 可逐行解析），meta 单独一行说明还有多少/怎么继续；
        // 结构化 value 仍是 schema 里的形状，NDJSON 只是展示层，不代替游标协议。
        if (args?.ndjson === true && Array.isArray(value.windows)) {
          const meta = {
            type: 'meta',
            returned: value.windows.length,
            collected: value.collected ?? value.windows.length,
            ...(value.total === undefined ? {} : { total: value.total }),
            ...(value.hasMore === undefined ? {} : { hasMore: value.hasMore }),
            ...(value.snapshot === undefined ? {} : { snapshot: value.snapshot, cursor: value.cursor }),
            ...(value.collectionTruncated === true ? { collectionTruncated: true } : {}),
            ...(value.budget === undefined ? {} : { budget: value.budget }),
          };
          const lines = [JSON.stringify(meta), ...value.windows.map((window) => JSON.stringify(window))];
          if (typeof value.note === 'string' && value.note !== '') lines.push(JSON.stringify({ type: 'note', note: value.note }));
          return [{ type: 'text', text: lines.join('\n') }];
        }
        // 方案 P0-5：分组视图单独渲染——应用 → 进程 → 窗口，附本插件信号；扁平视图保持原样。
        if (Array.isArray(value.apps)) {
          const lines = [`${Number(value.appCount ?? value.apps.length)} application(s), ${Number(value.windowCount ?? 0)} window(s):`];
          for (const app of value.apps) {
            const flag = app.unknownIdentity === true ? ' (identity: process name only)' : '';
            const signals = [
              app.launchesByPlugin > 0 ? `launched ${app.launchesByPlugin}x by the plugin` : '',
              app.usesByPlugin > 0 ? `used ${app.usesByPlugin}x by the plugin` : '',
            ].filter((one) => one !== '').join(', ');
            lines.push(`  ${app.label} [${app.basis}]${flag} — ${app.windowCount} window(s), ${app.processes.length} process(es)${signals === '' ? '' : ` — ${signals}`}`);
            for (const process of app.processes) {
              for (const window of process.windows) {
                lines.push(`    ${window.foreground ? '*' : ' '} hwnd=${window.hwnd} pid=${process.pid} "${window.title}"`);
              }
            }
            if (app.reason !== undefined && app.reason !== '') lines.push(`    note: ${app.reason}`);
          }
          if (Array.isArray(value.unknown) && value.unknown.length > 0) {
            lines.push(`  (${value.unknown.length} window(s) with no readable identity are listed separately, not merged into any app)`);
          }
          if (value.snapshot !== undefined) {
            lines.push(value.hasMore === true
              ? `(paged: ${Number(value.budget?.bytes ?? 0)} bytes used; more applications — call again with snapshot="${value.snapshot}" and cursor=${value.cursor})`
              : `(paged: last page of ${Number(value.total ?? value.apps.length)} application(s))`);
          }
          if (value.note !== undefined) lines.push(value.note);
          return [{ type: 'text', text: lines.join('\n') }];
        }
        if ((value.windows ?? []).length === 0) {
          const lines = [];
          if (value.focused !== undefined) {
            const noteSuffix = value.focusNote ? ` ${value.focusNote}` : '';
            lines.push(value.focusSucceeded === true
              ? `Focused ${value.focused}${noteSuffix}`
              : `Could NOT bring ${value.focused} to the foreground${value.foreground === undefined ? '' : `: ${value.foreground} owns it`}.${noteSuffix || ' Keys and clicks sent now would go to that window instead, so bring the target up first — click inside it, or check for a message box or a modal in another window.'}`);
          } else {
            lines.push('No matching visible windows.');
          }
          return [{ type: 'text', text: lines.join('\n') }];
        }
        const lines = value.windows.map(
          (w) => `${w.foreground ? '*' : ' '} hwnd=${w.hwnd} [${w.process}] "${w.title}" ${w.width}x${w.height} at (${w.x},${w.y})${w.minimized ? ' (minimized)' : ''}`,
        );
        const paged = value.snapshot === undefined
          ? ''
          : value.hasMore === true
            ? `\n(paged: ${Number(value.budget?.bytes ?? 0)} bytes used; ${Math.max(0, Number(value.total ?? 0) - value.windows.length)} more window(s) — call computer_windows again with snapshot="${value.snapshot}" and cursor=${value.cursor})`
            : `\n(paged: ${value.windows.length} of ${Number(value.total ?? value.windows.length)} window(s); this was the last page)`;
        const head = `${value.windows.length} visible window(s)${value.total !== undefined && value.total > value.windows.length ? ` of ${value.total}` : ''} (* = foreground):`;
        const focusNoteSuffix = value.focusNote ? ` ${value.focusNote}` : '';
        const tail = value.focused === undefined ? '' : `\n${value.focusSucceeded === true ? `Focused ${value.focused}${focusNoteSuffix}` : `Could NOT foreground ${value.focused}${value.foreground === undefined ? '' : `: ${value.foreground} owns it`}${focusNoteSuffix}`}`;
        return [{ type: 'text', text: `${head}\n${lines.join('\n')}${tail}${paged}` }];
      },
    },
    // 方案 v2.1 §5.3：只枚举（不带 `focus_hwnd`）时可以与别的读并行；`focus_hwnd` 是切换前台
    // 焦点，属于写，保持独占。
    isConcurrencySafe: isParallelWindowsRead,
    async execute(args, exec) {
      if (args.focus_hwnd !== undefined) {
        const guard = await guardWindow(exec, args.focus_hwnd, 'window focus', { allowMinimized: true });
        if (!guard.ok) throw new Error(`[${guard.code ?? 'WINDOW_REUSED'}] ${guard.reason}`);
        const wasMinimized = guard.row?.minimized === true;
        // For minimized Electron/Chromium windows (e.g. QQ), Win32 ShowWindow(SW_RESTORE) +
        // SW_SHOWNOACTIVATE inside ForceForeground can leave IsIconic(hwnd) true while
        // SetForegroundWindow still returns true. Try UIA WindowPattern restore first, then
        // verify via a fresh enumeration that the window actually left the minimized state.
        if (wasMinimized) {
          try {
            await call(exec, 'uiact', {
              action: 'restore',
              hwnd: args.focus_hwnd,
              controlType: 'Window',
              index: 0,
            }, { interactive: true, timeoutMs: 5_000, retryRead: false });
          } catch {
            // Best-effort: fall through to Win32 focus when WindowPattern is unavailable.
          }
        }
        let result = await call(exec, 'focus', { hwnd: args.focus_hwnd });
        let stillMinimized = false;
        if (wasMinimized) {
          try {
            const check = await call(exec, 'windows', { includeMinimized: true }, { timeoutMs: 5_000 });
            const liveRow = (check?.windows ?? []).find((w) => Number(w.hwnd) === Number(args.focus_hwnd));
            if (liveRow?.minimized === true) {
              try {
                await call(exec, 'uiact', {
                  action: 'restore',
                  hwnd: args.focus_hwnd,
                  controlType: 'Window',
                  index: 0,
                }, { interactive: true, timeoutMs: 5_000, retryRead: false });
                result = await call(exec, 'focus', { hwnd: args.focus_hwnd });
                const recheck = await call(exec, 'windows', { includeMinimized: true }, { timeoutMs: 5_000 });
                const afterRow = (recheck?.windows ?? []).find((w) => Number(w.hwnd) === Number(args.focus_hwnd));
                stillMinimized = afterRow?.minimized === true;
              } catch {
                stillMinimized = true;
              }
            }
          } catch {
            // Verification listing failed; keep worker's reported state without guessing.
          }
        }
        const succeeded = result.focused === true && !stillMinimized;
        const value = {
          windows: [],
          focused: `${result.title || 'window'} (hwnd=${result.hwnd}, focused=${succeeded}${stillMinimized ? ', minimized=true' : ''})`,
          focusSucceeded: succeeded,
        };
        // Whether the window is still on screen after the raise. Focusing must not change
        // that, and a caller about to click coordinates needs to know if it did.
        if (typeof result.visible === 'boolean') value.focusedWindowVisible = result.visible && !stillMinimized;
        if (stillMinimized) {
          value.focusNote = 'The window remained minimized after Win32 focus and UIA WindowPattern restore (e.g. minimized to tray/taskbar or UIPI-protected). Click its taskbar/tray icon or ask the user to restore it.';
        } else if (typeof result.note === 'string' && result.note !== '') {
          value.focusNote = result.note;
        }
        // Only meaningful when the raise failed: who holds the foreground explains
        // why, and what the caller would be typing into if it went ahead anyway.
        const owner = result.foreground ?? {};
        if (!succeeded && Number(owner.hwnd ?? 0) !== 0) {
          value.foreground = `${owner.title ? `"${owner.title}"` : '(untitled)'} [${owner.process || 'unknown'}]`;
        }
        return value;
      }
      const result = await call(exec, 'windows', { filter: args.filter, includeMinimized: args.include_minimized === true });
      const windows = (result.windows ?? []).map((w) => ({
        hwnd: w.hwnd,
        title: w.title,
        process: w.process,
        pid: w.pid,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
        foreground: w.foreground,
        ...(args.include_minimized === true ? { minimized: w.minimized === true } : {}),
        ...(typeof w.image === 'string' && w.image !== '' ? { image: w.image } : {}),
        ...(typeof w.startedAt === 'string' && w.startedAt !== '' ? { startedAt: w.startedAt } : {}),
        ...(typeof w.className === 'string' && w.className !== '' ? { className: w.className } : {}),
      }));
      // 方案 P0-5：应用→窗口分组。默认仍是原来的扁平窗口列表；`group_by: 'app'` 才折叠，
      // 且同一 exe 的多个 PID 各自保留，不会压成一个。
      const sessionKeyForWindows = String(exec?.agent?.session?.id ?? '');
      windowMemory.note(sessionKeyForWindows, windows);
      const grouped = args.group_by === 'app';
      // 方案 P1-9：采集层上限。「枚举到的」与「返回的」分开报，截断不冒充"只有这么多窗口"。
      const collected = windows.length;
      const requestedLimit = Number(args.limit);
      const collectionLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.max(1, Math.floor(requestedLimit))
        : (Number.isFinite(Number(config?.windowCollectionLimit)) && Number(config.windowCollectionLimit) > 0 ? Math.floor(Number(config.windowCollectionLimit)) : 0);
      const collectionTruncated = collectionLimit > 0 && collected > collectionLimit;
      if (collectionTruncated) windows.length = collectionLimit;
      if (grouped && args.ndjson === true) {
        throw new Error('[BAD_REQUEST] computer_windows renders NDJSON for the flat window list; with `group_by: \'app\'` ask for the grouped shape instead (each app is already one record with its own windows)');
      }
      const paged = args.max_bytes !== undefined || args.snapshot !== undefined || args.cursor !== undefined;
      // 方案 P1-9 第 4 步：单字段超限给字段级摘要，不把值当众砍断。超长原文进本会话的 artifact，
      // 回复里只留 preview + `… [+N chars]` 与一个可控的明细 id。
      const spillAndSummarise = async (records, sessionKey) => {
        const summarised = summariseFields(records);
        if (summarised.details.length === 0) return { records, details: [] };
        const details = [];
        for (const one of summarised.spilled) {
          let artifactId = '';
          try {
            const stored = await artifacts.put({ text: one.text, sessionKey, name: `window-${one.field}` });
            artifactId = String(stored?.id ?? '');
          } catch { /* 存不下就只给摘要：宁可少一个 id，也不假装原文还在 */ }
          details.push({ index: one.index, field: one.field, chars: one.chars, kept: one.kept, marker: one.marker, ...(artifactId === '' ? {} : { artifactId }) });
        }
        return { records: summarised.records, details };
      };
      if (grouped) {
        const fold = foldWindowsByApp(windows);
        if (!paged) {
          const value = {
            apps: fold.apps,
            appCount: fold.appCount,
            windowCount: fold.windowCount,
            note: fold.unknownCount > 0
              ? `${fold.unknownCount} window(s) have no readable application identity; they are not merged into any app (pass \`group_by: 'window'\` or an hwnd to reach them)`
              : 'grouped by executable path; each process instance is kept separately',
          };
          if (fold.unknown.length > 0) value.unknown = fold.unknown;
          return value;
        }
        // 方案 P1-9：分组视图也走快照分页，但分的是**应用记录**——按窗口分页会把一个应用劈成两页。
        const sessionId = String(exec?.agent?.session?.id ?? '');
        const query = { filter: String(args.filter ?? ''), groupBy: 'app' };
        let snapshotId = typeof args.snapshot === 'string' && args.snapshot !== '' ? args.snapshot : '';
        if (snapshotId === '') {
          if (args.cursor !== undefined && Number(args.cursor) > 0) {
            throw new Error('[BAD_REQUEST] computer_windows needs `snapshot` together with a non-zero `cursor`; a cursor only means something inside the snapshot it was made for');
          }
          snapshotId = windowSnapshots.put({
            sessionId,
            query,
            target: null,
            generation: String(state.backend?.info?.generation ?? ''),
            items: fold.apps,
          }).snapshotId;
        }
        const maxBytes = Number.isFinite(Number(args.max_bytes)) && Number(args.max_bytes) > 0 ? Math.floor(Number(args.max_bytes)) : 4096;
        const page = windowSnapshots.page({
          snapshotId,
          cursor: Number(args.cursor ?? 0),
          sessionId,
          query,
          budget: createReturnBudget({ maxBytes }),
        });
        const value = {
          apps: page.items,
          appCount: fold.appCount,
          windowCount: fold.windowCount,
          snapshot: page.snapshotId,
          cursor: page.cursor,
          total: page.total,
          hasMore: page.hasMore === true,
          expiresAt: page.expiresAt,
          budget: { bytes: Number(page.budget?.bytes ?? 0), maxBytes, truncated: page.budget?.truncated === true },
          note: 'apps are paged as whole records, so an application is never split across pages',
        };
        if (page.blocked === true) value.note = String(page.note ?? '');
        if (fold.unknown.length > 0) value.unknown = fold.unknown.slice(0, 8);
        return value;
      }
      if (!paged) {
        const flat = await spillAndSummarise(windows, sessionKeyForWindows);
        const value = { windows: flat.records, collected };
        if (flat.details.length > 0) value.fieldDetails = flat.details;
        if (collectionTruncated) {
          value.collectionTruncated = true;
          value.note = `${collected} windows were enumerated and the first ${windows.length} are shown (\`limit\`). Pass a larger \`limit\`, or page with \`max_bytes\` for the rest — the list is not "only these windows".`;
        }
        return value;
      }

      // 方案 P1-9：一次调用按字节预算返回整数条记录，其余用一个绑定到本会话/本次查询的快照游标续读。
      // 重新枚举窗口列表会漏读或重读，所以分页读的是**这一次**捕获下来的那份数组。
      const sessionId = String(exec?.agent?.session?.id ?? '');
      const query = { filter: String(args.filter ?? '') };
      let snapshotId = typeof args.snapshot === 'string' && args.snapshot !== '' ? args.snapshot : '';
      if (snapshotId === '') {
        if (args.cursor !== undefined && Number(args.cursor) > 0) {
          throw new Error('[BAD_REQUEST] computer_windows needs `snapshot` together with a non-zero `cursor`; a cursor only means something inside the snapshot it was made for');
        }
        snapshotId = windowSnapshots.put({
          sessionId,
          query,
          target: null,
          generation: String(state.backend?.info?.generation ?? ''),
          items: windows,
        }).snapshotId;
      }
      const maxBytes = Number.isFinite(Number(args.max_bytes)) && Number(args.max_bytes) > 0 ? Math.floor(Number(args.max_bytes)) : 4096;
      const page = windowSnapshots.page({
        snapshotId,
        cursor: Number(args.cursor ?? 0),
        sessionId,
        query,
        budget: createReturnBudget({ maxBytes }),
      });
      const flatPage = await spillAndSummarise(page.items, sessionId);
      const value = {
        windows: flatPage.records,
        snapshot: page.snapshotId,
        cursor: page.cursor,
        total: page.total,
        hasMore: page.hasMore === true,
        expiresAt: page.expiresAt,
        collected,
        budget: { bytes: Number(page.budget?.bytes ?? 0), maxBytes, truncated: page.budget?.truncated === true },
        ...(collectionTruncated ? { collectionTruncated: true } : {}),
        ...(flatPage.details.length > 0 ? { fieldDetails: flatPage.details } : {}),
      };
      if (page.blocked === true) value.note = String(page.note ?? '');
      return value;
    },
  }));

  /* ------------------------------- P0-3 / P0-5: one merged observation --- */

  /** The components `computer_observe` can return, in the order they are attempted. */
  const OBSERVE_INCLUDE = ['shot', 'tree', 'windows', 'text'];

  /**
   * The include list, with "nothing named" meaning `['shot']` (方案 P0-3.2).
   *
   * Unknown values are dropped rather than refused: an older caller that names a component this
   * build does not have should still get the ones it does, and the reply says which were taken.
   */
  function normalizeObserveInclude(raw) {
    const list = Array.isArray(raw)
      ? raw.map((value) => String(value ?? '').trim().toLowerCase()).filter((value) => OBSERVE_INCLUDE.includes(value))
      : [];
    const unique = [...new Set(list)];
    return unique.length > 0 ? unique : ['shot'];
  }

  /** Windows process names are case-insensitive and usually carry `.exe`. */
  const normalizeProcessName = (value) => String(value ?? '').trim().toLowerCase().replace(/\.exe$/, '');

  /**
   * Resolve an application to exactly one window, or say why it could not (方案 P0-5).
   *
   * The rule that matters here is what happens when there is more than one candidate: this never
   * picks "the most recently used one". Two Notepads are two candidates, and the caller gets both
   * handles so the *next* call can name one. A substring of a process name is only ever offered as
   * a suggestion — the exact name is what selects.
   *
   * @param list - the enumerated windows.
   * @param app - the process name the caller asked for.
   * @param title - an optional title substring used to narrow the exact matches.
   * @returns `{state, target?, candidates, total?, hint?}`.
   */
  function matchAppWindows(list, app, title = '') {
    // 方案 P0-5：唯一 resolver。应用名、exe、路径片段都能匹配；候选按**当前窗口信息**排序
    // （窗口数、标签），但**排序不改变结论**——多个候选仍然 ambiguous，绝不替调用方挑一个。
    // 瘦身（P0-5）：不再有跨会话的"用过几次"持久计数参与排序。
    const match = resolveAppTarget({ rows: list, app, title });
    const rowsOf = (windows) => (Array.isArray(windows) ? windows : []).slice(0, 8).map((window) => ({
      hwnd: Number(window.hwnd ?? 0),
      title: String(window.title ?? ''),
      process: String(window.process ?? ''),
      pid: Number(window.pid ?? 0),
      ...(String(window.image ?? '') === '' ? {} : { image: String(window.image) }),
    }));
    if (match.status === 'resolved') {
      return {
        state: 'resolved',
        target: {
          hwnd: Number(match.window?.hwnd ?? 0),
          title: String(match.window?.title ?? ''),
          process: String(match.window?.process ?? ''),
          pid: Number(match.window?.pid ?? 0),
          ...(String(match.window?.startedAt ?? '') === '' ? {} : { startedAt: String(match.window.startedAt) }),
        },
        candidates: rowsOf([match.window]),
        appKey: match.appKey,
        matchedBy: match.matchedBy,
        ...(match.reason === undefined ? {} : { note: match.reason }),
      };
    }
    const candidates = (match.candidates ?? []).flatMap((entry) => rowsOf(entry.windows ?? [])).slice(0, 8);
    if (match.status === 'ambiguous') {
      const total = Math.max(candidates.length, (match.candidates ?? []).reduce((sum, entry) => sum + Number(entry.windowCount ?? 0), 0));
      return {
        state: 'ambiguous',
        candidates,
        total,
        hint: `${match.reason ?? `${total} windows match`} — this tool will not pick one for you; pass \`window\` with the handle you mean`,
        ...(match.candidates?.[0]?.key === undefined ? {} : { appKey: match.candidates[0].key }),
      };
    }
    return {
      state: 'not_found',
      candidates,
      hint: match.reason ?? `no visible window belongs to ${app}`,
    };
  }

  /** One component's failure, in the shape the envelope declares. */
  function observeFailure(error, status = 'failed') {
    const message = (error instanceof Error ? error.message : String(error ?? '')).slice(0, 300);
    // `call()` decorates failures with their code in brackets; when the thrown object no longer
    // carries `.code` (it is re-wrapped on the way out), that prefix is the same fact.
    const bracketed = /^\[([A-Z0-9_]+)\]/.exec(message);
    return {
      status,
      actionable: false,
      error: {
        code: String(error?.code ?? bracketed?.[1] ?? (status === 'timeout' ? 'DEADLINE' : 'OBSERVE_COMPONENT_FAILED')),
        message,
      },
    };
  }

  safeRegister(applyBrowserReceiptContract(defineGatedTracedTool({
    name: 'computer_browser',
    description:
      '启动或管理独立浏览器供 browser_state/browser_actions 操作。后台浏览器默认保留登录与网站资料，可从任务栏查看并点击「接管」/「交回 agent」参与操作。用户接管期间 agent 的网页动作会暂停，用户关闭查看器会结束本次后台网页操作。需要 电脑操作。',
    parameters: {
      ...COMPUTER_BROWSER_LAUNCH_PARAMETERS,
      op: { type: 'string', enum: ['launch', 'state', 'show', 'hide', 'close'], description: "What to do: `launch` starts a managed instance, `state` reports the one this session owns, `show`/`hide` put its window back or out of the way, `close` closes it and forgets it. Default `state`." },
      executable: { type: 'string', description: 'launch: the browser executable. Omit to use `browserExecutable` config, DSH_BROWSER_EXECUTABLE, then a short list of known Edge/Chrome paths.' },
      profile_root: { type: 'string', description: 'launch: root for the persistent browser profile (cookies and site data). Default: `browserProfileRoot` config, else %LOCALAPPDATA%\\dsh-computer-use\\browser-profiles.' },
      port: { type: 'integer', description: 'launch: the debugging port. 0 (default) lets the browser choose one and write it into its profile — the endpoint the plugin then uses.' },
      visible: { type: 'boolean', description: 'launch: true opens the window on screen. Default false: off-screen, then minimised.' },
      arguments: { type: 'array', items: { type: 'string' }, description: 'launch: extra Chromium flags, appended after the managed ones.' },
      timeout_ms: { type: 'integer', description: 'launch: how long to wait for the window and the endpoint (default 10000, at most 30000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true, enum: ['launched', 'state', 'shown', 'hidden', 'closed', 'not_managed', 'no_executable', 'already_managed', 'unavailable', 'ready', 'headless_refused', 'headless_not_ready', 'close_unknown'] },
          op: { type: 'string', required: true },
          note: { type: 'string', required: true },
          endpoint: { type: 'string' },
          pid: { type: 'integer' },
          hwnd: { type: 'integer' },
          title: { type: 'string' },
          profileDir: { type: 'string' },
          hidden: { type: 'boolean' },
          visible: { type: 'boolean' },
          manual: { type: 'boolean' },
          viewer: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          waitedMs: { type: 'integer' },
          executable: { type: 'string' },
          instanceId: { type: 'string' },
          code: { type: 'string' },
          reason: { type: 'string' },
          tempRemoved: { type: 'boolean' }, keepRecord: { type: 'boolean' },
          page: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          failure: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          evidence: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          discovered: { type: 'string', description: "How the executable was found: 'requested', 'DSH_BROWSER_EXECUTABLE' or 'known path'." },
        },
      },
      render(args, value) {
        const lines = [];
        if (value.status === 'not_managed') {
          lines.push('This session has not launched a managed browser, so there is no window of its own to show, hide or close.');
          lines.push(value.note);
          return [{ type: 'text', text: lines.join('\n') }];
        }
        if (value.status === 'no_executable') {
          lines.push('No browser executable was found, so nothing was launched.');
          lines.push(value.note);
          return [{ type: 'text', text: lines.join('\n') }];
        }
        if (value.status === 'already_managed') {
          lines.push('This session already owns a browser instance; it was not launched again.');
          lines.push(value.note);
          return [{ type: 'text', text: lines.join('\n') }];
        }
        if (value.status === 'launched') {
          lines.push(`Launched ${value.executable} (${value.discovered ?? 'requested'}) with its own profile.`);
          lines.push(`endpoint: ${value.endpoint || '(not yet known — its DevToolsActivePort was not readable)'}`);
          lines.push(`window: hwnd=${value.hwnd} "${value.title ?? ''}" — ${value.visible === true ? 'visible' : 'off-screen and minimised'}`);
          lines.push(`profile: ${value.profileDir}`);
        } else if (value.status === 'state') {
          lines.push(`Managed browser: pid ${value.pid}, window hwnd=${value.hwnd} "${value.title ?? ''}", endpoint ${value.endpoint || '(unknown)'}.`);
          lines.push(`It is ${value.visible === true ? 'visible' : 'hidden by the plugin'}.`);
        } else if (value.status === 'shown' || value.status === 'hidden') {
          lines.push(`The managed browser window is now ${value.status === 'shown' ? 'visible' : 'minimised (hidden by the plugin)'}.`);
        } else if (value.status === 'closed') {
          lines.push(value.mode === 'headless'
            ? 'The managed headless browser session was closed and the plugin forgot the instance.'
            : 'The managed browser window was closed and the plugin forgot the instance.');
        }
        if (value.note !== '') lines.push(value.note);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      // 与其它工具一致：连"报告我启动了什么"也要先过会话开关，免得一个没有电脑操作权限的会话
      // 能读到别的会话留下的 endpoint/pid。
      requireGrant(exec);
      const op = String(args.op ?? 'state').toLowerCase();
      if (!['launch', 'state', 'show', 'hide', 'close'].includes(op)) {
        throw new Error(`[BAD_REQUEST] computer_browser does not know the operation "${op}" (this build understands: launch, state, show, hide, close).`);
      }
      const key = String(exec?.agent?.session?.id ?? '');
      let existing = managedBrowserFor(key);
      const describe = (record) => ({
        endpoint: String(record.endpoint ?? ''),
        pid: Number(record.pid ?? 0),
        hwnd: Number(record.hwnd ?? 0),
        title: String(record.title ?? ''),
        profileDir: String(record.profileDir ?? ''),
        hidden: record.hidden !== null && record.hidden !== undefined,
        visible: record.headless !== true && (record.hidden === null || record.hidden === undefined),
      });
      if (op === 'state') {
        if (existing === null) {
          return { status: 'not_managed', op, note: 'browser_state can still attach to a configured endpoint; this op only reports an instance this plugin launched.' };
        }
        return {
          status: 'state',
          op,
          ...describe(existing),
          ...(existing.headless ? {
            mode: 'headless',
            profile_mode: existing.persistent ? 'persistent' : 'temporary',
            manual: existing.inputOwner === 'manual',
            viewer: existing.viewerId ? (taskbarViews.performance(existing.viewerId) ?? null) : null,
          } : {}),
          note: existing.endpoint === '' ? 'the browser did not write a usable DevToolsActivePort; pass a fixed port next time' : '',
        };
      }
      if (op === 'show' || op === 'hide') {
        if (existing === null) return { status: 'not_managed', op, note: 'launch one first — computer_browser({op:"launch"}).' };
        const result = await browserWindowOp(exec, { op: op === 'hide' ? 'minimize' : 'restore' });
        return {
          status: op === 'hide' ? 'hidden' : 'shown',
          op,
          endpoint: String(existing.endpoint ?? ''),
          pid: Number(result.pid ?? 0),
          hwnd: Number(result.hwnd ?? 0),
          title: String(result.title ?? ''),
          profileDir: String(existing.profileDir ?? ''),
          hidden: op === 'hide',
          visible: op === 'show',
          note: String(result.note ?? ''),
        };
      }
      if (op === 'close') {
        if (existing === null) return { status: 'not_managed', op, note: 'there is no managed instance to close.' };
        // 无头实例的关闭走它自己的状态机（Browser.close → 等退出 → 删临时目录）。**不**用
        // `uiact(action=close)`：无头实例没有窗口，用 hwnd=0 去关窗口是这条路径最危险的旧习惯。
        // 与撤权共用同一个入口（`closeHeadlessForSession`）：两处各写一份，迟早有一处忘掉"先查进程"。
        if (existing.headless === true) {
          const closed = await closeManagedHeadless(key, 'computer_browser(close)', existing);
          return {
            status: closed.closed === true ? 'closed' : 'close_unknown',
            op,
            mode: 'headless',
            profile_mode: existing.persistent ? 'persistent' : 'temporary',
            code: String(closed.code ?? ''),
            instanceId: closed.instanceId === undefined ? String(existing.instanceId ?? '') : String(closed.instanceId),
            endpoint: String(existing.endpoint ?? ''),
            pid: Number(existing.pid ?? 0),
            profileDir: String(existing.profileDir ?? ''),
            tempRemoved: closed.tempRemoved === true,
            keepRecord: closed.keepRecord === true,
            note: closed.closed === true
              ? '后台浏览器进程已退出。临时资料已清理，持久资料按配置保留。'
              : 'headless: the close could not be confirmed. If the process could not be proven ours it was left alone and its record is kept for manual cleanup — a reply that never arrived is not a close.',
          };
        }
        await call(exec, 'uiact', { action: 'close', hwnd: Number(existing.hwnd ?? 0), controlType: 'Window' }, { timeoutMs: Math.max(actionTimeoutMs, 15_000) });
        disposeBrowserSessionsFor(key);
        if (Number(existing.hidden?.hwnd ?? 0) > 0) browserWindowStore.remove(Number(existing.hidden.hwnd));
        return {
          status: 'closed',
          op,
          endpoint: String(existing.endpoint ?? ''),
          pid: Number(existing.pid ?? 0),
          hwnd: Number(existing.hwnd ?? 0),
          title: String(existing.title ?? ''),
          profileDir: String(existing.profileDir ?? ''),
          hidden: false,
          visible: false,
          note: 'the profile directory was kept. A later launch with the same browser and profile root uses it again.',
        };
      }
      // launch
      if (existing !== null && existing.headless === true && existing.pid > 0 && !isProcessAlive(existing.pid)) {
        await closeManagedHeadless(key, 'headless browser process exited externally', existing);
        existing = managedBrowserFor(key);
      }
      if (existing !== null) {
        return {
          status: 'already_managed',
          op,
          ...describe(existing),
          note: 'close it first if a different instance is wanted — launching a second one would leave one of them unknown.',
        };
      }
      const resolved = resolveBrowserExecutable({ requested: String(args.executable ?? config?.browserExecutable ?? '') });
      if (resolved === null) {
        return {
          status: 'no_executable',
          op,
          note: 'no browser executable was found. Pass `executable`, set `browserExecutable` in the plugin config or DSH_BROWSER_EXECUTABLE, or use computer_launch with --remote-debugging-port yourself.',
        };
      }
      const profileRoot = String(
        args.profile_root
        ?? defaultProfileRoot(),
      );
      // 方案附录第 2 条：严格网页后台**不**走桌面 worker 的通用 launch。那条路会等 HWND、匹配窗口、
      // 必要时最小化——每一步都在碰主桌面。无头路径由 Node 直接用参数数组起进程，不猜窗口。
      // 省略 mode 时按会话模式取默认值：web-background 会话省略即 headless（旧会话仍是 managed）。
      const requestedLaunchMode = String(args.mode ?? '');
      const headlessRequested = requestedLaunchMode === 'headless'
        || (requestedLaunchMode === '' && isWebBackground(modes.mode(key)));
      if (modes.mode(key) === 'app-background') {
        return {status:'unsupported',op,note:'此会话限定应用后台。使用「后台（自动）」可在同一会话运行网页和应用。'};
      }
      const budget = Math.max(2000, Math.min(30_000, Number(args.timeout_ms ?? 10_000)));
      if (headlessRequested) {
        const allowed = [...browserExecutableCandidates().map(candidate => candidate.path), config?.browserExecutable].filter(Boolean);
        if (!allowed.some(path => resolve(path).toLowerCase() === resolve(resolved.path).toLowerCase())) {
          throw Object.assign(new Error('无头模式只启动系统浏览器或宿主配置的浏览器。'), { code: 'HEADLESS_EXECUTABLE_REFUSED', delivery: 'not_sent' });
        }
        await enforceAppPolicy('launch', { target: resolved.path }, exec, exec.signal);
        const launchGeneration = modes.generation(key);
        const requestedProfileMode = args.profile_mode === 'temporary' ? 'temporary' : 'persistent';
        const startArgs = {
          sessionId: key,
          generation: launchGeneration,
          window: { visible: args.visible === true },
          profileMode: requestedProfileMode,
          profileIdentity: persistentProfileIdentityFor(resolved.path),
          profileRoot,
          browserPath: resolved.path,
          extraArgs: Array.isArray(args.arguments) ? args.arguments : [],
        };
        // Tier 1: try launching a real GPU-accelerated browser inside the isolated WTS child session
        // (gives 60-120 FPS hardware H.264 streaming + DirectInput while keeping full CDP automation).
        // Falls back silently to Tier 3 optimized headless if child session is busy or unavailable.
        const childGpu = await tryLaunchChildGpuBrowser({
          key, launchGeneration, resolved, startArgs, budget, signal: exec.signal,
        });
        if (childGpu) {
          const managed = {
            endpoint: childGpu.endpoint,
            port: childGpu.port,
            profileDir: childGpu.profileDir,
            pid: childGpu.pid,
            hwnd: 0,
            title: '',
            hidden: null,
            persistent: childGpu.persistent,
            headless: true,
            engine: 'child-gpu',
            childSessionId: childGpu.childSessionId,
            closeChildSession: childGpu.closeChildSession,
            inputOwner: 'agent',
            generation: launchGeneration,
            instanceId: childGpu.instanceId,
            startedAt: childGpu.startedAt,
            browserToken: childGpu.browserToken,
            taskId: taskIdOf(exec),
            page: childGpu.page,
          };
          managedBrowsers.set(key, managed);
          childSessionLease.markReady('browser', key);
          try {
            const entry = await browserSessionFor(key, childGpu.endpoint, exec, 'read');
            if (!entry.session.boundTargetId) entry.session.boundTargetId = childGpu.page?.id;
            if (!await openHeadlessViewer(key, managed)) {
              await closeManagedHeadless(key, 'viewer unavailable', managed);
              return { status: 'headless_not_ready', op, code: 'HEADLESS_VIEWER_UNAVAILABLE',
                note: '后台浏览器查看器未启动。已请求清理本次启动的浏览器。' };
            }
            if (exec.signal?.aborted || managed.closing || managedBrowsers.get(key) !== managed) {
              throw Object.assign(new Error('后台浏览器的启动已取消。'), { code: 'HEADLESS_CANCELLED', delivery: 'not_sent' });
            }
          } catch (error) {
            await closeManagedHeadless(key, 'browser startup interrupted', managed);
            throw error;
          }
          return {
            status: 'ready',
            op,
            mode: 'headless',
            engine: 'child-gpu',
            profile_mode: childGpu.profileMode,
            instanceId: childGpu.instanceId,
            endpoint: childGpu.endpoint,
            pid: childGpu.pid,
            profileDir: childGpu.profileDir,
            page: childGpu.page,
            note: '后台 GPU 浏览器（子会话硬件加速）已就绪，已在 DSH 右侧边栏「后台浏览器」实时高帧率流式预览；可点击「接管」亲自参与操作、完成后点击「交回 agent」。' +
              (managed.persistent ? '登录与网站资料会保存。' : ''),
          };
        }
        let started = await headless.start(startArgs);
        if (started.ok !== true && started.reasonCode === 'PROFILE_BUSY' && requestedProfileMode === 'persistent') {
          const holder = started.record ?? null;
          const holderSessionId = String(holder?.sessionId ?? '');
          const holderManaged = holderSessionId ? managedBrowsers.get(holderSessionId) ?? null : null;
          const holderPid = Number(holder?.pid ?? holderManaged?.pid ?? 0);
          const holderDeadOrStale = holder?.stale === true
            || (holderPid > 0 && !isProcessAlive(holderPid))
            || !holderManaged
            || holderManaged.closing === true;
          const holderIdleOtherSession = holderSessionId !== ''
            && holderSessionId !== key
            && holderManaged?.headless === true
            && holderManaged.persistent === true
            && holderManaged.inputOwner !== 'manual'
            && lifecycle.activeFor(holderSessionId).length === 0
            && !browserStreamHub.hasActiveViewers(holderSessionId);
          if (holderDeadOrStale || holderIdleOtherSession) {
            const handoffReason = holderDeadOrStale
              ? 'reaping exited/stale persistent browser'
              : 'persistent profile handed off to active session';
            ctx.logger?.info?.('computer-use: %s (from session %s to %s)', handoffReason, holderSessionId || '(none)', key);
            const closed = holderManaged
              ? await closeManagedHeadless(holderSessionId, handoffReason, holderManaged)
              : await headless.close({
                instanceId: String(started.instanceId ?? holder?.instanceId ?? ''),
                sessionId: holderSessionId || undefined,
                reason: handoffReason,
                ...headlessCloseHooks,
              });
            if (closed?.closed === true || closed?.ok === true) {
              started = await headless.start(startArgs);
            }
          }
        }
        if (started.ok !== true) {
          // 拒绝在产生副作用之前：可能是同一个 profile 已被占用（BUSY），也可能是参数冲突（PLAN_REFUSED）。
          return {
            status: 'headless_refused',
            op,
            code: String(started.code ?? ''),
            instanceId: String(started.instanceId ?? ''),
            note: started.reasonCode === 'PROFILE_BUSY'
              ? '这份持久浏览器资料正由另一个活跃对话或接管中的实例使用。关闭那个后台浏览器后可继续复用同一登录态与 Cookie。'
              : '后台浏览器未启动。请查看返回的具体原因。',
            ...(started.rejectReason ? { reason: started.rejectReason } : {}),
          };
        }
        const ready = await headless.awaitReady({ instanceId: started.instanceId, timeoutMs: budget });
        const record = headless.get(started.instanceId) ?? started.record ?? null;
        if (ready.ok !== true) {
          // ready 是"进程身份 + CDP 可连 + 首个自有页面可读"三件证据；少一件就不许当成可用实例。
          await headless.close({ instanceId: started.instanceId, sessionId: key, ...headlessCloseHooks });
          return {
            status: 'headless_not_ready',
            op,
            code: String(ready.code ?? ''),
            instanceId: String(started.instanceId ?? ''),
            evidence: ready.evidence ?? null,
            failure: record?.failure ?? null,
            note: 'the headless browser did not become usable: process identity, CDP, and a readable page target are required, and at least one is missing. Nothing was dispatched.',
          };
        }
        if (exec.signal?.aborted || !isEnabled(key) || !modes.checkDispatch({ sessionId: key, generation: launchGeneration }).ok) {
          await headless.close({ instanceId: started.instanceId, sessionId: key, ...headlessCloseHooks });
          throw Object.assign(new Error('启动期间会话已停止或切换模式。'), { code: 'MODE_STALE_GENERATION', delivery: 'not_sent' });
        }
        const endpoint = String(record?.endpoint ?? '');
        const pid = Number(record?.pid ?? 0);
        const managed = {
          endpoint,
          port: Number(new URL(endpoint).port || 0) || 0,
          profileDir: String(record?.profileDir ?? ''),
          pid,
          // 无头实例没有窗口句柄：`hwnd:0` 在既有语义里是"与窗口无关"，不是"未知窗口"。
          hwnd: 0,
          title: '',
          hidden: null,
          persistent: String(record?.profileMode ?? 'temporary') === 'persistent',
          headless: true,
          inputOwner: 'agent',
          generation: launchGeneration,
          instanceId: String(started.instanceId ?? ''),
          startedAt: record?.processIdentity?.startedAt,
          browserToken: record?.browserToken,
          taskId: taskIdOf(exec),
          page: record?.page ?? null,
        };
        managedBrowsers.set(key, managed);
        try {
          const entry = await browserSessionFor(key, endpoint, exec, 'read');
          if (!entry.session.boundTargetId) entry.session.boundTargetId = record?.page?.id;
          if (!await openHeadlessViewer(key, managed)) {
            await closeManagedHeadless(key, 'viewer unavailable', managed);
            return { status:'headless_not_ready', op, code:'HEADLESS_VIEWER_UNAVAILABLE',
              note:'后台浏览器查看器未启动。已请求清理本次启动的浏览器。' };
          }
          if (exec.signal?.aborted || managed.closing || managedBrowsers.get(key) !== managed) {
            throw Object.assign(new Error('后台浏览器的启动已取消。'), {code:'HEADLESS_CANCELLED',delivery:'not_sent'});
          }
        } catch (error) {
          await closeManagedHeadless(key, 'browser startup interrupted', managed);
          throw error;
        }
        return {
          status: 'ready',
          op,
          mode: 'headless',
          profile_mode: record.profileMode,
          instanceId: String(started.instanceId ?? ''),
          endpoint,
          pid,
          profileDir: String(record?.profileDir ?? ''),
          page: record?.page ?? null,
          note: (managed.viewerMode === 'sidebar'
            ? '后台浏览器已就绪，已在 DSH 右侧边栏「后台浏览器」实时流式预览；可点击「接管」亲自参与操作、完成后点击「交回 agent」。'
            : '后台浏览器已就绪。可从任务栏打开「后台浏览器」查看，或点击「接管」亲自参与操作、完成后点击「交回 agent」；关闭查看器会结束此浏览器实例。') +
            (managed.persistent ? '登录与网站资料会保存。' : ''),
        };
      }
      const plan = planManagedLaunch({
        executable: resolved.path,
        profileRoot,
        port: Number(args.port ?? 0),
        hidden: args.visible !== true,
        extraArguments: Array.isArray(args.arguments) ? args.arguments : [],
      });
      ensureProfileDir(plan.profileDir);
      // `budget` 已在上面（无头分支同样要用）算好，这里不再重复声明。
      // On a new session or after a host restart, Chromium may still be using this profile.
      // Match the socket path from the profile before treating its port holder as that browser.
      const previous = await readManagedEndpoint({ profileDir: plan.profileDir, timeoutMs: 0 });
      const running = await identifyManagedBrowser(plan, previous, exec?.signal);
      if (running !== null) {
        const { row } = await waitForWindowRow({
          listWindows: () => call(exec, 'windows', { includeMinimized: true }, { timeoutMs: 8_000 }),
          pid: running.pid,
          timeoutMs: 0,
        });
        const hwnd = Number(row?.hwnd ?? 0);
        const hidden = browserWindowStore.list().find((entry) => entry.pid === running.pid && entry.hwnd === hwnd) ?? null;
        const record = { endpoint: previous.endpoint, port: previous.port, profileDir: plan.profileDir, pid: running.pid, hwnd, title: String(row?.title ?? ''), hidden, persistent: true };
        managedBrowsers.set(key, record);
        if (args.visible === true && hidden !== null) await browserWindowOp(exec, { op: 'restore' });
        return { status: 'already_managed', op, ...describe(record), note: 'Reusing the browser already running with this persistent profile.' };
      }
      const launched = await call(exec, 'launch', {
        target: plan.executable,
        arguments: plan.arguments,
        waitSeconds: 8,
      }, { timeoutMs: Math.max(actionTimeoutMs, 45_000) });
      const record = {
        endpoint: plan.endpoint,
        port: Number(args.port ?? 0),
        profileDir: plan.profileDir,
        pid: Number(launched.pid ?? 0),
        hwnd: Number(launched.hwnd ?? 0),
        title: String(launched.title ?? ''),
        hidden: null,
        persistent: true,
      };
      managedBrowsers.set(key, record);
      let waitedMs = 0;
      if (record.endpoint === '') {
        const found = await readManagedEndpoint({ profileDir: plan.profileDir, timeoutMs: budget, previousBrowserPath: previous?.browserPath });
        const browser = await identifyManagedBrowser(plan, found, exec?.signal);
        if (browser !== null) {
          record.endpoint = found.endpoint;
          record.port = found.port;
          if (record.pid !== browser.pid) {
            record.pid = browser.pid;
            record.hwnd = 0;
            record.title = '';
          }
        }
        waitedMs = found.waitedMs;
      }
      if (args.visible !== true || record.hwnd === 0) {
        const wait = await waitForWindowRow({
          listWindows: () => call(exec, 'windows', { includeMinimized: true }, { timeoutMs: 8_000 }),
          pid: record.pid,
          hwnd: record.hwnd,
          timeoutMs: Math.min(budget, 6000),
        });
        if (wait.row !== null) {
          record.hwnd = Number(wait.row.hwnd ?? record.hwnd);
          record.title = String(wait.row.title ?? record.title);
          if (args.visible !== true) {
            try {
              await call(exec, 'uiact', { action: 'minimize', hwnd: record.hwnd, controlType: 'Window' }, { timeoutMs: Math.max(actionTimeoutMs, 15_000) });
              record.hidden = { hwnd: record.hwnd, at: Date.now(), title: record.title };
              browserWindowStore.add({ pid: record.pid, hwnd: record.hwnd, title: record.title });
            } catch {
              // It stays visible; the reply says so rather than claiming it is hidden.
            }
          }
        }
        waitedMs += wait.waitedMs;
      }
      return {
        status: 'launched',
        op,
        ...describe(record),
        waitedMs,
        executable: plan.executable,
        discovered: resolved.source,
        note: record.hidden === null
          ? (args.visible !== true ? 'the window did not appear in time, so it was left as it is' : 'the window is on screen')
          : 'the window was moved off-screen and minimised; `op: show` brings it back',
      };
    },
  })));

  safeRegister(defineGatedTracedTool({
    name: 'computer_observe',
    description:
      '一次调用拿到要看的东西：截图、窗口列表、UIA 树与文本——只取点名的组件，共用一个预算，默认只截图。能一次往返回答"屏幕上是什么、我能点什么"时用它，别串联 computer_screenshot + computer_windows + computer_ui。没有 `window`/`app` 时截图是桌面、树与文本是前台窗口（`scope: "mixed"`）。需要 电脑操作。',
    parameters: compactCapture({
      window: { type: 'integer', description: 'Window handle to observe; excludes `app`. It must come from a current enumeration — a stale handle is refused, not guessed at.' },
      app: { type: 'string', description: 'Process name to resolve to exactly one window (case-insensitive, `.exe` optional). With more than one match nothing is chosen: the reply lists the candidates and asks for a handle.' },
      title: { type: 'string', description: 'With `app`: narrow the matches to windows whose title contains this text.' },
      include: {
        type: 'array',
        items: { type: 'string', enum: ['shot', 'tree', 'windows', 'text'] },
        description: "What to collect, deduped, default ['shot']. Components you do not name are not collected — `include: ['shot']` never walks the accessibility tree. `text` shares the tree sample; `windows` lists the enumerated windows.",
      },
      filter: { type: 'string', description: "With `tree`/`text`: case-insensitive substring over name, automation id and control type — the same filter computer_ui takes." },
      max_nodes: { type: 'integer', description: 'With `tree`: node budget, 10 to 1500 (default 250) — the desktop range, not the browser one.' },
      max_depth: { type: 'integer', description: 'With `tree`: tree depth, 1 to 10 (default 5).' },
      max_visited: { type: 'integer', description: 'With `tree`: traversal budget, separate from the node budget (0 means no limit).' },
      patterns: { type: 'boolean', description: 'With `tree`: probe each node for the UI Automation patterns it supports (default true).' },
      skip_empty: { type: 'boolean', description: 'With `tree`: omit anonymous container nodes (default true).' },
      prune: { type: 'boolean', description: 'With `tree`: fold away scaffolding when the budget is tight (default true).' },
      since: { type: 'string', description: 'With `tree`: a snapshot id from an earlier read, to get only the delta.' },
      text: {
        type: 'object',
        additionalProperties: false,
        description: "With `text`: the fields to read — `{}` gives the focused control and its selection. Same semantics as computer_ui's `text`.",
        properties: {
          focused: { type: 'boolean' },
          selection: { type: 'boolean' },
          document: { type: 'boolean' },
          selected: { type: 'boolean' },
        },
      },
      text_target: {
        type: 'object',
        additionalProperties: false,
        description: "With `text`: which control to read — a `ref` from a read, or an exact selector. Same shape as computer_ui's `text_target`.",
        properties: {
          ref: { type: 'string' },
          automation_id: { type: 'string' },
          name: { type: 'string' },
          control_type: { type: 'string' },
          class_name: { type: 'string' },
          index: { type: 'integer' },
          hwnd: { type: 'integer' },
        },
      },
      max_text_chars: { type: 'integer', description: 'With `text`: shared character budget (default 2000, maximum 16000).' },
      max_selected: { type: 'integer', description: 'With `text`: how many selected items are listed (default 20, maximum 100).' },
      scale: { type: 'number', description: 'With `shot`: downscale the capture (0.5 halves both edges).' },
      format: { type: 'string', enum: ['jpeg', 'png'], description: "With `shot`: 'jpeg' (default, fewer bytes) or 'png'." },
      detail: {
        type: 'string',
        enum: ['high', 'original', 'legacy'],
        description: "With `shot`: image policy — `high` (default here) caps the longest edge and byte size and re-captures smaller when needed; `original` keeps the capture resolution; `legacy` adds nothing. The component value carries `imageBudget`.",
      },
      settle_ms: { type: 'integer', description: "With `shot`: the floor on how old the last write must be before capturing, shared with computer_screenshot." },
      provider: {
        type: 'string',
        enum: ['auto', 'printwindow', 'wgc', 'dxgi'],
        description: "With `shot`: how the pixels are obtained (same meanings as computer_screenshot.provider). 'wgc' reads a covered window's own pixels but cannot serve a region; 'auto' only falls back after the PrintWindow path fails, and says so in `capture.fallbackReason`.",
      },
      save_path: { type: 'string', description: 'With `shot`: also write the image here.' },
      consistency: {
        type: 'string',
        enum: ['best_effort', 'quiescent'],
        description: "`best_effort` (default) samples immediately and reports whether this plugin had a write in flight. `quiescent` first waits briefly for this conversation's own calls to finish — it still cannot promise the application was frozen.",
      },
      deliverable: { type: 'boolean', description: 'With `shot`: keep the image as evidence (copied, hashed, expiring) and return `deliverable.url`.' },
      caption: { type: 'string', description: 'With `deliverable`: a short description shown next to the reference.' },
      max_bytes: { type: 'integer', description: 'UTF-8 byte ceiling for the text parts of this answer (default 8192). The window list is paged against it; the tree is not cut in half.' },
      max_chars: { type: 'integer', description: 'Character ceiling for the text parts, applied alongside `max_bytes`.' },
      timeout_ms: { type: 'integer', description: 'One budget for the whole observation — resolution, capture, tree and text (default 20000, max 60000). A component that cannot start in time reports `timeout` instead of running past it.' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          observation_id: { type: 'string', required: true },
          scope: { type: 'string', required: true, enum: ['window', 'mixed', 'desktop'] },
          target: { type: 'object', additionalProperties: true },
          consistency: { type: 'object', additionalProperties: true, required: true },
          components: { type: 'object', additionalProperties: true, required: true },
          timing: { type: 'object', additionalProperties: true },
          budget: { type: 'object', additionalProperties: true },
          // 方案 P1-4：每个组件自己的采样区间与可行动性，以及被扣下的 ref 与原因。
          sampling: { type: 'array', items: { type: 'object', additionalProperties: true } },
          displayOnly: { type: 'boolean' },
          refsWithheld: { type: 'array', items: { type: 'object', additionalProperties: true } },
          // 方案 R6–R10：这份回执里的组件是并行还是串行，以及为什么。
          plan: {
            type: 'object',
            additionalProperties: true,
            properties: {
              code: { type: 'string', description: 'PLAN_OK / PLAN_WRITE_FORCED_SERIAL / PLAN_EMPTY' },
              waves: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: '每波里可以同时跑的组件' },
              serialized: { type: 'array', items: { type: 'string' } },
              executedAs: { type: 'string' },
              why: { type: 'string' },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const blocks = [];
        const target = value.target ?? {};
        const where = target.hwnd === undefined || Number(target.hwnd) === 0
          ? 'no window resolved'
          : `hwnd=${target.hwnd}${target.title ? ` "${target.title}"` : ''}${target.process ? ` [${target.process}]` : ''}`;
        const lines = [`observation ${value.observation_id} (scope ${value.scope}) — ${where}`];
        const consistency = value.consistency ?? {};
        lines.push(`consistency: ${consistency.state ?? 'unknown'}${Number.isFinite(consistency.waitedMs) && consistency.waitedMs > 0 ? ` (waited ${consistency.waitedMs} ms)` : ''}${consistency.plugin_writes_overlap === true ? ' — a plugin write overlapped this sample' : ''}`);
        for (const [name, component] of Object.entries(value.components ?? {})) {
          if (component.status === 'not_requested') continue;
          if (component.status !== 'ok') {
            lines.push(`${name}: ${component.status}${component.error?.code ? ` (${component.error.code})` : ''}${component.error?.message ? ` — ${component.error.message}` : ''}`);
            continue;
          }
          if (name === 'shot' && component.value !== undefined) {
            const shot = component.value;
            lines.push(`shot: ${shot.width}x${shot.height}${shot.width !== shot.imageWidth ? ` -> ${shot.imageWidth}x${shot.imageHeight}` : ''} ${shot.format}${component.actionable === true && shot.frame !== undefined ? `, frame ${shot.frame}` : ''}${shot.source ? ` (${shot.source})` : ''}`);
          } else if (name === 'tree' && component.value !== undefined) {
            const tree = component.value;
            const delta = tree.delta?.known === true ? `, delta: ${tree.delta.added} added / ${tree.delta.removed} removed / ${tree.delta.altered} altered` : '';
            lines.push(`tree: ${tree.nodes?.length ?? 0} node(s) of ${tree.walked ?? 0} walked${tree.truncated === true ? ', truncated' : ''}${delta}${tree.snapshot ? `, snapshot ${tree.snapshot}` : ''}`);
          } else if (name === 'windows' && component.value !== undefined) {
            const windows = component.value;
            lines.push(`windows: ${windows.rows?.length ?? 0} of ${windows.total ?? windows.rows?.length ?? 0}${windows.hasMore === true ? ' (more — narrow the filter or page with computer_windows)' : ''}`);
          } else if (name === 'text' && component.value !== undefined) {
            const text = component.value;
            lines.push(`text: ${text.target?.ok === true ? (text.focused?.summary ?? 'read') : `not read — ${text.target?.status ?? 'no target'}`}${text.document?.value ? `, document ${text.document.value.length} chars` : ''}`);
          } else {
            lines.push(`${name}: ok`);
          }
        }
        const budget = value.budget ?? {};
        if (Number.isFinite(budget.textBytes)) lines.push(`budget: ${budget.textBytes}/${budget.maxBytes ?? '?'} bytes${budget.truncated === true ? ' (truncated)' : ''}`);
        if (typeof value.note === 'string' && value.note !== '') lines.push(value.note);
        blocks.push({ type: 'text', text: lines.join('\n') });
        const shot = value.components?.shot?.value;
        if (shot?.deliverable) blocks.push({ type: 'text', text: `Kept evidence: ${shot.deliverable.url} (expires ${new Date(shot.deliverable.expiresAt).toISOString()}).` });
        if (shot?.image !== undefined) blocks.push({ type: 'image', attachment: shot.image });
        else if (shot?.path !== undefined && value.components?.shot?.status === 'ok') blocks.push({ type: 'text', text: `the image is at ${shot.path}` });
        return blocks;
      },
    },
    // 方案 v2.1 §5.3：`window` + `include:['text']` 的定向文本读可以与别的读并行；混合采集
    // （shot/tree/windows）、跟随前台、按 app 解析目标、要求静止、要写文件的观察保持独占。
    isConcurrencySafe: isParallelTargetText,
    async execute(args, exec) {
      requireGrant(exec);
      const startedAt = Date.now();
      // 方案 K01 / P0-3：这个观察的预算就是公开调用在入口处建立的那个**同一次**预算。
      // 旧实现在这里又算了一个自己的 deadline，而它下面的 `capture()` 再按自己的上限重新计时一次，
      // 于是 `timeout_ms: 800` 的观察能花 800 ms 在组件上、再让截图自己再花一段——两个预算，
      // 谁都不是上限。现在只有一个：上下文说还剩多少，观察就能花多少。
      const sharedContext = callContextOf(exec);
      const fallbackBudgetMs = Math.min(60_000, Math.max(500, Number.isFinite(Number(args.timeout_ms)) ? Number(args.timeout_ms) : 20_000));
      const budgetMs = sharedContext === null ? fallbackBudgetMs : sharedContext.budgetMs;
      const deadlineAt = startedAt + fallbackBudgetMs;
      const remaining = () => (sharedContext === null ? Math.max(0, deadlineAt - Date.now()) : sharedContext.remainingMs());
      const include = normalizeObserveInclude(args.include);
      const wants = (name) => include.includes(name);
      const sessionId = String(exec?.agent?.session?.id ?? '');
      const maxBytes = Number.isFinite(Number(args.max_bytes)) && Number(args.max_bytes) > 0 ? Math.floor(Number(args.max_bytes)) : 8192;
      const maxChars = Number.isFinite(Number(args.max_chars)) && Number(args.max_chars) > 0 ? Math.floor(Number(args.max_chars)) : Number.POSITIVE_INFINITY;

      const observation = {
        observation_id: `obs-${randomBytes(6).toString('hex')}`,
        scope: 'mixed',
        target: {},
        consistency: { state: 'best_effort', plugin_writes_overlap: false, waitedMs: 0 },
        components: {},
        timing: { totalMs: null, components: {} },
        budget: { textBytes: 0, maxBytes, truncated: false },
      };
      const componentStarted = (name) => { observation.timing.components[name] = { startedAt: Date.now() }; };
      const componentFinished = (name) => {
        const entry = observation.timing.components[name];
        if (entry !== undefined) {
          entry.ms = Math.max(0, Date.now() - entry.startedAt);
          // 方案 P1-4：`startedAt` 留着——每个组件的采样区间就是从这里读的，删掉它只能得到"花了多久"。
          entry.endedAt = entry.startedAt + entry.ms;
        }
      };

      // ---------------------------------------------------------------- target names
      //
      // 方案 v2.1 §5.3：目标必须**先**知道，`consistency` 才有东西可判——它要问的是"有没有一次会
      // 改变这个目标的写在飞"，而不是"这个会话在飞的调用有几个"。原来是构成顺序反了：consistency 在
      // 枚举与目标解析之前，于是它只能用会话级计数（见下面 `relatedInFlightWrites` 的注释）。
      const wantedWindow = Number.isFinite(Number(args.window)) && Number(args.window) > 0 ? Number(args.window) : 0;
      const wantedApp = typeof args.app === 'string' && args.app.trim() !== '' ? args.app.trim() : '';
      if (wantedWindow !== 0 && wantedApp !== '') {
        throw new Error('[BAD_REQUEST] computer_observe takes `window` or `app`, not both: a handle already names one window, and an app filter is how you find one.');
      }

      /**
       * 这一次观察相关的**在飞写入**（方案 v2.1 §5.3 配套接线第 4 条）。
       *
       * `execution.count(sessionId)` 统计的是"这个会话在飞的调用"，**读取也算在内**：拿它当"有写在飞"
       * 会让每一次观察把自己数进去——`quiescent` 于是永远在等自己（白等满等待预算），`best_effort`
       * 于是永远报 `overlapping_write`。写账本（`writeLog`）只在真正要派发写的时候开条目，那才是这个
       * 问题的证据，而且复用的是已有账本，不是新造一套。
       *
       * 判据是**目标相关**而不是会话相关：共享的是一整块桌面，别的会话的一次点击同样改变这一屏像素；
       * 反过来，写另一扇窗不该让一次定向文本读去等。没有窗口目标的写（键盘、整屏坐标）影响所有目标。
       * @param targetHwnd - 这次观察点名的窗口句柄，0 表示整屏/前台观察。
       * @returns 写账本里的相关条目（可能为空）。
       */
      const relatedInFlightWrites = (targetHwnd) => {
        const all = writeLog.inFlight();
        if (targetHwnd === 0) return all;
        return all.filter((one) => {
          const hwnd = Number(one.target?.hwnd ?? 0);
          return hwnd === 0 || hwnd === targetHwnd;
        });
      };

      // ---------------------------------------------------------------- consistency
      if (args.consistency === 'quiescent') {
        const waitedFrom = Date.now();
        const waitBudget = Math.min(2000, Math.max(0, remaining()));
        while (relatedInFlightWrites(wantedWindow).length > 0 && Date.now() - waitedFrom < waitBudget) {
          await new Promise((resolve) => { const timer = setTimeout(resolve, 25); timer.unref?.(); });
          if (exec.signal?.aborted === true) break;
        }
        const pending = relatedInFlightWrites(wantedWindow);
        // `isStopping` 仍然要算：停止流程本身不是"写"，但它同样意味着这一屏马上会变。
        const overlap = pending.length > 0 || execution.isStopping(sessionId);
        observation.consistency = {
          state: overlap ? 'overlapping_write' : 'quiescent',
          plugin_writes_overlap: overlap,
          waitedMs: Math.max(0, Date.now() - waitedFrom),
          writesInFlight: pending.length,
        };
      } else {
        const pending = relatedInFlightWrites(wantedWindow);
        observation.consistency = { state: 'best_effort', plugin_writes_overlap: pending.length > 0, waitedMs: 0, writesInFlight: pending.length };
      }

      // ------------------------------------------------- enumerate once, for every component
      //
      // One enumeration answers resolution, the `windows` component and the mixed-scope
      // foreground target. Doing it once is what makes "the tree came from the window the list
      // showed" a statement about the same moment rather than about two reads.
      //
      // S3：目标已经由调用方点名（`window`）时，截图不需要等枚举——它在 capture 道上先跑，
      // 枚举在 read 道上同时跑，两个采样区间因此真的重叠。有写在飞时不做这件事：那会把竞态写进结果。
      // `execution.count()` 把**这一次**观察也算在飞，用它当"有写在飞"会让每一次观察都自我阻塞；
      // 写账本里的条目才是真的写（`writeLog.begin` 只在写路径上开）。
      const inFlightWrites = relatedInFlightWrites(wantedWindow);
      const laneDecision = observationLanes.decide({
        writeInFlight: inFlightWrites.length,
        writeTargets: inFlightWrites.map((one) => Number(one.target?.hwnd ?? 0)).filter((one) => one > 0),
        readTarget: wantedWindow,
      });
      const earlyShot = wants('shot') && wantedWindow !== 0 && remaining() >= 300 && laneDecision.ok === true
        ? observationLanes.run('capture', () => capture(exec, {
            window: wantedWindow,
            path: args.save_path,
            scale: args.scale,
            format: resolveFormat(args.format, args.save_path),
            settleMs: args.settle_ms,
            detail: args.detail ?? 'high',
            provider: args.provider,
          }))
        : null;
      // 提前采的那一帧可能在截止时间/解析失败时不被使用：先挂一个处理器，避免未处理的拒绝。
      earlyShot?.catch(() => undefined);
      let listing = null;
      let listingFailure = null;
      componentStarted('windows');
      try {
        const read = await observationLanes.run('read', () => call(exec, 'windows', {}, { timeoutMs: Math.max(1, Math.min(8000, remaining())) }));
        listing = read.value;
      } catch (error) {
        listingFailure = error;
      }
      componentFinished('windows');
      const list = Array.isArray(listing?.windows) ? listing.windows : [];
      // 方案 P0-5 第 5 步：这次枚举就是之后核验写动作的依据。
      windowMemory.note(String(exec?.agent?.session?.id ?? ''), list);

      // ---------------------------------------------------------------- target resolution
      let resolved = null;
      let resolutionNote = '';
      if (wantedWindow !== 0) {
        observation.scope = 'window';
        const found = list.find((window) => Number(window.hwnd) === wantedWindow);
        if (found === undefined) {
          resolutionNote = `hwnd ${wantedWindow} is not among the ${list.length} visible windows, so it was not observed. It may have closed or never existed; enumerate again (computer_windows) and use a handle from that reply.`;
        } else {
          resolved = { hwnd: wantedWindow, title: String(found.title ?? ''), process: String(found.process ?? ''), pid: Number(found.pid ?? 0) };
        }
      } else if (wantedApp !== '') {
        observation.scope = 'window';
        const match = matchAppWindows(list, wantedApp, args.title);
        if (match.state === 'resolved') {
          resolved = match.target;
        } else if (match.state === 'ambiguous') {
          observation.target = { candidates: match.candidates, total: match.total };
          resolutionNote = match.hint;
        } else {
          observation.target = { candidates: match.candidates };
          resolutionNote = match.hint ?? `no visible window belongs to ${wantedApp}`;
        }
      } else if (listingFailure !== null) {
        observation.scope = 'desktop';
        resolutionNote = 'the window list could not be read, so the screenshot is the desktop and no tree was attempted; pass `window` to skip resolution';
      } else {
        observation.scope = 'mixed';
        const foreground = list.find((window) => window.foreground === true) ?? null;
        if (foreground !== null) {
          resolved = { hwnd: Number(foreground.hwnd ?? 0), title: String(foreground.title ?? ''), process: String(foreground.process ?? ''), pid: Number(foreground.pid ?? 0) };
          resolutionNote = 'no `window`/`app` was given: the screenshot is the desktop, while the tree and text are the window that had focus at this moment.';
        } else {
          resolutionNote = 'no `window`/`app` was given and no window holds the foreground: the screenshot is the desktop and no tree was attempted.';
        }
      }
      if (resolved !== null) observation.target = { ...resolved };
      const targetHwnd = resolved?.hwnd ?? 0;

      // ------------------------------------------------- 方案 §7.4: text-only, one named control
      //
      // `include: ['text']` 且 `text_target` 点名了**一个**控件时，问题只是"那个控件里的文字是什么"，
      // 而 worker 早就有这条定向读（`uitext`，`TextCommand.Run`）：它按 selector 找到那一个元素并读它的
      // 文本，不需要先走一遍 `uitree` 再把树丢掉。
      //
      // 只接 `document` 这一个字段，是因为只有它和定向读是同一件事。focused/selection/selected 读的是
      // "焦点控件/选区/选中项"，把定向读的结果冒充成它们，就是拿不完整的数据说等价——那三个字段、
      // 以及 `ref` 形式的 target（它需要主 worker 的描述符与 runtimeId）一律留在原来的整树路径上。
      // 定向读失败也只是退回原路径：一次降级不该把这次观察变成失败。
      const targetedTextEligible = shouldUseTargetedText({ include, text: args.text, textTarget: args.text_target, windowHwnd: targetHwnd });
      let targetedText = null;
      let targetedTextNote = '';
      if (targetedTextEligible) {
        try {
          const selector = normalizeTextTarget(args.text_target);
          const read = await call(exec, 'uitext', {
            hwnd: Number(selector.hwnd ?? 0) > 0 ? Number(selector.hwnd) : targetHwnd,
            automationId: selector.automation_id,
            name: selector.name,
            controlType: selector.control_type,
            className: selector.class_name,
            index: selector.index ?? 0,
            maxTextChars: Number(args.max_text_chars ?? 20000),
            textRange: 'both',
          // 8.4（方案 §8）：这条定向文本读**不产生**任何供主 worker 按 ref 复用的对象——上面只取
          // `read.value` / `read.truncated` 两个标量，没有 `refs.noteSnapshot`、没有
          // `mintElementTokens`、没有 snapshot id。所以它和 `uitree` 一样可以放到只读通道上：
          // 截图还在采的时候它就能开始采样，而不是在主 worker 的队列口排在那一帧后面。
          // 通道选择顺序要如实说清：`call()` 里 `uitext` 先走 textObserver（另一个进程），
          // `readLane` 只改变**降级路径**——observer 不可用时，它落到只读 worker，而不是主 worker。
          // `text_target: { ref }` 不进这条分支（`shouldUseTargetedText` 已在 8030 行拒掉），
          // 所以"按 ref 读"仍然留在原路径上。
          }, { timeoutMs: Math.max(1000, Math.min(30_000, remaining() - 250)), retryRead: false, readLane: true });
          targetedText = {
            target: { ok: true, source: 'selector', note: 'resolved by selector and read through the worker\'s targeted text read' },
            document: { status: 'ok', value: String(read.value ?? ''), truncated: read.truncated === true },
          };
        } catch (targetedFailure) {
          // 定向读不可用（旧 worker、没有文本模式、元素已经变了）：退回整树路径，并把原因留在这条观察里。
          targetedTextNote = `the targeted text read did not answer (${targetedFailure?.message ?? targetedFailure}), so this text was read through the accessibility tree instead`;
        }
      }

      // ------------------------------------------------- S3: the tree may start now, on its own lane
      //
      // 树读取只有在"不需要同一个 worker 的快照/ref"时才能换通道：`since` 是增量、`text_target`
      // 是一个 ref，两者都指向那条通道自己的注册表。其余情况下把 `uitree` 放到只读通道上，
      // 让它在截图还没结束时就开始采样；写仍然走主 worker，按 host descriptor + runtimeId 解析。
      const wantsTreeLane = targetedText === null && (wants('tree') || wants('text'));
      const laneTreeEligible = wantsTreeLane && targetHwnd > 0 && laneDecision.ok === true
        && args.since === undefined && args.text_target === undefined && remaining() >= 500;
      let treeTask = null;
      let treeArgs = null;
      let treeSearch = false;
      let treeTextTarget = null;
      if (laneTreeEligible) {
        treeSearch = [args.filter, args.name, args.control_type, args.automation_id].some((value) => typeof value === 'string' && value !== '');
        treeTextTarget = normalizeTextTarget(args.text_target);
        treeArgs = {
          hwnd: targetHwnd,
          filter: args.filter,
          patterns: args.patterns,
          skipEmpty: args.skip_empty,
          prune: args.prune,
          since: undefined,
          settleMs: args.settle_ms,
          maxDepth: Math.min(10, Math.max(1, Number(args.max_depth ?? 5))),
          maxNodes: Math.min(1500, Math.max(10, Number(args.max_nodes ?? 250))),
          ...(wants('text') ? { text: args.text ?? {}, textTarget: treeTextTarget, maxTextChars: args.max_text_chars, maxSelected: args.max_selected } : {}),
          ...(Number.isFinite(Number(args.max_visited)) && Number(args.max_visited) >= 0
            ? { maxVisited: Math.min(200000, Math.max(0, Math.floor(Number(args.max_visited)))) }
            : {}),
        };
        treeTask = observationLanes.run('read', () => call(exec, 'uitree', treeArgs, {
          timeoutMs: Math.max(1, Math.min(45_000, remaining() - 250)),
          readLane: true,
          retryRead: false,
        }));
        treeTask.catch(() => undefined);
      }

      // ---------------------------------------------------------------- shot
      if (wants('shot')) {
        // S3：目标点名且没有写在飞时，这一帧已经在 capture 道上跑起来了；否则照旧现在就采。
        // 目标没解析出来时**不使用**提前采的那一帧（它可能是另一块画面），但仍要收掉它的结果。
        const usableEarly = earlyShot !== null && resolved !== null && Number(resolved.hwnd) === wantedWindow;
        // 采样区间要记在**任务真的开始**的那一刻：提前采的那一帧可能在解析完成前就采完了，
        // 用"等它的时长"当区间会把一段已经结束的采集说成和新开始的树重叠。
        if (!usableEarly) componentStarted('shot');
        if (remaining() < 300) {
          observation.components.shot = { status: 'timeout', actionable: false, error: { code: 'DEADLINE', message: 'the deadline was reached before the capture could start' } };
          componentFinished('shot');
        } else {
          try {
            const format = resolveFormat(args.format, args.save_path);
            const earlySettled = usableEarly ? await earlyShot : null;
            const captured = earlySettled !== null
              ? earlySettled.value
              : await capture(exec, {
                window: targetHwnd > 0 && observation.scope === 'window' ? targetHwnd : undefined,
                path: args.save_path,
                scale: args.scale,
                format,
                settleMs: args.settle_ms,
                // 新工具默认走经济模式（方案 P0-2 的迁移路径：新默认先给新入口）。
                detail: args.detail ?? 'high',
                // 方案 P0-1 / K02：observe 的截图组件与 computer_screenshot 走同一个 provider 契约。
                provider: args.provider,
              });
            if (earlySettled !== null) {
              observation.timing.components.shot = { startedAt: earlySettled.startedAt, endedAt: earlySettled.endedAt, ms: Math.max(0, earlySettled.endedAt - earlySettled.startedAt) };
            }
            const mediaType = captured.shot.format === 'jpeg' ? 'image/jpeg' : 'image/png';
            const admitted = await captureService.admit(ctx, captured.path, mediaType, captured.shot.format === 'jpeg' ? 'screen.jpg' : 'screen.png', sessionId, { context: callContextOf(exec) });
            await reportAttachment(exec, captured.shot, admitted);
            const value = shotValue(captured.shot, admitted);
            if (captured.shot.__imageBudget !== undefined) value.imageBudget = captured.shot.__imageBudget;
            if (args.deliverable === true) {
              value.deliverable = registerDeliverable(exec, {
                path: captured.path,
                mediaType,
                caption: typeof args.caption === 'string' && args.caption !== '' ? args.caption : 'observation',
              });
            }
            noteFrameGeometry({ agent: { session: { id: sessionId } } }, value.frame, args, value);
            value.timing = captureTiming({
              captureMs: captured.captureMs,
              admitMs: 0,
              queueMs: captured.queueMs,
              startMs: Number(captured.shot?.__bridgeTiming?.startMs ?? 0),
              shot: captured.shot,
            });
            observation.components.shot = { status: 'ok', actionable: typeof value.frame === 'string' && value.frame !== '', observed_at: new Date().toISOString(), value };
          } catch (error) {
            observation.components.shot = observeFailure(error);
          }
        }
        // 提前采的那一帧已经用自己的实测区间记过时间；再补一次会把区间挪到"等它"之后。
        if (!usableEarly) componentFinished('shot');
      } else {
        observation.components.shot = { status: 'not_requested' };
      }

      // ---------------------------------------------------------------- tree (+ text)
      const wantsTree = wants('tree');
      const wantsText = wants('text');
      if (targetedText !== null) {
        // 定向读已经回答了这次观察唯一的问题：没有树可报，也没有树被采过。
        observation.components.tree = { status: 'not_requested' };
        observation.components.text = { status: 'ok', actionable: true, observed_at: new Date().toISOString(), lane: 'uitext', value: targetedText };
        observation.note = [observation.note, 'text was read through the worker\'s targeted text read; no accessibility tree was collected'].filter(Boolean).join(' ');
      } else if (wantsTree === false && wantsText === false) {
        observation.components.tree = { status: 'not_requested' };
        observation.components.text = { status: 'not_requested' };
      } else if (targetHwnd === 0) {
        const failure = { status: 'failed', actionable: false, error: { code: 'TARGET_UNRESOLVED', message: resolutionNote || 'no window was resolved, so there is nothing to read' } };
        observation.components.tree = wantsTree ? failure : { status: 'not_requested' };
        observation.components.text = wantsText ? { ...failure } : { status: 'not_requested' };
      } else {
        // 树已经在只读通道上跑起来时，它的采样区间是**任务**的区间；再用"等它的时长"记一次
        // 会把一段早于截图结束的读取说成在截图之后才开始。
        if (treeTask === null) componentStarted('tree+text');
        if (remaining() < 500) {
          const timeout = { status: 'timeout', actionable: false, error: { code: 'DEADLINE', message: 'the deadline was reached before the tree could be read' } };
          observation.components.tree = wantsTree ? timeout : { status: 'not_requested' };
          observation.components.text = wantsText ? { ...timeout } : { status: 'not_requested' };
          if (treeTask === null) componentFinished('tree+text');
        } else {
          // 树读取已经在这条通道上跑起来时，这里只等它的结果；否则照旧现在读主 worker。
          const search = treeTask === null
            ? [args.filter, args.name, args.control_type, args.automation_id].some((value) => typeof value === 'string' && value !== '')
            : treeSearch;
          const textTarget = treeTask === null ? normalizeTextTarget(args.text_target) : treeTextTarget;
          const readArgs = treeArgs ?? {
            hwnd: targetHwnd,
            filter: args.filter,
            patterns: args.patterns,
            skipEmpty: args.skip_empty,
            prune: args.prune,
            since: args.since,
            settleMs: args.settle_ms,
            maxDepth: Math.min(10, Math.max(1, Number(args.max_depth ?? 5))),
            maxNodes: Math.min(1500, Math.max(10, Number(args.max_nodes ?? 250))),
            ...(wantsText ? { text: args.text ?? {}, textTarget, maxTextChars: args.max_text_chars, maxSelected: args.max_selected } : {}),
            ...(Number.isFinite(Number(args.max_visited)) && Number(args.max_visited) >= 0
              ? { maxVisited: Math.min(200000, Math.max(0, Math.floor(Number(args.max_visited)))) }
              : {}),
          };
          try {
            // 方案 K01：不再 `Math.max(1000, …)` 补一秒——剩余不足 250 ms 时上面的分支已经返回
            // timeout，这里给的是真实的剩余量，`call()` 也不会再把它放大。
            const treeSettled = treeTask === null ? null : await treeTask;
            const result = treeSettled !== null
              ? treeSettled.value
              : await call(exec, 'uitree', readArgs, { timeoutMs: Math.max(1, Math.min(45_000, remaining() - 250)) });
            if (treeSettled !== null) {
              observation.timing.components['tree+text'] = { startedAt: treeSettled.startedAt, endedAt: treeSettled.endedAt, ms: Math.max(0, treeSettled.endedAt - treeSettled.startedAt) };
            }
            // B12：文本字段在这里先按**来源**处理（小字符串快路径 / 大字符串分块 / 文件），
            // 共享一份字节与字符预算，然后把每个字段实际读了多少写进同一个 text block。
            // 这一步只减少"再复制一份完整 Buffer"，不改变 worker 已经发生过的 IPC。
            const summarised = await summarizeUiTextFields(result?.text, {
              maxBytes: Math.min(64 * 1024, Math.max(1024, Number(args.max_text_chars ?? 20_000) * 2)),
              maxChars: Math.max(0, Number(args.max_text_chars ?? 20_000)),
              signal: exec?.signal ?? null,
              remainingMs: () => remaining(),
            });
            const uiState = stateValue(summarised.text === null ? result : { ...result, text: summarised.text }, search, undefined);
            refs.noteSnapshot(sessionId, uiState.snapshot);
            // 方案 P1-4 的 R4：把"这个 ref 指的是哪个元素"记下来，否则派发前的复核无从比对。
            try {
              const enumerated = Array.isArray(state.lastEnumeration?.windows)
                ? state.lastEnumeration.windows.find((one) => Number(one?.hwnd) === Number(uiState.window?.hwnd ?? 0))
                : null;
              const resolvedPid = Number(uiState.window?.pid ?? 0) || Number(enumerated?.pid ?? 0);
              refs.noteDescriptors(sessionId, { hwnd: uiState.window?.hwnd ?? 0, processId: resolvedPid, processCreatedAt: result.window?.processCreatedAt, view: result.engine === 'com' ? 'uia' : String(result.engine ?? 'uia') }, uiState.nodes ?? []);
              // 方案 §4.5：`observe.tree` 也是一次树读，节点同样要能变成宿主元素 token。
              mintElementTokens({ agent: { session: { id: sessionId } } }, { nodes: uiState.nodes ?? [], hwnd: uiState.window?.hwnd ?? 0, pid: resolvedPid, processCreatedAt: result.window?.processCreatedAt });
            } catch { /* 记不下来就不能假装复核过；跳过即可 */ }
            if (wantsTree) {
              observation.components.tree = {
                status: 'ok',
                actionable: typeof uiState.snapshot === 'string' && uiState.snapshot !== '',
                observed_at: new Date().toISOString(),
                lane: treeTask === null ? 'writer' : 'uia-read',
                ...(treeTask === null ? {} : { note: 'this tree came from the read worker: its refs are valid for writes (the host resolves them by descriptor + runtimeId), but `since` and `text_target: {ref}` need a read in the main worker' }),
                value: uiState,
              };
            } else {
              observation.components.tree = { status: 'not_requested' };
            }
            if (wantsText) {
              observation.components.text = uiState.text === undefined
                ? { status: 'failed', actionable: false, error: { code: 'TEXT_UNAVAILABLE', message: 'the read returned no text block for the target it resolved' } }
                : { status: 'ok', actionable: true, observed_at: new Date().toISOString(), value: uiState.text };
              // 只问文本时仍然发生了一次无障碍采样（方案 P0-3 第 3 步要求公开这件事，而不是声称零成本）。
              if (wantsTree === false) {
                observation.note = [observation.note, 'text was read through one accessibility sample; the tree itself is not returned unless `include` asks for it'].filter(Boolean).join(' ');
              }
            } else {
              observation.components.text = { status: 'not_requested' };
            }
          } catch (error) {
            const failure = observeFailure(error);
            observation.components.tree = wantsTree ? failure : { status: 'not_requested' };
            observation.components.text = wantsText ? { ...failure } : { status: 'not_requested' };
          }
        }
        if (treeTask === null) componentFinished('tree+text');
      }
      // 定向读没成、退回了整树路径时，把那次降级说出来——不然"这次为什么走了整树"只能靠猜。
      if (targetedTextNote !== '') observation.note = [observation.note, targetedTextNote].filter(Boolean).join(' ');

      // ---------------------------------------------------------------- windows
      if (wants('windows')) {
        if (listingFailure !== null) {
          observation.components.windows = observeFailure(listingFailure);
        } else {
          const budget = createReturnBudget({ maxBytes: Math.min(maxBytes, 4096) });
          const rows = list.map((window) => ({
            hwnd: Number(window.hwnd ?? 0),
            title: String(window.title ?? ''),
            process: String(window.process ?? ''),
            pid: Number(window.pid ?? 0),
            foreground: window.foreground === true,
          }));
          const fitted = fitRecords(rows, { budget, render: (row) => JSON.stringify(row) });
          observation.components.windows = {
            status: 'ok',
            actionable: false,
            observed_at: new Date().toISOString(),
            value: {
              rows: fitted.kept,
              total: rows.length,
              omitted: fitted.omitted,
              hasMore: fitted.hasMore,
              budget: fitted.report,
            },
          };
          if (fitted.overBudget) observation.note = 'the window list could not be cut within the budget without dropping a record; raise max_bytes';
        }
      } else {
        observation.components.windows = { status: 'not_requested' };
      }

      // ---------------------------------------------------------------- budget and envelope
      const textBytes = Buffer.byteLength(JSON.stringify({
        tree: observation.components.tree?.value?.nodes ?? [],
        text: observation.components.text?.value ?? null,
        windows: observation.components.windows?.value?.rows ?? [],
      }), 'utf8');
      observation.budget = {
        textBytes,
        maxBytes,
        maxChars: Number.isFinite(maxChars) ? maxChars : null,
        truncated: observation.components.windows?.value?.hasMore === true || observation.components.tree?.value?.truncated === true,
      };
      if (resolutionNote !== '' && observation.note === undefined) observation.note = resolutionNote;
      observation.timing.totalMs = Math.max(0, Date.now() - startedAt);
      observation.timing.budgetMs = budgetMs;
      // 方案 P1-4：组件是不同时刻采样的。各自保留区间，actionability 按组件判定——图成功不会
      // 让失败或过期的树的 ref 一起变成可点；被扣下的 ref 带原因。总区间只用于展示。
      const mergeInput = Object.entries(observation.components ?? {})
        .filter(([, component]) => component?.status !== 'not_requested')
        .map(([name, component]) => {
          // 树与文本是同一次读取的两个组件，计时记在 `tree+text` 下；其余组件用同名键。
          const timingKey = name === 'tree' || name === 'text' ? 'tree+text' : name;
          const timing = observation.timing?.components?.[timingKey] ?? {};
          const sampledFrom = Number.isFinite(Number(timing.startedAt)) ? Number(timing.startedAt) : null;
          const sampledTo = Number.isFinite(Number(timing.endedAt)) ? Number(timing.endedAt) : null;
          const nodes = component?.value?.nodes ?? component?.nodes;
          const refs = Array.isArray(nodes) ? nodes : [];
          const status = component?.status === 'ok' ? 'ok' : 'failed';
          const confidence = status !== 'ok' ? 'unknown' : (component?.stale === true ? 'stale' : 'fresh');
          return { name, status, sampledFrom, sampledTo, confidence, refs };
        });
      const merged = mergeObservation({ components: mergeInput });
      observation.sampling = merged.components;
      observation.displayOnly = merged.displayOnly;
      // 方案 R6–R10 的接线：把"这些组件能不能一起跑"变成回执里的一个字段。
      // 现在三个组件是有先后依赖的（先枚举、再截图、再读树），所以计划必然是一波串行；
      // 把计划写出来，是为了让"没有并行"是**说出来的决定**，而不是没人想过的默认。
      {
        const planned = mergeInput.map((one) => ({ name: one.name, kind: 'read' }));
        const plan = planParallelObservation({ components: planned });
        // S3：这一份回执里到底有没有真并行，用**测量到的采样区间**说，而不是"代码看起来可以并行"。
        const intervals = Object.entries(observation.timing?.components ?? {})
          .filter(([name]) => ['windows', 'shot', 'tree+text'].includes(name))
          .map(([name, entry]) => ({ name, from: Number(entry?.startedAt), to: Number(entry?.endedAt) }))
          .filter((one) => Number.isFinite(one.from) && Number.isFinite(one.to));
        const overlaps = [];
        for (let index = 0; index < intervals.length; index += 1) {
          for (let other = index + 1; other < intervals.length; other += 1) {
            const left = intervals[index];
            const right = intervals[other];
            if (left.from < right.to && right.from < left.to) overlaps.push([left.name, right.name]);
          }
        }
        const overlapped = overlaps.length > 0;
        observation.plan = {
          code: plan.code,
          waves: overlapped ? [overlaps.flat().filter((name, at, all) => all.indexOf(name) === at), ...plan.waves.filter((wave) => !wave.some((name) => ['windows', 'shot', 'tree+text'].includes(name)))] : plan.waves,
          serialized: plan.serialized,
          reason: planned.length === 0 ? 'no component was requested' : plan.reason,
          executedAs: overlapped ? 'parallel' : 'sequential',
          overlap: overlapped,
          overlaps,
          treeLane: treeTask !== null ? 'uia-read' : 'writer',
          readLane: laneDecision.code,
          why: overlapped
            ? `the measured sampling intervals overlapped (${overlaps.map((pair) => pair.join(' ∥ ')).join(', ')}); the tree ran on the read worker and the writes stayed on the writer`
            : laneDecision.code === 'LANE_SERIALIZED_WRITE'
              ? 'a write was in flight when this observation started, so the capture and the enumeration ran one after the other'
              : 'the target had to be resolved before anything could be captured, so the components ran in order',
        };
      }
      if (merged.withheld.length > 0) {
        observation.refsWithheld = merged.withheld;
        if (observation.note === undefined) {
          observation.note = `${merged.withheld.map((one) => `${one.source}: ${one.count} ref(s) withheld (${one.reason})`).join('; ')} — those refs are not actionable; re-observe that component before acting on it.`;
        }
      }
      return observation;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_help',
    description:
      'Read this capability\'s own documentation on demand: the workflow, the failure codes and how to retry, the application rules in force, how computer_observe composes, the retry table, the compatibility matrix. Ask for one topic; unknown topics return the index. Bounded output. Requires 电脑操作.',
    parameters: {
      topic: {
        type: 'string',
        enum: [...DOC_TOPICS],
        description: `Which topic: ${DOC_TOPICS.join(', ')}. 'overview' is the index.`,
      },
      max_bytes: { type: 'integer', description: 'UTF-8 byte ceiling for the text (default 32768). A longer topic is shortened with an explicit count of what was left out.' },
      max_chars: { type: 'integer', description: 'Character ceiling, applied alongside `max_bytes`.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          topic: { type: 'string', required: true },
          known: { type: 'boolean', required: true },
          version: { type: 'string', required: true },
          text: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          chars: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          omittedChars: { type: 'integer' },
          omittedBytes: { type: 'integer' },
          topics: { type: 'array', required: true, items: { type: 'string' } },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      requireGrant(exec);
      // 文档在调用时组装：策略规则、工具清单与重试计数都是"此刻的事实"，不是启动时的快照。
      const documentation = createDocumentation({
        version: VERSION,
        protocol: WORKER_PROTOCOL,
        capabilities: REQUIRED_WORKER_CAPABILITIES,
        policy: appPolicy,
        tools: registeredToolNames,
        steps: () => state.stepsSchemaForHelp,
        describeSteps,
        describeBatch,
        observed: { retryWaits: metrics.retryWaits, retryNoops: metrics.retryNoops },
      });
      return documentation.render(args.topic, {
        maxBytes: Number.isFinite(Number(args.max_bytes)) && Number(args.max_bytes) > 0 ? Math.floor(Number(args.max_bytes)) : 32 * 1024,
        maxChars: Number.isFinite(Number(args.max_chars)) && Number(args.max_chars) > 0 ? Math.floor(Number(args.max_chars)) : Number.POSITIVE_INFINITY,
      });
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_ui',
    description:
      '读一扇窗口的 UIA 树：控件类型、名称、automation id、矩形与支持的 pattern。给 `filter` 或精确 `name` 只返回匹配项。回复会点明是哪扇窗，并在树自上次读取后没变时说明。行渲染紧凑（ref、类型、名称、pattern）；`compact: false` 加几何，`screenshot: true` 附带像素。需要 电脑操作。',
    parameters: compactCapture({
      hwnd: { type: 'integer', description: 'Window handle from computer_windows. Omit to inspect the window that currently has focus.' },
      filter: { type: 'string', description: 'Case-insensitive substring matched against name, automation id, and control type. Matching happens in the backend, which is much faster than dumping the tree and filtering afterwards.' },
      name: { type: 'string', description: 'Exact substring match against the accessible name only — the narrowest and fastest search.' },
      control_type: { type: 'string', description: "Match the control type, e.g. 'Button', 'Edit', 'ListItem'." },
      automation_id: { type: 'string', description: 'Exact automation id match; becomes a server-side query rather than a scan.' },
      max_depth: { type: 'integer', description: 'Tree depth to walk, 1 to 10 (default 5). Ignored when a filter is given, because a search looks at every descendant.' },
      max_nodes: { type: 'integer', description: 'Node budget, 10 to 1500 (default 250). A filtered read usually returns far fewer.' },
      max_visited: { type: 'integer', description: 'Traversal budget: how many nodes the walk may visit before it stops, separate from the node budget (default derived from it; 0 = no limit). Use a small value to bound a huge or hostile tree, a large one when a read came back traversal-truncated.' },
      patterns: { type: 'boolean', description: 'Probe which UI Automation patterns each node supports (invoke/value/text/select/toggle/expand/scroll_item). Default true; false is noticeably faster when you only need names and rectangles.' },
      skip_empty: { type: 'boolean', description: 'Omit nodes with no name, no automation id and no patterns — usually anonymous layout containers that crowd out the controls you actually want. Default true; set false for the literal tree.' },
      compact: { type: 'boolean', description: 'Render rows short by default: ref, type, name, patterns. false also gives each row\'s centre, the omitted-node counts and the pruning notes. The value always carries the full geometry; this only decides what the text spells out.' },
      skip_if_degraded: {
        type: 'boolean',
        description: "With `hwnd`: skip the tree walk when this window was already read as degraded or unavailable within the last 90 s, and return that conclusion instead (default false). Only this explicit form skips: asking for a read is itself new evidence, so an ordinary call always reads.",
      },
      since: { type: 'string', description: 'A snapshot id from an earlier read — see computer_ui.since. Only what changed comes back, with a `delta` summary.' },
      prune: { type: 'boolean', description: '把没人能用的东西折起来：零面积脚手架、连续相似的兄弟节点、预算紧张时优先级最低的行。结构保持：子节点挂回父级、存活行留上下文，带 automation id 或 pattern 的节点永不丢弃（默认 true；false 给原始输出）。' },
      screenshot: { type: 'boolean', description: 'Also capture the screen in the same call, so one round trip gives both the pixels and the tree. With `hwnd` the capture is of *that window* (it renders itself, so whatever covers it is irrelevant), so both halves describe the same thing.' },
      save_path: { type: 'string', description: 'With `screenshot`: write here instead of the plugin temp directory.' },
      scale: { type: 'number', description: 'With `screenshot`: downscale (0.5 halves both edges, roughly quarters bytes and vision tokens).' },
      format: { type: 'string', enum: ['jpeg', 'png'], description: "With `screenshot`: 'jpeg' (default, a quarter of the bytes) or 'png' (lossless)." },
      settle_ms: { type: 'integer', description: 'After a write: how old it must be before the tree is read (default 300, max 5000); time already spent counts.' },
      text: {
        type: 'object',
        additionalProperties: false,
        description: '同时返回本次读取所针对的文本，"读窗口、再读字段"一次调用完成。`{}` 给聚焦控件及其选中；`document: true` 读背后的文档，`selected: true` 列出被选中项。共用 `max_text_chars`；读不出来会说明原因，歧义是 `target_required`。',
        properties: {
          focused: { type: 'boolean', description: 'The focused control as one line: type · name · value (default true once `text` is given).' },
          selection: { type: 'boolean', description: 'The text selected inside the target (default true once `text` is given).' },
          document: { type: 'boolean', description: 'The document behind the target, up to the budget. Off unless asked for — it is the expensive one.' },
          selected: { type: 'boolean', description: 'The items a list or tree has selected (SelectionPattern).' },
        },
      },
      text_target: {
        type: 'object',
        additionalProperties: false,
        description: "`text` reads this control instead of the default: a `ref` or an exact selector — both at once is refused. Without it only the focused control and this read's own rows count; the read never scans the window and answers `target_required`.",
        properties: {
          ref: { type: 'string', description: 'A [s#.#] marker from a computer_ui read; a stale one is reported as unavailable.' },
          automation_id: { type: 'string', description: 'Exact AutomationId.' },
          name: { type: 'string', description: 'Substring of the accessible name.' },
          control_type: { type: 'string', description: "Control type to require, e.g. 'Edit'." },
          class_name: { type: 'string', description: 'Exact window class.' },
          index: { type: 'integer', description: 'Which match when several do, 0-based (default 0).' },
          hwnd: { type: 'integer', description: "Window to look in; defaults to this read's window." },
        },
      },
      max_text_chars: { type: 'integer', description: 'Character budget shared by every text field of this read (default 2000, maximum 16000).' },
      max_selected: { type: 'integer', description: 'How many selected items `text.selected` lists (default 20, maximum 100).' },
      captures: {
        type: 'string',
        enum: ['self', 'related'],
        description: "同时抓像素：'self'（配合 screenshot: true）是这扇窗；'related' 连同它拥有的窗口一起抓——对话框、弹出菜单、工具窗——各一帧，于是弹窗能和树出现在同一条回复里。需要 `hwnd`；弹窗在前，默认两帧、最多三帧，每帧有自己的 frame id。",
      },
      max_captures: { type: 'integer', description: "With captures: 'related', frames to take (default 2, max 3)." },
    }),
    output: {
      schema: UIA_STATE_SCHEMA,
      render: (args, value) => {
        const blocks = [{ type: 'text', text: renderState(value, args?.compact !== false) }];
        // B02: a window this conversation has already read as degraded or unavailable says so
        // here, so the next read is *interpreted* instead of trusted blindly. Deliberately
        // scoped to this window: another window of the same application gets its own probe,
        // because one unreadable panel is not a statement about the application.
        const known = capabilityNote(value.window?.hwnd, value.window?.process, value.window?.pid);
        if (known !== '') blocks.push({ type: 'text', text: known });
        // A read that declined to walk the tree says so in its own words (skip_if_degraded).
        if (typeof value.note === 'string' && value.note !== '') blocks.push({ type: 'text', text: value.note });
        if (value.frames !== undefined) {
          blocks.push({ type: 'text', text: `${value.frames.length} related frame(s), popup first: ${value.frames.map((frame) => `[${frame.frame}] ${frame.relation} z=${frame.zRankKnown === true ? frame.zRank : 'unknown'} hwnd=${frame.windowHwnd} ${frame.width}x${frame.height}`).join('; ')}` });
          for (const frame of value.frames) {
            if (frame.image !== undefined) blocks.push({ type: 'image', attachment: frame.image });
          }
          if (Array.isArray(value.omitted) && value.omitted.length > 0) {
            blocks.push({ type: 'text', text: `not captured: ${value.omitted.map((one) => `hwnd ${one.hwnd} — ${one.reason}`).join('; ')}` });
          }
        }
        if (value.shot === undefined) return blocks;
        blocks.push({ type: 'text', text: screenshotEnvelope(value.shot) });
        if (value.shot.image === undefined) {
          blocks.push({ type: 'text', text: value.shot.note ?? `The image is at ${value.shot.path}.` });
          return blocks;
        }
        blocks.push({ type: 'image', attachment: value.shot.image });
        return blocks;
      },
    },
    async execute(args, exec) {
      requireGrant(exec);
      // The one path that may decline to read: the caller said this probe is optional, and this
      // window was already found degraded or unavailable recently. It answers with that
      // conclusion (and how old it is) instead of paying for the same expensive walk again.
      if (args.skip_if_degraded === true && Number.isFinite(Number(args.hwnd)) && Number(args.hwnd) !== 0) {
        const known = capabilityForHwnd(args.hwnd, String(exec?.agent?.session?.id ?? ''));
        if (known !== undefined && known.state !== 'available' && Date.now() - known.observedAt < PROFILE_COOLDOWN_MS) {
          const ageS = Math.round((Date.now() - known.observedAt) / 1000);
          return {
            window: { hwnd: Number(args.hwnd), title: '', process: String(known.app), pid: Number(known.pid ?? 0) },
            nodes: [],
            truncated: false,
            searched: false,
            mode: 'skipped-degraded',
            digest: '',
            walked: 0,
            skipped: 0,
            note: `this window was read as ${known.state} ${ageS}s ago (${known.evidence}), and skip_if_degraded was set, so the tree was not walked again. Leave that argument out to read it anyway (asking is itself evidence), or work from a capture instead.`,
          };
        }
      }
      // 方案 P0-5 第 5 步：读一扇窗之前也确认这个句柄还是本会话读过的那扇——读错窗口同样会让
      // 后面的动作建立在别人的界面上。
      if (Number(args.hwnd ?? 0) > 0) {
        const guard = await guardWindow(exec, args.hwnd, 'UI read');
        if (guard.ok !== true) throw new Error(`[${guard.code ?? 'WINDOW_REUSED'}] ${guard.reason}`);
      }
      const search = [args.filter, args.name, args.control_type, args.automation_id].some((value) => typeof value === 'string' && value !== '');
      const textTarget = normalizeTextTarget(args.text_target);
      const treeArgs = {
        hwnd: args.hwnd,
        filter: args.filter,
        name: args.name,
        controlType: args.control_type,
        automationId: args.automation_id,
        patterns: args.patterns,
        skipEmpty: args.skip_empty,
        prune: args.prune,
        since: args.since,
        settleMs: args.settle_ms,
        // B1: the text this read is about travels with it, on one shared budget.
        text: args.text,
        textTarget,
        maxTextChars: args.max_text_chars,
        maxSelected: args.max_selected,
        maxDepth: Math.min(10, Math.max(1, args.max_depth ?? 5)),
        maxNodes: Math.min(1500, Math.max(10, args.max_nodes ?? 250)),
        // §7.4 第 2 条: the traversal budget, separate from the node budget. Left unset unless
        // the caller names it, so no existing read becomes truncated by this feature; the
        // worker derives a generous default of its own and says when it was hit.
        ...(Number.isFinite(Number(args.max_visited)) && Number(args.max_visited) >= 0
          ? { maxVisited: Math.min(200000, Math.max(0, Math.floor(Number(args.max_visited)))) }
          : {}),
      };
      let result;
      let treeFailure = '';
      try {
        result = await call(exec, 'uitree', treeArgs, { timeoutMs: Math.max(actionTimeoutMs, 45_000) });
      } catch (error) {
        if (!/\[UIA_READ_TIMEOUT\]/.test(String(error?.message)) ||
            !(args.captures === 'related' || args.screenshot === true)) throw error;
        callContextOf(exec)?.assertLive();
        treeFailure = 'UIA_READ_TIMEOUT: the control tree could not be read; it is unavailable, not empty. The requested screenshot is returned so you can continue visually.';
        result = { window: { hwnd: Number(args.hwnd ?? 0) }, nodes: [], truncated: true, mode: 'unavailable' };
      }
      // A tree served by the MSAA bridge is not this window's tree. The worker says so; the
      // process is replaced and the read is retried once, because a worker that is serving the
      // bridge for a process stays that way and every later read would be a different, poorer
      // view of the same window.
      let restarted = false;
      if (result.legacy === true && Date.now() - state.lastLegacyRestartMs > 60_000) {
        // Once a minute at most: a genuinely legacy application answers this way for every read,
        // and replacing the worker each time would turn a diagnosis into a thrash.
        state.lastLegacyRestartMs = Date.now();
        await restartBackend();
        restarted = true;
        result = await call(exec, 'uitree', treeArgs, { timeoutMs: Math.max(actionTimeoutMs, 45_000) });
      }
      let cachedShot;
      // A related capture on a read (8.txt §7): the tree of the window the caller named plus
      // one frame per window that belongs to it. The frames ride the same reply, so "the
      // menu is open — which item is where" stays one call.
      let relatedFrames;
      let relatedOmitted;
      if (args.captures === 'related') {
        if (!Number.isFinite(Number(args.hwnd)) || Number(args.hwnd) <= 0) {
          throw new Error("[BAD_REQUEST] captures: 'related' needs `hwnd`: it captures that window and the windows that belong to it.");
        }
        await mkdir(shotRoot, { recursive: true });
        const relatedPath = args.save_path ?? captureService.nextCapturePath(shotRoot, resolveFormat(args.format, args.save_path), exec?.agent?.session?.id);
        const related = await withCaptureExclusion(() => call(exec, 'screenshot', {
          window: Number(args.hwnd),
          captures: 'related',
          maxCaptures: args.max_captures,
          path: relatedPath,
          scale: args.scale,
          format: resolveFormat(args.format, args.save_path),
          settleMs: args.settle_ms,
        }, { timeoutMs: Math.max(actionTimeoutMs, 45_000) }));
        relatedFrames = [];
        for (const one of Array.isArray(related?.captures) ? related.captures : []) {
          const frameType = one.format === 'jpeg' ? 'image/jpeg' : 'image/png';
          const frameAdmitted = await captureService.admit(ctx, one.path, frameType, one.format === 'jpeg' ? 'screen.jpg' : 'screen.png', exec?.agent?.session?.id, { context: callContextOf(exec) });
          await reportAttachment(exec, one, frameAdmitted);
          const entry = {
            frame: String(one.frame ?? ''),
            windowHwnd: Number(one.windowHwnd ?? args.hwnd),
            relation: String(one.relation ?? 'self'),
            x: Number(one.x ?? 0),
            y: Number(one.y ?? 0),
            width: Number(one.width ?? 0),
            height: Number(one.height ?? 0),
            path: String(one.path ?? ''),
          };
          if (Number.isFinite(Number(one.ownerHwnd))) entry.ownerHwnd = Number(one.ownerHwnd);
          if (Number.isFinite(Number(one.zRank))) entry.zRank = Number(one.zRank);
          entry.zRankKnown = one.zRankKnown === true;
          if (typeof one.windowTitle === 'string' && one.windowTitle !== '') entry.windowTitle = one.windowTitle;
          if (Number.isFinite(Number(one.imageWidth))) entry.imageWidth = Number(one.imageWidth);
          if (Number.isFinite(Number(one.imageHeight))) entry.imageHeight = Number(one.imageHeight);
          if (Number.isFinite(Number(one.effectiveScale ?? one.scale))) entry.scale = Number(one.effectiveScale ?? one.scale);
          if (typeof one.source === 'string' && one.source !== '') entry.source = one.source;
          if (typeof one.note === 'string' && one.note !== '') entry.note = one.note;
          if (frameAdmitted?.image !== undefined) entry.image = frameAdmitted.image;
          noteFrameGeometry(exec, entry.frame, { window: entry.windowHwnd }, entry);
          relatedFrames.push(entry);
        }
        if (relatedFrames.length === 0) {
          const why = (Array.isArray(related?.omitted) ? related.omitted : []).map((one) => `hwnd ${one.hwnd}: ${one.reason}`).join('; ');
          throw new Error(`[CAPTURE_SURFACE_UNAVAILABLE] hwnd ${Number(args.hwnd)} and the windows that belong to it could not be captured${why === '' ? '' : ` — ${why}`}.`);
        }
        if (Array.isArray(related.omitted) && related.omitted.length > 0) relatedOmitted = related.omitted.map((row) => ({ ...row }));
      }
      if (args.screenshot === true) {
        const format = resolveFormat(args.format, args.save_path);
        // The tree and the pixels have to be of the same thing. A read of hwnd 42 that
        // returned a picture of the screen was two observations in one reply, and the
        // second one was whatever happened to be in front.
        const viaWindow = Number.isFinite(Number(args.hwnd)) && Number(args.hwnd) > 0;
        const { shot, path } = await capture(exec, {
          path: args.save_path,
          scale: args.scale,
          format,
          window: viaWindow ? Number(args.hwnd) : undefined,
          settleMs: args.settle_ms,
        });
        const mediaType = shot.format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const admitted = await captureService.admit(ctx, path, mediaType, shot.format === 'jpeg' ? 'screen.jpg' : 'screen.png', exec?.agent?.session?.id, { context: callContextOf(exec) });
        await reportAttachment(exec, shot, admitted);
        cachedShot = { shot, admitted };
      }
      // B12：与 computer_ui 同一条路径——文本先按来源处理，再进 `stateValue`。
      const summarisedResult = await summarizeUiTextFields(result?.text, {
        maxBytes: Math.min(64 * 1024, Math.max(1024, Number(args.max_text_chars ?? 20_000) * 2)),
        maxChars: Math.max(0, Number(args.max_text_chars ?? 20_000)),
        signal: exec?.signal ?? null,
        remainingMs: () => {
          const remainingForText = callContextOf(exec)?.remainingMs?.();
          return Number.isFinite(remainingForText) ? Number(remainingForText) : Number.POSITIVE_INFINITY;
        },
      });
      const value = stateValue(summarisedResult.text === null ? result : { ...result, text: summarisedResult.text }, search, cachedShot);
      if (treeFailure !== '') value.note = treeFailure;
      if (relatedFrames !== undefined) {
        value.frames = relatedFrames;
        if (relatedOmitted !== undefined) value.omitted = relatedOmitted;
      }
      if (value.shot !== undefined) noteFrameGeometry(exec, value.shot.frame, args, value.shot);
      if (restarted) {
        value.note = result.legacy === true
          ? 'the worker was restarted because it was answering through the legacy accessibility bridge, and this read still came back from it; treat the control types and ids as approximate'
          : 'the worker was answering through the legacy accessibility bridge and was restarted; this tree comes from the replacement';
      }
      // The key names the read, so a delta against one snapshot is not mistaken for a
      // repeat of the full read with the same selectors.
      markObservation(exec, `ui|${value.window.hwnd}|${value.mode}|${args.filter ?? ''}|${args.name ?? ''}|${args.control_type ?? ''}|${args.automation_id ?? ''}|${args.max_depth ?? ''}|${args.max_nodes ?? ''}|${args.patterns ?? ''}|${args.skip_empty ?? ''}|since=${args.since ?? ''}|prune=${args.prune ?? ''}|text=${args.text === undefined ? 'off' : JSON.stringify(args.text)}|tt=${textTarget === undefined ? '' : 'set'}|mtc=${args.max_text_chars ?? ''}`, value);
      // The refs in this read now belong to this conversation: acting on one from
      // another conversation is refused before it can pin an element nobody here chose.
      refs.noteSnapshot(exec?.agent?.session?.id, value.snapshot);
      // 复核第 3 条 / R4：ref 要能在**派发之前**被复核，就必须在它被展示的这一刻记下描述符。
      // 只记快照是不够的——`descriptorFor` 找不到记录时，R4 的比对会静默跳过，而这里正是最常用的
      // ref 来源（`computer_ui` 的树）。记下来的描述符只含这次读取真的给出的字段，缺的不补。
      refs.noteDescriptors(exec?.agent?.session?.id, { hwnd: value.window.hwnd, processId: value.window.pid, processCreatedAt:result.window?.processCreatedAt, view: result.engine === 'com' ? 'uia' : String(result.engine ?? 'uia') }, value.nodes);
      // 方案 §4.5：同一刻也把这一代的节点登记成宿主元素 token（`elementAuthority: off` 时不登记）。
      mintElementTokens(exec, { nodes: value.nodes, hwnd: value.window.hwnd, pid: value.window.pid,processCreatedAt:result.window?.processCreatedAt });
      return value;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_ui_action',
    description:
      "操作主桌面窗口的 UI Automation 控件。invoke、set_value 等会改动主桌面应用，后台任务需要在当前对话批准。独立后台应用使用 computer_app_session 的 watch/step。需要 电脑操作。",
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: "Windows UI Automation action on the main desktop. 'legacy_action' fires the MSAA default action. The same actions work as computer_actions steps.",
        enum: UIA_ACTION_LIST,
      },
      hwnd: { type: 'integer', description: 'Window handle from computer_windows. Omit to act inside the window that currently has focus.' },
      ref: {
        type: 'string',
        description:
          "computer_ui 打出的 [s#.#] 标记：就是这个元素，绑定到产生它的那次读取。窗口会重新读一遍，元素按祖先路径、automation id、控件类型与位置匹配；`reresolved`/`drift` 说明它是在别处被找到的。来自 worker 重启前或已被裁剪快照的 ref 会以 [STALE_REF] 拒绝。",
      },
      automation_id: { type: 'string', description: "Exact AutomationId, as reported by computer_ui. The most stable selector when present." },
      name: { type: 'string', description: 'Case-insensitive substring of the accessible name, e.g. "保存" or "Save".' },
      control_type: { type: 'string', description: "Control type to require, e.g. 'Button', 'Edit', 'ListItem', 'MenuItem', 'TabItem', 'Document'." },
      class_name: { type: 'string', description: 'Exact window class of the control, as reported by computer_ui — a last resort when a control has neither a name nor an automation id.' },
      index: { type: 'integer', description: 'Which match to use when several match, 0-based (default 0).' },
      value: { type: 'string', description: "The text to write for 'set_value'." },
      before_value: { type: 'boolean', description: "Read and report the previous value before 'set_value'." },
      text: { type: 'string', description: "For 'select_text': the text to locate inside the element." },
      prefix: { type: 'string', description: "For 'select_text': text that must appear immediately before the match, to pick the right occurrence when the string repeats. An ambiguous match is refused rather than resolved to the first hit." },
      suffix: { type: 'string', description: "For 'select_text': text that must appear immediately after the match." },
      selection_type: { type: 'string', enum: ['text', 'cursor_before', 'cursor_after'], description: "For 'select_text': select the match (default), or collapse onto its start/end to place the caret there." },
      text_range: {
        type: 'string',
        enum: ['head', 'tail', 'both'],
        description: "For 'get_text' on a long document: which end to keep. 'both' (default) keeps the start and the end with a marker for what was omitted; 'tail' keeps only the end — the part that matters for logs, consoles and chats; 'head' keeps only the start.",
      },
      max_text_chars: {
        type: 'integer',
        description: "For 'get_text': how many characters of the document to return (default 20000). The byte ceiling (8192) applies too; what is omitted is reported rather than silently dropped.",
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          value: { type: 'string' },
          truncated: { type: 'boolean' },
          // 复核第 4 条 / P1-1 的"首尾"：只在这段文本真的被裁过时出现，说明保留的是哪一头、省掉了多少。
          textBytes: { type: 'integer' },
          originalBytes: { type: 'integer' },
          omittedChars: { type: 'integer' },
          textRange: { type: 'string', enum: ['head', 'tail', 'both'] },
          textSizeKnown: { type: 'boolean', description: 'False for bounded endpoint reads whose omitted middle was not measured.' },
          // 方案 P2-3 的桌面 before：set_value 覆盖掉的原值。`known:false` = 读不出来，不猜。
          before: {
            type: 'object',
            additionalProperties: false,
            description: "For 'set_value': what the control held before this write, so a mistyped value can be put back. known=false means it could not be read (no ValuePattern, or the element changed) — the write still happened.",
            properties: {
              known: { type: 'boolean', required: true },
              value: { type: 'string' },
              // B6/B7: the sampled pre-state. Every field is optional so an older reader still works,
              // and `known` stays required: 'I could not read it' is an answer, a missing field is not.
              schema: { type: 'string' },
              status: { type: 'string' },
              sampledAt: { type: 'integer' },
              focusedHwnd: { type: 'integer' },
              code: { type: 'string' },
              source: { type: 'string' },
              ageMs: { type: 'integer' },
              // 方案 §7.2：采样区间与时钟域。`sampledAt` 是"这次观察完成的时刻"，但一次采样横跨多个
              // 顺序 getter，所以它必须带一个**区间**和产出它的时钟域；否则跨进程对齐时只能拿接收时刻充数。
              sampleWindow: {
                type: 'object',
                additionalProperties: false,
                description: 'When the sample ran and on which clock: a sample spans several sequential getters, so an instant alone cannot be compared with a dispatch time.',
                properties: {
                  clockDomain: { type: 'string', required: true },
                  from: { type: 'number', required: true },
                  to: { type: 'number', required: true },
                  budgetMs: { type: 'number' },
                  budgetSource: { type: 'string' },
                },
              },
              focus: {
                type: 'object',
                additionalProperties: false,
                description: 'Where the foreground fact came from (a cached enumeration or a fresh read), when it was observed, and how old it was at read time. Never negative.',
                properties: {
                  status: { type: 'string', required: true },
                  source: { type: 'string' },
                  observedAt: { type: 'integer' },
                  ageMs: { type: 'integer' },
                  code: { type: 'string' },
                },
              },
              target: {
                type: 'object',
                additionalProperties: false,
                description: 'The identity of the control this sample is about: handle, process and runtime id only.',
                properties: {
                  hwnd: { type: 'integer' },
                  pid: { type: 'integer' },
                  runtimeId: { type: 'string' },
                  generation: { type: 'string' },
                  // 控件的屏幕矩形（不是匹配到的文本范围）：两者在 click_text 里是不同的事实。
                  rect: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      x: { type: 'integer', required: true },
                      y: { type: 'integer', required: true },
                      width: { type: 'integer', required: true },
                      height: { type: 'integer', required: true },
                    },
                  },
                },
              },
              control: {
                type: 'object',
                additionalProperties: false,
                description: 'The control-level sample. supportedPatterns is only WHICH capabilities exist, not their current value; patternStates reports unavailable + NOT_EXPOSED_BY_WORKER for what this build cannot read.',
                properties: {
                  status: { type: 'string', required: true },
                  // 哪条命令产出了 pattern 当前值（`observer.uiastate`）。没有它，`status: ok` 的 toggle
                  // 与一个"从别处猜出来的 ok"在回执上长得一样。
                  stateSource: { type: 'string' },
                  source: { type: 'string' },
                  observedAt: { type: 'integer' },
                  ageMs: { type: 'integer' },
                  code: { type: 'string' },
                  enabled: { type: 'boolean' },
                  offscreen: { type: 'boolean' },
                  controlType: { type: 'string' },
                  runtimeId: { type: 'string' },
                  supportedPatterns: { type: 'array', items: { type: 'string' } },
                  patternStates: { type: 'object', additionalProperties: true },
                },
              },
              selection: {
                type: 'object',
                additionalProperties: false,
                description: 'The selection as it was before the action: length and digest only, never the text. status ok with chars 0 is a known-empty selection.',
                properties: {
                  status: { type: 'string', required: true },
                  chars: { type: 'integer' },
                  sha256: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          verified: { type: 'boolean' },
          rect: {
            type: 'object',
            additionalProperties: false,
            description: "For 'click_text': the screen rectangle of the matched text range — what was actually clicked.",
            properties: {
              x: { type: 'integer', required: true },
              y: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
            },
          },
          matched: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              name: { type: 'string', required: true },
              controlType: { type: 'string', required: true },
              automationId: { type: 'string', required: true },
              x: { type: 'integer', required: true },
              y: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              patterns: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          ref: { type: 'string' },
          reresolved: { type: 'boolean' },
          drift: { type: 'integer' },
          resolvedVia: { type: 'string' },
          // 复核第 3 条：这次 ref 动作在派发前**到底比过没有**。`checked: false` 一定带 `why`——
          // "没比成"和"比过且通过"在回执里必须长得不一样。
          refBinding: {
            type: 'object',
            additionalProperties: false,
            description: 'Whether the ref was bound to a recorded element and compared before dispatch. checked=false always names the reason in why; it never means "compared and equal".',
            properties: {
              protocol: { type: 'integer' },
              state: { type: 'string', enum: ['prepared', 'committed'] },
              ref: { type: 'string', required: true },
              checked: { type: 'boolean', required: true },
              generation: { type: 'string' },
              why: { type: 'string' },
              consumed: { type: 'boolean' },
              // 方案 §4.2/§4.5：ref 背后那张宿主元素 token 的判定。`state:'unrecorded'` 是"这一代没有它的
              // token"（常态），不是"元素不对"；`mode` 说明这条判定当时有没有拦截权。
              element: {
                type: 'object',
                additionalProperties: false,
                description: 'What the host element authority said about this ref. unrecorded means no token was minted for that node in this worker generation; denied means the token exists but no longer holds.',
                properties: {
                  mode: { type: 'string', enum: ['shadow', 'host'] },
                  state: { type: 'string' },
                  code: { type: 'string' },
                  token: { type: 'string' },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const type = value.matched.controlType.replace('ControlType.', '');
        const label = value.matched.name ? `"${value.matched.name}"` : `(unnamed ${type})`;
        const centre = value.matched.width > 0
          ? ` centre=(${Math.round(value.matched.x + value.matched.width / 2)},${Math.round(value.matched.y + value.matched.height / 2)})`
          : '';
        // The ref moved: say so on every receipt, because the caller pinned a position
        // and got a different one. It is the difference between "it worked" and "it
        // worked on the element that is there now".
        const moved = value.reresolved === true
          ? ` (the ref's element had moved: re-resolved ${value.drift === undefined ? '' : `${value.drift}px `}from where it was read)`
          : '';
        if (value.action === 'get_value') {
          return [{ type: 'text', text: `${type} ${label}${centre} currently holds: ${value.value ?? ''}${moved}` }];
        }
        if (value.action === 'set_value') {
          // Report what the control holds now, not what was asked for: those differ
          // exactly when the write did not take, which is the case worth surfacing.
          const write = value.verified === true
            ? `Set ${type} ${label}${centre} to ${JSON.stringify(value.value ?? '')}.`
            : `Asked ${type} ${label}${centre} to hold ${JSON.stringify(value.value ?? '')}, but the control reports something else now — read it back with get_value before relying on it.`;
          return [{ type: 'text', text: `${write}${moved}` }];
        }
        if (value.action === 'get_text') {
          const note = value.truncated === true ? ' (truncated)' : '';
          return [{ type: 'text', text: `${type} ${label}${centre} text${note}:\n${value.value ?? ''}` }];
        }
        if (value.action === 'select_text') {
          return [{ type: 'text', text: `Selected ${JSON.stringify(value.value ?? '')} in ${type} ${label}${centre}.${moved}` }];
        }
        if (value.action === 'get_caret') {
          const where = value.rect === undefined ? '' : ` at (${value.rect.x},${value.rect.y})`;
          const line = value.value === '' ? '' : ` on line: ${value.value}`;
          return [{ type: 'text', text: `Caret${where}${line}` }];
        }
        if (value.action === 'click_text' || value.action === 'locate_text') {
          const where = value.rect === undefined ? '' : ` at (${Math.round(value.rect.x + value.rect.width / 2)},${Math.round(value.rect.y + value.rect.height / 2)})`;
          const verb = value.action === 'click_text' ? 'Clicked' : 'Located';
          return [{ type: 'text', text: `${verb} ${JSON.stringify(value.value ?? '')}${where} inside ${type} ${label}.${moved}` }];
        }
        return [{ type: 'text', text: `${value.action} on ${type} ${label}${centre} succeeded.${moved}` }];
      },
    },
    async execute(args, exec) {
      requireGrant(exec);
      const action = String(args.action ?? '').toLowerCase();
      if (!UIA_ACTION_LIST.includes(action)) {
        throw new Error(`[BAD_REQUEST] computer_ui_action needs one of ${UIA_ACTION_LIST.join(', ')}; got '${args.action ?? ''}'`);
      }

      const windowLevelAction = ['restore', 'minimize', 'maximize', 'close'].includes(action);
      const hasExplicitSelector = args.ref !== undefined || args.automation_id !== undefined || args.name !== undefined || args.control_type !== undefined || args.class_name !== undefined;
      const defaultedWindowSelector = !hasExplicitSelector && windowLevelAction && Number(args.hwnd ?? 0) > 0;
      const effectiveControlType = defaultedWindowSelector ? 'Window' : args.control_type;
      if (!hasExplicitSelector && !defaultedWindowSelector) {
        throw new Error('[BAD_REQUEST] computer_ui_action needs at least one selector: ref, automation_id, name, control_type, or class_name.');
      }
      // A ref is pinned to the read that minted it, and a read belongs to one
      // conversation. Refusing a foreign ref here is what keeps "this exact element" from
      // meaning "this exact element in someone else's window".
      refs.assertRefOwnership(exec?.agent?.session?.id, args.ref);
      // 复核第 3 条 / 方案 P1-4 的 R1：**权威表**先回答一次——这条 ref 还是不是这个会话、这一代、
      // 这扇窗、没花过的那一张。它是唯一的结论来源（不再散落成几个 if），拒绝码直接点名是哪一条不成立。
      const refAuthority = refs.resolveRef(exec?.agent?.session?.id, args.ref, {
        target: Number(args.hwnd ?? 0) > 0 ? { hwnd: args.hwnd } : null,
      });
      if (refAuthority.ok !== true) {
        const error = new Error(`[${refAuthority.code}] ${refAuthority.reason} (action_sent=false, element_lookup=not_found, recovery=computer_ui)`);
        error.code = refAuthority.code;
        error.delivery = 'not_sent';
        throw error;
      }

      // 方案 P1-4 的 R4：ref 式动作也要复核——让 writer 用记下来的描述符重读同一元素，再与当时比对。
      // 只在能比的时候比（automationId + 窗口 + pid 都在）：缺字段导致的失败是"没比成"，不是"元素变了"。
      //
      // 复核第 3 条：**"没比成"必须说出来**。旧版本跳过时不留任何痕迹，回执看起来和"比过且通过"完全一样；
      // 现在结果里带 `refBinding`，`checked:false` 会写清是哪种缺口（没有描述符 / 字段不全 / 复核器不可用），
      // 于是"引用被绑定过"是一句有证据的话，而不是一个假设。
      const refBinding = { ref: String(args.ref ?? ''), checked: false, generation: String(state.backend?.info?.generation ?? '') };
      const recorded = args.ref ? refs.descriptorFor(exec?.agent?.session?.id, args.ref) : null;
      const transactionalWrite = Number(state.backend?.info?.protocol) >= 4 && args.ref && MUTATING_UIA_ACTIONS.includes(action);
      if (args.ref && !transactionalWrite && String(config?.writerDryValidate ?? 'auto') !== 'off') {
        const currentGeneration = String(state.backend?.info?.generation ?? '');
        if (recorded === null) {
          refBinding.why = 'no descriptor was recorded for this ref, so nothing could be compared';
        } else if (recorded.generation !== undefined && recorded.generation !== '' && currentGeneration !== '' && String(recorded.generation) !== currentGeneration) {
          // 换过 worker：ref 指向的是上一张登记表。worker 自己也会拒，但在这里拒能给出更准确的原因，
          // 且发生在任何输入发出之前。
          const error = new Error(`[REF_STALE_GENERATION] ref '${String(args.ref)}' was minted by worker generation ${String(recorded.generation)}, and this worker is ${currentGeneration}: the registry that named that element is gone. Read the window again with computer_ui and use a ref from that read. (action_sent=false, element_lookup=not_found, recovery=computer_ui)`);
          error.code = 'REF_STALE_GENERATION';
          error.delivery = 'not_sent';
          throw error;
        } else {
          // 只有 COM 视图的描述符能和 writer 的解析结果比：managed 包装给出的控件类型名字不是同一套，
          // 比出来的"变了"其实只是两个 provider 的说法不同。
          const comparableView = String(recorded.providerView ?? '') === 'uia' || String(recorded.providerView ?? '') === 'com';
          const comparable = comparableView && String(recorded.automationId ?? '') !== ''
            && String(recorded.windowHwnd ?? '') !== '' && String(recorded.processId ?? '') !== '';
          if (!comparableView) {
            refBinding.why = `the read was served by the "${String(recorded.providerView)}" provider, whose control-type names the COM writer cannot compare`;
          } else if (comparable) {
            refBinding.generation = String(recorded.generation ?? currentGeneration);
            try {
              const observed = await call(exec, 'writerresolve', {
                windowHwnd: recorded.windowHwnd,
                view: recorded.providerView,
                automationId: recorded.automationId,
                runtimeId: recorded.runtimeId,
                path: recorded.path,
              }, { timeoutMs: 8_000 });
              const verdict = dryValidate({
                descriptor: { ...recorded, identityFallback: recorded.identityFallback },
                observed,
                sessionId: String(exec?.agent?.session?.id ?? ''),
                requireTicket: false,
              });
              if (verdict.ok !== true) {
                throw new Error(`[${verdict.code}] ${verdict.reason} (action_sent=false, element_lookup=none, recovery=computer_ui)`);
              }
              refBinding.checked = true;
            } catch (dryFailure) {
              const message = String(dryFailure?.message ?? dryFailure);
              // 复核本身不可用（旧 worker、读不到树）：跳过，但绝不声称"已经复核过"。
              if (!/unknown command|WORKER_UNKNOWN_COMMAND|not supported|WRITER_READER_UNAVAILABLE|not implemented/i.test(message)) throw dryFailure;
              refBinding.why = `the resolver was unavailable (${message.slice(0, 120)}), so nothing was compared`;
            }
          } else {
            refBinding.why = 'the recorded descriptor lacks automationId / window / pid, so a comparison would be a guess';
          }
        }
      }
      // 方案 §4.2 / §4.5：ref 背后如果有宿主元素 token，就在这里把它的 verdict 说出来。
      //
      // 三种模式的区别只在"能不能拦"：`shadow` 只记录；`host`（默认）在**身份不再成立**时于派发前拒绝；
      // `off` 不做任何事。
      if (refBinding.ref !== '' && elementAuthorityMode !== 'off') {
        const recorded = refs.descriptorFor(exec?.agent?.session?.id, args.ref);
        const nodeId = String(recorded?.runtimeId ?? '');
        const token = nodeId === '' ? '' : hostElements.tokenFor(nodeId,String(exec?.agent?.session?.id??''),args.ref);
        if (token === '') {
          // 没有 token 是常态：这一代树还没登记过，或这次读被 provider 裁剪得没有 runtimeId。
          // 不把"没有 token"写成"元素不对"——那是两件事。
          refBinding.element = { mode: elementAuthorityMode, state: 'unrecorded', code: 'TOKEN_UNKNOWN' };
          if(elementAuthorityMode==='host')throw Object.assign(new Error('[TOKEN_UNKNOWN] re-observe this element before acting (action_sent=false)'),{code:'TOKEN_UNKNOWN',delivery:'not_sent'});
        } else {
          const verdict = hostElements.authorize({
            token,
            session: String(exec?.agent?.session?.id ?? ''),
            generation: String(state.backend?.info?.generation ?? ''),
            hwnd: Number(recorded?.windowHwnd ?? 0),
            forAction: true,
          });
          refBinding.element = {
            mode: elementAuthorityMode,
            state: verdict.ok === true ? 'actionable' : 'denied',
            code: String(verdict.code ?? 'OK'),
            ...(typeof verdict.tokenDigest === 'string' ? { token: verdict.tokenDigest } : {}),
          };
          // 只有"身份不再成立"才拦。`PREVIEW_ONLY` 是一句"没有可再次定位的提示"，不是"这个元素不对"：
          // v4 的 prepare/commit 仍然会用 runtimeId 复核它。拦掉 preview 等于让一半没有 automationId 的
          // 真控件突然不能用——那不是更安全。
          const identityFailure = verdict.ok !== true;
          if (identityFailure && elementAuthorityMode === 'host') {
            const error = new Error(`[${verdict.code}] ref '${String(args.ref)}' does not hold as a host element: ${String(verdict.reason ?? '')} (action_sent=false, element_lookup=stale, recovery=computer_ui)`);
            error.code = String(verdict.code ?? 'ELEMENT_AUTHORITY_DENIED');
            error.delivery = 'not_sent';
            throw error;
          }
        }
      }
      if (action === 'set_value' && typeof args.value !== 'string') {
        throw new Error("[BAD_REQUEST] computer_ui_action with action 'set_value' needs a value.");
      }      if (action === 'select_text' && typeof args.text !== 'string') {
        throw new Error("[BAD_REQUEST] computer_ui_action with action 'select_text' needs the text to locate.");
      }
      // 复核第 4 条：`text_range` 在**派发之前**校验——一个打错的取值不该先读一次文档再被拒。
      if (args.text_range !== undefined && !['head', 'tail', 'both'].includes(String(args.text_range).toLowerCase())) {
        throw new Error(`[BAD_REQUEST] computer_ui_action get_text accepts text_range 'head', 'tail' or 'both'; got '${args.text_range}'.`);
      }
      // 方案 P0-5 第 5 步：写动作点名句柄时，派发前再确认这个句柄还是本会话读过的那扇窗。
      // A strong transaction already checks this exact window, process instance and runtime ID
      // in both native prepare and commit.
      const transactionChecksWindow = transactionalWrite && recorded?.runtimeId && recorded.processCreatedAt &&
        Number(recorded.processId) > 0 && Number(recorded.windowHwnd) === Number(args.hwnd);
      if (Number(args.hwnd ?? 0) > 0 && !transactionChecksWindow) {
        const guard = await guardWindow(exec, args.hwnd, 'UI action', { allowMinimized: action === 'restore' });
        if (guard.ok !== true) throw new Error(`[${guard.code ?? 'WINDOW_REUSED'}] ${guard.reason}`);
      }
      /**
       * 方案 P1-4 的 R4：**先解析、不派发**。
       *
       * `uiadry` 走的是 `uiact` 同一个解析器，所以"解析不到"和"解析到多个"可以在任何输入发出之前被拒绝
       * ——这正是把点击落到错控件上的那个失败。它**还不能**回答"是不是你观察到的那个节点"：宿主没有保存
       * `computer_ui` 那次读取的 descriptor（见 docs/upgrade/k18-writer-dry.json 的 remaining）。
       * 旧 worker 没有 `uiadry` 时跳过这一检查，而不是让动作失败。
       */
      // 默认 auto：`uiadry` 与 `uiact` 走同一个解析器，解析不到/不唯一就在派发前拒绝。
      // 预检本身失败（旧 worker 没有这条命令、或传输失败）时跳过，绝不因此拦下动作。
      // 只对**选择器**式的动作做预检：`uiadry` 解析的是 selector，而 worker 的 `ref` 是"快照 + 序号"，
      // 那张表在 `computer_ui` 的读取缓存里，`Engine.Dry` 拿不到。ref 式动作已由 `assertRefOwnership`
      // 与快照代次钉住，这里不再假装能复核它（早先版本会让 ref 动作被 WRITER_NOT_FOUND 误拒）。
      const drySelector = String(args.ref ?? '').trim() === '';
      let dry = null;
      // 默认 auto。实测（真实 Notepad，`uiact get_value` 是只读）：`uiadry` 与 `uiact` 对同一 selector
      // 的结论一致——都解析不到 Document/Edit（uiadry 报 WRITER_NOT_FOUND，uiact 静默 matched:null）。
      // 所以打开预检不会拒掉"本来能成功"的动作，只是把静默的 null 换成有名字的拒绝。
      if (String(config?.writerDryValidate ?? 'auto') !== 'off' && drySelector && !defaultedWindowSelector && Number(args.hwnd ?? 0) > 0) {
        // 预检只回答"解析得到吗、唯一吗"。回答这个问题的是 `uiadry` 自己的 ok/code；
        // "是不是你观察到的那个节点"要等宿主保存 descriptor（见 k18 账本的 remaining），这里不假装能答。
        try {
          dry = await call(exec, 'uiadry', {
            hwnd: args.hwnd,
            automationId: args.automation_id,
            name: args.name,
            controlType: effectiveControlType,
            className: args.class_name,
            index: args.index ?? 0,
          }, { timeoutMs: 8_000 });
        } catch {
          // 预检本身不可用（旧 worker 没有这条命令、或传输失败）：跳过它，但**不**声称做过检查。
          dry = null;
        }
        // 只拒绝"可能打错控件"的那一种：多个候选。解析不到时**不拦**——打不到的东西不可能被点中，
        // 而 uiact 自己会给出更具体的理由（例如文本区间的具体错误），拦在这里只会把诊断换成一句"没找到"。
        if (dry !== null && dry.code === 'WRITER_AMBIGUOUS') {
          throw new Error(`[WRITER_AMBIGUOUS] ${String(dry.error ?? 'several elements match the selector')}; none of them can be called the original element (action_sent=false, element_lookup=ambiguous, recovery=computer_ui)`);
        }
      }
      // 方案 P2-3 的"桌面 before"：`set_value` 会覆盖掉控件里原来的内容，而回执只说了新值。
      // 先读一次旧值——读失败就不假装知道（`known: false`），写入本身照旧进行：这不是一道闸门，
      // 而是一条"我替换掉了什么"的记录，让调用方能在写错之后把它放回去。
      let before = null;
      if (action === 'set_value' && (args.before_value ?? config?.beforeValue === 'always')) {
        try {
          const previous = await call(exec, 'uiact', {
            action: 'get_value',
            hwnd: args.hwnd,
            ref: args.ref,
            automationId: args.automation_id,
            name: args.name,
            controlType: effectiveControlType,
            className: args.class_name,
            index: args.index ?? 0,
          }, { timeoutMs: 8_000 });
          before = { known: true, value: String(previous?.value ?? '') };
        } catch {
          // 读不出来（没有 ValuePattern、旧 worker、元素已经变了）：写照旧，只是没有 before。
          before = { known: false };
        }
      }
      let actionPayload = {
        action,
        hwnd: args.hwnd,
        ref: args.ref,
        automationId: args.automation_id,
        name: args.name,
        controlType: effectiveControlType,
        className: args.class_name,
        index: args.index ?? 0,
        value: args.value,
        text: args.text,
        prefix: args.prefix,
        suffix: args.suffix,
        selectionType: args.selection_type,
        textRange: args.text_range ?? 'both',
        maxTextChars: args.max_text_chars ?? 20000,
      };
      let prepared;
      if (transactionalWrite) {
        const descriptor=recorded;
        if(!descriptor?.runtimeId)throw new Error('[WRITER_NO_RUNTIME_ID] re-observe before a transactional write');
        const session=sessionKey(exec?.agent?.session?.id);
        const payload={...actionPayload,hwnd:Number(descriptor.windowHwnd),ref:undefined,automationId:descriptor.automationId,name:descriptor.name??actionPayload.name,controlType:descriptor.controlType,className:descriptor.className,index:0};
        prepared=await call(exec,'writerprepare',{session,reference:args.ref,generation:descriptor.generation,descriptor,payload},
          {timeoutMs:8000,retryRead:false,expectedGeneration:descriptor.generation});
        actionPayload={...actionPayload,commitTicket:prepared.ticket,commitSession:session};
        refBinding.checked=true;refBinding.protocol=4;refBinding.state='prepared';delete refBinding.why;
      }
      // 瘦身（P2-3）：`click_text`/`select_text` 的**自动前态采样**已删除（原 B6/B7 那条隔离只读采样）。
      // `set_value` 的精确旧值仍走上面那条既有路径：它是动作本身的参数（写入前的值），不是审计记录，
      // 所以没有跟着删。
      const boundedRead=action==='get_text' && state.backend?.info?.capabilities?.includes('text.bounded');
      if(boundedRead && args.ref){
        const descriptor=refs.descriptorFor(exec?.agent?.session?.id,args.ref);
        if(!descriptor?.runtimeId)throw new Error('[WRITER_NO_RUNTIME_ID] re-observe before bounded reference reads');
        actionPayload={...actionPayload,ref:undefined,hwnd:Number(descriptor.windowHwnd),automationId:descriptor.automationId,name:descriptor.name,controlType:descriptor.controlType,className:descriptor.className,expectedRuntimeId:descriptor.runtimeId};
      }
      let result;
      let committed = false;
      try {
        const rect = prepared?.rect ?? prepared?.matched ?? recorded?.rect ?? dry?.rect ?? dry?.matched;
        if (['invoke', 'toggle', 'select', 'expand', 'collapse', 'click_text', 'legacy_action', 'set_value', 'focus', 'select_text'].includes(action) &&
            rect?.offscreen !== true && rect?.width > 0 && rect?.height > 0) {
          await glideForegroundCursor(exec, Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2),
            { uia: true, localDesktop: transactionalWrite });
        }
        if (actionPayload.commitTicket) refs.consumeRef(args.ref);
        result = await call(exec, boundedRead ? 'uitext' : 'uiact', actionPayload,
          { interactive: true, timeoutMs: Math.max(actionTimeoutMs, 45000), retryRead: false,
            expectedGeneration: actionPayload.commitTicket ? recorded.generation : undefined, localDesktop: transactionalWrite });
        committed = result?.ok !== false;
      } finally {
        if (!committed && actionPayload.commitTicket) await state.backend?.request('writerabort', {
          ticket: actionPayload.commitTicket, session: actionPayload.commitSession,
        }, { timeoutMs: 500 }).catch(() => {});
      }
      const outcome = {
        action: result.action,
        matched: {
          name: String(result.matched?.name ?? ''),
          controlType: String(result.matched?.controlType ?? 'ControlType.Unknown'),
          automationId: String(result.matched?.automationId ?? ''),
          x: Number(result.matched?.x ?? 0),
          y: Number(result.matched?.y ?? 0),
          width: Number(result.matched?.width ?? 0),
          height: Number(result.matched?.height ?? 0),
          patterns: Array.isArray(result.matched?.patterns) ? result.matched.patterns.map((p) => String(p)) : [],
        },
      };
      // 复核第 3 条：把"这条 ref 在派发前比过没有"写进回执。只有真的用过 ref 的动作才带它。
      if (refBinding.ref !== '') outcome.refBinding = refBinding;
      // 桌面 before：这一次 set_value 替换掉了什么。`known: false` 表示读不出来——不猜。
      if (before !== null) outcome.before = before;
      // 会改桌面的动作**花掉**这张引用（一次写一次票）。读值/读文本不花：同一个元素读两次是同一件事。
      if (refBinding.ref !== '' && MUTATING_UIA_ACTIONS.includes(action)) {
        const spent = refs.consumeRef(refBinding.ref);
        if (spent !== null || actionPayload.commitTicket) outcome.refBinding = { ...refBinding, consumed: true, ...(actionPayload.commitTicket?{state:'committed'}:{}) };
      }
      // `value` is added only for the actions where it means something. It must be
      // omitted rather than set to undefined: a present-but-undefined key still
      // fails a `type: 'string'` check, because the host validates the object it
      // received and not a JSON round-trip of it.
      if (action === 'get_value' || action === 'set_value' || action === 'get_text' || action === 'select_text' || action === 'click_text' || action === 'locate_text' || action === 'get_caret') {
        outcome.value = String(result.value ?? '');
      }
      // A write that reports success and did not happen is the failure the caller is
      // least equipped to notice, so set_value reads the control back and says whether
      // the control now holds what it was asked to hold. A mismatch is reported rather
      // than refused: fields legitimately transform what they are given (uppercasing,
      // masking, truncation), and the actionable fact is what it holds now.
      if (action === 'set_value') {
        outcome.verified = outcome.value === String(args.value ?? '');
      }
      if (action === 'get_text') {
        // 复核第 4 条 / 方案 P1-1 的"首尾"：文档文本常常很长，而**有意思的那一段往往在末尾**（日志、
        // 控制台、聊天记录）。只从头上砍断等于永远看不到它。这里复用 clipboard 已经在用的 `headTail`：
        // 保留首尾、中间用标记说明被省略了多少，并把 `text_range` 交给调用方选只要哪一头。
        //
        // Native TextPattern reads bounded endpoint ranges before transport; this final
        // pass also enforces the public byte ceiling and supports older workers.
        const range = String(args.text_range ?? 'both').toLowerCase();
        const whole = String(result.value ?? '');
        const budgetChars = Number.isFinite(Number(args.max_text_chars)) && Number(args.max_text_chars) > 0
          ? Math.floor(Number(args.max_text_chars))
          : 20_000;
        const fitted = headTail(whole, {
          maxBytes: 8192,
          maxChars: budgetChars,
          strategy: range === 'head' ? 'head' : range === 'tail' ? 'tail' : 'head+tail',
          ...(boundedRead && result.truncated === true ? { marker: () => '\n[... omitted; total length unknown ...]\n' } : {}),
        });
        outcome.value = fitted.text;
        outcome.truncated = result.truncated === true || fitted.truncated === true;
        if (boundedRead) outcome.textSizeKnown = result.truncated !== true;
        if (result.truncated === true) outcome.textRange = range;
        if (fitted.truncated) {
          outcome.textBytes = fitted.returnedBytes;
          if (!boundedRead || result.truncated !== true) {
            outcome.originalBytes = fitted.originalBytes;
            outcome.omittedChars = fitted.omittedChars;
          }
          outcome.textRange = range;
        }
      }
      if ((action === 'click_text' || action === 'locate_text' || action === 'get_caret') && result.rect !== undefined && result.rect !== null) {
        outcome.rect = {
          x: Number(result.rect.x ?? 0),
          y: Number(result.rect.y ?? 0),
          width: Number(result.rect.width ?? 0),
          height: Number(result.rect.height ?? 0),
        };
      }
      // Only present when the action was addressed by ref, and only when the element
      // was actually found somewhere other than where the ref was read.
      if (typeof result.ref === 'string' && result.ref !== '') {
        outcome.ref = result.ref;
        if (result.reresolved === true) {
          outcome.reresolved = true;
          outcome.drift = Number(result.drift ?? 0);
        }
        // How the ref was re-found: `automation-id` means one provider query answered it,
        // `tree-walk` means the window's tree had to be read. Useful when a ref action
        // feels slow, and it is the measurable half of "don't fetch the tree twice".
        if (typeof result.resolvedVia === 'string' && result.resolvedVia !== '') outcome.resolvedVia = result.resolvedVia;
      }
      return outcome;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_clipboard',
    description:
      'Read the system clipboard, write text to it, or clear it. This is the reliable way to get text *out* of an application: select it, copy it with computer_key, then read it here — far better than trying to read rendered pixels. Requires 电脑操作.',
    parameters: {
      op: { type: 'string', required: true, enum: ['get', 'set', 'clear'], description: "The operation: 'get' returns the current text, 'set' replaces it with `text`, 'clear' empties it." },
      text: { type: 'string', description: "For 'set': the text to put on the clipboard." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          op: { type: 'string', required: true },
          text: { type: 'string' },
          length: { type: 'integer', required: true, description: 'Characters on the clipboard — the whole original, not just the part returned.' },
          truncated: { type: 'boolean' },
          // 方案 P1-1：长文本保留首尾，并把省略量按两个单位报出来，调用方据此决定要不要分段读。
          textBytes: { type: 'integer', description: 'UTF-8 bytes of `text` as returned.' },
          originalBytes: { type: 'integer', description: 'UTF-8 bytes of the whole clipboard text.' },
          omittedChars: { type: 'integer' },
          omittedBytes: { type: 'integer' },
          marker: { type: 'string', description: 'The omission line inserted between the kept head and tail.' },
        },
      },
      render: (_args, value) => {
        if (value.op === 'set') return [{ type: 'text', text: `The clipboard now holds ${value.length} character(s).` }];
        if (value.op === 'clear') return [{ type: 'text', text: 'The clipboard was cleared.' }];
        if (value.length === 0) return [{ type: 'text', text: 'The clipboard holds no text.' }];
        const omitted = Number(value.omittedBytes ?? 0);
        const note = value.truncated === true
          ? ` (truncated — ${Number(value.omittedChars ?? 0)} more character(s) / ${omitted} more byte(s) are not shown; the head and the tail are)`
          : '';
        return [{ type: 'text', text: `clipboard${note}:\n${value.text ?? ''}` }];
      },
    },
    async execute(args, exec) {
      requireGrant(exec);
      const op = String(args.op ?? '').toLowerCase();
      if (!['get', 'set', 'clear'].includes(op)) throw new Error(`[BAD_REQUEST] computer_clipboard needs op 'get', 'set' or 'clear'; got '${args.op ?? ''}'`);
      if (op === 'set' && typeof args.text !== 'string') throw new Error("[BAD_REQUEST] computer_clipboard with op 'set' needs text.");
      const result = await call(exec, 'clipboard', { op, text: args.text });
      const value = { op: String(result.op ?? op), length: Number(result.length ?? 0) };
      if (op === 'get') {
        // 方案 P1-1 的接线点：这里拿到的是一整串已经读进内存的文本，正适合保留首尾而不是从头上砍断。
        // 上限按字节给，因为真正受限的是传输与上下文，不是 `length` 那个字符数。
        const fitted = headTail(String(result.text ?? ''), { maxBytes: 8192, maxChars: 20000 });
        value.text = fitted.text;
        value.truncated = result.truncated === true || fitted.truncated === true;
        value.textBytes = fitted.returnedBytes;
        value.originalBytes = fitted.originalBytes;
        if (fitted.truncated) {
          value.omittedChars = fitted.omittedChars;
          value.omittedBytes = fitted.omittedBytes;
          value.marker = fitted.marker;
        }
      }
      return value;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_paste',
    description:
      '把文本粘贴进聚焦的控件，而不是逐字敲：一次原子手势，也是长文本或非 ASCII 文本穿过敌视输入法的编辑器时唯一可靠的办法。剪贴板是借来再还回去的；`restoreStatus` 说明结果（包括「之后别的东西写过它，所以保留了更新的内容」）。`require_restore` 在还不回去时拒绝；`verify` 确认文本真的到了。需要 电脑操作。',
    parameters: {
      text: { type: 'string', required: true, description: 'The text to paste.' },
      restore: { type: 'boolean', description: "Put the user's previous clipboard content back afterwards (default true). Set false if you are about to read what you pasted, or to keep your text on the clipboard for a later paste." },
      require_restore: { type: 'boolean', description: "Refuse before writing anything when the clipboard cannot be saved and put back (another application holds it open, or it holds formats this path cannot restore). For when the user's clipboard matters more than this paste; the default acts and reports what happened." },
      verify: {
        type: 'object',
        additionalProperties: false,
        description: 'A control to read back after the paste, turning "the events were sent" into a postcondition: the reply says whether the pasted text is in it. Same shape as computer_ui\'s text_target. Without it the caller only learns that the keys went out.',
        properties: {
          ref: { type: 'string', description: 'A [s#.#] marker from a computer_ui read.' },
          automation_id: { type: 'string' },
          name: { type: 'string' },
          control_type: { type: 'string' },
          class_name: { type: 'string' },
          index: { type: 'integer' },
          hwnd: { type: 'integer', description: 'Window to read in; defaults to into_hwnd.' },
        },
      },
      into_hwnd: { type: 'integer', description: 'Only send if this window (an hwnd from computer_windows) is the one that would receive it; a mismatch is refused before anything is sent. Same guard as computer_type.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pasted: { type: 'integer', required: true },
          restored: { type: 'boolean', required: true },
          savedUser: { type: 'boolean', required: true },
          restoreStatus: {
            type: 'string',
            required: true,
            enum: ['restored', 'not_requested', 'skipped_external_change', 'unsupported_original_format', 'failed_busy', 'failed_other'],
            description: 'What happened to the clipboard: `restored` (borrowed content is back), `not_requested` (restore was off), `skipped_external_change` (somebody wrote to it after us, so their newer content was kept), `unsupported_original_format` (the original was an image/files/markup that this path cannot put back), `failed_busy` (another application held it open), `failed_other`.',
          },
          restoreNote: { type: 'string', description: 'The sentence behind a restore_status that is not `restored`.' },
          eventsSent: { type: 'integer', required: true, description: 'Keyboard events the paste actually delivered — 0 means nothing was sent.' },
          foreground: { type: 'string', required: true },
          clipboard: {
            type: 'object',
            additionalProperties: false,
            required: true,
            description: 'The clipboard sequence numbers this borrow was judged against: the change from `seqBefore` to `seqAfterWrite` is our write, and any further change is somebody else\'s.',
            properties: {
              formatsBefore: { type: 'array', items: { type: 'string' }, required: true },
              seqBefore: { type: 'integer', required: true },
              seqAfterWrite: { type: 'integer', required: true },
            },
          },
          pasteVerification: {
            type: 'object',
            additionalProperties: false,
            description: 'Present when `verify` named a control to read back.',
            properties: {
              status: { type: 'string', required: true, enum: ['verified', 'absent', 'unknown'] },
              source: { type: 'string' },
              note: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = [`Pasted ${value.pasted} character(s) into ${value.foreground} (${value.eventsSent} key event(s) sent).`];
        const restore = value.restoreStatus ?? (value.restored ? 'restored' : 'failed_other');
        const wording = {
          restored: "The user's previous clipboard content was restored.",
          not_requested: 'The clipboard was left holding the pasted text (restore was off).',
          skipped_external_change: "The clipboard was NOT restored: something else wrote to it after this paste, and that newer content was left in place rather than deleted.",
          unsupported_original_format: "The clipboard was NOT fully restored: what was there before was not text this path can put back.",
          failed_busy: 'The clipboard could NOT be restored: another application was holding it open. It now holds the pasted text.',
          failed_other: 'The clipboard could NOT be restored: the write failed.',
        };
        lines.push(wording[restore] ?? `Clipboard restore: ${restore}.`);
        if (value.restoreNote !== undefined) lines.push(value.restoreNote);
        if (value.pasteVerification !== undefined) {
          const verification = value.pasteVerification;
          if (verification.status === 'verified') lines.push(`Verified: ${verification.note ?? 'the pasted text is in the control'}.`);
          else if (verification.status === 'absent') lines.push('NOT verified: the control was read and the pasted text is not in it — the paste did not arrive.');
          else lines.push(`Not verified: ${verification.note ?? 'the control could not be read back'}.`);
        }
        lines.push('A paste lands wherever the keyboard focus is; without `verify` the reply cannot confirm it arrived.');
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      requireGrant(exec);
      if (typeof args.text !== 'string' || args.text === '') throw new Error('[BAD_REQUEST] computer_paste needs the text to paste.');
      const verify = normalizeTextTarget(args.verify);
      const result = await call(exec, 'paste', {
        intoHwnd: args.into_hwnd,
        text: args.text,
        restore: args.restore,
        requireRestore: args.require_restore === true ? true : undefined,
        verify,
      }, { interactive: true });
      const fg = result.foreground ?? {};
      const value = {
        pasted: Number(result.pasted ?? 0),
        restored: result.restored === true,
        savedUser: result.savedUser === true,
        restoreStatus: String(result.restoreStatus ?? (result.restored === true ? 'restored' : 'failed_other')),
        eventsSent: Number(result.eventsSent ?? result.events ?? 0),
        foreground: `${fg.title ? `"${fg.title}"` : '(untitled window)'}${fg.process ? ` [${fg.process}]` : ''}`,
        clipboard: {
          formatsBefore: Array.isArray(result.clipboard?.formatsBefore) ? result.clipboard.formatsBefore.map((one) => String(one)) : [],
          seqBefore: Number(result.clipboard?.seqBefore ?? -1),
          seqAfterWrite: Number(result.clipboard?.seqAfterWrite ?? -1),
        },
      };
      if (typeof result.restoreNote === 'string' && result.restoreNote !== '') value.restoreNote = result.restoreNote;
      if (result.pasteVerification !== undefined && result.pasteVerification !== null) {
        value.pasteVerification = {
          status: String(result.pasteVerification.status ?? 'unknown'),
          ...(typeof result.pasteVerification.source === 'string' && result.pasteVerification.source !== '' ? { source: result.pasteVerification.source } : {}),
          ...(typeof result.pasteVerification.note === 'string' && result.pasteVerification.note !== '' ? { note: result.pasteVerification.note } : {}),
        };
      }
      return value;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_launch',
    timeoutMs: APP_OPEN_TIMEOUT_MS,
    description:
      '启动应用并返回它打开的窗口，下一次调用就能直接对它操作——需要"打开编辑器"的任务因此不必绕 shell。`target` 接受可执行文件路径、PATH 上的名字、开始菜单显示名（如 计算器、微信）或已安装的应用名。需要 电脑操作。',
    parameters: {
      foreground: { type: 'boolean', description: 'Request the user’s approval for a main-desktop launch in background mode.' },
      target: { type: 'string', required: true, description: 'What to start. Examples: "notepad", "C:\\Program Files\\App\\App.exe", "计算器", "Photoshop".' },
      arguments: { type: 'array', items: { type: 'string' }, description: 'Optional command-line arguments, as separate strings.' },
      wait_seconds: { type: 'number', description: 'How long to wait for the application to show a window (default 8, maximum 30). Many apps open their window well after the process starts.' },
      refresh_discovery: { type: 'boolean', description: 'Rebuild the Start-menu, app-table and usage caches before resolving (default false). They are kept for 60–120 s, which is what makes a fuzzy name cheap to resolve; refresh after installing something.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          resolvedAs: { type: 'string', required: true },
          environmentId: { type: 'string', description: 'Use computer_app_session for this child session.' },
          file: { type: 'string', required: true },
          pid: { type: 'integer', required: true },
          process: { type: 'string', required: true },
          hwnd: { type: 'integer', required: true },
          title: { type: 'string', required: true },
          waitedMs: { type: 'integer', required: true },
          matchedBy: { type: 'string', required: true },
          note: { type: 'string', required: true },
          label: { type: 'string', description: 'The display name this resolved to (a Start-menu entry or an installed app), when it was not a plain path.' },
          source: { type: 'string', description: "How it was found: 'path', 'command' (a PATH lookup or an explicit command line), 'shortcut' (a Start-menu entry), 'start-app-path' (a classic app the shell lists) or 'store' (a packaged app, started through the shell)." },
          matchBasis: { type: 'string', description: "Why this resolution won: 'explicit path', 'explicit command', 'on PATH', 'exact name' or 'name match'." },
          wasRunning: { type: 'boolean', required: true, description: 'Whether it was already running when it was launched — what explains a launch that handed off to an existing instance.' },
          useCount: { type: 'integer', required: true, description: 'How often the shell remembers switching to this application. Read `useCountKnown`: 0 with useCountKnown false means "no usable history", not "never used".' },
          useCountKnown: { type: 'boolean', required: true },
          candidates: {
            type: 'array',
            description: 'The other applications the name matched, with the same signals. Present when a fuzzy name had runners-up — worth a look when the launch opened something you did not expect.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                label: { type: 'string', required: true },
                source: { type: 'string', required: true },
                matchBasis: { type: 'string', required: true },
                isRunning: { type: 'boolean', required: true },
                useCount: { type: 'integer', required: true },
                useCountKnown: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.resolvedAs === 'child-session') return [{type:'text',text:[value.note,value.environmentId].filter(Boolean).join('\n')}];
        const lines = [`Started ${value.process} (pid ${value.pid}) as a ${value.resolvedAs}: ${value.file}`];
        if (value.label !== undefined && value.label !== value.file) lines.push(`Resolved through ${value.source ?? 'a name'}: "${value.label}"${value.matchBasis === undefined ? '' : ` (${value.matchBasis})`}.`);
        if (value.hwnd !== 0) {
          lines.push(`Its window: hwnd=${value.hwnd} "${value.title}" — pass this hwnd to computer_windows, computer_ui or the batch's focus step to act on it.`);
        } else {
          lines.push('No window appeared within the wait.');
        }
        if (value.process === 'ApplicationFrameHost') {
          lines.push('That process name is the host Windows gives packaged (Store) apps, not the app itself — act on the window handle, not on the process name.');
        }
        if (value.note !== '') lines.push(value.note);
        if (value.wasRunning === true) lines.push('It was already running, so this launch may have handed off to that instance rather than starting a new one.');
        lines.push(value.useCountKnown === true
          ? `The shell remembers ${value.useCount} switch(es) to it.`
          : 'No usable shell history for it (that is not the same as never used).');
        if (Array.isArray(value.candidates) && value.candidates.length > 0) {
          lines.push(`Other candidates the name matched: ${value.candidates.map((one) => `"${one.label}" (${one.source}${one.isRunning ? ', running' : ''}${one.useCountKnown ? `, used ${one.useCount}x` : ''})`).join('; ')} — if the wrong application opened, name one of these exactly.`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      requireGrant(exec);
      if (typeof args.target !== 'string' || args.target.trim() === '') throw new Error('[BAD_REQUEST] computer_launch needs a target.');
      const result = await call(exec, 'launch', {
        target: args.target,
        arguments: Array.isArray(args.arguments) ? args.arguments.map((a) => String(a)) : undefined,
        waitSeconds: args.wait_seconds,
        refresh: args.refresh_discovery === true ? true : undefined,
      }, { timeoutMs: Math.max(actionTimeoutMs, 40_000) });
      const value = {
        resolvedAs: String(result.resolvedAs ?? ''),
        file: String(result.file ?? ''),
        pid: Number(result.pid ?? 0),
        process: String(result.process ?? ''),
        hwnd: Number(result.hwnd ?? 0),
        title: String(result.title ?? ''),
        waitedMs: Number(result.waitedMs ?? 0),
        matchedBy: String(result.matchedBy ?? ''),
        note: String(result.note ?? ''),
        wasRunning: result.wasRunning === true,
        useCount: Number(result.useCount ?? 0),
        useCountKnown: result.useCountKnown === true,
      };
      // A browser this plugin started is the one instance whose provenance is known (§10): the
      // debugging flags it was launched with are recorded here, so `browser_state` and
      // `browser_actions` can attach to it without anything having to be configured.
      const launchArgs = Array.isArray(args.arguments) ? args.arguments.map((one) => String(one)) : [];
      const portFlag = launchArgs.find((one) => one.startsWith('--remote-debugging-port='));
      const dirFlag = launchArgs.find((one) => one.startsWith('--user-data-dir='));
      if (portFlag !== undefined || dirFlag !== undefined) {
        const port = portFlag === undefined ? 0 : Number.parseInt(portFlag.slice('--remote-debugging-port='.length), 10);
        managedBrowsers.set(String(exec?.agent?.session?.id ?? ''), {
          endpoint: Number.isFinite(port) && port > 0 ? `http://127.0.0.1:${port}` : '',
          port: Number.isFinite(port) ? port : 0,
          profileDir: dirFlag === undefined ? '' : dirFlag.slice('--user-data-dir='.length),
          pid: Number(result.pid ?? 0),
          // 方案 P2-5：窗口句柄与标题也记下来，`window` 动作据此判断"这个窗口是不是我们的"。
          hwnd: Number(result.hwnd ?? 0),
          title: String(result.title ?? ''),
          hidden: null,
        });
      }
      // 瘦身（P0-5）：不再记录"本插件启动过/用过几次"的持久计数；启动本身成功与否已经由 result 说明。
      if (typeof result.label === 'string' && result.label !== '') value.label = result.label;
      if (typeof result.source === 'string' && result.source !== '') value.source = result.source;
      if (typeof result.matchBasis === 'string' && result.matchBasis !== '') value.matchBasis = result.matchBasis;
      if (Array.isArray(result.candidates) && result.candidates.length > 0) {
        value.candidates = result.candidates.map((one) => ({
          label: String(one?.label ?? ''),
          source: String(one?.source ?? ''),
          matchBasis: String(one?.matchBasis ?? ''),
          isRunning: one?.isRunning === true,
          useCount: Number(one?.useCount ?? 0),
          useCountKnown: one?.useCountKnown === true,
        }));
      }
      return value;
    },
  }));

  safeRegister(defineGatedTracedTool({
    name: 'computer_stop',
    description:
      "释放本会话仍按住的鼠标按钮或按键，可选地把能力交还。用于手势被打断之后：没松开的拖拽会让用户甩不掉一个按下的按钮。`disable_capability` 是杀开关而不是暂停——在重新打开之前，computer_* 调用一律被拒。需要 电脑操作。",
    parameters: {
      release_input: { type: 'boolean', description: 'Release anything still held down (default true).' },
      disable_capability: { type: 'boolean', description: 'Also turn the capability off for this session, so nothing can drive the desktop until the user re-enables it (default false).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          released: { type: 'array', required: true, items: { type: 'string' } },
          count: { type: 'integer', required: true },
          note: { type: 'string', required: true },
          disabled: { type: 'boolean' },
          cancelled: { type: 'integer' },
          releaseConfirmed: { type: 'boolean', description: 'Whether the worker confirmed that the input it was holding was released. The capability being off and the input being released are two different facts (§8.4).' },
          releaseError: { type: 'string', description: 'Why the release could not be confirmed, when it could not. A stop that reports success while a key may still be down is the one answer a user must never get.' },
          releaseState: { type: 'string', description: 'confirmed | pending | not_owned | unknown。not_owned 表示输入属于另一个会话，这一次关闭没有去释放别人的输入。' },
        },
      },
      render: (_args, value) => {
        // Everything the stop actually established, said one fact at a time. The old version
        // printed "Nothing was held down." from `count`, so a release that *failed* — whose
        // reason was already in `note` — read as a clean stop (§8.4, evidence HOST03).
        const lines = [];
        if (value.disabled === true) lines.push('电脑操作 is now OFF for this session; ask the user to click the 电脑操作 chip to enable it again.');
        if (value.count === 0) {
          lines.push(value.releaseConfirmed === false
            ? 'Nothing was confirmed released: the worker was asked to unwind any held input and that did not succeed.'
            : 'Nothing was held down.');
        } else {
          lines.push(`Released: ${value.released.join(', ')}.`);
        }
        if (value.releaseConfirmed === false) {
          lines.push(`Release not confirmed: ${value.releaseError ?? value.note}`);
          lines.push('A key or a mouse button may still be down: click once yourself, or press and release shift, before doing anything else, and check the input state again.');
        }
        if (value.cancelled !== undefined && value.cancelled > 0) lines.push(`${value.cancelled} request(s) that were still running or queued were cancelled, so the steps after this point did not run.`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const lineage = requireGrant(exec);
      endIndicatorScope(lineage.ownerKey);
      const value = { released: [], count: 0, note: 'nothing was held down' };
      if (args.disable_capability === true) {
        // Turning it off is a stop, not a flag: revoke first, then cancel what is in
        // flight, then unwind anything the worker is still holding. Reporting "off" while
        // a batch is still clicking would be the worst kind of lie about a safety control.
        const outcome = await revokeSession(lineage.ownerKey, 'the capability was turned off by computer_stop');
        value.released = outcome.released;
        value.count = outcome.released.length;
        value.note = outcome.error === '' ? 'the session was revoked and the desktop was unwound' : `the session was revoked, but releasing held input failed: ${outcome.error}`;
        value.disabled = true;
        value.cancelled = outcome.cancelled;
        // The release result is its own fact (§8.4): "the capability is off" and "the input
        // was confirmed released" are two different answers, and the renderer needs the
        // second one separately or it ends up printing a success it never verified.
        value.releaseConfirmed = outcome.error === '';
        value.releaseState = String(outcome.releaseState ?? 'unknown');
        if (outcome.error !== '') value.releaseError = outcome.error;
        ctx.logger?.info?.('computer-use: session %s was disabled by computer_stop (%d cancelled)', sessionKey(exec?.agent?.session?.id), outcome.cancelled);
        return value;
      }
      if (args.release_input !== false) {
        // A release queued behind a held key cannot stop that hold. Cancel this
        // session's active calls first; their finally blocks release native input.
        const stopKey = lineage.ownerKey;
        const reason = 'input released by computer_stop';
        const children = sessions.descendants(stopKey);
        const writer = writeLease.snapshot();
        const owns = key => key === stopKey || children.includes(key);
        const canRelease = writer === null || owns(writer.sessionKey);
        const resumeWriters = canRelease ? writeLease.pause() : null;
        value.cancelled = cancelSessionCalls(stopKey, reason);
        try {
          value.cancelled += await stopChildren(children, reason, { releaseInput: false });
          if (!canRelease) return { ...value, releaseState: 'not_owned', note: 'another session holds the desktop' };
          const result = await call(exec, 'release', {}, { timeoutMs: Math.max(actionTimeoutMs, 10_000) });
          value.released = Array.isArray(result.released) ? result.released.map((r) => String(r)) : [];
          value.count = Number(result.count ?? value.released.length);
          value.note = String(result.note ?? value.note);
          value.releaseConfirmed = true;
        } catch (failure) {
          // A release that failed is reported as failed. Saying "nothing was held down"
          // because the answer never arrived is the one outcome a user must never be given
          // about a key or a button that may still be down (§8.4).
          value.note = `releasing held input failed: ${failure?.message ?? failure}`;
          value.releaseConfirmed = false;
          value.releaseError = String(failure?.message ?? failure);
        } finally {
          resumeWriters?.();
        }
        // 两条释放路径（worker 自己的 `release`、bridge 的独立进程）都要在同一个地方留痕：
        // `/status.inputRelease` 说的是"最近一次释放的结论"，不该因为这次走的是哪条路而读不到。
        // 而且取**实际松开更多**的那一条：取消会话时 bridge 会先跑一次独立释放，worker 的 `release`
        // 随后可能一项都松不了（已经被松过了），报 0 项会让人以为"什么都没按着"。
        const workerRecord = {
          releaseConfirmed: value.releaseConfirmed === true,
          released: Array.isArray(value.released) ? value.released : [],
          expected: Number(value.count ?? 0),
          ...(value.releaseError === undefined ? {} : { releaseError: value.releaseError }),
          how: 'worker-release',
        };
        const independent = state.backend?.lastRelease ?? null;
        const candidates = independent === null ? [workerRecord] : [workerRecord, { ...independent, how: 'independent-process' }];
        const best = candidates.sort((one, two) => (two.released?.length ?? 0) - (one.released?.length ?? 0))[0];
        // 被取消的调用会在自己的收尾里把按住的输入松开——那条路**不报明细**（它不是一个"释放命令"）。
        // 于是可能出现"键确实松开了、但两条记录都说 0 项"。这时不能写成"什么都没按着"：
        // 那是把"没记下来"说成"没发生过"，用户下次看到键卡住就再也不会相信这一行。
        state.lastInputRelease = (best.released?.length ?? 0) === 0 && Number(value.cancelled ?? 0) > 0
          ? { ...best, note: `${value.cancelled} cancelled call(s) unwound the held input; the worker did not report an itemised list` }
          : best;
        state.lastInputReleaseAt = new Date().toISOString();
      }
      return value;
    },
  }));
}
