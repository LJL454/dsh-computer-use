import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { sanitizeEnv } from './app-launch.mjs';

const run = promisify(execFile);
const refused = (code, reason) => ({ ok: false, code, reason, actionSent: false });
const apps = {
  chat: { title: 'ChatGPT', process: 'ChatGPT.exe', package: 'OpenAI.Codex', exe: ['app', 'ChatGPT.exe'] },
  paint: { title: '画图', process: 'mspaint.exe', package: 'Microsoft.Paint', exe: ['PaintApp', 'mspaint.exe'] },
};
function appKind(name) {
  if (/^(chatgpt|chatgpt\.exe)$/i.test(name)) return 'chat';
  if (/^(paint|画图|mspaint(?:\.exe)?)$/i.test(name)) return 'paint';
}

// One reply per line, in order. A dropped or timed-out request ends this companion so
// a delayed reply can never acknowledge the following keystroke or frame.
function channel(exe, kind, image, onEnd) {
  const args = [kind, image];
  if (kind.startsWith('sidebar-') && basename(process.execPath).toLowerCase() === 'deepseek harness.exe') args.push(process.execPath);
  const { env } = sanitizeEnv(process.env);
  const child = spawn(exe, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const pending = [];
  let ended = false;
  function end(error) {
    if (ended) return;
    ended = true;
    for (const p of pending.splice(0)) p.reject(error);
    child.stdin.destroy();
    child.kill();
    onEnd();
  }
  function response(timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => end(new Error('独立桌面应用无响应')), timeout);
      pending.push({ resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); } });
    });
  }
  const ready = response(30000);
  lines.on('line', line => {
    try { const reply = JSON.parse(line); pending.shift()?.resolve(reply); }
    catch (error) { end(error); }
  });
  child.once('error', end);
  child.stdin.once('error', end);
  const closed = new Promise(resolve => child.once('close', () => { end(new Error('独立应用已经退出')); resolve(); }));
  return { ready, closed, get alive() { return !ended; },
    async send(req) {
      if (ended) throw new Error('独立应用已经退出');
      const reply = response(req.op === 'takeover' ? 10000 : 6000);
      child.stdin.write(JSON.stringify(req) + '\n');
      return reply;
    },
    abort: () => end(new Error('任务已取消')),
  };
}

