/**
 * 来宾通道的**帧层** —— 契约 `outputs/guest-execution-contract-20261120.md` 第 1 节。
 *
 * 这一层不做 IO，也不认识"谁在说话"：它只把字节块切成帧、把帧解成对象、把对象编回一行。
 * 单独一层是有理由的——这条链上最贵的三个错误都发生在这里，而且都能在没有进程的机器上被证穿：
 *
 *   · **半个帧被当成帧。** 管道按块到达，一个 500 字节的帧可能在 200 字节处结束一次 `data`。
 *     半个帧交出去比丢帧更坏：调用方会拿着一个缺字段的对象去做判断。所以 `push` 只交**完整**行，
 *     尾巴留在 `rest` 等下一块。
 *   · **超长帧吃掉缓冲区。** 对方发一条永远不换行的流时，缓冲区会一直长。所以超过
 *     `maxFrameBytes` 的那一行整行丢掉、记进 `dropped`，并**跳过它的残尾直到下一个换行**——
 *     残尾要是被当成下一帧的开头，就等于凭空造了一条帧出来。
 *   · **坏字节变成异常。** `decodeFrame` 不抛：对方的字节有问题和本机崩了是两件事，前者要一个码，
 *     后者要一次修复。把前者写成 throw，等于让一条噪声行杀掉整条通道。
 *   · **块边界可以切在一个字符中间。** Windows 管道按 64 KiB 切，中文字段很容易被切开；读取器用一个
 *     `{stream:true}` 的持续解码器，把不足一个字符的残字节留在解码器里等下一块，而不是各自变成
 *     U+FFFD 把整帧 JSON 变成"坏 JSON"。
 *
 * **字段受控**（契约第 1 节"payload 字段受控"）：每种 kind 有固定字段集合，多一个字段就是两侧对
 * 同一帧理解不同。这与 `protocol-mux.mjs` 对并发参数的处理是同一个判断——未知参数当成"没看见"，
 * 等于替对方猜语义，而猜错的代价是拿错误的参数去做真实输入。
 *
 * `maxFrameBytes` 按 JS 字符串长度（UTF-16 码元）度量，与 `protocol-mux.mjs` 里那条 1 MiB 行上限
 * 同口径；这是**宽松**的度量（非 ASCII 帧的字节数更大），够用，且不依赖 Buffer。
 */

/** 本层说的协议版本。对不上就是 `GUEST_PROTOCOL_MISMATCH`，**不**尝试兼容。 */
export const GUEST_PROTOCOL_VERSION = 1;

/** 七种帧（契约第 1 节）。表外的 kind 一律拒绝。 */
export const GUEST_FRAME_KINDS = Object.freeze(['hello', 'hello-ack', 'request', 'reply', 'error', 'cancel', 'bye']);

/** `id` 必填的帧：没有 id 的回执，只能被"挂到随便哪条在途请求上"。 */
export const GUEST_FRAME_ID_REQUIRED = Object.freeze(['request', 'reply', 'error', 'cancel']);

/** 每种 kind 允许的字段（`kind` 本身除外）。出现在表外的字段 → `GUEST_FRAME_BAD_PAYLOAD`。 */
export const GUEST_FRAME_FIELDS = Object.freeze({
  // 来宾启动即发：会话、pid、协议版本，以及它自己愿意报的构建/完整性/桌面名。
  hello: Object.freeze(['id', 'protocolVersion', 'pid', 'sessionId', 'build', 'integrity', 'desktopName', 'elevated', 'createdAt', 'imagePath']),
  // 宿主校验通过后的确认：把"我认的是哪个会话"写回去，免得两侧各记一个。
  'hello-ack': Object.freeze(['id', 'protocolVersion', 'sessionId', 'hostSessionId']),
  request: Object.freeze(['id', 'method', 'params']),
  // `ok` 是来宾侧习惯带的成功位（`{"ok":true,"result":…}`）：允许但不作为判据——失败走 `error` 帧。
  // 端到端测试（guest-integration-test.mjs）发现两边形状不一致时，以"能对上真字节"为准。
  reply: Object.freeze(['id', 'ok', 'result']),
  // `detail` 放结构化补充（例如 capture 被拒时的 `{bytes, maxBytes, suggestedQuality}`）：把它塞进
  // `reason` 只能让宿主再解析一次自然语言，而这类数字正是它要拿去做决定的依据。
  error: Object.freeze(['id', 'ok', 'code', 'reason', 'detail']),
  cancel: Object.freeze(['id', 'reason']),
  bye: Object.freeze(['id', 'reason']),
});

