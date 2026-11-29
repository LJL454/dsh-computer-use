using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Win32.SafeHandles;

internal static class Program
{
    private static readonly string ImagePath = Process.GetCurrentProcess().MainModule.FileName;
    private static readonly Encoding Utf8 = new UTF8Encoding(false);
    private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    private sealed class ProcessExit : WaitHandle
    {
        internal ProcessExit(Process process)
        {
            SafeWaitHandle = OpenProcess(0x100000, false, (uint)process.Id); // SYNCHRONIZE
            if (SafeWaitHandle.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    internal sealed class HighResWaitTimer : WaitHandle
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern SafeWaitHandle CreateWaitableTimerEx(IntPtr attributes, string name, uint flags, uint access);
        [DllImport("kernel32.dll")]
        private static extern bool SetWaitableTimer(SafeWaitHandle timer, ref long dueTime, int period,
            IntPtr completion, IntPtr argument, bool resume);

        internal bool Valid { get { return SafeWaitHandle != null && !SafeWaitHandle.IsInvalid; } }

        internal HighResWaitTimer()
        {
            // CREATE_WAITABLE_TIMER_HIGH_RESOLUTION = 2, TIMER_ALL_ACCESS | SYNCHRONIZE = 0x100002
            SafeWaitHandle = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x100002);
        }

        internal bool ArmMs(double waitMs)
        {
            if (!Valid || waitMs <= 0) return false;
            long due = -(long)Math.Ceiling(waitMs * 10000.0);
            return SetWaitableTimer(SafeWaitHandle, ref due, 0, IntPtr.Zero, IntPtr.Zero, false);
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint access, uint mode,
        uint instances, uint outSize, uint inSize, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeWaitHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(SafeWaitHandle process, uint flags, StringBuilder name, ref int length);
    [DllImport("wtsapi32.dll")]
    private static extern bool WTSGetChildSessionId(out uint sessionId);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    internal static long UtcMicros()
    {
        return (DateTime.UtcNow.Ticks - UnixEpoch.Ticks) / 10L;
    }

    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--selftest-h264")
        {
            return HardwareH264Encoder.RunSelfTest();
        }
        if (args.Length == 4 && args[0] == "--launch-in-child")
        {
            return LaunchInChild(args[1], args[2], args[3]);
        }

        int peerSession, parentPid;
        Guid nonce;
        if (args.Length != 4 || (args[0] != "--attach" && args[0] != "--serve") ||
            !int.TryParse(args[1], out peerSession) || peerSession <= 0 ||
            !Guid.TryParseExact(args[2], "N", out nonce) ||
            !int.TryParse(args[3], out parentPid) || parentPid <= 0) return 2;
        using (var self = Process.GetCurrentProcess())
        {
            bool serve = args[0] == "--serve";
            int ownSession = self.SessionId;
            if (ownSession <= 0 || ownSession == peerSession) return 2;
            string pipeName = "dsh-app-stream-" + nonce.ToString("N");
            try
            {
                using (var parent = Process.GetProcessById(parentPid))
                using (var parentExit = new ProcessExit(parent))
                {
                    if (parent.SessionId != (serve ? peerSession : ownSession) || parentExit.WaitOne(0))
                    {
                        Console.Error.WriteLine("Unexpected host Windows session.");
                        return 2;
                    }
                    if (serve) Serve(pipeName, peerSession, parentExit);
                    else
                    {
                        uint actualChild;
                        if (!WTSGetChildSessionId(out actualChild) || actualChild != (uint)peerSession)
                        {
                            Console.Error.WriteLine("WTS did not confirm the active child session.");
                            return 2;
                        }
                        Attach(pipeName, nonce.ToString("N"), ownSession, peerSession, parentPid, parentExit);
                    }
                }
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.GetBaseException().Message);
                return 1;
            }
        }
    }

    private static int LaunchInChild(string childSessionStr, string parentPidStr, string specPath)
    {
        int childSession, parentPid;
        if (!int.TryParse(childSessionStr, out childSession) || childSession <= 0 ||
            !int.TryParse(parentPidStr, out parentPid) || parentPid <= 0 ||
            !File.Exists(specPath)) return 2;
        try
        {
            uint actualChild;
            if (!WTSGetChildSessionId(out actualChild) || actualChild != (uint)childSession)
            {
                Console.Error.WriteLine("WTS did not confirm active child session.");
                return 2;
            }
            var json = new JavaScriptSerializer();
            var spec = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(specPath, Utf8));
            string exe = spec != null && spec.ContainsKey("executable") ? Convert.ToString(spec["executable"]) : "";
            string argStr = spec != null && spec.ContainsKey("arguments") ? Convert.ToString(spec["arguments"]) : "";
            if (String.IsNullOrEmpty(exe) || !File.Exists(exe)) return 2;

            using (var identity = WindowsIdentity.GetCurrent())
            {
                dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
                service.Connect();
                dynamic folder = service.GetFolder("\\");
                string taskName = "DSH-CHILD-LAUNCH-" + Guid.NewGuid().ToString("N").Substring(0, 12);
                bool registered = false;
                try
                {
                    dynamic task = service.NewTask(0);
                    task.Settings.DisallowStartIfOnBatteries = false;
                    task.Settings.StopIfGoingOnBatteries = false;
                    task.Settings.ExecutionTimeLimit = "PT0S";
                    task.Principal.UserId = identity.User.Value;
                    task.Principal.LogonType = 3; // TASK_LOGON_INTERACTIVE_TOKEN
                    dynamic action = task.Actions.Create(0);
                    action.Path = exe;
                    action.Arguments = argStr;
                    dynamic launch = folder.RegisterTaskDefinition(taskName, task, 2, identity.User.Value, null, 3, null);
                    registered = true;
                    launch.RunEx(null, 4, childSession, null);
                    Console.WriteLine("{\"ok\":true}");
                    return 0;
                }
                finally
                {
                    if (registered)
                    {
                        try { folder.DeleteTask(taskName, 0); } catch { }
                    }
                }
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.GetBaseException().Message);
            return 1;
        }
    }

    private static void CheckPeer(uint pid, int session)
    {
        uint actualSession;
        using (var peer = OpenProcess(0x1000, false, pid)) // PROCESS_QUERY_LIMITED_INFORMATION
        {
            var image = new StringBuilder(32768);
            int length = image.Capacity;
            if (peer.IsInvalid || !ProcessIdToSessionId(pid, out actualSession) || actualSession != (uint)session ||
                !QueryFullProcessImageName(peer, 0, image, ref length) ||
                !String.Equals(image.ToString(), ImagePath, StringComparison.OrdinalIgnoreCase))
                throw new IOException("The stream pipe peer has an unexpected image or Windows session.");
        }
    }

