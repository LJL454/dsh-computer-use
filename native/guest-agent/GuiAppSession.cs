using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;

namespace DshGuestAgent
{
    internal sealed class GuiAppSession : IDisposable
    {
        private readonly string app;
        private readonly string appId;
        private readonly string imageName;
        private readonly string package;
        private readonly string extension;
        private readonly long limit;
        private static readonly byte[] PngSignature = { 137, 80, 78, 71, 13, 10, 26, 10 };
        private Process target;
        private OwnedAppProcess owned;
        private string file;
        private bool manual;
        private bool blocked;
        private bool pendingEdit;
        private uint heldButtonUp;
        private readonly int session = Process.GetCurrentProcess().SessionId;

        internal GuiAppSession(string app)
        {
            this.app = app;
            switch (app) {
                case "paint":
                    appId = "Microsoft.Paint_8wekyb3d8bbwe!App";
                    package = "Microsoft.Paint_";
                    imageName = "mspaint";
                    extension = ".png";
                    limit = 4300000;
                    break;
                case "notepad":
                    appId = "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App";
                    package = "Microsoft.WindowsNotepad_";
                    imageName = "notepad";
                    extension = ".txt";
                    limit = 1000000;
                    break;
                case "win32": break;
                default: throw new ArgumentException("Unknown GUI application.", "app");
            }
        }

