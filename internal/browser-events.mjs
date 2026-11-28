/**
 * A cursor over CDP events（方案 P2-2）.
 *
 * The browser already had event *subscription* (`connection.on`) — what it did not have was any way
 * for a caller to ask "what happened since I last looked" without taking a full state snapshot.
 * That is the difference between "the click probably worked" and "the click opened a dialog whose
 * message is *this*", and it is the one fact a screenshot cannot give.
 *
 * Design rules, each of them about not lying:
 *
 *   * **A ring, not a log.** Fixed number of events and fixed bytes. When it overflows, the oldest
 *     events are dropped and the reply says `truncated` — an empty answer must never be the way a
 *     loss is reported, because "no events" and "I lost the events" call for opposite reactions.
 *   * **A cursor is a sequence number, not a time.** Clock adjustments, multiple tabs and nested
 *     sessions all make time a bad cursor; a monotone `seq` survives all three.
 *   * **Events are trimmed, not summarised away.** A console line, a dialog message, a URL and an
 *     exception's first line are kept up to a bounded length; the rest is dropped with a note.
 *     Payloads are never stored whole — this is a record of *what happened*, not a copy of the page.
 *   * **Subscriptions are per connection generation.** A reconnect starts a new ring; a cursor from
 *     before the reconnect is answered with `generation` mismatch instead of silently returning
 *     events from a different browser session.
 */

/** The methods worth recording. Anything else is counted, not stored (it would be noise). */
export const EVENT_METHODS = Object.freeze([
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
]);

/** How much of one event's payload is kept. */
const DEFAULT_MAX_PARAM_BYTES = 2048;

/** Keep the fields that answer "what happened", drop the rest. */
function trimParams(method, params, maxParamBytes) {
  const source = params !== null && typeof params === 'object' ? params : {};
  const out = {};
  const put = (key, value, limit = 300) => {
    if (value === undefined || value === null) return;
    if (typeof value === 'string') {
      out[key] = value.length > limit ? `${value.slice(0, limit)}…` : value;
      return;
    }
    if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  };
  if (method === 'Page.frameNavigated') {
    const frame = source.frame ?? {};
    put('url', frame.url, 500);
    put('frameId', frame.id, 64);
    put('loaderId', frame.loaderId, 64);
    put('parentId', frame.parentId, 64);
  } else if (method === 'Page.navigatedWithinDocument') {
    put('url', source.url, 500);
    put('frameId', source.frameId, 64);
    put('navigationType', source.navigationType, 40);
  } else if (method === 'Page.javascriptDialogOpening') {
    put('type', source.type, 40);
    put('message', source.message, 400);
    put('defaultPrompt', source.defaultPrompt, 200);
    put('url', source.url, 500);
  } else if (method === 'Page.javascriptDialogClosed') {
    put('result', source.result);
    put('userInput', source.userInput, 200);
  } else if (method === 'Runtime.consoleAPICalled') {
    put('type', source.type, 40);
    put('executionContextId', source.executionContextId, 40);
    const args = Array.isArray(source.args) ? source.args : [];
    out.args = args.slice(0, 8).map((arg) => {
      const value = arg?.value ?? arg?.description ?? arg?.unserializableValue ?? arg?.type ?? '';
      return typeof value === 'string' ? (value.length > 200 ? `${value.slice(0, 200)}…` : value) : String(value).slice(0, 200);
    });
  } else if (method === 'Runtime.exceptionThrown') {
    const details = source.exceptionDetails ?? {};
    put('text', details.text, 300);
    const exception = details.exception ?? {};
    put('exception', exception.description ?? exception.value, 500);
    put('url', details.url, 500);
    put('lineNumber', details.lineNumber, 40);
  }
  const serialised = JSON.stringify(out);
  if (Buffer.byteLength(serialised, 'utf8') > maxParamBytes) {
    // A single pathological event must not occupy the whole ring; keep its shape and say it was cut.
    return { truncated: true, keys: Object.keys(out).slice(0, 8).join(',') };
  }
  return out;
}

/**
 * Build one event cursor.
 *
 * @param options.limit - how many events are kept (default 256).
 * @param options.maxBytes - total payload budget for the ring (default 256 KiB).
 * @param options.maxParamBytes - per-event payload budget (default 2 KiB).
 * @param options.now - injectable clock (tests).
 */
