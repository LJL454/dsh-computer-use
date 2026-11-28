/**
 * `uiastate`：只读的 pattern 当前状态（方案 P2-3 / W06b 的 native 一半）.
 *
 * 方案 §7.1 把这件事说得很具体，而这个文件逐条照做：
 *
 *   * **单独的只读命令。** 不扩大 `uiact` 的白名单来"顺手读一下"——`uiact` 的同一个入口里带写动作，把读塞进去
 *     就等于让一次审计采样具备写的可能。这里既不 SetFocus 也不 Toggle，唯一的 double/int 属性只声明不调用。
 *   * **按完整 vtable 声明接口。** Toggle / ExpandCollapse / RangeValue 三个 pattern 的属性都在方法后面，
 *     少声明一个前置槽位不是编译错误，而是运行时调到别的 vtable 项。下面每个接口的顺序都按
 *     `UIAutomationClient.h`（10.0.22621.0）核对过，并在注释里写明。
 *   * **身份先于属性。** 用 descriptor 的 runtimeId 在**有界**遍历里找到唯一元素，再核 hwnd / pid /
 *     进程创建时间；任何一项不符就报 `TARGET_PROCESS_CHANGED`，绝不"名字差不多就当成它"。
 *   * **三态不压成 bool，非有限值不进 JSON。** Toggle 是 Off/On/Indeterminate，ExpandCollapse 是四态；
 *     RangeValue 的 NaN/Infinity 报 `UNKNOWN_NONFINITE`（JSON 会把它们写成 null，而 null 在这里意味着"没读到"）。
 *   * **每个 COM 对象都在 finally 里释放。** 元素、子元素数组、pattern 都是 apartment 私有的 RCW，不允许离开
 *     这个调用，也不允许留在 `UiaCallHost` 的线程上。
 *
 * 失败也是答案：`{ok:false, code, error}`，code 用稳定字符串（`TARGET_NOT_FOUND` / `ELEMENT_GONE` /
 * `PATTERN_UNSUPPORTED` 在字段内 / `STATE_TIMEOUT` / `STATE_DTO_TOO_LARGE`），宿主据此区分"不支持"和"没读到"。
 */
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using DshUia;

namespace DshWorker
{
    public static class UiaStateCommand
    {
        /** 允许读取的字段。没有任何"任意 pattern 方法名"的入口。 */
        private static readonly HashSet<string> AllowedFields = new HashSet<string>(StringComparer.Ordinal)
        {
            "focus", "enabled", "offscreen", "toggle", "expandCollapse", "rangeValue",
        };

        private const int UIA_ProcessIdPropertyId = 30002;
        private const int UIA_NativeWindowHandlePropertyId = 30020;
        private const int UIA_HasKeyboardFocusPropertyId = 30008;
        private const int UIA_IsEnabledPropertyId = 30010;
        private const int UIA_IsOffscreenPropertyId = 30022;

        private const int UIA_ExpandCollapsePatternId = 10005;
        private const int UIA_TogglePatternId = 10015;
        /** 10003 = UIA_RangeValuePatternId（同 Invoke 10000 / Value 10002 / ExpandCollapse 10005 一族）。 */
        private const int UIA_RangeValuePatternId = 10003;

        private const int TreeScope_Children = 2;