        [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IApplicationActivationManager
        {
            void ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string app,
                [MarshalAs(UnmanagedType.LPWStr)] string arguments, int options, out uint pid);
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetPackageFullName(IntPtr process, ref uint length, System.Text.StringBuilder name);
        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(GuestNative.POINT point);
        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr window, int show);
        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")]
        private static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);
        private delegate bool EnumWindow(IntPtr window, IntPtr state);
        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindow callback, IntPtr state);
        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr window, uint command);

        private static CommandOutcome Ok(JsonBuf result)
        {
            return new CommandOutcome { Result = result.End() };
        }

        private CommandOutcome Deny(string code, string reason)
        {
            return new CommandOutcome { Code = app == "paint" ? code : code.Replace("GUEST_PAINT_", "GUEST_APP_"), Reason = reason };
        }

        private bool Owns(IntPtr window)
        {
            if (window == IntPtr.Zero || target == null || target.HasExited) return false;
            uint pid;
            GetWindowThreadProcessId(window, out pid);
            return pid == (uint)target.Id;
        }

        private bool Hit(int x, int y)
        {
            var point = new GuestNative.POINT { X = x, Y = y };
            return Owns(WindowFromPoint(point));
        }

        private bool Hit(Dictionary<string, object> point)
        {
            if (point == null) return false;
            long x, y;
            string why;
            return JsonParams.TryNumber(point, "x", true, -32000, 32000, out x, out why) &&
                JsonParams.TryNumber(point, "y", true, -32000, 32000, out y, out why) && Hit((int)x, (int)y);
        }

        private static Dictionary<string, object> ObjectField(Dictionary<string, object> fields, string key)
        {
            object value;
            return fields != null && fields.TryGetValue(key, out value) ? value as Dictionary<string, object> : null;
        }

        private bool VerifyPackageTarget(Process candidate, DateTime activated)
        {
            try {
                if (candidate.HasExited || candidate.SessionId != session ||
                    candidate.StartTime.ToUniversalTime() < activated.AddSeconds(-1) ||
                    candidate.MainWindowHandle == IntPtr.Zero) return false;
                uint length = 0;
                GetPackageFullName(candidate.Handle, ref length, null);
                if (length == 0 || length > 512) return false;
                var packageName = new System.Text.StringBuilder((int)length);
                return GetPackageFullName(candidate.Handle, ref length, packageName) == 0 &&
                    packageName.ToString().StartsWith(package, StringComparison.OrdinalIgnoreCase);
            } catch (InvalidOperationException) { return false; }
              catch (System.ComponentModel.Win32Exception) { return false; }
        }

        private Process FindPackageTarget(uint activatedPid, DateTime activated)
        {
            try {
                var direct = Process.GetProcessById((int)activatedPid);
                if (VerifyPackageTarget(direct, activated)) return direct;
                direct.Dispose();
            } catch (ArgumentException) { }

            // Some AppX activations report a transient launcher. Require one new window
            // of the exact installed package in this same Windows session.
            var observed = Process.GetProcessesByName(imageName);
            Process match = null;
            try {
                foreach (var candidate in observed) {
                    if (!VerifyPackageTarget(candidate, activated)) continue;
                    if (match != null) {
                        match = null;
                        break;
                    }
                    match = candidate;
                }
                return match;
            } finally {
                foreach (var candidate in observed)
                    if (candidate != match) candidate.Dispose();
            }
        }

        private IntPtr FindOwnedWindow(string executable, uint rootPid, out uint pid)
        {
            IntPtr match = IntPtr.Zero;
            uint matchPid = 0;
            bool ambiguous = false;
            EnumWindows(delegate(IntPtr window, IntPtr unused) {
                if (!IsWindowVisible(window) || GetWindow(window, 4) != IntPtr.Zero) return true; // GW_OWNER
                uint current;
                GetWindowThreadProcessId(window, out current);
                if (current == 0 || !owned.Matches((int)current, executable)) return true;
                if (current == rootPid) {
                    match = window;
                    matchPid = current;
                    ambiguous = false;
                    return false;
                }
                if (matchPid != 0 && matchPid != current) ambiguous = true;
                else { match = window; matchPid = current; }
                return true;
            }, IntPtr.Zero);
            pid = ambiguous ? 0 : matchPid;
            return ambiguous ? IntPtr.Zero : match;
        }

        private CommandOutcome Open(Dictionary<string, object> request)
        {
            if (target != null) return Deny("GUEST_PAINT_ALREADY_OPEN", "This task already has an application window.");
            var desktop = InputDesktop.Probe();
            // WTS can report an active session before Winlogon has switched it to the input desktop.
            if (!desktop.Usable && !desktop.Forced) {
                var desktopWait = Stopwatch.StartNew();
                do {
                    Thread.Sleep(100);
                    desktop = InputDesktop.Probe();
                } while (!desktop.Usable && desktopWait.ElapsedMilliseconds < 1000);
            }
            if (!desktop.Usable) return Deny("GUEST_STEP_DESKTOP_UNAVAILABLE", desktop.Reason);
            var openClock = Stopwatch.StartNew();
            string executable = null;
            var started = DateTime.UtcNow;
            uint pid;
            if (app == "win32") {
                var fields = JsonParams.Object(request);
                executable = Win32App.LocalExecutable(fields == null ? null : JsonParams.Text(fields, "exe"));
                if (executable == null) return Deny("GUEST_APP_EXECUTABLE", "The verified local executable is unavailable.");
                string profile = Win32App.TaskProfileId(executable);
                bool temporary = JsonParams.Text(fields, "profileMode") == "temporary";
                if (temporary && profile == null)
                    return Deny("GUEST_APP_PROFILE_UNSUPPORTED", "A temporary isolated profile has not been verified for this app.");
                if (profile == null && Win32App.IsRunning(Path.GetFileNameWithoutExtension(executable)))
                    return Deny("GUEST_APP_INSTANCE_EXISTS", "The application already runs outside this task. Close that instance before retrying.");
                owned = new OwnedAppProcess(executable, profile, temporary);
                pid = (uint)owned.Pid;
            } else {
                var com = (IApplicationActivationManager)Activator.CreateInstance(
                    Type.GetTypeFromCLSID(new Guid("45ba127d-10a8-46ea-8ab7-56ea9078943c"), true));
                try { com.ActivateApplication(appId, "", 0, out pid); }
                finally { Marshal.FinalReleaseComObject(com); }
            }
            long launchedMs = openClock.ElapsedMilliseconds;
            Process candidate = null;
            IntPtr window = IntPtr.Zero;
            try {
                int windowWaitMs = executable == null ? 4300 : 22000;
                var windowWait = Stopwatch.StartNew();
                while (candidate == null && windowWait.ElapsedMilliseconds < windowWaitMs) {
                    if (executable == null) {
                        candidate = FindPackageTarget(pid, started);
                        if (candidate != null) window = candidate.MainWindowHandle;
                    } else {
                        uint windowPid;
                        window = FindOwnedWindow(executable, pid, out windowPid);
                        if (window != IntPtr.Zero) {
                            try { candidate = Process.GetProcessById((int)windowPid); }
                            catch (ArgumentException) { window = IntPtr.Zero; }
                        }
                    }
                    if (candidate == null) Thread.Sleep(100);
                }
                if (candidate == null)
                    return Deny("GUEST_PAINT_WINDOW", "Application process launched in " + launchedMs + " ms; no verified window appeared after " + windowWait.ElapsedMilliseconds + " ms.");
                if (extension != null) {
                    string folder = Path.Combine(Path.GetTempPath(), "dsh-" + app + "-" + Guid.NewGuid().ToString("N"));
                    Directory.CreateDirectory(folder);
                    file = Path.Combine(folder, "result" + extension);
                }
                target = candidate;
                candidate = null;
                ShowWindowAsync(window, 3);
                SetForegroundWindow(window);
                var result = new JsonBuf().Text("app", app).Num("pid", target.Id)
                    .Num("launchMs", launchedMs).Num("windowMs", windowWait.ElapsedMilliseconds);
                if (owned != null) result.Text("profileMode", owned.ProfileMode).Bool("isolatedProfile", owned.Profile != null);
                if (file != null) result.Text("savePath", file);
                return Ok(result);
            } finally { if (candidate != null) candidate.Dispose(); }
        }

        private CommandOutcome Export()
        {
            if (file == null) return Deny("GUEST_APP_EXPORT_UNSUPPORTED", "File export is unavailable for this application.");
            if (manual || blocked) return Deny("GUEST_PAINT_CONTROL", "Return control to the agent before delivery.");
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                if (stream.Length > limit || (app == "paint" && stream.Length < PngSignature.Length))
                    return Deny("GUEST_PAINT_FILE", "The saved document is outside the delivery size limit.");
                var bytes = new byte[stream.Length];
                int offset = 0;
                while (offset < bytes.Length) {
                    int count = stream.Read(bytes, offset, bytes.Length - offset);
                    if (count == 0) return Deny("GUEST_PAINT_FILE", "The saved file was incomplete.");
                    offset += count;
                }
                if (app == "paint") {
                    for (int i = 0; i < PngSignature.Length; i++)
                        if (bytes[i] != PngSignature[i]) return Deny("GUEST_PAINT_FILE", "Save the task document as PNG.");
                } else {
                    try { new System.Text.UTF8Encoding(false, true).GetCharCount(bytes); }
                    catch (System.Text.DecoderFallbackException) {
                        return Deny("GUEST_PAINT_FILE", "Save the Notepad document as UTF-8 text.");
                    }
                }
                pendingEdit = false;
                using (var digest = SHA256.Create())
                    return Ok(new JsonBuf().Num("bytes", bytes.Length).Text("sha256", BitConverter.ToString(digest.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant())
                        .Text("dataBase64", Convert.ToBase64String(bytes)));
            }
        }

        private bool ReleasePointer()
        {
            if (heldButtonUp == 0) return true;
            if (!InputDesktop.Probe().Usable) return false;
            int failure;
            if (InputLedger.Send(new[] { GuestNative.MouseInput(0, 0, 0, heldButtonUp) }, out failure) != 1) return false;
            heldButtonUp = 0;
            return true;
        }

        public void Dispose()
        {
            ReleasePointer();
            if (target != null) target.Dispose();
            if (owned != null) owned.Dispose();
        }

        private CommandOutcome ManualPointer(string action, Dictionary<string, object> fields)
        {
            if (action == "pointerUp")
                return ReleasePointer() ? Ok(new JsonBuf().Bool("released", true)) :
                    Deny("GUEST_PAINT_POINTER_RELEASE", "The held child mouse button could not be released.");

            if (action == "pointerMove" && heldButtonUp == 0)
                return Deny("GUEST_PAINT_POINTER_INACTIVE", "There is no active child drag.");
            if (action == "pointerDown" && heldButtonUp != 0)
                return Deny("GUEST_PAINT_POINTER_ACTIVE", "Release the current child mouse button first.");

            long x, y;
            string why;
            if (!InputDesktop.Probe().Usable || !Owns(GetForegroundWindow()) ||
                !JsonParams.TryNumber(fields, "x", true, -32000, 32000, out x, out why) ||
                !JsonParams.TryNumber(fields, "y", true, -32000, 32000, out y, out why) || !Hit((int)x, (int)y)) {
                ReleasePointer();
                return Deny("GUEST_PAINT_TARGET", "The pointer target is outside the active task window.");
            }
            var move = StepCommand.MoveEvent((int)x, (int)y);
            int failure;
            if (action == "pointerDown") {
                string button = JsonParams.Text(fields, "button");
                if (button != "left" && button != "right" && button != "middle")
                    return Deny("GUEST_PAINT_POINTER_BUTTON", "Unsupported child mouse button.");
                uint down, up;
                StepCommand.ButtonFlags(button, out down, out up);
                if (InputLedger.Send(new[] { move, GuestNative.MouseInput(0, 0, 0, down) }, out failure) == 2) {
                    heldButtonUp = up;
                    pendingEdit = true;
                    return Ok(new JsonBuf().Bool("pressed", true));
                }
            } else if (InputLedger.Send(new[] { move }, out failure) == 1) {
                return Ok(new JsonBuf().Bool("moved", true));
            }
            blocked = true;
            ReleasePointer();
            return Deny("GUEST_PAINT_POINTER_SEND", "Windows refused child pointer input.");
        }

        private CommandOutcome TypeIntoNotepad(Dictionary<string, object> fields)
        {
            string text = JsonParams.Text(fields, "text");
            if (String.IsNullOrEmpty(text) || text.Length > 8192 || text.IndexOf('\0') >= 0)
                return Deny("GUEST_PAINT_TEXT", "Invalid Notepad text.");
            string problem;
            var focus = TextReadback.FocusWindow(out problem);
            string control = TextReadback.ClassName(focus);
            if (!InputDesktop.Probe().Usable || !Owns(focus) ||
                (!String.Equals(control, "Edit", StringComparison.OrdinalIgnoreCase) &&
                 !control.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase)))
                return Deny("GUEST_PAINT_TEXT_TARGET", "The active Notepad text control could not be verified (" + control + ").");

            // VK_PACKET bursts can corrupt mixed Unicode on Notepad's Rich Edit surface.
            var data = Marshal.StringToHGlobalUni(text);
            try {
                IntPtr result;
                pendingEdit = true;
                if (GuestNative.SendMessageTimeout(focus, 0x00c2, new IntPtr(1), data,
                    GuestNative.SMTO_ABORTIFHUNG | GuestNative.SMTO_BLOCK, 1200, out result) == IntPtr.Zero) {
                    blocked = true;
                    return Deny("GUEST_PAINT_TEXT_UNCONFIRMED", "Notepad text insertion did not return an acknowledgement.");
                }
                return Ok(new JsonBuf().Num("characters", text.Length).Bool("verified", false));
            } finally { Marshal.FreeHGlobal(data); }
        }

        internal CommandOutcome Request(string method, Dictionary<string, object> request, TextWriter log)
        {
            try {
                if (method == "open") return Open(request);
                if (target == null || target.HasExited) return Deny("GUEST_PAINT_GONE", "The task-owned application process is unavailable.");
                if (method == "state") return Ok(new JsonBuf().Bool("manual", manual).Bool("blocked", blocked)
                    .Num("pid", target.Id).Text("savePath", file).Text("profileMode", owned == null ? "application-native" : owned.ProfileMode)
                    .Bool("isolatedProfile", owned != null && owned.Profile != null).Bool("targetForeground", Owns(GetForegroundWindow())));
                if (method == "export") return Export();
                if (method == "release")
                    return ReleasePointer() ? Ok(new JsonBuf().Bool("released", true)) :
                        Deny("GUEST_PAINT_POINTER_RELEASE", "The held child mouse button could not be released.");
                if (method == "close") {
                    var fields = JsonParams.Object(request);
                    object finishing;
                    bool ending = owned != null && fields != null && fields.TryGetValue("ending", out finishing) && Equals(finishing, true);
                    if (ending) ReleasePointer();
                    if ((!ending && manual) || (file != null && pendingEdit))
                        return Ok(new JsonBuf().Bool("keptOpen", true).Text("recoveryPath", file));
                    target.Refresh();
                    IntPtr window = target.MainWindowHandle;
                    if (!Owns(window) || !PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero))
                        return Deny("GUEST_PAINT_CLOSE", "The application could not be closed safely.");
                    bool exited = owned != null && owned.ProfileMode == "persistent" && target.WaitForExit(1800);
                    return Ok(new JsonBuf().Bool("closed", true).Bool("gracefulExit", exited));
                }
                if (method == "capture") {
                    if (!Owns(GetForegroundWindow())) return Deny("GUEST_PAINT_FOCUS", "The child foreground window is outside the task.");
                    return CaptureCommand.Run(request, log);
                }
                if (method == "takeover" || method == "return") {
                    if (method == "return" && !ReleasePointer())
                        return Deny("GUEST_PAINT_POINTER_RELEASE", "Cannot hand off while the child mouse button is held.");
                    if (blocked) return Deny("GUEST_PAINT_OUTCOME", "A previous input failed. Close this environment before further input.");
                    manual = method == "takeover";
                    return Ok(new JsonBuf().Bool("manual", manual));
                }
                if (method != "step" && method != "manualStep") return Deny("GUEST_PAINT_METHOD", "The request is not supported by this application session.");
                if (blocked || manual != (method == "manualStep"))
                    return Deny("GUEST_PAINT_CONTROL", "This input source does not currently own the child session.");
                var p = JsonParams.Object(request);
                string action = p == null ? "" : JsonParams.Text(p, "action");
                if (method == "manualStep" && (action == "pointerDown" || action == "pointerMove" || action == "pointerUp" || action == "move"))
                    return ManualPointer(action, p);
                if (!Owns(GetForegroundWindow()))
                    return Deny("GUEST_PAINT_FOCUS", "The child foreground window is outside the task.");
                if (app == "notepad" && action == "type") return TypeIntoNotepad(p);
                if ((action == "move" || action == "click" || action == "scroll") && !Hit(p))
                    return Deny("GUEST_PAINT_TARGET", "The pointer is outside task-owned application.");
                if (action == "drag" && (!Hit(ObjectField(p, "from")) || !Hit(ObjectField(p, "to"))))
                    return Deny("GUEST_PAINT_TARGET", "Both drag endpoints must belong to the task application.");
                object rawPath;
                if (action == "drag" && p.TryGetValue("path",out rawPath)) {
                    var path = rawPath as List<object>;
                    if (path == null) return Deny("GUEST_PAINT_TARGET", "Invalid drag route.");
                    foreach (var point in path)
                        if (!Hit(point as Dictionary<string, object>))
                            return Deny("GUEST_PAINT_TARGET", "The entire drag route must belong to the task application.");
                }
                long calls = InputLedger.Calls;
                var result = StepCommand.Run(request, log);
                if (result.Result == null && calls != InputLedger.Calls) blocked = true;
                if (calls != InputLedger.Calls && action != "move") pendingEdit = true;
                return result;
            } catch (Exception e) {
                return Deny("GUEST_PAINT_FAILED", e.Message);
            }
        }
    }
}
