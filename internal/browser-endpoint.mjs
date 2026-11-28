/**
 * "这一次该连哪个调试端点"的判定（方案附录第 3 条）。
 *
 * 旧实现有一条很实用的兜底：本会话没有托管记录时，退到**任意会话的第一条**记录，再退到全局配置的
 * profile 目录。它让"我刚起过一个浏览器"这种直觉能用，但也意味着**一次动作可能落到别人的浏览器上**。
 * 方案对这一条说得很直接：严格模式按当前 DSH 会话、模式、实例代次和 profile 查找专属记录；缺记录即停止；
 * 全局端点/环境变量和兼容附着仍限其原有模式。
 *
 * 所以这里把"从哪儿拿端点"变成一个纯函数，两条路各自完整：
 *
 *   · **严格**（`web-background`）：只认本会话的记录。全局配置、别的会话、全局 profile 目录一律不看——
 *     并且**要说出来**为什么没看（`refused` + `reason`），否则"连不上"会被读成"浏览器坏了"。
 *   · **兼容**：保持旧顺序逐字节一致（配置 → 本会话记录 → 别的会话首条 → 全局 profile 目录），
 *     升级不让既有用法失效。
 *
 * 不在这里做的事：读 `DevToolsActivePort`（由调用方注入 `endpointFromProfileDir`）、验证进程身份、
 * 判断端点是否可连。那些各自有专门的地方，混进来就没人能单独测。
 */

/** 端点的来源，按"离这个会话有多近"排序。 */
export const ENDPOINT_SOURCES = Object.freeze(['configured', 'session', 'other-session', 'profile-dir', 'none']);

/**
 * @param input.strict - 是否严格模式（`web-background`）。
 * @param input.configured - 插件配置/环境变量给的端点（可能为空）。
 * @param input.session - 本会话的托管记录 `{ endpoint, profileDir }` 或 null。
 * @param input.other - 别的会话的首条记录（调用方决定"首条"是谁）或 null。
 * @param input.globalProfileDir - 全局配置的 profile 目录（可能为空）。
 * @param input.endpointFromProfileDir - `(dir) => endpoint|''`，读 `DevToolsActivePort` 的那一步。
 * @returns `{ endpoint, source, refused, reason, skipped }`
 *   `refused:true` 表示"严格模式下不该连"，调用方必须停下，而不是继续找下一个来源。
 */
export function decideEndpoint({
  strict = false,
  configured = '',
  session = null,
  other = null,
  globalProfileDir = '',
  endpointFromProfileDir = () => '',
} = {}) {
  const configuredValue = String(configured ?? '').trim();
  const sessionRecord = session !== null && typeof session === 'object' ? session : null;
  const otherRecord = other !== null && typeof other === 'object' ? other : null;
  const globalDir = String(globalProfileDir ?? '').trim();
  const fromProfile = (record) => {
    const dir = String(record?.profileDir ?? '');
    if (dir === '') return '';
    try {
      return String(endpointFromProfileDir(dir) ?? '');
    } catch {
      return '';
    }
  };
  const recordEndpoint = (record) => {
    // 空白值不是端点：`'   '` 拿去连只会得到一个看不懂的 URL 错误，所以在这里就当作"没有"。
    const endpoint = String(record?.endpoint ?? '').trim();
    if (endpoint !== '') return { endpoint, viaProfile: false };
    const fromDir = fromProfile(record);
    return fromDir === '' ? { endpoint: '', viaProfile: false } : { endpoint: fromDir, viaProfile: true };
  };

  if (strict === true) {
    const skipped = [];
    if (configuredValue !== '') skipped.push({ source: 'configured', value: configuredValue, why: '严格后台只认本会话的专属记录：全局端点/环境变量属于"兼容附着"，不能当成本任务的浏览器' });
    if (sessionRecord !== null) {
      const own = recordEndpoint(sessionRecord);
      if (own.endpoint !== '') {
        return { endpoint: own.endpoint, source: 'session', refused: false, reason: '', skipped, viaProfile: own.viaProfile };
      }
      skipped.push({ source: 'session', value: String(sessionRecord.profileDir ?? ''), why: '本会话的记录里没有可用端点，profile 目录也读不出 DevToolsActivePort' });
    }
    if (otherRecord !== null) skipped.push({ source: 'other-session', value: '', why: '别的会话的浏览器不是这个任务的浏览器' });
    if (globalDir !== '') skipped.push({ source: 'profile-dir', value: globalDir, why: '全局 profile 目录同样不是本会话的专属记录' });
    return {
      endpoint: '',
      source: 'none',
      refused: true,
      reason: sessionRecord === null
        ? '严格后台需要本会话自己的托管记录，而这一代没有任何记录：缺记录即停止，不回退全局端点或别人的记录。'
        : '严格后台需要本会话自己的端点，而这条记录里既没有端点也读不出 DevToolsActivePort：缺记录即停止。',
      skipped,
    };
  }

  if (configuredValue !== '') return { endpoint: configuredValue, source: 'configured', refused: false, reason: '', skipped: [], viaProfile: false };
  if (sessionRecord !== null) {
    const own = recordEndpoint(sessionRecord);
    if (own.endpoint !== '') return { endpoint: own.endpoint, source: 'session', refused: false, reason: '', skipped: [], viaProfile: own.viaProfile };
  }
  if (otherRecord !== null) {
    const foreign = recordEndpoint(otherRecord);
    if (foreign.endpoint !== '') return { endpoint: foreign.endpoint, source: 'other-session', refused: false, reason: '兼容路径：本会话没有记录，退到别的会话托管的那一个（严格模式下不会发生）', skipped: [], viaProfile: foreign.viaProfile };
  }
  if (globalDir !== '') {
    const fromDir = (() => { try { return String(endpointFromProfileDir(globalDir) ?? ''); } catch { return ''; } })();
    if (fromDir !== '') return { endpoint: fromDir, source: 'profile-dir', refused: false, reason: '', skipped: [], viaProfile: true };
  }
  return { endpoint: '', source: 'none', refused: false, reason: '', skipped: [] };
}
