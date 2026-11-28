/**
 * 工具契约层：模型可见的**值 schema**与**渲染文案**（9.txt §10"桌面/浏览器工具注册"那行的前半段）。
 *
 * 为什么单独成层：schema 与渲染是"这一族工具对外长什么样"的唯一定义处——参数取值、失败码、坐标口径、
 * 省略原因都写在这里。它们与后端、会话、租约没有任何关系（纯数据 + 纯函数），所以放在入口之外能让
 * "契约"与"装配"分开读：改口径时只看这一个文件，改接线时只看入口。
 *
 * 搬移方式与前面几批一致：**从 index.js 原样切出来**（脚本按括号配对取原文，只加 `export`），
 * 不重写、不调整顺序。`execute` 适配留在入口——那是装配的活。
 *
 * 唯一带状态的是内容摘要 memo（`observedDigests`）：它按内容寻址，属于纯函数的缓存，
 * 多实例共享不影响语义。
 */
import { createHash } from 'node:crypto';
// 批次步骤的动作清单来自失败契约模块（schema、描述与 worker 分发表共用的那一份，曾经有三份且互相
// 矛盾），所以这里**引用**它，而不是抄一份。
import { STEP_ACTION_LIST } from './failures.mjs';

/**
 * The declared image payload, mirroring `read_image`'s value schema so an
 * admitted capture is described the same way anywhere in the harness.
 *
 * Deliberately WITHOUT a top-level `required: true`: embedding it as
 * `image: IMAGE_VALUE_SCHEMA` would then make the field mandatory, and a
 * capture that could not be admitted legitimately has no image.
 */
export const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    // 存储层缩放时附带：原图（重编码前）的像素尺寸。没有缩放时该字段缺席，所以不是 required。
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
};

/**
 * The pacing report of one capture: whether the wait for a still picture happened, what
 * it concluded, and what it spent.
 *
 * `state` is the honest half, and it is deliberately a word rather than a boolean: a
 * capture that skipped the wait and a capture that ran out of budget both used to read as
 * `stable: false`, which says "the screen is still moving" about a wait nobody asked for.
 *
 *   stable         two identical samples inside the budget -- the picture had stopped
 *   timeout        the budget ran out first; the frame is still the freshest one there is
 *   disabled       a write preceded this capture and the budget for it was 0 (the default)
 *   none           no recent write, so there was nothing to wait for
 *   other-target   the write went to a different window than this capture is of
 *   target-changed the foreground changed while waiting on a foreground capture
 *   target-lost    the window being watched went away
 *   capture-failed the watched region could not be read
 *
 * Every field is optional: a backend that predates this reports only `stable`.
 */
export const STABILITY_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'What the wait for a stable picture did on this capture.',
  properties: {
    state: { type: 'string' },
    stable: { type: 'boolean' },
    polls: { type: 'integer' },
    waitedMs: { type: 'integer' },
    budgetMs: { type: 'integer' },
    pollMs: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    resolvedBy: { type: 'string' },
    sampled: { type: 'string' },
    note: { type: 'string' },
    conflict: { type: 'string' },
  },
};

/** Shared output shape for the screenshot tool. */
export const SCREENSHOT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    imageWidth: { type: 'integer', required: true },
    imageHeight: { type: 'integer', required: true },
    // 方案 P0-2：这张图是在什么策略下产生的、重取过几次、为什么。没有它，"为什么是 2048 而不是
    // 2560"只能靠调用方猜；有了它，尺寸变化是一次可以核对的决定。
    imageBudget: {
      type: 'object',
      additionalProperties: false,
      description: 'The image policy this capture ran under, and whether it had to re-capture smaller.',
      properties: {
        detail: { type: 'string', required: true, enum: ['high', 'original', 'legacy'] },
        attempts: { type: 'integer', required: true },
        maxEdge: { type: 'integer', required: true },
        maxBytes: { type: 'integer', required: true },
        scale: { type: 'number', required: true },
        autoScaled: { type: 'boolean', required: true },
        reasons: { type: 'array', items: { type: 'string' } },
      },
    },
    // 方案 P2-7：只有显式要"留作证据"时才出现。临时图在回合结束被清理，交付物不会。
    deliverable: {
      type: 'object',
      additionalProperties: false,
      description: 'Present only when the caller asked for a deliverable: a copy this plugin keeps, with a link that can be opened.',
      properties: {
        id: { type: 'string', required: true },
        url: { type: 'string', required: true },
        path: { type: 'string', required: true },
        bytes: { type: 'integer', required: true },
        sha256: { type: 'string', required: true },
        mediaType: { type: 'string', required: true },
        expiresAt: { type: 'integer', required: true },
      },
    },
    scale: { type: 'number', required: true },
    format: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    // 方案 P0-1 / K02：`x`/`y`/`cursor`/`displays` 从 required 改为**可选**。理由不是宽松，而是
    // 诚实：Windows Graphics Capture 按窗口取像素，它给得出"这扇窗的像素"，却给不出"这扇窗在桌面
    // 的哪个点"——后者来自窗口枚举。两者都拿到、且尺寸一致时才是可行动的帧；拿不到时这里**不写
    // 0**（0 是一个真实坐标，会让人点到屏幕左上角），而是省略，并由 `capture.geometryKnown:false`
    // 与 `capture.geometryReason` 说明为什么。
    x: { type: 'integer', description: 'Left edge of this frame on the virtual desktop; absent when the mapping is unknown (see `capture.geometryKnown`).' },
    y: { type: 'integer', description: 'Top edge of this frame on the virtual desktop; absent when the mapping is unknown.' },
    displays: { type: 'string', description: 'A one-line-per-display description of the desktop at capture time. Absent when the backend did not enumerate displays (a window-only capture).' },
    cursor: {
      type: 'object',
      additionalProperties: false,
      description: 'Cursor position at capture time. Absent when it was not read.',
      properties: { x: { type: 'integer' }, y: { type: 'integer' } },
    },
    // 方案 P0-1 / K02 的回执块：像素是**怎么**来的，以及关于它**知道什么**。provider 与 surface 是
    // 两件事——surface 说观察对象，provider 说取像素的方式，backend 说最后谁真的答了。
    capture: {
      type: 'object',
      additionalProperties: false,
      description: 'How these pixels were obtained and what is known about them. `geometryKnown: false` means this frame is for reading only: an image pixel has no known place on the desktop.',
      properties: {
        providerRequested: { type: 'string', required: true, enum: ['auto', 'printwindow', 'wgc', 'dxgi'] },
        backend: { type: 'string', required: true, enum: ['printwindow', 'wgc', 'unknown'] },
        sourceKind: { type: 'string', required: true },
        geometryKnown: { type: 'boolean', required: true },
        displayOnly: { type: 'boolean', required: true },
        fallbackReason: { type: 'string' },
        sourceRect: {
          type: 'object',
          additionalProperties: false,
          properties: {
            x: { type: 'integer', required: true },
            y: { type: 'integer', required: true },
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
          },
        },
        geometryReason: { type: 'string' },
        sizeMismatch: { type: 'object', additionalProperties: true },
        contentSize: {
          type: 'object',
          additionalProperties: false,
          properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
        },
        encodedSize: {
          type: 'object',
          additionalProperties: false,
          properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
        },
        attachedSize: {
          type: 'object',
          additionalProperties: false,
          properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
        },
        spanMs: { type: 'integer' },
        sampledAt: { type: 'string' },
        producerGeneration: { type: 'string' },
        // 方案 §八.3：这一帧是**采来的**还是**复用的**，以及复用的时候它在新鲜度与编码策略上的位置。
        // 三个键都是"只在为真时出现"，所以缺省就是"没有这回事"，不需要 `false`。
        // `reused` 在这里说的是**帧**（会话缓存里的旧像素），与顶层那个"这些字节已经在附件库里"不是同一件事。
        reused: { type: 'boolean', description: 'True when the delivered pixels are a reuse of the frame this capture session already held: nothing was sampled or encoded for this call.' },
        stale: { type: 'boolean', description: 'True when the delivered pixels are a reuse of an older frame: no new frame arrived and nothing was sampled or encoded for this call. A stale image is never reported as freshly captured.' },
        policyAdjusted: { type: 'boolean', description: 'True when a stale image was reused although the requested image policy (detail/maxEdge/maxBytes/quality) differs from the cached encode. The image is older and its encoded size is not necessarily the one this call asked for.' },
        note: { type: 'string' },
      },
    },
    activeWindow: { type: 'string', required: true },
    source: { type: 'string' },
    // ---------------------------------------------------- the coordinate contract
    //
    // Four rectangles, kept apart because they answer four different questions. They used
    // to be one, which is how a *cropped* frame came to be described with the whole
    // window's geometry, and how a point measured in a delivered image could be projected
    // with arithmetic that only held while nothing had been cropped or scaled:
    //
    //   x/y/width/height  the region of the screen this frame is (what a click means)
    //   surface           the bitmap the pixels came out of, and where it sits
    //   crop              the sub-rectangle of that surface this image holds
    //   imageWidth/Height the file on disk, as the encoder sized it
    //   attachment        what the host delivered to the model, once it has said
    surfaceKind: { type: 'string', description: "Which bitmap the pixels came from: 'wholeWindow' (that window drew itself), 'clientArea' (its client area only), 'screenRegion', 'display' or 'virtualDesktop'." },
    units: { type: 'string', description: "Every number in this receipt is in physical pixels: the desktop's own, not the virtualized ones a DPI-unaware process sees. A click coordinate and a region coordinate are the same kind of number." },
    surface: {
      type: 'object',
      additionalProperties: false,
      description: 'The source bitmap and where it sits. Its size is the bitmap\'s own; the frame may be a crop of it.',
      properties: {
        kind: { type: 'string', required: true },
        x: { type: 'integer', required: true },
        y: { type: 'integer', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    crop: {
      type: 'object',
      additionalProperties: false,
      description: 'The sub-rectangle of the surface that this image holds, in the surface\'s own pixels. Present when the frame is a region of a window.',
      properties: {
        x: { type: 'integer', required: true },
        y: { type: 'integer', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    scaleRequested: { type: 'number', description: 'The `scale` argument exactly as it was passed.' },
    scaleEffective: { type: 'number', description: 'The scale the image was actually produced at. Differs from `scaleRequested` when magnification was asked for: this backend only downscales, and says so instead of resolving it silently.' },
    scaleNote: { type: 'string', description: 'Why the effective scale is not the requested one.' },
    windowRect: {
      type: 'object',
      additionalProperties: false,
      description: 'The whole window\'s rectangle at capture time — separate from this frame\'s own geometry, which may be a crop. With `surface` and `crop` it separates "the window was not where I thought" from "the projection was wrong".',
      properties: {
        x: { type: 'integer', required: true },
        y: { type: 'integer', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    captureSpanMs: { type: 'integer', description: 'How long the capture took inside the worker (settle floor + stability poll + pixels + encode). Frame instants are on the worker\'s clock and not comparable across processes; the span is what travels.' },
    attachment: {
      type: 'object',
      additionalProperties: false,
      description: 'What the host delivered for this frame. `known: false` means no transform could be established, so a coordinate from that image is refused rather than guessed.',
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
        known: { type: 'boolean', required: true },
      },
    },
    verification: { type: 'array', items: { type: 'string' } },
    frame: { type: 'string' },
    window: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hwnd: { type: 'integer', required: true },
        title: { type: 'string', required: true },
        process: { type: 'string', required: true },
        pid: { type: 'integer', required: true },
      },
    },
    unchanged: { type: 'boolean' },
    reused: { type: 'boolean' },
    // 复核第 4 条 / C1+C2：这一帧是**采来的**还是**复用上一次的**，以及判定的内容摘要。
    // 命中时 `captureMs` 为 0、`reused`/`unchanged` 都为 true——"你看到的是上一次那一帧"必须是可读的事实。
    cache: {
      type: 'object',
      additionalProperties: false,
      description: 'Whether the pre-encode content check reused an earlier capture of the same region (digest identical, same parameters, same session).',
      properties: {
        hit: { type: 'boolean', required: true },
        digest: { type: 'string' },
        ageMs: { type: 'integer' },
        // 复用来的这一帧在本轮交付里的身份换了新的 id：旧 id 记在这里，可追但不复用。
        reusedFrom: { type: 'string', description: 'The frame id this delivery was reused from. The frame id in this receipt is a new one: a reused image is a new observation, so a token is never given an older timestamp.' },
      },
    },
    clipped: { type: 'boolean' },
    timing: {
      type: 'object',
      additionalProperties: false,
      description: 'Where this capture spent its time inside the plugin, in milliseconds: the transport queue, the backend (the settle floor, the stability poll, the pixels and the encoding) and the attachment store.',
      properties: {
        captureMs: { type: 'integer', required: true },
        admitMs: { type: 'integer', required: true },
        queueMs: { type: 'integer', description: 'How long this call waited behind another call on the single worker before it was dispatched.' },
        startMs: { type: 'integer', description: 'How long waiting for the worker to become ready took before this call was even queued. Reported apart from `queueMs` so a slow start is not read as a slow capture (§7.5).' },
        backendMs: { type: 'integer', description: 'How long the capture took inside the worker, as the worker measured it.' },
        settleMs: { type: 'integer', description: 'The settle floor this capture actually spent waiting for the compositor.' },
        pollMs: { type: 'integer', description: 'The stability poll this capture actually spent.' },
        polls: { type: 'integer', description: 'How many samples the poll took.' },
        cached: { type: 'boolean', description: 'True when this frame came from the pre-encode cache instead of a capture: `captureMs` and `admitMs` are then 0, because nothing was captured or admitted.' },
      },
    },
    settledMs: { type: 'integer' },
    stable: { type: 'boolean' },
    afterLastWrite: { type: 'boolean', description: 'True: this frame shows the state after the last write; false: it was taken before it (a batch reusing a frame that a later step superseded). Absent when the question does not arise.' },
    stability: STABILITY_VALUE_SCHEMA,
    windowHwnd: { type: 'integer', description: 'With captures: related, the window this frame is of.' },
    relation: { type: 'string', description: "With captures: related, how this frame's window relates to the one that was asked for: 'self', or 'owned-popup' for a window whose ownership chain reaches it (a dialog, a popup menu, a tool window)." },
    zRank: { type: 'integer', description: "With captures: related, its position in the shell's real z-order (0 is topmost). Read `zRankKnown`: a window the enumeration did not list has no rank, and a rank of -1 is not \"below everything\"." },
    zRankKnown: { type: 'boolean' },
    ownerHwnd: { type: 'integer', description: 'With captures: related, the window that owns this one (0 when it is unowned).' },
    windowTitle: { type: 'string' },
    related: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: "With captures: related, every window considered, front to back, and what decided it: owner chain, relation, rect, visibility, minimized, z-rank, observation time.",
    },
    omitted: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: "With captures: related, the related windows that were NOT captured and why — over the frame budget, minimized (a capture would return the shell's placeholder), or a capture that failed.",
    },
    image: IMAGE_VALUE_SCHEMA,
    note: { type: 'string' },
  },
};

export const FRAME_ITEM_PROPERTIES = { ...SCREENSHOT_VALUE_SCHEMA.properties };

/** One row of a UI Automation tree. */
export const UIA_NODE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    depth: { type: 'integer', required: true },
    name: { type: 'string', required: true },
    controlType: { type: 'string', required: true },
    runtimeId: { type: 'string' },
    automationId: { type: 'string', required: true },
    className: { type: 'string', required: true },
    enabled: { type: 'boolean', required: true },
    offscreen: { type: 'boolean', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    patterns: { type: 'array', required: true, items: { type: 'string' } },
    ref: { type: 'string' },
    repeated: { type: 'integer' },
    merged: { type: 'integer' },
    mergedTruncated: { type: 'boolean' },
    delta: { type: 'string' },
  },
};

/** Which window an observation came from. */
export const UIA_WINDOW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hwnd: { type: 'integer', required: true },
    title: { type: 'string', required: true },
    process: { type: 'string', required: true },
    pid: { type: 'integer', required: true },
  },
};