/** 一条帧的默认上限（1 MiB，与 `protocol-mux.mjs` 的行上限同口径）。 */
export const GUEST_MAX_FRAME_BYTES = 1 << 20;

/**
 * 本模块与桥接层一共会给出的码。**全部** `GUEST_` 前缀，没有例外。
 *
 * 契约第 1、2 节点名的码照抄（`GUEST_READY`…`GUEST_REMOTE_ERROR`）；另外几个是契约没写、
 * 但实现里必须有人负责的结局，用同一前缀列在这里，回报里逐条交给 lead：
 *
 *   · `GUEST_FRAME_*` / `GUEST_PROTOCOL_OK` — 帧层的结局（第 1 节只说了"返回码"，没点名）。
 *   · `GUEST_BAD_REQUEST` — **本端**拒绝发出（没有 method、帧编不出来、把整批塞成一步）。
 *     它永远 `actionSent:false`，所以调用方可以安全重试。
 *   · `GUEST_BUSY` — 单连接排队已满，或连接数到上限；同样一帧都没发。
 *   · `GUEST_CANCEL_SENT` / `GUEST_RELEASED` — `cancel()` 与 `release()` 的成功码
 *     （契约第 2 节对这两个方法只写了 `{ ok, code }`，没点名）。
 */
export const GUEST_CODES = Object.freeze([
  // 帧层
  'GUEST_FRAME_OK',
  'GUEST_FRAME_TOO_LARGE',
  'GUEST_FRAME_BAD_JSON',
  'GUEST_FRAME_NOT_OBJECT',
  'GUEST_FRAME_UNKNOWN_KIND',
  'GUEST_FRAME_BAD_ID',
  'GUEST_FRAME_BAD_PAYLOAD',
  'GUEST_FRAME_UNENCODABLE',
  'GUEST_PROTOCOL_OK',
  'GUEST_PROTOCOL_MISMATCH',
  // 握手（契约第 2 节 connect）
  'GUEST_READY',
  'GUEST_NOT_GUEST_SESSION',
  'GUEST_HANDSHAKE_TIMEOUT',
  'GUEST_IDENTITY_MISMATCH',
  'GUEST_SPAWN_FAILED',
  // 请求（契约第 2 节 request）
  'GUEST_OK',
  'GUEST_TIMEOUT',
  'GUEST_CANCELLED',
  'GUEST_DISCONNECTED',
  'GUEST_REMOTE_ERROR',
  // 本端拒绝与两个成功码（见上面注释）
  'GUEST_BAD_REQUEST',
  'GUEST_BUSY',
  'GUEST_CANCEL_SENT',
  'GUEST_RELEASED',
]);

const TEXT = (value) => (value === null || value === undefined ? '' : String(value));

/** 造一个带稳定码的 Error：编码器只在这一种情况下抛（契约只要求解码不抛）。 */
function codedError(code, reason) {
  const error = new Error(reason);
  error.code = code;
  error.reason = reason;
  return error;
}

/** 统一的坏帧回执。`frame`/`kind` 一并回，调用方不必再解一次。 */
function reject(code, reason, extra = {}) {
  return { ok: false, code, reason, kind: '', frame: null, ...extra };
}

/**
 * 把一块字节/文本读成字符串。`Uint8Array`（管道的真实形态）按 UTF-8 解码，
 * 其它非字符串输入一律当成空块——协议层不替对方修字节。
 */
