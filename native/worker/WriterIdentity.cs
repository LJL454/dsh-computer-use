// Writer-side identity re-acquisition - the comparison rules, implemented, plus the reader stub.
//
// The host contract is `internal/writer-identity.mjs`. The comparison below is the same rule set in C#,
// so the two halves cannot disagree about *why* an element was refused: a test compiles this file with
// a small host, runs the nine fixtures through it, and requires the same codes the JS side produces.
//
// What is still not implemented is the *reading*: `WriterResolve()` has no UIA reader behind it and
// says so (`WRITER_NOT_IMPLEMENTED`). Comparing is cheap and can be proved; reading needs the live tree.
//
// Rules, in the order the host applies them:
//   1. a descriptor taken from a pruned display row is refused outright;
//   2. the provider view must match (a path from a filtered view is not the tree path);
//   3. window and process must match;
//   4. zero candidates -> NOT_FOUND; several -> AMBIGUOUS (two different refusals);
//   5. a runtime id in the descriptor must come back and be equal;
//   6. without one, only the declared substitute fields may stand in, and every one must match.

using System;
using System.Collections.Generic;

namespace DshWorker
{
    /// <summary>Named refusals for the writer half. Silence is not one of them.</summary>
    public static class WriterCodes
    {
        public const string NotImplemented = "WRITER_NOT_IMPLEMENTED";
        public const string ReaderUnavailable = "WRITER_READER_UNAVAILABLE";
        public const string Ok = "OK";
    }

    /// <summary>What a comparison needs to know about one element.</summary>
    public sealed class WriterElement
    {
        public string RuntimeId = "";
        public string AutomationId = "";
        public string ControlType = "";
        public string WindowHwnd = "";
        public string ProcessId = "";
        public string View = "";
        public string Path = "";
        public int InstanceCount = 1;
        public bool PrunedFromDisplay = false;
        public string[] IdentityFallback = new string[0];
    }

    /// <summary>The writer-side identity surface (plan P1-4 / R5).</summary>
    public static class WriterIdentityBackend
    {
        /// <summary>The fields the host needs from a re-acquisition; must match WRITER_REQUIRED_FIELDS.</summary>
        public static string[] WriterRequiredFields()
        {
            return new string[]
            {
                "view",
                "windowHwnd",
                "processId",
                "controlType",
                "instanceCount",
                "runtimeId",
                "automationId",
                "path"
            };
        }

        /// <summary>Whether this build can report a runtime id at all.</summary>
        public static bool WriterRuntimeIdSupported()
        {
            return false;
        }

        /// <summary>Why reading cannot happen yet.</summary>
        public static string WriterUnavailableReason()
        {
            return WriterCodes.ReaderUnavailable;
        }

        /// <summary>Read one element in-process. Not implemented: no UIA reader is attached yet.</summary>
        public static WriterElement WriterResolve(WriterElement descriptor)
        {
            WriterElement observed = DshUia.Engine.ResolveDescriptor(descriptor);
            if (observed == null) throw new NotSupportedException(WriterCodes.ReaderUnavailable);
            return observed;
        }

        /// <summary>Compare a committed descriptor with what was observed. Returns the host's code.</summary>
        public static string WriterCompare(WriterElement descriptor, WriterElement observed)
        {
            if (descriptor == null || observed == null) return "WRITER_FALLBACK_INCOMPLETE";
            if (descriptor.PrunedFromDisplay) return "WRITER_PRUNED_DESCRIPTOR";

            if (!Same(observed.View, descriptor.View) || string.IsNullOrEmpty(descriptor.View)) return "WRITER_VIEW_MISMATCH";
            if (!Same(observed.WindowHwnd, descriptor.WindowHwnd) || !Same(observed.ProcessId, descriptor.ProcessId)) return "WRITER_TARGET_CHANGED";

            if (observed.InstanceCount > 1) return "WRITER_AMBIGUOUS";
            if (observed.InstanceCount == 0) return "WRITER_NOT_FOUND";

            if (!string.IsNullOrEmpty(descriptor.RuntimeId))
            {
                if (string.IsNullOrEmpty(observed.RuntimeId)) return "WRITER_NO_RUNTIME_ID";
                if (!Same(observed.RuntimeId, descriptor.RuntimeId)) return "WRITER_RUNTIME_ID_MISMATCH";
                return WriterCodes.Ok;
            }

            string[] fallback = descriptor.IdentityFallback ?? new string[0];
            if (fallback.Length == 0) return "WRITER_NO_RUNTIME_ID";
            for (int index = 0; index < fallback.Length; index += 1)
            {
                string field = fallback[index];
                if (field == "automationId")
                {
                    if (!Same(observed.AutomationId, descriptor.AutomationId)) return "WRITER_FALLBACK_INCOMPLETE";
                }
                else if (field == "controlType")
                {
                    if (!Same(observed.ControlType, descriptor.ControlType)) return "WRITER_FALLBACK_INCOMPLETE";
                }
                else if (field == "path")
                {
                    if (string.IsNullOrEmpty(descriptor.Path) || !Same(observed.Path, descriptor.Path)) return "WRITER_FALLBACK_INCOMPLETE";
                }
                else
                {
                    return "WRITER_FALLBACK_INCOMPLETE";
                }
            }
            return WriterCodes.Ok;
        }

        private static bool Same(string left, string right)
        {
            string a = left ?? "";
            string b = right ?? "";
            return a.Length > 0 && string.Equals(a, b, StringComparison.Ordinal);
        }
    }
}
