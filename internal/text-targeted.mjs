/**
 * 方案 §7.4：什么情况下"只读文本"可以由 worker 的**定向**文本读回答。
 *
 * 背景：`computer_observe` 的 text 组件原先一定先走一次 `uitree`（整树采样），再把树丢掉、只留文本。
 * worker 里早就有 `uitext`（`TextCommand.Run`）：按 selector 找到那一个元素、读它的文本，不采整树。
 *
 * 但这两件事只有在一个很窄的交集里是同一个问题：
 *
 *   - **只有文本**：`include` 恰好是 `['text']`。和截图/窗口列表一起要时，省下的那棵树本来就不在
 *     预算上，换路径只是让两条 lane 的记账互相牵扯。
 *   - **只问 document**：`text` 里只要 `document: true`。`focused`/`selection`/`selected` 读的是
 *     焦点控件、选区、选中项——定向读答不了它们，接过去就是用不完整的数据冒充等价。
 *   - **selector 而不是 ref**：`ref` 形式要主 worker 的描述符与 runtimeId（另一条路径），
 *     这里不假装能解析它。
 *   - **有窗口**：没有 hwnd 就没有"那个控件"可言。
 *
 * 任何一条不满足就返回 false，调用方按原来的整树路径读——这只是一个更便宜的同义路径，
 * 不是一次语义改动。
 *
 * @param options.include - the normalised `include` list of the observation.
 * @param options.text - the `text` fields the caller asked for.
 * @param options.textTarget - `text_target`, if any.
 * @param options.windowHwnd - the resolved window handle.
 * @returns whether the targeted text read can stand in for the tree sample.
 */
export function shouldUseTargetedText({ include = [], text = null, textTarget = null, windowHwnd = 0 } = {}) {
  if (!(Number(windowHwnd) > 0)) return false;
  const wanted = new Set(Array.isArray(include) ? include.map((one) => String(one)) : []);
  if (wanted.size !== 1 || wanted.has('text') !== true) return false;
  if (text === null || typeof text !== 'object' || Array.isArray(text)) return false;
  if (text.document !== true) return false;
  if (text.focused === true || text.selection === true || text.selected === true) return false;
  if (textTarget === null || typeof textTarget !== 'object' || Array.isArray(textTarget)) return false;
  if (typeof textTarget.ref === 'string') return false;
  return [textTarget.automation_id, textTarget.name, textTarget.control_type, textTarget.class_name]
    .some((value) => typeof value === 'string' && value !== '');
}