function toText(chunk) {
  if (typeof chunk === 'string') return chunk;
  if (chunk instanceof Uint8Array) {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(chunk);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * 规范化 id。字符串照收；整数字面量转成字符串（两侧都按字符串比，`7` 与 `'7'` 是同一条请求）。
 * 其余一律 null，交给调用方报 `GUEST_FRAME_BAD_ID`。
 */
function idOf(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return String(value);
  return null;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInt = (value) => Number.isInteger(value) && value > 0;
const isSessionInt = (value) => Number.isInteger(value) && value >= 0;

/** 每种 kind 的字段类型检查。返回 null 表示通过，否则返回 `{ code, reason }`。 */
const FIELD_CHECKS = {
  hello(frame) {
    if (!isPositiveInt(frame.protocolVersion)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: `hello.protocolVersion 必须是正整数（收到 ${JSON.stringify(frame.protocolVersion)}）` };
    if (!isPositiveInt(frame.pid)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: `hello.pid 必须是正整数（收到 ${JSON.stringify(frame.pid)}）` };
    if (!isSessionInt(frame.sessionId)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: `hello.sessionId 必须是整数（收到 ${JSON.stringify(frame.sessionId)}）：没有会话 id 就无法证明这是来宾` };
    if (frame.elevated !== undefined && typeof frame.elevated !== 'boolean') return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'hello.elevated 只能是布尔' };
    for (const key of ['build', 'integrity', 'desktopName', 'createdAt', 'imagePath']) {
      if (frame[key] !== undefined && typeof frame[key] !== 'string') return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: `hello.${key} 只能是字符串` };
    }
    return null;
  },
  'hello-ack'(frame) {
    if (!isPositiveInt(frame.protocolVersion)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'hello-ack.protocolVersion 必须是正整数' };
    if (!isSessionInt(frame.sessionId)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'hello-ack.sessionId 必须是整数' };
    if (!isSessionInt(frame.hostSessionId)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'hello-ack.hostSessionId 必须是整数' };
    return null;
  },
  request(frame) {
    if (typeof frame.method !== 'string' || frame.method.trim() === '') return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'request.method 必须是非空字符串：没有方法名的请求，来宾只能猜' };
    if (frame.params !== undefined && !isPlainObject(frame.params)) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'request.params 必须是对象（不是数组、不是标量）' };
    return null;
  },
  reply(frame) {
    // result 是调用方的业务载荷，本层不认识它的形状，只要求它不是"半个对象"以外的东西。
    return null;
  },
  error(frame) {
    if (frame.code !== undefined && (typeof frame.code !== 'string' || frame.code.trim() === '')) return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'error.code 只能是非空字符串' };
    if (frame.reason !== undefined && typeof frame.reason !== 'string') return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'error.reason 只能是字符串' };
    return null;
  },
  cancel(frame) {
    if (frame.reason !== undefined && typeof frame.reason !== 'string') return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'cancel.reason 只能是字符串' };
    return null;
  },
  bye(frame) {
    if (frame.reason !== undefined && typeof frame.reason !== 'string') return { code: 'GUEST_FRAME_BAD_PAYLOAD', reason: 'bye.reason 只能是字符串' };
    return null;
  },
};

/**
 * 一帧是否合法：kind 已知、id 与 kind 匹配、字段受控、字段类型对。
 *
 * @param frame - 已经解出来的对象。
 * @returns `{ ok, code, reason, kind, frame }`；`ok:true` 时 `frame` 是**规范化后**的那一帧
 *   （`id` 统一成字符串，缺省的 `id` 补成空串），调用方只该用这一份。
 */
export function validateFrame(frame) {
  if (!isPlainObject(frame)) return reject('GUEST_FRAME_NOT_OBJECT', '帧必须是 JSON 对象（数组、标量、null 都不行）');
  const kind = typeof frame.kind === 'string' ? frame.kind : '';
  if (!GUEST_FRAME_KINDS.includes(kind)) {
    return reject('GUEST_FRAME_UNKNOWN_KIND', `不认识的 kind「${TEXT(frame.kind)}」：本层只懂 ${GUEST_FRAME_KINDS.join(' / ')}`);
  }
  const allowed = GUEST_FRAME_FIELDS[kind];
  // `v` 是**帧级**版本标记：两端都可以带，带了就必须等于本层版本。它是唯一被允许的公共字段——
  // 其余未知字段仍然按"不认识就拒绝"处理（未知字段当成没看见，等于替对方猜语义）。
  if (frame.v !== undefined && frame.v !== null && Number(frame.v) !== GUEST_PROTOCOL_VERSION) {
    return reject('GUEST_FRAME_BAD_PAYLOAD', `${kind} 帧的 v=${String(frame.v)} 与本层版本 ${GUEST_PROTOCOL_VERSION} 不符：不尝试兼容`, { kind, v: frame.v });
  }
  const extra = Object.keys(frame).filter((key) => key !== 'kind' && key !== 'v' && !allowed.includes(key));
  if (extra.length > 0) {
    return reject('GUEST_FRAME_BAD_PAYLOAD', `${kind} 帧里出现本层不认识的字段 ${extra.join(', ')}：未知字段当成没看见，等于替对方猜语义`, { kind });
  }
  // `hello` / `hello-ack` / `bye` 可以不写 id（契约："hello 的 id 可为空"），缺省补成空串；
  // 写了就必须是可比较的值——显式 `null` 也算写坏了，不是"没写"。
  let normalizedId = '';
  if (frame.id !== undefined) {
    normalizedId = idOf(frame.id);
    if (normalizedId === null) {
      return reject('GUEST_FRAME_BAD_ID', `${kind} 帧的 id 只能是字符串或非负整数（收到 ${JSON.stringify(frame.id)}）`, { kind });
    }
  }
  if (normalizedId === '' && GUEST_FRAME_ID_REQUIRED.includes(kind)) {
    return reject('GUEST_FRAME_BAD_ID', `${kind} 帧必须带非空 id：没有 id 的回执只能被挂到随便哪条在途请求上`, { kind });
  }
  const problem = FIELD_CHECKS[kind](frame);
  if (problem !== null) return reject(problem.code, problem.reason, { kind });
  return { ok: true, code: 'GUEST_FRAME_OK', reason: '', kind, frame: { ...frame, id: normalizedId } };
}