/**
 * A range-shaped text field: what was selected, or what the document says.
 *
 * `status` is part of the contract, not decoration: `unsupported` (the control has no
 * text pattern), `unavailable` (a named target no longer resolves), `target_required`
 * (nothing certain to read), `budget_exhausted` (an earlier field in the same read
 * spent the shared allowance) and `failed`. A field that could not be read never comes
 * back as an empty string, because "" is exactly what "there was nothing there" looks
 * like — and one of those two is worth retrying.
 */
export const UIA_TEXT_RANGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true },
    value: { type: 'string' },
    truncated: { type: 'boolean' },
    note: { type: 'string' },
    // B12：这个字段**从哪来、读了多少**。它们不是"整篇文档有多长"的断言：
    // `coverage: 'scanned_prefix'` 明确说"提前停止，尾部只是已扫描前缀的尾部"。
    source: { type: 'string', description: "Where the text came from: 'string' (small, fast path), 'chunked_string' (already in memory, chunked), 'file' (bounded seek read) or 'unreadable'." },
    coverage: { type: 'string', description: "What was covered: 'whole', 'head_tail', or 'scanned_prefix' when the scan stopped early — the tail is then the end of the scanned prefix, not the end of the document." },
    sizeKnown: { type: 'boolean', description: 'False when the total size was never measured; do not infer it from the returned length.' },
    scannedBytes: { type: 'integer', description: 'Bytes actually decoded or read for this field.' },
    scanTruncated: { type: 'boolean', description: 'True when the scan budget stopped the read, so `scannedBytes` is a prefix, not the whole input.' },
  },
};

/**
 * The text block of one read (8.txt §5 / B1).
 *
 * One state read can carry the text the next step needs — the focused control, what is
 * selected inside it, and, only when asked for, the document — so "read the window, then
 * read the text" stops being two model round trips. Every field shares one character
 * budget: B1 only pays off while the reply does not grow by a whole context window.
 */
export const UIA_TEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'The text this read carried (B1). Unrequested fields are absent, not null.',
  properties: {
    target: {
      type: 'object',
      additionalProperties: false,
      description: 'Which control the text was read from, and how it was found.',
      properties: {
        ok: { type: 'boolean', required: true },
        source: { type: 'string', required: true, description: "How the target was resolved: 'ref', 'selector', 'focused' or 'read-row'." },
        status: { type: 'string', description: 'target_required / unavailable when nothing was read.' },
        ref: { type: 'string', description: 'The ref of the control that was read — pass it to computer_ui_action to act on exactly this one.' },
        note: { type: 'string' },
      },
    },
    focused: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', required: true },
        summary: { type: 'string', description: 'One line: control type · name · value when the control holds a value.' },
        ref: { type: 'string' },
        truncated: { type: 'boolean' },
        note: { type: 'string' },
        // B12: same provenance fields as the range schema (a focused value can also be summarised).
        source: { type: 'string' },
        coverage: { type: 'string' },
        sizeKnown: { type: 'boolean' },
        scannedBytes: { type: 'integer' },
        scanTruncated: { type: 'boolean' },
      },
    },
    selection: { ...UIA_TEXT_RANGE_SCHEMA, description: 'The text selected inside the target control.' },
    document: { ...UIA_TEXT_RANGE_SCHEMA, description: 'The document behind the target control (off unless explicitly requested).' },
    selected: {
      type: 'object',
      additionalProperties: false,
      description: 'The items selected in a list/tree control, read through SelectionPattern.',
      properties: {
        status: { type: 'string', required: true },
        count: { type: 'integer' },
        items: { type: 'array', items: { type: 'string' } },
        truncated: { type: 'boolean' },
        budgetExhausted: { type: 'boolean' },
        note: { type: 'string' },
      },
    },
    budget: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        max_chars: { type: 'integer', required: true },
        returned_chars: { type: 'integer', required: true },
        truncated: { type: 'boolean', required: true },
      },
    },
  },
};

export const UIA_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    window: { ...UIA_WINDOW_SCHEMA, required: true },
    nodes: { type: 'array', required: true, items: UIA_NODE_SCHEMA },
    truncated: { type: 'boolean', required: true },
    searched: { type: 'boolean', required: true },
    mode: { type: 'string', required: true },
    digest: { type: 'string', required: true },
    walked: { type: 'integer', required: true },
    skipped: { type: 'integer', required: true },
    cachePatterns: { type: 'integer', description: 'How many pattern properties the traversal asked the provider to cache. 0 when the read passed `patterns: false`, which is what makes that flag cheaper rather than merely shorter (§7.4). The COM engine reports it as well as the managed wrapper.' },
    pushdown: { type: 'array', items: { type: 'string' }, description: "Which of the caller's conditions were handed to the UI Automation provider itself instead of being filtered node by node afterwards (`automationId`, `controlType`). Only conditions that mean the same thing when pushed down are listed, so a search that names a control type in full is a smaller enumeration, while a partial one keeps the substring matching the caller asked for." },
    traversal: {
      type: 'object',
      additionalProperties: false,
      description: 'What the read cost, told apart from what it returned (§7.4 第 2 条): the output budget (`max_nodes`) and the traversal budget are different questions, and a tree of anonymous containers used to be walked with no bound of its own.',
      properties: {
        visited: { type: 'integer', required: true, description: 'Nodes the traversal actually looked at. This can be far larger than the number of rows returned when `skip_empty` drops them.' },
        maxQueue: { type: 'integer', required: true, description: 'The largest number of nodes waiting to be visited at any point.' },
        visitBudget: { type: 'integer', required: true, description: 'The traversal budget this read ran under. 0 means no limit.' },
        traversalTruncated: { type: 'boolean', required: true, description: 'True when the traversal budget — not the node budget — stopped the walk, so what came back is partial. Raise `max_visited`, read a narrower window, or search instead.' },
        elapsedMs: { type: 'integer', required: true, description: 'Milliseconds spent walking (or enumerating, for a search).' },
        providerSide: { type: 'boolean', description: 'True for a search, which enumerates inside the provider, so the client-side walk counts are zero by nature rather than because nothing was traversed.' },
        walks: { type: 'integer', description: 'How many traversals of the window this one read took, including re-walks after the client was re-created on purpose. A read that needed more than one is retry cost the caller is paying for, and it is bounded (§7.4).' },
        walkCap: { type: 'integer', description: 'The cap on those traversals for a single read.' },
        healthProbes: { type: 'integer', description: 'How many times the client was asked whether it is healthy. Each probe is a cross-process question, not a free check.' },
        resets: { type: 'integer', description: 'How many times the UI Automation client was re-created during this read.' },
      },
    },
    unchanged: { type: 'boolean' },
    settledMs: { type: 'integer' },
    snapshot: { type: 'string' },
    pruned: { type: 'integer' },
    delta: {
      type: 'object',
      additionalProperties: false,
      description: "Present when the read was asked for as a delta against an earlier snapshot. The rows in `nodes` are then the changes, not the whole tree.",
      properties: {
        base: { type: 'string', required: true },
        known: { type: 'boolean', required: true },
        added: { type: 'integer', required: true },
        moved: { type: 'integer', required: true },
        altered: { type: 'integer', required: true },
        removed: { type: 'integer', required: true },
        same: { type: 'integer', required: true },
        removedNodes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ref: { type: 'string', required: true },
              name: { type: 'string', required: true },
              controlType: { type: 'string', required: true },
            },
          },
        },
      },
    },
    shot: SCREENSHOT_VALUE_SCHEMA,
    text: UIA_TEXT_SCHEMA,
    frames: {
      type: 'array',
      description: 'With captures: related, one frame per window that belongs to the read window (a dialog, a popup menu, a tool window), each with its own `frame` id to click through, its relation and its real z-rank. The image of each frame is attached to this reply.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          frame: { type: 'string', required: true },
          windowHwnd: { type: 'integer', required: true },
          relation: { type: 'string', required: true, description: "'self', or 'owned-popup' for a window whose ownership chain reaches the read window." },
          zRank: { type: 'integer' },
          zRankKnown: { type: 'boolean' },
          ownerHwnd: { type: 'integer' },
          windowTitle: { type: 'string' },
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          imageWidth: { type: 'integer' },
          imageHeight: { type: 'integer' },
          scale: { type: 'number' },
          path: { type: 'string', required: true },
          source: { type: 'string' },
          image: IMAGE_VALUE_SCHEMA,
          note: { type: 'string' },
        },
      },
    },
    omitted: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'With captures: related, the related windows that were not captured and why.',
    },
    legacy: { type: 'boolean', description: 'True when this tree came through the legacy (MSAA) accessibility bridge rather than the window\'s own provider: control types are generic panes and ids are numbers, so a control that should be there may be missing or unnamed.' },
    reinit: { type: 'boolean', description: 'True when the backend re-created its UI Automation client before answering, which happens when the client had stopped reading real properties.' },
    note: { type: 'string', description: 'Present when something about this read needs saying, e.g. that the worker was replaced because it had been answering through the legacy accessibility bridge.' },
  },
};

/* -------------------------------------------------------------------------- */
/* 严格后台：启动参数与回执（方案第二阶段 §3；方案附录"代码改动顺序"第 1、4 项）      */
/* -------------------------------------------------------------------------- */

/**
 * `computer_browser` 的启动方式：`managed` 是现有那条（有窗口、可 show/hide），`headless` 是第二阶段
 * 新增的独立无头实例（不建窗口、不抢焦点、不发送 `Target.activateTarget`）。
 */
export const BROWSER_LAUNCH_MODES = Object.freeze(['managed', 'headless']);

