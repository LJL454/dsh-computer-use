/**
 * Hiding and restoring *this plugin's own* browser window（方案 P2-5 的显隐部分）.
 *
 * The scope rule is the whole feature: only the window of a browser this plugin launched is the
 * plugin's to hide. A window the user started is not, and hiding it would be a surprising act
 * performed on a process nobody asked this plugin to manage. So:
 *
 *   * **Ownership is by process id**, taken from the launch this plugin recorded — not by window
 *     title, not by "looks like Chrome", and not by "it is in front".
 *   * **Only what was hidden is restored.** `restore` refuses a window this plugin did not hide,
 *     unless the caller explicitly says `allowForeign` — because "restore" on a window that was
 *     never hidden is really "raise whatever this is", which is a different action.
 *   * **Hidden is a fact, not an intention.** The flag is set only after the desktop worker
 *     confirmed the minimize, and it carries the height/width it had, so a later restore has
 *     something to check against and the record can say when it happened.
 *   * **Not managed, not controlled.** With no launch record there is no safe window to act on,
 *     and the refusal names the way forward (launch it through the plugin) rather than guessing.
 *
 * The module is pure orchestration over two injected capabilities (`listWindows`, `uiact`), so it
 * can be tested without a desktop and without a browser.
 */

/** A refusal the caller can branch on, with the code the failure table knows. */
export class BrowserWindowError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrowserWindowError';
    this.code = code;
  }
}

/**
 * Give back every window a previous run hid（方案 P2-5 的启动恢复检查）.
 *
 * The pass acts only on the records it is given — there is no scan and no inference. For each one:
 *
 *   * the handle is still a top-level window of the **same process** → restore it;
 *   * the handle is gone, or now belongs to another process → nothing is sent; the record is
 *     reported as gone so the caller can forget it instead of retrying forever;
 *   * the list itself cannot be read → nothing is attempted and every record is reported failed
 *     with that reason (a failed read is not evidence that the windows are gone).
 *
 * @param input.records - `[{ pid, hwnd, title }]` from the store.
 * @param input.listWindows - `() => Promise<{windows}>`.
 * @param input.uiact - `(action, hwnd) => Promise<unknown>`.
 * @param input.now - injectable clock.
 * @returns `{ checkedAt, restored: [], gone: [], failed: [] }`.
 */
export async function restoreRecorded({ records = [], listWindows, uiact, now = Date.now } = {}) {
  const checkedAt = now();
  const restored = [];
  const gone = [];
  const failed = [];
  if (!Array.isArray(records) || records.length === 0) return { checkedAt, restored, gone, failed };
  let rows = [];
  try {
    const reply = await listWindows();
    rows = Array.isArray(reply?.windows) ? reply.windows : [];
  } catch (error) {
    for (const record of records) {
      failed.push({ hwnd: Number(record?.hwnd ?? 0), pid: Number(record?.pid ?? 0), reason: `the window list could not be read: ${error?.message ?? error}` });
    }
    return { checkedAt, restored, gone, failed };
  }
  for (const record of records) {
    const hwnd = Number(record?.hwnd ?? 0);
    const pid = Number(record?.pid ?? 0);
    if (!(hwnd > 0) || !(pid > 0)) {
      failed.push({ hwnd, pid, reason: 'the record has no usable pid/hwnd' });
      continue;
    }
    const row = rows.find((one) => Number(one.hwnd) === hwnd);
    if (row === undefined) {
      gone.push({ hwnd, pid, title: String(record?.title ?? ''), reason: 'the window is no longer there' });
      continue;
    }
    if (Number(row.pid) !== pid) {
      gone.push({ hwnd, pid, title: String(record?.title ?? ''), reason: `hwnd ${hwnd} now belongs to process ${row.pid}, so it is not the window this plugin hid` });
      continue;
    }
    try {
      await uiact('restore', hwnd);
      restored.push({ hwnd, pid, title: String(row.title ?? record?.title ?? '') });
    } catch (error) {
      failed.push({ hwnd, pid, reason: String(error?.message ?? error) });
    }
  }
  return { checkedAt, restored, gone, failed };
}

