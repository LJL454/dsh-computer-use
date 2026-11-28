/** Host authentication is the root; loopback, body fields and user agents are not identities. */
import { randomBytes, generateKeyPairSync, sign, verify } from 'node:crypto';

const attestations = new WeakSet();
export const isHostAttestation = value => value !== null && typeof value === 'object' && attestations.has(value);

export function createHostAuthority({ connection, now = Date.now } = {}) {
  const requests = new WeakMap();
  const challenges = new Map();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const issuer = randomBytes(24).toString('base64url');
  const error = (code, message) => Object.assign(new Error(message), { code, status: code === 'HOST_IDENTITY_UNAVAILABLE' ? 503 : 403, delivery: 'not_sent' });
  function admit(req) {
    const host = connection?.();
    if (typeof host?.admit !== 'function' || !host.browserPeer) throw error('HOST_IDENTITY_UNAVAILABLE', 'this host has no authenticated browser Peer interface; approval and ticket issuance are unavailable');
    const result = host.admit(req);
    const peer = result?.peer;
    // API tokens can be configured with interactions=answer. Only the host-owned browser Peer
    // is admitted here; an API peer claiming owner is deliberately insufficient.
    if (!peer || peer !== host.browserPeer || peer.principal?.kind !== 'owner' || peer.interactions !== 'answer' || peer.signal?.aborted) {
      throw error('HOST_OWNER_REQUIRED', 'an authenticated live host browser owner is required');
    }
    const attestation = Object.freeze({ via: 'host-browser-peer', principal: 'owner', peerId: peer.id,
      authenticated: true, humanAttested: false, physicalPresenceVerified: false, issuer, at: now() });
    attestations.add(attestation);
    requests.set(req, { peer, attestation });
    return attestation;
  }
  function provenance(req) {
    const admitted = requests.get(req);
    if (!admitted || admitted.peer.signal?.aborted || connection?.()?.browserPeer !== admitted.peer) {
      throw error('HOST_OWNER_REQUIRED', 'the authenticated request has expired');
    }
    return admitted.attestation;
  }
  const prune = () => { for (const [key, value] of challenges) if (value.expiresAt <= now()) challenges.delete(key); };
  function challenge(req, binding) {
    const identity = provenance(req);
    prune();
    if (challenges.size >= 128) throw error('APPROVAL_CHALLENGE_LIMIT', 'too many pending approval reviews');
    const nonce = randomBytes(24).toString('base64url');
    const expiresAt = now() + 60_000;
    challenges.set(nonce, { binding: JSON.stringify(binding), peerId: identity.peerId, expiresAt });
    return { nonce, expiresAt, binding };
  }
  function decide(req, nonce, binding) {
    const identity = provenance(req);
    const record = challenges.get(String(nonce));
    if (!record || record.expiresAt <= now() || record.peerId !== identity.peerId || record.binding !== JSON.stringify(binding)) {
      throw error('APPROVAL_REVIEW_REQUIRED', 'review this exact live action in the authenticated host panel before approving');
    }
    challenges.delete(String(nonce)); // synchronous single consumption, before issuance
    const payload = Buffer.from(JSON.stringify({ v: 1, issuer, peerId: identity.peerId,
      source: 'authenticated-owner-request', physicalPresenceVerified: false, at: now(), ...binding }));
    return Object.freeze({ payload: payload.toString('base64url'), signature: sign(null, payload, privateKey).toString('base64url') });
  }
  function verifyReceipt(receipt, binding) {
    try {
      const payload = Buffer.from(receipt.payload, 'base64url');
      if (!verify(null, payload, publicKey, Buffer.from(receipt.signature, 'base64url'))) return false;
      const value = JSON.parse(payload);
      return value.issuer === issuer && Object.entries(binding).every(([key, expected]) => JSON.stringify(value[key]) === JSON.stringify(expected));
    } catch { return false; }
  }
  return { admit, provenance, challenge, decide, verifyReceipt,
    describe: () => ({ available: typeof connection?.()?.admit === 'function', source: 'host-browser-peer',
      requiresBrowserOwner: true, acceptsApiPeer: false, acceptsApprovalBypass: false,
      physicalPresenceVerified: false, receiptAlgorithm: 'Ed25519', issuer,
      publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(), pendingReviews: challenges.size }) };
}