/** `computer_browser` 的 profile 类别：默认 persistent 跨对话/重启保留登录与 Cookie，temporary 仅在明确要求无痕时使用。 */
export const BROWSER_PROFILE_MODES = Object.freeze(['persistent', 'temporary']);

/** 递归冻结：这几份 schema 会被多个工具共享，谁都不该就地改它（改一份等于悄悄改三个工具）。 */
function freezeDeep(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

/**
 * `computer_browser` 的两个**可选**新参数（方案第二阶段 §3.1）。
 *
 * 省略 = 现有行为：managed 启动 + 现有持久 profile 配置，所以旧调用一字不改仍然合法。字段本身不写
 * `required`，schema 也没有顶层 `required` 列表——"可选"不是靠调用方自觉，而是一开始就没被要求。
 */
export const COMPUTER_BROWSER_LAUNCH_PARAMETERS = freezeDeep({
  mode: {
    type: 'string',
    enum: BROWSER_LAUNCH_MODES,
    description: "'headless' 在后台运行，并在 DSH 右侧边栏「后台浏览器」实时预览与接管；'managed' 启动桌面窗口。默认随当前会话模式，后台模式缺省 headless。headless 与 visible:true 互斥。",
  },
  profile_mode: {
    type: 'string',
    enum: BROWSER_PROFILE_MODES,
    description: "后台浏览器默认 persistent（建议直接省略本参数）：跨对话与重启持久保留登录态、Cookie 与网站资料。仅当用户明确要求无痕/全新空白环境时才传 temporary（关闭后清空）。同一持久资料目录一次只由一个活动实例写入。",
  },
});

/**
 * 浏览器回执里"绑在哪个页面、哪一代文档"的那一段。
 *
 * 由 `browser/actions.mjs` 在严格路径上产出（`binding: { targetId, cdpSessionId, mappedTargetId,
 * documentGeneration }`）。一次调用结束时绑定换过，之前发的 ref 就不能按旧页面用——所以这段是**事实**，
 * 不是提示：target 或 documentGeneration 一变，旧引用与这次读到的行都作废。
 */
export const BROWSER_BINDING_SCHEMA = freezeDeep({
  type: 'object',
  additionalProperties: false,
  description: '这次调用结束时所在的页面与文档。documentGeneration 变了，旧引用与这次读到的行都不能按旧文档继续用。',
  properties: {
    targetId: { type: 'string', description: '页面（target）id；空串表示这次调用没有绑定到任何页面。' },
    cdpSessionId: { type: 'string', description: '这次调用用的 CDP 会话 id（`Target.attachToTarget` 返回的那个）。' },
    mappedTargetId: { type: 'string', description: '该 CDP 会话当前映射到的 target id；会话被重映射后它与 binding.targetId 不同。' },
    documentGeneration: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '文档代次（loaderId）：页面导航一次就换一个。null 表示这一刻还读不到 loaderId（页面还没开始加载）。' },
  },
});

/**
 * 严格后台的 `strict` 回执（方案第二阶段 §3.2）。
 *
 * 两个产出点的形状不同，这里**都**声明：
 *   * `browser_state` 的读绑定标签是**扁平**的——`mode / generation / sessionId / targetId / endpoint /
 *     kind / documentGeneration`；
 *   * `browser_actions` 是**嵌套**的——`mode / generation / allowActivateTarget / binding`。
 *
 * 回执对象是 `additionalProperties:false` 的严格形状：多一个没声明的字段，宿主会把整份回执拒掉
 * （"not a declared property"），所以两张形状合在这一个对象里，而不是挑一边。
 */
export const BROWSER_STRICT_RECEIPT_SCHEMA = freezeDeep({
  type: 'object',
  additionalProperties: false,
  description: '这次调用在哪种严格承诺下执行：模式/代次、是否允许把页面带到前台、结束时绑在哪个 target/document。只在 strict 生效时出现。',
  properties: {
    mode: { type: 'string', description: "执行模式；严格后台目前只有 'web-background'。" },
    generation: { type: 'integer', description: '端点、引用与批准所属的代次；代次变了整次调用被拒。' },
    allowActivateTarget: { type: 'boolean', description: '严格后台恒 false：没发 `Target.activateTarget`，页面没被带到前台。' },
    binding: BROWSER_BINDING_SCHEMA,
    // —— browser_state 的扁平读标签（state.mjs 的 before()/after()）——
    sessionId: { type: 'string', description: '这次读属于哪个会话。' },
    targetId: { type: 'string', description: '这次读的 target id。' },
    endpoint: { type: 'string', description: '这次读连的端点；严格后台只认本会话自己的，不回退全局。' },
    kind: { type: 'string', description: "读的种类（'state'、'text' …）。" },
    documentGeneration: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '读到的文档代次；null 是没给期望代次，不是"代次没变"。' },
    instanceId: { type: 'string', description: '无头实例 id：关闭与回收按它认领，不按进程名。' },
  },
});

/**
 * 浏览器工具的**严格回执增量**：四个可选字段，全部只在 strict 路径出现，所以一个都不是 required。
 *
 * 为什么必须写进 `properties`：回执是 `additionalProperties:false` 的严格对象，模型能看到的字段就是这
 * 里声明的那些；少声明一个，宿主会在校验阶段把整份回执拒掉——工具"执行成功"却被判"返回非法输出"。
 */
export const BROWSER_STRICT_RECEIPT_PROPERTIES = freezeDeep({
  strict: BROWSER_STRICT_RECEIPT_SCHEMA,
  binding: BROWSER_BINDING_SCHEMA,
  code: { type: 'string', description: '具名错误码（如 BROWSER_STRICT_INSTANCE_MISMATCH）；配合 `refused:true` 读。' },
  refused: { type: 'boolean', description: 'true 表示被严格检查拒绝且**没有**发出任何页面命令（不建 CDP 会话、不 attach）。' },
});

/** `computer_browser` 回执上的两个可选字段：这次 launch 实际用了哪种启动方式与 profile 类别。 */
export const BROWSER_LAUNCH_RECEIPT_PROPERTIES = freezeDeep({
  mode: { type: 'string', enum: BROWSER_LAUNCH_MODES, description: '这次 launch 实际用的启动方式（省略参数时是 managed）。' },
  profile_mode: { type: 'string', enum: BROWSER_PROFILE_MODES, description: '这次 launch 实际用的 profile 类别（省略参数时沿用现有 profile 配置）。' },
});

/**
 * 给一份浏览器回执 schema 补上严格回执的四个可选字段。
 *
 * `browser_state` 的 schema 就在本文件里，已经直接声明了；`browser_actions`（internal/browser-tools.mjs）
 * 与 `computer_browser`（index.js）的 schema 写在各自主文件里，由那两位 owner 套这个函数——加的是
 * **同一份**字段定义，不是抄一份再各自漂移。
 *
 * @param schema - 一份 `additionalProperties:false` 的回执对象 schema。
 * @param extra - 额外要声明的可选字段（例如 `computer_browser` 的 mode/profile_mode）。
 * @returns 新对象；原 schema 不动（就地改共享 schema 会让别的工具跟着变）。
 */
export function withBrowserStrictReceipt(schema, extra = {}) {
  if (schema === null || typeof schema !== 'object' || schema.type !== 'object') return schema;
  return {
    ...schema,
    properties: { ...(schema.properties ?? {}), ...BROWSER_STRICT_RECEIPT_PROPERTIES, ...extra },
  };
}

/**
 * 从一份浏览器回执里读出"绑在哪个 target / 哪一代文档"，两种形状都认。
 *
 * 读的地方有三种：`strict.binding`（actions）、扁平的 `strict`（state）、顶层 `binding`（归一化后）。
 * 谁写在哪儿不该由调用方猜，所以只在这里判一次。
 * @returns `{ targetId, cdpSessionId, mappedTargetId, documentGeneration }`，缺的都是空串。
 */
export function browserBindingOf(value) {
  const strict = value?.strict !== null && typeof value?.strict === 'object' ? value.strict : {};
  const binding = strict.binding !== null && typeof strict.binding === 'object'
    ? strict.binding
    : (value?.binding !== null && typeof value?.binding === 'object' ? value.binding : {});
  const read = (key, fallback = '') => String(binding[key] ?? strict[key] ?? fallback);
  return {
    targetId: read('targetId', value?.tab?.id ?? ''),
    cdpSessionId: read('cdpSessionId'),
    mappedTargetId: read('mappedTargetId'),
    documentGeneration: read('documentGeneration', value?.documentGeneration ?? ''),
  };
}

/**
 * 严格回执要说的两件事：**没有把页面带到前台**、**这次绑在哪个 target 与哪一代文档**。
 *
 * 只返回行，不拼整份回执：三个工具各有自己的既有文案，这一段是追加的，不替它们说话。
 * @param value - 一份浏览器回执。
 * @returns 中文说明行（没有 `strict` 时是空数组）。
 */
export function browserStrictLines(value) {
  const strict = value?.strict;
  if (strict === null || typeof strict !== 'object') return [];
  const mode = String(strict.mode ?? '');
  const generation = Number(strict.generation);
  const where = `严格后台${mode === '' ? '' : `（${mode}${Number.isFinite(generation) ? `，代次 ${generation}` : ''}）`}`;
  const lines = [`${where}：本次没有把页面带到前台 —— 没有发送 \`Target.activateTarget\`，也没有激活任何标签页。`];
  const binding = browserBindingOf(value);
  const target = binding.targetId === '' ? 'target 未给出' : `target ${binding.targetId}`;
  const cdp = binding.cdpSessionId === '' ? '' : `，CDP 会话 ${binding.cdpSessionId}`;
  const doc = binding.documentGeneration === ''
    ? '文档代次未知（页面还没有可读的 loaderId —— 别把这次的结果当成"就是在你以为了的那个文档上"）'
    : `文档代次 ${binding.documentGeneration}`;
  lines.push(`绑定：${target}${cdp}，${doc}。引用只在这一份绑定里有效：页面一导航或出现新 target，先重读页面再动手。`);
  if (strict.allowActivateTarget === true) {
    lines.push('注意：这份回执写着 allowActivateTarget:true，与严格后台"不把页面带到前台"的承诺自相矛盾 —— 不要把这次当成已验证的严格执行。');
  }
  return lines;
}

/**
 * 被拒时要说的两件事：**哪一步被拒**、**下一步怎么做**。
 *
 * "失败"是一个没人能据以行动的答案：调用方要知道是第几步、之前那几步是不是真的发生了、以及现在是重读
 * 页面还是可以接着重试。这些都能从回执本身读出来，所以在这里读，而不是让模型猜。
 * @param value - 一份浏览器回执（`refused:true` 或带 `code` 时才有行）。
 * @returns 中文说明行（没有拒绝时是空数组）。
 */
export function browserRefusalLines(value) {
  const refused = value?.refused === true;
  const code = String(value?.code ?? '');
  if (!refused && code === '') return [];
  const failedAt = Number(value?.failedAt);
  const nextStep = Number(value?.nextStep);
  const performed = Array.isArray(value?.performed) ? value.performed.length : 0;
  const lines = [];
  const where = Number.isInteger(failedAt) && failedAt >= 0 ? `第 ${failedAt} 步` : '整批在第一步之前';
  const sent = value?.actionSent === true;
  lines.push(`被拒：${where}${code === '' ? '' : `（${code}）`}没有执行 —— ${sent
    ? '但之前已经有命令到达页面，那部分结果未知：不要凭这份回执重放'
    : '页面没有被改动（actionSent=false，命令没有发出去）'}。`);
  if (performed > 0) lines.push(`在它之前真的执行过 ${performed} 步："被拒"说的是被拒的那一步，不是整批都没发生。`);
  const binding = browserBindingOf(value);
  const reread = binding.targetId === '' ? '先用 browser_state 重读这个标签页' : `先用 browser_state 重读 target ${binding.targetId}`;
  const doc = binding.documentGeneration === '' ? '' : `（被拒时代次是文档 ${binding.documentGeneration}）`;
  const resume = Number.isInteger(nextStep) && nextStep >= 0 ? `，再从第 ${nextStep} 步继续` : '';
  lines.push(`下一步：${reread}${doc}，确认授权代次与绑定都还是这次的${resume}；代次或文档变了就按新页面重看，不要接着重试。`);
  if (typeof value?.error === 'string' && value.error !== '') lines.push(`拒绝原文：${value.error.slice(0, 300)}`);
  return lines;
}

/** 严格回执与拒绝回执的全部追加文案（按这个顺序）。 */
export function browserReceiptLines(value) {
  return [...browserStrictLines(value), ...browserRefusalLines(value)];
}

/** 三个浏览器工具：它们的回执都要带上严格字段（方案第二阶段 §3.2）。 */
export const BROWSER_RECEIPT_TOOLS = Object.freeze(['browser_state', 'browser_actions', 'computer_browser']);