    private static NamedPipeServerStream CreateServer(string name, SecurityIdentifier owner)
    {
        var security = new PipeSecurity();
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.FullControl, AccessControlType.Allow));
        byte[] bytes = security.GetSecurityDescriptorBinaryForm();
        GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            var attributes = new SecurityAttributes {
                Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pinned.AddrOfPinnedObject()
            };
            // Duplex, overlapped, first instance, byte stream, reject remote clients, 1MB buffers
            var handle = CreateNamedPipe(@"\\.\pipe\" + name, 0x40080003, 8, 1, 1048576, 1048576, 0, ref attributes);
            if (handle.IsInvalid)
            {
                handle.Dispose();
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        }
        finally { pinned.Free(); }
    }

    private static void Attach(string name, string nonce, int ownSession, int childSession, int parentPid, WaitHandle parentExit)
    {
        using (var identity = WindowsIdentity.GetCurrent())
        using (var pipe = CreateServer(name, identity.User))
        {
            dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
            service.Connect();
            dynamic folder = service.GetFolder("\\");
            string taskName = "DSH-STREAM-" + nonce;
            bool registered = false;
            try
            {
                dynamic task = service.NewTask(0);
                task.Settings.DisallowStartIfOnBatteries = false;
                task.Settings.StopIfGoingOnBatteries = false;
                task.Settings.ExecutionTimeLimit = "PT0S";
                task.Principal.UserId = identity.User.Value;
                task.Principal.LogonType = 3;  // TASK_LOGON_INTERACTIVE_TOKEN
                dynamic action = task.Actions.Create(0);
                action.Path = ImagePath;
                action.Arguments = "--serve " + ownSession + " " + nonce + " " + parentPid;
                dynamic launch = folder.RegisterTaskDefinition(taskName, task, 2, identity.User.Value, null, 3, null);
                registered = true;
                var connection = pipe.BeginWaitForConnection(null, null);
                launch.RunEx(null, 4, childSession, null);
                using (var ready = connection.AsyncWaitHandle)
                {
                    if (WaitHandle.WaitAny(new[] { ready, parentExit }, 6000) != 0)
                        throw new IOException("The child stream pipe did not connect before the host stopped.");
                    pipe.EndWaitForConnection(connection);
                }
                uint peer;
                if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out peer)) throw new IOException("Cannot identify the stream client.");
                CheckPeer(peer, childSession);
            }
            finally
            {
                if (registered) folder.DeleteTask(taskName, 0);
            }

            var input = Task.Run(() => Console.OpenStandardInput().CopyTo(pipe));
            var output = Task.Run(() => Relay(pipe, Console.OpenStandardOutput()));
            Task.WaitAny(input, output);
            if (output.IsFaulted) throw output.Exception;
        }
    }

    private static void Relay(Stream pipe, Stream output)
    {
        byte[] header = new byte[16];
        ReadExactly(pipe, header);
        int length = BitConverter.ToInt32(header, 12);
        if (header[4] != 3 || length <= 0 || length > 2048) throw new IOException("Missing stream handshake.");
        byte[] metadata = new byte[length];
        ReadExactly(pipe, metadata);
        Console.Error.WriteLine(Utf8.GetString(metadata));
        byte[] first = new byte[16 + length];
        Buffer.BlockCopy(header, 0, first, 0, 16);
        Buffer.BlockCopy(metadata, 0, first, 16, length);
        output.Write(first, 0, first.Length);
        pipe.CopyTo(output, 262144);
    }

    private static void ReadExactly(Stream stream, byte[] bytes)
    {
        for (int offset = 0; offset < bytes.Length;)
        {
            int read = stream.Read(bytes, offset, bytes.Length - offset);
            if (read == 0) throw new EndOfStreamException();
            offset += read;
        }
    }

    private static void Serve(string name, int parentSession, WaitHandle parentExit)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous,
                   TokenImpersonationLevel.Identification))
        {
            pipe.Connect(4500);
            uint peer;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out peer)) throw new IOException("Cannot identify the stream server.");
            CheckPeer(peer, parentSession);
            using (var pump = new FramePump(pipe))
            {
                var control = new Thread(() => pump.ReadControls(pipe)) { IsBackground = true };
                var watchdog = new Thread(() => {
                    if (WaitHandle.WaitAny(new WaitHandle[] { pump.Stopped, parentExit }) == 1) pump.Stop();
                    if (!pump.Finished.WaitOne(80)) Environment.Exit(0);
                }) { IsBackground = true };
                control.Start();
                watchdog.Start();
                try { pump.Run(); }
                finally { pump.Stop(); pump.Finished.Set(); }
            }
        }
    }
}

internal sealed class StreamConfig
{
    internal bool Running;
    internal bool Crisp;
    internal bool Manual;
    internal bool PreferH264 = true;
    internal int Width = 1280;
    internal int Height = 720;
    internal int MaxFps = 60;
    internal bool High;
    internal int CropX, CropY, CropW, CropH;
}

internal sealed class PixelFrame
{
    internal byte[] Bytes;
    internal int Width, Height, X, Y, DesktopWidth, DesktopHeight, Quality;
    internal string Backend;
    internal bool Manual;
    internal bool IsSnapshot;
    internal long TimestampUs;
}

