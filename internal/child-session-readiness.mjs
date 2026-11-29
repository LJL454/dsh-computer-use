import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const guidance = {
  checking: '正在检测应用后台环境。网页后台与主桌面照常可用。',
  ready: '应用后台已就绪。',
  needs_setup: '可在「设置 → 电脑控制插件 → 常规与权限」配置应用后台，或通过主桌面审批继续。',
  needs_admin_restart: 'Windows 子会话已开启。请以管理员身份重启 DeepSeek Harness，或通过主桌面审批继续。',
  unsupported: '当前 Windows 环境无法使用应用后台。网页后台与主桌面照常可用。',
};

export function appBackgroundStatus(report) {
  if (!report?.ok || !report.supportedByBuild || !report.mstscaxPresent || !report.isInteractive) return 'unsupported';
  if (report.termServiceStatus === 'Unavailable' || report.termServiceStartType === 'Unknown') return 'unsupported';
  if (!report.childSessionsEnabled || report.termServiceStartType === 'Disabled') return 'needs_setup';
  return report.isElevated || report.brokerRunning ? 'ready' : 'needs_admin_restart';
}

export function shouldAdvertiseAppBackground(mode, status) {
  return mode === 'app-background' || (mode === 'background' && status === 'ready');
}

export function shouldUseForegroundFallback(mode, status, activeChild) {
  return mode === 'background' && status !== 'ready' && !activeChild;
}

export function childSessionError(message) {
  const detail = String(message ?? '');
  if (/WTS_ENABLE_CHILD_SESSIONS/i.test(detail)) return guidance.needs_setup;
  if (/Administrator membership is required|RUNEX_ACCESS_DENIED|Access is denied/i.test(detail)) return guidance.needs_admin_restart;
  if (/WTS_LOCAL_CONNECTION_TIMEOUT|WTS_LOCAL_LOGON_FAILED|WTS_SIGN_IN_CANCELLED/i.test(detail)) {
    return 'Windows 子会话登录未完成。请完成 Windows 登录，或切换到「主桌面模式」继续。';
  }
  return detail;
}

export function createChildSessionReadiness({ exe, ttl = 60_000, onChange, invoke = async (action) => {
  const { stdout } = await run(exe, [`--${action}`], {
    windowsHide: true,
    ...(action === 'status' ? { timeout: 3_000 } : {}),
  });
  return JSON.parse(stdout);
} } = {}) {
  let value = { status: 'checking', message: guidance.checking };
  let expires = 0;
  let reading;
  let setup;

  function update(report) {
    const status = appBackgroundStatus(report);
    const previous = value.status;
    value = { ...report, status, message: report?.ok === false && report.message ? report.message : guidance[status] };
    expires = Date.now() + ttl;
    if (previous !== status) onChange?.(value);
    return value;
  }

  function read({ refresh = false } = {}) {
    if (reading) return reading;
    if (!refresh && Date.now() < expires) return Promise.resolve(value);
    reading = Promise.resolve().then(() => invoke('status'))
      .catch(error => ({ ok: false, message: '无法读取应用后台环境。网页后台和主桌面照常可用。', code: error.code }))
      .then(update).finally(() => { reading = undefined; });
    return reading;
  }

  function configure(action) {
    if (action !== 'enable' && action !== 'disable') throw new TypeError('请选择 enable 或 disable。');
    if (setup) return setup.action === action ? setup.promise : Promise.resolve({ ok: false, code: 'SETUP_BUSY', message: '应用后台配置正在进行。', appBackground: value });
    const promise = (async () => {
      const before = await read({ refresh: true });
      if (before.status === 'unsupported' || before.inAdminGroup === false) {
        return { ok: false, code: 'SETUP_UNAVAILABLE', message: before.inAdminGroup === false ? '当前 Windows 账号不属于管理员组。' : before.message, appBackground: before };
      }
      let result;
      try { result = await invoke(action); }
      catch (error) { result = { ok: false, code: error.code, message: '无法完成应用后台配置。' }; }
      if (reading) await reading;
      const appBackground = result.cancelled ? value : await read({ refresh: true });
      return { ...result, appBackground };
    })().finally(() => { setup = undefined; });
    setup = { action, promise };
    return promise;
  }

  return { current: () => value, read, configure, get disabling() { return setup?.action === 'disable'; } };
}