/**
 * 解一帧成对象。坏 JSON / 坏 kind / 超长 → `{ ok:false, code, reason }`，**不抛**。
 *
 * @param line - 一行的字节块（`Uint8Array`）或字符串；首尾空白（含 `\r\n`）先去掉。
 * @param options.maxFrameBytes - 单行上限，默认 1 MiB。
 * @returns `{ ok, code, reason, kind, frame }`。
 */
export function decodeFrame(line, { maxFrameBytes = GUEST_MAX_FRAME_BYTES } = {}) {
  const cap = Number.isFinite(Number(maxFrameBytes)) && Number(maxFrameBytes) > 0 ? Math.floor(Number(maxFrameBytes)) : GUEST_MAX_FRAME_BYTES;
  const text = toText(line).trim();
  if (text === '') return reject('GUEST_FRAME_BAD_JSON', '空行不是帧');
  if (text.length > cap) return reject('GUEST_FRAME_TOO_LARGE', `一行 ${text.length} 个码元超过上限 ${cap}：这不是本协议的帧`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return reject('GUEST_FRAME_BAD_JSON', `不是 JSON：${TEXT(error?.message ?? error)}`);
  }
  return validateFrame(parsed);
}

/**
 * 编码一帧（一行 NDJSON，无内嵌换行）。
 *
 * 契约只要求解码器不抛，所以编码器**可以**抛——但它只在"这一帧根本不该被发出去"时抛，
 * 并且带一个 `code`：把一帧编坏的半成品写进管道，比当场拒绝危险得多。
 *
 * 单行的保证：`JSON.stringify` 会把字段里的 `\n`/`\r` 转义；本层再去掉 `U+2028`/`U+2029`
 * ——它们在 JSON 里合法，但在"按行切"的世界里是定时炸弹。最后再核一遍序列化结果里没有裸换行。
 *
 * @returns 含结尾 `'\n'` 的字符串。
 * @throws `code` 为 `GUEST_FRAME_*` 的 Error。
 */
export function encodeFrame(frame) {
  const checked = validateFrame(frame);
  if (checked.ok !== true) throw codedError(checked.code, checked.reason);
  let line;
  try {
    line = JSON.stringify(checked.frame);
  } catch (error) {
    // 循环引用、BigInt、带 toJSON 抛错的值都到这里：编不出来就是编不出来。
    throw codedError('GUEST_FRAME_UNENCODABLE', `这一帧序列化不了：${TEXT(error?.message ?? error)}`);
  }
  if (typeof line !== 'string') throw codedError('GUEST_FRAME_UNENCODABLE', '序列化结果不是字符串');
  const single = line.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  if (single.includes('\n') || single.includes('\r')) {
    throw codedError('GUEST_FRAME_UNENCODABLE', '序列化结果里出现裸换行：一行一帧的约定不能靠运气');
  }
  return `${single}\n`;
}

/**
 * 从字节块切出完整帧。
 *
 * @param options.maxFrameBytes - 单行上限（UTF-16 码元），默认 1 MiB。
 * @returns `{ push(chunk), reset(), stats() }`：
 *   `push` → `{ frames, rest, dropped }`，`rest` 是还没等到换行的半行；
 *   `dropped` 里每项是 `{ code, reason, bytes }`——超长行、坏 JSON、坏 kind 都在里面，
 *   **不抛**，因为一条噪声行不该杀掉整条通道。
 */
