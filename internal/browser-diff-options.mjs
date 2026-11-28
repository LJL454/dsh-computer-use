/**
 * Resolve the AX-diff switch（方案 P2-1 第 6 步）.
 *
 * Two spellings exist because two generations of callers do: `diff` (the explicit one) and
 * `disable_diffing` (the older boolean, phrased the other way round). Three rules keep them from
 * becoming a source of ambiguity:
 *
 *   * **explicit wins over the default**, in either spelling;
 *   * **both given and agreeing** is fine (`diff: false, disable_diffing: true`);
 *   * **both given and disagreeing** is refused — picking one silently would make the caller's
 *     "full tree, please" depend on argument order.
 *
 * The default itself is a migration switch: `auto` turns diffing on for callers who do not name it,
 * while the shipped default stays `off` so upgrading a deployment does not change what its existing
 * prompts receive. The report/status name both, so the flip is a decision rather than a surprise.
 */

export class DiffOptionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiffOptionError';
    this.code = 'BAD_REQUEST';
  }
}

/**
 * @param input.diff - `true`/`false`, or undefined when the caller did not say.
 * @param input.disableDiffing - `true`/`false`, or undefined.
 * @param input.defaultAuto - whether the deployment defaults to diffing on.
 * @returns `{ useDiff, source }` where `source` is 'diff', 'disable_diffing' or 'default'.
 */
export function resolveDiffOption({ diff, disableDiffing, defaultAuto = false } = {}) {
  const explicit = diff !== undefined && diff !== null;
  const legacy = disableDiffing !== undefined && disableDiffing !== null;
  if (explicit && legacy && Boolean(diff) === Boolean(disableDiffing)) {
    throw new DiffOptionError(
      `browser_state got \`diff: ${Boolean(diff)}\` and \`disable_diffing: ${Boolean(disableDiffing)}\`, which say opposite things. They are two spellings of one switch: pass only one, or make them agree.`,
    );
  }
  if (explicit) return { useDiff: diff === true, source: 'diff' };
  if (legacy) return { useDiff: disableDiffing !== true, source: 'disable_diffing' };
  return { useDiff: defaultAuto === true, source: 'default' };
}
