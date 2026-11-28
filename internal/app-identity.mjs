/**
 * App identity and the "application → windows" view（方案 P0-5 第 1–2 步）.
 *
 * A window list is a flat list of *windows*, which is not the same thing as a list of
 * *applications*: one application can have several windows (two Notepad documents, a browser and
 * its devtools), and two different applications can share a process name (`chrome.exe` in the
 * user's profile and a packaged one). So folding has to be based on something stronger than the
 * process name:
 *
 *   * **the executable path, normalised** (`image`) is the primary identity. `C:\Apps\a\foo.exe`
 *     and `C:\Apps\b\foo.exe` are different applications even though both are `foo`.
 *   * **the AUMID** (when a caller has it) identifies a packaged application whose host process is
 *     shared (`ApplicationFrameHost`).
 *   * **the process name alone** is the fallback when the path cannot be read; the result says so
 *     (`unknownIdentity: true`) instead of pretending to be exact.
 *   * **a host process with no stronger identity is `unknown`** — `ApplicationFrameHost` hosting
 *     three UWP apps is three applications, not one.
 *
 * Folding never collapses two PIDs into one: same executable, two instances → one application entry
 * with two `processes[]`, each keeping its own pid and start time, so a caller can tell "the one I
 * launched" from "the one that was already open".
 */

/** Processes that host somebody else's UI; their identity is the hosted app, not themselves. */
export const HOST_PROCESSES = Object.freeze(new Set([
  'applicationframehost',
  'lockapp',
  'searchhost',
  'shellexperiencehost',
  'startmenuexperiencehost',
  'textinputhost',
  'widgets',
  'systemsettings',
]));

/**
 * Normalise an executable path for comparison.
 *
 * Windows paths compare case-insensitively, may arrive with the `\\?\` long-path prefix, and may
 * mix separators. All three would otherwise split one application into several entries.
 * @returns the normalised path, or '' when there is nothing usable.
 */
export function normaliseImagePath(value) {
  let path = String(value ?? '').trim();
  if (path === '') return '';
  if (path.startsWith('\\\\?\\')) path = path.slice(4);
  if (path.startsWith('\\??\\')) path = path.slice(4);
  path = path.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
  return path.toLowerCase();
}

const basenameOf = (path) => {
  const parts = String(path).split('\\');
  return parts[parts.length - 1] || path;
};

/**
 * The identity of the application a window belongs to.
 * @param row - a window row (`{ image, aumid, process, pid, ... }`).
 * @returns `{ key, basis, label, image, aumid, process, hostProcess, unknownIdentity, reason }`.
 */
export function appIdentityFor(row = {}) {
  const image = normaliseImagePath(row.image ?? row.path);
  const aumid = String(row.aumid ?? '').trim();
  const process = String(row.process ?? '').trim();
  const processKey = process.toLowerCase();
  if (image !== '') {
    return {
      key: `image:${image}`,
      basis: 'image',
      label: basenameOf(image),
      image,
      aumid,
      process,
      hostProcess: false,
      unknownIdentity: false,
      reason: '',
    };
  }
  if (aumid !== '') {
    return {
      key: `aumid:${aumid.toLowerCase()}`,
      basis: 'aumid',
      label: aumid,
      image: '',
      aumid,
      process,
      hostProcess: HOST_PROCESSES.has(processKey),
      unknownIdentity: false,
      reason: '',
    };
  }
  if (process !== '' && !HOST_PROCESSES.has(processKey)) {
    return {
      key: `process:${processKey}`,
      basis: 'process',
      label: process,
      image: '',
      aumid,
      process,
      hostProcess: false,
      unknownIdentity: true,
      reason: 'the executable path was not readable, so this entry groups by process name only — two applications with the same name would appear as one',
    };
  }
  return {
    key: 'unknown',
    basis: 'unknown',
    label: process || 'unknown',
    image: '',
    aumid,
    process,
    hostProcess: HOST_PROCESSES.has(processKey),
    unknownIdentity: true,
    reason: process === ''
      ? 'the process identity could not be read (it may have exited, or be one this session cannot open)'
      : `${process} hosts another application's UI, so this window's own identity is the app it hosts, which was not readable`,
  };
}

/** The window fields the grouped view keeps — the same ones the flat list already returns. */
export function windowRecord(row = {}) {
  const record = {
    hwnd: Number(row.hwnd ?? 0),
    title: String(row.title ?? ''),
    process: String(row.process ?? ''),
    pid: Number(row.pid ?? 0),
    x: Number(row.x ?? 0),
    y: Number(row.y ?? 0),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
    foreground: row.foreground === true,
  };
  if (String(row.image ?? '') !== '') record.image = String(row.image);
  if (String(row.startedAt ?? '') !== '') record.startedAt = String(row.startedAt);
  if (String(row.className ?? '') !== '') record.className = String(row.className);
  return record;
}

/**
 * Fold a flat window list into applications.
 *
 * @param rows - window rows.
 * @returns `{ apps, unknown, appCount, windowCount, unknownCount }`.
 */
export function foldWindowsByApp(rows = []) {
  const apps = new Map();
  const unknown = [];
  let windowCount = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    windowCount += 1;
    const identity = appIdentityFor(row);
    const record = windowRecord(row);
    if (identity.basis === 'unknown') {
      unknown.push({ ...record, identity });
      continue;
    }
    let app = apps.get(identity.key);
    if (app === undefined) {
      app = {
        key: identity.key,
        label: identity.label,
        basis: identity.basis,
        image: identity.image,
        aumid: identity.aumid,
        unknownIdentity: identity.unknownIdentity,
        reason: identity.reason,
        running: true,
        windowCount: 0,
        processes: [],
      };
      apps.set(identity.key, app);
    }
    let process = app.processes.find((one) => Number(one.pid) === Number(record.pid));
    if (process === undefined) {
      process = {
        pid: Number(record.pid),
        image: String(record.image ?? ''),
        startedAt: String(record.startedAt ?? ''),
        windowCount: 0,
        windows: [],
      };
      app.processes.push(process);
    }
    if (process.startedAt === '' && record.startedAt !== undefined) process.startedAt = String(record.startedAt);
    process.windows.push(record);
    process.windowCount += 1;
    app.windowCount += 1;
  }
  const list = [...apps.values()].sort((a, b) => b.windowCount - a.windowCount || a.label.localeCompare(b.label));
  for (const app of list) app.processes.sort((a, b) => a.pid - b.pid);
  return { apps: list, unknown, appCount: list.length, windowCount, unknownCount: unknown.length };
}
