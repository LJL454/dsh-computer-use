import { createRequire } from 'node:module';
import { resolveHostEntry } from './host-packages.mjs';

const DESKTOP_READOBJECTS = 1;
const UOI_NAME = 2;
const WTS_CONNECT_STATE = 8;

let desktop;
let sessions;

function desktopBindings() {
  if (desktop !== undefined) return desktop;
  desktop = null;
  if (process.platform !== 'win32') return desktop;
  try {
    const require = createRequire(resolveHostEntry('@deepseek-ai/dsh-tools') ?? import.meta.url);
    const ffi = require('koffi');
    const user = ffi.load('user32.dll');
    desktop = {
      ffi,
      open: user.func('void * __stdcall OpenInputDesktop(uint32_t flags, int inherit, uint32_t access)'),
      close: user.func('int __stdcall CloseDesktop(void *desktop)'),
      foreground: user.func('uintptr_t __stdcall GetForegroundWindow()'),
      cursor: user.func('int __stdcall GetPhysicalCursorPos(void *point)'),
      name: user.func('int __stdcall GetUserObjectInformationW(void *handle, int index, void *data, uint32_t bytes, _Out_ uint32_t *needed)'),
    };
  } catch {
    // Older hosts may lack the bundled FFI. Their worker and WTS probes still handle these reads.
  }
  return desktop;
}

export function readInputDesktop() {
  const api = desktopBindings();
  if (!api) return null;
  const handle = api.open(0, 0, DESKTOP_READOBJECTS);
  if (handle) api.close(handle);
  return {
    interactive: Boolean(handle),
    foregroundHwnd: Number(api.foreground()),
    note: handle ? '' : 'the workstation is locked or a secure (UAC) prompt owns the input desktop',
  };
}

export function readDesktopCursor() {
  const api = desktopBindings();
  if (!api) return null;
  const point = Buffer.alloc(8);
  return api.cursor(point) ? { x: point.readInt32LE(0), y: point.readInt32LE(4) } : null;
}

function sessionBindings(ffi) {
  if (sessions !== undefined) return sessions;
  sessions = null;
  try {
    const wts = ffi.load('wtsapi32.dll');
    const kernel = ffi.load('kernel32.dll');
    const processSession = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t *id)');
    const parent = [0];
    if (!processSession(process.pid, parent) || parent[0] === 0) return sessions;
    sessions = {
      parent: parent[0],
      child: wts.func('int __stdcall WTSGetChildSessionId(_Out_ uint32_t *id)'),
      query: wts.func('int __stdcall WTSQuerySessionInformationW(void *server, uint32_t session, int info, _Out_ void **data, _Out_ uint32_t *bytes)'),
      free: wts.func('void __stdcall WTSFreeMemory(void *data)'),
    };
  } catch {
    // WTS child-session APIs are optional on Windows.
  }
  return sessions;
}

function connectionState(ffi, wts, id) {
  const data = [null];
  const size = [0];
  if (!wts.query(null, id, WTS_CONNECT_STATE, data, size)) return -1;
  try {
    return data[0] && size[0] >= 4 ? ffi.decode(data[0], 'int') : -1;
  } finally {
    if (data[0]) wts.free(data[0]);
  }
}

export function readConnectedChild() {
  const api = desktopBindings();
  const wts = api && sessionBindings(api.ffi);
  if (!wts) return null;

  const handle = api.open(0, 0, DESKTOP_READOBJECTS);
  if (!handle) return { ok: false, reason: '父会话的输入桌面不可用' };
  try {
    const data = Buffer.alloc(256);
    const needed = [0];
    if (!api.name(handle, UOI_NAME, data, data.length, needed)) return null;
    const name = data.toString('utf16le', 0, needed[0]).replace(/\0+$/, '');
    if (!name) return null;
    if (/^(?:winlogon|sas$)/i.test(name)) return { ok: false, reason: '父会话的安全桌面已激活' };
  } finally {
    api.close(handle);
  }

  const parentState = connectionState(api.ffi, wts, wts.parent);
  // Match the parent probe's classification. The child must be active or connected.
  if (parentState < 0 || parentState > 3) return { ok: false, reason: '父会话未连接' };
  const child = [0];
  if (!wts.child(child) || child[0] === 0 || child[0] === 0xffffffff || child[0] === wts.parent) {
    return { ok: false, reason: '没有可核实的活动子会话' };
  }
  const childState = connectionState(api.ffi, wts, child[0]);
  return childState === 0 || childState === 1
    ? { ok: true, parent: wts.parent, child: child[0] }
    : { ok: false, reason: '子会话未连接' };
}
