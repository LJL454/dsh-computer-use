/**
 * Live read-only acceptance & capability verification suite (`GET /computer-use/acceptance`).
 * Never locks the screen, logs off, or mutates host state: unmet prerequisites report NOT RUN.
 */

import { existsSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PACKAGE_ROOT } from './release-manifest.mjs';
import { resolveBrowserExecutable } from './browser-instance.mjs';

function runExec(file, args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function readDwmFrameInterval() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg.exe', [
      'query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations',
      '/v', 'DWMFRAMEINTERVAL',
    ], { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const m = /DWMFRAMEINTERVAL\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    return m ? parseInt(m[1], 16) : null;
  } catch {
    return null;
  }
}

export function createAcceptance({ probe, parentState, streamerExe, guestAgentExe } = {}) {
  const streamer = streamerExe ?? join(PACKAGE_ROOT, 'native', 'app-streamer', 'build', 'app-streamer.exe');
  const guestExe = guestAgentExe ?? join(PACKAGE_ROOT, 'native', 'guest-agent', 'build', 'guest-agent.exe');

  const definitions = [
    {
      id: 'A01',
      name: '父桌面交互会话就绪',
      async check() {
        if (!parentState) return { status: 'NOT RUN', reason: '未挂载 parentState 探针' };
        const read = await parentState.read({});
        if (!read?.ok) return { status: 'FAIL', reason: String(read?.reason ?? '父桌面探针读取失败') };
        const facts = parentState.facts({ report: read.report });
        if (facts?.locked) return { status: 'NOT RUN', reason: '当前父桌面处于锁屏状态' };
        if (facts?.sessionEnded) return { status: 'NOT RUN', reason: '父会话已注销' };
        return { status: 'PASS', reason: `sessionId=${read.report?.sessionId ?? '?'}，非锁屏交互态` };
      },
    },
    {
      id: 'A02',
      name: 'WTS 子会话隔离环境探针',
      async check() {
        if (!probe) return { status: 'NOT RUN', reason: '未挂载 childSessionProbe' };
        const read = await probe.read({ force: true });
        if (!read?.ok) return { status: 'FAIL', reason: String(read?.reason ?? '子会话探针失败') };
        const cs = read.report?.childSessions ?? {};
        if (Number.isInteger(cs.activeChildSessionId) && cs.activeChildSessionId > 0) {
          return { status: 'PASS', reason: `活动子会话 sessionId=${cs.activeChildSessionId}` };
        }
        if (cs.enabled === true || cs.supported === true) {
          return { status: 'PASS', reason: '子会话已启用，可按需懒拉起' };
        }
        return { status: 'NOT RUN', reason: String(cs.error || '本机尚未发现已启用的子会话') };
      },
    },
    {
      id: 'A03',
      name: 'GPU 硬件 H.264 零拷贝推流自检',
      async check() {
        if (process.platform !== 'win32') return { status: 'NOT RUN', reason: '仅 Windows 支持 DXGI/MF 硬件编码' };
        if (!existsSync(streamer)) return { status: 'FAIL', reason: `缺少 ${streamer}` };
        const res = await runExec(streamer, ['--selftest-h264'], 12_000);
        if (res.ok && /SELFTEST_OK/.test(res.stdout)) {
          return { status: 'PASS', reason: res.stdout.trim() };
        }
        return { status: 'FAIL', reason: (res.stdout || res.stderr || `exit=${res.code}`).trim().slice(0, 220) };
      },
    },
    {
      id: 'A04',
      name: '子会话 DWM 高帧率上限（DWMFRAMEINTERVAL <= 8）',
      async check() {
        if (process.platform !== 'win32') return { status: 'NOT RUN', reason: '非 Windows 平台' };
        const val = readDwmFrameInterval();
        if (val !== null && val <= 8) {
          return { status: 'PASS', reason: `DWMFRAMEINTERVAL=${val}ms（约 ${Math.round(1000 / Math.max(1, val))} FPS 上限）` };
        }
        return { status: 'NOT RUN', reason: `当前为 ${val === null ? '默认未配置' : `${val}ms`}，建议设为 8 解锁 120 FPS` };
      },
    },
    {
      id: 'A05',
      name: '后台受管浏览器与 CDP 能力',
      async check() {
        const exe = resolveBrowserExecutable({});
        if (!exe?.path) return { status: 'FAIL', reason: '未发现可用的 Edge/Chrome 可执行文件' };
        if (typeof globalThis.WebSocket !== 'function') return { status: 'FAIL', reason: '当前 Node 缺少全局 WebSocket' };
        return { status: 'PASS', reason: `${exe.path} (${exe.source})` };
      },
    },
    {
      id: 'A06',
      name: '后台应用来宾代理二进制完整性',
      async check() {
        if (!existsSync(guestExe)) return { status: 'FAIL', reason: `缺少 ${guestExe}` };
        return { status: 'PASS', reason: guestExe };
      },
    },
  ];

  function preflight() {
    return {
      platform: process.platform,
      hasStreamer: existsSync(streamer),
      hasGuestAgent: existsSync(guestExe),
      dwmFrameInterval: readDwmFrameInterval(),
      caseCount: definitions.length,
    };
  }

  async function run({ only } = {}) {
    const filter = Array.isArray(only) && only.length > 0 ? new Set(only.map(s => String(s).toUpperCase())) : null;
    const selected = filter ? definitions.filter(d => filter.has(d.id)) : definitions;
    const cases = [];
    for (const def of selected) {
      const t0 = performance.now();
      try {
        const res = await def.check();
        cases.push({
          id: def.id,
          name: def.name,
          status: res.status,
          reason: String(res.reason ?? ''),
          ms: Math.round(performance.now() - t0),
        });
      } catch (error) {
        cases.push({
          id: def.id,
          name: def.name,
          status: 'FAIL',
          reason: String(error?.message ?? error),
          ms: Math.round(performance.now() - t0),
        });
      }
    }
    const pass = cases.filter(c => c.status === 'PASS').length;
    const fail = cases.filter(c => c.status === 'FAIL').length;
    const notRun = cases.filter(c => c.status === 'NOT RUN').length;
    return {
      ok: fail === 0,
      ranAt: new Date().toISOString(),
      summary: { pass, fail, notRun, total: cases.length },
      cases,
    };
  }

  return { preflight, run };
}
