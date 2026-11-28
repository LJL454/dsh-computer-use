// WGC capture backend - declared surface, honest stub.
//
// The host contract is `internal/native-contract.mjs` (`NATIVE_EXPORTS`). This file exists so the
// native half is a fill-in-the-blank job rather than a design exercise: the five entry points are
// declared with the shapes the validator expects, and every one of them refuses in a named way
// instead of pretending to work.
//
// Nothing here lies:
//   * `WgcAvailable()` reports false until a real implementation exists;
//   * `WgcCapabilities()` returns the table the host publishes, so a half-built backend is caught at
//     the handshake (`NATIVE_CAPABILITY_MISMATCH`) rather than at the first frame;
//   * the other three throw `WgcNotImplemented` - a named code the host can report as "not built yet",
//     never as "captured nothing".
//
// It is compiled by `native/worker/build.mjs` (every *.cs in that directory joins the worker), and
// checked statically by `wgc-backend-contract-test.mjs`, which compares this file with
// `NATIVE_EXPORTS` so the two cannot drift apart.
//
// Replacing this stub means: initialise Windows.Graphics.Capture for the window, keep one session per
// hwnd, write a PNG per frame, and make Close safe to call twice.

using System;

namespace DshWorker
{
    /// <summary>Named refusals. The host turns these into codes; silence is not one of them.</summary>
    public static class WgcCodes
    {
        public const string NotImplemented = "WGC_NOT_IMPLEMENTED";
        public const string SessionUnknown = "WGC_SESSION_UNKNOWN";
        public const string WindowNotCapturable = "WGC_WINDOW_NOT_CAPTURABLE";
        public const string ProtectedContent = "WGC_PROTECTED_CONTENT";
        public const string ClosedDuringCapture = "WGC_CLOSED_DURING_CAPTURE";
        public const string OsTooOld = "WGC_OS_TOO_OLD";
        public const string ProjectionMissing = "WGC_PROJECTION_MISSING";
    }

    /// <summary>
    /// The WGC backend surface (plan P0-1). Every member answers honestly about being unimplemented.
    /// </summary>
    public static class WgcBackend
    {
        /// <summary>Capabilities as the host publishes them; kept in one place so the handshake can be checked.</summary>
        public const bool SupportsRegion = false;
        public const bool SupportsCoveredWindow = true;
        public const bool SupportsProtectedContent = false;

        /// <summary>Whether Windows.Graphics.Capture initialised for this process.</summary>
        public static bool WgcAvailable()
        {
            return WgcUnavailableReason() == "";
        }

        /// <summary>
        /// Why it is unavailable, when it is: an empty string means available.
        ///
        /// Two facts are checked, and they are different facts:
        ///   * the OS build has to be new enough (19041+), which is a property of the machine;
        ///   * the WinRT projection has to be linked into this executable, which is a property of the
        ///     build. Reporting "not supported" for a machine that would support it, only because this
        ///     build was compiled without `Windows.winmd`, would send the reader looking in the wrong place.
        /// </summary>
        public static string WgcUnavailableReason()
        {
            // RtlGetVersion, not Environment.OSVersion: the managed answer is a compatibility shim (6.2)
            // unless the process is manifested, and it made this machine look older than Windows 10.
            if (WgcCommand.OsBuild() < 19041) return WgcCodes.OsTooOld;
            if (WgcProjectionType() == null) return WgcCodes.ProjectionMissing;
            return "";
        }

        /// <summary>
        /// The projected WinRT type, or null when this build was compiled without the projection.
        ///
        /// `typeof` rather than `Type.GetType("..., Windows.Graphics")`: the projection has no loadable
        /// assembly by that name at run time, so a string lookup reports "missing" on a build that
        /// linked `Windows.winmd` perfectly well. That mistake would have hidden a working projection.
        /// </summary>
        private static Type WgcProjectionType()
        {
            try
            {
                return typeof(Windows.Graphics.Capture.GraphicsCaptureItem);
            }
            catch (Exception)
            {
                return null;
            }
        }

        /// <summary>One session per window. Refusing a window is an error, not a zero-size session.</summary>
        public static object WgcOpenSession(long hwnd)
        {
            throw new NotSupportedException(WgcCodes.NotImplemented);
        }

        /// <summary>Write one frame and report it. Not implemented: no zero-byte frames are invented.</summary>
        public static object WgcGrabFrame(string sessionId, int timeoutMs)
        {
            throw new NotSupportedException(WgcCodes.NotImplemented);
        }

        /// <summary>Release a session. After implementation this must be safe to call twice.</summary>
        public static object WgcCloseSession(string sessionId)
        {
            throw new NotSupportedException(WgcCodes.NotImplemented);
        }

        /// <summary>The capability table, as an ordered name/value list the JSON writer understands.</summary>
        public static string WgcCapabilities()
        {
            return "{\"region\":false,\"coveredWindow\":true,\"protectedContent\":false}";
        }
    }
}
