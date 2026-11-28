/**
 * Detail artifacts for receipts (方案 P1-9 第 4 步).
 *
 * When a receipt line is too long to keep inline, the honest thing is not to shorten it into
 * something that reads like the whole line — it is to put the line somewhere the caller can
 * actually read it, and say where. That is this store: small NDJSON files on disk, addressed by an
 * id the caller is given, expiring on their own.
 *
 * Rules, each because a session owns its own data:
 *
 *   * **The id is the capability.** It is random and unguessable; the route serves by id only,
 *     never by path, so a traversal has nothing to aim at.
 *   * **A session cannot read another session's artifact.** The index records the owner and the
 *     read path checks it; an id from another conversation is refused, not served.
 *   * **Bounded in both directions.** Files have a TTL and the store has a byte/entry ceiling; a
 *     full store refuses (`ARTIFACT_STORE_FULL`) rather than deleting someone else's evidence.
 *   * **A damaged index is not fatal.** It is rebuilt from what is readable; the worst case is
 *     losing the record of a file that will expire anyway.
 */

import { randomBytes, createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile, appendFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
// 方案 P1-1：明细的读回也必须有界。20 MB 的回执明细整份读回，和整份发出去是同一个错误。
import { summarizeFile, readByteRange } from './text-summary.mjs';
import { open as openFile } from 'node:fs/promises';

/** How many artifacts are kept, and how many bytes they may take together. */
const DEFAULT_MAX_ENTRIES = 48;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** Artifacts are working material, not evidence: a day is plenty. */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export class ArtifactError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
  }
}

/**
 * Build one artifact store.
 *
 * @param options.root - the directory artifacts live in.
 * @param options.maxEntries / options.maxBytes / options.ttlMs - the bounds.
 * @param options.now - injectable clock (tests).
 */
// Zero-based non-empty NDJSON records, addressed by UTF-8 byte ranges (CRLF retained).
function recordIndex(body) {
  const data=Buffer.from(body,'utf8'), rows=[]; let start=0;
  for(let at=0;at<=data.length;at++) if(at===data.length || data[at]===10) {
    const end=at<data.length?at+1:at;
    if(data.subarray(start,at).toString('utf8').trim()!=='') {
      if(rows.length>=200000)throw new ArtifactError('ARTIFACT_INDEX_TOO_LARGE','an artifact supports at most 200000 indexed records');
      rows.push([start,end]);
    }
    start=end;
  }
  return rows;
}

