using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;

namespace DshGuestAgent
{
    // The parent schedules only the installed broker, with an interactive, non-elevated token.
    internal sealed class ScheduledEditor : IDisposable
    {
        [DllImport("wtsapi32.dll", SetLastError = true)]
        private static extern bool WTSGetChildSessionId(out uint id);

        private dynamic folder;
        private readonly string name;
        private bool registered;

        internal ScheduledEditor(int parent, int child, string nonce, string app)
        {
            name = "DSH-" + app.ToUpperInvariant() + "-" + nonce;
            string stage = "connect";
            try {
                dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
                service.Connect();
                stage = "GetFolder";
                folder = service.GetFolder("\\");
                stage = "NewTask";
                dynamic definition = service.NewTask(0);
                string user;
                using (var identity = WindowsIdentity.GetCurrent()) user = identity.Name;
                definition.Principal.UserId = user;
                definition.Principal.LogonType = 3; // TASK_LOGON_INTERACTIVE_TOKEN
                definition.Principal.RunLevel = 0;
                definition.Settings.DisallowStartIfOnBatteries = false;
                definition.Settings.StopIfGoingOnBatteries = false;
                dynamic action = definition.Actions.Create(0);
                using (var self = Process.GetCurrentProcess()) action.Path = self.MainModule.FileName;
                action.Arguments = "--serve-" + app + " " + parent + " " + nonce;
                stage = "RegisterTaskDefinition";
                dynamic task = folder.RegisterTaskDefinition(name, definition, 2, user, null, 3, null);
                registered = true;
                stage = "RunEx";
                // While the child signs in, Task Scheduler can see the WTS session
                // before its interactive user token is ready.
                var logon = Stopwatch.StartNew();
                for (;;) {
                    try {
                        task.RunEx(null, 4, child, null); // TASK_RUN_USE_SESSION_ID
                        break;
                    } catch (COMException error) {
                        uint active;
                        if (error.HResult != unchecked((int)0x80070057) || logon.ElapsedMilliseconds >= 4000 ||
                            !WTSGetChildSessionId(out active) || active != (uint)child) throw;
                        System.Threading.Thread.Sleep(250);
                    }
                }
            } catch (Exception ex) {
                try { Dispose(); }
                catch (Exception cleanup) { throw new IOException("IDLE task scheduler " + stage + " failed (0x" + ex.HResult.ToString("X8") + "); cleanup failed (0x" + cleanup.HResult.ToString("X8") + ")", ex); }
                throw new IOException("IDLE task scheduler " + stage + " failed (0x" + ex.HResult.ToString("X8") + ")", ex);
            }
        }

        public void Dispose()
        {
            if (!registered) return;
            folder.DeleteTask(name, 0);
            registered = false;
        }
    }

    internal static class IdleTransport
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo {
            public int Size;
            public string Reserved, Desktop, Title;
            public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
            public short Show, ReservedSize;
            public IntPtr ReservedBytes, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo {
            public IntPtr Process, Thread;
            public int Pid, Tid;
        }

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SaferCreateLevel(uint scope, uint level, uint flags, out IntPtr handle, IntPtr reserved);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SaferComputeTokenFromLevel(IntPtr level, IntPtr input, out IntPtr token, uint flags, IntPtr reserved);
        [DllImport("advapi32.dll")]
        private static extern bool SaferCloseLevel(IntPtr level);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessAsUserW(IntPtr token, string file, StringBuilder commandLine,
            IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
            ref StartupInfo start, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr handle, out int code);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int id);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

