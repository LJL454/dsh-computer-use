// UIA reader for the writer half - first step of the plan in docs/uia-reader-map.md.
//
// What this file does today: from a window handle it reads the fields the COM layer can already report
// honestly - process id, control type, and the provider view the read came from. What it does **not**
// do yet: report a runtime id or a tree path. Those two are the parts the map calls the real gap, and
// they are refused by name rather than filled with empty strings that would look like data.
//
// Why the runtime id is not simply read here: the interface declares
//   int GetRuntimeId(out IntPtr runtimeId)
// where the out parameter is a SAFEARRAY of ints, not an array the CLR can marshal into directly.
// Reading it needs an explicit SAFEARRAY unpack plus a test against a live element; guessing the
// marshalling would produce identifiers that compare equal for different controls, which is worse than
// reporting that they are unavailable.
//
// This file joins `native/worker/build.mjs` (every *.cs in that directory) and is compiled by
// `tools/native-stub-compile-check.mjs`. `Engine` was made `partial` for exactly this one addition.

using System;
using System.Runtime.InteropServices;

namespace DshUia
{
    /// <summary>The reader surface, kept beside the comparison rules in DshWorker.WriterIdentityBackend.</summary>
    public static partial class Engine
    {
        /// <summary>Fields this reader can report today; `path` is the one still missing.</summary>
        public const string ReadIdentityNote = "path is counted from the window root in the requested provider view; runtimeId is read by unpacking the SAFEARRAY UIA returns";

        // oleaut32: the runtime id comes back as a SAFEARRAY of VT_I4 (a raw pointer through
        // `GetRuntimeId(out IntPtr)`), so the elements are read one by one and the array is destroyed
        // afterwards. Guessing the marshalling instead would produce ids that compare equal for
        // different controls - worse than reporting that none is available.
        [DllImport("oleaut32.dll")]
        private static extern int SafeArrayGetLBound(IntPtr psa, uint dimension, out int lowerBound);

        [DllImport("oleaut32.dll")]
        private static extern int SafeArrayGetUBound(IntPtr psa, uint dimension, out int upperBound);

        [DllImport("oleaut32.dll")]
        private static extern int SafeArrayGetElement(IntPtr psa, ref int index, out int value);

        [DllImport("oleaut32.dll")]
        private static extern int SafeArrayDestroy(IntPtr psa);

        /// <summary>Read the runtime id of an element, or null when it cannot be read.</summary>
        private static int[] ReadRuntimeId(IUIAutomationElement element)
        {
            if (element == null) return null;
            IntPtr array;
            int hr;
            try
            {
                hr = element.GetRuntimeId(out array);
            }
            catch (Exception)
            {
                return null;
            }
            if (hr != 0 || array == IntPtr.Zero) return null;

            int[] parts = null;
            try
            {
                int lower;
                int upper;
                if (SafeArrayGetLBound(array, 1, out lower) != 0) return null;
                if (SafeArrayGetUBound(array, 1, out upper) != 0) return null;
                int count = upper - lower + 1;
                if (count <= 0) return null;
                parts = new int[count];
                for (int offset = 0; offset < count; offset += 1)
                {
                    int index = lower + offset;
                    int value;
                    if (SafeArrayGetElement(array, ref index, out value) != 0) return null;
                    parts[offset] = value;
                }
            }
            finally
            {
                SafeArrayDestroy(array);
            }
            return parts;
        }

        /// <summary>The canonical textual form: the parts joined by dots.</summary>
        internal static string FormatRuntimeId(int[] parts)
        {
            if (parts == null || parts.Length == 0) return "";
            string[] text = new string[parts.Length];
            for (int index = 0; index < parts.Length; index += 1) text[index] = parts[index].ToString();
            return string.Join(".", text);
        }

        /// <summary>Self-check: does UIA agree that this id denotes the same element as itself?</summary>
        internal static bool RuntimeIdComparesToItself(int[] parts)
        {
            if (parts == null || parts.Length == 0) return false;
            int same;
            try
            {
                if (automation.CompareRuntimeIds(parts, parts, out same) != 0) return false;
            }
            catch (Exception)
            {
                return false;
            }
            return same != 0;
        }