export function createArtifactStore({ root, maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES, ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
  if (typeof root !== 'string' || root.trim() === '') throw new Error('an artifact store needs a root directory');
  const index = new Map(); // id -> { sessionKey, bytes, createdAt, expiresAt, name }

  const pathOf = (id) => join(root, `${id}.ndjson`);
  const metaOf = (id) => join(root, `${id}.meta.json`);
  const persist = async(id,entry)=>{
    const pending=metaOf(id)+'.tmp';
    const file=await openFile(pending,'w');
    try{await file.writeFile(JSON.stringify(entry));await file.sync();}finally{await file.close();}
    await rename(pending,metaOf(id));
  };
  /**
   * Rebuild the index from disk. The body is unchanged: a missing or unreadable directory means
   * "nothing to reuse", and an unreadable artifact is skipped rather than fatal.
   */
  const recoverIndex=async()=>{
    const names=await readdir(root).catch(()=>[]);let bytes=0;
    for(const name of names){
      if(!/^[A-Za-z0-9_-]{8,64}\.ndjson$/.test(name)||index.size>=maxEntries)continue;
      const id=name.slice(0,-7);
      try{
        const info=await stat(pathOf(id));if(info.size>maxBytes||bytes+info.size>maxBytes)continue;
        const metadataInfo=await stat(metaOf(id));if(metadataInfo.size>4*1024*1024)continue;
        const entry=JSON.parse(await readFile(metaOf(id),'utf8'));
        if(typeof entry.sessionKey!=='string'||!Number.isFinite(entry.expiresAt)||entry.expiresAt<=now()||!Array.isArray(entry.recordIndex)||entry.recordIndex.length>200000)continue;
        let end=0;const valid=entry.recordIndex.every(r=>Array.isArray(r)&&r.length===2&&Number.isSafeInteger(r[0])&&Number.isSafeInteger(r[1])&&r[0]>=end&&r[1]>r[0]&&r[1]<=info.size&&(end=r[1]));
        if(!valid)continue;entry.bytes=info.size;index.set(id,entry);bytes+=info.size;
      }catch{/* Unowned or incomplete legacy artifacts cannot acquire a new owner after restart. */}
    }
  };
  /**
   * Lazy recovery (启动瘦身 S3): building the store does no I/O at all.
   *
   * A session that never spills a long line never pays for the index, so the first real operation
   * — journal, put, get, open, summarize, range, records, reconcile — is what brings it back from
   * disk. `null` means "not loaded yet"; `describe().loaded` reports exactly that.
   *
   * Concurrent first calls share one recovery: the promise is assigned before the first await, so a
   * second caller sees it instead of starting a rival scan. A failed recovery clears the slot so the
   * next call retries — the original error is re-thrown unchanged, never wrapped in a new code.
   *
   * @returns {Promise<void>} resolves once the on-disk index (if any) has been folded in.
   */
  let readyPromise=null;
  const ensureReady=()=>{
    if(readyPromise===null)readyPromise=recoverIndex().catch((error)=>{readyPromise=null;throw error;});
    return readyPromise;
  };
  const prune = () => {
    const at = now();
    let freed = 0;
    for (const [id, entry] of [...index.entries()]) {
      if (entry.expiresAt > at) continue;
      index.delete(id);
      freed += 1;
      void rm(pathOf(id), { force: true }).catch(() => {});
      void rm(metaOf(id), { force: true }).catch(() => {});
    }
    return freed;
  };
  const usage = () => {
    let bytes = 0;
    for (const entry of index.values()) bytes += entry.bytes;
    return { entries: index.size, bytes };
  };

  const resolve = (id, sessionKey, checkOwner) => {
    const wanted = String(id ?? '').trim();
    if (wanted === '' || !/^[A-Za-z0-9_-]{8,64}$/.test(wanted)) {
      throw new ArtifactError('BAD_REQUEST', 'an artifact id is a token, not a path');
    }
    const entry = index.get(wanted);
    if (entry === undefined) throw new ArtifactError('ARTIFACT_NOT_FOUND', 'no artifact has that id (it may have expired)');
    if (entry.expiresAt <= now()) {
      index.delete(wanted);
      throw new ArtifactError('ARTIFACT_EXPIRED', `that artifact expired after ${Math.round(ttlMs / 60000)} minutes`);
    }
    if (checkOwner && String(entry.sessionKey) !== String(sessionKey)) {
      throw new ArtifactError('ARTIFACT_FORBIDDEN', 'that artifact belongs to another conversation; ids are not shareable between sessions');
    }
    return { wanted, entry };
  };

  return {
    /** Reserve bounded audit space before input; each before row is durable before its ACK. */
    async journal({sessionKey='',name='step-audit',maxJournalBytes=256*1024}={}) {
      await ensureReady();
      prune();
      const bytes=Number(maxJournalBytes), current=usage();
      if(!Number.isSafeInteger(bytes)||bytes<1||index.size>=maxEntries||current.bytes+bytes>maxBytes)throw new ArtifactError('ARTIFACT_STORE_FULL','cannot reserve step audit space before dispatch');
      const id=randomBytes(9).toString('base64url'), expiresAt=now()+ttlMs;
      const entry={sessionKey:String(sessionKey),bytes,createdAt:now(),expiresAt,name:String(name),recordIndex:[]};
      index.set(id,entry); // Account before the first await, including concurrent ordinary puts.
      let used=0,closed=false,chain=Promise.resolve();const hash=createHash('sha256');
      try{await mkdir(root,{recursive:true});await writeFile(pathOf(id),'',{flag:'wx'});await persist(id,entry);}catch(error){index.delete(id);throw error;}
      const manifest=()=>({id,bytes:used,expiresAt,records:entry.recordIndex.length,checksum:hash.copy().digest('hex'),owner:String(sessionKey)});
      return {
        manifest,
        append(row){
          if(closed)return Promise.reject(new ArtifactError('ARTIFACT_CLOSED','audit journal is closed'));
          const line=JSON.stringify(row)+'\n', size=Buffer.byteLength(line);
          if(used+size>bytes)return Promise.reject(new ArtifactError('ARTIFACT_STORE_FULL','audit journal reservation exceeded'));
          const start=used;used+=size;
          chain=chain.then(async()=>{const file=await openFile(pathOf(id),'a');try{await file.writeFile(line);await file.sync();}finally{await file.close();}hash.update(line);entry.recordIndex.push([start,start+size]);entry.checksum=hash.copy().digest('hex');await persist(id,entry);});
          return chain;
        },
        async close(){closed=true;try{await chain;}finally{entry.bytes=used;}await persist(id,entry);return manifest();},
      };
    },
    /**
     * Store one artifact.
     * @param input.text - the NDJSON text.
     * @param input.sessionKey - who owns it.
     * @param input.name - a short label (e.g. 'receipt-detail').
     * @returns `{ id, bytes, expiresAt, records }`.
     */
    async put({ text, sessionKey = '', name = 'artifact' } = {}) {
      await ensureReady();
      const body = String(text ?? '');
      if (body === '') throw new ArtifactError('BAD_REQUEST', 'an artifact needs some text');
      prune();
      const current = usage();
      const bytes = Buffer.byteLength(body, 'utf8');
      if (index.size >= maxEntries || current.bytes + bytes > maxBytes) {
        throw new ArtifactError(
          'ARTIFACT_STORE_FULL',
          `the artifact store is full (${index.size}/${maxEntries} files, ${current.bytes}/${maxBytes} bytes). Its contents expire ${Math.round(ttlMs / 60000)} minutes after they are written; read and keep what matters, or raise the limits.`,
        );
      }
      const id = randomBytes(9).toString('base64url');
      const offsets = recordIndex(body);
      index.set(id, { sessionKey: String(sessionKey), bytes, createdAt: now(), expiresAt: now() + ttlMs, name: String(name), recordIndex: offsets });
      try {
        await mkdir(root, { recursive: true });
        await writeFile(pathOf(id), body, {encoding:'utf8',flag:'wx'});
        await persist(id,index.get(id));
      } catch(error) {
        index.delete(id);
        throw error;
      }
      return { id, bytes, expiresAt: now() + ttlMs, records: offsets.length };
    },

    /**
     * Read one artifact back for the session that owns it.
     * @param input.id - the id handed out by `put`.
     * @param input.sessionKey - the reader; another session's artifact is refused.
     */
    async get({ id, sessionKey = '' } = {}) {
      await ensureReady();
      const { wanted } = resolve(id, sessionKey, true);
      return { text: await readFile(pathOf(wanted), 'utf8'), entry: index.get(wanted) };
    },

    /**
     * Serve one artifact by its id alone.
     *
     * The id is unguessable, random and expiring, which is what makes it a capability: the HTTP
     * route has no session identity to check against, so this is the only path it may use. Callers
     * inside a session use `get`, which also checks ownership.
     */
    async open({ id } = {}) {
      await ensureReady();
      const { wanted } = resolve(id, '', false);
      return { text: await readFile(pathOf(wanted), 'utf8'), entry: index.get(wanted) };
    },

    /**
     * A bounded head/tail summary of one artifact（方案 P1-1：明细取回要有界）.
     *
     * Reading a 20 MB receipt detail back whole is the same mistake as sending it whole: the caller
     * wanted the last line, not the file. This streams the artifact and answers within `maxBytes`,
     * reporting exactly what it left out and the byte range of the omission so the caller can fetch
     * that range on purpose.
     *
     * @param input.id / input.sessionKey - as `get`.
     * @param input.maxBytes - answer ceiling, marker included.
     */
    async summarize({ id, sessionKey = '', maxBytes = 2_048, maxChars = Number.POSITIVE_INFINITY } = {}) {
      await ensureReady();
      const { wanted, entry } = resolve(id, sessionKey, true);
      const summary = await summarizeFile({ path: pathOf(wanted), maxBytes, maxChars });
      return { ...summary, id: wanted, entry };
    },

    /**
     * One byte range of an artifact, decoded as UTF-8.
     *
     * @param input.offset - first byte.
     * @param input.maxBytes - window size.
     */
    async range({ id, sessionKey = '', offset = 0, maxBytes = 4_096 } = {}) {
      await ensureReady();
      const { wanted, entry } = resolve(id, sessionKey, true);
      const window = await readByteRange({ path: pathOf(wanted), startByte: offset, maxBytes });
      return { ...window, id: wanted, entry };
    },

    /** Zero-based nonblank NDJSON records; never splits a record or a UTF-8 character. */
    async records({id,sessionKey='',startRecord=0,count=20,maxBytes=65536,capability=false}={}) {
      await ensureReady();
      const {wanted,entry}=resolve(id,sessionKey,!capability);
      if(!Number.isSafeInteger(startRecord)||startRecord<0||!Number.isSafeInteger(count)||count<1||count>1000||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>65536)
        throw new ArtifactError('BAD_REQUEST','record must be a nonnegative integer; count 1..1000; maxBytes 1..65536');
      const rows=entry.recordIndex;
      if(!Array.isArray(rows))throw new ArtifactError('ARTIFACT_INDEX_UNAVAILABLE','reconcile the artifact index first');
      if(startRecord>=rows.length)return {id:wanted,startRecord,nextRecord:startRecord,totalRecords:rows.length,text:'',bytes:0,records:0,last:true};
      let end=startRecord;const offset=rows[startRecord][0];
      while(end<rows.length&&end<startRecord+count&&rows[end][1]-offset<=maxBytes)end++;
      if(end===startRecord)throw new ArtifactError('ARTIFACT_RECORD_TOO_LARGE',`record ${startRecord} exceeds ${maxBytes} bytes; use byte offset ${offset}`);
      const bytes=rows[end-1][1]-offset,buffer=Buffer.alloc(bytes),file=await openFile(pathOf(wanted),'r');
      try {let filled=0;while(filled<bytes){const part=await file.read(buffer,filled,bytes-filled,offset+filled);if(part.bytesRead===0)throw new ArtifactError('ARTIFACT_CHANGED','indexed file was truncated');filled+=part.bytesRead;}}
      finally {await file.close();}
      return {id:wanted,startRecord,nextRecord:end,totalRecords:rows.length,startByte:offset,bytes,records:end-startRecord,text:buffer.toString('utf8'),last:end===rows.length};
    },

    /**
     * The store's view of itself, for status.
     *
     * Synchronous and I/O-free on purpose: it never wakes the lazy recovery. `loaded` is the honest
     * part — `false` means the index has not been rebuilt from disk yet, so `entries`/`bytes` count
     * only what this process has seen so far and are **not** a claim that the store is empty. Nothing
     * here walks the directory to make the number look better.
     */
    describe() {
      prune();
      const current = usage();
      return { entries: current.entries, bytes: current.bytes, maxEntries, maxBytes, ttlMs, root, loaded: readyPromise !== null };
    },

    /**
     * Wait for the on-disk index explicitly — for `reconcile`, for a caller that wants a truthful
     * `describe()` before deciding anything, and for tests.
     *
     * Awaiting it is the only way to make `describe().loaded` true without touching an artifact;
     * every ordinary read/write waits for it internally anyway.
     *
     * @returns {Promise<void>}
     */
    ensureReady,

    /** Rebuild the index from disk after a restart: files whose age is within the TTL are kept. */
    async reconcile() {
      await ensureReady();
      return this.describe();
    },
  };
}