        // UAC-off systems ignore Task Scheduler's LUA run level. Restrict our own
        // token on either side of the app transport before opening its pipe.
        internal static int StartOrdinaryPeer(int peer, string nonce, string app, bool serving)
        {
            IntPtr level;
            if (!SaferCreateLevel(2, 0x20000, 1, out level, IntPtr.Zero)) throw new Win32Exception();
            IntPtr token = IntPtr.Zero;
            try {
                if (!SaferComputeTokenFromLevel(level, IntPtr.Zero, out token, 1, IntPtr.Zero)) throw new Win32Exception();
                if (token == IntPtr.Zero) throw new IOException("No restricted user token was produced.");
                using (var limited = new WindowsIdentity(token))
                    if (new WindowsPrincipal(limited).IsInRole(WindowsBuiltInRole.Administrator))
                        throw new IOException("The restricted token still has Administrator membership.");
                string exe;
                using (var self = Process.GetCurrentProcess()) exe = self.MainModule.FileName;
                var command = new StringBuilder("\"" + exe + "\" " + (serving ? "--serve-" : "--attach-") + app + " " + peer + " " + nonce);
                var start = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
                if (!serving) {
                    start.Flags = 0x100; // STARTF_USESTDHANDLES
                    start.Input = InheritedStandardHandle(-10);
                    start.Output = InheritedStandardHandle(-11);
                    start.Error = InheritedStandardHandle(-12);
                }
                ProcessInfo pi;
                if (!CreateProcessAsUserW(token, exe, command, IntPtr.Zero, IntPtr.Zero, !serving, 0x08000000,
                    IntPtr.Zero, Path.GetDirectoryName(exe), ref start, out pi)) throw new Win32Exception();
                CloseHandle(pi.Thread);
                try {
                    int code;
                    if (WaitForSingleObject(pi.Process, uint.MaxValue) != 0 ||
                        !GetExitCodeProcess(pi.Process, out code)) throw new Win32Exception();
                    return code;
                } finally { CloseHandle(pi.Process); }
            } finally {
                if (token != IntPtr.Zero) CloseHandle(token);
                SaferCloseLevel(level);
            }
        }

        private static IntPtr InheritedStandardHandle(int id)
        {
            IntPtr handle = GetStdHandle(id);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1) || !SetHandleInformation(handle, 1, 1))
                throw new Win32Exception();
            return handle;
        }

        internal static int Run(Stream pipe, Identity identity, int parent)
        {
            var utf8 = new UTF8Encoding(false);
            using (var reader = new StreamReader(pipe, utf8, false, 8192, true))
            {
                var ack = MiniJson.Parse(reader.ReadLine() ?? "") as Dictionary<string, object>;
                if (ack == null || !Object.Equals(ack["kind"], "hello-ack") ||
                    Convert.ToInt32(ack["sessionId"]) != identity.SessionId ||
                    Convert.ToInt32(ack["hostSessionId"]) != parent) throw new IOException("Invalid host acknowledgement.");
                var openingLine = reader.ReadLine();
                if (openingLine == null) return 0;
                var opening = MiniJson.Parse(openingLine) as Dictionary<string, object>;
                if (opening != null && Object.Equals(opening["kind"], "bye")) return 0;
                if (opening == null || !Object.Equals(opening["kind"], "request") || !Object.Equals(opening["method"], "open"))
                    throw new IOException("A live application-open request is required.");
                var python = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    @".dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe");
                var script = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "idle_editor.py"));
                if (!File.Exists(python) || !File.Exists(script)) throw new FileNotFoundException("IDLE runtime or adapter is missing.");
                var start = new ProcessStartInfo(python, "-I -B -u \"" + script + "\" " + identity.SessionId + " " + parent);
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                start.RedirectStandardInput = start.RedirectStandardOutput = start.RedirectStandardError = true;
                start.WorkingDirectory = Path.GetDirectoryName(script);
                using (var app = Process.Start(start))
                {
                    app.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) {
                        if (e.Data != null) Console.Error.WriteLine(e.Data);
                    };
                    app.BeginErrorReadLine();
                    var requests = Task.Run(delegate {
                        using (var output = new StreamWriter(app.StandardInput.BaseStream, utf8)) {
                            output.AutoFlush = true;
                            output.WriteLine(openingLine);
                            string line;
                            while ((line = reader.ReadLine()) != null) {
                                output.WriteLine(line);
                                var message = MiniJson.Parse(line) as Dictionary<string, object>;
                                if (message != null && Object.Equals(message["kind"], "bye")) break;
                            }
                        }
                    });
                    var replies = Task.Run(delegate { app.StandardOutput.BaseStream.CopyTo(pipe); pipe.Flush(); });
                    try {
                        Task.WaitAny(requests, replies);
                        if (!app.WaitForExit(5000)) app.Kill();
                        replies.Wait(2000);
                    } finally {
                        if (!app.HasExited) app.Kill();
                    }
                }
            }
            return 0;
        }
    }
}
