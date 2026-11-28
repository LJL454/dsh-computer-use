/**
 * Zero-deepcopy live progress summary for `/computer-use/state` and the diagnostics panel.
 * Reads live state directly from execution, writeLog, guestBridge, headless, and acceptance.
 */

export function createProgressView() {
  function read({ sessionId = '', sources = {} } = {}) {
    const sid = String(sessionId ?? '');
    const steps = [];
    const notes = [];

    const execSnap = typeof sources.execution?.snapshot === 'function' ? sources.execution.snapshot(sid) : null;
    if (execSnap && typeof execSnap === 'object') {
      const state = execSnap.state === 'busy' ? 'running'
        : execSnap.state === 'stopping' ? 'paused'
        : execSnap.state === 'stopped' ? 'done'
        : null;
      if (state) {
        steps.push({
          phase: 'execution',
          state,
          label: state === 'running' ? '正在执行动作' : state === 'paused' ? '正在停止动作' : '动作已停止',
          evidence: String(execSnap.currentTool || execSnap.reason || execSnap.state || ''),
        });
      }
    }

    const headlessSnap = typeof sources.headless?.snapshot === 'function' ? sources.headless.snapshot() : null;
    if (Array.isArray(headlessSnap?.instances)) {
      for (const inst of headlessSnap.instances) {
        if (sid && inst.sessionId && inst.sessionId !== sid) continue;
        if (inst.state === 'closed') continue;
        steps.push({
          phase: 'browser',
          state: inst.state === 'ready' ? 'done' : inst.state === 'failed' ? 'failed' : 'running',
          label: `后台浏览器 (${inst.instanceId || 'headless'})`,
          evidence: String(inst.state || ''),
        });
      }
    }

    const guestList = typeof sources.guest?.list === 'function' ? sources.guest.list() : [];
    for (const conn of Array.isArray(guestList) ? guestList : []) {
      if (conn.state === 'closed') continue;
      steps.push({
        phase: 'guest',
        state: conn.connectionHealthy ? 'running' : 'paused',
        label: `后台应用会话 (${conn.connectionId || 'guest'})`,
        evidence: String(conn.state || ''),
      });
    }

    const acc = sources.acceptance;
    if (acc && typeof acc === 'object' && acc.summary) {
      const fail = Number(acc.summary.fail ?? 0);
      const pass = Number(acc.summary.pass ?? 0);
      const total = Number(acc.summary.total ?? 0);
      steps.push({
        phase: 'acceptance',
        state: fail > 0 ? 'failed' : pass > 0 ? 'done' : 'paused',
        label: '环境验收自检',
        evidence: `PASS ${pass} / FAIL ${fail} / TOTAL ${total}`,
      });
    }

    let running = 0;
    let paused = 0;
    let failed = 0;
    let done = 0;
    for (const s of steps) {
      if (s.state === 'running') running += 1;
      else if (s.state === 'paused') paused += 1;
      else if (s.state === 'failed') failed += 1;
      else if (s.state === 'done') done += 1;
    }

    return {
      steps,
      percent: null,
      summary: { running, paused, failed, done },
      notes,
    };
  }

  return { read };
}