/** 已经包过回执渲染的 render 函数：套两次不会把同一段文案说两遍。 */
const WRAPPED_BROWSER_RENDERS = new WeakSet();

/**
 * `computer_browser` 的参数里补上两个**可选**启动字段；已有同名字段时以调用方（`index.js`）的为准，
 * 不覆盖——那边可能自己写了一份更长的说明。
 */
function withLaunchParameters(parameters) {
  const base = parameters !== null && typeof parameters === 'object' ? parameters : {};
  const missing = {};
  for (const [key, field] of Object.entries(COMPUTER_BROWSER_LAUNCH_PARAMETERS)) {
    if (base[key] === undefined) missing[key] = field;
  }
  return Object.keys(missing).length === 0 ? base : { ...base, ...missing };
}

/** 把追加文案接到渲染结果的最后一个 text 块上；没有 text 块时单独起一块。 */
function appendReceiptLines(blocks, value) {
  const lines = browserReceiptLines(value);
  const list = Array.isArray(blocks) ? [...blocks] : [];
  if (lines.length === 0) return list;
  const text = lines.join('\n');
  const last = list.length > 0 ? list[list.length - 1] : null;
  if (last !== null && last.type === 'text' && typeof last.text === 'string') {
    list[list.length - 1] = { ...last, text: `${last.text}\n${text}` };
    return list;
  }
  list.push({ type: 'text', text });
  return list;
}

/**
 * 把一个浏览器工具定义补成"带严格回执"的样子：参数、回执 schema、渲染一次做完。
 *
 * 为什么留这个函数而不是让每个文件各抄一段：`browser_actions` 的 schema 在 `internal/browser-tools.mjs`，
 * `computer_browser` 的在 `index.js`，而字段定义只有这一份。入口在 `defineGatedTracedTool` 里加一行
 *
 *     definition = applyBrowserReceiptContract(definition);
 *
 * 就同时覆盖三个工具；名字不是这三个之一时原样返回，默认路径一字不改。套两次也不会重复。
 *
 * **`output` 对象的引用保持不变**：宿主侧的既有契约（`schema-coverage-test.mjs`）要求注册出去的
 * `definition.output` 与定义时是同一个对象，任何"装配期加字段"都不该把它换成新对象——所以这里就地
 * 升级 `output.schema` / `output.render`，而**输入的那份 schema 对象本身不被修改**（新建一份再赋回去）。
 * 只有 `output` 本身被冻结时才退回"返回新 output"，那种情况下接线位置要放在 `defineTool` 之前。
 *
 * @param definition - `{ name, parameters?, output?: { schema?, render? } }`
 * @returns 定义（不是浏览器工具、或形状不认识时原样返回同一个对象）。
 */
export function applyBrowserReceiptContract(definition) {
  if (definition === null || typeof definition !== 'object') return definition;
  const name = String(definition.name ?? '');
  if (!BROWSER_RECEIPT_TOOLS.includes(name)) return definition;
  const output = definition.output !== null && typeof definition.output === 'object' ? definition.output : null;
  if (output === null) return definition;
  const extra = name === 'computer_browser' ? BROWSER_LAUNCH_RECEIPT_PROPERTIES : {};
  const schema = output.schema === undefined ? undefined : withBrowserStrictReceipt(output.schema, extra);
  let render = output.render;
  if (typeof render === 'function' && !WRAPPED_BROWSER_RENDERS.has(render)) {
    const original = render;
    render = (args, value) => appendReceiptLines(original(args, value), value);
    WRAPPED_BROWSER_RENDERS.add(render);
  }
  // 就地升级（保留 output 的对象身份）；冻结的 output 只能换一份，调用方那时得在 defineTool 之前接线。
  const upgraded = Object.isFrozen(output) ? { ...output, schema, render } : Object.assign(output, { schema, render });
  return {
    ...definition,
    parameters: name === 'computer_browser' ? withLaunchParameters(definition.parameters) : definition.parameters,
    output: upgraded,
  };
}

export const BROWSER_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    omittedFrames: { type: 'array', items: { type: 'string' } },
    path: { type: 'string', required: true, description: "Which channel produced this: always 'cdp' (the browser's own protocol), never a screenshot of it." },
    view: { type: 'string', required: true, enum: ['tabs', 'ax', 'text', 'dom', 'screenshot'] },
    browser: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        endpoint: { type: 'string', required: true },
        browser: { type: 'string' },
        protocolVersion: { type: 'string' },
        generation: { type: 'integer', required: true, description: 'The connection generation these references belong to; it goes up whenever the channel reconnects, and references from an older one are refused.' },
      },
    },
    tab: {
      type: 'object',
      additionalProperties: false,
      description: 'The tab this read is of.',
      properties: {
        id: { type: 'string', required: true },
        title: { type: 'string', required: true },
        url: { type: 'string', required: true },
        bound: { type: 'boolean', description: 'True when this session is now bound to that tab, so later calls without `tab` keep reading it.' },
      },
    },
    tabs: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'The tabs that were listed. Returned instead of guessing a target when several are open and none was named.',
    },
    // 方案 P1-9：列表类回复的采集上限与续读。`collected` 是枚举到的总数，`tabs.length` 是这一页的条数。
    collected: { type: 'integer', description: '这条回复枚举到多少条记录（截断前）。与 `tabs.length` 不同时说明发生过采集层截断或分页。' },
    collectionTruncated: { type: 'boolean', description: '为 true 表示采集上限截掉了后面的标签页；`note` 给出继续读取的办法。' },
    snapshot: { type: 'string' },
    cursor: { type: 'integer' },
    total: { type: 'integer' },
    hasMore: { type: 'boolean' },
    expiresAt: { type: 'integer' },
    budget: { type: 'object', additionalProperties: true },
    // 方案 P2-2：事件游标。`eventsCursor` 总是给出（下一次从这里接着读），`events` 只在点名要看时返回。
    events: {
      type: 'array',
      description: 'With `events_since`: the browser events recorded after that cursor — navigation, dialogs, console output, exceptions. Each carries `seq`, `method` and a bounded `params`.',
      items: { type: 'object', additionalProperties: true },
    },
    eventsCursor: { type: 'integer', description: 'The sequence number of the last event reported (or the latest recorded when `events_since` was not given). Pass it as the next `events_since`.' },
    eventsGeneration: { type: 'integer', description: 'Owner-scoped event generation. Pass it as events_generation with the next cursor.' },
    eventsTruncated: { type: 'boolean', description: 'True when the event ring dropped older events; "no events" and "events were lost" are different answers and this is how they are told apart.' },
    eventsNote: { type: 'string', description: 'With a stale cursor: the cursor came from an earlier connection generation, so events before the reconnect are not reported.' },
    // 方案 P2-1：页面自己的像素与 CSS 坐标空间；以及 AX 增量读的结果。
    screenshot: {
      type: 'object',
      additionalProperties: false,
      description: 'With representation screenshot/both: the page rendered by the browser itself.',
      properties: {
        mediaType: { type: 'string', required: true },
        bytes: { type: 'integer', required: true },
        path: { type: 'string', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
        contentWidth: { type: 'integer' },
        contentHeight: { type: 'integer' },
        deviceScaleFactor: { type: 'number' },
        coordinateSpace: { type: 'string', required: true, enum: ['css'] },
        documentGeneration: { type: 'string' },
      },
    },
    image: IMAGE_VALUE_SCHEMA,
    unchanged: { type: 'boolean', description: 'With `diff`: true when nothing changed since the previous read of the same query, so `nodes` is empty on purpose.' },
    delta: {
      type: 'object',
      additionalProperties: false,
      description: 'With `diff`: what changed relative to the previous read.',
      properties: {
        base: { type: 'boolean', required: true, description: 'False on the first diff read: it establishes the baseline and returns everything.' },
        added: { type: 'integer', required: true },
        changed: { type: 'integer', required: true },
        removed: { type: 'integer', required: true },
        same: { type: 'integer', required: true },
        removedOmitted: { type: 'boolean', description: 'True when the node budget truncated this read, so "not seen" is not reported as "removed".' },
        removedRefs: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'The references that no longer resolve, with the role and name they had.' },
      },
    },
    // 方案 v2.1 §5.1：局部读取（`root_ref`）的回执字段。它们只在给了 `root_ref` 时出现，
    // 但顶层 `additionalProperties: false` 要求这里先声明——否则一次局部读会被自己的输出 schema 拒掉。
    scope: {
      type: 'object',
      additionalProperties: false,
      description: '`root_ref` 生效时出现：这次读的起点（`root_ref` 是调用方给的那个引用，`backendNodeId` 是它解析到的节点）。',
      properties: {
        root_ref: { type: 'string', required: true },
        backendNodeId: { type: 'integer', required: true },
      },
    },
    observeAgain: { type: 'boolean', description: '`root_ref` 的根已经不在了：先重新观察整页，不要拿旧引用继续读。' },
    root: {
      type: 'object',
      additionalProperties: false,
      description: '`root_ref` 解析与失效的结论。`status: gone` 表示这个元素已从页面消失（不是通道断了）。',
      properties: {
        ref: { type: 'string', required: true },
        backendNodeId: { type: 'integer', required: true },
        status: { type: 'string', required: true, enum: ['ok', 'gone'] },
        reason: { type: 'string' },
      },
    },
    nodes: {
      type: 'array',
      description: 'The accessibility tree, in document order, each node carrying a `ref` the action layer can address.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ref: { type: 'string', required: true },
          role: { type: 'string', required: true },
          name: { type: 'string', required: true },
          value: { type: 'string', required: true },
          states: { type: 'array', required: true, items: { type: 'string' } },
          backendNodeId: { type: 'integer', required: true },
        },
      },
    },
    text: { type: 'string' },
    total: { type: 'integer', description: 'With view: text, how many characters the page holds in total — the number behind `truncated`.' },
    collected: { type: 'integer', description: 'How many nodes the browser was asked for (the cost of the read), before the budget and the filter.' },
    returned: { type: 'integer', description: 'How many nodes came back — kept apart from `collected` so host-side trimming is not mistaken for a cheaper read.' },
    returnedChars: { type: 'integer' },
    truncated: { type: 'boolean', required: true },
    refs: { type: 'integer', required: true, description: 'References this session holds.' },
    snapshots: { type: 'integer', required: true },
    documentGeneration: { type: 'string', description: 'The loader id of the document these references were minted against.' },
    budget: {
      type: 'object',
      additionalProperties: false,
      properties: {
        max_nodes: { type: 'integer' },
        max_chars: { type: 'integer' },
        timeout_ms: { type: 'integer' },
      },
    },
    status: { type: 'string', description: "Present when nothing was read: 'dialog_open', 'unavailable', 'not_local', 'bad_endpoint', 'no_target' or 'capability_unavailable'." },
    note: { type: 'string' },
    // 严格后台的回执字段（方案第二阶段 §3.2）：只在 strict 路径出现，所以一个都不是 required；
    // 但顶层 `additionalProperties:false` 要求这里先声明——否则一次严格读会被自己的输出 schema 拒掉。
    ...BROWSER_STRICT_RECEIPT_PROPERTIES,
  },
};

/**
 * A condition a wait can end on.
 *
 * One schema rather than a union: the backend decides what was meant from the fields
 * that are present (`kind`, or a bare `hwnd`/`title`/`name`), and states its rule in
 * one refusal. Everything is optional here for the same reason — `{ hwnd: 42 }` is how
 * "that window still exists" is spelled, and `{ name: 'Done', enabled: true }` is how
 * "the button became clickable" is.
 *
 * `every` is the only nesting: a list of conditions, all of which must hold.
 */
