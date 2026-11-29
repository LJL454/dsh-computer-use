import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const framework = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
mkdirSync(join(here, 'build'), { recursive: true });
execFileSync(join(framework, 'csc.exe'), [
  '/nologo', '/target:exe', '/platform:x64', '/optimize+', '/warnaserror+',
  '/reference:System.ServiceProcess.dll', '/reference:System.Web.Extensions.dll',
  `/out:${join(here, 'build', 'child-session-setup.exe')}`, join(here, 'ChildSessionSetup.cs'),
], { stdio: 'inherit', windowsHide: true });
