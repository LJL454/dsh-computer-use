// Capture-session reuse - the decision rules, implemented, plus the buffer stub.
//
// The host rules are in `internal/capture-session.mjs`; the seven reasons to reopen are listed there and
// in `internal/reuse-acceptance.mjs`. `ReuseDecide` below is the same rule set in C#, in the same order,
// so the two halves cannot disagree about *why* a buffered frame was dropped: a test compiles this file
// with a nine-case host and requires the same codes the JS side produces.
//
// What is still not implemented is the **buffer**: `ReuseSupported()` stays false and `Open`/`Close` are
// absent, because keeping a D3D texture alive per window is exactly the pixel work P0-1 has not
// finished. Deciding without buffering is useful on its own - it makes the reasons testable - but it must
// not be reported as "reuse is on".
//
// Order matters and is the same as the JS: no session, after a write, idle too long, other window,
// epoch advanced, geometry changed, DPI changed, region wanted, then reuse.

using System;

namespace DshWorker
{
    /// <summary>Named refusals for the reuse half.</summary>
    public static class ReuseCodes
    {
        public const string NotEvaluated = "REUSE_NOT_EVALUATED";
        public const string SessionTableUnavailable = "REUSE_SESSION_TABLE_UNAVAILABLE";
        public const string Ok = "REUSE_OK";
        public const string NewSession = "REUSE_NEW_SESSION";
        public const string GeometryChanged = "REUSE_GEOMETRY_CHANGED";
        public const string DpiChanged = "REUSE_DPI_CHANGED";
        public const string EpochAdvanced = "REUSE_EPOCH_ADVANCED";
        public const string RegionRestricted = "REUSE_REGION_RESTRICTED";
        public const string AfterWrite = "REUSE_AFTER_WRITE";
    }

    /// <summary>A buffered session, as the host describes it.</summary>
    public sealed class ReuseSession
    {
        public long Hwnd;
        public long X;
        public long Y;
        public long Width;
        public long Height;
        public string Dpi = "";
        public long Epoch;
        public double LastUsedAt;
        public bool Region;
    }

    /// <summary>A request that would like to use the buffer.</summary>
    public sealed class ReuseRequest
    {
        public long Hwnd;
        public long X;
        public long Y;
        public long Width;
        public long Height;
        public string Dpi = "";
        public long Epoch;
        public bool NeedsRegion;
        public bool AfterWrite;
    }

    /// <summary>The session-reuse surface (plan P1-2 C2).</summary>
    public static class CaptureSessionBackend
    {
        /// <summary>The seven reasons to reopen, as the host names them.</summary>
        public static string[] ReuseReasons()
        {
            return new string[]
            {
                "REUSE_OK",
                "REUSE_NEW_SESSION",
                "REUSE_GEOMETRY_CHANGED",
                "REUSE_DPI_CHANGED",
                "REUSE_EPOCH_ADVANCED",
                "REUSE_REGION_RESTRICTED",
                "REUSE_AFTER_WRITE"
            };
        }

        /// <summary>Whether this build keeps a buffer at all. It does not: deciding is not buffering.</summary>
        public static bool ReuseSupported()
        {
            return false;
        }

        /// <summary>Why it cannot, when it cannot.</summary>
        public static string ReuseUnavailableReason()
        {
            return ReuseCodes.SessionTableUnavailable;
        }

        /// <summary>
        /// May the buffered frame answer this request? Returns one of the seven codes; never throws.
        /// `now` and `reuseWindowMs` are arguments so the rule is testable without a clock.
        /// </summary>
        public static string ReuseDecide(ReuseSession session, ReuseRequest request, double now, double reuseWindowMs)
        {
            if (session == null || request == null) return ReuseCodes.NewSession;
            if (request.AfterWrite) return ReuseCodes.AfterWrite;
            if (now - session.LastUsedAt > reuseWindowMs) return ReuseCodes.NewSession;
            if (session.Hwnd != request.Hwnd) return ReuseCodes.NewSession;
            if (session.Epoch != request.Epoch) return ReuseCodes.EpochAdvanced;
            if (session.Width != request.Width || session.Height != request.Height) return ReuseCodes.GeometryChanged;
            if (session.X != request.X || session.Y != request.Y) return ReuseCodes.GeometryChanged;
            if (!Same(session.Dpi, request.Dpi)) return ReuseCodes.DpiChanged;
            if (request.NeedsRegion && !session.Region) return ReuseCodes.RegionRestricted;
            return ReuseCodes.Ok;
        }

        private static bool Same(string left, string right)
        {
            string a = left ?? "";
            string b = right ?? "";
            return string.Equals(a, b, StringComparison.Ordinal);
        }
    }
}
