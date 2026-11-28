/** Bound a stage's wait and reject late results before the caller can commit them.
 * Non-cancellable host APIs may still finish their own IO after this wait ends.
 */
export function boundedStage(task, { signal, remainingMs = () => Infinity, assertLive = () => {} } = {}) {
  const check = () => {
    if (signal?.aborted) throw Object.assign(new Error('[ABORTED] the call was cancelled'), {
      code: 'ABORTED', delivery: 'not_sent', cancelled: true,
    });
    if (remainingMs() <= 0) throw Object.assign(new Error('[DEADLINE_EXCEEDED] the call budget was spent'), {
      code: 'DEADLINE_EXCEEDED', delivery: 'not_sent', deadlineExceeded: true,
    });
    assertLive();
  };
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    const finish = (ok, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (ok) resolve(value);
      else reject(value); // A rejection with null/undefined is still a rejection.
    };
    const onAbort = () => {
      try { check(); } catch (error) { finish(false, error); }
    };
    const expire = () => {
      if (done) return;
      try {
        check();
        const left = remainingMs();
        if (Number.isFinite(left)) timer = setTimeout(expire, Math.max(1, Math.ceil(left)));
      } catch (error) { finish(false, error); }
    };
    try {
      check();
      signal?.addEventListener('abort', onAbort, { once: true });
      expire();
      if (done) return;
      // Observe late rejections too, without re-entering the caller's continuation.
      Promise.resolve(task()).then(value => {
        if (done) return;
        try { check(); finish(true, value); } catch (error) { finish(false, error); }
      }, error => finish(false, error));
    } catch (error) { finish(false, error); }
  });
}

export function stageBudget(options = {}) {
  const end = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Infinity;
  return { signal: options.signal, remainingMs: () => end - performance.now(), assertLive: options.assertLive };
}
