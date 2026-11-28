import { readReleaseManifest, verifyReleaseAsync } from './release-manifest.mjs';

/** Defer optional startup work; settings/tools can still take their immediate path. */
export function deferStartupWork(work, delayMs = 2000) {
  let timer = setTimeout(() => { timer = null; void work(); }, delayMs);
  timer.unref?.();
  return () => { if (timer !== null) clearTimeout(timer); timer = null; };
}

/**
 * Keep synchronous plugin mounting small — and keep mounting from reading the whole package.
 *
 * **There is no timer in here.** Mounting schedules nothing, so a plugin that is mounted and never
 * asked a release question never opens a production file for hashing. The one full, uncached
 * file/hash comparison is started by `ensure()` — the `/doctor` route and the install/repair flow
 * call it explicitly, and concurrent callers share that single promise instead of starting a second
 * scan.
 *
 * A declared build id is never reported as verified. Until `ensure()` finishes, `current` says
 * `verification: 'not_requested'`, `buildId: null`, `matches: false`. Those three are the shape of
 * "nobody looked" — not of "the files are wrong". Not requested ≠ passed ≠ damaged.
 *
 * @param options.root - package root to compare.
 * @param options.version - expected version.
 * @param options.delayMs - kept so existing call sites keep working; it no longer drives anything.
 * @param options.verify - injected comparison (tests).
 * @param options.onComplete - diagnostic observer; called once, for a completed check only.
 */
export function createBackgroundReleaseCheck({ root, version, delayMs = 2000, verify = verifyReleaseAsync, onComplete = () => {} }) {
  // `delayMs` used to schedule the first comparison two seconds after mounting. When a whole-package
  // hash happens is the caller's decision now, not mounting's, so the value is accepted and ignored.
  void delayMs;
  const shipped = readReleaseManifest(root);
  let report = {
    root, buildId: null, files: 0, missing: [], extra: [], mismatched: [],
    present: shipped.present, manifestPath: shipped.path,
    manifest: shipped.manifest === null ? null : {
      name: shipped.manifest.name ?? null, version: shipped.manifest.version ?? null,
      releaseBuildId: shipped.manifest.releaseBuildId ?? null, builtAt: shipped.manifest.builtAt ?? null,
      files: Array.isArray(shipped.manifest.files) ? shipped.manifest.files.length : 0,
    },
    // `matches: false` together with `verification: 'not_requested'` means "no comparison was run",
    // not "the comparison failed". Readers must consult `verification` before treating it as a verdict.
    matches: false, error: shipped.error, verification: 'not_requested',
  };
  let pending = null;
  let disposed = false;
  function ensure() {
    // After dispose the owner is gone: hand back what is already known instead of starting work or
    // rejecting at a caller that is only trying to finish up.
    if (disposed) return Promise.resolve(report);
    // One comparison in flight is shared: two doctors pressed at once must not hash the package twice.
    if (pending !== null) return pending;
    report = { ...report, verification: 'running' };
    pending = Promise.resolve().then(() => verify(root, { version })).then(
      value => ({ ...value, verification: 'complete' }),
      error => ({ ...report, matches: false, error: String(error?.message ?? error), verification: 'error' }),
    ).then(value => {
      // A disposed instance keeps no result: the report it hands out must not gain facts nobody owns
      // any more, and no retry is scheduled from here.
      if (!disposed) {
        report = value;
        // A diagnostic/logger failure must not turn a finished check into an unhandled rejection in
        // the host process.
        try { onComplete(value); } catch { /* report remains available to doctor/status */ }
      }
      return value;
    });
    return pending;
  }
  return { get current() { return report; }, ensure, dispose() { disposed = true; } };
}
