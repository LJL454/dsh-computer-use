import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fail = (code, message) => Object.assign(new Error(message), { code, delivery: 'not_sent', actionSent: false });
const DEFAULT_SIGNERS = ['Microsoft Corporation', 'Google LLC', 'Google Inc'];
export function validateCdpIdentity(identity, { expectedPid = 0, publishers = DEFAULT_SIGNERS, expected = null } = {}) {
  if (!Number.isInteger(identity?.pid) || identity.pid <= 0 || !identity.creationTime || !identity.image || !/^[a-f0-9]{64}$/i.test(identity.sha256 ?? '')) throw fail('CDP_IDENTITY_UNAVAILABLE', 'the operating system did not supply a complete browser identity');
  if (expectedPid && identity.pid !== expectedPid) throw fail('CDP_PROCESS_MISMATCH', 'the debugging port belongs to another process');
  if (identity.signatureStatus !== 'Valid') throw fail('CDP_SIGNATURE_UNTRUSTED', 'Windows did not validate the browser executable signature chain');
  const organizations = String(identity.signerSubject ?? '').split(/,\s*/).filter(x => x.startsWith('O=')).map(x => x.slice(2));
  if (!organizations.some(x => publishers.includes(x))) throw fail('CDP_PUBLISHER_REFUSED', 'the signed browser publisher is not allowed by host configuration');
  if (expected && ['pid', 'creationTime', 'image', 'sha256', 'signerThumbprint'].some(key => expected[key] !== identity[key])) throw fail('CDP_IDENTITY_CHANGED', 'the browser process or executable changed; reconnect and observe again');
  return Object.freeze({ ...identity, trust: 'windows-authenticode-and-tcp-owner', physicalPresenceVerified: false });
}

export async function probeCdpIdentity(endpoint, { signal, timeoutMs = 10_000 } = {}) {
  // 方案 v2.1 §4.1：`browser/connection.mjs` 由**懒加载**负责（`index.js` 的 `loadBrowserRuntime`），
  // 这里静态 import 一个 `parseEndpoint` 就把它整包带进了启动路径（browser/connection 及其依赖），
  // `startup-performance-test.mjs` 的"未用浏览器引擎在挂载期不被 import"断言正是为此而在。
  // 采集函数本来就是 async，改成就地 await 一次动态导入即可，实现仍然只有一份。
  const { parseEndpoint } = await import('../browser/connection.mjs');
  const target = parseEndpoint(endpoint);
  if (process.platform !== 'win32') return Promise.reject(fail('CDP_IDENTITY_UNAVAILABLE', 'OS browser identity verification is currently implemented only on Windows'));
  return new Promise((resolve, reject) => {
    execFile(fileURLToPath(new URL('./cdp-identity.exe', import.meta.url)), [String(target.port)],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024, encoding: 'utf8', signal },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 350);
          reject(fail('CDP_IDENTITY_UNAVAILABLE', `OS identity probe failed (${error.code ?? error.name})${detail ? `: ${detail}` : ''}; browser control was not admitted`));
          return;
        }
        try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, '').trim())); }
        catch { reject(fail('CDP_IDENTITY_UNAVAILABLE', 'the OS identity probe returned invalid data')); }
      });
  });
}

export async function attestCdpIdentity(endpoint, policy = {}) {
  return validateCdpIdentity(await probeCdpIdentity(endpoint, policy), policy);
}