internal sealed class FramePump : IDisposable
{
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint period);
    [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint period);
    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr order, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hwnd, int cmdShow);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [StructLayout(LayoutKind.Sequential)] private struct WinRect { internal int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out WinRect rect);

    internal readonly ManualResetEvent Stopped = new ManualResetEvent(false);
    internal readonly ManualResetEvent Finished = new ManualResetEvent(false);
    private readonly AutoResetEvent changed = new AutoResetEvent(false);
    private readonly AutoResetEvent frameReady = new AutoResetEvent(false);
    private readonly Stream pipe;
    private readonly object pipeWriteLock = new object();
    private readonly object frameLock = new object();
    private readonly Stack<byte[]> buffers = new Stack<byte[]>(3);
    private readonly DirectInputController directInput = new DirectInputController();
    private readonly ChildWindowGuard guard = new ChildWindowGuard(FocusTaskWindow);
    private byte[] writeScratch = new byte[262144];
    private StreamConfig config = new StreamConfig();
    private PixelFrame latestJpeg;
    private int forceKeyframeFlag;
    private int snapshotQualityPending;
    private ushort sequence;
    private string lastMetaJson = "";

    internal FramePump(Stream pipe) { this.pipe = pipe; }

    internal void Stop()
    {
        directInput.SetEnabled(false);
        Stopped.Set();
        changed.Set();
        frameReady.Set();
    }

    internal void ReadControls(Stream input)
    {
        var json = new JavaScriptSerializer();
        try
        {
            using (var reader = new StreamReader(input, Encoding.UTF8, false, 8192, true))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    var op = json.Deserialize<Dictionary<string, object>>(line);
                    if (op == null || !op.ContainsKey("cmd")) continue;
                    string cmd = Convert.ToString(op["cmd"]);
                    if (cmd == "stop") break;
                    if (cmd == "input")
                    {
                        directInput.Handle(op);
                        continue;
                    }
                    if (cmd == "keyframe")
                    {
                        Interlocked.Exchange(ref forceKeyframeFlag, 1);
                        changed.Set();
                        continue;
                    }
                    if (cmd == "snapshot")
                    {
                        int q = Dimension(op, "quality", 86, 40, 96);
                        Interlocked.Exchange(ref snapshotQualityPending, q);
                        changed.Set();
                        continue;
                    }
                    if (cmd == "focus")
                    {
                        int targetPid = Dimension(op, "pid", 0, 0, int.MaxValue);
                        string targetProc = op.ContainsKey("process") ? Convert.ToString(op["process"]) : "";
                        FocusTaskWindow(targetPid, targetProc);
                        continue;
                    }
                    if (cmd == "guard" || cmd == "clearPoint" || cmd == "sweep")
                    {
                        bool ok = true;
                        if (cmd == "guard")
                        {
                            int pid = Dimension(op, "pid", 0, 0, int.MaxValue);
                            string process = op.ContainsKey("process") ? Convert.ToString(op["process"]) : "";
                            ok = guard.Configure(pid, process, !op.ContainsKey("enabled") || Convert.ToBoolean(op["enabled"]));
                        }
                        else if (cmd == "clearPoint")
                        {
                            ok = op.ContainsKey("x") && op.ContainsKey("y") && guard.ClearPoint(Convert.ToInt32(op["x"]), Convert.ToInt32(op["y"]));
                        }
                        else guard.SweepForCapture();
                        if (op.ContainsKey("requestId"))
                        {
                            var bytes = Encoding.UTF8.GetBytes(json.Serialize(new { guardRequestId = op["requestId"], ok = ok, suppressedPopups = guard.Suppressed }));
                            WriteRaw(3, 0, 0, 0, bytes, bytes.Length);
                        }
                        continue;
                    }

                    var old = Volatile.Read(ref config);
                    bool manual = op.ContainsKey("manual") ? Convert.ToBoolean(op["manual"]) : old.Manual;
                    int defaultFps = manual ? 120 : 60;
                    int maxFps = op.ContainsKey("maxFps") ? Dimension(op, "maxFps", defaultFps, 15, 120) : defaultFps;
                    bool preferH264 = op.ContainsKey("codec") ? Convert.ToString(op["codec"]) != "jpeg" : old.PreferH264;
                    var next = new StreamConfig {
                        Running = cmd == "resume" || (cmd != "pause" && old.Running),
                        Crisp = cmd == "crisp",
                        Manual = manual,
                        PreferH264 = preferH264,
                        Width = Dimension(op, "width", old.Width, 640, 1920),
                        Height = Dimension(op, "height", old.Height, 360, 1080),
                        MaxFps = maxFps,
                        High = op.ContainsKey("quality") ? Convert.ToString(op["quality"]) == "high" : old.High,
                        CropX = Dimension(op, "cropX", old.CropX, 0, 16384),
                        CropY = Dimension(op, "cropY", old.CropY, 0, 16384),
                        CropW = Dimension(op, "cropW", old.CropW, 0, 16384),
                        CropH = Dimension(op, "cropH", old.CropH, 0, 16384),
                    };
                    directInput.SetEnabled(next.Manual && next.Running);
                    if (op.ContainsKey("guardPaused")) guard.SetManual(Convert.ToBoolean(op["guardPaused"]));
                    else if (op.ContainsKey("manual")) guard.SetManual(next.Manual);
                    if (cmd == "resume" || next.Width != old.Width || next.Height != old.Height || next.High != old.High)
                        Interlocked.Exchange(ref forceKeyframeFlag, 1);
                    Volatile.Write(ref config, next);
                    changed.Set();
                }
            }
        }
        catch (IOException) { }
        catch (ArgumentException) { }
        finally { Stop(); }
    }

    private static void FocusTaskWindow(int targetPid, string targetProcess, bool center = false)
    {
        if (targetPid <= 0 && String.IsNullOrWhiteSpace(targetProcess)) return;
        string expectedName = (targetProcess ?? "").Trim();
        if (expectedName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            expectedName = expectedName.Substring(0, expectedName.Length - 4);
        int ownSession = Process.GetCurrentProcess().SessionId;
        IntPtr bestPidHwnd = IntPtr.Zero;
        long bestPidArea = -1;
        IntPtr bestNameHwnd = IntPtr.Zero;
        long bestNameArea = -1;
        EnumWindows((hwnd, _) => {
            if (!IsWindowVisible(hwnd)) return true;
            uint winPid;
            GetWindowThreadProcessId(hwnd, out winPid);
            if (winPid == 0) return true;
            WinRect r;
            if (!GetWindowRect(hwnd, out r)) return true;
            long area = Math.Max(0L, (long)(r.Right - r.Left)) * Math.Max(0L, (long)(r.Bottom - r.Top));
            if (area < 100 && !IsIconic(hwnd)) return true;
            bool owned = GetWindow(hwnd, 4) != IntPtr.Zero; // GW_OWNER
            long score = owned ? area / 4 : area;
            if (targetPid > 0 && (int)winPid == targetPid)
            {
                if (score > bestPidArea) { bestPidArea = score; bestPidHwnd = hwnd; }
                return true;
            }
            if (expectedName.Length > 0)
            {
                try
                {
                    using (var proc = Process.GetProcessById((int)winPid))
                    {
                        if (proc.SessionId == ownSession &&
                            String.Equals(proc.ProcessName, expectedName, StringComparison.OrdinalIgnoreCase))
                        {
                            if (score > bestNameArea) { bestNameArea = score; bestNameHwnd = hwnd; }
                        }
                    }
                }
                catch { }
            }
            return true;
        }, IntPtr.Zero);
        IntPtr target = bestPidHwnd != IntPtr.Zero ? bestPidHwnd : bestNameHwnd;
        if (target == IntPtr.Zero) return;
        if (IsIconic(target)) ShowWindowAsync(target, 9); // SW_RESTORE
        else if (center && !IsZoomed(target))
        {
            WinRect rect;
            if (GetWindowRect(target, out rect))
            {
                var area = System.Windows.Forms.Screen.FromHandle(target).WorkingArea;
                int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
                if (width <= area.Width && height <= area.Height)
                    SetWindowPos(target, IntPtr.Zero, area.Left + (area.Width - width) / 2,
                        area.Top + (area.Height - height) / 2, 0, 0, 0x0015);
            }
        }
        IntPtr fg = GetForegroundWindow();
        uint curTid = GetCurrentThreadId();
        uint fgPid;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
        bool attached = false;
        try
        {
            if (fgTid != 0 && fgTid != curTid) attached = AttachThreadInput(curTid, fgTid, true);
            BringWindowToTop(target);
            SetForegroundWindow(target);
        }
        catch { }
        finally
        {
            if (attached) AttachThreadInput(curTid, fgTid, false);
        }
    }

    private static int Dimension(Dictionary<string, object> fields, string key, int old, int min, int max)
    {
        object value;
        if (!fields.TryGetValue(key, out value) || value == null) return old;
        int parsed;
        if (value is int) parsed = (int)value;
        else if (value is double) parsed = (int)Math.Round((double)value);
        else return old;
        return Math.Max(min, Math.Min(max, parsed));
    }

    private byte[] Rent(int size)
    {
        lock (frameLock)
        {
            while (buffers.Count > 0)
            {
                var candidate = buffers.Pop();
                if (candidate.Length == size) return candidate;
            }
        }
        return new byte[size];
    }

    private void Return(byte[] bytes)
    {
        if (bytes != null && buffers.Count < 3) buffers.Push(bytes);
    }

    internal void Run()
    {
        var capture = new Thread(Capture) { IsBackground = true };
        capture.Start();
        using (var encoded = new MemoryStream(262144))
        {
            while (!Stopped.WaitOne(0))
            {
                frameReady.WaitOne();
                PixelFrame frame;
                lock (frameLock) { frame = latestJpeg; latestJpeg = null; }
                if (frame == null) continue;
                try
                {
                    if (!Volatile.Read(ref config).Running && !frame.IsSnapshot) continue;
                    if (!frame.IsSnapshot) EmitMetaIfChanged(frame.Backend, "jpeg", "", frame.X, frame.Y, frame.DesktopWidth, frame.DesktopHeight);
                    var image = BitmapSource.Create(frame.Width, frame.Height, 96, 96, PixelFormats.Bgr32,
                        null, frame.Bytes, frame.Width * 4);
                    int encodeQuality = frame.Quality;
                    for (int attempt = 0; attempt < 2; attempt++)
                    {
                        encoded.Position = 0;
                        encoded.SetLength(0);
                        var jpeg = new JpegBitmapEncoder { QualityLevel = encodeQuality };
                        jpeg.Frames.Add(BitmapFrame.Create(image));
                        jpeg.Save(encoded);
                        if (!frame.IsSnapshot || encoded.Length <= 740000 || encodeQuality <= 58) break;
                        encodeQuality = Math.Max(58, encodeQuality - 16);
                    }
                    if (Volatile.Read(ref config).Running || frame.IsSnapshot)
                    {
                        byte flags = (byte)((frame.Manual ? 1 : 0) | 4 | (frame.IsSnapshot ? 8 : 0));
                        WriteTimestamped(1, flags, frame.Width, frame.Height, frame.TimestampUs, encoded.GetBuffer(), (int)encoded.Length);
                    }
                }
                finally { lock (frameLock) Return(frame.Bytes); }
            }
        }
        capture.Join(50);
    }

    private void EmitMetaIfChanged(string backend, string codec, string encoder, int x, int y, int dw, int dh)
    {
        int pid = Process.GetCurrentProcess().Id;
        string safeEnc = (encoder ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        string meta = String.Format(
            "{{\"ready\":true,\"backend\":\"{0}\",\"codec\":\"{1}\",\"encoder\":\"{2}\",\"x\":{3},\"y\":{4},\"width\":{5},\"height\":{6},\"pid\":{7},\"directInput\":true}}",
            backend, codec, safeEnc, x, y, dw, dh, pid);
        lock (pipeWriteLock)
        {
            if (meta == lastMetaJson) return;
            lastMetaJson = meta;
            byte[] bytes = Encoding.UTF8.GetBytes(meta);
            WriteRawLocked(3, 0, 0, 0, bytes, bytes.Length);
        }
    }

    private void WriteRaw(byte kind, byte flags, int width, int height, byte[] bytes, int length)
    {
        lock (pipeWriteLock)
        {
            WriteRawLocked(kind, flags, width, height, bytes, length);
        }
    }

    private void WriteRawLocked(byte kind, byte flags, int width, int height, byte[] bytes, int length)
    {
        int total = 16 + length;
        if (writeScratch.Length < total) writeScratch = new byte[Math.Max(total, writeScratch.Length * 2)];
        writeScratch[0] = 68; writeScratch[1] = 83; writeScratch[2] = 72; writeScratch[3] = 70;
        writeScratch[4] = kind;
        writeScratch[5] = flags;
        writeScratch[6] = (byte)width; writeScratch[7] = (byte)(width >> 8);
        writeScratch[8] = (byte)height; writeScratch[9] = (byte)(height >> 8);
        ushort seq = sequence++;
        writeScratch[10] = (byte)seq; writeScratch[11] = (byte)(seq >> 8);
        writeScratch[12] = (byte)length; writeScratch[13] = (byte)(length >> 8);
        writeScratch[14] = (byte)(length >> 16); writeScratch[15] = (byte)(length >> 24);
        if (length > 0) Buffer.BlockCopy(bytes, 0, writeScratch, 16, length);
        pipe.Write(writeScratch, 0, total);
    }

    private void WriteTimestamped(byte kind, byte flags, int width, int height, long timestampUs, byte[] bytes, int length)
    {
        lock (pipeWriteLock)
        {
            int payloadLen = 8 + length;
            int total = 16 + payloadLen;
            if (writeScratch.Length < total) writeScratch = new byte[Math.Max(total, writeScratch.Length * 2)];
            writeScratch[0] = 68; writeScratch[1] = 83; writeScratch[2] = 72; writeScratch[3] = 70;
            writeScratch[4] = kind;
            writeScratch[5] = (byte)(flags | 4); // bit2 = hasTimestamp
            writeScratch[6] = (byte)width; writeScratch[7] = (byte)(width >> 8);
            writeScratch[8] = (byte)height; writeScratch[9] = (byte)(height >> 8);
            ushort seq = sequence++;
            writeScratch[10] = (byte)seq; writeScratch[11] = (byte)(seq >> 8);
            writeScratch[12] = (byte)payloadLen; writeScratch[13] = (byte)(payloadLen >> 8);
            writeScratch[14] = (byte)(payloadLen >> 16); writeScratch[15] = (byte)(payloadLen >> 24);
            ulong ts = unchecked((ulong)timestampUs);
            for (int i = 0; i < 8; i++) writeScratch[16 + i] = (byte)(ts >> (i * 8));
            if (length > 0) Buffer.BlockCopy(bytes, 0, writeScratch, 24, length);
            pipe.Write(writeScratch, 0, total);
        }
    }

    private void Capture()
    {
        var clock = Stopwatch.StartNew();
        try
        {
            while (!Stopped.WaitOne(0))
            {
                if (!Volatile.Read(ref config).Running) { changed.WaitOne(); continue; }
                timeBeginPeriod(1);
                try { CaptureWhileVisible(clock); }
                finally { timeEndPeriod(1); }
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetBaseException().Message);
            Stop();
        }
    }

    private void CaptureWhileVisible(Stopwatch clock)
    {
        using (var source = new DesktopCapture())
        using (var timer = new Program.HighResWaitTimer())
        {
            WaitHandle[] waits = timer.Valid ? new WaitHandle[] { changed, timer } : new WaitHandle[] { changed };
            HardwareH264Encoder h264 = null;
            bool h264Failed = false;
            try
            {
                StreamConfig previous = null;
                ulong lastSignature = 0;
                long lastChange = clock.ElapsedMilliseconds;
                bool settled = false;
                double nextFrame = clock.Elapsed.TotalMilliseconds;
                string backend = "";
                DesktopBounds bounds = default(DesktopBounds);
                long frameIndex = 0;
                long lastKeyframeMs = 0;
                long visibleStartedMs = clock.ElapsedMilliseconds;
                bool emittedAnyFrame = false;

                while (!Stopped.WaitOne(0))
                {
                    var settings = Volatile.Read(ref config);
                    if (!settings.Running) return;

                    int targetFps = Math.Max(15, Math.Min(120, settings.MaxFps));
                    bool crisp = settings.Crisp && previous != settings;
                    bool reconfigure = crisp || previous == null || previous.Width != settings.Width ||
                        previous.Height != settings.Height || previous.High != settings.High ||
                        previous.PreferH264 != settings.PreferH264 ||
                        previous.CropW != settings.CropW || previous.CropH != settings.CropH;
                    previous = settings;

                    int snapQ = Interlocked.Exchange(ref snapshotQualityPending, 0);
                    if (snapQ > 0)
                    {
                        // Always capture agent watch snapshots at native 1:1 desktop resolution (not sidebar stream size)
                        // so screenshot pixels match guest-agent desktop coordinates directly and never fluctuate mid-session.
                        if (source.SampleJpeg(int.MaxValue, int.MaxValue, true, true) ||
                            source.SampleGdiOnly(int.MaxValue, int.MaxValue, true))
                        {
                            EnqueueJpeg(source, snapQ, settings.Manual, true, Program.UtcMicros());
                        }
                    }

                    // Try GPU H.264 zero-copy path first whenever DXGI is active & H264 preferred
                    bool wantH264 = settings.PreferH264 && !h264Failed;
                    if (wantH264 && source.EnsureDxgi())
                    {
                        var curBounds = source.Bounds;
                        int srcW = settings.CropW > 0 ? settings.CropW : curBounds.Width;
                        int srcH = settings.CropH > 0 ? settings.CropH : curBounds.Height;
                        double scale = Math.Min(1.0, Math.Min((double)settings.Width / Math.Max(1, srcW), (double)settings.Height / Math.Max(1, srcH)));
                        int encW = Math.Max(64, ((int)Math.Round(srcW * scale) / 2) * 2);
                        int encH = Math.Max(64, ((int)Math.Round(srcH * scale) / 2) * 2);

                        if (h264 != null && (h264.Width != encW || h264.Height != encH || h264.HighQuality != settings.High))
                        {
                            h264.Dispose();
                            h264 = null;
                        }
                        if (h264 == null)
                        {
                            h264 = HardwareH264Encoder.TryCreate(
                                source.DxgiDevice, source.DxgiContext,
                                curBounds.Width, curBounds.Height, encW, encH, targetFps, settings.High,
                                settings.CropX, settings.CropY, settings.CropW, settings.CropH);
                            if (h264 == null) h264Failed = true;
                            else
                            {
                                Interlocked.Exchange(ref forceKeyframeFlag, 1);
                                EmitMetaIfChanged("dxgi", "h264", h264.EncoderName, curBounds.X, curBounds.Y, curBounds.Width, curBounds.Height);
                            }
                        }

                        if (h264 != null)
                        {
                            bool needKey = Interlocked.Exchange(ref forceKeyframeFlag, 0) != 0 ||
                                (clock.ElapsedMilliseconds - lastKeyframeMs >= 2000);
                            uint waitMs = settings.Manual ? 6u : (clock.ElapsedMilliseconds - lastChange > 1500 ? 32u : 12u);
                            IntPtr gpuTex;
                            bool gotTex = source.AcquireGpuFrame(reconfigure || needKey, waitMs, out gpuTex);
                            if (gotTex && gpuTex != IntPtr.Zero)
                            {
                                try
                                {
                                    long tsUs = Program.UtcMicros();
                                    long durHns = 10000000L / targetFps;
                                    var encoded = h264.EncodeTexture(gpuTex, frameIndex++ * durHns, durHns, needKey);
                                    if (encoded != null && encoded.Data != null && encoded.Data.Length > 0)
                                    {
                                        EmitMetaIfChanged("dxgi", "h264", h264.EncoderName, curBounds.X, curBounds.Y, curBounds.Width, curBounds.Height);
                                        emittedAnyFrame = true;
                                        lastChange = clock.ElapsedMilliseconds;
                                        if (encoded.IsKeyframe) lastKeyframeMs = lastChange;
                                        byte flags = (byte)((settings.Manual ? 1 : 0) | (encoded.IsKeyframe ? 2 : 0) | 4);
                                        byte pktType = (byte)(encoded.IsKeyframe ? 5 : 6);
                                        WriteTimestamped(pktType, flags, h264.Width, h264.Height, tsUs, encoded.Data, encoded.Data.Length);
                                    }
                                }
                                catch (Exception encErr)
                                {
                                    Console.Error.WriteLine("H264 encode fallback to JPEG: " + encErr.Message);
                                    h264.Dispose();
                                    h264 = null;
                                    h264Failed = true;
                                }
                            }
                            else if (!emittedAnyFrame && clock.ElapsedMilliseconds - visibleStartedMs >= 250)
                            {
                                // Static desktop before DXGI presents its first dirty frame: prime once via GDI
                                // without tearing down DXGI/H.264 so the viewer sees the screen immediately.
                                if (source.SampleGdiOnly(settings.Width, settings.Height, true))
                                {
                                    emittedAnyFrame = true;
                                    EnqueueJpeg(source, settings.High ? 92 : 82, settings.Manual, false, Program.UtcMicros());
                                }
                            }
                            double nowH = clock.Elapsed.TotalMilliseconds;
                            double frameBudget = 1000.0 / targetFps;
                            nextFrame = Math.Max(nowH, nextFrame + frameBudget);
                            double sleepH = nextFrame - nowH;
                            if (sleepH > 0.5) SleepPrecise(timer, waits, sleepH);
                            continue;
                        }
                    }

                    // Fallback JPEG path (also upgraded to 60-120 FPS & non-sleeping manual mode)
                    if (h264 != null) { h264.Dispose(); h264 = null; }
                    bool fresh = source.SampleJpeg(settings.Width, settings.Height, reconfigure, crisp && !settings.Manual);
                    bool usesDxgi = source.Backend == "dxgi";
                    ulong signature = fresh && !usesDxgi ? source.Signature() : lastSignature;
                    var sampledBounds = source.Bounds;
                    if (fresh && (reconfigure || usesDxgi || signature != lastSignature || source.Backend != backend ||
                        sampledBounds.X != bounds.X || sampledBounds.Y != bounds.Y ||
                        sampledBounds.Width != bounds.Width || sampledBounds.Height != bounds.Height))
                    {
                        lastChange = clock.ElapsedMilliseconds;
                        settled = crisp;
                        lastSignature = signature;
                        backend = source.Backend;
                        bounds = sampledBounds;
                        EnqueueJpeg(source, settings.High ? 95 : crisp ? 86 : 76, settings.Manual, false, Program.UtcMicros());
                    }
                    else if (!settled && !settings.Manual && clock.ElapsedMilliseconds - lastChange >= 450 &&
                             source.SampleJpeg(settings.Width, settings.Height, true, true))
                    {
                        settled = true;
                        EnqueueJpeg(source, settings.High ? 95 : 86, false, false, Program.UtcMicros());
                    }
                    double now = clock.Elapsed.TotalMilliseconds;
                    nextFrame = Math.Max(now, nextFrame + 1000.0 / targetFps);
                    double wait = !settings.Manual && settled && source.Backend == "gdi" ? 65 : nextFrame - now;
                    if (wait > 0.5) SleepPrecise(timer, waits, wait);
                }
            }
            finally
            {
                if (h264 != null) h264.Dispose();
            }
        }
    }

    private void SleepPrecise(Program.HighResWaitTimer timer, WaitHandle[] waits, double waitMs)
    {
        if (timer.Valid && timer.ArmMs(waitMs)) WaitHandle.WaitAny(waits);
        else changed.WaitOne((int)Math.Ceiling(waitMs));
    }

    private void EnqueueJpeg(DesktopCapture source, int quality, bool manual, bool isSnapshot, long timestampUs)
    {
        int width = source.Width, height = source.Height;
        byte[] bytes = Rent(checked(width * height * 4));
        source.Copy(bytes);
        var bounds = source.Bounds;
        lock (frameLock)
        {
            if (latestJpeg != null)
            {
                if (latestJpeg.IsSnapshot && !isSnapshot) { Return(bytes); return; }
                Return(latestJpeg.Bytes);
            }
            latestJpeg = new PixelFrame {
                Bytes = bytes, Width = width, Height = height, X = bounds.X, Y = bounds.Y,
                DesktopWidth = bounds.Width, DesktopHeight = bounds.Height, Quality = quality,
                Backend = source.Backend, Manual = manual, IsSnapshot = isSnapshot, TimestampUs = timestampUs
            };
        }
        frameReady.Set();
    }

    public void Dispose()
    {
        guard.Dispose();
        Stop();
    }
}

internal struct DesktopBounds
{
    internal int X, Y, Width, Height;
}

internal sealed class DesktopCapture : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct BitmapInfo
    {
        internal int Size, Width, Height;
        internal ushort Planes, BitCount;
        internal int Compression, SizeImage, XPelsPerMeter, YPelsPerMeter, ClrUsed, ClrImportant;
        internal static BitmapInfo Create(int width, int height)
        {
            return new BitmapInfo { Size = 40, Width = width, Height = -height, Planes = 1, BitCount = 32 };
        }
    }

    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapInfo info,
        uint usage, out IntPtr pixels, IntPtr section, uint offset);
    [DllImport("gdi32.dll")] private static extern int SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32.dll")] private static extern bool SetBrushOrgEx(IntPtr dc, int x, int y, IntPtr old);
    [DllImport("gdi32.dll")] private static extern bool StretchBlt(IntPtr dc, int x, int y, int width, int height,
        IntPtr source, int sx, int sy, int sw, int sh, uint raster);
    [DllImport("gdi32.dll")] private static extern int StretchDIBits(IntPtr dc, int x, int y, int width, int height,
        int sx, int sy, int sw, int sh, IntPtr source, ref BitmapInfo info, uint usage, uint raster);
    [DllImport("gdi32.dll")] private static extern bool GdiFlush();

    private readonly IntPtr screen = GetDC(IntPtr.Zero);
    private readonly IntPtr memory;
    private IntPtr previous, bitmap, pixels;
    private Duplication dxgi;
    private readonly Stopwatch retryClock = Stopwatch.StartNew();
    private long nextDxgiTryMs;
    internal int Width { get; private set; }
    internal int Height { get; private set; }
    internal DesktopBounds Bounds { get; private set; }
    internal string Backend { get { return dxgi == null ? "gdi" : "dxgi"; } }
    internal IntPtr DxgiDevice { get { return dxgi != null ? dxgi.Device : IntPtr.Zero; } }
    internal IntPtr DxgiContext { get { return dxgi != null ? dxgi.Context : IntPtr.Zero; } }

    internal DesktopCapture()
    {
        if (screen == IntPtr.Zero) throw new IOException("Child desktop device context is unavailable.");
        memory = CreateCompatibleDC(screen);
        if (memory == IntPtr.Zero)
        {
            ReleaseDC(IntPtr.Zero, screen);
            throw new IOException("Could not create the child capture device context.");
        }
    }

    private DesktopBounds ReadBounds()
    {
        return new DesktopBounds {
            X = GetSystemMetrics(76), Y = GetSystemMetrics(77),
            Width = GetSystemMetrics(78), Height = GetSystemMetrics(79)
        };
    }

    internal bool EnsureDxgi()
    {
        var bounds = ReadBounds();
        if (bounds.Width <= 0 || bounds.Height <= 0) return false;
        var old = Bounds;
        if (old.Width != bounds.Width || old.Height != bounds.Height || old.X != bounds.X || old.Y != bounds.Y)
        {
            if (dxgi != null) { dxgi.Dispose(); dxgi = null; }
            nextDxgiTryMs = 0;
        }
        Bounds = bounds;
        if (dxgi != null) return true;
        if (retryClock.ElapsedMilliseconds < nextDxgiTryMs) return false;
        if (GetSystemMetrics(80) == 1) dxgi = Duplication.TryOpen();
        if (dxgi == null) nextDxgiTryMs = retryClock.ElapsedMilliseconds + 3000;
        return dxgi != null;
    }

    internal bool AcquireGpuFrame(bool force, uint timeoutMs, out IntPtr gpuTexture)
    {
        gpuTexture = IntPtr.Zero;
        if (dxgi == null) return false;
        try
        {
            return dxgi.AcquireGpuCopy(Bounds.Width, Bounds.Height, force, timeoutMs, out gpuTexture);
        }
        catch (Duplication.AccessLost)
        {
            dxgi.Dispose();
            dxgi = Duplication.TryOpen();
            return false;
        }
        catch (COMException)
        {
            dxgi.Dispose();
            dxgi = null;
            nextDxgiTryMs = retryClock.ElapsedMilliseconds + 3000;
            return false;
        }
    }

    internal bool SampleJpeg(int limitW, int limitH, bool force, bool crisp)
    {
        var bounds = ReadBounds();
        if (bounds.Width <= 0 || bounds.Height <= 0) return false;
        var old = Bounds;
        if (old.Width != bounds.Width || old.Height != bounds.Height || old.X != bounds.X || old.Y != bounds.Y)
        {
            if (dxgi != null) { dxgi.Dispose(); dxgi = null; }
            nextDxgiTryMs = 0;
            force = true;
        }
        Bounds = bounds;
        if (dxgi == null && retryClock.ElapsedMilliseconds >= nextDxgiTryMs)
        {
            if (GetSystemMetrics(80) == 1) dxgi = Duplication.TryOpen();
            if (dxgi == null) nextDxgiTryMs = retryClock.ElapsedMilliseconds + 3000;
        }
        double scale = Math.Min(1, Math.Min((double)limitW / bounds.Width, (double)limitH / bounds.Height));
        int width = Math.Max(1, (int)Math.Round(bounds.Width * scale));
        int height = Math.Max(1, (int)Math.Round(bounds.Height * scale));
        if (width != Width || height != Height)
        {
            FreeBitmap();
            var info = BitmapInfo.Create(width, height);
            bitmap = CreateDIBSection(memory, ref info, 0, out pixels, IntPtr.Zero, 0);
            if (bitmap == IntPtr.Zero) throw new IOException("Could not allocate the child capture bitmap.");
            previous = SelectObject(memory, bitmap);
            if (previous == IntPtr.Zero) throw new IOException("Could not select the child capture bitmap.");
            Width = width;
            Height = height;
            force = true;
        }
        SetStretchBltMode(memory, crisp ? 4 : 3);
        if (crisp) SetBrushOrgEx(memory, 0, 0, IntPtr.Zero);

        if (dxgi != null)
        {
            try
            {
                return dxgi.SampleCpu(bounds.Width, bounds.Height, force, (data, pitch) => {
                    var info = BitmapInfo.Create(pitch / 4, bounds.Height);
                    return StretchDIBits(memory, 0, 0, width, height, 0, 0, bounds.Width, bounds.Height,
                        data, ref info, 0, 0x00CC0020) > 0 && GdiFlush();
                });
            }
            catch (Duplication.AccessLost)
            {
                dxgi.Dispose();
                dxgi = Duplication.TryOpen();
                if (dxgi != null) return false;
            }
            catch (COMException)
            {
                dxgi.Dispose();
                dxgi = null;
                nextDxgiTryMs = retryClock.ElapsedMilliseconds + 3000;
            }
        }
        return StretchBlt(memory, 0, 0, width, height, screen, bounds.X, bounds.Y,
            bounds.Width, bounds.Height, 0x00CC0020) && GdiFlush();
    }

    internal bool SampleGdiOnly(int limitW, int limitH, bool crisp)
    {
        var bounds = ReadBounds();
        if (bounds.Width <= 0 || bounds.Height <= 0) return false;
        Bounds = bounds;
        double scale = Math.Min(1, Math.Min((double)limitW / bounds.Width, (double)limitH / bounds.Height));
        int width = Math.Max(1, (int)Math.Round(bounds.Width * scale));
        int height = Math.Max(1, (int)Math.Round(bounds.Height * scale));
        if (width != Width || height != Height)
        {
            FreeBitmap();
            var info = BitmapInfo.Create(width, height);
            bitmap = CreateDIBSection(memory, ref info, 0, out pixels, IntPtr.Zero, 0);
            if (bitmap == IntPtr.Zero) throw new IOException("Could not allocate the child capture bitmap.");
            previous = SelectObject(memory, bitmap);
            if (previous == IntPtr.Zero) throw new IOException("Could not select the child capture bitmap.");
            Width = width;
            Height = height;
        }
        SetStretchBltMode(memory, crisp ? 4 : 3);
        if (crisp) SetBrushOrgEx(memory, 0, 0, IntPtr.Zero);
        return StretchBlt(memory, 0, 0, width, height, screen, bounds.X, bounds.Y,
            bounds.Width, bounds.Height, 0x00CC0020) && GdiFlush();
    }

    internal unsafe ulong Signature()
    {
        const ulong rgb = 0x00FFFFFF00FFFFFFUL;
        ulong signature = 14695981039346656037UL;
        ulong* words = (ulong*)pixels.ToPointer();
        int length = Width * Height / 2;
        for (int i = 0; i < length; i += 8)
            signature = (signature ^ (words[i] & rgb)) * 1099511628211UL;
        return signature;
    }

    internal void Copy(byte[] destination) { Marshal.Copy(pixels, destination, 0, destination.Length); }

    private void FreeBitmap()
    {
        if (previous != IntPtr.Zero) SelectObject(memory, previous);
        if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
        previous = bitmap = IntPtr.Zero;
    }

    public void Dispose()
    {
        if (dxgi != null) dxgi.Dispose();
        FreeBitmap();
        DeleteDC(memory);
        ReleaseDC(IntPtr.Zero, screen);
    }
}

