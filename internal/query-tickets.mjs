import { isHostAttestation } from './host-authority.mjs';
/**
 * 证据查询的“所有者票据”（复核第 2 条：`sessionKey` 是筛选条件，不是身份认证）.
 *
 * 这个模块解决的是一个**具体**的问题，不是全部同类问题：
 *
 *   * `/computer-use/trace` 与 `/computer-use/deliverables` 过去只按 `?sessionKey=` 取数据。会话 id 不是秘密
 *     （它出现在每一次工具调用与每一份回执里），所以本机任何进程都能拿别人的 id 读别人的证据；
 *   * 路由没有身份可言：宿主的 web server 把 `(req, res)` 直接交给插件，不带任何 peer / principal
 *     （`dsh-host-webserver` 的 register 只有 handler），所以插件**无法**证明“这是那个会话的人类”。
 *
 * 因此这里给的是能力票据，而不是认证：票据在**开启电脑操作**这个动作里签发（那是用户已经做过的、有记录的一步），
 * 只交给那一次 HTTP 应答，绑定会话与用途，带 TTL / 使用次数，会话被撤销时一并作废。读证据要么持票，要么什么都
 * 拿不到。**这不等于“可信人类批准”**——签发通道仍然是本机 HTTP，这一点在文档里写明，不在这里假装。
 *
 * 票据本身是不可预测的随机串；服务端只保存它的 SHA-256，所以即使有人读到进程内存里的一张表，也拿不到可用票据。
 */
import { createHash, randomBytes } from 'node:crypto';

/**
 * 证据类别。票据按用途绑定，`trace` 的票据读不了交付列表。
 *
 * A4/A5 追加两项，理由各自独立：
 *   * `content` —— 打开一份原存档（把字节交给页面）；
 *   * `presentation` —— 上报"请求/传输/渲染可见"三个阶段。
 * 两者都必须**先**进这张表再上路由：前端随便传一个新 purpose 就能用，等于没有绑定。
 */
export const EVIDENCE_PURPOSES = Object.freeze(['trace', 'deliverables', 'content', 'presentation']);

/** 拒绝码：每一条都能被界面翻译成“下一步该做什么”。 */
export const TICKET_CODES = Object.freeze({
  REQUIRED: 'EVIDENCE_TICKET_REQUIRED',
  UNKNOWN: 'EVIDENCE_TICKET_UNKNOWN',
  EXPIRED: 'EVIDENCE_TICKET_EXPIRED',
  SESSION: 'EVIDENCE_TICKET_SESSION_MISMATCH',
  PURPOSE: 'EVIDENCE_TICKET_PURPOSE_MISMATCH',
  EXHAUSTED: 'EVIDENCE_TICKET_EXHAUSTED',
});

const text = (value) => (value === undefined || value === null ? '' : String(value));

/**
 * 票据来源的规范化（复核第 2 条）：只留"从哪来"，不留任何身份。
 *
 * `humanAttested` 永远是 `false`——宿主没有请求身份接口，插件**无法**证明这是人类批准。写成 `false` 而不是
 * 省略，是为了让读到它的人不会把它当成默认值"大概是人"。
 */
export function normaliseProvenance(provenance) {
  const record = provenance !== null && typeof provenance === 'object' ? provenance : {};
  if (isHostAttestation(provenance)) return Object.freeze({ ...provenance });
  const address = text(record.remoteAddress);
  return Object.freeze({
    via: text(record.via) || 'loopback-http',
    remoteAddress: address === '' ? null : address,
    userAgent: text(record.userAgent) === '' ? null : text(record.userAgent).slice(0, 120),
    humanAttested: false,
  });
}

/**
 * @param options.ttlMs - 票据寿命（默认 30 分钟）。一个打开的会话不会每几秒重新开启一次开关。
 * @param options.maxUses - 一张票据最多读几次（默认 200）：轮询一个面板不会把它烧光，泄漏也不会永久有效。
 * @param options.maxTickets - 同时存在的票据上限（默认 256），超出时淘汰最旧的——有界是必须的。
 * @param options.now - 可注入时钟（测试）。
 * @param options.random - 可注入随机源（测试）；返回 Buffer。
 */