/**
 * Match a CDP window description to a desktop window row（方案 P2-5 的 target→HWND 映射）.
 *
 * `Browser.getWindowForTarget` reports a position in *screen* coordinates, which is the same space
 * the window list uses, so the two can be compared directly. The match is on the rectangle first
 * and falls back to "the only window of that process" — never on the title, because a title is
 * whatever the page set and two windows can share one.
 *
 * @param input.rows - the window list.
 * @param input.pid - the process the instance belongs to.
 * @param input.bounds - `{left, top, width, height}` from CDP.
 * @param input.tolerance - how far apart the rectangles may be (default 8 px).
 * @returns `{ row, matchedBy }`, with `matchedBy` `'rectangle'`, `'process'` or `''`.
 */
export function matchWindowToBounds({ rows = [], pid = 0, bounds = null, tolerance = 8 } = {}) {
  const owned = rows.filter((row) => Number(row.pid) === Number(pid));
  if (owned.length === 0) return { row: null, matchedBy: '' };
  const box = bounds ?? {};
  const left = Number(box.left);
  const top = Number(box.top);
  if (Number.isFinite(left) && Number.isFinite(top)) {
    const near = owned.find((row) => Math.abs(Number(row.x) - left) <= tolerance && Math.abs(Number(row.y) - top) <= tolerance);
    if (near !== undefined) return { row: near, matchedBy: 'rectangle' };
  }
  if (owned.length === 1) return { row: owned[0], matchedBy: 'process' };
  return { row: null, matchedBy: '' };
}

/**
 * Build one window controller.
 *
 * @param options.managed - a function returning this session's managed browser record
 *   (`{ pid, hwnd, title, hidden }`) or null.
 * @param options.listWindows - `() => Promise<{ windows: [{hwnd,pid,title,process,...}] }>`.
 * @param options.uiact - `(action, hwnd) => Promise<unknown>` with `minimize` / `restore`.
 * @param options.now - injectable clock (tests).
 */
