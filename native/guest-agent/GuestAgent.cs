// 来宾执行体（契约 outputs/guest-execution-contract-20261120.md 第 3 节）。
//
// 它**就是** guest 协议的另一端：一行一条 NDJSON（UTF-8 无 BOM），
// kind ∈ hello / hello-ack / request / reply / error / cancel / bye，id 对
// request / reply / error / cancel 必填且非空。
//
// 本程序只做这些事：
//   1. 启动时报自己的身份（hello：protocolVersion / pid / sessionId / build / integrity /
//      desktopName / elevated）；
//   2. 按帧应答方法：ping（只读观测面：光标/虚拟屏/SendInput 计数）、procinfo（只读进程身份）、
//      release（如实报空）、stop（回 reply，再发 bye，退出 0）、
//      step（契约 r2 第 8 节：move / click / scroll / key / type / wait，SendInput 真实投递）、
//      capture（契约 r2 第 9 节：GDI 抓本地桌面 → png/jpeg base64）；
//   3. 若自身 Windows 会话 id 等于启动参数 --parent-session 给的宿主会话 id，就回一帧
//      error（码 GUEST_NOT_GUEST_SESSION）并以退出码 2 结束。
//
// 三条硬规则写在代码里，不是写在注释里：
//   · 任何投递动作之前先证明输入桌面可写（OpenInputDesktop + GetUserObjectInformation），
//     不可写就 GUEST_STEP_DESKTOP_UNAVAILABLE，且 SendInput 一次都不调（InputLedger 计数可证）；
//   · 不调用 SetForegroundWindow：来宾只往**当前**焦点投事件，改前台是宿主侧的决定；
//   · verified 只报能核的那部分（move/click 用 GetCursorPos 比对、wait 比对时钟）；
//     key/type 没有回读通道，必须 verified:false 并把原因写进 evidence。
//
// 上述为通用协议。专用 IDLE 通道使用 IdleTransport.cs，仅在已验证子会话启动本包适配器。
// 本程序不建窗口，也不切换窗口站/桌面。
//
// stdout 只走协议帧；任何调试/原因说明走 stderr。
//
// 源码保持 C# 5 语法（无字符串插值、无 ?.、无 out var、无表达式体成员）：
// build.mjs 的兜底编译器是 C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe，它只认到 C# 5。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Microsoft.Win32;

namespace DshGuestAgent
{
    /// <summary>最小 JSON 文本输出：只做转义，不产生含 \n 的字段值。</summary>
    internal static class JsonText
    {
        public static string Quote(string value)
        {
            if (value == null) return "null";
            StringBuilder sb = new StringBuilder(value.Length + 16);
            sb.Append('"');
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20 || c == 0x7f)
                        {
                            sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }
    }

    /// <summary>
    /// 够用的 JSON 解析器（对象/数组/字符串/数字/布尔/null）。协议帧是我们自己的形状，
    /// 但仍按真实解析走：坏 JSON 必须变成 GUEST_BAD_FRAME，而不是靠字符串截取猜字段。
    /// </summary>
    internal static class MiniJson
    {
        public static object Parse(string text)
        {
            int index = 0;
            object value = ParseValue(text, ref index, 0);
            SkipWhitespace(text, ref index);
            if (index != text.Length)
            {
                throw new FormatException("帧尾有多余内容（位置 " + index.ToString(CultureInfo.InvariantCulture) + "）");
            }
            return value;
        }

        private static object ParseValue(string text, ref int index, int depth)
        {
            if (depth > 32) throw new FormatException("嵌套超过 32 层");
            SkipWhitespace(text, ref index);
            if (index >= text.Length) throw new FormatException("输入提前结束");
            char c = text[index];
            if (c == '{') return ParseObject(text, ref index, depth);
            if (c == '[') return ParseArray(text, ref index, depth);
            if (c == '"') return ParseString(text, ref index);
            if (c == 't') { Expect(text, ref index, "true"); return true; }
            if (c == 'f') { Expect(text, ref index, "false"); return false; }
            if (c == 'n') { Expect(text, ref index, "null"); return null; }
            return ParseNumber(text, ref index);
        }

        private static Dictionary<string, object> ParseObject(string text, ref int index, int depth)
        {
            Dictionary<string, object> result = new Dictionary<string, object>(StringComparer.Ordinal);
            index += 1; // '{'
            SkipWhitespace(text, ref index);
            if (index < text.Length && text[index] == '}')
            {
                index += 1;
                return result;
            }
            while (true)
            {
                SkipWhitespace(text, ref index);
                if (index >= text.Length || text[index] != '"')
                {
                    throw new FormatException("对象键必须是字符串（位置 " + index.ToString(CultureInfo.InvariantCulture) + "）");
                }
                string key = ParseString(text, ref index);
                SkipWhitespace(text, ref index);
                if (index >= text.Length || text[index] != ':')
                {
                    throw new FormatException("键 \"" + key + "\" 后缺少 ':'");
                }
                index += 1;
                result[key] = ParseValue(text, ref index, depth + 1);
                SkipWhitespace(text, ref index);
                if (index >= text.Length) throw new FormatException("转义序列没有结束");
                if (text[index] == ',') { index += 1; continue; }
                if (text[index] == '}') { index += 1; return result; }
                throw new FormatException("对象里出现意外字符 '" + text[index] + "'");
            }
        }

        private static List<object> ParseArray(string text, ref int index, int depth)
        {
            List<object> result = new List<object>();
            index += 1; // '['
            SkipWhitespace(text, ref index);
            if (index < text.Length && text[index] == ']')
            {
                index += 1;
                return result;
            }
            while (true)
            {
                result.Add(ParseValue(text, ref index, depth + 1));
                SkipWhitespace(text, ref index);
                if (index >= text.Length) throw new FormatException("转义序列没有结束");
                if (text[index] == ',') { index += 1; continue; }
                if (text[index] == ']') { index += 1; return result; }
                throw new FormatException("数组里出现意外字符 '" + text[index] + "'");
            }
        }

        private static string ParseString(string text, ref int index)
        {
            StringBuilder sb = new StringBuilder(32);
            index += 1; // '"'
            while (true)
            {
                if (index >= text.Length) throw new FormatException("字符串没有结束");
                char c = text[index];
                if (c == '"')
                {
                    index += 1;
                    return sb.ToString();
                }
                if (c != '\\')
                {
                    sb.Append(c);
                    index += 1;
                    continue;
                }
                index += 1;
                if (index >= text.Length) throw new FormatException("转义序列没有结束");
                char escaped = text[index];
                index += 1;
                switch (escaped)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (index + 4 > text.Length) throw new FormatException("\\u 转义缺少 4 位十六进制");
                        int code;
                        if (!int.TryParse(text.Substring(index, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                        {
                            throw new FormatException("\\u 转义不是十六进制");
                        }
                        sb.Append((char)code);
                        index += 4;
                        break;
                    default:
                        throw new FormatException("未知转义 \"\\" + escaped + "\"");
                }
            }
        }

        private static double ParseNumber(string text, ref int index)
        {
            int start = index;
            while (index < text.Length)
            {
                char c = text[index];
                if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E')
                {
                    index += 1;
                    continue;
                }
                break;
            }
            if (start == index) throw new FormatException("位置 " + start.ToString(CultureInfo.InvariantCulture) + " 不是合法的 JSON 值");
            string raw = text.Substring(start, index - start);
            double parsed;
            if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out parsed))
            {
                throw new FormatException("数字不合法：\"" + raw + "\"");
            }
            return parsed;
        }

        private static void Expect(string text, ref int index, string token)
        {
            if (index + token.Length > text.Length || string.CompareOrdinal(text, index, token, 0, token.Length) != 0)
            {
                throw new FormatException("不是合法 JSON 值（位置 " + index.ToString(CultureInfo.InvariantCulture) + "）");
            }
            index += token.Length;
        }

        private static void SkipWhitespace(string text, ref int index)
        {
            while (index < text.Length)
            {
                char c = text[index];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') { index += 1; continue; }
                break;
            }
        }
    }

    /// <summary>自己的窗口站/桌面的名字（只读，不切换、不打开新桌面）。</summary>
    internal static class DesktopProbe
    {
        private const int UoiName = 2;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetThreadDesktop(int threadId);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformation(IntPtr handle, int index, IntPtr info, uint length, out uint needed);

        [DllImport("kernel32.dll")]
        private static extern int GetCurrentThreadId();

        public static string Name()
        {
            string station = UserObjectName(GetProcessWindowStation());
            string desktop = UserObjectName(GetThreadDesktop(GetCurrentThreadId()));
            if (station.Length > 0 && desktop.Length > 0) return station + "\\" + desktop;
            if (desktop.Length > 0) return desktop;
            if (station.Length > 0) return station;
            return "unknown";
        }