export function createQueryTickets({
  ttlMs = 30 * 60_000,
  maxUses = 200,
  maxTickets = 256,
  now = () => Date.now(),
  random = () => randomBytes(24),
} = {}) {
  /** sha256(ticket) → record。只存哈希：表被读到也换不回票据。 */
  const records = new Map();
  const counters = { minted: 0, redeemed: 0, refused: 0, expired: 0, revoked: 0, exhausted: 0, evicted: 0 };
  /** 最近一次签发的来源。`describe()` 用它回答"这些票是谁要的"。 */
  let lastProvenance = null;

  const digest = (ticket) => createHash('sha256').update(String(ticket)).digest('hex');

  const drop = (key) => {
    if (records.delete(key)) counters.expired += 0;
  };

  const prune = (at) => {
    for (const [key, record] of records) {
      if (record.expiresAt > at) continue;
      records.delete(key);
      counters.expired += 1;
    }
  };

  const evict = () => {
    while (records.size > Math.max(1, maxTickets)) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
      counters.evicted += 1;
    }
  };

  return {
    /**
     * Mint one ticket for a session.
     *
     * @param input.sessionId - the conversation the ticket speaks for (required).
     * @param input.purposes - which evidence it may read (default: all of them).
     * @returns `{ ok, ticket, expiresAt, purposes }`; `ok:false` only when there is no session to bind to.
     */
    mint({ sessionId, purposes = EVIDENCE_PURPOSES, provenance = null, at = now() } = {}) {
      const session = text(sessionId);
      if (session === '') return { ok: false, code: 'EVIDENCE_SESSION_REQUIRED', reason: 'a ticket must name the conversation it speaks for' };
      const allowed = (Array.isArray(purposes) ? purposes : []).filter((one) => EVIDENCE_PURPOSES.includes(one));
      if (allowed.length === 0) return { ok: false, code: 'EVIDENCE_PURPOSE_REQUIRED', reason: `a ticket must name at least one of ${EVIDENCE_PURPOSES.join(', ')}` };
      const ticket = `cu1.${random().toString('base64url')}`;
      const expiresAt = at + Math.max(1_000, Number(ttlMs) || 0);
      records.set(digest(ticket), {
        sessionId: session,
        purposes: new Set(allowed),
        expiresAt,
        remaining: Math.max(1, Math.floor(Number(maxUses) || 1)),
        mintedAt: at,
        // 复核第 2 条：票据证明"请求来自这台机器"，**不**证明"某个人类批准了"。把这件事记在票据上，
        // 而不是让它靠读者猜——否则一张 curl 拿到的票会被当成批准。
        provenance: normaliseProvenance(provenance),
      });
      counters.minted += 1;
      lastProvenance = normaliseProvenance(provenance);
      prune(at);
      evict();
      return { ok: true, ticket, expiresAt, purposes: [...allowed] };
    },

    /**
     * Check a ticket against the request it is being used for.
     *
     * Order matters: unknown before expired (a forged string is not "old"), session before purpose (a valid
     * ticket for another conversation is the more serious answer), and use count last.
     * @returns `{ ok: true, remaining }` or `{ ok: false, code, reason }`.
     */
    redeem({ ticket, sessionId, purpose, at = now() } = {}) {
      const presented = text(ticket);
      if (presented === '') {
        counters.refused += 1;
        return { ok: false, code: TICKET_CODES.REQUIRED, reason: `this route answers only with an owner ticket: pass it as ?ticket= or the x-computer-use-ticket header. A sessionKey alone names a conversation, it does not prove you are in it` };
      }
      const key = digest(presented);
      const record = records.get(key);
      if (record === undefined) {
        counters.refused += 1;
        return { ok: false, code: TICKET_CODES.UNKNOWN, reason: 'this ticket was never issued here, or it has already been spent beyond its limit' };
      }
      if (record.expiresAt <= at) {
        records.delete(key);
        counters.expired += 1;
        counters.refused += 1;
        return { ok: false, code: TICKET_CODES.EXPIRED, reason: `the ticket expired at ${new Date(record.expiresAt).toISOString()}; turn the capability off and on again to get a new one` };
      }
      const asked = text(sessionId);
      if (asked !== '' && asked !== record.sessionId) {
        counters.refused += 1;
        return { ok: false, code: TICKET_CODES.SESSION, reason: 'the ticket belongs to a different conversation; evidence is not cross-session readable even with a valid ticket' };
      }
      const want = text(purpose);
      if (want !== '' && !record.purposes.has(want)) {
        counters.refused += 1;
        return { ok: false, code: TICKET_CODES.PURPOSE, reason: `the ticket was issued for ${[...record.purposes].join('/')}, not ${want}` };
      }
      if (record.remaining <= 0) {
        counters.exhausted += 1;
        counters.refused += 1;
        records.delete(key);
        return { ok: false, code: TICKET_CODES.EXHAUSTED, reason: 'the ticket has been used as often as it may be; turn the capability off and on again to get a new one' };
      }
      record.remaining -= 1;
      counters.redeemed += 1;
      return { ok: true, remaining: record.remaining };
    },

    /**
     * Look at a ticket **without spending a use of it** (A4: 续期).
     *
     * The renewal path must know whether the caller already holds a valid ticket, and the only
     * alternative — redeeming it to find out — would burn a use every time a panel refreshes.
     * @returns `{ok:true, remaining, expiresAt, purposes}` or `{ok:false, code, reason}`.
     */
    probe({ ticket, sessionId, at = now() } = {}) {
      const presented = text(ticket);
      if (presented === '') return { ok: false, code: TICKET_CODES.REQUIRED, reason: 'no ticket was presented' };
      const record = records.get(digest(presented));
      if (record === undefined) return { ok: false, code: TICKET_CODES.UNKNOWN, reason: 'this ticket was never issued here, or it has already been spent beyond its limit' };
      if (record.expiresAt <= at) { records.delete(digest(presented)); counters.expired += 1; return { ok: false, code: TICKET_CODES.EXPIRED, reason: 'the ticket expired' }; }
      const asked = text(sessionId);
      if (asked !== '' && asked !== record.sessionId) return { ok: false, code: TICKET_CODES.SESSION, reason: 'the ticket belongs to a different conversation' };
      if (record.remaining <= 0) return { ok: false, code: TICKET_CODES.EXHAUSTED, reason: 'the ticket has no uses left' };
      return { ok: true, code: 'OK', remaining: record.remaining, expiresAt: record.expiresAt, purposes: [...record.purposes] };
    },

    /** A revoked session's tickets die with it — the grant and the evidence go together. */
    revokeSession(sessionId) {
      const session = text(sessionId);
      if (session === '') return 0;
      let removed = 0;
      for (const [key, record] of records) {
        if (record.sessionId !== session) continue;
        records.delete(key);
        removed += 1;
      }
      counters.revoked += removed;
      return removed;
    },

    /** Counters for `/status`. No ticket values, no session ids. */
    describe(at = now()) {
      prune(at);
      return {
        live: records.size,
        ttlMs: Math.max(1_000, Number(ttlMs) || 0),
        maxUses: Math.max(1, Math.floor(Number(maxUses) || 1)),
        purposes: [...EVIDENCE_PURPOSES],
        counters: { ...counters },
        // 复核第 2 条：把"这张票证明了什么、没证明什么"写进状态，而不是留给读者猜。
        attestation: {
          via: lastProvenance === null ? null : lastProvenance.via,
          authenticatedOwner: lastProvenance?.authenticated === true,
          principal: lastProvenance?.principal ?? null,
          physicalPresenceVerified: false,
          humanAttested: false,
          loopbackOnly: true,
          lastRemoteAddress: lastProvenance === null ? null : lastProvenance.remoteAddress,
          lastUserAgent: lastProvenance === null ? null : lastProvenance.userAgent,
          note: 'host-browser-peer means authenticated owner issuance; evidence read tickets do not approve write actions or prove physical human presence',
        },
      };
    },

    clear() {
      records.clear();
    },
  };
}
