// Tree path for the writer half - the last missing field of Engine.ReadIdentity.
//
// A path here means "which child of which child of the window root this element is", recorded from the
// **provider view the descriptor was taken in**. It is computed by walking parents and counting earlier
// siblings with the same walker, never by searching for a similar name: a path that can be re-derived
// from labels is not an identity.
//
// The COM interfaces needed for this are declared here rather than in `uiaComSource.cs`, because that
// file is generated: adding to it invites the next regeneration to drop the addition.
//
// Unverified on a live tree in this build: no interactive desktop session was available, so the code is
// backed by the compiler and by `native-stubs-contract-test.mjs` only. `ReadIdentityNote` says so.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace DshUia
{
    /// <summary>The slice of IUIAutomationTreeWalker this file needs (4042C624-389C-4AFC-A630-9DF854A541FC).</summary>
    [ComImport]
    [Guid("4042C624-389C-4AFC-A630-9DF854A541FC")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IUiaTreeWalker
    {
        [PreserveSig] int GetParentElement(IUIAutomationElement element, out IUIAutomationElement parent);
        [PreserveSig] int GetFirstChildElement(IUIAutomationElement element, out IUIAutomationElement first);
        [PreserveSig] int GetLastChildElement(IUIAutomationElement element, out IUIAutomationElement last);
        [PreserveSig] int GetNextSiblingElement(IUIAutomationElement element, out IUIAutomationElement next);
        [PreserveSig] int GetPreviousSiblingElement(IUIAutomationElement element, out IUIAutomationElement previous);
        [PreserveSig] int NormalizeElement(IUIAutomationElement element, out IUIAutomationElement normalized);
    }

    /// <summary>The tree walker, created from the automation object for the requested provider view.</summary>
    public static partial class Engine
    {
        /// <summary>Build the walker for a view: `raw` walks the raw tree, anything else the control tree.</summary>
        private static IUiaTreeWalker CreateWalker(string providerView)
        {
            IntPtr raw;
            try
            {
                if (string.Equals(providerView, "raw", StringComparison.OrdinalIgnoreCase))
                {
                    raw = automation.RawViewWalker;
                }
                else
                {
                    raw = automation.ControlViewWalker;
                }
            }
            catch (Exception)
            {
                return null;
            }
            if (raw == IntPtr.Zero) return null;
            try
            {
                return (IUiaTreeWalker)Marshal.GetObjectForIUnknown(raw);
            }
            catch (Exception)
            {
                return null;
            }
        }

        /// <summary>Are two element references the same element, according to UIA?</summary>
        private static bool AreSameElement(IUIAutomationElement left, IUIAutomationElement right)
        {
            if (left == null || right == null) return false;
            int same;
            try
            {
                if (automation.CompareElements(left, right, out same) != 0) return false;
            }
            catch (Exception)
            {
                return false;
            }
            return same != 0;
        }

        /// <summary>
        /// The element's position as child indices from the window root, e.g. "0>2>1".
        /// Returns an empty string when the path cannot be established; an invented path is worse than none.
        /// </summary>
        internal static string ReadPath(IUIAutomationElement element, IUIAutomationElement root, string providerView)
        {
            if (element == null || root == null) return "";
            IUiaTreeWalker walker = CreateWalker(providerView);
            if (walker == null) return "";

            List<int> indices = new List<int>();
            IUIAutomationElement current = element;
            for (int depth = 0; depth < 64; depth += 1)
            {
                IUIAutomationElement parent;
                if (walker.GetParentElement(current, out parent) != 0 || parent == null) return "";
                if (AreSameElement(parent, root)) break;

                int index = 0;
                bool found = false;
                IUIAutomationElement sibling;
                if (walker.GetFirstChildElement(parent, out sibling) == 0 && sibling != null)
                {
                    for (int step = 0; step < 4096; step += 1)
                    {
                        if (AreSameElement(sibling, current)) { found = true; break; }
                        index += 1;
                        IUIAutomationElement next;
                        if (walker.GetNextSiblingElement(sibling, out next) != 0 || next == null) break;
                        sibling = next;
                    }
                }
                if (!found) return "";
                indices.Insert(0, index);
                current = parent;
            }
            if (indices.Count == 0) return "";
            string[] text = new string[indices.Count];
            for (int offset = 0; offset < indices.Count; offset += 1) text[offset] = indices[offset].ToString();
            return string.Join(">", text);
        }
        /// <summary>
        /// The element at a `0>2>1` path below the root, or null when the path no longer leads anywhere.
        /// </summary>
        internal static IUIAutomationElement ElementAtPath(IUIAutomationElement root, string path, string providerView)
        {
            if (root == null || string.IsNullOrEmpty(path)) return null;
            IUiaTreeWalker walker = CreateWalker(providerView);
            if (walker == null) return null;

            string[] steps = path.Split('>');
            IUIAutomationElement current = root;
            for (int depth = 0; depth < steps.Length; depth += 1)
            {
                int wanted;
                if (!int.TryParse(steps[depth], out wanted) || wanted < 0) return null;

                IUIAutomationElement child;
                if (walker.GetFirstChildElement(current, out child) != 0 || child == null) return null;
                for (int index = 0; index < wanted; index += 1)
                {
                    IUIAutomationElement next;
                    if (walker.GetNextSiblingElement(child, out next) != 0 || next == null) return null;
                    child = next;
                }
                current = child;
            }
            return current;
        }

        /// <summary>
        /// How many elements below the root carry this automation id. Zero is a real answer.
        /// The walk is bounded so a pathological tree cannot turn a resolve into a timeout.
        /// </summary>
        internal static int CountByAutomationId(IUIAutomationElement root, string providerView, string automationId, int limit)
        {
            if (root == null || string.IsNullOrEmpty(automationId)) return 0;
            IUiaTreeWalker walker = CreateWalker(providerView);
            if (walker == null) return 0;

            int count = 0;
            int visited = 0;
            Queue<IUIAutomationElement> pending = new Queue<IUIAutomationElement>();
            pending.Enqueue(root);
            while (pending.Count > 0 && visited < limit)
            {
                IUIAutomationElement parent = pending.Dequeue();
                IUIAutomationElement child;
                if (walker.GetFirstChildElement(parent, out child) != 0 || child == null) continue;
                for (int step = 0; step < 4096; step += 1)
                {
                    visited += 1;
                    object id = Property(child, UIA_AutomationIdPropertyId, true);
                    if (id != null && string.Equals(id.ToString(), automationId, StringComparison.Ordinal)) count += 1;
                    pending.Enqueue(child);
                    IUIAutomationElement next;
                    if (walker.GetNextSiblingElement(child, out next) != 0 || next == null) break;
                    child = next;
                }
                if (pending.Count > 20_000) break;
            }
            return count;
        }
    }
}
