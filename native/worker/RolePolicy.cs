/**
 * R6 (first slice): a worker can be started as an **observer**, and an observer has a read-only whitelist.
 *
 * The plan's test sentence is "任何 key/click/launch/clipboard-write 等命令不可用", so the list below is a
 * *whitelist*: everything not named is refused. A command added later is therefore forbidden by default in
 * observer mode, which is the direction a safety rule has to fail in.
 *
 * UiaCallHost owns the bounded read apartments; CommandPump answers observer health out of band.
 */
using System;
using System.Collections.Generic;

namespace DshWorker
{
    public static class RolePolicy
    {
        public const string HostRole = "host";
        public const string ObserverRole = "observer";

        private static string current = HostRole;

        /** Commands that only read: nothing here changes the desktop, the clipboard or a window. */
        private static readonly HashSet<string> ReadOnlyCommands = new HashSet<string>(StringComparer.Ordinal)
        {
            "ping",
            "health",
            "windows",
            "screens",
            "cursor",
            "uitree",
            "uitext",
            "uiaprops",
            // 方案 P2-3：只读的 pattern 当前状态。它自己是一条命令，不从 uiact 那个含写动作的入口
            // "顺手读一下"——那样一次审计采样就具备了写的可能。
            "uiastate",
            "capture",
            "screenshot",
            "dxgigrab",
            "captures",
            "delta",
            "prune",
            "frameproject",
            "frameattach",
            "pacing",
            "procident",
            "writerresolve",
            "inspectwindows",
            "stop",
            "shutdown",
            "cancel",
        };

        public static string Role
        {
            get { return current; }
        }

        public static void SetRole(string value)
        {
            string wanted = value == null ? "" : value.Trim().ToLowerInvariant();
            current = wanted == ObserverRole ? ObserverRole : HostRole;
        }

        public static bool IsObserver
        {
            get { return current == ObserverRole; }
        }

        public static bool Allowed(string cmd)
        {
            if (!IsObserver) return true;
            if (cmd == null) return false;
            if (ReadOnlyCommands.Contains(cmd)) return true;
            // wgc* 是捕获/窗口图形缓存那一族：全部只读。
            if (cmd.StartsWith("wgc", StringComparison.Ordinal)) return true;
            return false;
        }

        public static string[] ReadOnly
        {
            get
            {
                string[] copy = new string[ReadOnlyCommands.Count];
                ReadOnlyCommands.CopyTo(copy);
                Array.Sort(copy, StringComparer.Ordinal);
                return copy;
            }
        }
    }
}
