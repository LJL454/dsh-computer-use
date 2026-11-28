/**
 * 构建来宾执行体（native/guest-agent → build/guest-agent.exe）。
 *
 * 两条路，按顺序试，失败要给人话：
 *
 *   1. `dotnet build guest-agent.csproj`（本机装了 SDK 时走这条；net48 目标）；
 *   2. `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（SDK 不可用时的兜底，
 *      直接喂 csc 与 .NET Framework 参考程序集）。
 *
 * 两条都失败时把**两边各自的原始输出**打出来再退出 1——不是一句"构建不了"。
 * 产物：build/guest-agent.exe + build/build.log + build-info.json（sha256 账）。
 *
 *   node native/guest-agent/build.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.join(here, 'build');
const out = path.join(buildDir, 'guest-agent.exe');
const logPath = path.join(buildDir, 'build.log');
const project = path.join(here, 'guest-agent.csproj');
const source = path.join(here, 'GuestAgent.cs');

fs.mkdirSync(buildDir, { recursive: true });
const log = [];
const say = (line) => {
  log.push(line);
  console.log(line);
};

const run = (file, args, options = {}) =>
  spawnSync(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...options });

const tail = (text, limit = 8000) => {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…（截断，共 ${value.length} 字符）`;
};

const finish = (info) => {
  fs.writeFileSync(logPath, log.join('\n') + '\n');
  if (info !== null) {
    fs.writeFileSync(path.join(here, 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
    console.log('Built ' + out);
  }
  process.exit(info === null ? 1 : 0);
};

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---- 探本机有什么 ----
if (!fs.existsSync(source)) {
  say(`error: 找不到源码 ${source}`);
  finish(null);
}

const dotnetCandidates = [
  { name: 'dotnet', file: 'dotnet' },
  { name: 'C:\\Program Files\\dotnet\\dotnet.exe', file: 'C:\\Program Files\\dotnet\\dotnet.exe' },
];
let dotnet = null;
let sdkList = '';
let sdkError = '';
for (const candidate of dotnetCandidates) {
  const probe = run(candidate.file, ['--list-sdks']);
  const text = `${probe.stdout ?? ''}${probe.stderr ?? ''}`.trim();
  if (probe.status === 0) {
    dotnet = candidate;
    sdkList = text;
    break;
  }
  sdkError += `[${candidate.name}] status=${probe.status} error=${probe.error?.code ?? ''}\n${tail(text, 2000)}\n`;
}
say(`dotnet --list-sdks:\n${sdkList === '' ? `(不可用)\n${sdkError}` : sdkList}`);

const framework64 = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const cscAvailable = fs.existsSync(framework64);

/** .NET Framework 参考程序集目录：优先 v4.8，逐个降级找带 mscorlib.dll 的。 */
const referenceAssemblies = (() => {
  const root = 'C:\\Program Files (x86)\\Reference Assemblies\\Microsoft\\Framework\\.NETFramework';
  let versions = [];
  try {
    versions = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^v\d/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch {}
  for (const version of versions) {
    const dir = path.join(root, version);
    if (fs.existsSync(path.join(dir, 'mscorlib.dll'))) return { dir, version };
  }
  return null;
})();
say(`framework csc: ${cscAvailable ? framework64 : '(缺失)'}`);
say(`reference assemblies: ${referenceAssemblies === null ? '(缺失)' : `${referenceAssemblies.version} → ${referenceAssemblies.dir}`}`);

// ---- 路 1：dotnet build ----
const failures = [];
let toolchain = null;
let sdkLine = '';

if (dotnet !== null) {
  const args = ['build', project, '-c', 'Release', '--nologo', '-v:m'];
  say(`\n[1/2] ${dotnet.name} ${args.join(' ')}`);
  const build = run(dotnet.file, args, { cwd: here });
  const output = `${build.stdout ?? ''}${build.stderr ?? ''}`;
  say(output.trim() === '' ? '(无输出)' : tail(output));
  const produced = path.join(here, 'bin', 'Release', 'net48', 'guest-agent.exe');
  if (build.status === 0 && fs.existsSync(produced)) {
    fs.copyFileSync(produced, out);
    const versions = sdkList.split(/\r?\n/).filter((line) => line.trim() !== '');
    sdkLine = versions.at(-1) ?? '';
    toolchain = 'dotnet-build/net48';
  } else {
    failures.push({
      step: 'dotnet build',
      reason: build.status !== 0
        ? `退出码 ${build.status}（${build.error?.code ?? '非 0 退出'}）`
        : `退出码 0 但没有产物 ${produced}`,
      output,
    });
  }
} else {
  failures.push({ step: 'dotnet build', reason: '本机没有可用的 dotnet（`dotnet --list-sdks` 两条候选都失败）', output: sdkError });
}

// ---- 路 2：框架 csc（C# 5）----
if (toolchain === null) {
  if (!cscAvailable) {
    failures.push({ step: 'csc.exe', reason: `兜底编译器不存在：${framework64}`, output: '' });
  } else if (referenceAssemblies === null) {
    failures.push({
      step: 'csc.exe',
      reason: '兜底编译器存在，但没有 .NET Framework 参考程序集目录（C:\\Program Files (x86)\\Reference Assemblies\\Microsoft\\Framework\\.NETFramework\\v4.x\\mscorlib.dll）',
      output: '',
    });
  } else {
    const libraries = ['mscorlib', 'System', 'System.Core', 'System.Drawing', 'System.Web.Extensions', 'Microsoft.CSharp', 'UIAutomationClient', 'UIAutomationTypes'];
    // 这个编译器（C# 5）不认 /langversion:latest（会报 CS1617），默认就是它能支持的最高版本；
    // /noconfig 是必须的——Framework64 下的 csc.rsp 会自带 System.dll / System.Core.dll，
    // 与参考程序集里的同名程序集撞成 CS1703。
    const args = [
      '/nologo', '/noconfig', '/utf8output', '/target:exe', '/platform:x64', '/optimize+',
      '/nostdlib+', `/out:${out}`,
      ...libraries.map((name) => `/reference:${path.join(referenceAssemblies.dir, `${name}.dll`)}`),
      source, path.join(here, 'ChildChannel.cs'), path.join(here, 'IdleTransport.cs'), path.join(here, 'GuiAppSession.cs'), path.join(here, 'Win32App.cs'),
    ];
    say(`\n[2/2] ${framework64} ${args.join(' ')}`);
    const build = run(framework64, args, { cwd: here });
    const output = `${build.stdout ?? ''}${build.stderr ?? ''}`;
    say(output.trim() === '' ? '(无输出)' : tail(output));
    if (build.status === 0 && fs.existsSync(out)) {
      toolchain = `csc/${referenceAssemblies.version}`;
      sdkLine = 'n/a（走框架 csc）';
    } else {
      failures.push({
        step: 'csc.exe',
        reason: build.status !== 0 ? `退出码 ${build.status}` : `退出码 0 但没有产物 ${out}`,
        output,
      });
    }
  }
}

if (toolchain === null) {
  say('\n构建失败。每条路的具体原因：');
  for (const failure of failures) {
    say(`\n--- ${failure.step} ---\n原因：${failure.reason}\n原文：\n${failure.output.trim() === '' ? '(无输出)' : tail(failure.output)}`);
  }
  finish(null);
}

// ---- 账 ----
const sources = fs.readdirSync(here)
  .filter((name) => name.endsWith('.cs') || name.endsWith('.csproj') || name === 'idle_editor.py' || name === 'build.mjs')
  .sort()
  .map((name) => [name, sha256(path.join(here, name))]);

finish({
  schema: 1,
  target: 'net48-x64',
  toolchain,
  sdk: sdkLine,
  buildCommand: toolchain === 'dotnet-build/net48'
    ? `${dotnet.name} build ${path.basename(project)} -c Release --nologo -v:m`
    : `${framework64} /noconfig /target:exe /platform:x64 /optimize+ /nostdlib+ /out:build/guest-agent.exe GuestAgent.cs ChildChannel.cs IdleTransport.cs GuiAppSession.cs Win32App.cs`,
  executable: path.relative(here, out).replace(/\\/g, '/'),
  executableSha256: sha256(out),
  sourceRoot: path.basename(here),
  sources: Object.fromEntries(sources),
});