export const WAIT_CONDITION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description:
    "What to wait for. `kind` names the predicate; without it the fields decide: `hwnd`/`title`/`process` = window, `name`/`automation_id`/`control_type` = control, `expected` = value, `path` = file, `rect` = screen region. 'every' holds when all of `every` do, 'any' when one of `any` does. A duration is not a condition — use a `wait` step.",
  properties: {
    kind: { type: 'string', enum: ['window', 'control', 'value', 'text', 'file', 'region', 'every', 'any'], description: 'Which predicate this is. Usually omittable: the fields present say it.' },
    is: {
      type: 'string',
      enum: ['present', 'absent', 'not'],
      description: "'absent' on a window or control waits for it to be gone (a dialog that closed); 'not' on a value waits for the control to stop holding `expected`.",
    },
    hwnd: { type: 'integer', description: 'The window this condition is about; omit for the focused one. For a window condition prefer `title`/`process` — you cannot name a handle you do not have yet.' },
    title: { type: 'string', description: 'Window condition: case-insensitive substring of a visible window title.' },
    title_exact: { type: 'string', description: 'Window condition: whole title equals this (case-insensitive). Given with `process`, both must hold.' },
    process: { type: 'string', description: 'Window condition: case-insensitive substring of the owning process name, e.g. "chrome".' },
    process_exact: { type: 'string', description: 'Window condition: process name equals this (case-insensitive, trailing .exe allowed). Use it when "notepad" must not match "notepad++".' },
    pid: { type: 'integer', description: 'Window condition: the owning process id must equal this.' },
    name: { type: 'string', description: 'Control or value condition: case-insensitive substring of the accessible name.' },
    automation_id: { type: 'string', description: 'Control or value condition: exact AutomationId, from computer_ui.' },
    control_type: { type: 'string', description: "Control or value condition: control type, e.g. 'Button' or 'Edit'." },
    class_name: { type: 'string', description: 'Control condition: exact window class.' },
    enabled: { type: 'boolean', description: 'Control condition: also require it to be enabled — "the button is there" vs "it works now".' },
    visible: { type: 'boolean', description: 'Control condition: also require the control to be on screen rather than scrolled out of view.' },
    expected: { type: 'string', description: 'Value condition: the text the control must hold.' },
    match: { type: 'string', enum: ['contains', 'exact', 'equals', 'matches', 'empty'], description: 'Value condition: how to compare (default contains, case-insensitive). `matches` is a regular expression.' },
    contains: { type: 'string', description: 'Text condition: the text that must now appear in the window\'s controls — for a result, a status line, an error.' },
    path: { type: 'string', description: "File condition: the local path the artefact appears at (download, export, log). Needs nothing from the app: the disk knows. The name alone is not enough — a half-written file and a leftover look alike." },
    min_bytes: { type: 'integer', description: 'File condition: also require at least this many bytes, which is how "the file exists" becomes "the file has content".' },
    stable_for_ms: { type: 'integer', description: "File condition: require the file's last write to be at least this old, so a file still being appended to is not mistaken for a finished one." },
    parse: { type: 'boolean', description: 'File condition: also require the file to read as its extension claims (.zip opens, .json parses, .csv/.txt has a non-empty first line). Unverifiable formats report unverified, never a pass.' },
    rect: {
      type: 'object',
      additionalProperties: false,
      description: 'Region condition: the desktop rectangle to watch, in screen pixels; giving it selects this condition. The one signal that needs nothing from the app — it reads pixels. Use it for self-drawn UI with no accessible text.',
      properties: {
        x: { type: 'integer', required: true },
        y: { type: 'integer', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    mode: { type: 'string', enum: ['stable', 'changed', 'matches'], description: "Region condition: `stable` (default) holds while the region looks the same as the previous sample (pair with stable_ms for \"it stopped changing\"); `changed` once it differs from the first sample; `matches` when it equals `expected_digest`." },
    expected_digest: { type: 'string', description: 'Region condition with mode matches: the fingerprint the region must equal. The `digest` command returns values of the same kind.' },
    max_side: { type: 'integer', description: 'Region condition: downscale to this many pixels on the longest side before fingerprinting (default 160). Larger is more sensitive and slower.' },
    every: {
      type: 'array',
      description: "For kind 'every': the conditions that must all hold (each another condition object). Three-valued: one definite false settles it; if none is false but one could not be observed, the group is *unknown*, not false.",
      items: { type: 'object', additionalProperties: true },
    },
    any: {
      type: 'array',
      description: "For kind 'any': at least one must hold — 'either the export dialog or the error box appeared'. Three-valued likewise: one definite true settles it; an unobservable leg makes the group unknown, not false.",
      items: { type: 'object', additionalProperties: true },
    },
    stable_ms: { type: 'integer', description: 'Require the condition to hold this long before success (max 30000) — one true sample does not settle a flickering progress bar or a dialog that comes and goes.' },
  },
};

/** One entry of the batch tool's `steps` array. */
export const BATCH_STEP_SCHEMA = {    type: 'object',  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      required: true,
      enum: STEP_ACTION_LIST,
      description: "The step to perform (see enum). **Every other field means exactly what it means in the matching single-step tool** — that schema is in this session's tool list and is not repeated here.",
    },
    condition: { type: 'json', description: "For 'wait_for': the condition to wait for — the same object `wait_for.condition` documents, where its full schema lives. Free-form here so it is not serialized twice into every request." },
    timeout_ms: { type: 'integer', description: "For 'wait_for': how long to keep checking (default 30000, max 120000). A timeout is reported, not thrown; the step log says how long it looked and what it saw." },
    on_timeout: {
      type: 'string',
      enum: ['stop', 'continue'],
      description: "'wait_for'：条件没成立时怎么办。'stop'（默认）在该步结束整个批次；'continue' 是显式要求另一种行为。两种情况下回复都会点名停在第几步（`nextStep`）。",
    },
    poll_ms: { type: 'integer', description: "For 'wait_for': how often to check (default 120, 20–2000). Lower reacts sooner and costs more; the first check is immediate, so an already-true condition never waits." },
    x: { type: 'integer', description: 'click/move/scroll: absolute x (scroll moves the pointer there first); an image pixel with `from_frame`.' },
    y: { type: 'integer', description: 'click/move/scroll: absolute y; an image pixel with `from_frame`.' },
    dx: { type: 'integer', description: 'move: relative x — the form that works where the pointer is locked or recentred (canvas, 3-D viewport). Excludes x/y and `from_frame`.' },
    dy: { type: 'integer', description: 'move: relative y.' },
    duration_ms: { type: 'integer', description: 'drag with a path: whole-gesture duration, 100–5000 (default 400).' },
    from_x: { type: 'integer', description: 'drag: start x (image pixel with `from_frame`).' },
    from_y: { type: 'integer', description: 'drag: start y (image pixel with `from_frame`).' },
    to_x: { type: 'integer', description: 'drag: end x (image pixel with `from_frame`).' },
    to_y: { type: 'integer', description: 'drag: end y (image pixel with `from_frame`).' },
    button: { type: 'string', enum: ['left', 'right', 'middle'], description: "click: button, default 'left'." },
    clicks: { type: 'integer', description: 'click: 1 (default), 2, or 3.' },
    modifiers: { type: 'string', description: "click/drag: '+' separated chord held for the action, e.g. 'shift' to extend a selection." },
    prefer_a11y: { type: 'boolean', description: 'click: try the accessibility press first (default true). A chorded or multi-click is always a real click.' },
    allow_activate: { type: 'boolean', description: "from a frame: when another process is under the point, bring the target forward once and look again (default false). One attempt only; `frame.recovered` says whether it was needed." },
    verify_content: { type: 'boolean', description: "from a frame: false skips the content check against an old frame — an animated surface always reads as changed. Default true." },
    allow_windows: {
      type: 'array',
      items: { type: 'integer' },
      description: `从帧出发：这一步允许落在哪些句柄上（预期的对话框，或同一应用的第二个窗口）。没给时，被任何其它窗口盖住的落点都以 \`[TARGET_OCCLUDED]\` 拒绝。`,
    },
    from_frame: { type: 'string', description: 'click/drag/scroll/move: a frame id from computer_screenshot; re-checked (and re-projected if its window moved) before dispatch.' },
    ref: { type: 'string', description: 'UI Automation step: the [s#.#] marker computer_ui printed, pinning that element. Same ref-aware path as computer_ui_action, including [STALE_REF].' },
    into_hwnd: { type: 'integer', description: 'type/key/paste: only send if this window would receive it.' },
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'scroll: wheel direction.' },
    text: { type: 'string', description: "type/paste: the text to enter (Unicode). select_text/click_text/locate_text: the text to locate." },
    keys: { type: 'string', description: "key: a chord such as 'enter' or 'ctrl+shift+t'." },
    repeat: { type: 'integer', description: 'key: how many times to press the chord.' },
    hold_seconds: { type: 'number', description: 'key: hold the chord down for this long instead of tapping it.' },
    delay_ms: { type: 'integer', description: 'type: delay between characters (apps that drop fast input).' },
    restore: { type: 'boolean', description: "paste: put the user's clipboard back afterwards (default true)." },
    require_restore: { type: 'boolean', description: 'paste: refuse before writing when the clipboard cannot be restored.' },
    verify: { type: 'object', additionalProperties: true, description: 'paste: a control to read back after the paste.' },
    seconds: { type: 'number', description: 'wait: how long to sleep (maximum 30).' },
    scale: { type: 'number', description: 'screenshot: downscale this one capture (default: the call-level `scale`).' },
    region: { type: 'object', additionalProperties: false, properties: {
      x: { type: 'integer', required: true }, y: { type: 'integer', required: true },
      width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
    }, description: 'screenshot: capture this rectangle, overriding the batch region.' },
    region_space: { type: 'string', enum: ['screen', 'window'], description: 'screenshot: coordinate space for region.' },
    format: { type: 'string', enum: ['png', 'jpeg'], description: 'screenshot: image format for this step.' },
    quality: { type: 'integer', description: 'screenshot: JPEG quality (1–100).' },
    surface: { type: 'string', enum: ['window', 'client'], description: "screenshot with `window`: 'window' (default) or 'client' (title bar, borders and grips cropped). Overrides the call-level `surface`." },
    path: { type: 'json', description: 'screenshot: output path string; drag: array of 2–64 {x,y} waypoints.' },
    settle_ms: { type: 'integer', description: 'screenshot: this step\'s settle floor (default 300, max 5000).' },
    stability_ms: { type: 'number', description: 'screenshot: this step\'s stability budget, so one slow step does not make the batch pay.' },
    stable: { type: 'boolean', description: 'screenshot: this step\'s on/off for the stability wait.' },
    hwnd: { type: 'integer', description: 'focus/UI Automation: the window to act in, from computer_windows.' },
    automation_id: { type: 'string', description: 'UI Automation step: exact AutomationId, as reported by computer_ui.' },
    name: { type: 'string', description: 'UI Automation step: case-insensitive substring of the accessible name.' },
    control_type: { type: 'string', description: "UI Automation: control type, e.g. 'Button', 'Edit'." },
    class_name: { type: 'string', description: 'UI Automation step: exact window class, as reported by computer_ui.' },
    element_index: { type: 'integer', description: 'UI Automation: which match, 0-based (default 0).' },
    value: { type: 'string', description: "set_value: the text to write into the control." },
    prefix: { type: 'string', description: 'select_text: text immediately before the match.' },
    suffix: { type: 'string', description: 'select_text: text immediately after the match.' },
    selection_type: { type: 'string', enum: ['text', 'cursor_before', 'cursor_after'], description: 'select_text: select the match, or collapse onto start/end for the caret.' },
    op: { type: 'string', enum: ['get', 'set', 'clear'], description: 'clipboard: the operation. Default get.' },
  },
};

