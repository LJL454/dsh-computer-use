// The `writerresolve` command: what the host calls when it needs the writer half to re-acquire an element.
//
// It is deliberately written against `IDictionary` only, not against the worker's script runtime, so it
// compiles on its own and cannot accidentally depend on a migrated function. The dispatch hook lives in
// `Program.cs` (the transport) rather than in the generated 700 KB file, because regenerating that file
// would drop the addition.
//
// Contract: args carry `windowHwnd`, `path`, `view`, `automationId`; the reply carries the eight fields
// of `WRITER_REQUIRED_FIELDS`. A read that cannot happen is refused by name - never an empty element.

using System;
using System.Collections;

namespace DshWorker
{
    public static class WriterCommand
    {
        /// <summary>Read one of the eight fields from the request arguments.</summary>
        private static string Field(object args, string name)
        {
            IDictionary map = args as IDictionary;
            if (map == null || !map.Contains(name)) return "";
            object value = map[name];
            return value == null ? "" : Convert.ToString(value);
        }

        /// <summary>Parse the handle; a value that is not a number is a changed target, not a zero handle.</summary>
        private static long ToHwnd(string text)
        {
            long parsed;
            if (!long.TryParse(text, out parsed) || parsed == 0) throw new InvalidOperationException("WRITER_TARGET_CHANGED");
            return parsed;
        }

        /// <summary>Run a resolve and return the reply map the host expects.</summary>
        /// <exception cref="InvalidOperationException">When the element cannot be read, with a named code.</exception>
        public static IDictionary Run(object args)
        {
            WriterElement descriptor = new WriterElement();
            descriptor.WindowHwnd = Field(args, "windowHwnd");
            descriptor.Path = Field(args, "path");
            descriptor.View = Field(args, "view");
            descriptor.AutomationId = Field(args, "automationId");
            descriptor.RuntimeId = Field(args, "runtimeId");

            if (descriptor.WindowHwnd == "")
            {
                throw new InvalidOperationException("WRITER_TARGET_CHANGED");
            }

            // An empty descriptor means "the window itself": the host uses that when it only has a handle and
            // wants the root element back. Without this branch the command answered WRITER_READER_UNAVAILABLE
            // even for a window that exists, which reads like a broken reader rather than an empty request.
            bool emptyDescriptor = descriptor.Path == "" && descriptor.AutomationId == "" && descriptor.RuntimeId == "";
            WriterElement observed = emptyDescriptor
                ? DshUia.Engine.ReadIdentity(ToHwnd(descriptor.WindowHwnd), descriptor.View, 0)
                : DshUia.Engine.ResolveDescriptor(descriptor);
            if (observed == null)
            {
                // Two different facts were sharing one code: "this build cannot read UIA at all" and "the tree
                // no longer has that element". The second one is about the *window*, so the host must re-observe
                // it; telling it the reader is unavailable would send it looking for a bug in this file.
                if (DshUia.Engine.Available()) throw new InvalidOperationException("WRITER_TARGET_CHANGED");
                throw new InvalidOperationException("WRITER_READER_UNAVAILABLE");
            }

            Hashtable reply = new Hashtable();
            reply["view"] = observed.View ?? "";
            reply["windowHwnd"] = observed.WindowHwnd ?? "";
            reply["processId"] = observed.ProcessId ?? "";
            reply["controlType"] = observed.ControlType ?? "";
            reply["instanceCount"] = observed.InstanceCount;
            reply["runtimeId"] = observed.RuntimeId ?? "";
            reply["automationId"] = observed.AutomationId ?? "";
            reply["path"] = observed.Path ?? "";
            reply["note"] = DshUia.Engine.ReadIdentityNote;
            return reply;
        }
    }
}