export function createBrowserWindowControl({ managed, listWindows, uiact, now = Date.now } = {}) {
  const recordOf = () => {
    const record = typeof managed === 'function' ? managed() : managed;
    if (record === null || record === undefined) return null;
    if (!(Number(record.pid) > 0)) return null;
    return record;
  };

  const requireRecord = () => {
    const record = recordOf();
    if (record === null) {
      throw new BrowserWindowError(
        'BROWSER_WINDOW_NOT_MANAGED',
        'the browser this call is attached to was not launched by this plugin, so its window is not this call\'s to hide. Launch it through computer_launch with --remote-debugging-port or --user-data-dir and the plugin will know the instance it is driving.',
      );
    }
    return record;
  };

  const listRows = async () => {
    const reply = await listWindows();
    return Array.isArray(reply?.windows) ? reply.windows : [];
  };

  /** The window to act on: the named one (ownership-checked), or the managed process's own. */
  const pick = async (record, hwnd) => {
    const rows = await listRows();
    const wanted = Number(hwnd);
    if (Number.isFinite(wanted) && wanted > 0) {
      const row = rows.find((one) => Number(one.hwnd) === wanted);
      if (row === undefined) {
        throw new BrowserWindowError(
          'BROWSER_WINDOW_NOT_FOUND',
          `no visible top-level window has hwnd ${wanted}. It may have closed; read the window list again and use a handle from that reply.`,
        );
      }
      if (Number(row.pid) !== Number(record.pid)) {
        throw new BrowserWindowError(
          'BROWSER_WINDOW_FOREIGN',
          `hwnd ${wanted} belongs to process ${row.pid} (${row.process}), and the browser this call is attached to is process ${record.pid}. Only the window of the instance this plugin launched can be hidden or restored.`,
        );
      }
      return row;
    }
    const row = rows.find((one) => Number(one.pid) === Number(record.pid));
    if (row === undefined) {
      throw new BrowserWindowError(
        'BROWSER_WINDOW_NOT_FOUND',
        `the managed browser (pid ${record.pid}) has no visible top-level window right now — it may be minimised already, or still starting. Read the window list to see what is there.`,
      );
    }
    return row;
  };

  const describe = (row, record) => ({
    hwnd: Number(row.hwnd ?? 0),
    title: String(row.title ?? ''),
    process: String(row.process ?? ''),
    pid: Number(row.pid ?? 0),
    managedPid: Number(record.pid),
    hidden: record.hidden !== undefined && record.hidden !== null,
    ...(record.hidden?.at === undefined ? {} : { hiddenAt: record.hidden.at }),
  });

  return {
    /**
     * What the managed window looks like now.
     * @returns `{ status: 'ok', ...describe, note }`.
     */
    async state({ hwnd = 0 } = {}) {
      const record = requireRecord();
      const row = await pick(record, hwnd);
      const described = describe(row, record);
      return {
        status: 'ok',
        verified: true,
        ...described,
        note: described.hidden
          ? `this window was hidden by the plugin ${Math.max(0, now() - Number(record.hidden?.at ?? now()))} ms ago; \`restore\` brings it back`
          : 'the window is visible and belongs to the browser this plugin launched',
      };
    },

    /**
     * Minimise the managed window (the visible equivalent of "hide").
     * @returns `{ status: 'ok', ...describe, note }`.
     */
    async minimize({ hwnd = 0 } = {}) {
      const record = requireRecord();
      const row = await pick(record, hwnd);
      await uiact('minimize', Number(row.hwnd));
      // Only now is it a fact. An intention recorded before the worker answered would let a later
      // `restore` claim to undo something that never happened.
      record.hidden = { hwnd: Number(row.hwnd), at: now(), title: String(row.title ?? '') };
      return {
        status: 'ok',
        verified: true,
        ...describe(row, record),
        note: `the window "${row.title}" (hwnd ${row.hwnd}) was minimised; \`restore\` puts it back`,
      };
    },

    /**
     * Restore a window this plugin hid.
     * @param input.hwnd - the handle, when the caller names one.
     * @param input.allowForeign - restore a window this plugin did not hide (explicit).
     */
    async restore({ hwnd = 0, allowForeign = false } = {}) {
      const record = requireRecord();
      const row = await pick(record, hwnd);
      const hiddenHwnd = Number(record.hidden?.hwnd ?? 0);
      const target = Number(row.hwnd);
      if (hiddenHwnd === 0 || (hiddenHwnd !== 0 && hiddenHwnd !== target)) {
        if (allowForeign !== true) {
          throw new BrowserWindowError(
            'BROWSER_WINDOW_NOT_HIDDEN',
            `this plugin did not hide hwnd ${target}${hiddenHwnd === 0 ? '' : ` (it hid hwnd ${hiddenHwnd})`}. Restoring a window that was never hidden is really "raise whatever this is"; pass allow_foreign: true if that is what you mean.`,
          );
        }
      }
      await uiact('restore', target);
      record.hidden = null;
      return {
        status: 'ok',
        verified: true,
        ...describe(row, record),
        note: `the window "${row.title}" (hwnd ${target}) was restored`,
      };
    },

    /**
     * Run one operation by name.
     * @param op - 'state' | 'minimize' | 'restore'.
     * @param options - `{ hwnd, allowForeign }`.
     */
    async run(op, options = {}) {
      const operation = String(op ?? 'state').toLowerCase();
      if (operation === 'state') return await this.state(options);
      if (operation === 'minimize') return await this.minimize(options);
      if (operation === 'restore') return await this.restore(options);
      throw new BrowserWindowError('BAD_REQUEST', `unknown window operation "${op}" (this build understands: state, minimize, restore)`);
    },
  };
}