/** The batch tool's declared value: a step log plus optional trailing observations. */
export const BATCH_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    performed: { type: 'array', required: true, items: { type: 'string' } },
    count: { type: 'integer', required: true },
    failedAt: { type: 'integer', required: true },
    // 方案 R6/R10：这一批里"读能一起跑、写要排在后面"是计划出来的，回执把决定写出来。
    plan: {
      type: 'object',
      additionalProperties: true,
      description: 'The dispatch plan for this batch: which steps could run together, and which are forced to wait.',
      properties: {
        code: { type: 'string', required: true, description: 'PLAN_OK / PLAN_WRITE_FORCED_SERIAL / PLAN_EMPTY' },
        waves: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        serialized: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string' },
        executedAs: { type: 'string' },
      },
    },
    // 方案 P1-9：过长的一行不裁短成"看着像整句"的东西，而是移到可读的 artifact，并在回执里指路。
    detail: {
      type: 'object',
      additionalProperties: false,
      description: 'Present when lines were moved out of `performed`: how many records the artifact holds and how many bytes moved.',
      properties: {
        records: { type: 'integer', required: true },
        movedBytes: { type: 'integer', required: true },
        note: { type: 'string' },
      },
    },
    receipt: {
      type: 'object',
      additionalProperties: false,
      description: '方案 P1-9：回执预算的结算。`inlineBytes` 是这份回执实际大小；`artifact` 指向被移出的明细（过期时间在其中）；`storeError` 表示明细没能落盘。',
      properties: {
        movedLines: { type: 'integer', required: true },
        movedBytes: { type: 'integer', required: true },
        inlineBytes: { type: 'integer', required: true },
        storeError: { type: 'string' },
        artifact: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            url: { type: 'string', required: true },
            bytes: { type: 'integer', required: true },
            expiresAt: { type: 'integer', required: true },
            records: { type: 'integer' },
          },
        },
      },
    },
    error: { type: 'string' },
    canceled: { type: 'boolean' },
    outOfBudget: { type: 'boolean', description: 'The step named by `failedAt` was refused because this call\'s deadline was already spent — not because anything about the step was wrong. The steps before it did run.' },
    partial: { type: 'boolean', description: 'The step named by `failedAt` sent only part of its input: SendInput reported fewer inserted events than the action needed, so some of it is in the application and some is not. Do not repeat the step as it stands — observe, then decide.' },
    partialSteps: { type: 'array', items: { type: 'integer' }, description: 'The steps that landed only partly, in step order.' },
    progress: {
      type: 'array',
      description: 'One entry per step, in order: `completed` (it ran and its input was verified as delivered), `partial` (part of its input landed), `dispatched` (it sent something and the outcome is unknown), `not-sent` (it was refused before sending), `not-run` (the batch stopped before reaching it). This is what separates "the step you care about never ran" from "it ran and we do not know what happened".',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          step: { type: 'integer', required: true },
          action: { type: 'string', required: true },
          state: { type: 'string', required: true, enum: ['completed', 'partial', 'dispatched', 'not-sent', 'not-run'] },
        },
      },
    },
    observation: {
      type: 'object',
      additionalProperties: false,
      description: 'Present when the call\'s trailing `state` read failed: the steps did run, and only the read at the end did not.',
      properties: {
        failed: { type: 'boolean', required: true },
        what: { type: 'string', description: "Which trailing observation failed: 'capture' (the screenshot at the end) or 'state' (the accessibility read at the end)." },
        error: { type: 'string', required: true },
        note: { type: 'string' },
      },
    },
    deadlineMs: { type: 'integer', description: 'The deadline this call was given, when it was given one.' },
    overDeadlineMs: { type: 'integer', description: 'How far past that deadline the call actually ran. A blocking system call inside the worker cannot be interrupted from here, so this is a real, measured number rather than the budget restated as elapsed time.' },
    deadlineMet: { type: 'boolean', description: 'Whether the call finished inside its deadline. False with `overDeadlineMs` is what an overrun looks like; a call that stopped on budget with steps left is reported through `outOfBudget`/`outcome` instead.' },
    timing: {
      type: 'object',
      additionalProperties: false,
      description: 'Where the call spent its time inside the plugin, in milliseconds: the transport queue, the worker (every step plus any capture and encode) and the attachment store.',
      properties: {
        workerMs: { type: 'integer', required: true },
        admitMs: { type: 'integer', required: true },
        queueMs: { type: 'integer', description: 'How long this call waited behind another call on the single worker before it was dispatched.' },
        startMs: { type: 'integer', description: 'How long waiting for the worker to become ready took before this call was even queued, so a slow start is not read as a slow step (§7.5).' },
      },
    },
    shot: SCREENSHOT_VALUE_SCHEMA,
    evidence: {
      type: 'object',
      additionalProperties: false,
      properties: {
        changed: { type: 'boolean', required: true },
        before: { type: 'string', required: true },
        after: { type: 'string', required: true },
        reused: { type: 'boolean', description: 'Whether the "after" reading came from a capture this call already took, instead of a second reading of the same rectangle.' },
        x: { type: 'integer', required: true },
        y: { type: 'integer', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    state: UIA_STATE_SCHEMA,
    waits: {
      type: 'array',
      description: 'One report per condition wait in this call, in step order: what was waited for, whether it became true, how long that took, and what the final check saw. A wait that timed out is here rather than in `error` — the steps that ran did run.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          what: { type: 'string', required: true, description: 'What was waited for, in the backend\'s words.' },
          satisfied: { type: 'boolean', required: true, description: 'Whether the condition held inside the budget.' },
          waitedMs: { type: 'integer', required: true },
          polls: { type: 'integer', required: true, description: 'How many times the condition was checked.' },
          timeoutMs: { type: 'integer', required: true },
          timeoutFrom: { type: 'string', required: true, description: "Whether that budget was asked for ('explicit') or defaulted ('default')." },
          pollMs: { type: 'integer', required: true },
          observed: { type: 'string', required: true, description: 'What the last check saw, e.g. "it is there but it is disabled".' },
          stableMs: { type: 'integer' },
          heldMs: { type: 'integer', description: 'How long the condition actually held, when `stable_ms` was asked for. This is the number that decides success: a condition that was true for 45 ms of a 200 ms requirement did not hold, whatever the last sample happened to say.' },
          status: { type: 'string', description: "The three-valued observation: 'true', 'false', or 'unknown' when the condition could not be observed at all (a provider that would not answer, a read that was truncated). 'unknown' is not 'false'." },
          outcome: { type: 'string', description: "How the wait ended: 'satisfied', 'timeout' (observed false throughout the budget) or 'unavailable' (never observable). Whether the budget ran out is this field, not something to infer from `satisfied`." },
          timeoutKind: { type: 'string', description: "When the budget ran out: 'unavailable' (nothing could be observed) or 'not-held' (it was true, but not for long enough)." },
          pollBackoffTo: { type: 'integer', description: 'The longest gap the poll grew to while waiting: light checks at first, backing off towards a second for a condition that takes a while.' },
          error: { type: 'string' },
          window: UIA_WINDOW_SCHEMA,
          control: UIA_NODE_SCHEMA,
        },
      },
    },
    captureUsed: {
      type: 'object',
      additionalProperties: false,
      description: 'How the frame in `shot` was obtained. A batch whose steps already captured a frame returns that one when it is newer than the last write, instead of taking a second capture of the same screen.',
      properties: {
        from: { type: 'string', required: true, enum: ['step', 'step-stale', 'retaken'], description: "'step': a screenshot step's frame is the answer and no second capture was taken. 'retaken': the step's frame was superseded by a later write, so a fresh one was taken. 'step-stale': the step's frame is returned although it predates the last write, because this call had nowhere to write a new one." },
        stepIndex: { type: 'integer', required: true, description: "Which step produced it, or -1 when the trailing path did." },
        afterLastWrite: { type: 'boolean', required: true, description: 'Whether the frame is on the right side of the last write in this call. False means it shows the state before the steps finished.' },
        note: { type: 'string' },
      },
    },
    outcome: {
      type: 'string',
      description: "What the call as a whole concluded: 'ok', 'step-failed', 'condition-timeout' (a wait_for did not hold and the steps after it were not run), 'condition-unobservable', 'reobserve-required' (the window changed and the rest was not run), 'deadline-partial' (this call's deadline cut a wait short), 'deadline' (the deadline was spent before a step could start — see `outOfBudget`) or 'cancelled'.",
    },
    actionSent: {
      type: 'boolean',
      description: 'Whether any step in this call actually put input into the desktop. That is what tells a caller whether a failure could have changed anything — a different question from whether the call succeeded.',
    },
    wroteSteps: { type: 'array', items: { type: 'integer' }, description: 'The indexes of the steps that sent input, in order.' },
    // 复核第 3 条：批次里哪些步骤把自己的 ref 花掉了。中止之后那些 not-run 的步骤不在里面——
    // 它们的引用仍然可用（它们没有改过任何东西）。
    consumedRefs: { type: 'array', items: { type: 'integer' }, description: 'The indexes of the steps whose ref was spent by this call (a ref can back one write; a step that did not run does not spend it).' },
    nextStep: { type: 'integer', description: 'Where the sequence can be picked up again after a stop (an undeclared window change, or a condition that did not hold). Absent when there is nothing to continue.' },
    transitions: {
      type: 'array',
      description: 'The window changes this call followed because they were declared in expected_transitions.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          atStep: { type: 'integer', required: true },
          from: { type: 'integer', required: true },
          to: { type: 'integer', required: true },
          title: { type: 'string', required: true },
          process: { type: 'string', required: true },
          matchedBy: { type: 'string', required: true },
          note: { type: 'string' },
        },
      },
    },
  },
};

/** Shared step arguments the UI Automation and other steps forward verbatim. */
export const STEP_PASSTHROUGH = [
  'hwnd', 'automation_id', 'name', 'control_type', 'class_name', 'element_index',
  'value', 'text', 'prefix', 'suffix', 'selection_type', 'restore', 'op',
];

/** sessionKey|hwnd|query -> the digest of the last observation. */
export const observedDigests = new Map();

export const OBSERVED_DIGEST_LIMIT = 64;

/**
 * Format the display list for the envelope. A plain string field keeps the
 * declared schema small while still giving the model every monitor's geometry.
 * @param screens - the backend's screen list.
 * @returns one line per display.
 */
export function formatDisplays(screens) {
  return (screens ?? [])
    .map((s) => `#${s.index} ${s.deviceName} ${s.width}x${s.height} at (${s.x},${s.y})${s.primary ? ' [primary]' : ''}`)
    .join('\n');
}

/**
 * The pacing report as the declared value, or undefined when the backend sent none.
 *
 * Deliberately copy-by-field rather than pass-through: the value has to survive the
 * declared output schema, and every field here is optional so a reply from an older
 * backend (which reported only `stable`) still validates.
 * @param stability - the backend's stability report.
 * @returns the declared stability value.
 */
export function stabilityValue(stability) {
  if (stability === null || stability === undefined || typeof stability !== 'object') return undefined;
  const value = {};
  if (typeof stability.state === 'string' && stability.state !== '') value.state = stability.state;
  if (typeof stability.stable === 'boolean') value.stable = stability.stable;
  if (Number.isFinite(stability.polls)) value.polls = Number(stability.polls);
  if (Number.isFinite(stability.waitedMs)) value.waitedMs = Number(stability.waitedMs);
  if (Number.isFinite(stability.budgetMs)) value.budgetMs = Number(stability.budgetMs);
  if (Number.isFinite(stability.pollMs)) value.pollMs = Number(stability.pollMs);
  if (Number.isFinite(stability.width) && Number(stability.width) > 0) value.width = Number(stability.width);
  if (Number.isFinite(stability.height) && Number(stability.height) > 0) value.height = Number(stability.height);
  if (typeof stability.resolvedBy === 'string' && stability.resolvedBy !== '') value.resolvedBy = stability.resolvedBy;
  if (typeof stability.sampled === 'string' && stability.sampled !== '') value.sampled = stability.sampled;
  if (typeof stability.note === 'string' && stability.note !== '') value.note = stability.note;
  if (typeof stability.conflict === 'string' && stability.conflict !== '') value.conflict = stability.conflict;
  return Object.keys(value).length > 0 ? value : undefined;
}

/**
 * The staged cost of one capture.
 *
 * queue -> backend (settle floor, stability poll, pixels, encode) -> attachment store.
 * These used to collapse into a single number, which made "the capture itself is slow"
 * indistinguishable from "the worker was still busy with the call before this one" — and
 * the two have different fixes.
 * @param parts - `{ captureMs, admitMs, queueMs?, startMs?, shot? }`.
 * @returns the declared timing value.
 */
export function captureTiming(parts) {
  const timing = { captureMs: Math.round(Number(parts.captureMs ?? 0)), admitMs: Math.round(Number(parts.admitMs ?? 0)) };
  if (Number.isFinite(parts.queueMs) && parts.queueMs > 0) timing.queueMs = Math.round(Number(parts.queueMs));
  // §7.5: how long waiting for a worker to become ready took, which is not the same wait as
  // queueing behind another call and says nothing about the command itself.
  if (Number.isFinite(parts.startMs) && parts.startMs > 0) timing.startMs = Math.round(Number(parts.startMs));
  const shotTiming = parts.shot?.timing;
  if (shotTiming !== null && shotTiming !== undefined && typeof shotTiming === 'object') {
    if (Number.isFinite(shotTiming.totalMs)) timing.backendMs = Number(shotTiming.totalMs);
    if (Number.isFinite(shotTiming.settleMs) && shotTiming.settleMs > 0) timing.settleMs = Number(shotTiming.settleMs);
    if (Number.isFinite(shotTiming.pollMs) && shotTiming.pollMs > 0) timing.pollMs = Number(shotTiming.pollMs);
    if (Number.isFinite(shotTiming.polls) && shotTiming.polls > 0) timing.polls = Number(shotTiming.polls);
  }
  return timing;
}