        private static string UserObjectName(IntPtr handle)
        {
            if (handle == IntPtr.Zero) return "";
            uint needed;
            GetUserObjectInformation(handle, UoiName, IntPtr.Zero, 0, out needed);
            if (needed == 0) return "";
            IntPtr buffer = Marshal.AllocHGlobal((int)needed);
            try
            {
                uint written;
                if (!GetUserObjectInformation(handle, UoiName, buffer, needed, out written)) return "";
                string name = Marshal.PtrToStringUni(buffer);
                return name == null ? "" : name;
            }
            catch
            {
                return "";
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
    }

    /// <summary>进程自身的身份：pid、Windows 会话 id、构建串、完整性级别、桌面名、是否提权。</summary>
    internal sealed class Identity
    {
        public const string AgentVersion = "1.0.0";

        public int Pid;
        public int SessionId;
        public string Build;
        public string Integrity;
        public string DesktopName;
        public bool Elevated;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr info, int length, out int returnLength);

        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

        private const uint TokenQuery = 0x0008;
        private const int TokenIntegrityLevel = 25; // TOKEN_INFORMATION_CLASS.TokenIntegrityLevel

        public static Identity Probe()
        {
            Identity identity = new Identity();
            identity.Pid = Process.GetCurrentProcess().Id;
            identity.SessionId = CurrentSessionId(identity.Pid);
            identity.Build = "guest-agent/" + AgentVersion + " net48-x64 windows-" + WindowsBuild();
            identity.Integrity = IntegrityLevel();
            identity.DesktopName = DesktopProbe.Name();
            identity.Elevated = IsElevated();
            return identity;
        }

        private static int CurrentSessionId(int pid)
        {
            uint session;
            if (ProcessIdToSessionId((uint)pid, out session)) return (int)session;
            try { return Process.GetCurrentProcess().SessionId; }
            catch { return -1; }
        }

        /// <summary>
        /// 真实 Windows build（CurrentBuildNumber[.UBR]），只读注册表。
        /// 不读注册表时 Environment.OSVersion.Version 在没有清单的 .NET Framework 程序里是 6.2.9200.0，
        /// 那会让来宾在哪个系统上"报错；这里优先用注册表值，取不到才退回 OSVersion。
        /// </summary>
        private static string WindowsBuild()
        {
            try
            {
                using (RegistryKey baseKey = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                {
                    if (baseKey != null)
                    {
                        using (RegistryKey key = baseKey.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion", false))
                        {
                            if (key != null)
                            {
                                object buildRaw = key.GetValue("CurrentBuildNumber");
                                string buildText = buildRaw == null ? "" : Convert.ToString(buildRaw, CultureInfo.InvariantCulture);
                                if (buildText.Length > 0)
                                {
                                    object ubrRaw = key.GetValue("UBR");
                                    string ubrText = ubrRaw == null ? "" : Convert.ToString(ubrRaw, CultureInfo.InvariantCulture);
                                    return ubrText.Length > 0 ? buildText + "." + ubrText : buildText;
                                }
                            }
                        }
                    }
                }
            }
            catch
            {
                // 读不到就退回 OSVersion；stderr 里由外层 hello 行说明实际值。
            }
            return Environment.OSVersion.Version.ToString();
        }

        private static bool IsElevated()
        {
            // 先问令牌真正的提权状态（TokenElevation.TokenIsElevated），拿不到才退回管理组判断。
            // 只看 IsInRole(Administrator) 会把"沙箱里被降完整性的管理组令牌"报成已提权。
            IntPtr token = IntPtr.Zero;
            IntPtr buffer = IntPtr.Zero;
            try
            {
                if (OpenProcessToken(GetCurrentProcess(), TokenQuery, out token) && token != IntPtr.Zero)
                {
                    int size;
                    GetTokenInformation(token, TokenElevation, IntPtr.Zero, 0, out size);
                    if (size >= 4)
                    {
                        buffer = Marshal.AllocHGlobal(size);
                        int written;
                        if (GetTokenInformation(token, TokenElevation, buffer, size, out written))
                        {
                            return Marshal.ReadInt32(buffer) != 0;
                        }
                    }
                }
            }
            catch
            {
                // 会话枚举：只读旁证，说明当前存在哪些会话、有没有已在连接的子会话。
            }
            finally
            {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                if (token != IntPtr.Zero) CloseHandle(token);
            }
            try
            {
                using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                {
                    return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
                }
            }
            catch
            {
                return false;
            }
        }

        private const int TokenElevation = 18; // TOKEN_INFORMATION_CLASS.TokenElevation

        /// <summary>令牌完整性级别（TokenIntegrityLevel 的最后一个子授权）。取不到就报 unknown，不猜。</summary>
        private static string IntegrityLevel()
        {
            IntPtr token = IntPtr.Zero;
            IntPtr buffer = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out token) || token == IntPtr.Zero) return "unknown";
                int size;
                GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out size);
                if (size <= 0) return "unknown";
                buffer = Marshal.AllocHGlobal(size);
                int written;
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, size, out written)) return "unknown";
                // TOKEN_MANDATORY_LABEL { SID_AND_ATTRIBUTES Label { PSID Sid; DWORD Attributes; } }
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                if (sid == IntPtr.Zero) return "unknown";
                IntPtr countPointer = GetSidSubAuthorityCount(sid);
                if (countPointer == IntPtr.Zero) return "unknown";
                int count = Marshal.ReadByte(countPointer);
                if (count <= 0) return "unknown";
                IntPtr ridPointer = GetSidSubAuthority(sid, (uint)(count - 1));
                if (ridPointer == IntPtr.Zero) return "unknown";
                uint rid = (uint)Marshal.ReadInt32(ridPointer);
                switch (rid)
                {
                    case 0x0000: return "untrusted";
                    case 0x1000: return "low";
                    case 0x2000: return "medium";
                    case 0x2100: return "medium-plus";
                    case 0x3000: return "high";
                    case 0x4000: return "system";
                    case 0x5000: return "protected-process";
                    default: return "rid-" + rid.ToString("x", CultureInfo.InvariantCulture);
                }
            }
            catch
            {
                return "unknown";
            }
            finally
            {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                if (token != IntPtr.Zero) CloseHandle(token);
            }
        }
    }

    internal static class Program
    {
        internal const int ProtocolVersion = 1;
        private const int MaxFrameChars = 1 << 20;

        /// <summary>--force-desktop-unavailable：把输入桌面门禁钉死在"不可写"（契约测试用的显式开关）。</summary>
        internal static bool ForceDesktopUnavailable = false;

        /// <summary>
        /// --force-input-fail-at=N：第 N 次 SendInput 调用（1 起算，跨整个进程）强制返回 0/Win32=5，
        /// 其余调用照常。用来证明 drag 在"按住之后"失败时会补一次释放（契约测试用的显式开关）。
        /// </summary>
        internal static int ForceInputFailAt = 0;

        /// <summary>
        /// --simulate-input-accepted：SendInput 调用点不真的调 API，直接回"全部接受"。
        /// 只给"不想把几千个字符真的打进操作者焦点窗口"的契约测试用；每帧证据带 simulated:true。
        /// </summary>
        internal static bool SimulateInputAccepted = false;

        /// <summary>启动时实际拿到的 DPI 感知级别（坐标是物理像素的前提）。</summary>
        internal static string DpiAwareness = "unknown";

        private static int Main(string[] args)
        {
            if (args.Length == 2 && args[0] == "--resolve-win32") return Win32App.Resolve(args[1]);
            StreamWriter err = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false));
            err.AutoFlush = true;

            for (int i = 0; i < args.Length; i++)
            {
                string argument = args[i];
                if (argument == "--help" || argument == "-h" || argument == "/?")
                {
                    err.WriteLine("用法: guest-agent.exe [--parent-session <sessionId>] [--force-desktop-unavailable] [--force-input-refused] [--force-input-fail-at <n>] [--simulate-input-accepted]");
                    err.WriteLine("stdin/stdout 走 NDJSON 协议帧；写注册表/装服务/拉起外部程序一律不做。");
                    err.WriteLine("--force-desktop-unavailable  把 step 的输入桌面门禁钉成不可写（契约测试用，默认关）");
                    err.WriteLine("--force-input-refused        让 SendInput 调用点必返 0（契约测试用，默认关）");
                    err.WriteLine("--force-input-fail-at <n>    只让第 n 次 SendInput 调用返 0/Win32=5，其余照常（契约测试用，默认关）");
                    err.WriteLine("--simulate-input-accepted    SendInput 调用点不真调 API、直接回全部接受（契约测试用，默认关）");
                    return 0;
                }
            }

            if (args.Length == 2 && args[0] == "--peer-identity")
            {
                int id;
                if (!int.TryParse(args[1], out id) || id <= 0) return 2;
                try {
                    using (var self = Process.GetCurrentProcess())
                    using (var peer = Process.GetProcessById(id)) {
                        string path = peer.MainModule.FileName;
                        if (!String.Equals(path, self.MainModule.FileName, StringComparison.OrdinalIgnoreCase)) return 2;
                        var info = new JsonBuf().Bool("ok", true).Num("pid", id).Num("sessionId", peer.SessionId)
                            .Text("imagePath", path).Text("createdAt", peer.StartTime.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture));
                        using (var stream = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
                            stream.WriteLine(info.End());
                    }
                    return 0;
                } catch (Exception e) { err.WriteLine(e.Message); return 2; }
            }
            if (args.Length > 0 && (args[0] == "--serve-idle" || args[0] == "--attach-idle" || args[0] == "--serve-paint" || args[0] == "--attach-paint" || args[0] == "--serve-notepad" || args[0] == "--attach-notepad" || args[0] == "--serve-win32" || args[0] == "--attach-win32"))
            {
                int peer;
                Guid nonce;
                if (args.Length != 3 || !int.TryParse(args[1], out peer) || peer <= 0 ||
                    !Guid.TryParseExact(args[2], "N", out nonce)) return 2;
                try { return ChildChannel.Open(args[0], peer, err, nonce.ToString("N")); }
                catch (Exception ex) {
                    err.WriteLine("IDLE_CHANNEL_REFUSED: " + ex.Message);
                    if (args[0].StartsWith("--attach-", StringComparison.Ordinal))
                        new FrameWriter(Console.OpenStandardOutput()).Write(Frames.Error("hello", args[0] == "--attach-idle" ? "IDLE_CHANNEL_REFUSED" : "GUEST_APP_CHANNEL_REFUSED", ex.Message));
                    return 2;
                }
            }
            if (args.Length > 0 && (args[0] == "--serve-child" || args[0] == "--attach-child"))
            {
                int peer;
                if (args.Length != 2 || !int.TryParse(args[1], out peer) || peer <= 0) return 2;
                try { return ChildChannel.Open(args[0], peer, err); }
                catch (Exception error) { err.WriteLine("GUEST_CHANNEL_REFUSED: " + error.Message); return 2; }
            }

            // 先定 DPI 感知：坐标要按物理像素算，和宿主 worker 同一套数字。
            DpiAwareness = GuestNative.EnableDpiAwareness();

            int parentSession;
            string argumentProblem;
            ParseArguments(args, err, out parentSession, out argumentProblem);

            FrameWriter writer = new FrameWriter(Console.OpenStandardOutput());
            Identity identity;
            try
            {
                identity = Identity.Probe();
            }
            catch (Exception error)
            {
                // 连身份都取不到时也必须给可核对的帧（hello 的 id 为空，error 要非空 id）。
                writer.Write(Frames.Error("hello", "GUEST_IDENTITY_UNAVAILABLE", error.GetType().Name + ": " + error.Message));
                err.WriteLine("身份探测失败: " + error);
                return 1;
            }

            err.WriteLine("guest-agent pid=" + identity.Pid.ToString(CultureInfo.InvariantCulture)
                + " sessionId=" + identity.SessionId.ToString(CultureInfo.InvariantCulture)
                + " desktop=" + identity.DesktopName
                + " integrity=" + identity.Integrity
                + " elevated=" + (identity.Elevated ? "true" : "false")
                + " dpiAwareness=" + DpiAwareness
                + (parentSession > 0 ? " parentSession=" + parentSession.ToString(CultureInfo.InvariantCulture) : " parentSession=(鏈彁渚?"));

            // 第一个帧永远是 hello：宿主据此核对我是谁、在哪个会话。
            writer.Write(Frames.Hello(identity, ProtocolVersion));

            if (parentSession == identity.SessionId)
            {
                string reason = "来宾执行体跑在宿主自己的会话里：自身 sessionId="
                    + identity.SessionId.ToString(CultureInfo.InvariantCulture)
                    + " 与 --parent-session="
                    + parentSession.ToString(CultureInfo.InvariantCulture)
                    + " 相同。真实应用窗口与输入焦点都属于宿主桌面，本代理拒绝服务、不做任何 GUI 操作。";
                writer.Write(Frames.Error("hello", "GUEST_NOT_GUEST_SESSION", reason));
                err.WriteLine("拒绝: GUEST_NOT_GUEST_SESSION（退出码 2）");
                return 2;
            }

            if (argumentProblem.Length > 0) err.WriteLine("提示: " + argumentProblem + "（按未提供 --parent-session 处理）");

            return RunLoop(writer, err, identity, Console.OpenStandardInput());
        }

        internal static int RunLoop(FrameWriter writer, TextWriter err, Identity identity, Stream input, bool observationOnly = false, GuiAppSession paint = null)
        {
            StreamReader reader = new StreamReader(input, new UTF8Encoding(false), false, 64 * 1024);
            long frameIndex = 0;
            while (true)
            {
                string line;
                try
                {
                    line = reader.ReadLine();
                }
                catch (Exception error)
                {
                    err.WriteLine("stdin 读取失败: " + error.GetType().Name + ": " + error.Message);
                    return 1;
                }
                if (line == null)
                {
                    err.WriteLine("stdin 关闭（EOF）而未见 stop：按宿主断开处理，退出 0");
                    return 0;
                }
                frameIndex += 1;
                string fallbackId = "frame#" + frameIndex.ToString(CultureInfo.InvariantCulture);
                if (line.Trim().Length == 0) continue;
                if (line.Length > MaxFrameChars)
                {
                    writer.Write(Frames.Error(fallbackId, "GUEST_FRAME_TOO_LARGE", "帧超过 " + MaxFrameChars.ToString(CultureInfo.InvariantCulture) + " 字符，整帧丢弃"));
                    continue;
                }

                Dictionary<string, object> frame;
                try
                {
                    object parsed = MiniJson.Parse(line);
                    frame = parsed as Dictionary<string, object>;
                    if (frame == null)
                    {
                        writer.Write(Frames.Error(fallbackId, "GUEST_BAD_FRAME", "帧必须是 JSON 对象"));
                        continue;
                    }
                }
                catch (Exception error)
                {
                    writer.Write(Frames.Error(fallbackId, "GUEST_BAD_FRAME", "鍧?JSON: " + error.Message));
                    continue;
                }

                string kind = TextField(frame, "kind");
                string id = TextField(frame, "id");

                if (kind == "hello-ack") continue;
                if (kind == "bye")
                {
                    err.WriteLine("收到 bye：退出 0");
                    return 0;
                }
                if (kind == "cancel")
                {
                    writer.Write(Frames.Reply(id.Length > 0 ? id : fallbackId, "{\"cancelled\":true,\"note\":\"同步执行：取消到达时该请求已结束\"}"));
                    continue;
                }
                if (kind != "request")
                {
                    writer.Write(Frames.Error(id.Length > 0 ? id : fallbackId, "GUEST_BAD_KIND", "kind 不受支持：\"" + kind + "\"（只接受 request / cancel / bye）"));
                    continue;
                }
                if (id.Length == 0)
                {
                    writer.Write(Frames.Error("request#" + frameIndex.ToString(CultureInfo.InvariantCulture), "GUEST_MISSING_ID", "request 帧必须带非空 id"));
                    continue;
                }

                string method = TextField(frame, "method");
                if (observationOnly && method != "ping" && method != "capture" && method != "stop")
                {
                    writer.Write(Frames.Error(id, "GUEST_READ_ONLY", "Diagnostic channel permits ping, capture and stop."));
                    continue;
                }
                if (method == "stop")
                {
                    writer.Write(Frames.Reply(id, "{\"stopping\":true}"));
                    writer.Write(Frames.Bye());
                    err.WriteLine("stop: 已回 reply 与 bye，退出 0");
                    return 0;
                }
                if (method == "ping")
                {
                    writer.Write(Frames.Reply(id, PingResult(identity)));
                    continue;
                }
                if (paint != null)
                {
                    WriteOutcome(writer, id, paint.Request(method, frame, err));
                    continue;
                }
                if (method == "release")
                {
                    // 本轮没有真实键鼠持有：如实说"没有可释放的"，不编造 released 条目。
                    writer.Write(Frames.Reply(id, "{\"released\":[],\"note\":\"本来宾没有持有任何键鼠\"}"));
                    continue;
                }
                if (method == "procinfo")
                {
                    string result = ProcInfoResult(frame, id, err);
                    if (result != null)
                    {
                        writer.Write(Frames.Reply(id, result));
                    }
                    else
                    {
                        writer.Write(Frames.Error(id, "GUEST_BAD_REQUEST", "procinfo 需要 params.pid 为 1..2147483647 的整数"));
                    }
                    continue;
                }
                if (method == "step")
                {
                    WriteOutcome(writer, id, StepCommand.Run(frame, err));
                    continue;
                }
                if (method == "capture")
                {
                    WriteOutcome(writer, id, CaptureCommand.Run(frame, err));
                    continue;
                }

                writer.Write(Frames.Error(id, "GUEST_UNKNOWN_METHOD", "未知 method：\"" + method + "\"（支持 ping / procinfo / release / step / capture / stop）"));
            }
        }

        /// <summary>一条命令只有两种回法：带 result 的 reply，或带 code+reason 的 error。两者互斥。</summary>
        private static void WriteOutcome(FrameWriter writer, string id, CommandOutcome outcome)
        {
            if (outcome.Result != null) writer.Write(Frames.Reply(id, outcome.Result));
            else writer.Write(Frames.Error(id, outcome.Code, outcome.Reason));
        }

        private static void ParseArguments(string[] args, TextWriter err, out int parentSession, out string problem)
        {
            parentSession = -1;
            problem = "";
            for (int i = 0; i < args.Length; i++)
            {
                string argument = args[i];
                string value = null;
                if (argument == "--parent-session")
                {
                    if (i + 1 < args.Length)
                    {
                        value = args[i + 1];
                        i += 1;
                    }
                    else
                    {
                        problem = "--parent-session 缺少值";
                        continue;
                    }
                }
                else if (argument.StartsWith("--parent-session=", StringComparison.Ordinal))
                {
                    value = argument.Substring("--parent-session=".Length);
                }
                else if (argument == "--force-desktop-unavailable")
                {
                    ForceDesktopUnavailable = true;
                    err.WriteLine("提示: --force-desktop-unavailable 已打开：所有 step 都会被判成桌面不可写（契约测试开关，生产启动参数里不该有它）");
                    continue;
                }
                else if (argument == "--force-input-refused")
                {
                    InputLedger.ForceRefused = true;
                    err.WriteLine("提示: --force-input-refused 已打开：SendInput 调用点会直接返回 0/Win32=5（契约测试开关）");
                    continue;
                }
                else if (argument == "--simulate-input-accepted")
                {
                    SimulateInputAccepted = true;
                    err.WriteLine("提示: --simulate-input-accepted 已打开：SendInput 调用点不真调 API、直接报全部接受（契约测试开关，生产启动参数里不该有它）");
                    continue;
                }
                else if (argument == "--force-input-fail-at")
                {
                    if (i + 1 < args.Length)
                    {
                        value = args[i + 1];
                        i += 1;
                    }
                    else
                    {
                        err.WriteLine("提示: --force-input-fail-at 缺少值（按未打开处理）");
                        continue;
                    }
                    int failAt;
                    if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out failAt) && failAt >= 1)
                    {
                        ForceInputFailAt = failAt;
                        err.WriteLine("提示: --force-input-fail-at=" + failAt.ToString(CultureInfo.InvariantCulture)
                            + " 已打开：第 " + failAt.ToString(CultureInfo.InvariantCulture)
                            + " 次 SendInput 调用会直接返回 0/Win32=5，其余照常（契约测试开关，生产启动参数里不该有它）");
                    }
                    else
                    {
                        err.WriteLine("提示: --force-input-fail-at 的值不是 >=1 的整数：\"" + value + "\"（按未打开处理）");
                    }
                    continue;
                }
                else if (argument.StartsWith("--force-input-fail-at=", StringComparison.Ordinal))
                {
                    string raw = argument.Substring("--force-input-fail-at=".Length);
                    int failAt;
                    if (int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out failAt) && failAt >= 1)
                    {
                        ForceInputFailAt = failAt;
                        err.WriteLine("提示: --force-input-fail-at=" + failAt.ToString(CultureInfo.InvariantCulture)
                            + " 已打开：第 " + failAt.ToString(CultureInfo.InvariantCulture)
                            + " 次 SendInput 调用会直接返回 0/Win32=5，其余照常（契约测试开关，生产启动参数里不该有它）");
                    }
                    else
                    {
                        err.WriteLine("提示: --force-input-fail-at 的值不是 >=1 的整数：\"" + raw + "\"（按未打开处理）");
                    }
                    continue;
                }
                else
                {
                    err.WriteLine("提示: 忽略未知参数 \"" + argument + "\"");
                    continue;
                }

                int parsed;
                if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) && parsed >= 0)
                {
                    parentSession = parsed;
                }
                else
                {
                    problem = "--parent-session 的值不是非负整数：\"" + value + "\"";
                }
            }
        }

        private static string TextField(Dictionary<string, object> frame, string name)
        {
            object raw;
            if (!frame.TryGetValue(name, out raw)) return "";
            return raw as string ?? "";
        }

        /// <summary>
        /// 只读的观测面：光标位置、虚拟屏尺寸、SendInput 计数、DPI 感知级别，以及两个测试开关的状态。
        /// 宿主与契约测试都靠它"投递前/投递后"的计数来证明零投递。
        /// </summary>
        private static string PingResult(Identity identity)
        {
            JsonBuf buf = new JsonBuf();
            buf.Text("at", NowText());
            buf.Num("sessionId", identity.SessionId);
            buf.Num("pid", identity.Pid);

            GuestNative.POINT cursor = new GuestNative.POINT();
            bool cursorKnown = GuestNative.GetCursorPos(out cursor);
            if (cursorKnown)
            {
                JsonBuf point = new JsonBuf();
                point.Num("x", cursor.X);
                point.Num("y", cursor.Y);
                buf.Raw("cursor", point.End());
            }
            else
            {
                buf.Raw("cursor", "null");
            }

            JsonBuf screen = new JsonBuf();
            screen.Num("x", GuestNative.VirtualScreenX());
            screen.Num("y", GuestNative.VirtualScreenY());
            screen.Num("width", GuestNative.VirtualScreenWidth());
            screen.Num("height", GuestNative.VirtualScreenHeight());
            buf.Raw("virtualScreen", screen.End());

            buf.Raw("input", InputLedger.ToJson());
            buf.Text("dpiAwareness", DpiAwareness);

            JsonBuf seams = new JsonBuf();
            seams.Bool("forceDesktopUnavailable", ForceDesktopUnavailable);
            seams.Bool("forceInputRefused", InputLedger.ForceRefused);
            seams.Num("forceInputFailAt", ForceInputFailAt);
            seams.Bool("simulateInputAccepted", SimulateInputAccepted);
            buf.Raw("seams", seams.End());
            return buf.End();
        }

        /// <summary>procinfo：只读进程身份；不存在就明确 exists:false。不打开目标进程做任何写操作。</summary>
        private static string ProcInfoResult(Dictionary<string, object> frame, string id, TextWriter err)
        {
            object rawParams;
            Dictionary<string, object> parameters = null;
            if (frame.TryGetValue("params", out rawParams)) parameters = rawParams as Dictionary<string, object>;

            long numericPid;
            object rawPid = null;
            if (parameters == null || !parameters.TryGetValue("pid", out rawPid) || !TryInteger(rawPid, out numericPid)
                || numericPid <= 0 || numericPid > 2147483647)
            {
                return null;
            }

            int pid = (int)numericPid;
            bool exists = false;
            string createdAt = null;
            string imagePath = null;
            Process process = null;
            try
            {
                process = Process.GetProcessById(pid);
                exists = true;
                try
                {
                    createdAt = process.StartTime.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
                }
                catch (Exception error)
                {
                    err.WriteLine("procinfo pid=" + pid.ToString(CultureInfo.InvariantCulture) + " StartTime 不可读: " + error.GetType().Name + ": " + error.Message);
                }
                try
                {
                    ProcessModule module = process.MainModule;
                    if (module != null) imagePath = module.FileName;
                }
                catch (Exception error)
                {
                    err.WriteLine("procinfo pid=" + pid.ToString(CultureInfo.InvariantCulture) + " MainModule 不可读: " + error.GetType().Name + ": " + error.Message);
                }
                if (imagePath == null)
                {
                    string queryProblem;
                    imagePath = QueryImagePath(pid, out queryProblem);
                    if (imagePath == null && queryProblem.Length > 0)
                    {
                        err.WriteLine("procinfo pid=" + pid.ToString(CultureInfo.InvariantCulture) + " QueryFullProcessImageName 失败: " + queryProblem);
                    }
                }
            }
            catch (ArgumentException)
            {
                exists = ConfirmExists(pid, err, "Process.GetProcessById 抛 ArgumentException");
            }
            catch (InvalidOperationException)
            {
                exists = ConfirmExists(pid, err, "Process.GetProcessById 抛 InvalidOperationException");
            }
            catch (System.ComponentModel.Win32Exception error)
            {
                exists = ConfirmExists(pid, err, "Process.GetProcessById 抛 Win32Exception(" + error.NativeErrorCode.ToString(CultureInfo.InvariantCulture) + "): " + error.Message);
            }
            catch (Exception error)
            {
                exists = ConfirmExists(pid, err, "查询失败 " + error.GetType().Name + ": " + error.Message);
            }
            finally
            {
                if (process != null) process.Dispose();
            }

            StringBuilder sb = new StringBuilder(256);
            sb.Append("{\"pid\":").Append(pid.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"exists\":").Append(exists ? "true" : "false");
            sb.Append(",\"createdAt\":");
            if (createdAt == null) sb.Append("null"); else sb.Append(JsonText.Quote(createdAt));
            sb.Append(",\"imagePath\":");
            if (imagePath == null) sb.Append("null"); else sb.Append(JsonText.Quote(imagePath));
            sb.Append('}');
            return sb.ToString();
        }

        private const uint ProcessQueryLimitedInformation = 0x1000;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

        /**
         * 存在性是独立事实：Process.GetProcessById 打不开（权限/受限进程视图）不等于"进程不存在"。
         * 用 OpenProcess 的 Win32 错误码二次判定：
         *   ERROR_INVALID_PARAMETER(87) → 这个 pid 确实没有；
         *   ERROR_ACCESS_DENIED(5)      → 存在，只是当前上下文查不动（createdAt/imagePath 留 null）；
         *   其它/成功                   → 以进程列表可见性兜底，并把不确定写进 stderr。
         */
        private static bool ConfirmExists(int pid, TextWriter err, string situation)
        {
            string pidText = pid.ToString(CultureInfo.InvariantCulture);
            IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
            if (handle != IntPtr.Zero)
            {
                CloseHandle(handle);
                err.WriteLine("procinfo pid=" + pidText + " " + situation + "；OpenProcess 成功，按存在处理（createdAt/imagePath 不可读）");
                return true;
            }
            int code = Marshal.GetLastWin32Error();
            if (code == 87)
            {
                err.WriteLine("procinfo pid=" + pidText + " " + situation + "；OpenProcess ERROR_INVALID_PARAMETER(87)，判定不存在");
                return false;
            }
            if (code == 5)
            {
                err.WriteLine("procinfo pid=" + pidText + " " + situation + "；OpenProcess ERROR_ACCESS_DENIED(5)，判定存在但不可查询");
                return true;
            }
            bool visible = VisibleInProcessList(pid);
            err.WriteLine("procinfo pid=" + pidText + " " + situation + "；OpenProcess Win32Error=" + code.ToString(CultureInfo.InvariantCulture)
                + "，进程列表可见=" + (visible ? "true" : "false"));
            return visible;
        }

        /** 进程列表里能看见就算存在（本机没有更弱的查询权限时的兜底）。 */
        private static bool VisibleInProcessList(int pid)
        {
            try
            {
                Process[] all = Process.GetProcesses();
                bool found = false;
                for (int i = 0; i < all.Length; i++)
                {
                    Process one = all[i];
                    try
                    {
                        if (one.Id == pid)
                        {
                            found = true;
                            break;
                        }
                    }
                    finally
                    {
                        one.Dispose();
                    }
                }
                return found;
            }
            catch
            {
                return false;
            }
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private static string QueryImagePath(int pid, out string problem)
        {
            problem = "";
            IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
            if (handle == IntPtr.Zero)
            {
                problem = "OpenProcess Win32Error=" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
                return null;
            }
            try
            {
                uint size = 2048;
                StringBuilder buffer = new StringBuilder((int)size);
                if (!QueryFullProcessImageName(handle, 0, buffer, ref size))
                {
                    problem = "QueryFullProcessImageName Win32Error=" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
                    return null;
                }
                return buffer.ToString();
            }
            finally
            {
                CloseHandle(handle);
            }
        }

        internal static bool TryInteger(object raw, out long value)
        {
            value = 0;
            if (raw == null) return false;
            if (raw is double)
            {
                double number = (double)raw;
                if (Math.Floor(number) != number || number < int.MinValue || number > int.MaxValue) return false;
                value = (long)number;
                return true;
            }
            if (raw is int) { value = (int)raw; return true; }
            if (raw is long) { value = (long)raw; return true; }
            return false;
        }

        internal static string NowText()
        {
            return DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        }
    }

    /// <summary>
    /// 很小的 JSON 对象拼装器：只管逗号与键名，字段值由调用方给（已经编码好的 JSON 片段）。
    /// 用来拼 step/capture/ping 的 result 与 evidence，避免到处手写逗号。
    /// </summary>
    internal sealed class JsonBuf
    {
        private readonly StringBuilder _builder = new StringBuilder(256);
        private bool _first = true;

        public JsonBuf()
        {
            _builder.Append('{');
        }

        public JsonBuf Raw(string name, string rawJson)
        {
            if (!_first) _builder.Append(',');
            _first = false;
            _builder.Append(JsonText.Quote(name)).Append(':').Append(rawJson);
            return this;
        }

        public JsonBuf Text(string name, string value)
        {
            return Raw(name, JsonText.Quote(value == null ? "" : value));
        }

        public JsonBuf Bool(string name, bool value)
        {
            return Raw(name, value ? "true" : "false");
        }

        public JsonBuf Num(string name, long value)
        {
            return Raw(name, value.ToString(CultureInfo.InvariantCulture));
        }

        public string End()
        {
            _builder.Append('}');
            return _builder.ToString();
        }
    }

    /// <summary>字符串数组的 JSON 形态（notes 之类）。</summary>
    internal static class JsonArray
    {
        public static string Of(IList<string> values)
        {
            StringBuilder builder = new StringBuilder();
            builder.Append('[');
            for (int i = 0; i < values.Count; i++)
            {
                if (i > 0) builder.Append(',');
                builder.Append(JsonText.Quote(values[i] == null ? "" : values[i]));
            }
            builder.Append(']');
            return builder.ToString();
        }
    }

    /// <summary>request.params 的读取口径：参数名/类型/范围只有一处解释，step 与 capture 共用。</summary>
    internal static class JsonParams
    {
        public static Dictionary<string, object> Object(Dictionary<string, object> frame)
        {
            object raw;
            if (frame == null || !frame.TryGetValue("params", out raw)) return null;
            return raw as Dictionary<string, object>;
        }

        public static bool Has(Dictionary<string, object> parameters, string name)
        {
            return parameters != null && parameters.ContainsKey(name);
        }

        public static string Text(Dictionary<string, object> parameters, string name)
        {
            object raw;
            if (parameters == null || !parameters.TryGetValue(name, out raw)) return "";
            string text = raw as string;
            return text == null ? "" : text;
        }

        /// <summary>
        /// 取整数参数。缺省且非必填 → true 且 value=0；类型不对/越界 → false 并把原因写进 problem。
        /// MiniJson 把所有数字都解成 double，所以这里要求"整数值"而不是"整数类型"。
        /// </summary>
        public static bool TryNumber(Dictionary<string, object> parameters, string name, bool required, long min, long max, out long value, out string problem)
        {
            value = 0;
            problem = "";
            object raw;
            if (parameters == null || !parameters.TryGetValue(name, out raw) || raw == null)
            {
                if (required)
                {
                    problem = "缺少整数参数 params." + name;
                    return false;
                }
                return true;
            }
            long parsed;
            if (!Program.TryInteger(raw, out parsed))
            {
                problem = "params." + name + " 必须是整数（收到 " + Describe(raw) + "）";
                return false;
            }
            if (parsed < min || parsed > max)
            {
                problem = "params." + name + " 超出范围 "
                    + min.ToString(CultureInfo.InvariantCulture) + ".." + max.ToString(CultureInfo.InvariantCulture)
                    + "（收到 " + parsed.ToString(CultureInfo.InvariantCulture) + "）";
                return false;
            }
            value = parsed;
            return true;
        }

        /// <summary>把收到的值写成人能看的一段（字符串带引号，数字按不变文化，数组只报形状）。</summary>
        public static string Describe(object raw)
        {
            if (raw == null) return "null";
            if (raw is string) return JsonText.Quote((string)raw);
            if (raw is bool) return ((bool)raw) ? "true" : "false";
            if (raw is double) return ((double)raw).ToString("R", CultureInfo.InvariantCulture);
            System.Collections.IList list = raw as System.Collections.IList;
            if (list != null) return "[" + list.Count.ToString(CultureInfo.InvariantCulture) + " 项数组]";
            Dictionary<string, object> map = raw as Dictionary<string, object>;
            if (map != null) return "{对象，" + map.Count.ToString(CultureInfo.InvariantCulture) + " 个键}";
            return raw.ToString();
        }
    }

    /// <summary>
    /// 真实键鼠注入、输入桌面探测与 GDI 抓屏用到的 Win32 入口。
    /// 带 SetLastError=true 的入口，调用点都在紧邻位置读 GetLastWin32Error（中间不插别的 SetLastError 调用）。
    /// </summary>
    internal static class GuestNative
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
            [FieldOffset(0)]
            public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;

        public const uint DESKTOP_READOBJECTS = 0x0001;
        public const uint DESKTOP_WRITEOBJECTS = 0x0080;

        public const int UOI_FLAGS = 1;
        public const int UOI_NAME = 2;
        public const int DF_ALLOWOTHERACCOUNTHOOK = 0x0001;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool GetUserObjectInformation(IntPtr handle, int index, IntPtr info, uint length, out uint needed);

        [DllImport("user32.dll")]
        public static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll")]
        public static extern IntPtr GetThreadDesktop(uint threadId);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll", SetLastError = true)]
        public static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, int rop);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shcore.dll", SetLastError = true)]
        private static extern int SetProcessDpiAwareness(int value);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDPIAware();

        /// <summary>
        /// 让本进程按物理像素看屏幕。不设的话，缩放显示器上 GetSystemMetrics 给的是被虚拟化的尺寸，
        /// 绝对坐标换算与宿主 worker（per-monitor-v2）就不是同一套数字，点击会整体偏。
        /// 只影响本进程，不改任何系统设置。
        /// </summary>
        public static string EnableDpiAwareness()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return "per-monitor-v2"; }
            catch (Exception) { }
            try { if (SetProcessDpiAwareness(2) == 0) return "per-monitor"; }
            catch (Exception) { }
            try { if (SetProcessDPIAware()) return "system"; }
            catch (Exception) { }
            return "none";
        }

        public static string UserObjectText(IntPtr handle, int index)
        {
            if (handle == IntPtr.Zero) return "";
            uint needed;
            GetUserObjectInformation(handle, index, IntPtr.Zero, 0, out needed);
            if (needed == 0) return "";
            IntPtr buffer = Marshal.AllocHGlobal((int)needed);
            try
            {
                uint written;
                if (!GetUserObjectInformation(handle, index, buffer, needed, out written)) return "";
                string text = Marshal.PtrToStringUni(buffer);
                return text == null ? "" : text;
            }
            catch
            {
                return "";
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        /// <summary>USEROBJECTFLAGS { BOOL fInherit; BOOL fReserved; DWORD dwFlags; } → dwFlags 在偏移 8。</summary>
        public static bool TryUserObjectFlags(IntPtr handle, out int flags, out int win32Error)
        {
            flags = 0;
            win32Error = 0;
            if (handle == IntPtr.Zero) return false;
            IntPtr buffer = Marshal.AllocHGlobal(12);
            try
            {
                uint written;
                if (!GetUserObjectInformation(handle, UOI_FLAGS, buffer, 12, out written))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    return false;
                }
                flags = Marshal.ReadInt32(buffer, 8);
                return true;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        public static int VirtualScreenX()
        {
            return GetSystemMetrics(SM_XVIRTUALSCREEN);
        }

        public static int VirtualScreenY()
        {
            return GetSystemMetrics(SM_YVIRTUALSCREEN);
        }

        public static int VirtualScreenWidth()
        {
            return GetSystemMetrics(SM_CXVIRTUALSCREEN);
        }

        public static int VirtualScreenHeight()
        {
            return GetSystemMetrics(SM_CYVIRTUALSCREEN);
        }

        /// <summary>绝对坐标是 0..65535 的网格，横跨整个虚拟桌面：必须按虚拟屏原点与尺寸归一，不是主屏。</summary>
        public static int ToAbsoluteX(int x)
        {
            int width = VirtualScreenWidth();
            int originX = VirtualScreenX();
            if (width <= 1) return 0;
            long value = ((long)(x - originX) * 65535L) / (width - 1);
            return (int)Math.Max(0, Math.Min(65535, value));
        }

        public static int ToAbsoluteY(int y)
        {
            int height = VirtualScreenHeight();
            int originY = VirtualScreenY();
            if (height <= 1) return 0;
            long value = ((long)(y - originY) * 65535L) / (height - 1);
            return (int)Math.Max(0, Math.Min(65535, value));
        }

        public static INPUT MouseInput(int dx, int dy, uint data, uint flags)
        {
            INPUT item = new INPUT();
            item.type = INPUT_MOUSE;
            item.U.mi.dx = dx;
            item.U.mi.dy = dy;
            item.U.mi.mouseData = data;
            item.U.mi.dwFlags = flags;
            return item;
        }

        public static INPUT KeyInput(ushort virtualKey, uint flags)
        {
            INPUT item = new INPUT();
            item.type = INPUT_KEYBOARD;
            item.U.ki.wVk = virtualKey;
            item.U.ki.dwFlags = flags;
            return item;
        }

        public static INPUT UnicodeInput(ushort scanCode, uint flags)
        {
            INPUT item = new INPUT();
            item.type = INPUT_KEYBOARD;
            item.U.ki.wScan = scanCode;
            item.U.ki.dwFlags = flags | KEYEVENTF_UNICODE;
            return item;
        }

        /* ---------- 契约 r4 第 19 节：回读（焦点控件）、自建测试文档、IME 组合串 ---------- */

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        /// <summary>GUITHREADINFO：hwndFocus 是"那个线程的焦点窗口"，GetGUIThreadInfo(0) 拿前台线程的。</summary>
        [StructLayout(LayoutKind.Sequential)]
        public struct GUITHREADINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct WNDCLASSEX
        {
            public int cbSize;
            public uint style;
            public IntPtr lpfnWndProc;
            public int cbClsExtra;
            public int cbWndExtra;
            public IntPtr hInstance;
            public IntPtr hIcon;
            public IntPtr hCursor;
            public IntPtr hbrBackground;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string lpszMenuName;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string lpszClassName;
            public IntPtr hIconSm;
        }

        /// <summary>WndProc 委托：必须由调用方留一个静态引用，否则托管回调会被 GC 回收。</summary>
        public delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        public const uint WM_GETTEXT = 0x000D;
        public const uint WM_GETTEXTLENGTH = 0x000E;
        public const uint WM_SETTEXT = 0x000C;
        public const uint WM_CHAR = 0x0102;
        public const uint WM_IME_CHAR = 0x0286;
        public const uint SMTO_BLOCK = 0x0001;
        public const uint SMTO_ABORTIFHUNG = 0x0002;

        public const int WS_POPUP = unchecked((int)0x80000000);
        public const int WS_CHILD = 0x40000000;
        public const int WS_VISIBLE = 0x10000000;
        public const int ES_MULTILINE = 0x0004;
        public const int ES_AUTOVSCROLL = 0x0040;

        public const uint SCS_SETSTR = 0x0001;
        public const uint CPS_COMPLETE = 0x0001;
        public const uint NI_COMPOSITIONSTR = 0x0015;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO info);

        [DllImport("user32.dll")]
        public static extern IntPtr GetFocus();

        [DllImport("user32.dll")]
        public static extern IntPtr SetFocus(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder name, int maxCount);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam,
            uint flags, uint timeout, out IntPtr result);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern ushort RegisterClassEx(ref WNDCLASSEX windowClass);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateWindowEx(int exStyle, string className, string windowName, int style,
            int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);

        [DllImport("user32.dll")]
        public static extern IntPtr GetKeyboardLayout(uint threadId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandle(string moduleName);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr LoadLibrary(string fileName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool FreeLibrary(IntPtr module);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
        public static extern IntPtr GetProcAddress(IntPtr module, string name);

        [DllImport("imm32.dll")]
        public static extern IntPtr ImmGetContext(IntPtr hWnd);

        [DllImport("imm32.dll")]
        public static extern bool ImmReleaseContext(IntPtr hWnd, IntPtr hIMC);

        [DllImport("imm32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ImmSetCompositionString(IntPtr hIMC, uint index, string comp, int compBytes, string read, int readBytes);

        [DllImport("imm32.dll", SetLastError = true)]
        public static extern bool ImmNotifyIME(IntPtr hIMC, uint action, uint index, uint value);

        [DllImport("imm32.dll", CharSet = CharSet.Unicode)]
        public static extern uint ImmGetDescription(IntPtr hkl, StringBuilder description, uint bufferChars);
    }

    /// <summary>
    /// SendInput 的**唯一**调用点 + 计数。
    /// 计数就是"零投递"的证据：桌面不可写时调用次数必须一点不涨（契约测试靠它证伪）。
    /// </summary>
    internal static class InputLedger
    {
        private static int _calls;
        private static long _events;
        private static int _refusals;
        private static int _forcedRefusals;
        private static int _failAtRefusals;
        private static int _simulatedCalls;
        private static long _simulatedEvents;

        /// <summary>--force-input-refused：把注入点变成必拒（契约测试用的显式开关，默认关）。</summary>
        public static bool ForceRefused = false;

        public static int Calls { get { return _calls; } }
        public static long Events { get { return _events; } }
        public static int Refusals { get { return _refusals; } }
        public static int ForcedRefusals { get { return _forcedRefusals; } }
        public static int FailAtRefusals { get { return _failAtRefusals; } }
        public static int SimulatedCalls { get { return _simulatedCalls; } }
        public static long SimulatedEvents { get { return _simulatedEvents; } }

        /// <summary>本次调用是不是被测试开关"模拟接受"了（证据里要照实写）。</summary>
        public static bool Simulating
        {
            get { return Program.SimulateInputAccepted && !ForceRefused; }
        }

        /// <summary>
        /// 投一次。返回系统接收的事件数（0 表示一个都没进去）；win32Error 只在失败时有意义。
        /// 计数口径：calls 记"调用点被走到几次"（含被开关短接的），events 只记**真 API 接受**的事件数；
        /// simulatedEvents 单独记被 --simulate-input-accepted 短接掉的事件数——两者绝不混在一起。
        /// </summary>
        public static int Send(GuestNative.INPUT[] inputs, out int win32Error)
        {
            win32Error = 0;
            if (inputs == null || inputs.Length == 0) return 0;
            _calls += 1;
            if (ForceRefused)
            {
                _refusals += 1;
                _forcedRefusals += 1;
                win32Error = 5; // ERROR_ACCESS_DENIED：与真正的 UIPI 拒绝时同一个码
                return 0;
            }
            if (Program.ForceInputFailAt > 0 && _calls == Program.ForceInputFailAt)
            {
                _refusals += 1;
                _failAtRefusals += 1;
                win32Error = 5;
                return 0;
            }
            if (Program.SimulateInputAccepted)
            {
                _simulatedCalls += 1;
                _simulatedEvents += inputs.Length;
                return inputs.Length;
            }
            uint inserted = GuestNative.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(GuestNative.INPUT)));
            if (inserted == 0)
            {
                win32Error = Marshal.GetLastWin32Error();
                _refusals += 1;
            }
            _events += inserted;
            return (int)inserted;
        }

        public static string ToJson()
        {
            JsonBuf buf = new JsonBuf();
            buf.Num("calls", _calls);
            buf.Num("events", _events);
            buf.Num("refusals", _refusals);
            buf.Num("forcedRefusals", _forcedRefusals);
            buf.Num("failAtRefusals", _failAtRefusals);
            buf.Num("simulatedCalls", _simulatedCalls);
            buf.Num("simulatedEvents", _simulatedEvents);
            buf.Bool("forcedRefused", ForceRefused);
            buf.Bool("simulating", Simulating);
            return buf.End();
        }
    }

    /// <summary>
    /// 输入桌面能不能写：OpenInputDesktop（READOBJECTS+WRITEOBJECTS）能打开、打到的名字等于本线程桌面，
    /// 且不是 Winlogon/SAS 这类安全桌面。
    ///
    /// 为什么没有把 UOI_FLAGS 的 DF_ALLOWOTHERACCOUNTHOOK 当硬门禁：本机（Windows 26200，活桌面
    /// WinSta0\Default，指针能移动、SendInput 能落地）实测这一位是 0x0；把它当硬条件会让每一个正常
    /// 交互会话都被判"不可写"，等于把这个门禁变成永久拒绝。所以 flags 照样用
    /// GetUserObjectInformation(UOI_FLAGS) 查、照样整段回传在 evidence.desktop 里，只作证据、不单独否决。
    /// </summary>
    internal sealed class InputDesktop
    {
        public bool Opened;
        public bool WriteAccess;
        public bool FlagsKnown;
        public bool AllowOtherAccountHook;
        public string InputDesktopName = "";
        public string OwnDesktopName = "";
        public string OwnStationName = "";
        public int OpenError;
        public int FlagsError;
        public bool ProbeUsable;
        public bool Forced;
        public bool Usable;
        public string Reason = "";

        public static InputDesktop Probe()
        {
            InputDesktop state = new InputDesktop();
            state.OwnStationName = GuestNative.UserObjectText(GuestNative.GetProcessWindowStation(), GuestNative.UOI_NAME);
            state.OwnDesktopName = GuestNative.UserObjectText(GuestNative.GetThreadDesktop(GuestNative.GetCurrentThreadId()), GuestNative.UOI_NAME);

            IntPtr desktop = GuestNative.OpenInputDesktop(0, false, GuestNative.DESKTOP_READOBJECTS | GuestNative.DESKTOP_WRITEOBJECTS);
            if (desktop != IntPtr.Zero)
            {
                state.Opened = true;
                state.WriteAccess = true;
                state.Read(desktop);
                GuestNative.CloseDesktop(desktop);
            }
            else
            {
                state.OpenError = Marshal.GetLastWin32Error();
                // 写权限被拒时仍要能说出输入桌面叫什么，不然只有一个错误码没法判断是锁屏还是别的桌面。
                IntPtr readOnly = GuestNative.OpenInputDesktop(0, false, GuestNative.DESKTOP_READOBJECTS);
                if (readOnly != IntPtr.Zero)
                {
                    state.Opened = true;
                    state.WriteAccess = false;
                    state.Read(readOnly);
                    GuestNative.CloseDesktop(readOnly);
                }
            }
            state.Decide();
            return state;
        }

        private void Read(IntPtr desktop)
        {
            InputDesktopName = GuestNative.UserObjectText(desktop, GuestNative.UOI_NAME);
            int flags;
            int error;
            if (GuestNative.TryUserObjectFlags(desktop, out flags, out error))
            {
                FlagsKnown = true;
                AllowOtherAccountHook = (flags & GuestNative.DF_ALLOWOTHERACCOUNTHOOK) != 0;
            }
            else
            {
                FlagsError = error;
            }
        }

        private static bool IsSecureName(string name)
        {
            if (name.Length == 0) return false;
            return string.Equals(name, "Winlogon", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "SAS", StringComparison.OrdinalIgnoreCase);
        }

        private void Decide()
        {
            bool usable = true;
            string reason;
            if (!Opened)
            {
                usable = false;
                reason = "OpenInputDesktop 打不开输入桌面（Win32="
                    + OpenError.ToString(CultureInfo.InvariantCulture)
                    + "）：工作站锁定、会话已断开，或本进程不在交互会话的窗口站里";
            }
            else if (!WriteAccess)
            {
                usable = false;
                reason = "OpenInputDesktop 只拿到只读权限：DESKTOP_WRITEOBJECTS 被拒，投进去的事件会被系统丢掉";
            }
            else if (IsSecureName(InputDesktopName))
            {
                usable = false;
                reason = "输入桌面是 [" + InputDesktopName + "]（安全/登录桌面）：此时投进去的事件到不了用户桌面";
            }
            else if (OwnDesktopName.Length == 0 || InputDesktopName.Length == 0
                || !string.Equals(OwnDesktopName, InputDesktopName, StringComparison.OrdinalIgnoreCase))
            {
                usable = false;
                reason = "本线程桌面 [" + OwnDesktopName + "] 不是输入桌面 [" + InputDesktopName
                    + "]：投事件会落到看不见的那张桌面上";
            }
            else
            {
                reason = "输入桌面 [" + InputDesktopName + "] 可写，且就是本线程桌面";
            }

            ProbeUsable = usable;
            Forced = Program.ForceDesktopUnavailable;
            Usable = ProbeUsable && !Forced;
            if (Forced)
            {
                reason = "被 --force-desktop-unavailable 强制判为不可写（契约测试用的显式开关，不要在生产启动参数里带）；真实探测结论："
                    + (ProbeUsable ? "可写" : "不可写（" + reason + "）");
            }
            Reason = reason;
        }

        public string ToJson()
        {
            JsonBuf buf = new JsonBuf();
            buf.Bool("usable", Usable);
            buf.Bool("probeUsable", ProbeUsable);
            buf.Bool("forced", Forced);
            buf.Bool("opened", Opened);
            buf.Bool("writeAccess", WriteAccess);
            buf.Text("inputDesktop", InputDesktopName);
            buf.Text("ownDesktop", OwnDesktopName);
            buf.Text("ownStation", OwnStationName);
            buf.Bool("allowOtherAccountHook", AllowOtherAccountHook);
            buf.Bool("flagsKnown", FlagsKnown);
            buf.Num("openError", OpenError);
            buf.Num("flagsError", FlagsError);
            buf.Text("reason", Reason);
            return buf.End();
        }
    }

    /// <summary>`ctrl+shift+s` 这类键名解析：+ 连接，末段是触发键；修饰键先按、后按逆序释放。</summary>
    internal static class InputKeys
    {
        private static readonly Dictionary<string, ushort> Table = Build();

        private static Dictionary<string, ushort> Build()
        {
            Dictionary<string, ushort> table = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
            table["ctrl"] = 0x11;
            table["control"] = 0x11;
            table["shift"] = 0x10;
            table["alt"] = 0x12;
            table["menu"] = 0x12;
            table["win"] = 0x5B;
            table["meta"] = 0x5B;
            table["lwin"] = 0x5B;
            table["rwin"] = 0x5C;
            for (int i = 0; i < 26; i++)
            {
                table[((char)('a' + i)).ToString()] = (ushort)(0x41 + i);
            }
            for (int i = 0; i < 10; i++)
            {
                table[((char)('0' + i)).ToString()] = (ushort)(0x30 + i);
            }
            for (int i = 1; i <= 24; i++)
            {
                table["f" + i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x6F + i);
            }
            table["enter"] = 0x0D;
            table["return"] = 0x0D;
            table["esc"] = 0x1B;
            table["escape"] = 0x1B;
            table["tab"] = 0x09;
            table["space"] = 0x20;
            table["backspace"] = 0x08;
            table["back"] = 0x08;
            table["delete"] = 0x2E;
            table["del"] = 0x2E;
            table["insert"] = 0x2D;
            table["ins"] = 0x2D;
            table["home"] = 0x24;
            table["end"] = 0x23;
            table["pageup"] = 0x21;
            table["pgup"] = 0x21;
            table["prior"] = 0x21;
            table["pagedown"] = 0x22;
            table["pgdn"] = 0x22;
            table["next"] = 0x22;
            table["up"] = 0x26;
            table["down"] = 0x28;
            table["left"] = 0x25;
            table["right"] = 0x27;
            table["capslock"] = 0x14;
            table["numlock"] = 0x90;
            table["scrolllock"] = 0x91;
            table["printscreen"] = 0x2C;
            table["snapshot"] = 0x2C;
            table["pause"] = 0x13;
            table["minus"] = 0xBD;
            table["equal"] = 0xBB;
            table["plus"] = 0xBB;
            table["comma"] = 0xBC;
            table["period"] = 0xBE;
            table["slash"] = 0xBF;
            table["backslash"] = 0xDC;
            table["semicolon"] = 0xBA;
            table["quote"] = 0xDE;
            table["bracketleft"] = 0xDB;
            table["bracketright"] = 0xDD;
            table["grave"] = 0xC0;
            return table;
        }

        public static bool IsModifierName(string name)
        {
            return name == "ctrl" || name == "control" || name == "shift" || name == "alt" || name == "menu"
                || name == "win" || name == "meta" || name == "lwin" || name == "rwin";
        }

        /// <summary>方向键、Insert/Delete/Home/End/PgUp/PgDn、NumLock、PrintScreen 要带 KEYEVENTF_EXTENDEDKEY。</summary>
        public static bool IsExtended(ushort virtualKey)
        {
            switch (virtualKey)
            {
                case 0x21:
                case 0x22:
                case 0x23:
                case 0x24:
                case 0x25:
                case 0x26:
                case 0x27:
                case 0x28:
                case 0x2D:
                case 0x2E:
                case 0x90:
                case 0x2C:
                    return true;
                default:
                    return false;
            }
        }

        /// <summary>解析成按下的顺序：修饰键在前，触发键最后。</summary>
        public static bool TryParse(string spec, out List<ushort> virtualKeys, out string problem)
        {
            virtualKeys = new List<ushort>();
            problem = "";
            if (spec == null || spec.Trim().Length == 0)
            {
                problem = "params.keys 不能为空（例：ctrl+s）";
                return false;
            }
            string[] parts = spec.Split('+');
            for (int i = 0; i < parts.Length; i++)
            {
                string name = parts[i].Trim();
                if (name.Length == 0)
                {
                    problem = "键名里有空段落：" + JsonText.Quote(spec) + "（+ 只做连接符；要表达加号本身请写 plus）";
                    return false;
                }
                ushort virtualKey;
                if (!Table.TryGetValue(name, out virtualKey))
                {
                    problem = "不认识的键名：" + JsonText.Quote(name)
                        + "（可用：ctrl/shift/alt/win、a-z、0-9、f1..f24、enter/tab/esc/space/backspace/delete/insert/home/end/pageup/pagedown/up/down/left/right 等）";
                    return false;
                }
                if (i == parts.Length - 1 && IsModifierName(name))
                {
                    problem = "最后一段必须是触发键，不能是修饰键：" + JsonText.Quote(name);
                    return false;
                }
                virtualKeys.Add(virtualKey);
            }
            return true;
        }
    }

    /// <summary>一步请求解析后的样子：只放执行真的要用到的值。</summary>
    internal sealed class StepPlan
    {
        public string Action = "";
        public int X;
        public int Y;
        public int Dx;
        public int Dy;
        public int DurationMs;
        public int Clicks = 1;
        public string Button = "left";
        public bool HasPoint;
        public List<ushort> Keys;
        public string Text = "";
        /// <summary>drag 起点（先把指针移到这里再按下，起点参数才不是装饰）。</summary>
        public int FromX;
        public int FromY;
        /// <summary>drag 终点（松开之后核对的落点）。</summary>
        public int ToX;
        public int ToY;
        /// <summary>drag 路径点数（= MOUSEEVENTF_MOVE 的次数，默认 12，1..64）。</summary>
        public int Steps = StepCommand.DefaultDragSteps;
        public List<GuestNative.POINT> DragPath;
        /// <summary>
        /// type 的 IME 开关（契约 r4 §19.2）：true 才走 imm32 的组合串路径；
        /// 默认 false = 老的 KEYEVENTF_UNICODE 路径，一个字都不一样（默认行为逐字节不变）。
        /// </summary>
        public bool Ime;
        /// <summary>
        /// type 的回读模式（契约 r4 §19.1）："" 不读（默认，现状）；"focus" 读当前焦点控件；
        /// "selfdoc" 往本进程自建的测试文档里投并读回来核对。
        /// </summary>
        public string ReadbackMode = "";
    }

    /// <summary>一条命令的三种结局：成功（Result）、拒绝（Code+Reason）、两者不能同时有。</summary>
    internal sealed class CommandOutcome
    {
        public string Code = "";
        public string Reason = "";
        public string Result = null;
    }

    /// <summary>
    /// 契约 r2 第 8 节：step。
    ///
    /// 顺序是刻意的：解析（一个事件都不碰）→ 输入桌面门禁（不可写就 GUEST_STEP_DESKTOP_UNAVAILABLE 并且
    /// SendInput 一次都不调）→ 投递 → 只报告能核的那部分。
    /// 不调用 SetForegroundWindow：来宾只往**当前**焦点投事件，改前台是宿主侧的决定。
    /// </summary>
    internal static class StepCommand
    {
        public const int MaxTypeChars = 8192;
        /// <summary>type 的分段粒度：每段 ≤512 字符（段内再按事件数分块投递）。</summary>
        public const int TypeSegmentChars = 512;
        public const int DefaultDragSteps = 12;
        public const int MaxDragSteps = 64;
        public const int MaxDragDurationMs = 3000;
        public const int MaxWaitMs = 60000;
        public const int CoordinateLimit = 32767;
        private const int TypeChunkEvents = 64;
        /// <summary>核对指针落点的窗口：SendInput 返回成功与 GetCursorPos 看到新位置之间可能差几毫秒。</summary>
        private const int CursorSettleMs = 120;

        private const string ReadbackNote = "键事件没有回读通道：本代理不读控件文本、不读键盘状态，所以 verified 只能是 false；sent:true 只表示事件投出去了";
        private const string CursorMissNote = "SendInput 已被接受，但 GetCursorPos 与目标不一致（±1 像素内才算到）：事件投出去了却没有落地——锁屏、安全桌面、非交互会话、或指针被别的东西按住时就是这样";
        private const string ActionList = "move / click / drag / scroll / key / type / wait";

        private static readonly string[] Actions = new string[] { "move", "click", "drag", "scroll", "key", "type", "wait" };

        private static bool IsKnownAction(string action)
        {
            for (int i = 0; i < Actions.Length; i++)
            {
                if (Actions[i] == action) return true;
            }
            return false;
        }

        public static CommandOutcome Run(Dictionary<string, object> frame, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            Dictionary<string, object> parameters = JsonParams.Object(frame);
            if (parameters == null)
            {
                outcome.Code = "GUEST_STEP_BAD_PARAMS";
                outcome.Reason = "step 需要 params 对象：action 与动作参数都在里面";
                return outcome;
            }
            string action = JsonParams.Text(parameters, "action");
            if (action.Length == 0)
            {
                outcome.Code = "GUEST_STEP_BAD_ACTION";
                outcome.Reason = "step.params.action 必填（" + ActionList + "）";
                return outcome;
            }
            if (!IsKnownAction(action))
            {
                outcome.Code = "GUEST_STEP_BAD_ACTION";
                outcome.Reason = "本步不认识的 action：" + JsonText.Quote(action) + "（支持 " + ActionList + "）";
                return outcome;
            }

            StepPlan plan = new StepPlan();
            plan.Action = action;
            string code;
            string problem;
            if (!Parse(plan, parameters, out code, out problem))
            {
                outcome.Code = code;
                outcome.Reason = problem;
                return outcome;
            }

            InputDesktop desktop = InputDesktop.Probe();
            if (!desktop.Usable)
            {
                outcome.Code = "GUEST_STEP_DESKTOP_UNAVAILABLE";
                outcome.Reason = desktop.Reason
                    + "；" + action + " 一个事件都没投（SendInput 调用 0 次；累计 calls="
                    + InputLedger.Calls.ToString(CultureInfo.InvariantCulture)
                    + " events=" + InputLedger.Events.ToString(CultureInfo.InvariantCulture) + "）";
                err.WriteLine("step " + action + " 被拒：GUEST_STEP_DESKTOP_UNAVAILABLE；desktop=" + desktop.ToJson());
                return outcome;
            }
            return Execute(plan, desktop, err);
        }

        private static bool Parse(StepPlan plan, Dictionary<string, object> parameters, out string code, out string problem)
        {
            code = "GUEST_STEP_BAD_PARAMS";
            problem = "";
            long value;

            if (plan.Action == "move" || plan.Action == "click")
            {
                if (!JsonParams.TryNumber(parameters, "x", true, -CoordinateLimit, CoordinateLimit, out value, out problem)) return false;
                plan.X = (int)value;
                if (!JsonParams.TryNumber(parameters, "y", true, -CoordinateLimit, CoordinateLimit, out value, out problem)) return false;
                plan.Y = (int)value;
                plan.HasPoint = true;
                if (plan.Action == "click")
                {
                    if (!JsonParams.TryNumber(parameters, "clicks", false, 1, 3, out value, out problem)) return false;
                    if (JsonParams.Has(parameters, "clicks")) plan.Clicks = (int)value;
                    string button = JsonParams.Text(parameters, "button").ToLowerInvariant();
                    if (button.Length > 0)
                    {
                        if (button != "left" && button != "right" && button != "middle")
                        {
                            problem = "params.button 只能是 left / right / middle（收到 " + JsonText.Quote(JsonParams.Text(parameters, "button")) + "）";
                            return false;
                        }
                        plan.Button = button;
                    }
                }
                return true;
            }

            if (plan.Action == "drag")
            {
                int fromX;
                int fromY;
                if (!TryPoint(parameters, "from", out fromX, out fromY, out problem)) return false;
                plan.FromX = fromX;
                plan.FromY = fromY;
                int toX;
                int toY;
                if (!TryPoint(parameters, "to", out toX, out toY, out problem)) return false;
                plan.ToX = toX;
                plan.ToY = toY;
                if (!JsonParams.TryNumber(parameters, "durationMs", false, 0, MaxDragDurationMs, out value, out problem)) return false;
                plan.DurationMs = (int)value;
                if (!JsonParams.TryNumber(parameters, "steps", false, 1, MaxDragSteps, out value, out problem)) return false;
                // steps 缺省就是 12；给了就按给的（1..64）。显式给 0/65 是坏参数，不悄悄夹到边界。
                plan.Steps = JsonParams.Has(parameters, "steps") ? (int)value : DefaultDragSteps;
                object rawPath;
                if (parameters.TryGetValue("path", out rawPath))
                {
                    var points = rawPath as List<object>;
                    if (points == null || points.Count < 2 || points.Count > MaxDragSteps)
                    {
                        problem = "drag.path must contain 2 to 64 points.";
                        return false;
                    }
                    plan.DragPath = new List<GuestNative.POINT>(points.Count);
                    foreach (object item in points)
                    {
                        var point = item as Dictionary<string, object>;
                        long x, y;
                        if (point == null ||
                            !JsonParams.TryNumber(point, "x", true, -CoordinateLimit, CoordinateLimit, out x, out problem) ||
                            !JsonParams.TryNumber(point, "y", true, -CoordinateLimit, CoordinateLimit, out y, out problem))
                        {
                            problem = "drag.path contains an invalid point.";
                            return false;
                        }
                        plan.DragPath.Add(new GuestNative.POINT { X=(int)x, Y=(int)y });
                    }
                    if (!CursorMatches(plan.DragPath[0], plan.FromX, plan.FromY) ||
                        !CursorMatches(plan.DragPath[plan.DragPath.Count-1], plan.ToX, plan.ToY))
                    {
                        problem = "drag.path must match the endpoints.";
                        return false;
                    }
                    plan.Steps = plan.DragPath.Count - 1;
                }
                string button = JsonParams.Text(parameters, "button").ToLowerInvariant();
                if (button.Length > 0)
                {
                    if (button != "left" && button != "right" && button != "middle")
                    {
                        problem = "params.button 只能是 left / right / middle（收到 " + JsonText.Quote(JsonParams.Text(parameters, "button")) + "）";
                        return false;
                    }
                    plan.Button = button;
                }
                return true;
            }

            if (plan.Action == "scroll")
            {
                if (!JsonParams.TryNumber(parameters, "dx", false, -12000, 12000, out value, out problem)) return false;
                long dx = value;
                if (!JsonParams.TryNumber(parameters, "dy", false, -12000, 12000, out value, out problem)) return false;
                long dy = value;
                if (dx == 0 && dy == 0)
                {
                    problem = "scroll 需要 params.dx 或 params.dy 至少一个非零（收到两个都是 0）";
                    return false;
                }
                plan.Dx = (int)dx;
                plan.Dy = (int)dy;
                bool hasX = JsonParams.Has(parameters, "x");
                bool hasY = JsonParams.Has(parameters, "y");
                if (hasX != hasY)
                {
                    problem = "scroll 的 params.x 与 params.y 要一起给：只给一个无法确定滚轮该落在哪";
                    return false;
                }
                if (hasX)
                {
                    if (!JsonParams.TryNumber(parameters, "x", true, -CoordinateLimit, CoordinateLimit, out value, out problem)) return false;
                    plan.X = (int)value;
                    if (!JsonParams.TryNumber(parameters, "y", true, -CoordinateLimit, CoordinateLimit, out value, out problem)) return false;
                    plan.Y = (int)value;
                    plan.HasPoint = true;
                }
                return true;
            }

            if (plan.Action == "key")
            {
                List<ushort> keys;
                if (!InputKeys.TryParse(JsonParams.Text(parameters, "keys"), out keys, out problem)) return false;
                plan.Keys = keys;
                return true;
            }

            if (plan.Action == "type")
            {
                object raw;
                if (!parameters.TryGetValue("text", out raw) || !(raw is string))
                {
                    problem = "params.text 必须是字符串（收到 " + JsonParams.Describe(raw) + "）";
                    return false;
                }
                string text = (string)raw;
                if (text.Length == 0)
                {
                    problem = "params.text 不能是空字符串：要按回车请用 key=enter";
                    return false;
                }
                if (text.Length > MaxTypeChars)
                {
                    code = "GUEST_STEP_NOT_IMPLEMENTED";
                    problem = "params.text 鏈?" + text.Length.ToString(CultureInfo.InvariantCulture)
                        + " 个字符，超过本轮实现的上限 " + MaxTypeChars.ToString(CultureInfo.InvariantCulture)
                        + "（内部分段投递，每段 ≤" + TypeSegmentChars.ToString(CultureInfo.InvariantCulture)
                        + " 个字符）：超限不截断、不丢尾巴，整步拒绝";
                    return false;
                }
                if (!IsWellFormedText(text, out problem)) return false;
                plan.Text = text;
                return ParseTypeOptions(plan, parameters, out problem);
            }

            long duration = 0;
            if (!JsonParams.TryNumber(parameters, "durationMs", false, 0, MaxWaitMs, out duration, out problem)) return false;
            plan.DurationMs = (int)duration;
            return true;
        }

        /// <summary>
        /// drag 的 {x,y} 点。缺键/类型不对/越界都指名道姓地拒绝（params.from.x 这种路径），
        /// 因为"起了个只有一半的拖拽"比拒绝更糟：谁知道它会在哪儿按下。
        /// </summary>
        private static bool TryPoint(Dictionary<string, object> parameters, string name, out int x, out int y, out string problem)
        {
            x = 0;
            y = 0;
            problem = "";
            object raw;
            if (parameters == null || !parameters.TryGetValue(name, out raw) || raw == null)
            {
                problem = "缺少 params." + name + "（drag 需要 {\"x\":…,\"y\":…} 的起点/终点）";
                return false;
            }
            Dictionary<string, object> point = raw as Dictionary<string, object>;
            if (point == null)
            {
                problem = "params." + name + " 必须是 {x,y} 对象（收到 " + JsonParams.Describe(raw) + "）";
                return false;
            }
            return TryCoordinate(point, "x", name, out x, out problem)
                && TryCoordinate(point, "y", name, out y, out problem);
        }

        private static bool TryCoordinate(Dictionary<string, object> point, string axis, string name, out int value, out string problem)
        {
            value = 0;
            problem = "";
            object raw;
            if (!point.TryGetValue(axis, out raw) || raw == null)
            {
                problem = "缺少 params." + name + "." + axis;
                return false;
            }
            long parsed;
            if (!Program.TryInteger(raw, out parsed))
            {
                problem = "params." + name + "." + axis + " 必须是整数（收到 " + JsonParams.Describe(raw) + "）";
                return false;
            }
            if (parsed < -CoordinateLimit || parsed > CoordinateLimit)
            {
                problem = "params." + name + "." + axis + " 超出范围 ±" + CoordinateLimit.ToString(CultureInfo.InvariantCulture)
                    + "（收到 " + parsed.ToString(CultureInfo.InvariantCulture) + "）";
                return false;
            }
            value = (int)parsed;
            return true;
        }

        /// <summary>落单的代理项不是文本，投出去只会是半个字符：这种输入直接当坏参数，不猜。</summary>
        private static bool IsWellFormedText(string text, out string problem)
        {
            problem = "";
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (char.IsHighSurrogate(c))
                {
                    if (i + 1 >= text.Length || !char.IsLowSurrogate(text[i + 1]))
                    {
                        problem = "params.text 在位置 " + i.ToString(CultureInfo.InvariantCulture) + " 有落单的高代理项（不是合法文本）";
                        return false;
                    }
                    i += 1;
                    continue;
                }
                if (char.IsLowSurrogate(c))
                {
                    problem = "params.text 在位置 " + i.ToString(CultureInfo.InvariantCulture) + " 有落单的低代理项（不是合法文本）";
                    return false;
                }
            }
            return true;
        }

        /// <summary>
        /// type 的两个新可选参数（契约 r4 §19）：`ime` 与 `readback`。
        /// **缺省即老行为**：两个都不给 → plan.Ime=false、plan.ReadbackMode=""，走原来那条 type。
        /// 类型不对就指名道姓地拒绝（不猜、不静默忽略），因为"静默忽略"会让调用方以为新路径生效了。
        /// </summary>
        private static bool ParseTypeOptions(StepPlan plan, Dictionary<string, object> parameters, out string problem)
        {
            problem = "";
            object rawIme;
            if (parameters.TryGetValue("ime", out rawIme) && rawIme != null)
            {
                if (!(rawIme is bool))
                {
                    problem = "params.ime 必须是 true / false（收到 " + JsonParams.Describe(rawIme) + "）";
                    return false;
                }
                plan.Ime = (bool)rawIme;
            }

            object rawReadback;
            if (!parameters.TryGetValue("readback", out rawReadback) || rawReadback == null) return true;
            if (rawReadback is bool)
            {
                // readback:false 就是"不要回读"，与不传等价；readback:true 读当前焦点控件。
                plan.ReadbackMode = ((bool)rawReadback) ? "focus" : "";
                return true;
            }
            string mode = rawReadback as string;
            if (mode == null)
            {
                problem = "params.readback 必须是布尔或字符串（true / \"focus\" / \"selfdoc\"，收到 " + JsonParams.Describe(rawReadback) + "）";
                return false;
            }
            string lower = mode.Trim().ToLowerInvariant();
            if (lower == "focus")
            {
                plan.ReadbackMode = "focus";
                return true;
            }
            if (lower == "selfdoc" || lower == "own-document" || lower == "own_document")
            {
                plan.ReadbackMode = "selfdoc";
                return true;
            }
            problem = "params.readback 只能是 true / \"focus\" / \"selfdoc\"（收到 " + JsonText.Quote(mode) + "）";
            return false;
        }

        private static CommandOutcome Execute(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            if (plan.Action == "wait") return Wait(plan, desktop, err);
            if (plan.Action == "move") return Move(plan, desktop, err);
            if (plan.Action == "click") return Click(plan, desktop, err);
            if (plan.Action == "drag") return Drag(plan, desktop, err);
            if (plan.Action == "scroll") return Scroll(plan, desktop, err);
            if (plan.Action == "key") return Key(plan, desktop, err);
            if (plan.Ime || plan.ReadbackMode.Length > 0) return TypeExtended(plan, desktop, err);
            return Type(plan, desktop, err);
        }

        private static bool CursorMatches(GuestNative.POINT cursor, int x, int y)
        {
            return Math.Abs(cursor.X - x) <= 1 && Math.Abs(cursor.Y - y) <= 1;
        }

        /// <summary>
        /// 读回光标并核对目标，最多等 settleMs 毫秒。输入队列的处理不是同步的：SendInput 返回成功
        /// 与 GetCursorPos 看到新位置之间可能差几毫秒，所以这里给一个有界的窗口，并把等了多久写进证据。
        /// 窗口过了还不一致就是不一致——不重投、不改写目标。
        /// </summary>
        private static bool SettleCursor(int x, int y, int settleMs, out GuestNative.POINT cursor, out bool cursorKnown, out long waitedMs)
        {
            Stopwatch clock = Stopwatch.StartNew();
            cursor = new GuestNative.POINT();
            cursorKnown = false;
            while (true)
            {
                GuestNative.POINT sample = new GuestNative.POINT();
                bool got = GuestNative.GetCursorPos(out sample);
                if (got)
                {
                    cursor = sample;
                    cursorKnown = true;
                    if (CursorMatches(sample, x, y))
                    {
                        waitedMs = clock.ElapsedMilliseconds;
                        return true;
                    }
                }
                if (clock.ElapsedMilliseconds >= settleMs)
                {
                    waitedMs = clock.ElapsedMilliseconds;
                    return false;
                }
                Thread.Sleep(10);
            }
        }

        private static JsonBuf BeginEvidence(InputDesktop desktop, GuestNative.POINT cursor, bool cursorKnown, int inserted, int expected, bool readback)
        {
            JsonBuf evidence = new JsonBuf();
            JsonBuf point = new JsonBuf();
            point.Num("x", cursor.X);
            point.Num("y", cursor.Y);
            evidence.Raw("cursor", point.End());
            evidence.Bool("cursorKnown", cursorKnown);
            evidence.Bool("desktopWritable", desktop.Usable);
            evidence.Num("foregroundHwnd", GuestNative.GetForegroundWindow().ToInt64());
            evidence.Raw("desktop", desktop.ToJson());
            evidence.Num("sentEvents", inserted);
            evidence.Num("expectedEvents", expected);
            evidence.Bool("readback", readback);
            if (!readback) evidence.Text("readbackNote", ReadbackNote);
            return evidence;
        }

        private static CommandOutcome Complete(StepPlan plan, JsonBuf evidence, int inserted, bool verified, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            JsonBuf result = new JsonBuf();
            result.Text("performed", plan.Action);
            result.Bool("sent", inserted > 0);
            result.Bool("verified", verified);
            result.Raw("evidence", evidence.End());
            result.Text("at", Program.NowText());
            outcome.Result = result.End();
            if (!verified)
            {
                err.WriteLine("step " + plan.Action + " 回执：sent=" + (inserted > 0 ? "true" : "false") + " verified=false（这次没有可核的部分，或可核的部分没通过）");
            }
            return outcome;
        }

        private static CommandOutcome Refused(StepPlan plan, int inserted, int expected, int win32Error, string extra, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            outcome.Code = "GUEST_STEP_INPUT_REFUSED";
            StringBuilder reason = new StringBuilder(160);
            reason.Append("SendInput 只投出 ").Append(inserted.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(expected.ToString(CultureInfo.InvariantCulture)).Append(" 个事件");
            if (win32Error == 0) reason.Append("（GetLastError 没给错误码）");
            else reason.Append("（Win32=").Append(win32Error.ToString(CultureInfo.InvariantCulture)).Append('）');
            if (extra.Length > 0) reason.Append(extra);
            if (InputLedger.ForceRefused)
            {
                reason.Append("；本次由 --force-input-refused 开关强制返回 0（契约测试用的显式开关）");
            }
            else
            {
                reason.Append("；UIPI/安全桌面/输入队列拒绝时就是这样");
            }
            outcome.Reason = reason.ToString();
            err.WriteLine("step " + plan.Action + " 被拒：" + outcome.Reason);
            return outcome;
        }

        private static CommandOutcome Wait(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            Stopwatch clock = Stopwatch.StartNew();
            if (plan.DurationMs > 0) Thread.Sleep(plan.DurationMs);
            clock.Stop();
            long measured = clock.ElapsedMilliseconds;
            GuestNative.POINT cursor = new GuestNative.POINT();
            bool cursorKnown = GuestNative.GetCursorPos(out cursor);
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, 0, 0, false);
            evidence.Num("requestedMs", plan.DurationMs);
            evidence.Num("measuredMs", measured);
            evidence.Bool("clockAdvanced", measured >= plan.DurationMs);
            evidence.Text("note", "wait 不投事件（sent 恒 false）；它照样先过了输入桌面门禁，因为契约把这条前置条件写成了对每一步的要求");
            return Complete(plan, evidence, 0, measured >= plan.DurationMs, err);
        }

        private static CommandOutcome Move(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            GuestNative.INPUT[] inputs = new GuestNative.INPUT[1];
            inputs[0] = GuestNative.MouseInput(
                GuestNative.ToAbsoluteX(plan.X), GuestNative.ToAbsoluteY(plan.Y), 0,
                GuestNative.MOUSEEVENTF_MOVE | GuestNative.MOUSEEVENTF_ABSOLUTE | GuestNative.MOUSEEVENTF_VIRTUALDESK);
            int win32Error;
            int inserted = InputLedger.Send(inputs, out win32Error);
            if (inserted != 1) return Refused(plan, inserted, 1, win32Error, "", err);

            GuestNative.POINT cursor;
            bool cursorKnown;
            long waitedMs;
            bool verified = SettleCursor(plan.X, plan.Y, CursorSettleMs, out cursor, out cursorKnown, out waitedMs);
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, inserted, 1, true);
            evidence.Num("targetX", plan.X);
            evidence.Num("targetY", plan.Y);
            evidence.Bool("cursorVerified", verified);
            evidence.Num("cursorSettleMs", waitedMs);
            if (!verified) evidence.Text("cursorNote", CursorMissNote);
            return Complete(plan, evidence, inserted, verified, err);
        }

        internal static void ButtonFlags(string button, out uint down, out uint up)
        {
            if (button == "right")
            {
                down = GuestNative.MOUSEEVENTF_RIGHTDOWN;
                up = GuestNative.MOUSEEVENTF_RIGHTUP;
                return;
            }
            if (button == "middle")
            {
                down = GuestNative.MOUSEEVENTF_MIDDLEDOWN;
                up = GuestNative.MOUSEEVENTF_MIDDLEUP;
                return;
            }
            down = GuestNative.MOUSEEVENTF_LEFTDOWN;
            up = GuestNative.MOUSEEVENTF_LEFTUP;
        }

        private static CommandOutcome Click(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            uint down;
            uint up;
            ButtonFlags(plan.Button, out down, out up);
            int expected = 1 + plan.Clicks * 2;
            GuestNative.INPUT[] inputs = new GuestNative.INPUT[expected];
            inputs[0] = GuestNative.MouseInput(
                GuestNative.ToAbsoluteX(plan.X), GuestNative.ToAbsoluteY(plan.Y), 0,
                GuestNative.MOUSEEVENTF_MOVE | GuestNative.MOUSEEVENTF_ABSOLUTE | GuestNative.MOUSEEVENTF_VIRTUALDESK);
            for (int i = 0; i < plan.Clicks; i++)
            {
                inputs[1 + i * 2] = GuestNative.MouseInput(0, 0, 0, down);
                inputs[2 + i * 2] = GuestNative.MouseInput(0, 0, 0, up);
            }
            int win32Error;
            int inserted = InputLedger.Send(inputs, out win32Error);
            if (inserted != expected) return Refused(plan, inserted, expected, win32Error, "（按键序列只投出一部分）", err);

            GuestNative.POINT cursor;
            bool cursorKnown;
            long waitedMs;
            bool verified = SettleCursor(plan.X, plan.Y, CursorSettleMs, out cursor, out cursorKnown, out waitedMs);
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, inserted, expected, true);
            evidence.Num("targetX", plan.X);
            evidence.Num("targetY", plan.Y);
            evidence.Text("button", plan.Button);
            evidence.Num("clicks", plan.Clicks);
            evidence.Bool("cursorVerified", verified);
            evidence.Num("cursorSettleMs", waitedMs);
            if (!verified) evidence.Text("cursorNote", CursorMissNote);
            evidence.Text("pressNote", "按键是否被目标窗口接受没有回读通道：这里只核了坐标（GetCursorPos 与目标差 ±1 像素内）");
            return Complete(plan, evidence, inserted, verified, err);
        }

        internal static GuestNative.INPUT MoveEvent(int x, int y)
        {
            return GuestNative.MouseInput(
                GuestNative.ToAbsoluteX(x), GuestNative.ToAbsoluteY(y), 0,
                GuestNative.MOUSEEVENTF_MOVE | GuestNative.MOUSEEVENTF_ABSOLUTE | GuestNative.MOUSEEVENTF_VIRTUALDESK);
        }

        private static string ButtonUpName(string button)
        {
            if (button == "right") return "RIGHTUP";
            if (button == "middle") return "MIDDLEUP";
            return "LEFTUP";
        }

        private static string ButtonDownName(string button)
        {
            if (button == "right") return "RIGHTDOWN";
            if (button == "middle") return "MIDDLEDOWN";
            return "LEFTDOWN";
        }

        /// <summary>
        /// 契约 r3 第 13 节：drag。先移到 from → 按下 → 沿直线等分路径投 steps 个 MOUSEEVENTF_MOVE → 松开。
        ///
        /// **成对是硬规则**：按下之后的任何失败/异常都先补一次释放，再把错误回给宿主
        /// （错误帧只许带 code/reason，所以"补了几次、补的哪个 UP"写在 reason 里，不编造结构化字段）。
        /// 不重试、不续投：失败就是整步失败。
        /// verified 只在松开之后 GetCursorPos 等于 to（±1 像素）时为真，并把**实际落点**写进 evidence.cursor。
        /// </summary>
        [DllImport("winmm.dll")]
        private static extern uint timeBeginPeriod(uint period);

        [DllImport("winmm.dll")]
        private static extern uint timeEndPeriod(uint period);

        private static CommandOutcome Drag(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            uint down;
            uint up;
            ButtonFlags(plan.Button, out down, out up);
            int expected = plan.Steps + 3; // 到起点 1 + 按下 1 + 路点 steps + 松开 1
            int sentEvents = 0;
            int win32Error = 0;
            bool pressed = false;
            int stage = 1;
            int point = -1;
            string extra = "";
            bool highResolution = plan.DurationMs > 0 && timeBeginPeriod(1) == 0;
            try
            {
                // 1) 先到起点：不然"从 (100,100) 拖到 (400,300)"会在当前指针处按下，from 就只是装饰。
                GuestNative.INPUT[] single = new GuestNative.INPUT[1];
                single[0] = MoveEvent(plan.FromX, plan.FromY);
                int inserted = InputLedger.Send(single, out win32Error);
                sentEvents += inserted;
                stage = 1;
                point = -1;
                if (inserted != 1)
                {
                    extra = "（指针没到起点 params.from，还没按下）";
                    return DragFailed(plan, stage, point, inserted, 1, sentEvents, pressed, win32Error, extra, err);
                }

                // 2) 按下
                stage = 2;
                single[0] = GuestNative.MouseInput(0, 0, 0, down);
                inserted = InputLedger.Send(single, out win32Error);
                sentEvents += inserted;
                if (inserted != 1)
                {
                    extra = "（按下那一下没投出去，没有需要补的释放）";
                    return DragFailed(plan, stage, point, inserted, 1, sentEvents, pressed, win32Error, extra, err);
                }
                pressed = true;
                Stopwatch clock = plan.DurationMs > 0 ? Stopwatch.StartNew() : null;

                // 3) 路点：端点按 steps 等分（整数截断只会让中间点偏 1 像素，最后一个点严格等于 to）
                stage = 3;
                for (int i = 1; i <= plan.Steps; i++)
                {
                    if (clock != null)
                    {
                        int wait = (int)Math.Round((double)plan.DurationMs * i / plan.Steps) - (int)clock.ElapsedMilliseconds;
                        if (wait > 0) Thread.Sleep(wait);
                    }
                    point = i;
                    int x = plan.FromX + (int)((long)(plan.ToX - plan.FromX) * i / plan.Steps);
                    int y = plan.FromY + (int)((long)(plan.ToY - plan.FromY) * i / plan.Steps);
                    if (plan.DragPath != null) { x = plan.DragPath[i].X; y = plan.DragPath[i].Y; }
                    single[0] = MoveEvent(x, y);
                    inserted = InputLedger.Send(single, out win32Error);
                    sentEvents += inserted;
                    if (inserted != 1)
                    {
                        extra = "（按住时第 " + i.ToString(CultureInfo.InvariantCulture) + "/"
                            + plan.Steps.ToString(CultureInfo.InvariantCulture) + " 个路点没投出去）";
                        return DragFailed(plan, stage, point, inserted, 1, sentEvents, pressed, win32Error, extra, err);
                    }
                }
                point = -1;

                // 4) 松开
                stage = 4;
                single[0] = GuestNative.MouseInput(0, 0, 0, up);
                inserted = InputLedger.Send(single, out win32Error);
                sentEvents += inserted;
                if (inserted != 1)
                {
                    extra = "（松开那一下没投出去：桌面可能还按着）";
                    return DragFailed(plan, stage, point, inserted, 1, sentEvents, pressed, win32Error, extra, err);
                }
                pressed = false;
            }
            catch (Exception error)
            {
                extra = "（异常 " + error.GetType().Name + ": " + error.Message + "）";
                return DragFailed(plan, stage, point, 0, 1, sentEvents, pressed, win32Error, extra, err);
            }
            finally
            {
                if (highResolution) timeEndPeriod(1);
            }

            GuestNative.POINT cursor;
            bool cursorKnown;
            long waitedMs;
            bool verified = SettleCursor(plan.ToX, plan.ToY, CursorSettleMs, out cursor, out cursorKnown, out waitedMs);
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, sentEvents, expected, true);
            JsonBuf from = new JsonBuf();
            from.Num("x", plan.FromX);
            from.Num("y", plan.FromY);
            JsonBuf to = new JsonBuf();
            to.Num("x", plan.ToX);
            to.Num("y", plan.ToY);
            evidence.Raw("from", from.End());
            evidence.Raw("to", to.End());
            evidence.Num("points", plan.Steps);
            evidence.Text("button", plan.Button);
            evidence.Num("approachEvents", 1);
            evidence.Num("pressEvents", 1);
            evidence.Num("releaseEvents", 1);
            evidence.Bool("pairedRelease", true);
            evidence.Bool("cursorVerified", verified);
            evidence.Num("cursorSettleMs", waitedMs);
            evidence.Text("dragNote", "按下与松开成对投出（" + ButtonDownName(plan.Button) + "=1、" + ButtonUpName(plan.Button)
                + "=1）；拖拽结果本身没有回读通道，可核的只有松开之后的 GetCursorPos");
            if (!verified) evidence.Text("cursorNote", CursorMissNote);
            if (InputLedger.Simulating) evidence.Bool("simulated", true);
            return Complete(plan, evidence, sentEvents, verified, err);
        }

        /// <summary>
        /// drag 的失败回执：按下过就**先补一次释放**，再拼错误。错误帧只许带 code/reason，
        /// 所以释放的证据（补了几次、哪个 UP、成不成）全写进 reason，宿主读得到，不会被悄悄吞掉。
        /// </summary>
        private static CommandOutcome DragFailed(StepPlan plan, int stage, int point, int inserted, int expectedOne,
            int sentEvents, bool pressed, int win32Error, string extra, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            outcome.Code = "GUEST_STEP_INPUT_REFUSED";
            StringBuilder reason = new StringBuilder(420);
            reason.Append("drag 失败在阶段").Append(StageText(stage, point, plan.Steps))
                .Append("：SendInput 只投出 ").Append(inserted.ToString(CultureInfo.InvariantCulture))
                .Append('/').Append(expectedOne.ToString(CultureInfo.InvariantCulture)).Append(" 个事件");
            if (win32Error == 0) reason.Append("（GetLastWin32Error 没给错误码）");
            else reason.Append("（Win32=").Append(win32Error.ToString(CultureInfo.InvariantCulture)).Append('）');
            if (extra.Length > 0) reason.Append(extra);
            if (pressed)
            {
                // 成对释放：只要按下过就必须补一次松开（"松开本身"失败时也一样）。
                uint down;
                uint up;
                ButtonFlags(plan.Button, out down, out up);
                GuestNative.INPUT[] release = new GuestNative.INPUT[1];
                release[0] = GuestNative.MouseInput(0, 0, 0, up);
                int releaseError;
                int released = InputLedger.Send(release, out releaseError);
                string flag = ButtonUpName(plan.Button);
                if (released == 1)
                {
                    reason.Append("；已补释放 ").Append(flag).Append("=1/1（不把\"按住\"留在来宾桌面上）");
                }
                else
                {
                    reason.Append("；补释放 ").Append(flag).Append('=').Append(released.ToString(CultureInfo.InvariantCulture))
                        .Append("/1 也没投出去（Win32=").Append(releaseError.ToString(CultureInfo.InvariantCulture))
                        .Append("）：来宾桌面上可能还按着，别假设已松开");
                }
            }
            else
            {
                reason.Append("；尚未按下（没有需要补的释放）");
            }
            reason.Append("；本次共投出 ").Append(sentEvents.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append((plan.Steps + 3).ToString(CultureInfo.InvariantCulture)).Append(" 个事件（不含补的那次释放），整步失败：不重试、不续投");
            if (Program.ForceInputFailAt > 0)
            {
                reason.Append("；本次由 --force-input-fail-at=").Append(Program.ForceInputFailAt.ToString(CultureInfo.InvariantCulture))
                    .Append(" 开关在第 ").Append(Program.ForceInputFailAt.ToString(CultureInfo.InvariantCulture))
                    .Append(" 次 SendInput 调用上强制返回 0（契约测试用的显式开关）");
            }
            if (InputLedger.Simulating) reason.Append("；本次输入由 --simulate-input-accepted 模拟接受（没有真调 SendInput）");
            outcome.Reason = reason.ToString();
            err.WriteLine("step drag 被拒：" + outcome.Reason);
            return outcome;
        }

        private static string StageText(int stage, int point, int steps)
        {
            if (stage == 1) return "「移到起点 from」";
            if (stage == 2) return "「按下」";
            if (stage == 3) return "「路点 " + point.ToString(CultureInfo.InvariantCulture) + "/" + steps.ToString(CultureInfo.InvariantCulture) + "」";
            if (stage == 4) return "「松开」";
            return "「准备」";
        }

        private static CommandOutcome Scroll(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            int expected = (plan.HasPoint ? 1 : 0) + (plan.Dy != 0 ? 1 : 0) + (plan.Dx != 0 ? 1 : 0);
            GuestNative.INPUT[] inputs = new GuestNative.INPUT[expected];
            int index = 0;
            if (plan.HasPoint)
            {
                inputs[index] = GuestNative.MouseInput(
                    GuestNative.ToAbsoluteX(plan.X), GuestNative.ToAbsoluteY(plan.Y), 0,
                    GuestNative.MOUSEEVENTF_MOVE | GuestNative.MOUSEEVENTF_ABSOLUTE | GuestNative.MOUSEEVENTF_VIRTUALDESK);
                index += 1;
            }
            if (plan.Dy != 0)
            {
                inputs[index] = GuestNative.MouseInput(0, 0, unchecked((uint)plan.Dy), GuestNative.MOUSEEVENTF_WHEEL);
                index += 1;
            }
            if (plan.Dx != 0)
            {
                inputs[index] = GuestNative.MouseInput(0, 0, unchecked((uint)plan.Dx), GuestNative.MOUSEEVENTF_HWHEEL);
                index += 1;
            }
            int win32Error;
            int inserted = InputLedger.Send(inputs, out win32Error);
            if (inserted != expected) return Refused(plan, inserted, expected, win32Error, "（滚轮序列只投出一部分）", err);

            GuestNative.POINT cursor = new GuestNative.POINT();
            bool cursorKnown = GuestNative.GetCursorPos(out cursor);
            bool cursorVerified = !plan.HasPoint || (cursorKnown && CursorMatches(cursor, plan.X, plan.Y));
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, inserted, expected, false);
            evidence.Num("dy", plan.Dy);
            evidence.Num("dx", plan.Dx);
            if (plan.HasPoint)
            {
                evidence.Num("targetX", plan.X);
                evidence.Num("targetY", plan.Y);
                evidence.Bool("cursorVerified", cursorVerified);
            }
            evidence.Text("scrollNote", "滚轮效果没有回读通道：投了不等于滚了，所以 verified 恒 false（可核的只有这一帧里的坐标部分）");
            return Complete(plan, evidence, inserted, false, err);
        }

        private static CommandOutcome Key(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            List<ushort> keys = plan.Keys;
            int modifierCount = keys.Count - 1;
            int expected = 2 * (modifierCount + 1);
            GuestNative.INPUT[] inputs = new GuestNative.INPUT[expected];
            int index = 0;
            for (int i = 0; i < modifierCount; i++)
            {
                uint flags = InputKeys.IsExtended(keys[i]) ? GuestNative.KEYEVENTF_EXTENDEDKEY : 0;
                inputs[index] = GuestNative.KeyInput(keys[i], flags);
                index += 1;
            }
            ushort trigger = keys[keys.Count - 1];
            uint triggerFlags = InputKeys.IsExtended(trigger) ? GuestNative.KEYEVENTF_EXTENDEDKEY : 0;
            inputs[index] = GuestNative.KeyInput(trigger, triggerFlags);
            index += 1;
            inputs[index] = GuestNative.KeyInput(trigger, triggerFlags | GuestNative.KEYEVENTF_KEYUP);
            index += 1;
            for (int i = modifierCount - 1; i >= 0; i--)
            {
                uint flags = GuestNative.KEYEVENTF_KEYUP;
                if (InputKeys.IsExtended(keys[i])) flags |= GuestNative.KEYEVENTF_EXTENDEDKEY;
                inputs[index] = GuestNative.KeyInput(keys[i], flags);
                index += 1;
            }
            int win32Error;
            int inserted = InputLedger.Send(inputs, out win32Error);
            if (inserted != expected) return Refused(plan, inserted, expected, win32Error, "（组合键只投出一部分，可能有修饰键还按着）", err);

            GuestNative.POINT cursor = new GuestNative.POINT();
            bool cursorKnown = GuestNative.GetCursorPos(out cursor);
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, inserted, expected, false);
            evidence.Text("keys", JoinKeys(keys));
            evidence.Text("keyNote", "组合键的效果没有回读通道（本代理不读焦点控件、不读键盘状态），所以 verified 恒 false");
            return Complete(plan, evidence, inserted, false, err);
        }

        private static string JoinKeys(List<ushort> keys)
        {
            StringBuilder builder = new StringBuilder(32);
            for (int i = 0; i < keys.Count; i++)
            {
                if (i > 0) builder.Append('+');
                builder.Append("0x").Append(keys[i].ToString("x2", CultureInfo.InvariantCulture));
            }
            return builder.ToString();
        }

        /// <summary>
        /// 契约 r3 第 13 节：type 上限 8192，内部分段（每段 ≤512 字符），段内再按 64 个事件分块。
        /// 任一段失败 → **整步失败**，错误里写明第几段（不重试、不续投：后面的段一个事件都不再投）。
        /// 文本没有回读通道，所以 verified 恒 false，evidence.textReadback 恒 "unavailable"。
        /// </summary>
        private static CommandOutcome Type(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            List<string> segments = SplitTypeSegments(plan.Text);
            List<GuestNative.INPUT>[] segmentEvents = new List<GuestNative.INPUT>[segments.Count];
            int expected = 0;
            for (int s = 0; s < segments.Count; s++)
            {
                segmentEvents[s] = TypeEvents(segments[s]);
                expected += segmentEvents[s].Count;
            }

            int insertedTotal = 0;
            int chunks = 0;
            int win32Error = 0;
            for (int s = 0; s < segmentEvents.Length; s++)
            {
                List<GuestNative.INPUT> events = segmentEvents[s];
                int offset = 0;
                while (offset < events.Count)
                {
                    int size = Math.Min(TypeChunkEvents, events.Count - offset);
                    GuestNative.INPUT[] chunk = new GuestNative.INPUT[size];
                    events.CopyTo(offset, chunk, 0, size);
                    int inserted = InputLedger.Send(chunk, out win32Error);
                    insertedTotal += inserted;
                    chunks += 1;
                    if (inserted != size)
                    {
                        return TypeFailed(s + 1, segments.Count, chunks, size, inserted, insertedTotal, expected, win32Error, err);
                    }
                    offset += size;
                }
            }

            GuestNative.POINT cursor = new GuestNative.POINT();
            bool cursorKnown = GuestNative.GetCursorPos(out cursor);
            JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, insertedTotal, expected, false);
            evidence.Num("characters", plan.Text.Length);
            evidence.Num("segments", segments.Count);
            evidence.Num("segmentMaxChars", TypeSegmentChars);
            evidence.Num("chunks", chunks);
            evidence.Text("textReadback", "unavailable");
            evidence.Text("textNote", "文本没有回读通道：本代理不读控件内容，无法证明字符真的进去了；sent:true 只说事件投出去了。"
                + "字符用 KEYEVENTF_UNICODE 直接投（IME 组合不在本轮实现里），段落之间不重试、不续投");
            if (InputLedger.Simulating) evidence.Bool("simulated", true);
            return Complete(plan, evidence, insertedTotal, false, err);
        }

        /// <summary>
        /// 按 ≤512 字符切段。两处不许劈开：代理对（高位在段尾）与 \r\n（\r 在段尾）——
        /// 劈开会变成两个半个字符 / 两次回车，那就是凭空多投了事件。
        /// </summary>
        private static List<string> SplitTypeSegments(string text)
        {
            List<string> segments = new List<string>();
            int start = 0;
            while (start < text.Length)
            {
                int length = Math.Min(TypeSegmentChars, text.Length - start);
                while (start + length < text.Length)
                {
                    char last = text[start + length - 1];
                    if (char.IsHighSurrogate(last) || (last == '\r' && text[start + length] == '\n'))
                    {
                        length -= 1;
                        if (length <= 0) length = 2; // 段里只有 \r（或只有半个代理对）时把它和后面那个字符一起留着
                        continue;
                    }
                    break;
                }
                segments.Add(text.Substring(start, length));
                start += length;
            }
            return segments;
        }

        /// <summary>把一段文本映射成事件序列（\r\n 只发一次回车；代理对拆成两个 KEYEVENTF_UNICODE 字符）。</summary>
        private static List<GuestNative.INPUT> TypeEvents(string text)
        {
            List<GuestNative.INPUT> events = new List<GuestNative.INPUT>(text.Length * 2);
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\n') continue; // \r\n 只发一次回车
                    events.Add(GuestNative.KeyInput(0x0D, 0));
                    events.Add(GuestNative.KeyInput(0x0D, GuestNative.KEYEVENTF_KEYUP));
                    continue;
                }
                if (c == '\n')
                {
                    events.Add(GuestNative.KeyInput(0x0D, 0));
                    events.Add(GuestNative.KeyInput(0x0D, GuestNative.KEYEVENTF_KEYUP));
                    continue;
                }
                if (c == '\t')
                {
                    events.Add(GuestNative.KeyInput(0x09, 0));
                    events.Add(GuestNative.KeyInput(0x09, GuestNative.KEYEVENTF_KEYUP));
                    continue;
                }
                if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    events.Add(GuestNative.UnicodeInput((ushort)c, 0));
                    events.Add(GuestNative.UnicodeInput((ushort)c, GuestNative.KEYEVENTF_KEYUP));
                    events.Add(GuestNative.UnicodeInput((ushort)text[i + 1], 0));
                    events.Add(GuestNative.UnicodeInput((ushort)text[i + 1], GuestNative.KEYEVENTF_KEYUP));
                    i += 1;
                    continue;
                }
                events.Add(GuestNative.UnicodeInput((ushort)c, 0));
                events.Add(GuestNative.UnicodeInput((ushort)c, GuestNative.KEYEVENTF_KEYUP));
            }
            return events;
        }

        /// <summary>type 的分段失败：整步失败，指名第几段，并说清"后面的段一个都没投"。</summary>
        private static CommandOutcome TypeFailed(int segment, int segments, int chunkIndex, int chunkSize, int inserted,
            int insertedTotal, int expected, int win32Error, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            outcome.Code = "GUEST_STEP_INPUT_REFUSED";
            StringBuilder reason = new StringBuilder(420);
            reason.Append("type 在第 ").Append(segment.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(segments.ToString(CultureInfo.InvariantCulture)).Append(" 段失败（第 ")
                .Append(chunkIndex.ToString(CultureInfo.InvariantCulture)).Append(" 块只投出 ")
                .Append(inserted.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(chunkSize.ToString(CultureInfo.InvariantCulture)).Append(" 个事件");
            if (win32Error == 0) reason.Append("，GetLastWin32Error 没给错误码）");
            else reason.Append("，Win32=").Append(win32Error.ToString(CultureInfo.InvariantCulture)).Append('）');
            reason.Append("；整步失败：不重试、不续投，后面的段一个事件都没投（本次共投出 ")
                .Append(insertedTotal.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(expected.ToString(CultureInfo.InvariantCulture)).Append(" 个事件，前面的字符可能已经进去了）");
            reason.Append("；文本没有回读通道：textReadback=unavailable");
            if (Program.ForceInputFailAt > 0)
            {
                reason.Append("；本次由 --force-input-fail-at=").Append(Program.ForceInputFailAt.ToString(CultureInfo.InvariantCulture))
                    .Append(" 开关强制返回 0（契约测试用的显式开关）");
            }
            if (InputLedger.Simulating) reason.Append("；本次输入由 --simulate-input-accepted 模拟接受（没有真调 SendInput）");
            outcome.Reason = reason.ToString();
            err.WriteLine("step type 被拒：" + outcome.Reason);
            return outcome;
        }

        /* ================================================== 契约 r4 第 19 节：type 的回读与 IME ==== */

        /// <summary>回读窗口：投递之后给目标控件多久把文本改掉（UIA/WM_GETTEXT 是跨进程读，不是同步的）。</summary>
        private const int ReadbackBudgetMs = 800;

        /// <summary>
        /// 契约 r4 §19.1/§19.2 的两条新路：**只有显式给了 ime / readback 才会进来**，
        /// 默认那条 type（上面那个方法）一个字符都没动，所以默认回执逐字节不变。
        ///
        /// · `readback:true`（= "focus"）：先用**原来的** SendInput 分段路径投，再回读**当前焦点控件**的文本
        ///   （UIA ValuePattern 优先，退 WM_GETTEXT），要求"投完之后 == 投之前 + 这段文本"才算 verified:true；
        /// · `readback:"selfdoc"`：往**本进程自建的测试文档**（一个真的 Win32 EDIT 控件）里投，再读回来核对。
        ///   这条只证明**回读通道**可用，不声称事件落到了别的窗口——`evidence.delivery` 会写成
        ///   `own-document(...)`，`textSource` 写成 `own-document`；
        /// · `ime:true`：走 imm32 的 `ImmGetContext` / `ImmSetCompositionString(SCS_SETSTR)` /
        ///   `ImmNotifyIME(NI_COMPOSITIONSTR, CPS_COMPLETE)` 组合串路径；组合串没落地时，对**自建测试文档**
        ///   才退 `WM_IME_CHAR`（契约 §19 写明的另一条路），且证据里写清真正落地的是哪条。
        ///
        /// 任何一条 IME API 拿不到 → `GUEST_STEP_NOT_IMPLEMENTED`，`reason` 里指名缺哪个 API 与实测返回值；
        /// 错误帧只允许 id/ok/code/reason，所以证据全在 reason 文本里，同时打到 stderr。
        /// </summary>
        private static CommandOutcome TypeExtended(StepPlan plan, InputDesktop desktop, TextWriter err)
        {
            bool selfDoc = plan.ReadbackMode == "selfdoc";
            TestDocument document = null;
            IntPtr target = IntPtr.Zero;
            string targetProblem = "";
            try
            {
                if (selfDoc)
                {
                    document = TestDocument.Open(out targetProblem);
                    if (document == null) return TypeNotImplemented(plan, "type(readback=\"selfdoc\")", targetProblem, err);
                    target = document.EditHwnd;
                }
                else
                {
                    target = TextReadback.FocusWindow(out targetProblem);
                }
                bool haveTarget = target != IntPtr.Zero;
                if (plan.Ime && !haveTarget)
                {
                    return TypeNotImplemented(plan, "type(ime=true)",
                        targetProblem + "；IME 组合串要目标窗口的 IME 上下文（imm32!ImmGetContext(hwnd) 必须先有 hwnd）", err);
                }
                string targetClass = haveTarget ? TextReadback.ClassName(target) : "";

                // ---- 1) 投递前的基线：只有要回读时才读（读不到就不假装读到了）
                TextProbe probe = new TextProbe();
                string before = "";
                bool beforeKnown = false;
                if (plan.ReadbackMode.Length > 0 && haveTarget)
                {
                    if (selfDoc)
                    {
                        document.Clear();
                        beforeKnown = true;
                    }
                    else
                    {
                        before = probe.Read(target, TextReadback.MaxReadChars);
                        beforeKnown = before != null;
                        if (!beforeKnown) before = "";
                    }
                }

                // ---- 2) 投递
                int delivered = 0;
                int expected = 0;
                int chunks = 0;
                bool sent = false;
                string delivery = "";
                string imeChannel = "";
                ImeInputReport ime = null;
                int imeMessageChars = 0;
                string deliveryProblem = "";
                // 自建文档的焦点尝试结果（IME 组合串要有被激活的 IME 上下文）
                string imeFocusProblem = "";

                if (plan.Ime)
                {
                    // 组合串要有"被激活的 IME 上下文"：先试着把自建文档设成本线程焦点（失败也照试，不抢前台）。
                    if (selfDoc) document.TryFocus(out imeFocusProblem);
                    ime = ImeInput.Compose(target, plan.Text);
                    bool composed = ime.ContextObtained && ime.CompositionSet && ime.Committed;
                    bool landed = false;
                    if (composed)
                    {
                        imeChannel = "composition";
                        delivery = selfDoc ? "own-document(ime-composition)" : "ime-composition";
                        sent = true;
                        if (plan.ReadbackMode.Length > 0 && haveTarget)
                        {
                            landed = TextMatches(before, probe.Read(target, TextReadback.MaxReadChars), plan.Text);
                        }
                    }

                    // API 没成，或者成了但回读证明没落地：试契约 §19 明写的另一条路 WM_IME_CHAR。
                    // 这条只对**自建测试文档**投窗口消息——不往别人的进程投，而且必须由回读证明落地才算成功。
                    if (!composed || (plan.ReadbackMode.Length > 0 && !landed))
                    {
                        string fallbackNote = "";
                        bool fallbackLanded = false;
                        if (selfDoc && plan.ReadbackMode.Length > 0)
                        {
                            int chars = document.DeliverByMessage(plan.Text, true, out deliveryProblem);
                            if (chars > 0)
                            {
                                fallbackLanded = TextMatches(before, probe.Read(target, TextReadback.MaxReadChars), plan.Text);
                                fallbackNote = "WM_IME_CHAR 投了 " + chars.ToString(CultureInfo.InvariantCulture)
                                    + " 条窗口消息，" + (fallbackLanded ? "回读确认落地" : "回读没有看到文本变化（Unicode EDIT 不处理 WM_IME_CHAR）");
                                if (fallbackLanded)
                                {
                                    imeMessageChars = chars;
                                    delivered = chars;
                                    expected = chars;
                                    imeChannel = "wm_ime_char";
                                    delivery = "own-document(wm_ime_char)";
                                    sent = true;
                                }
                            }
                        }
                        if (!fallbackLanded)
                        {
                            StringBuilder failure = new StringBuilder(620);
                            failure.Append(ime.Detail);
                            if (imeFocusProblem.Length > 0) failure.Append("；").Append(imeFocusProblem);
                            if (fallbackNote.Length > 0) failure.Append("；").Append(fallbackNote);
                            else if (!selfDoc) failure.Append("；WM_IME_CHAR 回退只对自建测试文档做（不往别人的进程投窗口消息），所以这条路上没有第二条路可试");
                            else failure.Append("；自建文档的 WM_IME_CHAR 回退要靠回读确认落地，这一步没要回读（readback 未开），所以不声称成功");
                            if (deliveryProblem.Length > 0) failure.Append("；").Append(deliveryProblem);
                            return TypeNotImplemented(plan, "type(ime=true)", failure.ToString(), err);
                        }
                    }
                }
                else if (selfDoc)
                {
                    delivered = document.DeliverByMessage(plan.Text, false, out deliveryProblem);
                    expected = delivered;
                    sent = delivered > 0;
                    delivery = "own-document(wm_char)";
                }
                else
                {
                    int segmentCount;
                    int failedSegment;
                    int failedChunk;
                    int failedInserted;
                    int win32Error;
                    if (!SendInputText(plan.Text, out delivered, out expected, out chunks, out segmentCount,
                        out failedSegment, out failedChunk, out failedInserted, out win32Error))
                    {
                        return TypeExtendedFailed(plan, failedSegment, segmentCount, failedChunk, failedInserted,
                            delivered, expected, win32Error, err);
                    }
                    sent = delivered > 0;
                    delivery = "sendinput(unicode)";
                }

                // ---- 3) 回读（要了才读；读不到就是 unavailable，不编）
                string textReadback = TextReadback.Unavailable;
                string readbackNote = "";
                int charsRead = -1;
                int charsBefore = beforeKnown ? before.Length : -1;
                string readHash = "";
                bool matches = false;
                if (plan.ReadbackMode.Length > 0)
                {
                    if (haveTarget)
                    {
                        string sample = ReadUntilMatch(target, probe, before, plan.Text, ReadbackBudgetMs, out readbackNote);
                        if (sample != null)
                        {
                            textReadback = probe.Channel;
                            charsRead = sample.Length;
                            readHash = TextReadback.Sha256Hex(sample);
                            matches = TextMatches(before, sample, plan.Text);
                            if (!matches) readbackNote = "回读到了文本，但内容不等于「投递前 + 本次文本」：不假装对上";
                        }
                        else if (readbackNote.Length == 0)
                        {
                            readbackNote = "回读通道在 " + ReadbackBudgetMs.ToString(CultureInfo.InvariantCulture) + " ms 内没有任何回答";
                        }
                    }
                    else
                    {
                        readbackNote = targetProblem;
                    }
                }
                else if (plan.Ime)
                {
                    readbackNote = "这一步没要回读（readback 未开）：imm32 的组合串 API 回了 TRUE，但没有可核的文本，所以 verified=false";
                }

                GuestNative.POINT cursor = new GuestNative.POINT();
                bool cursorKnown = GuestNative.GetCursorPos(out cursor);
                JsonBuf evidence = BeginEvidence(desktop, cursor, cursorKnown, delivered, expected, true);
                evidence.Num("characters", plan.Text.Length);
                evidence.Text("delivery", delivery);
                evidence.Text("textSource", selfDoc ? "own-document" : "focus");
                evidence.Num("targetHwnd", target.ToInt64());
                evidence.Text("targetClass", targetClass);
                evidence.Text("textReadback", textReadback);
                if (textReadback == TextReadback.Unavailable)
                {
                    evidence.Text("textReadbackNote", readbackNote.Length == 0 ? "没有可用的回读通道" : readbackNote);
                }
                else
                {
                    evidence.Num("textCharsBefore", charsBefore);
                    evidence.Num("textCharsRead", charsRead);
                    evidence.Bool("textMatches", matches);
                    evidence.Text("textReadbackHash", readHash);
                    if (readbackNote.Length > 0) evidence.Text("textReadbackNote", readbackNote);
                }
                if (ime != null)
                {
                    JsonBuf imeJson = new JsonBuf();
                    imeJson.Bool("requested", true);
                    imeJson.Bool("context", ime.ContextObtained);
                    imeJson.Bool("compositionSet", ime.CompositionSet);
                    imeJson.Bool("notifyCommit", ime.Committed);
                    imeJson.Text("channel", imeChannel);
                    imeJson.Num("contextHandle", ime.ContextHandle.ToInt64());
                    imeJson.Num("messageChars", imeMessageChars);
                    imeJson.Text("imeName", ime.ImeName);
                    imeJson.Text("detail", ime.Detail);
                    if (selfDoc)
                    {
                        imeJson.Bool("focusObtained", imeFocusProblem.Length == 0);
                        if (imeFocusProblem.Length > 0) imeJson.Text("focusNote", imeFocusProblem);
                    }
                    evidence.Raw("ime", imeJson.End());
                }
                if (deliveryProblem.Length > 0) evidence.Text("deliveryNote", deliveryProblem);
                evidence.Text("typeNote", selfDoc
                    ? "selfdoc 路径：投递目标是本进程自建的 EDIT 测试文档（不是桌面上别的窗口），回读通道与 comparison 都在本进程内完成——它证明回读能对上，不证明 SendInput 落到了别的窗口"
                    : "focus 路径：投递仍是原来的 SendInput 分段投递，回读读的是当前焦点控件（UIA ValuePattern 优先，退 WM_GETTEXT）");

                return TypeReply(plan, evidence, sent, matches, err);
            }
            finally
            {
                if (document != null) document.Dispose();
            }
        }

        /// <summary>新路径用的 SendInput 投递：与默认 type 同一分段（≤512 字符）/分块（64 事件）口径，失败即整步失败。</summary>
        private static bool SendInputText(string text, out int inserted, out int expected, out int chunks, out int segmentCount,
            out int failedSegment, out int failedChunkSize, out int failedInserted, out int win32Error)
        {
            inserted = 0;
            expected = 0;
            chunks = 0;
            failedSegment = 0;
            failedChunkSize = 0;
            failedInserted = 0;
            win32Error = 0;
            List<string> segments = SplitTypeSegments(text);
            segmentCount = segments.Count;
            List<GuestNative.INPUT>[] segmentEvents = new List<GuestNative.INPUT>[segments.Count];
            for (int s = 0; s < segments.Count; s++)
            {
                segmentEvents[s] = TypeEvents(segments[s]);
                expected += segmentEvents[s].Count;
            }
            for (int s = 0; s < segmentEvents.Length; s++)
            {
                List<GuestNative.INPUT> events = segmentEvents[s];
                int offset = 0;
                while (offset < events.Count)
                {
                    int size = Math.Min(TypeChunkEvents, events.Count - offset);
                    GuestNative.INPUT[] chunk = new GuestNative.INPUT[size];
                    events.CopyTo(offset, chunk, 0, size);
                    int sent = InputLedger.Send(chunk, out win32Error);
                    inserted += sent;
                    chunks += 1;
                    if (sent != size)
                    {
                        failedSegment = s + 1;
                        failedChunkSize = size;
                        failedInserted = sent;
                        return false;
                    }
                    offset += size;
                }
            }
            return true;
        }

        /// <summary>新路径的分段失败：整步失败、指名第几段，并把"回读还没做（因为它根本没投完）"写清楚。</summary>
        private static CommandOutcome TypeExtendedFailed(StepPlan plan, int segment, int segments, int chunkSize, int chunkInserted,
            int insertedTotal, int expected, int win32Error, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            outcome.Code = "GUEST_STEP_INPUT_REFUSED";
            StringBuilder reason = new StringBuilder(460);
            reason.Append("type 在第 ").Append(segment.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(segments.ToString(CultureInfo.InvariantCulture)).Append(" 段失败（该块只投出 ")
                .Append(chunkInserted.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(chunkSize.ToString(CultureInfo.InvariantCulture)).Append(" 个事件");
            if (win32Error == 0) reason.Append("，GetLastWin32Error 没给错误码）");
            else reason.Append("，Win32=").Append(win32Error.ToString(CultureInfo.InvariantCulture)).Append('）');
            reason.Append("；整步失败：不重试、不续投，后面的段一个事件都没投（本次共投出 ")
                .Append(insertedTotal.ToString(CultureInfo.InvariantCulture)).Append('/')
                .Append(expected.ToString(CultureInfo.InvariantCulture)).Append(" 个事件，前面的字符可能已经进去了）");
            reason.Append("；投递没投完，所以这次没有做回读（readback 未执行，verified=false）");
            if (Program.ForceInputFailAt > 0)
            {
                reason.Append("；本次由 --force-input-fail-at=").Append(Program.ForceInputFailAt.ToString(CultureInfo.InvariantCulture))
                    .Append(" 开关强制返回 0（契约测试用的显式开关）");
            }
            if (InputLedger.Simulating) reason.Append("；本次输入由 --simulate-input-accepted 模拟接受（没有真调 SendInput）");
            outcome.Reason = reason.ToString();
            err.WriteLine("step type 被拒：" + outcome.Reason);
            return outcome;
        }

        /// <summary>新路径的 NOT_IMPLEMENTED：reason 里必须能看出缺哪个 API、拿到的返回值是什么。</summary>
        private static CommandOutcome TypeNotImplemented(StepPlan plan, string what, string detail, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            outcome.Code = "GUEST_STEP_NOT_IMPLEMENTED";
            outcome.Reason = what + " 这一轮做不到：" + detail
                + "；因此没有投任何事件、也没有回读（不假装成功；证据是这条 reason 本身）";
            err.WriteLine("step type 被拒：" + outcome.Reason);
            return outcome;
        }

        /// <summary>新路径的 reply：sent 说的是"投递通道接受了"，verified 只来自回读比对（对不上就是 false）。</summary>
        private static CommandOutcome TypeReply(StepPlan plan, JsonBuf evidence, bool sent, bool verified, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            JsonBuf result = new JsonBuf();
            result.Text("performed", plan.Action);
            result.Bool("sent", sent);
            result.Bool("verified", verified);
            result.Raw("evidence", evidence.End());
            result.Text("at", Program.NowText());
            outcome.Result = result.End();
            err.WriteLine("step type 回执（readback=" + (plan.ReadbackMode.Length == 0 ? "(未开)" : plan.ReadbackMode)
                + (plan.Ime ? " ime=true" : "") + "）：sent=" + (sent ? "true" : "false")
                + " verified=" + (verified ? "true" : "false"));
            return outcome;
        }

        /// <summary>
        /// 有界回读：每 20 ms 读一次，直到"投递之后 == 投递前 + 这段文本"或预算用完。
        /// 返回**最后读到的文本**（一次都没读到 → null），channel/note 用最后那次的结果。
        /// </summary>
        private static string ReadUntilMatch(IntPtr hwnd, TextProbe probe, string before, string typed, int budgetMs, out string note)
        {
            note = "";
            string last = null;
            Stopwatch clock = Stopwatch.StartNew();
            while (true)
            {
                string sample = probe.Read(hwnd, TextReadback.MaxReadChars);
                if (sample != null)
                {
                    last = sample;
                    if (TextMatches(before, sample, typed))
                    {
                        note = probe.Note;
                        return sample;
                    }
                }
                if (clock.ElapsedMilliseconds >= budgetMs) break;
                Thread.Sleep(20);
            }
            note = probe.Note;
            return last;
        }

        /// <summary>
        /// 比对口径：把两边都规整（\r\n 与孤立的 \r 都当 \n），再要求
        /// `回读到的 == 投递前的基线 + 本次文本`。不做前缀/后缀之类的宽松匹配——那是自欺。
        /// after 为 null（没读到手）→ false。
        /// </summary>
        private static bool TextMatches(string before, string after, string typed)
        {
            if (after == null) return false;
            string expected = TextReadback.Normalize((before == null ? "" : before) + typed);
            return TextReadback.Normalize(after) == expected;
        }
    }

    /// <summary>
    /// 契约 r4 §19.1：文本回读。两条**真**通道，都不读别人的内存：
    ///   1. UIA：`AutomationElement.FromHandle(hwnd)` → `ValuePattern.Current.Value`
    ///      （.NET Framework 自带的托管客户端 UIAutomationClient.dll，不是手写 COM 虚表）；
    ///   2. `WM_GETTEXT`：`SendMessageTimeout(SMTO_ABORTIFHUNG|SMTO_BLOCK)`，跨进程也能读（`GetWindowText`
    ///      跨进程只给窗口标题，所以不用它）。
    /// 读不到就如实 `unavailable` 并写原因；读到了但内容对不上就是 `verified:false`——两种都不假装。
    /// </summary>
    internal static class TextReadback
    {
        public const string Unavailable = "unavailable";
        public const int MaxReadChars = 8192;
        /// <summary>跨进程读的超时：卡住的窗口不能把这一步拖死（SMTO_ABORTIFHUNG 也会兜底）。</summary>
        private const uint ReadTimeoutMs = 1200;

        /// <summary>当前焦点控件：先问前台线程的 GUITHREADINFO，再退本线程 GetFocus。</summary>
        public static IntPtr FocusWindow(out string note)
        {
            note = "";
            GuestNative.GUITHREADINFO info = new GuestNative.GUITHREADINFO();
            info.cbSize = Marshal.SizeOf(typeof(GuestNative.GUITHREADINFO));
            try
            {
                if (GuestNative.GetGUIThreadInfo(0, ref info) && info.hwndFocus != IntPtr.Zero) return info.hwndFocus;
            }
            catch (Exception error)
            {
                note = "GetGUIThreadInfo 抛 " + error.GetType().Name + ": " + error.Message;
            }
            IntPtr focus = GuestNative.GetFocus();
            if (focus != IntPtr.Zero) return focus;
            note = (note.Length == 0 ? "" : note + "；")
                + "GetGUIThreadInfo(0).hwndFocus 与 GetFocus() 都没有焦点窗口（前台线程没有焦点队列），所以没有可回读的控件";
            return IntPtr.Zero;
        }

        public static string ClassName(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return "";
            try
            {
                StringBuilder name = new StringBuilder(256);
                int chars = GuestNative.GetClassName(hwnd, name, 256);
                return chars > 0 ? name.ToString() : "";
            }
            catch (Exception)
            {
                return "";
            }
        }

        /// <summary>UIA 的 ValuePattern。不支持该模式的控件（按钮、纯绘制面板）在这里就是"读不到"，不是"读到了空"。</summary>
        public static bool TryUiaValue(IntPtr hwnd, out string text, out string problem)
        {
            text = null;
            problem = "";
            try
            {
                AutomationElement element = AutomationElement.FromHandle(hwnd);
                if (element == null)
                {
                    problem = "AutomationElement.FromHandle 返回 null";
                    return false;
                }
                object pattern = element.GetCurrentPattern(ValuePattern.Pattern);
                ValuePattern valuePattern = pattern as ValuePattern;
                if (valuePattern == null)
                {
                    problem = "该元素不支持 UIA 的 ValuePattern（UIA 连得上，但没有可读的文本值）";
                    return false;
                }
                text = valuePattern.Current.Value;
                return true;
            }
            catch (Exception error)
            {
                problem = "UIA 抛 " + error.GetType().Name + ": " + error.Message;
                return false;
            }
        }

        /// <summary>WM_GETTEXT：缓冲区自己分配（SendMessageTimeout 的 lParam 是裸指针），返回真读到的字符数。</summary>
        public static bool TryWindowText(IntPtr hwnd, int maxChars, out string text, out string problem)
        {
            text = null;
            problem = "";
            if (hwnd == IntPtr.Zero)
            {
                problem = "hwnd=0";
                return false;
            }
            IntPtr buffer = Marshal.AllocHGlobal((maxChars + 1) * 2);
            try
            {
                for (int i = 0; i <= maxChars; i++) Marshal.WriteInt16(buffer, i * 2, 0);
                IntPtr ignored;
                IntPtr answered = GuestNative.SendMessageTimeout(hwnd, GuestNative.WM_GETTEXT,
                    new IntPtr(maxChars + 1), buffer, GuestNative.SMTO_ABORTIFHUNG | GuestNative.SMTO_BLOCK,
                    ReadTimeoutMs, out ignored);
                if (answered == IntPtr.Zero)
                {
                    problem = "SendMessageTimeout(WM_GETTEXT) 没有回答（Win32="
                        + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + "）：窗口卡住/已销毁/跨进程被拒";
                    return false;
                }
                int chars = (int)ignored.ToInt64();
                if (chars < 0) chars = 0;
                if (chars > maxChars) chars = maxChars;
                text = Marshal.PtrToStringUni(buffer, chars);
                if (text == null) text = "";
                return true;
            }
            catch (Exception error)
            {
                problem = "WM_GETTEXT 抛 " + error.GetType().Name + ": " + error.Message;
                return false;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        /// <summary>比对前的规整：\r\n 与孤立的 \r 都当 \n（EDIT 控件存的是 \r\n，投出去的是 \r 或 \n）。</summary>
        public static string Normalize(string text)
        {
            if (text == null) return "";
            StringBuilder builder = new StringBuilder(text.Length);
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\n') continue;
                    builder.Append('\n');
                    continue;
                }
                builder.Append(c);
            }
            return builder.ToString();
        }

        /// <summary>回读文本的 sha256（UTF-16LE 码元）：让调用方能自己核对"读到的是不是这段"，不必把内容回传。</summary>
        public static string Sha256Hex(string text)
        {
            byte[] bytes = Encoding.Unicode.GetBytes(text == null ? "" : text);
            using (SHA256 hasher = SHA256.Create())
            {
                byte[] digest = hasher.ComputeHash(bytes);
                StringBuilder hex = new StringBuilder(64);
                for (int i = 0; i < digest.Length; i++) hex.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                return hex.ToString();
            }
        }
    }

    /// <summary>
    /// 一次 step 里的回读通道选择：先试 UIA（跨进程、可能慢），不行就退 WM_GETTEXT，并把这个判断缓存下来——
    /// 回读是有界轮询（20 ms 一次），不能每轮都付一次 UIA 的代价。
    /// </summary>
    internal sealed class TextProbe
    {
        private string _channel = "";
        private string _note = "";

        /// <summary>已经用上的通道；一次都没成功就是 unavailable。</summary>
        public string Channel { get { return _channel.Length == 0 ? TextReadback.Unavailable : _channel; } }

        /// <summary>最后一次读不成的原因 / 用上哪条通道。</summary>
        public string Note { get { return _note; } }

        /// <summary>读一次。读不到返回 null（调用方据此说 unavailable，而不是"读到空串"）。</summary>
        public string Read(IntPtr hwnd, int maxChars)
        {
            string text;
            string problem;
            if (_channel.Length == 0 || _channel == "uia")
            {
                if (TextReadback.TryUiaValue(hwnd, out text, out problem))
                {
                    _channel = "uia";
                    _note = "UIA ValuePattern（AutomationElement.FromHandle → ValuePattern.Current.Value）";
                    return text;
                }
                if (_channel == "uia")
                {
                    _note = "UIA 这一次读不到：" + problem;
                    return null;
                }
                _note = "UIA 不可用：" + problem;
                _channel = "wm_gettext";
            }
            if (_channel == "wm_gettext")
            {
                if (TextReadback.TryWindowText(hwnd, maxChars, out text, out problem))
                {
                    _note = "WM_GETTEXT（SendMessageTimeout）" + (_note.Length == 0 ? "" : "；" + _note);
                    return text;
                }
                _note = (_note.Length == 0 ? "" : _note + "；") + "WM_GETTEXT 也读不到：" + problem;
                _channel = TextReadback.Unavailable;
            }
            return null;
        }
    }

    /// <summary>
    /// 契约 r4 §19.1 允许的"本进程自己创建的测试文档"：一个真 Win32 窗口挂一个真 EDIT 子控件。
    /// 它**不显示**（框架窗口没有 WS_VISIBLE，也不调用 ShowWindow），不抢前台、不改别人的窗口；
    /// 内容由本进程自己的 WM_CHAR/WM_IME_CHAR 消息决定，读回来的是控件真存的文本。
    /// 边界写在证据里：这条只证明回读通道可用，不证明 SendInput 落到了别的窗口。
    /// </summary>
    internal sealed class TestDocument : IDisposable
    {
        private const string WindowClass = "DshGuestAgentTestDocument";
        private const int ClassAlreadyExists = 1410;

        /// <summary>WndProc 的托管委托必须留静态引用，否则回调被 GC 回收后窗口过程就成了野指针。</summary>
        private static GuestNative.WndProcDelegate _proc;
        private static bool _classRegistered;

        private IntPtr _frame = IntPtr.Zero;
        private IntPtr _edit = IntPtr.Zero;

        public IntPtr EditHwnd { get { return _edit; } }

        public static TestDocument Open(out string problem)
        {
            problem = "";
            if (!EnsureClass(out problem)) return null;
            IntPtr instance = GuestNative.GetModuleHandle(null);
            IntPtr frame = GuestNative.CreateWindowEx(0, WindowClass, "dsh guest-agent test document",
                GuestNative.WS_POPUP, 0, 0, 480, 200, IntPtr.Zero, IntPtr.Zero, instance, IntPtr.Zero);
            if (frame == IntPtr.Zero)
            {
                problem = "CreateWindowEx(自建文档框架窗口) 失败 Win32=" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
                return null;
            }
            IntPtr edit = GuestNative.CreateWindowEx(0, "EDIT", "",
                GuestNative.WS_CHILD | GuestNative.WS_VISIBLE | GuestNative.ES_MULTILINE | GuestNative.ES_AUTOVSCROLL,
                0, 0, 460, 180, frame, IntPtr.Zero, instance, IntPtr.Zero);
            if (edit == IntPtr.Zero)
            {
                problem = "CreateWindowEx(EDIT 子控件) 失败 Win32=" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
                GuestNative.DestroyWindow(frame);
                return null;
            }
            TestDocument document = new TestDocument();
            document._frame = frame;
            document._edit = edit;
            return document;
        }

        private static bool EnsureClass(out string problem)
        {
            problem = "";
            if (_classRegistered) return true;
            _proc = new GuestNative.WndProcDelegate(DocumentWndProc);
            GuestNative.WNDCLASSEX windowClass = new GuestNative.WNDCLASSEX();
            windowClass.cbSize = Marshal.SizeOf(typeof(GuestNative.WNDCLASSEX));
            windowClass.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_proc);
            windowClass.hInstance = GuestNative.GetModuleHandle(null);
            windowClass.lpszClassName = WindowClass;
            ushort atom = GuestNative.RegisterClassEx(ref windowClass);
            if (atom == 0)
            {
                int error = Marshal.GetLastWin32Error();
                if (error != ClassAlreadyExists)
                {
                    problem = "RegisterClassEx(\"" + WindowClass + "\") 失败 Win32=" + error.ToString(CultureInfo.InvariantCulture);
                    return false;
                }
            }
            _classRegistered = true;
            return true;
        }

        private static IntPtr DocumentWndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            return GuestNative.DefWindowProc(hWnd, msg, wParam, lParam);
        }

        public void Clear()
        {
            if (_edit == IntPtr.Zero) return;
            GuestNative.SendMessage(_edit, GuestNative.WM_SETTEXT, IntPtr.Zero, IntPtr.Zero);
        }

        /// <summary>
        /// 往自建 EDIT 里投一条文本：WM_CHAR（普通路径）或 WM_IME_CHAR（IME 组合串没落地时的回退）。
        /// \r\n 只投一次回车（与默认 type 的 TypeEvents 同口径）；返回投出的消息条数。
        /// </summary>
        public int DeliverByMessage(string text, bool imeChar, out string problem)
        {
            problem = "";
            if (_edit == IntPtr.Zero)
            {
                problem = "自建测试文档已经销毁";
                return 0;
            }
            uint message = imeChar ? GuestNative.WM_IME_CHAR : GuestNative.WM_CHAR;
            int delivered = 0;
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\n') continue;
                    SendChar(message, '\r');
                    delivered += 1;
                    continue;
                }
                if (c == '\n')
                {
                    SendChar(message, '\r');
                    delivered += 1;
                    continue;
                }
                if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    // 代理对按两个 UTF-16 码元分别投（EDIT 自己会把它们拼回去；拼不回去回读会露出来）
                    SendChar(message, c);
                    SendChar(message, text[i + 1]);
                    delivered += 2;
                    i += 1;
                    continue;
                }
                SendChar(message, c);
                delivered += 1;
            }
            if (delivered == 0) problem = "自建测试文档一条消息都没接受（delivered=0）";
            return delivered;
        }

        private void SendChar(uint message, char c)
        {
            GuestNative.SendMessage(_edit, message, new IntPtr(c), new IntPtr(1));
        }

        /// <summary>把自建文档设成本线程的焦点（IME 组合串要有焦点窗口）。拿不到就如实说，不硬抢前台。</summary>
        public bool TryFocus(out string problem)
        {
            problem = "";
            GuestNative.SetFocus(_edit);
            if (GuestNative.GetFocus() == _edit) return true;
            problem = "SetFocus(自建 EDIT) 之后 GetFocus() 不是它（当前="
                + GuestNative.GetFocus().ToInt64().ToString(CultureInfo.InvariantCulture)
                + "）：本线程的输入队列没挂在前台队列上，自建窗口拿不到焦点（本程序不调用 SetForegroundWindow 抢前台）";
            return false;
        }

        public void Dispose()
        {
            if (_edit != IntPtr.Zero)
            {
                GuestNative.DestroyWindow(_edit);
                _edit = IntPtr.Zero;
            }
            if (_frame != IntPtr.Zero)
            {
                GuestNative.DestroyWindow(_frame);
                _frame = IntPtr.Zero;
            }
        }
    }

    /// <summary>契约 r4 §19.2 的一次 IME 组合串尝试：每个 API 成没成、拿到什么，全在字段里（没有一项靠猜）。</summary>
    internal sealed class ImeInputReport
    {
        public bool ContextObtained;
        public bool CompositionSet;
        public bool Committed;
        public IntPtr ContextHandle = IntPtr.Zero;
        public string ImeName = "";
        public string Detail = "";
    }

    /// <summary>
    /// 契约 r4 §19.2：IME / 组合输入。走 imm32 的正路
    /// `ImmGetContext` → `ImmSetCompositionString(SCS_SETSTR)` → `ImmNotifyIME(NI_COMPOSITIONSTR, CPS_COMPLETE)`；
    /// 任何一步拿不到就带着**具体 API 名与实测返回值**回去，绝不因为"函数返回 TRUE"就宣布文本到位
    /// （TSF 型 IME 会让这三个 API 全回 TRUE 却不改文本——那正是要靠回读才看得见的事）。
    /// </summary>
    internal static class ImeInput
    {
        public static string ImeNameOf(IntPtr hwnd)
        {
            try
            {
                uint threadId = GuestNative.GetWindowThreadProcessId(hwnd, IntPtr.Zero);
                IntPtr layout = GuestNative.GetKeyboardLayout(threadId);
                StringBuilder description = new StringBuilder(128);
                uint chars = GuestNative.ImmGetDescription(layout, description, 128);
                if (chars == 0) return "";
                return description.ToString();
            }
            catch (Exception)
            {
                return "";
            }
        }

        public static ImeInputReport Compose(IntPtr hwnd, string text)
        {
            ImeInputReport report = new ImeInputReport();
            report.ImeName = ImeNameOf(hwnd);
            IntPtr context = GuestNative.ImmGetContext(hwnd);
            report.ContextHandle = context;
            if (context == IntPtr.Zero)
            {
                report.Detail = "imm32!ImmGetContext(hwnd=" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture)
                    + ") 返回 NULL：这个窗口没有 IME 上下文（本会话没有装 IME / 该窗口类不挂 IMM32 上下文）";
                return report;
            }
            report.ContextObtained = true;
            try
            {
                bool set = GuestNative.ImmSetCompositionString(context, GuestNative.SCS_SETSTR, text, text.Length * 2, null, 0);
                if (!set)
                {
                    report.Detail = "imm32!ImmSetCompositionString(SCS_SETSTR, "
                        + text.Length.ToString(CultureInfo.InvariantCulture) + " 个字符) 返回 FALSE（GetLastWin32Error="
                        + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture)
                        + "；IMM32 的权威错误码在 ImmGetLastError，这里只作参考）";
                    return report;
                }
                report.CompositionSet = true;
                bool committed = GuestNative.ImmNotifyIME(context, GuestNative.NI_COMPOSITIONSTR, GuestNative.CPS_COMPLETE, 0);
                if (!committed)
                {
                    report.Detail = "imm32!ImmNotifyIME(NI_COMPOSITIONSTR, CPS_COMPLETE) 返回 FALSE（GetLastWin32Error="
                        + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + "）：组合串提交不出去";
                    return report;
                }
                report.Committed = true;
                report.Detail = "imm32!ImmGetContext / ImmSetCompositionString(SCS_SETSTR) / ImmNotifyIME(NI_COMPOSITIONSTR, CPS_COMPLETE) 三个 API 都回了真值"
                    + (report.ImeName.Length > 0 ? "（IME=\"" + report.ImeName + "\"）" : "");
                return report;
            }
            finally
            {
                GuestNative.ImmReleaseContext(hwnd, context);
            }
        }
    }

    /// <summary>
    /// 契约 r4 §19.3：capture 的来源。本执行体只有 GDI 一条**真实现**，所以这里不假装 WGC：
    /// `WgcCompiled` 是编译期事实（false）；`WgcUnavailableReason()` 会去真查这台机器上
    /// WinRT 投影与 D3D11 入口在不在，把"机器有什么"和"本执行体接没接上"分开说清楚。
    /// </summary>
    internal static class CaptureSources
    {
        public const string Gdi = "gdi";
        public const string Wgc = "wgc";

        /// <summary>本执行体有没有编入 WGC 捕获管线：false = 没有（缺 WinRT 投影与 D3D11 帧池那条链）。</summary>
        public const bool WgcCompiled = false;

        public static bool IsKnown(string source)
        {
            return source == Gdi || source == Wgc;
        }

        public static string WgcUnavailableReason()
        {
            StringBuilder reason = new StringBuilder(560);
            reason.Append("本执行体没有编入 WGC 捕获管线（WgcCompiled=false）：");
            string projectionProblem;
            if (WgcProjectionResolvable(out projectionProblem)) reason.Append("这台机器上 Windows.Graphics.Capture 的 WinRT 投影解析得到，但");
            else reason.Append(projectionProblem).Append("；");
            string d3dProblem;
            if (D3d11Present(out d3dProblem)) reason.Append("d3d11.dll 的 D3D11CreateDevice / CreateDirect3D11DeviceFromDXGIDevice 也在，但");
            else reason.Append(d3dProblem).Append("；");
            reason.Append("Direct3D11CaptureFramePool（建帧池 → 取 Direct3D11CaptureFrame → 把 D3D11 纹理拷进 staging 再读回 CPU）这条链没有一行代码");
            reason.Append("；宿主侧 worker 的 WGC 走 Windows.winmd 投影，来宾执行体是 net48 + C# 5 两条构建链，引用集里没有它");
            return reason.ToString();
        }

        private static bool WgcProjectionResolvable(out string problem)
        {
            problem = "";
            try
            {
                Type type = Type.GetType("Windows.Graphics.Capture.GraphicsCaptureItem, Windows, ContentType=WindowsRuntime");
                if (type != null) return true;
                problem = "Windows.Graphics.Capture 的 WinRT 投影解析不到（Type.GetType(\"Windows.Graphics.Capture.GraphicsCaptureItem, Windows, ContentType=WindowsRuntime\") 返回 null）";
                return false;
            }
            catch (Exception error)
            {
                problem = "解析 Windows.Graphics.Capture 投影时抛 " + error.GetType().Name + ": " + error.Message;
                return false;
            }
        }

        private static bool D3d11Present(out string problem)
        {
            problem = "";
            IntPtr module = GuestNative.LoadLibrary("d3d11.dll");
            if (module == IntPtr.Zero)
            {
                problem = "LoadLibrary(\"d3d11.dll\") 失败（Win32=" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + "）";
                return false;
            }
            try
            {
                bool device = GuestNative.GetProcAddress(module, "D3D11CreateDevice") != IntPtr.Zero;
                bool interop = GuestNative.GetProcAddress(module, "CreateDirect3D11DeviceFromDXGIDevice") != IntPtr.Zero;
                if (device && interop) return true;
                problem = "d3d11.dll 里缺入口（D3D11CreateDevice=" + (device ? "有" : "没有")
                    + "、CreateDirect3D11DeviceFromDXGIDevice=" + (interop ? "有" : "没有") + "）";
                return false;
            }
            finally
            {
                GuestNative.FreeLibrary(module);
            }
        }
    }

    /// <summary>GDI 抓本地桌面 + png/jpeg 编码。抓的是本进程所在桌面的屏幕 DC（GetDC(NULL)）。</summary>
    internal static class ScreenCapture
    {
        private const int SrcCopy = 0x00CC0020;
        /// <summary>CAPTUREBLT 让分层窗口（tooltip、半透明面板）也进画面；少了它这些区域是洞。</summary>
        private const int CaptureBlt = 0x40000000;

        private static readonly int[] QualityLadder = new int[] { 85, 70, 55, 40, 25, 10 };

        public static Bitmap Grab(int x, int y, int width, int height, out string problem)
        {
            problem = "";
            if (width <= 0 || height <= 0)
            {
                problem = "虚拟屏幕尺寸不可用（" + width.ToString(CultureInfo.InvariantCulture) + "x"
                    + height.ToString(CultureInfo.InvariantCulture) + "）：这个会话没有可抓的屏幕";
                return null;
            }
            Bitmap bitmap = null;
            Graphics graphics = null;
            IntPtr source = IntPtr.Zero;
            IntPtr destination = IntPtr.Zero;
            bool success = false;
            try
            {
                bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
                graphics = Graphics.FromImage(bitmap);
                destination = graphics.GetHdc();
                source = GuestNative.GetDC(IntPtr.Zero);
                if (source == IntPtr.Zero)
                {
                    problem = "GetDC(NULL) 返回 0：这个会话没有屏幕 DC（非交互会话/服务会话抓不到桌面）";
                }
                else if (!GuestNative.BitBlt(destination, 0, 0, width, height, source, x, y, SrcCopy | CaptureBlt))
                {
                    problem = "BitBlt 失败（Win32=" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + "）";
                }
                else
                {
                    success = true;
                }
            }
            catch (Exception error)
            {
                problem = "编码抛错 " + error.GetType().Name + ": " + error.Message;
            }
            finally
            {
                if (source != IntPtr.Zero) GuestNative.ReleaseDC(IntPtr.Zero, source);
                if (graphics != null)
                {
                    if (destination != IntPtr.Zero) graphics.ReleaseHdc(destination);
                    graphics.Dispose();
                }
                if (!success && bitmap != null)
                {
                    bitmap.Dispose();
                    bitmap = null;
                }
            }
            return success ? bitmap : null;
        }

        public static byte[] Encode(Bitmap bitmap, string format, int quality, out string problem)
        {
            problem = "";
            try
            {
                if (format == "png")
                {
                    // png 是无损的：quality 对它没有意义，这里也不假装有效。
                    using (MemoryStream stream = new MemoryStream())
                    {
                        bitmap.Save(stream, ImageFormat.Png);
                        return stream.ToArray();
                    }
                }
                ImageCodecInfo codec = JpegCodec();
                if (codec == null)
                {
                    problem = "系统里找不到 image/jpeg 编码器";
                    return null;
                }
                using (EncoderParameters parameters = new EncoderParameters(1))
                using (MemoryStream stream = new MemoryStream())
                {
                    parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                    bitmap.Save(stream, codec, parameters);
                    return stream.ToArray();
                }
            }
            catch (Exception error)
            {
                problem = "编码抛错 " + error.GetType().Name + ": " + error.Message;
                return null;
            }
        }

        private static ImageCodecInfo JpegCodec()
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].MimeType == "image/jpeg") return codecs[i];
            }
            return null;
        }

        /// <summary>
        /// 超上限时给一个**有据可依**的建议质量：拿同一张位图从高到低真的编一遍，取第一档装得下的；
        /// 一档都装不下就回落最低档并如实报它有多少字节。只算建议，不改这次要回的那张图。
        /// </summary>
        public static int SuggestJpegQuality(Bitmap bitmap, long capBytes, out long bytesAtSuggestion)
        {
            bytesAtSuggestion = 0;
            int fallbackQuality = 0;
            long fallbackBytes = 0;
            for (int i = 0; i < QualityLadder.Length; i++)
            {
                int quality = QualityLadder[i];
                string problem;
                byte[] probe = Encode(bitmap, "jpeg", quality, out problem);
                if (probe == null) continue;
                fallbackQuality = quality;
                fallbackBytes = probe.Length;
                if (probe.Length <= capBytes)
                {
                    bytesAtSuggestion = probe.Length;
                    return quality;
                }
            }
            bytesAtSuggestion = fallbackBytes;
            return fallbackQuality;
        }
    }

    /// <summary>
    /// 契约 r2 第 9 节：capture。
    /// 超 maxBytes 或超"一行帧上限"就回 GUEST_CAPTURE_TOO_LARGE + suggestedQuality：**不**截断、**不**静默降质、
    /// **不**偷换格式。capturedAt / staleAfterMs 是"这帧还算不算新鲜"的唯一依据。
    /// </summary>
    internal static class CaptureCommand
    {
        public const int DefaultQuality = 75;
        public const long DefaultMaxBytes = 512L * 1024L;
        public const int StaleAfterMs = 1500;
        /// <summary>一行帧的上限：宿主 guest-protocol 的行上限是 1 MiB 个 UTF-16 码元，这里留几百字符余量。</summary>
        public const int MaxLineChars = 1000000;
        private const int LineGuard = 400;

        public static CommandOutcome Run(Dictionary<string, object> frame, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            object rawParams;
            Dictionary<string, object> parameters = null;
            if (frame.TryGetValue("params", out rawParams))
            {
                parameters = rawParams as Dictionary<string, object>;
                if (parameters == null)
                {
                    outcome.Code = "GUEST_CAPTURE_FAILED";
                    outcome.Reason = "capture.params 必须是对象（收到 " + JsonParams.Describe(rawParams) + "）";
                    return outcome;
                }
            }

            string format = "jpeg";
            int quality = DefaultQuality;
            long maxBytes = DefaultMaxBytes;
            // 契约 r4 §19.3：null = 调用方没点名来源 → 走老路径，回执逐字节不变（不带 source* 字段）。
            string sourceRequested = null;
            string problem;

            if (parameters != null)
            {
                object rawFormat;
                if (parameters.TryGetValue("format", out rawFormat) && rawFormat != null)
                {
                    string requested = rawFormat as string;
                    if (requested == null)
                    {
                        outcome.Code = "GUEST_CAPTURE_FAILED";
                        outcome.Reason = "capture.params.format 必须是字符串（png 或 jpeg，收到 " + JsonParams.Describe(rawFormat) + "）";
                        return outcome;
                    }
                    string lower = requested.Trim().ToLowerInvariant();
                    if (lower == "jpg") lower = "jpeg";
                    if (lower != "png" && lower != "jpeg")
                    {
                        outcome.Code = "GUEST_CAPTURE_FAILED";
                        outcome.Reason = "capture.params.format 只能是 png 或 jpeg（收到 " + JsonText.Quote(requested) + "）";
                        return outcome;
                    }
                    format = lower;
                }
                long value;
                if (JsonParams.Has(parameters, "quality"))
                {
                    if (!JsonParams.TryNumber(parameters, "quality", true, 1, 100, out value, out problem))
                    {
                        outcome.Code = "GUEST_CAPTURE_FAILED";
                        outcome.Reason = problem;
                        return outcome;
                    }
                    quality = (int)value;
                }
                if (JsonParams.Has(parameters, "maxBytes"))
                {
                    if (!JsonParams.TryNumber(parameters, "maxBytes", true, 1, 64L * 1024L * 1024L, out value, out problem))
                    {
                        outcome.Code = "GUEST_CAPTURE_FAILED";
                        outcome.Reason = problem;
                        return outcome;
                    }
                    maxBytes = value;
                }
                object rawSource;
                if (parameters.TryGetValue("source", out rawSource) && rawSource != null)
                {
                    string requested = rawSource as string;
                    if (requested == null)
                    {
                        outcome.Code = "GUEST_CAPTURE_FAILED";
                        outcome.Reason = "capture.params.source 必须是字符串（gdi 或 wgc，收到 " + JsonParams.Describe(rawSource) + "）";
                        return outcome;
                    }
                    string lowerSource = requested.Trim().ToLowerInvariant();
                    if (!CaptureSources.IsKnown(lowerSource))
                    {
                        outcome.Code = "GUEST_CAPTURE_FAILED";
                        outcome.Reason = "capture.params.source 只能是 gdi 或 wgc（收到 " + JsonText.Quote(requested) + "）";
                        return outcome;
                    }
                    sourceRequested = lowerSource;
                }
            }

            int originX = GuestNative.VirtualScreenX();
            int originY = GuestNative.VirtualScreenY();
            int width = GuestNative.VirtualScreenWidth();
            int height = GuestNative.VirtualScreenHeight();

            Stopwatch clock = Stopwatch.StartNew();
            Bitmap bitmap = null;
            try
            {
                bitmap = ScreenCapture.Grab(originX, originY, width, height, out problem);
                if (bitmap == null)
                {
                    outcome.Code = "GUEST_CAPTURE_FAILED";
                    outcome.Reason = problem;
                    err.WriteLine("capture 失败：" + problem);
                    return outcome;
                }
                DateTime capturedAtClock = DateTime.UtcNow;
                byte[] data = ScreenCapture.Encode(bitmap, format, quality, out problem);
                if (data == null)
                {
                    outcome.Code = "GUEST_CAPTURE_FAILED";
                    outcome.Reason = problem;
                    err.WriteLine("capture 编码失败：" + problem);
                    return outcome;
                }
                clock.Stop();

                long bytes = data.Length;
                int base64Chars = ((data.Length + 2) / 3) * 4;
                if (bytes > maxBytes || base64Chars + LineGuard > MaxLineChars)
                {
                    return TooLarge(bitmap, format, maxBytes, bytes, base64Chars, width, height, err);
                }

                string sha256 = Sha256Hex(data);
                JsonBuf result = new JsonBuf();
                result.Text("format", format);
                result.Num("width", width);
                result.Num("height", height);
                result.Num("bytes", bytes);
                result.Text("sha256", sha256);
                result.Text("dataBase64", Convert.ToBase64String(data));
                result.Text("capturedAt", capturedAtClock.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
                result.Num("staleAfterMs", StaleAfterMs);
                result.Raw("quality", format == "jpeg" ? quality.ToString(CultureInfo.InvariantCulture) : "null");
                result.Text("backend", "gdi");
                result.Num("maxBytes", maxBytes);
                JsonBuf screen = new JsonBuf();
                screen.Num("x", originX);
                screen.Num("y", originY);
                screen.Num("width", width);
                screen.Num("height", height);
                result.Raw("virtualScreen", screen.End());
                result.Num("captureMs", clock.ElapsedMilliseconds);
                string sourceText = "";
                if (sourceRequested != null)
                {
                    // 真正产出这一帧的来源：本执行体只有 GDI 一条真实现，所以永远是 gdi——并且明着写出来。
                    string sourceUsed = CaptureSources.Gdi;
                    bool fallback = sourceRequested != sourceUsed;
                    result.Text("sourceRequested", sourceRequested);
                    result.Text("sourceUsed", sourceUsed);
                    result.Bool("sourceFallback", fallback);
                    if (fallback)
                    {
                        result.Text("sourceFallbackReason", CaptureSources.WgcUnavailableReason());
                        result.Text("sourceNote", "请求的是 " + sourceRequested + "，真正产出这一帧的是 " + sourceUsed
                            + "：backend/sha256/bytes 都按 " + sourceUsed + " 报，不把 GDI 结果说成 WGC");
                    }
                    else
                    {
                        result.Text("sourceNote", "请求与实产一致：" + sourceUsed);
                    }
                    sourceText = " sourceRequested=" + sourceRequested + " sourceUsed=" + sourceUsed
                        + (fallback ? "（回落：WGC 不可用）" : "");
                }
                outcome.Result = result.End();
                err.WriteLine("capture " + format + " " + width.ToString(CultureInfo.InvariantCulture) + "x"
                    + height.ToString(CultureInfo.InvariantCulture) + " bytes=" + bytes.ToString(CultureInfo.InvariantCulture)
                    + " sha256=" + sha256 + " captureMs=" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture)
                    + sourceText);
                return outcome;
            }
            finally
            {
                if (bitmap != null) bitmap.Dispose();
            }
        }

        private static CommandOutcome TooLarge(Bitmap bitmap, string format, long maxBytes, long bytes, int base64Chars, int width, int height, TextWriter err)
        {
            CommandOutcome outcome = new CommandOutcome();
            outcome.Code = "GUEST_CAPTURE_TOO_LARGE";
            long lineCap = ((long)(MaxLineChars - LineGuard) / 4L) * 3L - 3L;
            long cap = Math.Min(maxBytes, lineCap);
            long suggestedBytes;
            int suggestedQuality = ScreenCapture.SuggestJpegQuality(bitmap, cap, out suggestedBytes);

            StringBuilder reason = new StringBuilder(320);
            reason.Append("这一帧编码后 ").Append(bytes.ToString(CultureInfo.InvariantCulture))
                .Append(" 字节（base64 ").Append(base64Chars.ToString(CultureInfo.InvariantCulture)).Append(" 字符）超过 ");
            if (bytes <= maxBytes)
            {
                reason.Append("一行帧的上限 ").Append(MaxLineChars.ToString(CultureInfo.InvariantCulture))
                    .Append(" 字符（相当于图像最多约 ").Append(lineCap.ToString(CultureInfo.InvariantCulture))
                    .Append(" 字节）：宿主读不下一行这么长的帧，所以不截断、不静默降质");
            }
            else
            {
                reason.Append("maxBytes=").Append(maxBytes.ToString(CultureInfo.InvariantCulture));
            }
            reason.Append("；不截断、不偷换格式。suggestedFormat=jpeg suggestedQuality=").Append(suggestedQuality.ToString(CultureInfo.InvariantCulture))
                .Append(" suggestedBytes=").Append(suggestedBytes.ToString(CultureInfo.InvariantCulture));
            if (suggestedBytes > 0 && suggestedBytes <= cap) reason.Append("（按该质量重编码装得下这个上限）");
            else reason.Append("（最低档仍超过上限：请减小画面或换更小的 maxBytes 之外的办法，本代理不会替你改画面）");
            if (format == "png") reason.Append("；png 是无损格式，quality 对它无效，所以建议格式是 jpeg");
            reason.Append("；本帧 ").Append(width.ToString(CultureInfo.InvariantCulture)).Append('x').Append(height.ToString(CultureInfo.InvariantCulture)).Append(" 像素");

            outcome.Reason = reason.ToString();
            err.WriteLine("capture 被拒：GUEST_CAPTURE_TOO_LARGE bytes=" + bytes.ToString(CultureInfo.InvariantCulture)
                + " maxBytes=" + maxBytes.ToString(CultureInfo.InvariantCulture) + " suggestedQuality="
                + suggestedQuality.ToString(CultureInfo.InvariantCulture) + " suggestedBytes="
                + suggestedBytes.ToString(CultureInfo.InvariantCulture));
            return outcome;
        }

        private static string Sha256Hex(byte[] data)
        {
            using (SHA256 hasher = SHA256.Create())
            {
                byte[] digest = hasher.ComputeHash(data);
                StringBuilder hex = new StringBuilder(64);
                for (int i = 0; i < digest.Length; i++)
                {
                    hex.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                }
                return hex.ToString();
            }
        }
    }

    /// <summary>帧编码与写出：UTF-8 无 BOM，一行一帧，写完立即 flush。</summary>
    internal sealed class FrameWriter
    {
        private readonly Stream _stdout;
        private readonly UTF8Encoding _encoding = new UTF8Encoding(false);

        public FrameWriter(Stream stdout)
        {
            _stdout = stdout;
        }

        public void Write(string json)
        {
            byte[] bytes = _encoding.GetBytes(json + "\n");
            _stdout.Write(bytes, 0, bytes.Length);
            _stdout.Flush();
        }
    }

    /// <summary>契约第 1 节的帧形状：v / kind / id + payload。</summary>
    internal static class Frames
    {
        public static string Hello(Identity identity, int protocolVersion)
        {
            StringBuilder sb = new StringBuilder(320);
            sb.Append("{\"v\":1,\"kind\":\"hello\",\"id\":\"\"");
            sb.Append(",\"protocolVersion\":").Append(protocolVersion.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"pid\":").Append(identity.Pid.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"sessionId\":").Append(identity.SessionId.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"build\":").Append(JsonText.Quote(identity.Build));
            sb.Append(",\"integrity\":").Append(JsonText.Quote(identity.Integrity));
            sb.Append(",\"desktopName\":").Append(JsonText.Quote(identity.DesktopName));
            sb.Append(",\"elevated\":").Append(identity.Elevated ? "true" : "false");
            sb.Append('}');
            return sb.ToString();
        }

        public static string Reply(string id, string resultJson)
        {
            return "{\"v\":1,\"kind\":\"reply\",\"id\":" + JsonText.Quote(id) + ",\"ok\":true,\"result\":" + resultJson + "}";
        }

        public static string Error(string id, string code, string reason)
        {
            return "{\"v\":1,\"kind\":\"error\",\"id\":" + JsonText.Quote(id)
                + ",\"ok\":false"
                + ",\"code\":" + JsonText.Quote(code)
                + ",\"reason\":" + JsonText.Quote(reason) + "}";
        }

        public static string Bye()
        {
            return "{\"v\":1,\"kind\":\"bye\",\"id\":\"\"}";
        }
    }
}