export function createBrowserEvents({ limit = 256, maxBytes = 256 * 1024, maxParamBytes = DEFAULT_MAX_PARAM_BYTES, now = Date.now } = {}) {
  const capacity = Math.max(8, Math.floor(Number(limit) || 256));
  const byteCapacity = Math.max(4096, Math.floor(Number(maxBytes) || 256 * 1024));
  const perEvent = Math.max(256, Math.floor(Number(maxParamBytes) || DEFAULT_MAX_PARAM_BYTES));
  const records = [];
  let bytes = 0;
  let sequence = 0;
  let dropped = 0;
  let generation = 0;
  let connections = 0;
  const countsByMethod = {};
  const scopes = new Map();
  let attachmentSequence = 0;

  /**
   * Attach to one connection. The disposer is what a session teardown calls; a reconnect produces a
   * new generation, and a cursor from before it is refused rather than answered with other events.
   *
   * @param connection - anything with `on(method, handler)` and a `generation` number.
   * @returns a disposer.
   */
  function attach(connection, { label = '' } = {}) {
    if (connection === null || typeof connection?.on !== 'function') return () => {};
    label = String(label);
    attachmentSequence = Math.max(attachmentSequence + 1, Number(connection.generation) || 1);
    const scope = { id: attachmentSequence, generation: attachmentSequence, dropped: 0, removedThrough: new Map(), latestSeq: sequence };
    scopes.set(label, scope);
    generation = scope.generation;
    // Old connections with the same label cannot publish into the replacement's stream.
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].label !== label) continue;
      bytes -= records[i].size;
      records.splice(i, 1);
    }
    connections += 1;
    let disposed = false;
    const dispose = connection.on('*', (params, sessionId, method) => {
      if (disposed || scopes.get(label) !== scope) return;
      // The wildcard listener receives the method as the third argument; a connection that only
      // passes two keeps the method in `params.__method` (defensive, and documented here).
      const name = String(method ?? params?.__method ?? '');
      if (!EVENT_METHODS.includes(name)) return;
      const at = now();
      const trimmed = trimParams(name, params, perEvent);
      sequence += 1;
      const record = {
        seq: sequence,
        at,
        method: name,
        sessionId: String(sessionId ?? ''),
        label,
        generation: scope.generation,
        params: trimmed,
      };
      const size = Buffer.byteLength(JSON.stringify(record), 'utf8');
      records.push({ ...record, size });
      scope.latestSeq = sequence;
      bytes += size;
      countsByMethod[name] = Number(countsByMethod[name] ?? 0) + 1;
      while (records.length > capacity || bytes > byteCapacity) {
        const removed = records.shift();
        if (removed === undefined) break;
        bytes -= removed.size;
        dropped += 1;
        const owner = scopes.get(removed.label);
        if (owner) {
          owner.dropped++;
          owner.removedThrough.set(removed.sessionId, removed.seq);
        }
      }
    });
    return () => {
      if (disposed) return;
      disposed = true;
      if (scopes.get(label) === scope) {
        scopes.delete(label);
        for (let i = records.length - 1; i >= 0; i--) {
          if (records[i].label !== label) continue;
          bytes -= records[i].size;
          records.splice(i, 1);
        }
      }
      try {
        dispose();
      } catch {
        /* the connection may already be gone */
      }
      connections = Math.max(0, connections - 1);
    };
  }

  /**
   * Read what happened after `cursor`.
   *
   * @param options.cursor - the last sequence number the caller saw (0 for "from the beginning").
   * @param options.limit - how many events to return (default 100).
   * @param options.sessionId - only events for this CDP session, when given.
   * @param options.generation - the connection generation the caller's cursor came from; a mismatch
   *   is reported instead of pretending the events continue.
   */
  function read({ cursor = 0, limit = 100, sessionId, label = '', generation: wantedGeneration } = {}) {
    const from = Math.max(0, Math.floor(Number(cursor) || 0));
    const take = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 100)));
    const wanted = sessionId === undefined || sessionId === null || sessionId === '' ? null : String(sessionId);
    const scope = scopes.get(String(label));
    const currentGeneration = scope?.generation ?? 0;
    const stale = wantedGeneration !== undefined && Number(wantedGeneration) !== currentGeneration;
    const eligible = records.filter(record => record.label === String(label) && record.generation === currentGeneration && (wanted === null || record.sessionId === wanted));
    const selected = (stale ? [] : eligible)
      .filter((record) => record.seq > from)
      .slice(0, take);
    const lastSeq = stale ? (scope?.latestSeq ?? 0) : selected.length === 0 ? from : selected.at(-1).seq;
    const remaining = !stale && eligible.some(record => record.seq > lastSeq);
    const removedThrough = wanted === null ? Math.max(0, ...scope?.removedThrough.values() ?? []) : scope?.removedThrough.get(wanted) ?? 0;
    return {
      events: selected.map((record) => ({
        seq: record.seq,
        at: record.at,
        method: record.method,
        ...(record.sessionId === '' ? {} : { sessionId: record.sessionId }),
        params: structuredClone(record.params),
      })),
      cursor: lastSeq,
      hasMore: remaining,
      truncated: removedThrough > from,
      dropped: scope?.dropped ?? 0,
      generation: currentGeneration,
      ...(stale ? { staleCursor: true, note: `the cursor was made on event generation ${Number(wantedGeneration)} and this channel is generation ${currentGeneration} after reconnect; resynchronize before requesting later events` } : {}),
    };
  }

  /** The status payload's block: what the ring holds, without the payloads. */
  function snapshot({ label } = {}) {
    if (label !== undefined) {
      const scope = scopes.get(String(label));
      return { latestSeq: scope?.latestSeq ?? 0, generation: scope?.generation ?? 0 };
    }
    return {
      events: records.length,
      capacity,
      bytes,
      maxBytes: byteCapacity,
      dropped,
      generation,
      connections,
      byMethod: { ...countsByMethod },
      latestSeq: sequence,
    };
  }

  return { attach, read, snapshot, methods: () => [...EVENT_METHODS], get size() { return records.length; } };
}
