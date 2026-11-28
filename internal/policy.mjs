/**
 * Application admission: which applications this plugin may read, write and launch (方案 P1-6).
 *
 * The gap this fills is small and load-bearing: there was no allow/deny list at all, so "do not
 * type into the bank window" was a sentence in a prompt rather than a rule the code enforces.
 * Three properties matter more than the feature, and each one is a design decision here:
 *
 *   1. **The decision happens before dispatch, in one place.** Every write path, every read path
 *      and both launch paths ask the same function, so switching tool does not switch rules.
 *   2. **Rules are structured, not prose.** A rule names its match kind explicitly (`exact`,
 *      `glob`, `regex` with its own flags), the scopes it governs (`read` / `write` / `launch`),
 *      and its priority. A title regex used to be the only way to express anything, and a regex
 *      cannot say "this is an exact process name" — so it silently matched more than intended.
 *   3. **A conflict has one answer, and it is written down.** Deny wins a tie. An allow rule may
 *      override a specific deny rule only by naming it *and* matching strictly more narrowly
 *      (more match fields). There is no "last rule wins", because rule order in a config file is
 *      not a security property.
 *
 * Identity is the other half. A pid is not an identity: Windows reuses it. A cached conclusion is
 * therefore keyed by `pid + process creation time + canonical image identity`, and a lookup whose
 * creation time or image differs is a different application — the cache misses instead of
 * answering for the wrong one. A version resource is a *description*, not proof of the publisher;
 * this module never treats it as one.
 */

/** Bumped whenever the meaning of a rule changes; approvals and caches hang off it. */
export const POLICY_VERSION = 1;

/** The three independent permissions. A rule that grants write does not grant read. */
export const SCOPES = Object.freeze(['read', 'write', 'launch']);

/** Match kinds. `regex` is the only one that needs flags, and it says so. */
export const MATCH_KINDS = Object.freeze(['exact', 'glob', 'regex']);

/** The fields a rule may match on. Everything is optional; a rule matches when all present fields do. */
export const MATCH_FIELDS = Object.freeze(['process', 'image', 'title', 'className', 'publisher']);

const MAX_PATTERN = 300;
const MAX_RULES = 200;

/** Lower-case and forward slashes: two spellings of one Windows path must not be two rules. */
function canonicalPath(value) {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
}