export function shotValue(shot, admitted) {
  // The size of the file on disk, as the backend measured it after encoding. Deriving it
  // as width x scale was an assumption about rounding that the encoder is free not to
  // honour, and the model's coordinates are read off the file (A04). The derived form is
  // kept only as the fallback for a backend that does not report the real size.
  const effectiveScale = Number(shot.effectiveScale ?? shot.scale ?? 1);
  const realWidth = Number(shot.encodedWidth);
  const realHeight = Number(shot.encodedHeight);
  const imageWidth = Number.isFinite(realWidth) && realWidth > 0 ? realWidth : Math.max(1, Math.round(shot.width * effectiveScale));
  const imageHeight = Number.isFinite(realHeight) && realHeight > 0 ? realHeight : Math.max(1, Math.round(shot.height * effectiveScale));
  // 方案 P0-1 / K02：几何**缺**就是缺。旧写法无条件写 `x: shot.x`，一个没有原点的捕获于是会带着
  // `x: undefined`（序列化后消失、校验器却可能已经看到）或被人补成 0——而 0 是一个真实坐标。这里
  // 只在真的读到数字时写，其余交给 `capture.geometryKnown` 说明。
  const finiteOr = (name, fallback) => (Number.isFinite(Number(shot[name])) ? { [name]: Number(shot[name]) } : fallback);
  const cursor = Number.isFinite(Number(shot.cursor?.x)) && Number.isFinite(Number(shot.cursor?.y))
    ? { cursor: { x: Number(shot.cursor.x), y: Number(shot.cursor.y) } }
    : {};
  const value = {
    path: shot.path,
    width: shot.width,
    height: shot.height,
    imageWidth,
    imageHeight,
    scale: effectiveScale,
    format: shot.format ?? 'png',
    bytes: Number(shot.bytes ?? 0),
    ...finiteOr('x', {}),
    ...finiteOr('y', {}),
    displays: formatDisplays(shot.screens),
    ...cursor,
    activeWindow: shot.foreground?.title ?? '',
    ...admitted.unchanged === true ? { unchanged: true } : {},
    ...admitted,
  };
  // How these pixels were obtained, and what is known about where they sit on the desktop.
  if (shot.capture !== null && shot.capture !== undefined && typeof shot.capture === 'object') value.capture = { ...shot.capture };
  if (Number.isFinite(shot.settledMs) && shot.settledMs > 0) value.settledMs = Number(shot.settledMs);
  if (shot.clipped === true) value.clipped = true;
  // Set by a batch, which knows whether the frame it returned came from before or after
  // its own last write. A single capture has no such question to answer.
  if (typeof shot.afterLastWrite === 'boolean') value.afterLastWrite = shot.afterLastWrite;
  // How the pixels were obtained, and what was checked about them. A window capture
  // says the window drew itself; a screen capture says these coordinates are what was
  // visible there, which may be a different window entirely.
  if (typeof shot.source === 'string' && shot.source !== '') value.source = shot.source;
  if (typeof shot.surfaceKind === 'string' && shot.surfaceKind !== '') value.surfaceKind = shot.surfaceKind;
  if (typeof shot.units === 'string' && shot.units !== '') value.units = String(shot.units);
  if (shot.surface !== null && shot.surface !== undefined && typeof shot.surface === 'object') {
    value.surface = {
      kind: String(shot.surface.kind ?? ''),
      x: Number(shot.surface.x ?? 0),
      y: Number(shot.surface.y ?? 0),
      width: Number(shot.surface.width ?? 0),
      height: Number(shot.surface.height ?? 0),
    };
  }
  if (shot.cropRectSurface !== null && shot.cropRectSurface !== undefined && typeof shot.cropRectSurface === 'object') {
    // Only when the frame really is a crop: a whole-surface frame carrying a crop of "the
    // whole surface" would be a field that says nothing and invites arithmetic that is
    // wrong by exactly that nothing.
    const crop = shot.cropRectSurface;
    const isWhole = Number(crop.x ?? 0) === 0 && Number(crop.y ?? 0) === 0
      && Number(crop.width ?? 0) === Number(shot.surface?.width ?? crop.width)
      && Number(crop.height ?? 0) === Number(shot.surface?.height ?? crop.height);
    if (!isWhole) {
      value.crop = {
        x: Number(crop.x ?? 0),
        y: Number(crop.y ?? 0),
        width: Number(crop.width ?? 0),
        height: Number(crop.height ?? 0),
      };
    }
  }
  if (Number.isFinite(Number(shot.requestedScale)) && Math.abs(Number(shot.requestedScale) - effectiveScale) > 0.0001) {
    value.scaleRequested = Number(shot.requestedScale);
    value.scaleEffective = effectiveScale;
  }
  if (typeof shot.scaleNote === 'string' && shot.scaleNote !== '') value.scaleNote = shot.scaleNote;
  // The whole window's rectangle, kept apart from this frame's own geometry: it is what makes
  // "was the window even where I thought it was" answerable from the receipt alone (§9.1).
  if (shot.windowRect !== null && shot.windowRect !== undefined && typeof shot.windowRect === 'object') {
    value.windowRect = {
      x: Number(shot.windowRect.x ?? 0),
      y: Number(shot.windowRect.y ?? 0),
      width: Number(shot.windowRect.width ?? 0),
      height: Number(shot.windowRect.height ?? 0),
    };
  }
  // How long the capture itself took inside the worker: one duration that means the same
  // thing on both sides of the pipe, unlike the worker's monotonic instants, which are not
  // comparable across processes (方案 §2.3).
  if (Number.isFinite(Number(shot.captureSpanMs)) && Number(shot.captureSpanMs) >= 0) value.captureSpanMs = Number(shot.captureSpanMs);
  if (typeof shot.frame === 'string' && shot.frame !== '') value.frame = shot.frame;
  if (shot.window !== undefined && shot.window !== null) {
    value.window = {
      hwnd: Number(shot.window.hwnd ?? 0),
      title: String(shot.window.title ?? ''),
      process: String(shot.window.process ?? ''),
      pid: Number(shot.window.pid ?? 0),
    };
  }
  if (Array.isArray(shot.verification) && shot.verification.length > 0) value.verification = shot.verification.map((v) => String(v));
  if (shot.stability !== null && shot.stability !== undefined && typeof shot.stability.stable === 'boolean') {
    value.stable = shot.stability.stable;
  }
  const stability = stabilityValue(shot.stability);
  if (stability !== undefined) value.stability = stability;
  return value;
}

/**
 * One text field of the text block, mapped onto the declared shape.
 *
 * Field by field, because every field is optional *by request*: a read that asked for
 * the focused control must not come back carrying an empty document field, and a caller
 * has to be able to tell "not asked for" from "asked for, and empty".
 * @param raw - one field of the backend's `text` object.
 * @returns the value `UIA_TEXT_SCHEMA` describes for that field, or undefined.
 */
export function textFieldValue(raw) {
  if (raw === undefined || raw === null) return undefined;
  const field = { status: String(raw.status ?? '') };
  if (typeof raw.summary === 'string' && raw.summary !== '') field.summary = raw.summary;
  if (typeof raw.ref === 'string' && raw.ref !== '') field.ref = raw.ref;
  if (typeof raw.value === 'string') field.value = raw.value;
  if (raw.count !== undefined && raw.count !== null && Number.isFinite(Number(raw.count))) field.count = Number(raw.count);
  if (Array.isArray(raw.items)) field.items = raw.items.map((item) => String(item));
  if (raw.truncated === true) field.truncated = true;
  if (raw.budget_exhausted === true) field.budgetExhausted = true;
  if (typeof raw.note === 'string' && raw.note !== '') field.note = raw.note;
  // B12：来源与覆盖范围跟着字段走。缺了就**不写**——"没测过"和"整篇"不是同一件事。
  if (typeof raw.source === 'string' && raw.source !== '') field.source = raw.source;
  if (typeof raw.coverage === 'string' && raw.coverage !== '') field.coverage = raw.coverage;
  if (typeof raw.sizeKnown === 'boolean') field.sizeKnown = raw.sizeKnown;
  if (raw.scannedBytes !== undefined && raw.scannedBytes !== null && Number.isFinite(Number(raw.scannedBytes))) field.scannedBytes = Number(raw.scannedBytes);
  if (raw.scanTruncated === true) field.scanTruncated = true;
  return field;
}

/**
 * Map the backend's text block onto the declared shape (8.txt §5 / B1).
 * @param raw - the backend's `text` object.
 * @returns the value `UIA_TEXT_SCHEMA` describes.
 */
export function textObservationValue(raw) {
  const target = raw.target ?? {};
  const value = {
    target: {
      ok: target.ok === true,
      source: String(target.source ?? ''),
      ...(typeof target.status === 'string' && target.status !== '' ? { status: target.status } : {}),
      ...(typeof target.ref === 'string' && target.ref !== '' ? { ref: target.ref } : {}),
      ...(typeof target.note === 'string' && target.note !== '' ? { note: target.note } : {}),
    },
  };
  for (const key of ['focused', 'selection', 'document', 'selected']) {
    const field = textFieldValue(raw[key]);
    if (field !== undefined) value[key] = field;
  }
  const budget = raw.budget ?? {};
  value.budget = {
    max_chars: Number(budget.max_chars ?? 0),
    returned_chars: Number(budget.returned_chars ?? 0),
    truncated: budget.truncated === true,
  };
  return value;
}

/**
 * Fingerprint an observation so a repeat can be recognised.
 * @param nodes - the declared node rows.
 * @returns a short hex digest.
 */
