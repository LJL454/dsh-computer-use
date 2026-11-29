using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal sealed class ChildWindowGuard : IDisposable
{
    private static readonly HashSet<string> ShellClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        { "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW" };
    private static readonly HashSet<string> SystemProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        { "CredentialUIBroker", "consent", "LogonUI", "winlogon", "guest-agent", "app-streamer" };
    private delegate bool EnumWindow(IntPtr window, IntPtr context);
    private delegate void WinEvent(IntPtr hook, uint kind, IntPtr window, int objectId, int childId, uint thread, uint time);
    [StructLayout(LayoutKind.Sequential)] private struct Point { internal int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct Rect { internal int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        internal uint Size, Usage, Pid;
        internal IntPtr Heap;
        internal uint Module, Threads, Parent;
        internal int Priority;
        internal uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Name;
    }
    [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindow callback, IntPtr context);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumWindow callback, IntPtr context);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint cmd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int show);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr order, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEvent callback, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);

    private readonly int session = Process.GetCurrentProcess().SessionId;
    private readonly object mutex = new object();
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly Dictionary<IntPtr, int> hidden = new Dictionary<IntPtr, int>();
    private readonly Dictionary<uint, ProcessEntry> processes = new Dictionary<uint, ProcessEntry>();
    private readonly HashSet<uint> family = new HashSet<uint>();
    private readonly Action<int, string, bool> focus;
    private Thread thread;
    private volatile bool disposed;
    private bool manual;
    private uint target;
    private string expectedName = "";
    private long checkedAt = -1000;
    private long lastSweep = -1000;
    private int suppressed;

    internal ChildWindowGuard(Action<int, string, bool> focus) { this.focus = focus; }

    private bool Active { get { return !disposed && target != 0 && !manual; } }
    internal int Suppressed { get { lock (mutex) { return suppressed; } } }

    internal bool Configure(int pid, string name, bool enabled)
    {
        lock (mutex)
        {
            uint child;
            if (!enabled) { target = 0; return true; }
            if (pid <= 0 || !ProcessIdToSessionId((uint)pid, out child) || child != (uint)session) return false;
            target = (uint)pid;
            expectedName = System.IO.Path.GetFileNameWithoutExtension(name ?? "");
            hidden.Clear();
            suppressed = 0;
            checkedAt = -1000;
            if (thread == null)
            {
                thread = new Thread(EventLoop) { IsBackground = true };
                thread.SetApartmentState(ApartmentState.STA);
                thread.Start();
            }
            focus(pid, expectedName, true);
        }
        SweepForCapture();
        return true;
    }

    internal void SetManual(bool value)
    {
        lock (mutex)
        {
            if (manual == value) return;
            manual = value;
            if (!manual) Sweep(true);
        }
    }

    private void EventLoop()
    {
        WinEvent handler = delegate(IntPtr hook, uint kind, IntPtr window, int obj, int child, uint tid, uint time) {
            if (window != IntPtr.Zero && obj == 0 && child == 0) Sweep(false);
        };
        IntPtr shown = SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, handler, 0, 0, 2);
        IntPtr foreground = SetWinEventHook(3, 3, IntPtr.Zero, handler, 0, 0, 2);
        try
        {
            using (var timer = new System.Windows.Forms.Timer { Interval = 400 })
            {
                timer.Tick += (sender, args) => { if (disposed) Application.ExitThread(); else Sweep(false); };
                timer.Start();
                if (!disposed) Application.Run();
            }
        }
        finally
        {
            if (shown != IntPtr.Zero) UnhookWinEvent(shown);
            if (foreground != IntPtr.Zero) UnhookWinEvent(foreground);
            GC.KeepAlive(handler);
        }
    }

    private void ReadFamily(bool fresh)
    {
        if (!fresh && clock.ElapsedMilliseconds - checkedAt < 200) return;
        checkedAt = clock.ElapsedMilliseconds;
        processes.Clear();
        family.Clear();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) return;
        try
        {
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            if (Process32First(snapshot, ref entry))
                do { processes[entry.Pid] = entry; } while (Process32Next(snapshot, ref entry));
        }
        finally { CloseHandle(snapshot); }
        family.Add(target);
        foreach (var entry in processes.Values)
        {
            if (expectedName.Length > 0 && String.Equals(System.IO.Path.GetFileNameWithoutExtension(entry.Name), expectedName, StringComparison.OrdinalIgnoreCase))
                family.Add(entry.Pid);
        }
        bool expanded;
        do
        {
            expanded = false;
            foreach (var entry in processes.Values)
                if (family.Contains(entry.Parent) && family.Add(entry.Pid)) expanded = true;
        } while (expanded);
    }

    private static uint OwnerPid(IntPtr window)
    {
        uint pid;
        GetWindowThreadProcessId(window, out pid);
        return pid;
    }

    private bool OwnSession(uint pid)
    {
        uint ownerSession;
        return pid != 0 && ProcessIdToSessionId(pid, out ownerSession) && ownerSession == (uint)session;
    }

    private bool IsTargetWindow(IntPtr window)
    {
        for (IntPtr owner = window; owner != IntPtr.Zero; owner = GetWindow(owner, 4))
        {
            uint pid = OwnerPid(owner);
            if (family.Contains(pid) && OwnSession(pid)) return true;
        }
        ProcessEntry entry;
        if (!processes.TryGetValue(OwnerPid(window), out entry) || !String.Equals(entry.Name, "ApplicationFrameHost.exe", StringComparison.OrdinalIgnoreCase)) return false;
        bool childTarget = false;
        EnumChildWindows(window, (child, _) => {
            uint pid = OwnerPid(child);
            childTarget = family.Contains(pid) && OwnSession(pid);
            return !childTarget;
        }, IntPtr.Zero);
        return childTarget;
    }

    private bool CanHide(IntPtr window)
    {
        if (window == IntPtr.Zero || !IsWindowVisible(window) || IsIconic(window) || !OwnSession(OwnerPid(window)) || IsTargetWindow(window)) return false;
        int count;
        Rect rect;
        if (hidden.TryGetValue(window, out count) && count > 2 && GetWindowRect(window, out rect) &&
            rect.Left == -24000 && rect.Top == -24000) return false;
        var name = new StringBuilder(128);
        GetClassName(window, name, name.Capacity);
        if (ShellClasses.Contains(name.ToString())) return false;
        ProcessEntry entry;
        return processes.TryGetValue(OwnerPid(window), out entry) && !SystemProcesses.Contains(System.IO.Path.GetFileNameWithoutExtension(entry.Name));
    }

    private void Hide(IntPtr window)
    {
        int count;
        hidden.TryGetValue(window, out count);
        SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, 0x0013);
        if (count < 2) ShowWindowAsync(window, 0);
        else SetWindowPos(window, new IntPtr(1), -24000, -24000, 0, 0, 0x0011);
        hidden[window] = count + 1;
        suppressed++;
    }

    private bool Sweep(bool fresh)
    {
        lock (mutex)
        {
            if (!Active || (!fresh && clock.ElapsedMilliseconds - lastSweep < 80)) return false;
            lastSweep = clock.ElapsedMilliseconds;
            ReadFamily(fresh);
            if (!OwnSession(target) || processes.Count == 0) return false;
            bool changed = false;
            EnumWindows((window, _) => {
                if (CanHide(window)) { Hide(window); changed = true; }
                return true;
            }, IntPtr.Zero);
            if ((changed || fresh) && !IsTargetWindow(GetForegroundWindow())) focus((int)target, expectedName, false);
            foreach (var handle in new List<IntPtr>(hidden.Keys)) if (!IsWindow(handle)) hidden.Remove(handle);
            return changed;
        }
    }

    internal void SweepForCapture()
    {
        if (Sweep(true)) Thread.Sleep(60);
    }

    private IntPtr WindowAt(int x, int y)
    {
        return GetAncestor(WindowFromPoint(new Point { X = x, Y = y }), 2);
    }

    internal bool ClearPoint(int x, int y)
    {
        lock (mutex)
        {
            if (!Active || !OwnSession(target)) return false;
            ReadFamily(false);
            var hit = WindowAt(x, y);
            if (IsTargetWindow(hit)) return true;
            if (CanHide(hit)) Hide(hit);
            focus((int)target, expectedName, false);
        }
        Thread.Sleep(60);
        lock (mutex) return Active && IsTargetWindow(WindowAt(x, y));
    }

    public void Dispose() { disposed = true; }
}
