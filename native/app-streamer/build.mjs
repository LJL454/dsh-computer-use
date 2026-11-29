import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const framework = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const output = join(here, 'build', 'app-streamer.exe');
mkdirSync(join(here, 'build'), { recursive: true });
execFileSync(join(framework, 'csc.exe'), [
  '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/unsafe', '/warnaserror+',
  '/reference:Microsoft.CSharp.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Xaml.dll', '/reference:System.Windows.Forms.dll',
  `/reference:${join(framework, 'WPF', 'PresentationCore.dll')}`,
  `/reference:${join(framework, 'WPF', 'WindowsBase.dll')}`,
  `/out:${output}`,
  join(here, 'Program.cs'),
  join(here, 'ChildWindowGuard.cs'),
  join(here, 'H264Encoder.cs'),
  join(here, 'DirectInput.cs'),
], { stdio: 'inherit', windowsHide: true });
