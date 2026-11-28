/** Hold only the original call, outside the write lease, until its owner answers. */
export function createForegroundDialogs() {
  const waiting = new Map();
  function finish(id, choice = null) {
    const item = waiting.get(id);
    if (!item) return false;
    waiting.delete(id);
    clearTimeout(item.timer);
    item.signal?.removeEventListener('abort', item.abort);
    item.resolve(choice);
    return true;
  }
  function wait({ id, sessionId, taskId, expiresAt, signal }) {
    if (!id || signal?.aborted || waiting.has(id) || !(expiresAt > Date.now())) return Promise.resolve(null);
    return new Promise(resolve => {
      const abort = () => finish(id);
      const timer = setTimeout(abort, Math.min(expiresAt - Date.now(), 2147483647));
      timer.unref?.();
      waiting.set(id, { sessionId, taskId, signal, resolve, timer, abort });
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  function cancel(sessionId, taskId) {
    for (const [id, item] of waiting) {
      if (item.sessionId === sessionId && (taskId === undefined || item.taskId === taskId)) finish(id);
    }
  }
  return { wait, finish, cancel, owns: (id, sessionId) => waiting.get(id)?.sessionId === sessionId };
}