export function createFrameReader({ maxFrameBytes = GUEST_MAX_FRAME_BYTES } = {}) {
  const cap = Number.isFinite(Number(maxFrameBytes)) && Number(maxFrameBytes) > 0 ? Math.floor(Number(maxFrameBytes)) : GUEST_MAX_FRAME_BYTES;
  /** 还没等到换行的半行。**只**在这里存在，绝不外泄成帧。 */
  let buffer = '';
  /** 正在丢一条超长帧的残尾：这一段里的字节直到下一个换行为止都不参与切帧。 */
  let skipping = false;
  const counters = { chunks: 0, frames: 0, dropped: 0, droppedBytes: 0, blank: 0 };
  /**
   * 一个**持续**的解码器：管道的块边界可以切在一个多字节字符中间（Windows 管道按 64 KiB 切，
   * 中文字段很容易被切开）。`{stream:true}` 把不足一个字符的残字节留在解码器里等下一块，
   * 否则每个半字符都会变成一个 U+FFFD，整帧 JSON 就此变成"坏 JSON"。
   */
  let decoder = new TextDecoder('utf-8', { fatal: false });
  const readChunk = (chunk) => {
    if (typeof chunk === 'string') return chunk;
    if (chunk instanceof Uint8Array) return decoder.decode(chunk, { stream: true });
    return '';
  };

  function drop(dropped, code, reason, bytes) {
    counters.dropped += 1;
    counters.droppedBytes += bytes;
    dropped.push({ code, reason, bytes });
  }

  return {
    push(chunk) {
      counters.chunks += 1;
      const text = readChunk(chunk);
      const frames = [];
      const dropped = [];
      let cursor = 0;
      while (cursor < text.length) {
        const newline = text.indexOf('\n', cursor);
        if (newline === -1) {
          const tail = text.slice(cursor);
          cursor = text.length;
          if (skipping) {
            counters.droppedBytes += tail.length;
            break;
          }
          buffer += tail;
          if (buffer.length > cap) {
            // 一条永远不换行的超长流：整行丢掉，并进入"丢残尾"状态，免得残尾拼成下一帧。
            drop(dropped, 'GUEST_FRAME_TOO_LARGE', `一条超过 ${cap} 个码元且还没换行的帧：整行丢弃`, buffer.length);
            buffer = '';
            skipping = true;
          }
          break;
        }
        const piece = text.slice(cursor, newline);
        cursor = newline + 1;
        if (skipping) {
          // 这是被丢掉那条超长帧的尾巴：不算帧，也不算新帧的开头。
          skipping = false;
          counters.droppedBytes += piece.length;
          continue;
        }
        const line = buffer + piece;
        buffer = '';
        if (line.trim() === '') {
          counters.blank += 1;
          continue;
        }
        if (line.length > cap) {
          drop(dropped, 'GUEST_FRAME_TOO_LARGE', `一行 ${line.length} 个码元超过上限 ${cap}：整行丢弃`, line.length);
          continue;
        }
        const decoded = decodeFrame(line, { maxFrameBytes: cap });
        if (decoded.ok !== true) {
          drop(dropped, decoded.code, decoded.reason, line.length);
          continue;
        }
        counters.frames += 1;
        frames.push(decoded.frame);
      }
      return { frames, rest: buffer, dropped };
    },
    /** 丢掉半行与"丢残尾"状态。累计计数保留（那是这条通道的历史，不该被一次清理改写）。 */
    reset() {
      buffer = '';
      skipping = false;
      // 解码器的残字节也一起丢掉：那属于上一条已经作废的流。
      decoder = new TextDecoder('utf-8', { fatal: false });
      decoder.decode();
      return { rest: '', skipping: false };
    },
    /** 这条通道读了多少、丢了多少，以及现在还压着多少字节。诊断用。 */
    stats() {
      return { ...counters, restBytes: buffer.length, skipping };
    },
  };
}

/**
 * 对方报的协议版本能不能用。**不尝试兼容**：版本不同就是不同，没有"按低版本将就"这一档。
 *
 * @returns `{ ok, code, reason }`。
 */
export function compareProtocolVersion(announced) {
  if (!Number.isInteger(announced) || announced <= 0) {
    return { ok: false, code: 'GUEST_PROTOCOL_MISMATCH', reason: `对方没有报出可读的协议版本（收到 ${JSON.stringify(announced)}）：版本不明时不接收任务` };
  }
  if (announced !== GUEST_PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'GUEST_PROTOCOL_MISMATCH',
      reason: `对端说 protocolVersion ${announced}，本机只有 ${GUEST_PROTOCOL_VERSION}：不尝试兼容，也不猜哪个字段是新是旧`,
    };
  }
  return { ok: true, code: 'GUEST_PROTOCOL_OK', reason: `两侧都是 protocol ${GUEST_PROTOCOL_VERSION}` };
}
