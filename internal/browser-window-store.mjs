/**
 * What this plugin hid, remembered across a restart（方案 P2-5 的启动恢复检查）.
 *
 * Hiding a browser window is only safe if there is a way back. In-process memory is not enough:
 * the Host can be restarted (or reload the plugin) while a window is still minimised, and then
 * nothing knows it was ever ours — the user is left with a missing window and no explanation.
 *
 * So the record is written to disk next to the captures, and it is deliberately tiny and boring:
 *
 *   `{ version, windows: [{ pid, hwnd, title, hiddenAt }] }`
 *
 * Three rules:
 *
 *   1. **Only what this plugin hid is in the file.** There is no scan, no inference, no "looks like
 *      Chrome": an entry exists because `minimize` succeeded and was recorded.
 *   2. **Writing is atomic.** A crash between truncate and write would leave a file that says
 *      nothing about a window that is still hidden — the exact failure this file exists to
 *      prevent. Write to a temporary name, then rename.
 *   3. **A damaged file is reported, not obeyed.** Truncated JSON, a wrong shape or an entry
 *      without a numeric handle is dropped with a note; a restore pass must never act on a guess.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The file format version. A different version is ignored rather than half-read. */
export const WINDOW_STORE_VERSION = 1;
/** How many records are kept. More than a handful of hidden browsers is already a bug. */
const DEFAULT_LIMIT = 32;

/**
 * Build one store.
 *
 * @param options.file - the absolute path of the record file.
 * @param options.limit - how many entries are kept.
 * @param options.now - injectable clock (tests).
 */
export function createBrowserWindowStore({ file, limit = DEFAULT_LIMIT, now = Date.now } = {}) {
  if (typeof file !== 'string' || file.trim() === '') throw new Error('a window store needs a file path');
  const capacity = Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT));
  let lastError = '';

  const valid = (entry) => entry !== null
    && typeof entry === 'object'
    && Number.isFinite(Number(entry.hwnd))
    && Number(entry.hwnd) > 0
    && Number.isFinite(Number(entry.pid))
    && Number(entry.pid) > 0;

  /** Read the file. A missing file is empty; a damaged one is empty **and** explained. */
  function read() {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (String(error?.code ?? '') !== 'ENOENT') lastError = `could not read ${file}: ${error?.message ?? error}`;
      return [];
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed?.version !== WINDOW_STORE_VERSION || !Array.isArray(parsed.windows)) {
        lastError = `${file} is not a window store of version ${WINDOW_STORE_VERSION}; its contents are ignored`;
        return [];
      }
      const kept = parsed.windows.filter(valid).map((entry) => ({
        pid: Number(entry.pid),
        hwnd: Number(entry.hwnd),
        title: String(entry.title ?? ''),
        hiddenAt: Number(entry.hiddenAt ?? 0) || null,
      }));
      if (kept.length !== parsed.windows.length) lastError = `${parsed.windows.length - kept.length} malformed record(s) in ${file} were ignored`;
      return kept;
    } catch (error) {
      lastError = `${file} is not valid JSON (${error?.message ?? error}); nothing is restored from it`;
      return [];
    }
  }

  const write = (windows) => {
    const payload = JSON.stringify({ version: WINDOW_STORE_VERSION, windows }, null, 1);
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, payload, 'utf8');
    // Rename is the atomic step: a reader sees either the old file or the new one, never a half
    // written list that has forgotten a window which is still hidden.
    renameSync(temporary, file);
    return windows;
  };

  return {
    /** Every recorded window, newest last. */
    list() {
      return read();
    },
    /** Record one hide. Re-adding the same handle replaces its record. */
    add({ pid, hwnd, title = '' } = {}) {
      const entry = { pid: Number(pid), hwnd: Number(hwnd), title: String(title), hiddenAt: now() };
      if (!valid(entry)) return read();
      const kept = read().filter((one) => one.hwnd !== entry.hwnd);
      kept.push(entry);
      return write(kept.slice(-capacity));
    },
    /** Forget one handle (a restore, or a window that is gone). */
    remove(hwnd) {
      const wanted = Number(hwnd);
      const kept = read().filter((one) => one.hwnd !== wanted);
      return write(kept);
    },
    /** Forget everything (a pass that could not act on any of it, on request). */
    clear() {
      return write([]);
    },
    /** Why the last read ignored something, or ''. */
    get lastError() {
      return lastError;
    },
    file,
  };
}
