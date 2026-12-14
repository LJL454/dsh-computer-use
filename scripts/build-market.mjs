import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = 'LJL454/dsh-computer-use';
const repositoryUrl = `https://github.com/${repo}`;
const indexUrl = 'https://ljl454.github.io/dsh-computer-use/index.json';
const legacyName = '@local/dsh-computer-use';
const { name: publishedName } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const root = fileURLToPath(new URL('../', import.meta.url));
const out = new URL('../market-dist/', import.meta.url);
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const pin = /^[a-f0-9]{40}$/;

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function releaseFile(commit, path) {
  return JSON.parse(git(['show', `${commit}:${path}`]));
}

function marketVersion(release, minimumMajor) {
  if (release.draft !== false || release.prerelease !== false) return null;
  const tag = stableTag.exec(release.tag_name);
  if (!tag || Number(tag[1]) < minimumMajor) return null;
  const version = tag[0].slice(1);
  const commit = git(['rev-parse', '--verify', `refs/tags/${tag[0]}^{commit}`]).trim();
  if (!pin.test(commit)) throw new Error(`${tag[0]} is not pinned to a full Git commit`);
  const pkg = releaseFile(commit, 'package.json');
  const manifest = releaseFile(commit, 'release-manifest.json');
  const range = pkg.engines?.dsh;
  if (![legacyName, publishedName].includes(pkg.name) || pkg.version !== version || typeof pkg.dsh?.bundle?.patch !== 'string' ||
      !range || range !== pkg.dsh?.compatibility?.dsh) {
    throw new Error(`${tag[0]} has incompatible package metadata`);
  }
  if (manifest.name !== pkg.name || manifest.version !== version || !manifest.releaseBuildId || !manifest.files?.length) {
    throw new Error(`${tag[0]} has an incomplete release manifest`);
  }
  const tracked = new Set(git(['ls-tree', '-r', '--name-only', commit, '-z']).split('\0').filter(Boolean));
  const required = [...manifest.files.map(entry => entry.name), pkg.dsh.bundle.patch.replace(/^\.\//, '')];
  const missing = required.filter(path => !tracked.has(path));
  for (const path of pkg.files) {
    if (!tracked.has(path) && ![...tracked].some(file => file.startsWith(`${path}/`))) missing.push(path);
  }
  if (missing.length) throw new Error(`${tag[0]} is missing tracked release files: ${missing.join(', ')}`);
  const publishTimestamp = Math.floor(Date.parse(release.published_at) / 1000);
  if (!Number.isInteger(publishTimestamp) || publishTimestamp < 0) throw new Error(`${tag[0]} has no valid publication date`);
  return { name: pkg.name, version, publishTimestamp, source: { type: 'git', url: repositoryUrl, commit }, engines: { dsh: range } };
}

async function getReleases(file) {
  if (file) return JSON.parse(await readFile(file, 'utf8'));
  const headers = { accept: 'application/vnd.github+json' };
  if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
    headers, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub Releases HTTP ${response.status}`);
  return response.json();
}

function landingPage(latest) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>电脑操作 · DeepSeek Harness 插件市场源</title>
<style>
:root{color-scheme:light dark;font:16px/1.6 system-ui}body{margin:0 auto;max-width:43rem;padding:clamp(1.25rem,6vw,4rem)}h1{line-height:1.2}label{display:block;font-weight:600}
.source{display:flex;gap:.6rem;margin:.5rem 0 1rem}input{flex:1;min-width:0}input,button{font:inherit;padding:.45rem .65rem}li+li{margin-top:.4rem}
a{margin-right:1rem}output{display:block;min-height:1.6em}
</style></head><body>
<h1>电脑操作</h1>
<p>DeepSeek Harness 的 Windows 前台及后台操作插件。最新正式版 v${latest.version}。</p>
<label for="source">插件市场源地址</label>
<div class="source"><input id="source" value="${indexUrl}" readonly><button id="copy">复制地址</button></div>
<output id="notice" aria-live="polite"></output>
<ol><li>打开 DSH 的设置 → 实验性功能，启用「自定义插件市场」。</li>
<li>在插件市场的「发现」页添加上面的源地址。</li><li>选择「电脑操作」安装或更新。</li></ol>
<p>若已安装「电脑操作（旧包名）」，请先备份设置，在插件管理中移除旧包，再安装「电脑操作」。已更新的本地目录版可继续使用，无需重复安装。</p>
<p><a href="${repositoryUrl}">GitHub 仓库</a><a href="${repositoryUrl}/releases/tag/v${latest.version}">当前正式版</a></p>
<script>
const source=document.querySelector('#source'),notice=document.querySelector('#notice');
document.querySelector('#copy').addEventListener('click',async()=>{
 try{await navigator.clipboard.writeText(source.value);notice.textContent='已复制源地址。'}
 catch{source.select();notice.textContent='请复制选中的地址。';}
});
</script></body></html>\n`;
}

const { values } = parseArgs({ options: { releases: { type: 'string' } } });
const minimumMajor = Number(process.env.MARKET_MIN_MAJOR ?? 3);
if (!Number.isInteger(minimumMajor) || minimumMajor < 1) throw new Error('MARKET_MIN_MAJOR must be a positive integer');
const releases = await getReleases(values.releases);
if (!Array.isArray(releases)) throw new Error('Expected an array of GitHub Releases');
const versions = releases.map(release => marketVersion(release, minimumMajor)).filter(Boolean)
  .sort((a, b) => b.publishTimestamp - a.publishTimestamp);
if (versions.length === 0) throw new Error('No eligible published release; leaving any existing market index intact');

// DSH installs each Git version under the package name declared at its tagged commit.
const versionsByName = new Map();
for (const { name, ...version } of versions) {
  if (!versionsByName.has(name)) versionsByName.set(name, []);
  versionsByName.get(name).push(version);
}

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="9" y="11" width="46" height="34" rx="6" fill="#1d4ed8"/><path d="m23 20 17 10-8 2-3 7z" fill="white"/><path d="M23 52h18" stroke="#1d4ed8" stroke-width="5" stroke-linecap="round"/></svg>';
const index = {
  format: 1,
  title: { en: 'dsh-computer-use Official Source', zh: '电脑操作官方插件源' },
  description: { en: 'Stable releases for DeepSeek Harness on Windows.', zh: 'DeepSeek Harness Windows 版电脑操作插件的正式发行。' },
  plugins: Array.from(versionsByName, ([name, releases]) => ({
    name,
    title: name === legacyName && versionsByName.has(publishedName)
      ? { en: 'Computer Use (legacy package)', zh: '电脑操作（旧包名）' }
      : { en: 'Computer Use', zh: '电脑操作' },
    description: {
      en: name === legacyName ? 'Legacy installation. Back up settings and remove this package before installing Computer Use.' : 'Desktop, UI Automation, background browser and isolated app control for DeepSeek Harness on Windows.',
      zh: name === legacyName ? '旧版保留供回退。升级时请备份设置，移除旧包后安装「电脑操作」。' : '支持前台桌面/UIA、后台浏览器与隔离应用、拟人鼠标和实时侧边栏接管。',
    },
    author: 'LJL454', homepage: repositoryUrl + '#readme', repository: { url: repositoryUrl },
    icon: 'data:image/svg+xml;base64,' + Buffer.from(icon).toString('base64'), versions: releases,
  })),
};
await mkdir(out, { recursive: true });
await Promise.all([
  writeFile(new URL('index.json', out), JSON.stringify(index, null, 2) + '\n'),
  writeFile(new URL('index.html', out), landingPage(versions[0])),
]);
console.log(`Generated market-dist with ${versions.length} published version(s)`);
