/** Description-only compaction preserves all advertised runtime constraints. */
export const BATCH_OPTION_KEYS = Object.freeze(['wait_for', 'state', 'evidence', 'stop_on_window_change', 'expected_transitions']);

/**
 * `interaction_mode` 的契约（方案 v2 §4.3/§6.1），由 `describeBatch` 渲染进 `computer_help` topic `batch`。
 *
 * 三件事必须逐字对得上 `index.js` 的实现，因为模型就按这段理解默认值：
 *
 *   * 它只是**这一次调用**的执行预设，不是会话开关，也不是永久状态；
 *   * `game` 只补缺省值（`screenshot: true`、`settle_ms: 0`，以及**只在既没给 `stable` 也没给
 *     `stability_ms` 时**才 `stable: false` + `stability_ms: 0`），显式参数永远优先，`steps` 不动；
 *   * 不降推理强度、不换模型、不开调试端口——那三件不在这个参数的能力范围内，写进来就是撒谎。
 */
export const INTERACTION_PRESET_HELP = Object.freeze([
  '`interaction_mode` — an execution preset for **this one call**, not a session switch and not a mode you turn on:',
  '',
  '  · \'normal\' (default): every default stays exactly what the schema says.',
  '  · \'game\': fills in only what you left out — `screenshot: true`, `settle_ms: 0`, and, only when neither',
  '    `stable` nor `stability_ms` was given, `stable: false` with `stability_ms: 0`.',
  '  · An explicit argument always wins, and `steps` are unchanged: no click is added, no requested state is dropped.',
  '  · Nothing is remembered — the next call that omits it is an ordinary call again.',
  '  · It does not lower the model\'s reasoning effort, switch the model, or open a debug port.',
].join('\n'));

function shortenDescriptions(node, topic) {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(value => shortenDescriptions(value, topic));
  return Object.fromEntries(Object.entries(node).map(([key, value]) => {
    if (key !== 'description' || typeof value !== 'string') return [key, shortenDescriptions(value, topic)];
    const clean = value.replace(/\s+/g, ' ').trim();
    const stop = clean.search(/[。；;]/u);
    const first = (stop > 0 ? clean.slice(0, stop + 1) : clean).slice(0, 96);
    const shortened = first + (first.length < clean.length ? '…' : '') + ' Full semantics: `computer_help` topic `' + topic + '`.';
    return [key, Buffer.byteLength(shortened, 'utf8') < Buffer.byteLength(value, 'utf8') ? shortened : value];
  }));
}
export function compactStepsSchema(parameters) {
  if (!parameters || typeof parameters !== 'object') return parameters;
  if (parameters.steps) return { ...parameters, steps: shortenDescriptions(parameters.steps, 'steps') };
  if (parameters.properties?.steps) return { ...parameters, properties: { ...parameters.properties, steps: shortenDescriptions(parameters.properties.steps, 'steps') } };
  return parameters;
}
export function compactBatchOptions(parameters) {
  if (!parameters || typeof parameters !== 'object') return parameters;
  const nested = parameters.properties && parameters.type === 'object';
  const fields = nested ? parameters.properties : parameters;
  const compact = { ...fields };
  for (const key of BATCH_OPTION_KEYS) if (fields[key]) compact[key] = shortenDescriptions(fields[key], 'batch');
  return nested ? { ...parameters, properties: compact } : compact;
}
function describeFields(schema) {
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return Object.entries(schema?.properties ?? {}).map(([key, value]) => {
    const flag = required.has(key) || value.required === true ? '' : '?';
    return '- ' + key + flag + ': ' + (value.type ?? 'any');
  }).join('\n');
}
function schemaBlock(schema) {
  return '\n\nFull schema (including constraints):\n\n```json\n' + JSON.stringify(schema, null, 2) + '\n```';
}
export function describeSteps(parameters) {
  const steps = parameters?.properties?.steps ?? parameters?.steps;
  if (!steps?.items) return 'This build advertises no step catalog: `computer_actions` has no `steps` schema to describe.';
  const variants = steps.items.oneOf ?? steps.items.anyOf;
  const lines = ['# Steps that `computer_actions` accepts', '', '`?` marks an optional field.'];
  if (Array.isArray(variants)) {
    for (const item of variants) lines.push('\n## ' + (item.properties?.action?.enum?.join(' | ') ?? item.properties?.action?.const ?? 'variant'), describeFields(item));
  } else {
    lines.push('', 'Actions: ' + (steps.items.properties?.action?.enum ?? []).join(', '), '', describeFields(steps.items));
  }
  return lines.join('\n') + schemaBlock(steps);
}
export function describeBatch(parameters) {
  const fields = parameters?.properties ?? parameters ?? {};
  const batch = Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'steps'));
  // 方案 v2 §4.3/§6.1：`interaction_mode` 的说明只在 schema **真的声明了它**时出现。帮助里写一个当前
  // 构建没有的参数，模型就会照着传，然后收一次 BAD_REQUEST——那比"帮助里没有这一段"更贵。
  // 这段文字是 4 行契约，不是一份游戏指南：核心规则与两个例子在 `computer_help` topic `workflow`。
  const preset = fields.interaction_mode === undefined ? '' : '\n\n' + INTERACTION_PRESET_HELP;
  return '# Batch-level options on `computer_actions`\n\nThese apply to the whole call; see topic `steps` for individual actions.' + preset + schemaBlock(batch);
}
