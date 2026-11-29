using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;

internal static class ChildSessionSetup
{
    private const string TerminalServerKey = @"SYSTEM\CurrentControlSet\Control\Terminal Server";
    private const string ServiceKey = @"SYSTEM\CurrentControlSet\Services\TermService";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSIsChildSessionsEnabled(out bool enabled);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSEnableChildSessions(bool enabled);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, out IntPtr result, int size, out int returned);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenSCManager(string machine, string database, uint access);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenService(IntPtr manager, string service, uint access);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ChangeServiceConfig(IntPtr service, uint serviceType, uint startType, uint errorControl,
        string binary, string group, IntPtr tag, string dependencies, string account, string password, string displayName);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(IntPtr handle);

    private static bool Elevated(WindowsIdentity identity)
    {
        return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
    }

    private static bool CanElevate(WindowsIdentity identity)
    {
        if (Elevated(identity)) return true;
        IntPtr linked;
        int size;
        if (!GetTokenInformation(identity.Token, 19, out linked, IntPtr.Size, out size)) return false;
        try { using (var full = new WindowsIdentity(linked)) return Elevated(full); }
        finally { CloseHandle(linked); }
    }

    private static int RegistryInt(string path, string key, int fallback)
    {
        using (var branch = Registry.LocalMachine.OpenSubKey(path))
        {
            var entry = branch == null ? null : branch.GetValue(key);
            return entry is int ? (int)entry : fallback;
        }
    }

    private static object Status()
    {
        int build = Environment.OSVersion.Version.Build;
        using (var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion"))
        {
            int actual;
            if (key != null && Int32.TryParse(Convert.ToString(key.GetValue("CurrentBuildNumber")), out actual)) build = actual;
        }
        bool enabled = false;
        bool supported = build >= 10240 && WTSIsChildSessionsEnabled(out enabled);
        int start = RegistryInt(ServiceKey, "Start", -1);
        string serviceStatus = "Unavailable";
        using (var service = new ServiceController("TermService"))
        {
            try { serviceStatus = service.Status.ToString(); }
            catch (InvalidOperationException) { }
        }
        using (var identity = WindowsIdentity.GetCurrent())
        {
            return new { ok = true, supportedByBuild = supported, windowsBuild = build,
                mstscaxPresent = File.Exists(Path.Combine(Environment.SystemDirectory, "mstscax.dll")),
                childSessionsEnabled = enabled, termServiceStatus = serviceStatus,
                termServiceStartType = start == 4 ? "Disabled" : start == 3 ? "Manual" : start == 2 ? "Automatic" : "Unknown",
                isInteractive = Environment.UserInteractive && Process.GetCurrentProcess().SessionId > 0,
                isElevated = Elevated(identity), inAdminGroup = CanElevate(identity),
                brokerInstalled = false, brokerRunning = false,
                rdpExternalDisabled = RegistryInt(TerminalServerKey, "fDenyTSConnections", 1) == 1 };
        }
    }

    private static void SetServiceManual()
    {
        IntPtr manager = OpenSCManager(null, null, 1);
        if (manager == IntPtr.Zero) throw new Win32Exception();
        try
        {
            IntPtr service = OpenService(manager, "TermService", 2);
            if (service == IntPtr.Zero) throw new Win32Exception();
            try
            {
                if (!ChangeServiceConfig(service, UInt32.MaxValue, 3, UInt32.MaxValue, null, null,
                    IntPtr.Zero, null, null, null, null)) throw new Win32Exception();
            }
            finally { CloseServiceHandle(service); }
        }
        finally { CloseServiceHandle(manager); }
    }

    private static object Configure(bool enable)
    {
        bool before;
        if (!WTSIsChildSessionsEnabled(out before)) throw new Win32Exception();
        if (enable)
        {
            using (var service = new ServiceController("TermService"))
            {
                if (service.Status != ServiceControllerStatus.Running && RegistryInt(TerminalServerKey, "fDenyTSConnections", 1) != 1)
                    return new { ok = false, code = "EXTERNAL_RDP_CONFIGURED", message = "系统已配置外部远程桌面。为避免启用监听，本次未启动 TermService。" };
                if (RegistryInt(ServiceKey, "Start", -1) == 4) SetServiceManual();
                if (service.Status == ServiceControllerStatus.Stopped) service.Start();
                service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(8));
            }
        }
        if (before != enable && !WTSEnableChildSessions(enable)) throw new Win32Exception();
        bool current;
        if (!WTSIsChildSessionsEnabled(out current) || current != enable)
            return new { ok = false, code = "CHILD_SESSION_UNCHANGED", message = "Windows 未确认子会话开关已生效。" };
        return new { ok = true, childSessionsEnabled = current };
    }

    private static string RunChange(bool enable)
    {
        try { return Json.Serialize(Configure(enable)); }
        catch (Exception error) { return Json.Serialize(new { ok = false, code = "SETUP_FAILED", message = error.Message }); }
    }

    private static string Elevate(bool enable)
    {
        string name = "dsh-child-session-setup-" + Guid.NewGuid().ToString("N");
        using (var results = new NamedPipeServerStream(name, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
        {
            var pending = results.BeginWaitForConnection(null, null);
            var start = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,
                (enable ? "--enable" : "--disable") + " --result " + name)
                { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden };
            using (var child = Process.Start(start)) child.WaitForExit();
            if (!pending.IsCompleted) throw new IOException("Windows 未返回应用后台配置结果。");
            results.EndWaitForConnection(pending);
            using (var reader = new StreamReader(results, Encoding.UTF8)) return reader.ReadToEnd();
        }
    }

    private static void Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            if (args.Length == 1 && args[0] == "--status") { Console.WriteLine(Json.Serialize(Status())); return; }
            bool enable = args.Length > 0 && args[0] == "--enable";
            if (!enable && (args.Length == 0 || args[0] != "--disable")) throw new ArgumentException("Use --status, --enable, or --disable.");
            using (var identity = WindowsIdentity.GetCurrent())
            {
                if (args.Length == 3 && args[1] == "--result" && Elevated(identity))
                {
                    using (var results = new NamedPipeClientStream(".", args[2], PipeDirection.Out))
                    {
                        results.Connect(3000);
                        using (var writer = new StreamWriter(results, new UTF8Encoding(false))) writer.Write(RunChange(enable));
                    }
                }
                else if (args.Length == 1) Console.WriteLine(Elevated(identity) ? RunChange(enable) : Elevate(enable));
                else throw new ArgumentException("Invalid child-session setup arguments.");
            }
        }
        catch (Win32Exception error)
        {
            Console.WriteLine(Json.Serialize(error.NativeErrorCode == 1223
                ? (object)new { ok = false, cancelled = true, code = "UAC_CANCELLED", message = "已取消管理员授权，系统未做任何更改。" }
                : new { ok = false, code = "SETUP_FAILED", message = error.Message }));
        }
        catch (Exception error) { Console.WriteLine(Json.Serialize(new { ok = false, code = "SETUP_FAILED", message = error.Message })); }
    }
}