        /// <summary>
        /// Resolve a descriptor: read the element at its path, count how many elements share its
        /// automation id, and report the fields the comparison needs.
        /// Returns null when the window or the path cannot be read; the caller turns that into a refusal.
        /// </summary>
        public static DshWorker.WriterElement ResolveDescriptor(DshWorker.WriterElement descriptor) { return DshWorker.UiaCallHost.Run(()=>ResolveDescriptorCore(descriptor),5000); }
        private static DshWorker.WriterElement ResolveDescriptorCore(DshWorker.WriterElement descriptor)
        {
            if (descriptor == null) return null;
            long hwnd;
            if (!long.TryParse(descriptor.WindowHwnd, out hwnd) || hwnd == 0) return null;

            Init();
            if (!Available()) return null;
            IUIAutomationElement root;
            try
            {
                if (automation.ElementFromHandle(new IntPtr(hwnd), out root) != 0 || root == null) return null;
            }
            catch (Exception)
            {
                return null;
            }

            DshWorker.WriterElement element = null;
            IUIAutomationElement target = ElementAtPath(root, descriptor.Path, descriptor.View);
            if(target==null && string.IsNullOrEmpty(descriptor.Path) && !string.IsNullOrEmpty(descriptor.AutomationId)) { object[] rows;string error;target=Resolve(hwnd,descriptor.AutomationId,"","","",0,out rows,out error); }
            if (target != null)
            {
                element = new DshWorker.WriterElement();
                element.WindowHwnd = hwnd.ToString();
                object pid = Property(target, UIA_ProcessIdPropertyId, true);
                element.ProcessId = pid == null ? "" : pid.ToString();
                object controlType = Property(target, UIA_ControlTypePropertyId, true);
                element.ControlType = controlType == null ? "" : ControlTypeName(Convert.ToInt32(controlType));
                object automationId = Property(target, UIA_AutomationIdPropertyId, true);
                element.AutomationId = automationId == null ? "" : automationId.ToString();
                element.View = descriptor.View ?? "";
                int[] parts = ReadRuntimeId(target);
                element.RuntimeId = RuntimeIdComparesToItself(parts) ? FormatRuntimeId(parts) : "";
                // An element always has a position: when the descriptor did not carry a path, count it from the
                // window root in the same provider view. The path is part of the identity, not a label guess,
                // so leaving this blank would withhold half the evidence.
                element.Path = string.IsNullOrEmpty(descriptor.Path)
                    ? ReadPath(target, root, descriptor.View)
                    : descriptor.Path;
            }
            else if (!string.IsNullOrEmpty(descriptor.AutomationId))
            {
                // No usable path: the automation id alone is only good enough to *find candidates*, and
                // the comparison decides what that means. The count is reported so it can refuse loudly.
                element = new DshWorker.WriterElement();
                element.WindowHwnd = hwnd.ToString();
                element.View = descriptor.View ?? "";
                element.AutomationId = descriptor.AutomationId;
                element.Path = "";
            }
            if (element == null) return null;

            element.InstanceCount = string.IsNullOrEmpty(descriptor.AutomationId)
                ? (element.Path.Length == 0 ? 0 : 1)
                : CountByAutomationId(root, descriptor.View, descriptor.AutomationId, 20_000);
            return element;
        }

        /// <summary>Read the fields the COM layer can answer for one window.</summary>
        /// <param name="hwnd">Window handle whose root element is read.</param>
        /// <param name="providerView">The view the descriptor was recorded in; echoed so the host can compare.</param>
        /// <param name="instanceCount">How many elements the descriptor matched; 1 for a window root.</param>
        /// <returns>A filled element, or null when the window cannot be read.</returns>
        public static DshWorker.WriterElement ReadIdentity(long hwnd, string providerView, int instanceCount) { return DshWorker.UiaCallHost.Run(()=>ReadIdentityCore(hwnd,providerView,instanceCount),5000); }
        private static DshWorker.WriterElement ReadIdentityCore(long hwnd, string providerView, int instanceCount)
        {
            Init();
            if (!Available()) return null;
            IUIAutomationElement root;
            int hr;
            try
            {
                hr = automation.ElementFromHandle(new IntPtr(hwnd), out root);
            }
            catch (Exception)
            {
                return null;
            }
            if (hr != 0 || root == null) return null;

            DshWorker.WriterElement element = new DshWorker.WriterElement();
            element.WindowHwnd = hwnd.ToString();

            object pid = Property(root, UIA_ProcessIdPropertyId, true);
            element.ProcessId = pid == null ? "" : pid.ToString();

            object controlType = Property(root, UIA_ControlTypePropertyId, true);
            element.ControlType = controlType == null ? "" : ControlTypeName(Convert.ToInt32(controlType));

            object automationId = Property(root, UIA_AutomationIdPropertyId, true);
            element.AutomationId = automationId == null ? "" : automationId.ToString();

            element.View = providerView ?? "";
            element.InstanceCount = instanceCount < 0 ? 0 : instanceCount;

            // The runtime id is only reported when it can be read *and* UIA agrees with itself about it;
            // an id that fails the self-check would be a value the comparison cannot trust.
            int[] parts = ReadRuntimeId(root);
            element.RuntimeId = RuntimeIdComparesToItself(parts) ? FormatRuntimeId(parts) : "";

            // The root's own path is empty by definition: it is the window, not a child of it. Reading a
            // path for a deeper element is what ReadPath does; here there is nothing above the root.
            element.Path = "";
            return element;
        }
    }
}