        // ── 完整 vtable 的 pattern 接口（顺序按 UIAutomationClient.h 核对） ──────────────────────────
        /** IUIAutomationTogglePattern: Toggle, get_CurrentToggleState, get_CachedToggleState. */
        [ComImport, Guid("94CF8058-9B8D-4AB9-8BFD-4CD0A33C8C70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface ITogglePatternState
        {
            [PreserveSig] int Toggle();
            [PreserveSig] int get_CurrentToggleState(out int state);
            [PreserveSig] int get_CachedToggleState(out int state);
        }

        /** IUIAutomationExpandCollapsePattern: Expand, Collapse, get_CurrentExpandCollapseState, get_CachedExpandCollapseState. */
        [ComImport, Guid("619BE086-1F4E-4EE4-BAFA-210128738730"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IExpandCollapsePatternState
        {
            [PreserveSig] int Expand();
            [PreserveSig] int Collapse();
            [PreserveSig] int get_CurrentExpandCollapseState(out int state);
            [PreserveSig] int get_CachedExpandCollapseState(out int state);
        }

        /**
         * IUIAutomationRangeValuePattern 的完整槽位顺序：
         * SetValue, CurrentValue, CurrentIsReadOnly, CurrentMaximum, CurrentMinimum,
         * CurrentLargeChange, CurrentSmallChange, 然后是六个 Cached 版本。
         * `SetValue` 只用来占位——这个命令从不调用它；少了它，后面每个属性都会读到前一个槽位。
         */
        [ComImport, Guid("59213F4F-7346-49E5-B120-80555987A148"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IRangeValuePatternState
        {
            [PreserveSig] int SetValue(double value);
            [PreserveSig] int get_CurrentValue(out double value);
            [PreserveSig] int get_CurrentIsReadOnly(out int readOnly);
            [PreserveSig] int get_CurrentMaximum(out double value);
            [PreserveSig] int get_CurrentMinimum(out double value);
            [PreserveSig] int get_CurrentLargeChange(out double value);
            [PreserveSig] int get_CurrentSmallChange(out double value);
            [PreserveSig] int get_CachedValue(out double value);
            [PreserveSig] int get_CachedIsReadOnly(out int readOnly);
            [PreserveSig] int get_CachedMaximum(out double value);
            [PreserveSig] int get_CachedMinimum(out double value);
            [PreserveSig] int get_CachedLargeChange(out double value);
            [PreserveSig] int get_CachedSmallChange(out double value);
        }

        [DllImport("oleaut32.dll")] private static extern int SafeArrayGetLBound(IntPtr array, uint dimension, out int lowerBound);
        [DllImport("oleaut32.dll")] private static extern int SafeArrayGetUBound(IntPtr array, uint dimension, out int upperBound);
        [DllImport("oleaut32.dll")] private static extern int SafeArrayGetElement(IntPtr array, ref int index, out int value);
        [DllImport("oleaut32.dll")] private static extern int SafeArrayDestroy(IntPtr array);

        /** 入口：绝不抛（超时除外，见下），失败也是 `{ok:false, code}`。 */
        public static Dictionary<string, object> Run(object args)
        {
            IDictionary map = args as IDictionary;
            IDictionary descriptor = map == null ? null : AsMap(map["descriptor"]);
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["schema"] = "dsh.uia-state/v1";
            reply["source"] = "observer.uiastate";

            if (descriptor == null)
            {
                reply["ok"] = false;
                reply["code"] = "DESCRIPTOR_REQUIRED";
                reply["error"] = "uiastate needs the host-injected descriptor object; a selector string is not an identity";
                return reply;
            }

            string runtimeId = Text(descriptor, "runtimeId");
            long hwnd = Long(descriptor, "hwnd");
            int pid = (int)Long(descriptor, "pid");
            string createdAt = Text(descriptor, "processCreatedAt");
            Dictionary<string, object> target = new Dictionary<string, object>();
            if (hwnd > 0) target["hwnd"] = hwnd.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (pid > 0) target["pid"] = pid;
            if (runtimeId.Length > 0) target["runtimeId"] = runtimeId;
            if (createdAt.Length > 0) target["processCreatedAt"] = createdAt;
            reply["target"] = target;
            reply["foregroundHwnd"]=DshNative.GetForegroundWindow().ToInt64();

            if (hwnd <= 0 || runtimeId.Length == 0)
            {
                reply["ok"] = false;
                reply["code"] = "TARGET_NOT_FOUND";
                reply["error"] = "a uiastate read needs a positive hwnd and the element's runtimeId; without both there is no unique element to read";
                return reply;
            }

            HashSet<string> fields = Fields(map);
            if (fields == null)
            {
                reply["ok"] = false;
                reply["code"] = "FIELD_NOT_ALLOWED";
                reply["error"] = "only focus/enabled/offscreen/toggle/expandCollapse/rangeValue may be read";
                return reply;
            }

            int budgetMs = Clamp(Int(map, "budgetMs", 400), 1, 1_000);
            int maxBytes = Clamp(Int(map, "maxBytes", 4_096), 256, 65_536);

            long qpcFrom = Stopwatch.GetTimestamp();
            Dictionary<string, object> state;
            try
            {
                // 隔离的 MTA apartment：卡死的 provider 只会占住这次调用，拖不住 writer 线程。
                state = UiaCallHost.Run(() => Read(hwnd, runtimeId, pid, createdAt, fields), budgetMs);
            }
            catch (TimeoutException timeout)
            {
                reply["ok"] = false;
                reply["code"] = "STATE_TIMEOUT";
                reply["error"] = timeout.Message;
                reply["clock"] = Clock(qpcFrom);
                return reply;
            }
            catch (OperationCanceledException canceled)
            {
                reply["ok"] = false;
                reply["code"] = "CANCELED";
                reply["error"] = canceled.Message;
                reply["clock"] = Clock(qpcFrom);
                return reply;
            }
            catch (InvalidOperationException exhausted)
            {
                reply["ok"] = false;
                reply["code"] = "UIA_ISOLATION_EXHAUSTED";
                reply["error"] = exhausted.Message;
                reply["clock"] = Clock(qpcFrom);
                return reply;
            }
            catch (Exception failure)
            {
                reply["ok"] = false;
                reply["code"] = "UIA_UNAVAILABLE";
                reply["error"] = failure.GetType().Name + ": " + failure.Message;
                reply["clock"] = Clock(qpcFrom);
                return reply;
            }

            long qpcTo = Stopwatch.GetTimestamp();
            foreach (KeyValuePair<string, object> pair in state) reply[pair.Key] = pair.Value;
            reply["clock"] = Clock(qpcFrom, qpcTo);
            reply["elapsedMs"] = ElapsedMs(qpcFrom, qpcTo);
            if (reply.ContainsKey("ok") && reply["ok"] is bool && (bool)reply["ok"])
            {
                int bytes = Measuring(reply);
                reply["bytes"] = bytes;
                if (bytes > maxBytes)
                {
                    // 上限是硬的：先去掉可选的细节，再不行就明确拒绝，而不是把一个超长 DTO 塞进协议行。
                    if (reply.ContainsKey("patternStates"))
                    {
                        Dictionary<string, object> patterns = reply["patternStates"] as Dictionary<string, object>;
                        if (patterns != null && patterns.ContainsKey("rangeValue"))
                        {
                            Dictionary<string, object> range = patterns["rangeValue"] as Dictionary<string, object>;
                            if (range != null)
                            {
                                range.Remove("smallChange");
                                range.Remove("largeChange");
                                reply["truncated"] = true;
                            }
                        }
                    }
                    bytes = Measuring(reply);
                    reply["bytes"] = bytes;
                    if (bytes > maxBytes)
                    {
                        reply["ok"] = false;
                        reply["code"] = "STATE_DTO_TOO_LARGE";
                        reply["error"] = "the state DTO is " + bytes + " bytes, over the " + maxBytes + "-byte cap for one protocol line";
                    }
                }
            }
            return reply;
        }

        /** 在隔离线程里做完一切：定位、复核身份、读属性、释放。 */
        private static Dictionary<string, object> Read(long hwnd, string runtimeId, int pid, string createdAt, HashSet<string> fields)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            Dictionary<string, object> states = new Dictionary<string, object>();
            Dictionary<string, object> values = new Dictionary<string, object>();
            reply["ok"] = false;
            reply["patternStates"] = states;
            reply["fields"] = values;

            object clientObject = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("FF48DBA4-60EF-4201-AA87-54103EEF594E")));
            IUIAutomation client = clientObject as IUIAutomation;
            if (client == null)
            {
                reply["code"] = "UIA_UNAVAILABLE";
                reply["error"] = "the UI Automation client could not be created on this apartment";
                return reply;
            }

            IUIAutomationElement root = null;
            IUIAutomationElement found = null;
            try
            {
                int hr = client.ElementFromHandle(new IntPtr(hwnd), out root);
                if (hr != 0 || root == null)
                {
                    reply["code"] = "TARGET_NOT_FOUND";
                    reply["error"] = "ElementFromHandle failed for hwnd " + hwnd + " (hr=0x" + hr.ToString("x8") + ")";
                    return reply;
                }

                found = Locate(client, root, runtimeId, 2_000, out int visited);
                reply["visited"] = visited;
                if (found == null)
                {
                    reply["code"] = "TARGET_NOT_FOUND";
                    reply["error"] = "no element in the first " + visited + " nodes of that window carries runtimeId " + runtimeId + "; re-observe instead of reading a different control";
                    return reply;
                }

                // 身份复核：pid / 原生窗口句柄 / 进程实例。任何一项不符就不是"同一代"。
                int livePid = ReadInt(found, UIA_ProcessIdPropertyId, 0);
                if (pid > 0 && livePid > 0 && livePid != pid)
                {
                    reply["code"] = "TARGET_PROCESS_CHANGED";
                    reply["error"] = "the element now belongs to pid " + livePid + ", the descriptor said " + pid;
                    return reply;
                }
                int nativeHwnd = ReadInt(found, UIA_NativeWindowHandlePropertyId, 0);
                if (nativeHwnd > 0 && nativeHwnd != hwnd)
                {
                    reply["code"] = "TARGET_PROCESS_CHANGED";
                    reply["error"] = "the element now lives in window " + nativeHwnd + ", the descriptor said " + hwnd;
                    return reply;
                }
                string createdAtProblem;
                bool createdAtVerified = VerifyCreatedAt(livePid > 0 ? livePid : pid, createdAt, out createdAtProblem);
                if (createdAtProblem.Length > 0)
                {
                    reply["code"] = "TARGET_PROCESS_CHANGED";
                    reply["error"] = createdAtProblem;
                    return reply;
                }
                reply["processCreatedAtVerified"] = createdAtVerified;

                if (fields.Contains("focus")) values["focus"] = ReadFlag(found, UIA_HasKeyboardFocusPropertyId);
                if (fields.Contains("enabled")) values["enabled"] = ReadFlag(found, UIA_IsEnabledPropertyId);
                if (fields.Contains("offscreen")) values["offscreen"] = ReadFlag(found, UIA_IsOffscreenPropertyId);
                if (fields.Contains("toggle")) states["toggle"] = ReadToggle(found);
                if (fields.Contains("expandCollapse")) states["expandCollapse"] = ReadExpand(found);
                if (fields.Contains("rangeValue")) {
                    var password=ReadFlag(found,30019);
                    bool safe=password is bool && !(bool)password;
                    states["rangeValue"]=safe?ReadRange(found):new Dictionary<string,object>{{"status","unavailable"},{"code","SENSITIVE_OR_UNKNOWN"}};
                }
                reply["ok"] = true;
                return reply;
            }
            finally
            {
                // 每个 RCW 都在这里走：元素、根、客户端。离开这个 apartment 的 COM 对象没有意义。
                Release(found);
                Release(root);
                Release(client);
            }
        }

        /** 有界 BFS：只走子节点，命中 runtimeId 就停。不把整棵树 FindAll 出来再筛。 */
        private static IUIAutomationElement Locate(IUIAutomation client, IUIAutomationElement root, string runtimeId, int maxNodes, out int visited)
        {
            visited = 0;
            if (FormatRuntimeId(root) == runtimeId) { visited = 1; return root; }
            IUIAutomationCondition truth;
            if (client.CreateTrueCondition(out truth) != 0) return null;
            Queue<IUIAutomationElement> queue = new Queue<IUIAutomationElement>();
            queue.Enqueue(root);
            try
            {
                while (queue.Count > 0 && visited < maxNodes)
                {
                    IUIAutomationElement current = queue.Dequeue();
                    IUIAutomationElementArray children = null;
                    int hr = current.FindAll(TreeScope_Children, truth, out children);
                    if (hr != 0 || children == null) continue;
                    int length = 0;
                    try
                    {
                        children.get_Length(out length);
                        for (int index = 0; index < length && visited < maxNodes; index += 1)
                        {
                            IUIAutomationElement child = null;
                            if (children.GetElement(index, out child) != 0 || child == null) continue;
                            visited += 1;
                            if (FormatRuntimeId(child) == runtimeId) return child;
                            queue.Enqueue(child);
                        }
                    }
                    finally
                    {
                        Release(children);
                    }
                }
                return null;
            }
            finally
            {
                Release(truth);
                // 队列里剩下的元素也不该留在 apartment 上。
                while (queue.Count > 0) Release(queue.Dequeue());
            }
        }

        private static string FormatRuntimeId(IUIAutomationElement element)
        {
            IntPtr array;
            if (element.GetRuntimeId(out array) != 0 || array == IntPtr.Zero) return "";
            try
            {
                int lower, upper;
                if (SafeArrayGetLBound(array, 1, out lower) != 0) return "";
                if (SafeArrayGetUBound(array, 1, out upper) != 0) return "";
                System.Text.StringBuilder text = new System.Text.StringBuilder();
                for (int index = lower; index <= upper; index += 1)
                {
                    int value;
                    int at = index;
                    if (SafeArrayGetElement(array, ref at, out value) != 0) return "";
                    if (text.Length > 0) text.Append('.');
                    text.Append(value.ToString(System.Globalization.CultureInfo.InvariantCulture));
                }
                return text.ToString();
            }
            finally
            {
                SafeArrayDestroy(array);
            }
        }

        private static object ReadFlag(IUIAutomationElement element, int propertyId)
        {
            object value;
            int hr = element.GetCurrentPropertyValueEx(propertyId, 1, out value);
            if (hr != 0 || value == null) return null;
            // UIA 用 "NotSupported" 这个保留对象表示"这个属性没有实现"，不能当成 false。
            if (value.GetType().Name == "Object") return null;
            if (value is bool) return (bool)value;
            return null;
        }

        private static int ReadInt(IUIAutomationElement element, int propertyId, int fallback)
        {
            object value;
            if (element.GetCurrentPropertyValueEx(propertyId, 1, out value) != 0 || value == null) return fallback;
            try { return Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture); }
            catch { return fallback; }
        }

        /** Toggle 三态：0=Off, 1=On, 2=Indeterminate。 */
        private static Dictionary<string, object> ReadToggle(IUIAutomationElement element)
        {
            Dictionary<string, object> state = new Dictionary<string, object>();
            object pattern;
            int hr = element.GetCurrentPattern(UIA_TogglePatternId, out pattern);
            if (hr != 0 || pattern == null)
            {
                state["status"] = hr == unchecked((int)0x80040201) ? "unknown" : "unsupported";
                state["code"] = hr == unchecked((int)0x80040201) ? "ELEMENT_GONE" : "PATTERN_UNSUPPORTED";
                return state;
            }
            ITogglePatternState typed = pattern as ITogglePatternState;
            try
            {
                if (typed == null)
                {
                    state["status"] = "unknown";
                    state["code"] = "PATTERN_CAST_FAILED";
                    return state;
                }
                int value;
                int read = typed.get_CurrentToggleState(out value);
                if (read != 0)
                {
                    state["status"] = "unknown";
                    state["code"] = "PATTERN_UNREADABLE";
                    state["hr"] = "0x" + read.ToString("x8");
                    return state;
                }
                state["status"] = "ok";
                state["value"] = value == 1 ? "on" : (value == 2 ? "indeterminate" : "off");
                state["raw"] = value;
                return state;
            }
            finally
            {
                Release(pattern);
            }
        }

        /** ExpandCollapse 四态：0=Collapsed, 1=Expanded, 2=PartiallyExpanded, 3=LeafNode。 */
        private static Dictionary<string, object> ReadExpand(IUIAutomationElement element)
        {
            Dictionary<string, object> state = new Dictionary<string, object>();
            object pattern;
            int hr = element.GetCurrentPattern(UIA_ExpandCollapsePatternId, out pattern);
            if (hr != 0 || pattern == null)
            {
                state["status"] = hr == unchecked((int)0x80040201) ? "unknown" : "unsupported";
                state["code"] = hr == unchecked((int)0x80040201) ? "ELEMENT_GONE" : "PATTERN_UNSUPPORTED";
                return state;
            }
            IExpandCollapsePatternState typed = pattern as IExpandCollapsePatternState;
            try
            {
                if (typed == null)
                {
                    state["status"] = "unknown";
                    state["code"] = "PATTERN_CAST_FAILED";
                    return state;
                }
                int value;
                int read = typed.get_CurrentExpandCollapseState(out value);
                if (read != 0)
                {
                    state["status"] = "unknown";
                    state["code"] = "PATTERN_UNREADABLE";
                    state["hr"] = "0x" + read.ToString("x8");
                    return state;
                }
                state["status"] = "ok";
                switch (value)
                {
                    case 0: state["value"] = "collapsed"; break;
                    case 1: state["value"] = "expanded"; break;
                    case 2: state["value"] = "partiallyExpanded"; break;
                    case 3: state["value"] = "leafNode"; break;
                    default: state["status"] = "unknown"; state["code"] = "EXPAND_VALUE_INVALID"; break;
                }
                state["raw"] = value;
                return state;
            }
            finally
            {
                Release(pattern);
            }
        }

        /** RangeValue：数值逐项区分，NaN/Infinity 明确报 `UNKNOWN_NONFINITE`。 */
        private static Dictionary<string, object> ReadRange(IUIAutomationElement element)
        {
            Dictionary<string, object> state = new Dictionary<string, object>();
            object pattern;
            int hr = element.GetCurrentPattern(UIA_RangeValuePatternId, out pattern);
            if (hr != 0 || pattern == null)
            {
                state["status"] = hr == unchecked((int)0x80040201) ? "unknown" : "unsupported";
                state["code"] = hr == unchecked((int)0x80040201) ? "ELEMENT_GONE" : "PATTERN_UNSUPPORTED";
                return state;
            }
            IRangeValuePatternState typed = pattern as IRangeValuePatternState;
            try
            {
                if (typed == null)
                {
                    state["status"] = "unknown";
                    state["code"] = "PATTERN_CAST_FAILED";
                    return state;
                }
                double value, minimum, maximum, smallChange, largeChange;
                int readOnly;
                List<string> nonFinite = new List<string>();
                int readValue = typed.get_CurrentValue(out value);
                int readMinimum = typed.get_CurrentMinimum(out minimum);
                int readMaximum = typed.get_CurrentMaximum(out maximum);
                int readSmall = typed.get_CurrentSmallChange(out smallChange);
                int readLarge = typed.get_CurrentLargeChange(out largeChange);
                int readReadOnly = typed.get_CurrentIsReadOnly(out readOnly);
                if (readValue != 0 || readMinimum != 0 || readMaximum != 0)
                {
                    state["status"] = "unknown";
                    state["code"] = readValue == unchecked((int)0x80040201) ? "ELEMENT_GONE" : "PATTERN_UNREADABLE";
                    return state;
                }
                if (Double.IsNaN(value) || Double.IsInfinity(value)) nonFinite.Add("value");
                if (Double.IsNaN(minimum) || Double.IsInfinity(minimum)) nonFinite.Add("minimum");
                if (Double.IsNaN(maximum) || Double.IsInfinity(maximum)) nonFinite.Add("maximum");
                if (readSmall == 0 && (Double.IsNaN(smallChange) || Double.IsInfinity(smallChange))) nonFinite.Add("smallChange");
                if (readLarge == 0 && (Double.IsNaN(largeChange) || Double.IsInfinity(largeChange))) nonFinite.Add("largeChange");
                if (nonFinite.Count > 0)
                {
                    state["status"] = "unknown";
                    state["code"] = "UNKNOWN_NONFINITE";
                    state["fields"] = nonFinite.ToArray();
                    return state;
                }
                state["status"] = "ok";
                state["value"] = value;
                state["minimum"] = minimum;
                state["maximum"] = maximum;
                if (readSmall == 0) state["smallChange"] = smallChange;
                if (readLarge == 0) state["largeChange"] = largeChange;
                if (readReadOnly == 0) state["isReadOnly"] = readOnly != 0;
                return state;
            }
            finally
            {
                Release(pattern);
            }
        }

        /** 进程实例复核：十进制退化为 FILETIME ticks，ISO 字符串按 ISO 比较；读不到就是"没验证过"。 */
        private static bool VerifyCreatedAt(int pid, string expected, out string problem)
        {
            problem = "";
            if (pid <= 0 || expected.Length == 0) return false;
            try
            {
                using (Process process = Process.GetProcessById(pid))
                {
                    if (IsDigits(expected))
                    {
                        long ticks;
                        if (!Int64.TryParse(expected, out ticks)) return false;
                        long actual = process.StartTime.ToUniversalTime().ToFileTimeUtc();
                        if (actual != ticks)
                        {
                            problem = "pid " + pid + " was created at " + actual + " ticks, the descriptor said " + ticks + " (the pid was reused)";
                            return false;
                        }
                        return true;
                    }
                    string iso = process.StartTime.ToUniversalTime().ToString("o");
                    if (!String.Equals(iso, expected, StringComparison.Ordinal))
                    {
                        problem = "pid " + pid + " was created at " + iso + ", the descriptor said " + expected + " (the pid was reused)";
                        return false;
                    }
                    return true;
                }
            }
            catch (Exception)
            {
                // 打不开不当作不匹配：把"没验证过"如实报出去，由宿主决定是否够用。
                return false;
            }
        }

        private static bool IsDigits(string text)
        {
            if (text.Length == 0) return false;
            for (int index = 0; index < text.Length; index += 1)
            {
                char one = text[index];
                if (one < '0' || one > '9') return false;
            }
            return true;
        }

        private static void Release(object comObject)
        {
            if (comObject == null) return;
            try { Marshal.ReleaseComObject(comObject); } catch { }
        }

        private static Dictionary<string, object> Clock(long from)
        {
            return Clock(from, Stopwatch.GetTimestamp());
        }

        private static Dictionary<string, object> Clock(long from, long to)
        {
            return new Dictionary<string, object>
            {
                { "domain", "producer:qpc" },
                { "from", from },
                { "to", to },
                { "frequency", Stopwatch.Frequency },
            };
        }

        private static double ElapsedMs(long from, long to)
        {
            return Math.Round((to - from) * 1000.0 / (double)Stopwatch.Frequency, 3);
        }

        private static int Measuring(Dictionary<string, object> reply)
        {
            try
            {
                return System.Text.Encoding.UTF8.GetByteCount(R.Serialize(reply));
            }
            catch
            {
                return Int32.MaxValue;
            }
        }

        private static HashSet<string> Fields(IDictionary map)
        {
            HashSet<string> requested = new HashSet<string>(StringComparer.Ordinal);
            object raw = map == null ? null : map["fields"];
            IEnumerable list = raw as IEnumerable;
            if (list == null || raw is string)
            {
                // 没写就是"全部六项"：descriptor 已经把身份定死了，这里没有扩大读取范围。
                foreach (string one in AllowedFields) requested.Add(one);
                return requested;
            }
            foreach (object item in list)
            {
                string name = Convert.ToString(item, System.Globalization.CultureInfo.InvariantCulture);
                if (!AllowedFields.Contains(name)) return null;
                requested.Add(name);
            }
            return requested.Count == 0 ? null : requested;
        }

        private static IDictionary AsMap(object value)
        {
            return value as IDictionary;
        }

        private static string Text(IDictionary map, string key)
        {
            if (map == null || !map.Contains(key) || map[key] == null) return "";
            return Convert.ToString(map[key], System.Globalization.CultureInfo.InvariantCulture) ?? "";
        }

        private static long Long(IDictionary map, string key)
        {
            if (map == null || !map.Contains(key) || map[key] == null) return 0;
            try { return Convert.ToInt64(map[key], System.Globalization.CultureInfo.InvariantCulture); }
            catch { return 0; }
        }

        private static int Int(IDictionary map, string key, int fallback)
        {
            if (map == null || !map.Contains(key) || map[key] == null) return fallback;
            try { return Convert.ToInt32(map[key], System.Globalization.CultureInfo.InvariantCulture); }
            catch { return fallback; }
        }

        private static int Clamp(int value, int low, int high)
        {
            return value < low ? low : (value > high ? high : value);
        }
    }
}
