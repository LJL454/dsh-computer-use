using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace DshGuestAgent
{
    internal sealed class Win32App
    {
        internal readonly string Exe;
        internal readonly string Title;
        internal readonly string Image;
        private Win32App(string exe, string title)
        {
            Exe = exe;
            Title = title;
            Image = Path.GetFileNameWithoutExtension(exe);
        }

        internal static string LocalExecutable(string value)
        {
            if (String.IsNullOrWhiteSpace(value) || value.Length > 1024 || value.Length < 4 ||
                !Char.IsLetter(value[0]) || value[1] != ':' || (value[2] != '\\' && value[2] != '/') ||
                value.IndexOf(':', 2) >= 0 || !String.Equals(Path.GetExtension(value), ".exe", StringComparison.OrdinalIgnoreCase))
                return null;
            string full = Path.GetFullPath(value);
            if (new DriveInfo(Path.GetPathRoot(full)).DriveType != DriveType.Fixed || !File.Exists(full)) return null;
            return full;
        }

        internal static bool IsRunning(string image)
        {
            var processes = Process.GetProcessesByName(image);
            try { return processes.Any(process => !process.HasExited); }
            finally { foreach (var process in processes) process.Dispose(); }
        }

        private static string Digest(string path)
        {
            using (var stream = File.OpenRead(path))
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
        }

        internal static string TaskProfileId(string exe)
        {
            // This Bilibili release was verified with an independent Electron user-data directory.
            // An updated executable or app bundle must be verified before parallel launch is allowed.
            if (!String.Equals(Path.GetFileName(exe), "哔哩哔哩.exe", StringComparison.OrdinalIgnoreCase)) return null;
            try {
                return Digest(exe) == "702D081A095098EF47337E505664E266D9B5480F1362164A8468EE44F7CEF0F4" &&
                    Digest(Path.Combine(Path.GetDirectoryName(exe), "resources", "app.asar")) ==
                        "F2AB824549DCE316C3072C68B55610C5B4842F27C04EBC81017935C8CDBE3279" ? "bilibili" : null;
            } catch (IOException) { return null; }
              catch (UnauthorizedAccessException) { return null; }
        }

        internal static int Resolve(string requested)
        {
            Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            try {
                Win32App app = Find(requested.Trim());
                if (app == null) {
                    Console.WriteLine(new JsonBuf().Bool("ok", false).Text("reason",
                        "No unique local .exe matched the exact Start menu name or executable path.").End());
                } else {
                    Console.WriteLine(new JsonBuf().Bool("ok", true).Text("exe", app.Exe).Text("title", app.Title)
                        .Text("process", app.Image).Bool("alreadyRunning", IsRunning(app.Image))
                        .Bool("independentProfile", TaskProfileId(app.Exe) != null).End());
                }
                return 0;
            } catch (Exception error) {
                Console.WriteLine(new JsonBuf().Bool("ok", false).Text("reason", error.Message).End());
                return 0;
            }
        }

        private static Win32App Find(string name)
        {
            if (String.IsNullOrWhiteSpace(name) || name.Length > 1024) return null;
            if (Path.IsPathRooted(name)) {
                string path = LocalExecutable(name);
                return path == null ? null : new Win32App(path, Path.GetFileNameWithoutExtension(path));
            }
            if (name.IndexOfAny(new[] {'/', '\\', ':', '*', '?', '"', '<', '>', '|'}) >= 0) return null;
            var matches = new Dictionary<string, Win32App>(StringComparer.OrdinalIgnoreCase);
            var shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
            try {
                foreach (var folder in new[] { Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms }) {
                    string start = Environment.GetFolderPath(folder);
                    if (String.IsNullOrEmpty(start) || !Directory.Exists(start)) continue;
                    foreach (string link in Directory.EnumerateFiles(start, "*.lnk", SearchOption.AllDirectories)) {
                        string label = Path.GetFileNameWithoutExtension(link);
                        if (!String.Equals(label, name, StringComparison.OrdinalIgnoreCase)) continue;
                        dynamic shortcut = ((dynamic)shell).CreateShortcut(link);
                        try {
                            string path = LocalExecutable(Environment.ExpandEnvironmentVariables((string)shortcut.TargetPath));
                            if (path != null && String.IsNullOrWhiteSpace((string)shortcut.Arguments))
                                matches[path] = new Win32App(path, label);
                        } finally { Marshal.FinalReleaseComObject(shortcut); }
                    }
                }
            } finally { Marshal.FinalReleaseComObject(shell); }
            string exe = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
            foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine }) {
                using (var key = hive.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\" + exe)) {
                    string raw = key == null ? null : key.GetValue(null) as string;
                    string path = raw == null ? null : LocalExecutable(Environment.ExpandEnvironmentVariables(raw.Trim('"')));
                    if (path != null && !matches.ContainsKey(path)) matches[path] = new Win32App(path, name);
                }
            }
            return matches.Count == 1 ? matches.Values.Single() : null;
        }
    }

    internal sealed class OwnedAppProcess : IDisposable
    {
        private readonly SafeFileHandle job;
        internal readonly int Pid;
        internal readonly string Profile;
        internal readonly string ProfileMode;
        private FileStream profileLock;

        private static string ProfileDirectory(string parent, string leaf)
        {
            string directory = Path.Combine(parent, leaf);
            Directory.CreateDirectory(directory);
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The background profile directory redirects outside its own storage.");
            return directory;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int id);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageName(SafeFileHandle process, uint flags, StringBuilder path, ref int length);

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits
        {
            internal long ProcessTime, JobTime;
            internal uint Flags;
            internal UIntPtr MinWorkingSet, MaxWorkingSet;
            internal uint ProcessLimit;
            internal UIntPtr Affinity;
            internal uint Priority, Scheduling;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimits
        {
            internal BasicLimits Basic;
            internal ulong Read, Write, Other, ReadBytes, WriteBytes, OtherBytes;
            internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo
        {
            internal int Size;
            internal string Reserved, Desktop, Title;
            internal int X, Y, Width, Height, Columns, Rows, Fill, Flags;
            internal short Show, ReservedBytes;
            internal IntPtr Data, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo
        {
            internal IntPtr Process, Thread;
            internal uint Pid, Tid;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits info, int size);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcess(string file, System.Text.StringBuilder command, IntPtr processAttributes,
            IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory,
            ref StartupInfo startup, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr process, SafeFileHandle job, out bool member);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);

        // Bilibili remembers its single-instance listener in the persistent profile.
        // A later desktop instance can reuse that port after our previous job exits.
        private static void ResetBilibiliListener(string profile)
        {
            string path = Path.Combine(profile, ".runtime");
            if (!File.Exists(path)) return;
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The background runtime record redirects outside the task profile.");
            var json = new JavaScriptSerializer();
            var record = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(path));
            if (record == null || !record.Remove("localServer")) return;
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try {
                File.WriteAllText(temp, json.Serialize(record), new UTF8Encoding(false));
                File.Replace(temp, path, null);
            } finally { File.Delete(temp); }
        }

        internal OwnedAppProcess(string exe, string taskProfile, bool temporary)
        {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                job.Dispose();
                throw new Win32Exception(error, "Could not create the task application job.");
            }
            try {
                var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = 0x2000 } }; // KILL_ON_JOB_CLOSE
                if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not configure the task application job.");

                foreach (string key in new[] { "ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ASAR", "ELECTRON_NO_ATTACH_CONSOLE",
                    "ELECTRON_FORCE_WINDOW_MENU_BAR", "NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE" })
                    Environment.SetEnvironmentVariable(key, null);
                var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)), Desktop = @"WinSta0\Default" };
                ProcessInfo created;
                var command = new StringBuilder("\"" + exe + "\"");
                ProfileMode = taskProfile == null ? "application-native" : temporary ? "temporary" : "persistent";
                if (taskProfile != null) {
                    if (temporary) {
                        Profile = ProfileDirectory(Path.GetTempPath(), "dsh-" + taskProfile + "-profile-" + Guid.NewGuid().ToString("N"));
                    } else {
                        string dsh = ProfileDirectory(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DSH");
                        string profiles = ProfileDirectory(ProfileDirectory(dsh, "BackgroundApps"), taskProfile);
                        string lease = Path.Combine(profiles, "profile.lock");
                        if (File.Exists(lease) && (File.GetAttributes(lease) & FileAttributes.ReparsePoint) != 0)
                            throw new IOException("The background profile lock redirects outside its own storage.");
                        profileLock = new FileStream(lease, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                        Profile = ProfileDirectory(profiles, "profile");
                        if (taskProfile == "bilibili") ResetBilibiliListener(Profile);
                    }
                    command.Append(" --user-data-dir=\"").Append(Profile).Append("\"");
                }
                // The verified guest token/session is inherited. Attach the process to our job before any of its code runs.
                if (!CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero,
                    false, 4, IntPtr.Zero, Path.GetDirectoryName(exe), ref startup, out created))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not start the application in the child session.");
                try {
                    if (!AssignProcessToJobObject(job, created.Process) || ResumeThread(created.Thread) == uint.MaxValue)
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not bind the launched process to the task job.");
                    Pid = checked((int)created.Pid);
                } catch {
                    TerminateProcess(created.Process, 1);
                    throw;
                } finally {
                    CloseHandle(created.Thread);
                    CloseHandle(created.Process);
                }
            } catch {
                Dispose();
                throw;
            }
        }

        internal bool Matches(int pid, string executable)
        {
            if (job.IsClosed) return false;
            using (var process = OpenProcess(0x1000, false, pid)) { // PROCESS_QUERY_LIMITED_INFORMATION
                bool member;
                if (process.IsInvalid || !IsProcessInJob(process.DangerousGetHandle(), job, out member) || !member) return false;
                var path = new StringBuilder(1024);
                int length = path.Capacity;
                return QueryFullProcessImageName(process, 0, path, ref length) &&
                    String.Equals(path.ToString(), executable, StringComparison.OrdinalIgnoreCase);
            }
        }

        public void Dispose()
        {
            job.Dispose();
            if (profileLock != null) profileLock.Dispose();
            if (Profile == null || ProfileMode != "temporary") return;
            // Only the random directory created above belongs to this job.
            for (int tries = 0; tries < 5; tries++) {
                try { Directory.Delete(Profile, true); return; }
                catch (DirectoryNotFoundException) { return; }
                catch (IOException) { Thread.Sleep(100); }
                catch (UnauthorizedAccessException) { Thread.Sleep(100); }
            }
        }
    }
}