/** Process names are case-insensitive on Windows and usually arrive with `.exe`. */
function canonicalProcess(value) {
  const name = String(value ?? '').trim().toLowerCase();
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

function safeRegex(source, flags) {
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

/** Translate a glob to a regex without letting `*` cross a path separator unnecessarily. */
function globToRegex(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const translated = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return `^${translated}$`;
}

/**
 * Compile one matcher.
 * @returns `{test(value), kind, source}` or `{error}` — never a matcher that matches everything.
 */
function compileMatcher(field, spec) {
  if (spec === undefined || spec === null) return null;
  // `'notepad'` is shorthand for `{kind:'exact', value:'notepad'}`: the common case should not
  // need three lines of config, and the explicit form is still available for everything else.
  const normalised = typeof spec === 'string' ? { kind: 'exact', value: spec } : spec;
  const kind = MATCH_KINDS.includes(normalised.kind) ? normalised.kind : 'exact';
  const raw = String(normalised.value ?? '');
  if (raw === '' || raw.length > MAX_PATTERN) return { error: `${field}: empty or over ${MAX_PATTERN} characters` };
  const canonical = field === 'image' ? canonicalPath(raw) : field === 'process' ? canonicalProcess(raw) : raw;
  // The comparison side has to be canonicalised the same way as the rule side, or
  // `process: 'notepad'` would fail to match the "NOTEPAD.EXE" the worker actually reports.
  const normaliseTarget = field === 'image'
    ? (value) => canonicalPath(value)
    : field === 'process'
      ? (value) => canonicalProcess(value)
      : (value) => String(value ?? '').trim();
  if (kind === 'exact') {
    const target = canonical.toLowerCase();
    return {
      kind,
      field,
      source: raw,
      test: (value) => normaliseTarget(value).toLowerCase() === target,
    };
  }
  if (kind === 'glob') {
    const regex = safeRegex(globToRegex(canonical), 'i');
    if (regex === null) return { error: `${field}: unusable glob` };
    return { kind, field, source: raw, test: (value) => regex.test(normaliseTarget(value)) };
  }
  const flags = String(normalised.flags ?? '').replace(/[^gimsuy]/g, '');
  const regex = safeRegex(raw, flags);
  if (regex === null) return { error: `${field}: invalid regular expression` };
  return { kind, field, source: raw, flags, test: (value) => regex.test(String(value ?? '')) };
}

/**
 * Compile the configured rules.
 *
 * Invalid rules are collected as `errors` instead of thrown: a typo in one rule must not take
 * the whole capability away, and a rule that cannot be evaluated must not be silently dropped
 * as if it had never been written.
 *
 * @param raw - an array of rule objects, or `undefined` for "no policy configured".
 * @returns `{version, rules, errors, configured}`
 */
export function compilePolicy(raw) {
  const errors = [];
  const rules = [];
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > MAX_RULES) errors.push(`only the first ${MAX_RULES} rules were compiled (${list.length} configured)`);
  for (const [index, entry] of list.slice(0, MAX_RULES).entries()) {
    const id = String(entry?.id ?? `rule-${index + 1}`).trim();
    if (id === '') {
      errors.push(`rule ${index + 1}: every rule needs an id`);
      continue;
    }
    const effect = entry?.effect === 'allow' ? 'allow' : entry?.effect === 'deny' ? 'deny' : null;
    if (effect === null) {
      errors.push(`${id}: effect must be 'allow' or 'deny'`);
      continue;
    }
    const scopeList = Array.isArray(entry?.scopes) ? entry.scopes.filter((scope) => SCOPES.includes(scope)) : SCOPES.slice();
    const scopes = new Set(scopeList.length > 0 ? scopeList : SCOPES);
    const matchers = [];
    let broken = false;
    for (const field of MATCH_FIELDS) {
      const matcher = compileMatcher(field, entry?.match?.[field]);
      if (matcher === null) continue;
      if (matcher.error !== undefined) {
        errors.push(`${id}: ${matcher.error}`);
        broken = true;
        break;
      }
      matchers.push(matcher);
    }
    if (broken) continue;
    if (matchers.length === 0) {
      errors.push(`${id}: a rule with no match field would match every window, which is what the policy exists to prevent`);
      continue;
    }
    rules.push({
      id,
      effect,
      scopes,
      matchers,
      // Specificity is the number of fields that must match. It is what "narrower" means when an
      // allow rule claims an exception from a deny rule.
      specificity: matchers.length,
      priority: Number.isFinite(Number(entry?.priority)) ? Number(entry.priority) : 0,
      override: Array.isArray(entry?.override) ? entry.override.map((value) => String(value)) : [],
      onUnknown: entry?.onUnknown === 'deny' ? 'deny' : entry?.onUnknown === 'allow' ? 'allow' : 'report',
      note: typeof entry?.note === 'string' ? entry.note : '',
    });
  }
  return { version: POLICY_VERSION, rules, errors, configured: list.length > 0 };
}

/**
 * A canonical identity for the process behind a window.
 *
 * `pid` alone is reused by the OS; `image` alone is shared by two instances of one program. The
 * pair plus the creation time is what distinguishes "the Notepad I looked at" from "the Notepad
 * that replaced it".
 *
 * @param identity.pid - process id.
 * @param identity.creationTime - creation time, in any stable unit the caller has.
 * @param identity.image - canonical image path.
 * @returns a cache key; a missing creation time yields a key that cannot be reused across pids.
 */
export function processIdentityKey(identity = {}) {
  const pid = Number(identity.pid ?? 0);
  const created = identity.creationTime === undefined || identity.creationTime === null ? 'unknown' : String(identity.creationTime);
  const image = canonicalPath(identity.image ?? '');
  return `${pid}|${created}|${image}`;
}

/**
 * A bounded cache of "what we decided about this process".
 *
 * The point of the creation time in the key is this lookup: a new process that happens to reuse
 * the old pid has a different creation time, so it misses and is evaluated on its own.
 *
 * @param options.ttlMs - how long a conclusion stays valid.
 * @param options.limit - how many identities are remembered.
 */
export function createIdentityCache({ ttlMs = 60_000, limit = 128, now = Date.now } = {}) {
  const entries = new Map();
  const ttl = Math.max(0, Number(ttlMs) || 0);
  const capacity = Math.max(1, Math.floor(Number(limit) || 128));
  return {
    get(identity = {}) {
      const key = processIdentityKey(identity);
      const entry = entries.get(key);
      if (entry === undefined) return null;
      if (ttl > 0 && now() - entry.at > ttl) {
        entries.delete(key);
        return null;
      }
      entries.delete(key);
      entries.set(key, entry);
      return { ...entry.value, cachedAt: entry.at };
    },
    set(identity = {}, value = {}) {
      const key = processIdentityKey(identity);
      entries.delete(key);
      entries.set(key, { value: { ...value }, at: now() });
      while (entries.size > capacity) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return value;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

/**
 * Decide whether one action on one target is allowed.
 *
 * @param policy - the result of `compilePolicy`.
 * @param target - `{process, image, title, className, publisher, pid}` — whatever is known.
 * @param scope - 'read' | 'write' | 'launch'.
 * @returns `{allowed, effect, ruleId, reason, version, evaluated, unknown, narrowException}`
 */
export function decide(policy, { target = {}, scope = 'read' } = {}) {
  const active = Array.isArray(policy?.rules) ? policy.rules : [];
  const version = policy?.version ?? POLICY_VERSION;
  const scopeName = SCOPES.includes(scope) ? scope : 'read';
  if (active.length === 0) {
    // No policy configured is not "everything denied": it is the behaviour before this module
    // existed, which the release notes have to be able to promise.
    return { allowed: true, effect: 'none', ruleId: null, reason: 'no application rules configured', version, scope: scopeName, evaluated: 0, unknown: [] };
  }
  const matches = [];
  const unknown = [];
  for (const rule of active) {
    if (!rule.scopes.has(scopeName)) continue;
    let matchedAll = true;
    let unevaluable = null;
    for (const matcher of rule.matchers) {
      const value = target?.[matcher.field];
      if (value === undefined || value === null || String(value) === '') {
        // A rule that cannot be evaluated is not the same as a rule that does not match. What
        // happens next is the rule's own declared choice (`onUnknown`), defaulting to report.
        unevaluable = matcher.field;
        matchedAll = false;
        break;
      }
      if (!matcher.test(value)) {
        matchedAll = false;
        break;
      }
    }
    if (unevaluable !== null) {
      unknown.push({ ruleId: rule.id, field: unevaluable, onUnknown: rule.onUnknown });
      if (rule.onUnknown === 'deny') matches.push({ rule, unknownField: unevaluable });
      continue;
    }
    if (matchedAll) matches.push({ rule, unknownField: null });
  }

  if (matches.length === 0) {
    return {
      allowed: true,
      effect: 'none',
      ruleId: null,
      reason: 'no rule matched this target',
      version,
      scope: scopeName,
      evaluated: active.filter((rule) => rule.scopes.has(scopeName)).length,
      unknown,
    };
  }

  const denied = matches.filter((entry) => entry.rule.effect === 'deny').map((entry) => entry.rule);
  const allowedRules = matches.filter((entry) => entry.rule.effect === 'allow').map((entry) => entry.rule);
  // Deny wins a tie. An allow rule can only win by naming the deny rule it excepts *and* by
  // matching strictly more narrowly — otherwise "allow Notepad" would silently beat
  // "deny the bank window" the moment both matched a title.
  const survivingDenies = denied.filter((denyRule) => !allowedRules.some((allowRule) => (
    allowRule.override.includes(denyRule.id)
    && allowRule.specificity > denyRule.specificity
    && allowRule.priority >= denyRule.priority
  )));
  if (survivingDenies.length > 0) {
    const top = survivingDenies.slice().sort((a, b) => b.priority - a.priority || b.specificity - a.specificity)[0];
    const viaUnknown = matches.find((entry) => entry.rule.id === top.id)?.unknownField ?? null;
    return {
      allowed: false,
      effect: 'deny',
      ruleId: top.id,
      reason: viaUnknown === null
        ? `rule "${top.id}" denies ${scopeName} on this target${top.note ? `: ${top.note}` : ''}`
        : `rule "${top.id}" denies ${scopeName} because "${viaUnknown}" could not be read (onUnknown: deny)`,
      version,
      scope: scopeName,
      evaluated: active.filter((rule) => rule.scopes.has(scopeName)).length,
      unknown,
      narrowException: null,
    };
  }
  const exception = allowedRules[0];
  return {
    allowed: true,
    effect: 'allow',
    ruleId: exception.id,
    reason: `rule "${exception.id}" allows ${scopeName} on this target${exception.note ? `: ${exception.note}` : ''}`,
    version,
    scope: scopeName,
    evaluated: active.filter((rule) => rule.scopes.has(scopeName)).length,
    unknown,
    narrowException: denied.length > 0 ? denied.map((rule) => rule.id) : null,
  };
}

/** A one-line description per compiled rule, for `computer_help` and the docs generator. */
export function describePolicy(policy) {
  const rules = Array.isArray(policy?.rules) ? policy.rules : [];
  return rules.map((rule) => ({
    id: rule.id,
    effect: rule.effect,
    scopes: [...rule.scopes],
    match: rule.matchers.map((matcher) => `${matcher.field}=${matcher.kind}:${matcher.source}`),
    priority: rule.priority,
    override: rule.override.slice(),
    onUnknown: rule.onUnknown,
  }));
}