internal sealed class Duplication : IDisposable
{
    private static readonly Guid DxgiDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
    private static readonly Guid DxgiOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
    private static readonly Guid Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
    private const int WaitTimeout = unchecked((int)0x887A0027);
    private const int Lost = unchecked((int)0x887A0026);
    internal sealed class AccessLost : Exception { }

    [StructLayout(LayoutKind.Sequential)]
    private struct TextureDescription
    {
        internal int Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality;
        internal int Usage, BindFlags, CpuAccess, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Mapping
    {
        internal IntPtr Data;
        internal int RowPitch, DepthPitch;
    }

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags,
        IntPtr levels, uint count, uint sdk, out IntPtr device, out uint level, out IntPtr context);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetAdapter(IntPtr self, out IntPtr adapter);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int EnumOutput(IntPtr self, int index, out IntPtr output);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int DuplicateOutput(IntPtr self, IntPtr device, out IntPtr output);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int Acquire(IntPtr self, uint ms, IntPtr info, out IntPtr resource);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ReleaseFrame(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void GetTextureDesc(IntPtr self, out TextureDescription desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MakeTexture(IntPtr self, ref TextureDescription desc, IntPtr initial, out IntPtr texture);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void CopyResource(IntPtr self, IntPtr to, IntPtr from);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MapResource(IntPtr self, IntPtr resource, int sub, int mode, uint flags, out Mapping result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void UnmapResource(IntPtr self, IntPtr resource, int sub);

    private IntPtr device, context, duplication, gpuCopy, staging;
    private IntPtr frameInfo;
    private Acquire acquire;
    private ReleaseFrame releaseFrame;
    private CopyResource copy;
    private MapResource map;
    private UnmapResource unmap;
    private bool hasGpuPixels;
    private bool hasStagingPixels;

    internal IntPtr Device { get { return device; } }
    internal IntPtr Context { get { return context; } }

    private static T Method<T>(IntPtr instance, int slot) where T : class
    {
        var address = Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), slot * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(address, typeof(T));
    }

    private static IntPtr Query(IntPtr instance, Guid iid)
    {
        IntPtr result;
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(instance, ref iid, out result));
        return result;
    }

    internal static Duplication TryOpen()
    {
        var source = new Duplication();
        IntPtr dxgi = IntPtr.Zero, adapter = IntPtr.Zero, output = IntPtr.Zero, output1 = IntPtr.Zero;
        try
        {
            uint level;
            // BGRA_SUPPORT | VIDEO_SUPPORT (0x820); fallback to BGRA_SUPPORT (0x20)
            int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x820, IntPtr.Zero, 0, 7,
                out source.device, out level, out source.context);
            if (hr < 0)
            {
                Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7,
                    out source.device, out level, out source.context));
            }
            dxgi = Query(source.device, DxgiDevice);
            Marshal.ThrowExceptionForHR(Method<GetAdapter>(dxgi, 7)(dxgi, out adapter));
            Marshal.ThrowExceptionForHR(Method<EnumOutput>(adapter, 7)(adapter, 0, out output));
            output1 = Query(output, DxgiOutput1);
            Marshal.ThrowExceptionForHR(Method<DuplicateOutput>(output1, 22)(output1, source.device, out source.duplication));
            source.acquire = Method<Acquire>(source.duplication, 8);
            source.releaseFrame = Method<ReleaseFrame>(source.duplication, 14);
            source.copy = Method<CopyResource>(source.context, 47);
            source.map = Method<MapResource>(source.context, 14);
            source.unmap = Method<UnmapResource>(source.context, 15);
            source.frameInfo = Marshal.AllocHGlobal(64);
            return source;
        }
        catch (COMException) { source.Dispose(); return null; }
        catch (DllNotFoundException) { source.Dispose(); return null; }
        finally { Free(ref output1); Free(ref output); Free(ref adapter); Free(ref dxgi); }
    }

    internal bool AcquireGpuCopy(int width, int height, bool force, uint timeoutMs, out IntPtr textureOut)
    {
        textureOut = IntPtr.Zero;
        // Loop briefly on pointer-only updates (LastPresentTime == 0) so we never waste a full frame slot!
        for (int attempt = 0; attempt < 3; attempt++)
        {
            IntPtr resource;
            int status = acquire(duplication, (force || attempt > 0) ? 0u : timeoutMs, frameInfo, out resource);
            if (status == Lost) throw new AccessLost();
            if (status == WaitTimeout)
            {
                if (force && hasGpuPixels && gpuCopy != IntPtr.Zero) { textureOut = gpuCopy; return true; }
                return false;
            }
            Marshal.ThrowExceptionForHR(status);
            IntPtr texture = IntPtr.Zero;
            try
            {
                bool hasPresent = Marshal.ReadInt64(frameInfo, 0) != 0;
                if (!force && !hasPresent) continue; // skip pointer-only event immediately without sleeping
                texture = Query(resource, Texture2D);
                if (gpuCopy == IntPtr.Zero)
                {
                    TextureDescription desc;
                    Method<GetTextureDesc>(texture, 10)(texture, out desc);
                    if (desc.Width != width || desc.Height != height || desc.Format != 87)
                        throw new COMException("Desktop duplication output does not cover the virtual desktop.");
                    desc.Usage = 0; // DEFAULT (GPU VRAM)
                    desc.BindFlags = 0x28; // SHADER_RESOURCE | RENDER_TARGET
                    desc.CpuAccess = 0;
                    desc.MiscFlags = 0;
                    Marshal.ThrowExceptionForHR(Method<MakeTexture>(device, 5)(device, ref desc, IntPtr.Zero, out gpuCopy));
                }
                copy(context, gpuCopy, texture);
                hasGpuPixels = true;
                textureOut = gpuCopy;
                return true;
            }
            finally { Free(ref texture); Free(ref resource); releaseFrame(duplication); }
        }
        if (force && hasGpuPixels && gpuCopy != IntPtr.Zero) { textureOut = gpuCopy; return true; }
        return false;
    }

    internal bool SampleCpu(int width, int height, bool force, Func<IntPtr, int, bool> render)
    {
        IntPtr tex;
        bool got = AcquireGpuCopy(width, height, force, 8u, out tex);
        if (!got)
        {
            if (!force || !hasStagingPixels || staging == IntPtr.Zero) return false;
        }
        else
        {
            if (staging == IntPtr.Zero)
            {
                TextureDescription desc;
                Method<GetTextureDesc>(tex, 10)(tex, out desc);
                desc.Usage = 3;
                desc.BindFlags = 0;
                desc.CpuAccess = 0x20000;
                desc.MiscFlags = 0;
                Marshal.ThrowExceptionForHR(Method<MakeTexture>(device, 5)(device, ref desc, IntPtr.Zero, out staging));
            }
            copy(context, staging, tex);
            hasStagingPixels = true;
        }
        Mapping pixels;
        Marshal.ThrowExceptionForHR(map(context, staging, 0, 1, 0, out pixels));
        try { return render(pixels.Data, pixels.RowPitch); }
        finally { unmap(context, staging, 0); }
    }

    private static void Free(ref IntPtr handle)
    {
        if (handle != IntPtr.Zero) { Marshal.Release(handle); handle = IntPtr.Zero; }
    }

    public void Dispose()
    {
        Free(ref staging); Free(ref gpuCopy); Free(ref duplication); Free(ref context); Free(ref device);
        if (frameInfo != IntPtr.Zero) { Marshal.FreeHGlobal(frameInfo); frameInfo = IntPtr.Zero; }
    }
}
