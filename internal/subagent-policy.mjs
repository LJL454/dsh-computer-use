import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const SUBAGENT_POLICY_DEFAULTS = Object.freeze({
  enabled: false,
  grantScope: 'follow-parent',
  concurrencyPolicy: 'queue',
  queueTimeoutMs: 15_000,
  maxDelegationDepth: 3,
});

function normalize(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('子代理设置必须是对象。');
  const values = {};
  for (const [key, value] of Object.entries(patch)) {
    if ((key === 'enabled' && typeof value === 'boolean') ||
        (key === 'grantScope' && ['follow-parent', 'per-session-opt-in'].includes(value)) ||
        (key === 'concurrencyPolicy' && ['queue', 'fail-fast'].includes(value)) ||
        (key === 'queueTimeoutMs' && Number.isInteger(value) && value > 0 && value <= 15_000) ||
        (key === 'maxDelegationDepth' && Number.isInteger(value) && value >= 1 && value <= 5)) {
      values[key] = value;
    } else {
      throw new TypeError('无效的子代理设置 ' + key);
    }
  }
  return values;
}

export function createSubagentPolicyStore(filePath) {
  let values = SUBAGENT_POLICY_DEFAULTS;
  try {
    const document = JSON.parse(readFileSync(filePath, 'utf8'));
    if (document.schemaVersion === 1) values = { ...values, ...normalize(document.values) };
  } catch {
    // A missing or unreadable policy never grants access.
  }
  return {
    get current() { return { ...values }; },
    save(patch) {
      const next = { ...values, ...normalize(patch) };
      mkdirSync(dirname(filePath), { recursive: true });
      const temporary = filePath + '.tmp';
      writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, values: next }, null, 2) + '\n', 'utf8');
      renameSync(temporary, filePath);
      values = next;
      return { ...values };
    },
  };
}