export function withPrivateDesktop(wts, { root, sessions, hub, active, policy, sidebarEnabled, resolveApp }) {
  let current;
  let opening = false;
  const owns = id => Boolean(id) && current?.id === id;
  const valid = r => r && current === r && !r.closing && active(r.owner, r.generation);
  function forget(r) {
    clearTimeout(r.layoutTimer);
    if (current !== r) return;
    current = undefined;
    if (r.id) sessions.close({ ownerSession: r.owner, environmentId: r.id, unsaved: false });
    hub.notifyLifecycle(r.owner);
  }
  async function finish(r) {
    if (r.closing) return r.closing;
    r.closing = (async () => {
      try { if (r.io?.alive) await r.io.send({ op: 'close' }); }
      catch { r.io?.abort(); }
      finally { if (r.io) await r.io.closed; forget(r); }
    })();
    return r.closing;
  }
  async function open(input) {
    if (opening || current || wts.occupied) return refused('ENV_BUSY', '已有后台应用正在打开或运行');
    opening = true;
    try {
      const hosted = input.backend === 'native-sidebar';
      if (!hosted && input.backend !== 'private-desktop') return await wts.open(input);
      const name = String(input.args?.app ?? '').trim();
      const kind = appKind(name) || (hosted && 'app');
      if (!kind) return refused('ENV_UNSUPPORTED', '独立桌面当前支持 ChatGPT 和原版画图');
      if (!sidebarEnabled()) return refused('ENV_UNSUPPORTED', '独立桌面需要启用 DSH 侧边栏应用小窗');
      if (input.args?.argv?.length || input.args?.profile === 'temporary') return refused('ENV_UNSUPPORTED', '此方式使用独立的持久资料和原版启动参数');
      const signal = input.exec?.signal;
      const info = apps[kind] ?? await resolveApp(name, signal);
      if (!info) return refused('ENV_UNSUPPORTED', '没有找到可独立启动的原版应用');
      const r = { kind, info, hosted, owner: input.ownerSession, generation: input.generation, task: input.taskId, manual: false, manualSeq: 0, edited: false };
      current = r;
      const cancel = () => { r.io?.abort(); forget(r); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
        let image = info.image;
        if (!image) {
          const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
          "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-AppxPackage -Name '"+info.package+"' | Select-Object -First 1 -ExpandProperty InstallLocation"],
          { windowsHide: true, signal, timeout: 10000 });
          const loc = stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
          if (loc) image = join(loc, ...info.exe);
          else if (kind === 'paint') {
            const classic = join(process.env.SystemRoot, 'System32', 'mspaint.exe');
            if (existsSync(classic)) image = classic;
          }
          if (!image) throw new Error('没有找到已安装的 ' + info.title);
        }
        await policy(input.exec, 'launch', kind, { ...info, image });
        await policy(input.exec, 'read', kind, { ...info, image });
        if (!valid(r) || signal?.aborted) throw new Error('任务已取消');
        r.io = channel(join(root, 'native/private-desktop/build/private-app.exe'), hosted ? 'sidebar-' + kind : kind, image, () => forget(r));
        const ready = await r.io.ready;
        if (!ready.ok) throw new Error(ready.error ?? '独立桌面启动失败');
        const first = await r.io.send({ op: 'frame', quality: 85 });
        if (!first.ok || !first.jpeg || !valid(r) || signal?.aborted) throw new Error(first.error ?? '未取得独立窗口画面或任务已取消');
        const bound = sessions.open({ ...input, host: { identity: { desktopName: ready.desktop, sessionId: ready.sessionId, pid: ready.pid },
          attestation: { verified: true, capabilities: { read: true, capture: true,
            write: { verified: hosted || kind === 'chat', note: hosted ? '原生窗口由人工操作' : kind === 'chat' ? '仅小窗人工输入聊天草稿' : '原版画图在非输入桌面只支持旁观' } } } } });
        if (!bound.ok) { await finish(r); return bound; }
        r.id = bound.environmentId;
        hub.notifyLifecycle(r.owner);
        return { ...bound, verified: true, result: { title: info.title, viewer: 'sidebar', backend: input.backend, pid: ready.pid,
          manualInput: hosted ? 'native-window' : kind === 'chat' ? 'chat-draft' : 'unavailable', parentSessionId: ready.sessionId } };
      } catch (error) { await finish(r); return refused('ENV_UNSUPPORTED', error.message); }
      finally { signal?.removeEventListener('abort', cancel); }
    } finally { opening = false; }
  }
  async function frame(r, quality) {
    if (!valid(r)) return null;
    const reply = await r.io.send({ op: 'frame', quality }).catch(() => null);
    if (!valid(r)) return null;
    if (!reply?.ok) {
      if (reply?.code === 'WINDOW_CLOSED') void finish(r);
      else if (r.manual && reply?.manual === false) { r.manual = false; hub.notifyLifecycle(r.owner); }
      return null;
    }
    return { bytes: Buffer.from(reply.jpeg, 'base64'), width: reply.width, height: reply.height, x: 0, y: 0, app: r.info.title };
  }
  async function close(input) {
    const r = current;
    if (!owns(input.environmentId) || r.owner !== input.ownerSession) return refused('ENV_NOT_OWNER', '环境不属于当前会话');
    if (r.edited && !(input.force === true || input.args?.force === true)) {
      if (r.hosted) return { ...refused('APP_UNSAVED', '接管过的窗口可能有未保存的内容。请先保存，或确认关闭。'), keptOpen: true, forceAllowed: true };
      const draft = await r.io.send({ op: 'draft' }).catch(() => null);
      if (!draft?.ok || draft.dirty) return { ...refused('APP_UNSAVED', '聊天输入框可能有未发送的草稿。确认关闭后退出独立窗口。'), keptOpen: true, forceAllowed: true };
    }
    await finish(r);
    return { ok: true, code: 'ENV_OK', closed: true, environmentId: r.id };
  }
  function sidebarSession(owner) {
    const r = current;
    if (!r?.id || r.owner !== owner || !valid(r)) return wts.sidebarSession(owner);
    return { meta: { active: true, instanceId: r.id, title: r.info.title + (r.hosted ? '' : r.kind === 'chat' ? ' · 草稿输入' : ' · 仅旁观'),
      viewer: 'sidebar', nativeHosted: r.hosted, interactive: r.hosted || r.kind === 'chat', manual: r.manual, privateSignIn: r.needsLogin === true, captureBackend: r.hosted ? 'native-sidebar' : 'private-desktop' },
      healthy: () => valid(r) && r.io.alive,
      capture: (q, viewing) => viewing() && !(r.hosted && r.manual) ? frame(r, q) : null,
      async control(event) {
        if (!valid(r)) return { ok: false };
        if (event.type === 'closeApp') return close({ ownerSession: owner, environmentId: r.id, force: event.force });
        if (r.hosted) {
          if (!['takeover','return','layout'].includes(event.type) || event.instanceId !== r.id) return { ok: false };
          if (event.type === 'layout' && !r.manual) return { ok: false };
          clearTimeout(r.layoutTimer);
          const seq = ++r.manualSeq;
          const reply = await r.io.send({ op: event.type, slot: r.id });
          if (r.manualSeq !== seq || !valid(r)) return reply;
          const wasManual = r.manual;
          r.manual = reply.manual === true;
          if (r.manual) {
            r.edited = true;
            r.layoutTimer = setTimeout(async () => {
              if (!r.manual || !valid(r) || r.manualSeq !== seq) return;
              const retSeq = ++r.manualSeq;
              const parked = await r.io.send({ op: 'return' }).catch(() => null);
              if (r.manualSeq !== retSeq || !valid(r)) return;
              if (parked?.ok === true || !r.io.alive) {
                r.manual = false;
                hub.notifyLifecycle(r.owner);
              }
            }, 5000).unref();
          }
          if (event.type === 'layout' && wasManual !== r.manual) hub.notifyLifecycle(r.owner);
          return reply;
        }
        if (r.kind !== 'chat') return { ok: false, error: '此版本画图只支持旁观' };
        if (event.type === 'takeover' || event.type === 'return') {
          const login = event.type === 'takeover' && r.needsLogin && event.signIn === true;
          const reply = await r.io.send({ op: login ? 'login' : event.type });
          r.needsLogin = reply.needsLogin === true;
          r.manual = valid(r) && reply.manual === true;
          return { ...reply, manual: r.manual };
        }
        if (!r.manual || event.type !== 'input') return { ok: false };
        const p = event.params ?? {};
        if (['pointerUp','pointerMove','move'].includes(p.action)) return { ok: true };
        if (p.action === 'pointerDown' && [p.x,p.y].every(v => Number.isInteger(v) && v >= 0 && v <= 100000)) return r.io.send({ op: 'focus', x: p.x, y: p.y });
        if (!['type','key'].includes(p.action)) return { ok: false, error: '当前支持聊天草稿输入' };
        if (p.action === 'type' && (typeof p.text !== 'string' || p.text.length > 65536)) return { ok: false };
        const reply = await r.io.send(p.action === 'type' ? { op: 'text', text: p.text } : { op: 'key', key: p.keys ?? p.key });
        if (reply.ok) r.edited = true;
        return reply;
      } };
  }
  const manualOnly = () => refused('ENV_UNSUPPORTED', '此独立桌面由 DSH 小窗接管，当前操作可在小窗中完成');
  return { ...wts, open, sidebarSession, owns: id => owns(id) || wts.owns(id),
    privateBinding(owner, id, generation) { return owns(id) && current.owner === owner && current.generation === generation && valid(current) && current.io.alive; },
    state: i => owns(i.environmentId) ? sessions.state(i) : wts.state(i),
    close: i => owns(i.environmentId) ? close(i) : wts.close(i),
    watch: i => owns(i.environmentId) ? (current.owner === i.sessionId && !i.signal?.aborted ? frame(current, 92) : null) : wts.watch(i),
    capture: async i => owns(i.environmentId) ? (current.owner === i.sessionId && !i.signal?.aborted ? (await frame(current, 92))?.bytes : null) : wts.capture(i),
    step: i => owns(i.environmentId) ? manualOnly() : wts.step(i),
    deliver: i => owns(i.environmentId) ? manualOnly() : wts.deliver(i),
    release: i => owns(i.environmentId) ? { ok: true, releaseConfirmed: true, released: [] } : wts.release(i),
    runtime: owner => current?.id && current.owner === owner ? { backend: current.hosted ? 'native-sidebar' : 'private-desktop', verified: Boolean(valid(current)), reason: current.hosted ? '侧栏承载的原版窗口' : '独立桌面中的原版应用' } : wts.runtime(owner),
    async stop(owner, task, opts) {
      const r = current;
      if (r && (!owner || r.owner === owner) && (task === undefined || task === r.task || r.task === 'task') && !(opts?.respectManual && r.manual)) await finish(r);
      await wts.stop(owner, task, opts);
    } };
}
