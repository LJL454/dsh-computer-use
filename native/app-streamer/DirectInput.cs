using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

internal sealed class DirectInputController
{
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        internal uint type;
        internal InputUnion u;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] internal MOUSEINPUT mi;
        [FieldOffset(0)] internal KEYBDINPUT ki;
        [FieldOffset(0)] internal HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        internal int dx;
        internal int dy;
        internal uint mouseData;
        internal uint dwFlags;
        internal uint time;
        internal IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        internal ushort wVk;
        internal ushort wScan;
        internal uint dwFlags;
        internal uint time;
        internal IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        internal uint uMsg;
        internal ushort wParamL;
        internal ushort wParamH;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    private readonly object gate = new object();
    private bool enabled;
    private string heldButton;
    private int lastX;
    private int lastY;

    internal void SetEnabled(bool allow)
    {
        lock (gate)
        {
            if (enabled == allow) return;
            enabled = allow;
            if (!allow) ReleaseAllLocked();
        }
    }

    internal void ReleaseAll()
    {
        lock (gate) ReleaseAllLocked();
    }

    private void ReleaseAllLocked()
    {
        var list = new List<INPUT>();
        if (!String.IsNullOrEmpty(heldButton))
        {
            uint upFlag = ButtonUpFlag(heldButton);
            if (upFlag != 0)
            {
                list.Add(MakeMouseAbsolute(lastX, lastY, upFlag, 0));
            }
            heldButton = null;
        }
        ushort[] mods = { 0x10, 0x11, 0x12, 0x5B }; // Shift, Ctrl, Alt, LWin
        for (int i = 0; i < mods.Length; i++)
        {
            list.Add(MakeKey(mods[i], 0, KEYEVENTF_KEYUP));
        }
        if (list.Count > 0) Send(list);
    }

    internal void Handle(Dictionary<string, object> op)
    {
        lock (gate)
        {
            if (!enabled || op == null) return;
            object rawAction;
            if (!op.TryGetValue("action", out rawAction) || !(rawAction is string)) return;
            string action = (string)rawAction;

            if (action == "move" || action == "pointerMove")
            {
                int x, y;
                if (!ReadCoords(op, out x, out y)) return;
                lastX = x; lastY = y;
                Send(new[] { MakeMouseAbsolute(x, y, MOUSEEVENTF_MOVE, 0) });
                return;
            }
            if (action == "pointerDown")
            {
                int x, y;
                if (!ReadCoords(op, out x, out y)) return;
                string btn = ReadString(op, "button", "left");
                uint downFlag = ButtonDownFlag(btn);
                if (downFlag == 0) return;
                lastX = x; lastY = y;
                heldButton = btn;
                Send(new[] {
                    MakeMouseAbsolute(x, y, MOUSEEVENTF_MOVE, 0),
                    MakeMouseAbsolute(x, y, downFlag, 0)
                });
                return;
            }
            if (action == "pointerUp")
            {
                string btn = ReadString(op, "button", heldButton ?? "left");
                uint upFlag = ButtonUpFlag(btn);
                heldButton = null;
                if (upFlag != 0) Send(new[] { MakeMouseAbsolute(lastX, lastY, upFlag, 0) });
                return;
            }
            if (action == "scroll")
            {
                int x, y;
                if (ReadCoords(op, out x, out y))
                {
                    lastX = x; lastY = y;
                }
                int dx = ReadInt(op, "dx", 0);
                int dy = ReadInt(op, "dy", 0);
                var inputs = new List<INPUT>();
                inputs.Add(MakeMouseAbsolute(lastX, lastY, MOUSEEVENTF_MOVE, 0));
                if (dy != 0)
                {
                    int wheelDelta = Math.Max(-1200, Math.Min(1200, dy));
                    inputs.Add(MakeMouseWheel(MOUSEEVENTF_WHEEL, wheelDelta));
                }
                if (dx != 0)
                {
                    int hDelta = Math.Max(-1200, Math.Min(1200, dx));
                    inputs.Add(MakeMouseWheel(MOUSEEVENTF_HWHEEL, hDelta));
                }
                if (inputs.Count > 1) Send(inputs);
                return;
            }
            if (action == "key")
            {
                string keys = ReadString(op, "keys", ReadString(op, "key", ""));
                if (!String.IsNullOrEmpty(keys)) SendKeyCombo(keys);
                return;
            }
            if (action == "type")
            {
                string text = ReadString(op, "text", "");
                if (!String.IsNullOrEmpty(text)) SendUnicodeText(text);
                return;
            }
        }
    }

    private static bool ReadCoords(Dictionary<string, object> op, out int x, out int y)
    {
        x = 0; y = 0;
        int nx, ny;
        if (TryReadInt(op, "nx", out nx) && TryReadInt(op, "ny", out ny))
        {
            int vx = GetSystemMetrics(76);
            int vy = GetSystemMetrics(77);
            int vw = Math.Max(1, GetSystemMetrics(78));
            int vh = Math.Max(1, GetSystemMetrics(79));
            x = vx + (int)Math.Round(Math.Max(0, Math.Min(100000, nx)) * (vw - 1) / 100000.0);
            y = vy + (int)Math.Round(Math.Max(0, Math.Min(100000, ny)) * (vh - 1) / 100000.0);
            return true;
        }
        return TryReadInt(op, "x", out x) && TryReadInt(op, "y", out y);
    }

    private static bool TryReadInt(Dictionary<string, object> op, string key, out int value)
    {
        value = 0;
        object raw;
        if (!op.TryGetValue(key, out raw) || raw == null) return false;
        if (raw is int) { value = (int)raw; return true; }
        if (raw is double) { value = (int)Math.Round((double)raw); return true; }
        if (raw is decimal) { value = (int)Math.Round((decimal)raw); return true; }
        return false;
    }

    private static int ReadInt(Dictionary<string, object> op, string key, int fallback)
    {
        int v;
        return TryReadInt(op, key, out v) ? v : fallback;
    }

    private static string ReadString(Dictionary<string, object> op, string key, string fallback)
    {
        object raw;
        return op.TryGetValue(key, out raw) && raw is string ? (string)raw : fallback;
    }

    private static uint ButtonDownFlag(string button)
    {
        if (button == "right") return MOUSEEVENTF_RIGHTDOWN;
        if (button == "middle") return MOUSEEVENTF_MIDDLEDOWN;
        return MOUSEEVENTF_LEFTDOWN;
    }

    private static uint ButtonUpFlag(string button)
    {
        if (button == "right") return MOUSEEVENTF_RIGHTUP;
        if (button == "middle") return MOUSEEVENTF_MIDDLEUP;
        return MOUSEEVENTF_LEFTUP;
    }

    private static INPUT MakeMouseAbsolute(int px, int py, uint flags, uint mouseData)
    {
        int vx = GetSystemMetrics(76);
        int vy = GetSystemMetrics(77);
        int vw = Math.Max(1, GetSystemMetrics(78));
        int vh = Math.Max(1, GetSystemMetrics(79));
        int ax = (int)Math.Round(((px - vx) * 65535.0) / Math.Max(1, vw - 1));
        int ay = (int)Math.Round(((py - vy) * 65535.0) / Math.Max(1, vh - 1));
        ax = Math.Max(0, Math.Min(65535, ax));
        ay = Math.Max(0, Math.Min(65535, ay));
        return new INPUT {
            type = INPUT_MOUSE,
            u = new InputUnion {
                mi = new MOUSEINPUT {
                    dx = ax,
                    dy = ay,
                    mouseData = mouseData,
                    dwFlags = flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
                }
            }
        };
    }

    private static INPUT MakeMouseWheel(uint flag, int delta)
    {
        return new INPUT {
            type = INPUT_MOUSE,
            u = new InputUnion {
                mi = new MOUSEINPUT {
                    mouseData = unchecked((uint)delta),
                    dwFlags = flag
                }
            }
        };
    }

    private static INPUT MakeKey(ushort vk, ushort scan, uint flags)
    {
        return new INPUT {
            type = INPUT_KEYBOARD,
            u = new InputUnion {
                ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags }
            }
        };
    }

    private static void Send(IList<INPUT> inputs)
    {
        var arr = new INPUT[inputs.Count];
        inputs.CopyTo(arr, 0);
        SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void SendUnicodeText(string text)
    {
        var list = new List<INPUT>(text.Length * 2);
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '\0') continue;
            if (c == '\r' || c == '\n')
            {
                if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n') i++;
                list.Add(MakeKey(0x0D, 0, 0));
                list.Add(MakeKey(0x0D, 0, KEYEVENTF_KEYUP));
            }
            else
            {
                list.Add(MakeKey(0, c, KEYEVENTF_UNICODE));
                list.Add(MakeKey(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            if (list.Count >= 128) { Send(list); list.Clear(); }
        }
        if (list.Count > 0) Send(list);
    }

    private static void SendKeyCombo(string raw)
    {
        string trimmed = (raw ?? "").Trim();
        if (trimmed.Length == 0) return;
        var tokens = new List<string>();
        if (trimmed == "+")
        {
            tokens.Add("+");
        }
        else if (trimmed.EndsWith("++"))
        {
            string prefix = trimmed.Substring(0, trimmed.Length - 2);
            if (prefix.Length > 0) tokens.AddRange(prefix.Split('+'));
            tokens.Add("+");
        }
        else
        {
            tokens.AddRange(trimmed.Split('+'));
        }
        var mods = new List<ushort>();
        ushort mainVk = 0;
        bool extended = false;
        for (int i = 0; i < tokens.Count; i++)
        {
            string tok = tokens[i].Trim().ToLowerInvariant();
            if (tok.Length == 0) continue;
            if (i < tokens.Count - 1)
            {
                if (tok == "ctrl" || tok == "control") { mods.Add(0x11); continue; }
                if (tok == "shift") { mods.Add(0x10); continue; }
                if (tok == "alt" || tok == "menu") { mods.Add(0x12); continue; }
                if (tok == "win" || tok == "meta" || tok == "cmd") { mods.Add(0x5B); continue; }
            }
            mainVk = ResolveVk(tok, out extended);
        }
        if (mainVk == 0) return;
        var list = new List<INPUT>();
        for (int i = 0; i < mods.Count; i++) list.Add(MakeKey(mods[i], 0, 0));
        uint extFlag = extended ? KEYEVENTF_EXTENDEDKEY : 0u;
        list.Add(MakeKey(mainVk, 0, extFlag));
        list.Add(MakeKey(mainVk, 0, extFlag | KEYEVENTF_KEYUP));
        for (int i = mods.Count - 1; i >= 0; i--) list.Add(MakeKey(mods[i], 0, KEYEVENTF_KEYUP));
        Send(list);
    }

    private static ushort ResolveVk(string tok, out bool extended)
    {
        extended = false;
        if (tok.Length == 1)
        {
            char c = tok[0];
            if (c >= 'a' && c <= 'z') return (ushort)Char.ToUpperInvariant(c);
            if (c >= '0' && c <= '9') return (ushort)c;
        }
        if (tok.StartsWith("f") && tok.Length <= 3)
        {
            int num;
            if (int.TryParse(tok.Substring(1), out num) && num >= 1 && num <= 12) return (ushort)(0x6F + num);
        }
        switch (tok)
        {
            case "enter": case "return": return 0x0D;
            case "backspace": case "back": return 0x08;
            case "tab": return 0x09;
            case "esc": case "escape": return 0x1B;
            case "space": return 0x20;
            case "delete": case "del": extended = true; return 0x2E;
            case "insert": extended = true; return 0x2D;
            case "home": extended = true; return 0x24;
            case "end": extended = true; return 0x23;
            case "pageup": case "prior": extended = true; return 0x21;
            case "pagedown": case "next": extended = true; return 0x22;
            case "up": case "arrowup": extended = true; return 0x26;
            case "down": case "arrowdown": extended = true; return 0x28;
            case "left": case "arrowleft": extended = true; return 0x25;
            case "right": case "arrowright": extended = true; return 0x27;
            case "minus": case "-": return 0xBD;
            case "plus": case "+": case "equal": case "=": return 0xBB;
            case "bracketleft": case "[": return 0xDB;
            case "bracketright": case "]": return 0xDD;
            case "backslash": case "\\": return 0xDC;
            case "semicolon": case ";": return 0xBA;
            case "quote": case "'": return 0xDE;
            case "backquote": case "`": return 0xC0;
            case "slash": case "/": return 0xBF;
            case "period": case ".": return 0xBE;
            case "comma": case ",": return 0xBC;
            case "printscreen": return 0x2C;
            case "apps": case "contextmenu": return 0x5D;
            default: return 0;
        }
    }
}