export function digestOfNodes(nodes) {
  const hash = createHash('sha256');
  for (const node of nodes) {
    hash.update(`${node.depth}|${node.name}|${node.controlType}|${node.automationId}|${node.className}|${node.enabled}|${node.offscreen}|${node.x},${node.y},${node.width},${node.height}|${node.patterns.join(',')}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Fold the text block into the observation digest.
 *
 * Without this, a read whose tree did not move but whose *selection* did would answer
 * `unchanged: true` — and "nothing changed since your last read" is precisely the claim
 * that stops a caller from looking again (8.txt §5 acceptance).
 * @param text - the mapped text block.
 * @returns 8 hex characters.
 */
export function digestOfText(text) {
  const hash = createHash('sha256');
  // Deliberately no refs: a ref names a snapshot, and every read mints a new one, so
  // folding it in here would make every repeated read look like a change.
  hash.update([
    text.target?.source ?? '',
    text.target?.ok === true ? 'ok' : 'no',
    text.focused?.summary ?? '',
    text.focused?.status ?? '',
    text.selection?.status ?? '',
    text.selection?.value ?? '',
    text.document?.status ?? '',
    text.document?.value ?? '',
    (text.selected?.items ?? []).join('›'),
  ].join('|'));
  return hash.digest('hex').slice(0, 8);
}

/**
 * Map the backend's tree reply onto the declared observation shape.
 * @param result - the backend reply.
 * @param search - whether this was a search rather than a full read.
 * @param cachedShot - `{ shot, admitted }` when the same call took a capture.
 * @returns the value `UIA_STATE_SCHEMA` describes, without `unchanged`.
 */
export function stateValue(result, search, cachedShot) {
  const window = result.window ?? {};
  const value = {
    window: {
      hwnd: Number(window.hwnd ?? 0),
      title: String(window.title ?? ''),
      process: String(window.process ?? ''),
      pid: Number(window.pid ?? 0),
    },
    nodes: (result.nodes ?? []).map((n) => ({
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
      ...(Number.isFinite(n.repeated) && Number(n.repeated) > 1 ? { repeated: Number(n.repeated) } : {}),
      ...(Number.isFinite(n.merged) && Number(n.merged) > 1 ? { merged: Number(n.merged) } : {}),
      ...(n.mergedTruncated === true ? { mergedTruncated: true } : {}),
      ...(typeof n.delta === 'string' && n.delta !== '' ? { delta: String(n.delta) } : {}),
    })),
    truncated: result.truncated === true,
    searched: search,
    mode: String(result.mode ?? 'tree'),
    digest: '',
    walked: Number(result.walked ?? 0),
    skipped: Number(result.skipped ?? 0),
    // §7.4 第 1 条: what the traversal asked for, reported rather than assumed — the
    // `patterns: false` path is supposed to fetch no pattern at all.
    cachePatterns: Number(result.cachePatterns ?? 0),
  };
  // §7.4 第 3 条: which conditions the provider filtered, rather than the client.
  if (Array.isArray(result.pushdown) && result.pushdown.length > 0) {
    value.pushdown = result.pushdown.map((one) => String(one));
  }
  // §7.4 第 2 条: the cost of the read, kept apart from its output budget.
  if (result.traversal !== null && result.traversal !== undefined && typeof result.traversal === 'object') {
    const counts = (name, fallback = 0) => {
      const value = Number(result.traversal[name]);
      return Number.isFinite(value) ? value : fallback;
    };
    value.traversal = {
      visited: counts('visited'),
      maxQueue: counts('maxQueue'),
      visitBudget: counts('visitBudget'),
      traversalTruncated: result.traversal.traversalTruncated === true,
      elapsedMs: counts('elapsedMs'),
      ...(result.traversal.providerSide === true ? { providerSide: true } : {}),
      // §7.4 第 5 条: how much retrying this read needed, so a chain of client re-creations
      // and health probes is a number in the reply rather than invisible work.
      walks: counts('walks', 1),
      walkCap: counts('walkCap'),
      healthProbes: counts('healthProbes'),
      resets: counts('resets'),
    };
  }
  // The text block is part of what this read observed, so it is part of what "unchanged"
  // is a claim about (see digestOfText): a selection that moved in a tree that did not is
  // a change, and reporting it as "unchanged" would talk the caller out of looking.
  if (result.text !== undefined && result.text !== null) value.text = textObservationValue(result.text);
  value.digest = digestOfNodes(value.nodes);
  if (value.text !== undefined) value.digest = `${value.digest}-${digestOfText(value.text)}`;
  if (Number.isFinite(result.settledMs) && Number(result.settledMs) > 0) value.settledMs = Number(result.settledMs);
  // Reported, not swallowed: a tree that came through the legacy accessibility bridge has
  // generic control types and numeric ids, and a caller that does not know that will read it as
  // "this window has no real controls".
  if (result.legacy === true) value.legacy = true;
  if (result.reinit === true) value.reinit = true;
  if (typeof result.snapshot === 'string' && result.snapshot !== '') value.snapshot = result.snapshot;
  if (Number.isFinite(result.pruned) && Number(result.pruned) > 0) value.pruned = Number(result.pruned);
  if (result.delta !== undefined && result.delta !== null) {
    value.delta = {
      base: String(result.delta.base ?? ''),
      known: result.delta.known === true,
      added: Number(result.delta.added ?? 0),
      moved: Number(result.delta.moved ?? 0),
      altered: Number(result.delta.altered ?? 0),
      removed: Number(result.delta.removed ?? 0),
      same: Number(result.delta.same ?? 0),
    };
    if (Array.isArray(result.delta.removedNodes) && result.delta.removedNodes.length > 0) {
      value.delta.removedNodes = result.delta.removedNodes.map((n) => ({
        ref: String(n.ref ?? ''),
        name: String(n.name ?? ''),
        controlType: String(n.controlType ?? 'ControlType.Unknown'),
      }));
    }
  }
  if (cachedShot !== undefined) value.shot = shotValue(cachedShot.shot, cachedShot.admitted);
  return value;
}

export function renderTextObservation(text) {
  const lines = [];
  const target = text.target ?? {};
  const at = target.ref !== undefined && target.ref !== '' ? ` [${target.ref}]` : '';
  if (target.ok !== true) {
    lines.push(`text: not read — ${target.status ?? 'no target'}${target.note !== undefined ? `: ${target.note}` : ''}`);
    return lines.join('\n');
  }
  if (text.focused !== undefined) {
    const field = text.focused;
    lines.push(field.status === 'ok'
      ? `focused${at}: ${field.summary ?? ''}${field.truncated === true ? ' …(cut at the text budget)' : ''}`
      : `focused: ${field.status}${field.note !== undefined ? ` — ${field.note}` : ''}`);
  }
  if (text.selection !== undefined) {
    const field = text.selection;
    if (field.status !== 'ok') lines.push(`selection: ${field.status}${field.note !== undefined ? ` — ${field.note}` : ''}`);
    else if ((field.value ?? '') === '') lines.push(`selection: empty — ${field.note ?? 'nothing is selected'}`);
    else lines.push(`selection${at}: ${JSON.stringify(field.value)}${field.truncated === true ? ' …(cut at the text budget)' : ''}`);
  }
  if (text.document !== undefined) {
    const field = text.document;
    if (field.status !== 'ok') lines.push(`document: ${field.status}${field.note !== undefined ? ` — ${field.note}` : ''}`);
    else lines.push(`document${at} (${(field.value ?? '').length} chars${field.truncated === true ? ', cut at the text budget' : ''}):\n${field.value ?? ''}`);
  }
  if (text.selected !== undefined) {
    const field = text.selected;
    if (field.status !== 'ok') lines.push(`selected: ${field.status}${field.note !== undefined ? ` — ${field.note}` : ''}`);
    else lines.push(`selected (${field.count ?? 0}${field.truncated === true ? '+ (only the first ones are listed)' : ''}): ${(field.items ?? []).join(' | ')}`);
  }
  const budget = text.budget ?? {};
  lines.push(`text budget: ${budget.returned_chars ?? 0}/${budget.max_chars ?? 0} chars${budget.truncated === true ? ' (truncated)' : ''}`);
  return lines.join('\n');
}

export function renderState(value, compact = true) {
  const textTail = value.text === undefined ? '' : `\n${renderTextObservation(value.text)}`;
  const where = value.window.hwnd === 0
    ? 'no window resolved'
    : `hwnd=${value.window.hwnd} "${value.window.title}" [${value.window.process}] pid=${value.window.pid}`;
  if (value.nodes.length === 0) {
    if (value.delta?.known === true) {
      return `delta against ${value.delta.base}: nothing changed (${value.delta.same} node(s) identical).\nwindow: ${where}${textTail}`;
    }
    const why = value.searched ? 'No UI Automation node matched the search.' : 'No UI Automation nodes matched.';
    return `${why}\nwindow: ${where}${textTail}`;
  }
  // A window that is present but exposes no children at all is a distinct state
  // worth naming: it is what a freshly opened app looks like for the second or two
  // its provider takes to build the tree, and it is also what an app with no
  // accessibility support looks like forever. Saying so beats handing back a
  // one-row tree that reads like a successful observation.
  if (!value.searched && value.nodes.length <= 1 && value.walked <= 1) {
    return `window: ${where}\nthe window exposed no child controls. Either it is still initialising — retry in a moment — or it is a short-lived placeholder: some apps show one window while starting and then replace it, so list windows again (computer_windows) and use the newer handle. If neither applies, the app does not implement UI Automation at all and computer_screenshot with pixel clicks is the way in.${textTail}`;
  }
  const lines = value.nodes.map((n) => {
    const type = n.controlType.replace('ControlType.', '');
    const centre = !compact && n.width > 0 ? ` centre=(${Math.round(n.x + n.width / 2)},${Math.round(n.y + n.height / 2)})` : '';
    const id = n.automationId ? ` #${n.automationId}` : '';
    const patterns = n.patterns.length > 0 ? ` [${n.patterns.join(',')}]` : '';
    const ref = n.ref ? `[${n.ref}] ` : '';
    const many = n.repeated > 1 ? ` ×${n.repeated} similar` : '';
    // A merged run is the opposite of a collapsed one: it kept the text, so the row reads
    // as one line and the marker only says how many nodes it came from.
    const from = n.merged > 1 ? ` (merged from ${n.merged}${n.mergedTruncated === true ? ', text cut' : ''})` : '';
    const geometry = compact && !ref && n.width > 0 ? ` centre=(${Math.round(n.x + n.width / 2)},${Math.round(n.y + n.height / 2)})` : '';
    return `${'  '.repeat(n.depth)}${ref}${type} "${n.name}"${id}${many}${from}${centre}${geometry}${patterns}${n.enabled ? '' : ' (disabled)'}${n.offscreen ? ' (offscreen)' : ''}`;
  });
  const head = value.delta?.known === true
    ? `delta against ${value.delta.base} — ${value.delta.added} added, ${value.delta.moved} moved, ${value.delta.altered} changed, ${value.delta.removed} removed, ${value.delta.same} unchanged. These rows are the changes, not the whole tree:`
    : value.searched ? `${value.nodes.length} matching node(s):` : `${value.nodes.length} node(s):`;
  const notes = [
    `window: ${where}`,
    value.unchanged === true ? 'unchanged: this is byte-for-byte the same tree as your previous read of this window and the same query — nothing in it moved since, so do not read it again before acting.' : '',
    value.truncated ? '(the node budget ran out; increase max_nodes, or search with filter/name/control_type to see fewer, better nodes)' : '',
    !compact ? (value.skipped > 0 ? `(${value.skipped} anonymous container node(s) omitted; pass skip_empty: false to see them)` : '') : '',
    !compact ? (value.pruned > 0 ? `(${value.pruned} row(s) of scaffolding, repeated text or low-priority content were folded away; pass prune: false to read the raw provider output)` : '') : '',
    !compact && value.cachePatterns === 0 ? '(patterns: false — the traversal asked the provider for no pattern at all, so this read was cheaper and not merely shorter)' : '',
    !compact && Array.isArray(value.pushdown) && value.pushdown.length > 0 ? `(the provider filtered on ${value.pushdown.join(' and ')} for you, so this search enumerated less of the tree than a hand-filtered one would have)` : '',
    value.traversal?.traversalTruncated === true ? `(the *traversal* budget stopped this walk after ${value.traversal.visited} node(s) — the node budget did not run out, the tree did: pass max_visited with a bigger number, read a narrower window, or use filter/name/control_type to search instead. What is here is partial.)` : '',
    !compact && Number(value.traversal?.walks ?? 1) > 1 ? `(this read needed ${value.traversal.walks} traversals of the window — the UI Automation client was re-created ${value.traversal.resets ?? 0} time(s) after ${value.traversal.healthProbes ?? 0} health probe(s), so it cost more than a plain read of the same window. The tree above is from the last traversal.)` : '',
    value.delta?.known === false ? `(the snapshot ${value.delta.base} is no longer held — it predates a worker restart or was pruned — so this is the full tree, not a delta)` : '',
    value.delta?.known === true && Array.isArray(value.delta.removedNodes) && value.delta.removedNodes.length > 0 ? `(gone since ${value.delta.base}: ${value.delta.removedNodes.map((n) => `${n.controlType.replace('ControlType.', '')} "${n.name}"`).slice(0, 6).join(', ')})` : '',
    value.nodes.some((n) => n.ref) ? '(the [s#.#] marker is that node\'s ref: pass it as `ref` to computer_ui_action to pin this exact element, and the action will tell you if the element has moved since this read)' : '',
    compact ? '(compact view: rows carry the ref, type, name and patterns. Pass compact: false for every row\'s geometry and the read\'s diagnostics.)' : '',
  ].filter((line) => line !== '');
  return `${head}\n${lines.join('\n')}\n${notes.join('\n')}${textTail}`;
}

/* -------------------------------------------------------------------------- */
/* 捕获参数：一次定义，多处引用（K48 / 方案 P2-8 的描述预算）                      */
/* -------------------------------------------------------------------------- */

/**
 * 截图参数的**短说明**，供除 `computer_screenshot` 以外的工具使用。
 *
 * 为什么要有这张表：`region` / `surface` / `provider` 这些参数在四个工具里各出现一次，长说明也就各占一份
 * 字节——21 个工具的描述加起来 47 KB，其中约 8 KB 是同一段话被抄了四遍。工具 schema 里保留**参数本身与它的
 * 约束**（类型、枚举、required、additionalProperties），只把散文换成一句指路：完整语义在
 * `computer_screenshot` 的同一参数里，也在 `computer_help` 里。读的人仍然拿得到，而每一次请求不必为四份
 * 副本付钱。
 */
export const COMPACT_CAPTURE_DESCRIPTIONS = Object.freeze({
  region: "Absolute virtual-desktop pixels; inside the window's own pixels when `window` is also given. Full semantics: computer_screenshot `region`.",
  region_space: "'screen' (default) or 'window' — the space `region` is in. See computer_screenshot.",
  window: 'Capture this window (it renders itself, so a covered window still reads). Ignores `display`; `region` then means inside that window.',
  surface: "'window' (default) or 'client'. See computer_screenshot `surface`.",
  require_window: 'With `window`: refuse instead of falling back to the screen when that window cannot render itself.',
  clip: 'With `window` + `region`: keep the part inside the window instead of refusing when it runs past the edge.',
  display: 'Display index (see computer_screenshot). Ignored when `window` is given.',
  provider: "'auto' (default), 'printwindow' or 'wgc'. See computer_screenshot `provider`.",
  detail: "Image policy: 'high' (default), 'original' or 'legacy'. See computer_screenshot.",
  format: "'jpeg' (default) or 'png'. See computer_screenshot.",
  scale: 'Downscale before encoding (default 1). See computer_screenshot.',
  settle_ms: 'With a write just before this capture: the floor on how old that write must be. See computer_screenshot.',
  stability_ms: 'How long to keep re-checking that the picture stopped changing (default 0 = off). See computer_screenshot.',
  save_path: 'Absolute path to also write the image to. See computer_screenshot.',
  captures: "'self' (default) or 'related' (also owned windows). See computer_screenshot.",
  max_captures: 'With captures:related, how many frames (default 2, max 3).',
});

/**
 * 把一张参数表里的捕获参数换成短说明（就地返回同一对象）。
 *
 * 只改 `description`：类型、枚举、required、additionalProperties 一个字都不动——schema 的约束必须在每一个
 * 工具里都成立，能共享的只是散文。
 * @param parameters - 某个工具的 parameters 对象。
 * @returns 同一个对象（便于 `parameters: compactCapture({...})` 的写法）。
 */
export function compactCapture(parameters) {
  if (parameters === null || typeof parameters !== 'object') return parameters;
  for (const [key, text] of Object.entries(COMPACT_CAPTURE_DESCRIPTIONS)) {
    const field = parameters[key];
    if (field === undefined || field === null || typeof field !== 'object') continue;
    if (field.description === text) continue;
    parameters[key] = { ...field, description: text };
  }
  return parameters;
}
