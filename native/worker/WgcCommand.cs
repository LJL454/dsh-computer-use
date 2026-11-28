// The WGC commands the worker answers (plan P0-1 transport).
//
// Dispatched from `Program.cs` before the generated handler table, for the same reason as
// `WriterCommand`: the generated file can be regenerated at any time, and a command that exists in a
// regenerable file is a command that can vanish.
//
// Commands:
//   wgcavail  -> { available, reason, device }
//   wgccaps   -> { available, reason, capabilities }
//   wgcopen   -> { sessionId, width, height }   (args: hwnd)
//   wgcgrab   -> { path, width, height, bytes } (args: sessionId, timeoutMs, path)  writes the PNG itself
//   wgcclose  -> { released }                   (args: sessionId)  safe to call twice
//
// Every refusal is a named code with `ok:false`, never a zero-size success: a caller that receives
// {width:0,height:0} cannot tell "capture failed" from "the window is empty".

using System;
using System.Collections.Generic;
using System.IO;

namespace DshWorker
{
    /// <summary>The five WGC entry points, plus the session table they share.</summary>
    public static class WgcCommand
    {
        private const string SessionMissing = "WGC_SESSION_UNKNOWN";
        private const string CaptureFailed = "WGC_CAPTURE_FAILED";

        private static readonly Dictionary<long, WgcCapture> Sessions = new Dictionary<long, WgcCapture>();
        private static long lastSessionId;
        private static long deviceGeneration = 1;
        private static bool injectDeviceLoss = Environment.GetEnvironmentVariable("DSH_NATIVE_TEST_DEVICE_LOSS")=="1";
        private static readonly Dictionary<long,long> Windows = new Dictionary<long,long>();
        private static object graphicsDevice;

        /// <summary>
        /// Plan 7.11: the **owner gate** for the device/session tables. The shared state behind
        /// `Sessions`/`Windows`/`lastSessionId`/`graphicsDevice`/`deviceGeneration` used to avoid
        /// concurrent access only because there was a "single slot"; now the tables have explicit
        /// ownership: only the holder of this gate may create/replace/destroy the device and the
        /// sessions (short operations). The real device work is serialised by the session's own
        /// `Sync`; CPU encoding holds neither this gate nor the session lock -- A's encoding and B's
        /// capture can therefore overlap.
        ///
        /// Lock order is fixed: deviceGate then WgcCapture.Sync, never the reverse.
        /// </summary>
        private static readonly object deviceGate = new object();
        /// <summary>The generation a grab started under, so a rebuilt device is visible at publish time.</summary>
        private static long GenerationSnapshot() { lock (deviceGate) { return deviceGeneration; } }

        [System.Runtime.InteropServices.DllImport("ntdll.dll")]
        private static extern int RtlGetVersion(ref OsVersionInfo version);

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        private struct OsVersionInfo
        {
            public int Size;
            public int Major;
            public int Minor;
            public int Build;
            public int Platform;
            [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 128)]
            public string ServicePack;
        }

        /// <summary>
        /// The real OS build. `Environment.OSVersion` reports the compatibility shim (6.2) on .NET Framework
        /// unless the process is manifested, which made every machine look older than 19041.
        /// </summary>
        public static int OsBuild()
        {
            try
            {
                OsVersionInfo info = new OsVersionInfo();
                info.Size = System.Runtime.InteropServices.Marshal.SizeOf(typeof(OsVersionInfo));
                if (RtlGetVersion(ref info) == 0 && info.Build > 0) return info.Build;
            }
            catch (Exception)
            {
                // fall back to the managed answer: wrong, but not zero
            }
            return Environment.OSVersion.Version.Build;
        }

        private static object Device(out string error)
        {
            lock (deviceGate)
            {
                error = "";
                if (graphicsDevice != null) return graphicsDevice;
                string why;
                object created;
                if (!WgcDevice.TryCreateDevice(out created, out why))
                {
                    error = why;
                    return null;
                }
                graphicsDevice = created;
                return graphicsDevice;
            }
        }

        /// <summary>True when this build and this machine can capture at all, with the reason when not.</summary>
        public static Dictionary<string, object> Availability()
        {
            string reason = WgcBackend.WgcUnavailableReason();
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["available"] = reason == "";
            reply["reason"] = reason;
            return reply;
        }

        public static Dictionary<string, object> Capabilities()
        {
            Dictionary<string, object> reply = Availability();
            Dictionary<string, object> caps = new Dictionary<string, object>();
            // The table the host publishes (`capture-backend.mjs`): a real frame source can serve a window
            // that is covered, cannot serve a region, and cannot read protected content.
            caps["region"] = false;
            caps["coveredWindow"] = reply["available"];
            caps["protectedContent"] = false;
            reply["capabilities"] = caps;
            return reply;
        }

        public static Dictionary<string, object> Run(string command, object args)
        {
            System.Collections.IDictionary map = args as System.Collections.IDictionary;
            switch (command)
            {
                case "wgcavail": return Availability();
                case "wgccaps": return Capabilities();
                case "wgcopen": var opened=Open(map);if(opened.ContainsKey("error") && DeviceLost(Convert.ToString(opened["error"]))){ResetDevice();opened=Open(map);opened["deviceRebuilt"]=true;}return opened;
                case "wgcfresh": return Fresh(map);
                case "wgcgrab": return Grab(map);
                case "wgcclose": return Close(map);
                default:
                    Dictionary<string, object> unknown = new Dictionary<string, object>();
                    unknown["ok"] = false;
                    unknown["error"] = "WGC_UNKNOWN_COMMAND " + command;
                    return unknown;
            }
        }

        private static string Text(System.Collections.IDictionary map, string name)
        {
            if (map == null || !map.Contains(name) || map[name] == null) return "";
            return Convert.ToString(map[name], System.Globalization.CultureInfo.InvariantCulture) ?? "";
        }

        private static long Number(System.Collections.IDictionary map, string name, long fallback)
        {
            string text = Text(map, name);
            long parsed;
            return long.TryParse(text, out parsed) ? parsed : fallback;
        }

        private static Dictionary<string, object> Open(System.Collections.IDictionary map)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            string reason = WgcBackend.WgcUnavailableReason();
            if (reason != "")
            {
                reply["ok"] = false;
                reply["error"] = reason;
                return reply;
            }

            // Opening is a device operation: it creates the device, the item, the pool and the session, and
            // it publishes them in the tables. Only the owner does that, one at a time.
            lock (deviceGate)
            {
                string deviceError;
                object device = Device(out deviceError);
                if (device == null)
                {
                    reply["ok"] = false;
                    reply["error"] = deviceError;
                    return reply;
                }

                string openError;
                WgcCapture capture = WgcCapture.Open(Number(map, "hwnd", 0), device, out openError);
                if (capture == null)
                {
                    reply["ok"] = false;
                    reply["error"] = openError;
                    return reply;
                }

                string startError;
                if (!capture.Start(out startError))
                {
                    capture.Dispose();
                    reply["ok"] = false;
                    reply["error"] = startError;
                    return reply;
                }

                long id = lastSessionId + 1;
                lastSessionId = id;
                // Generation and session are written as a pair inside the same deviceGate critical section:
                // the generation reported in the reply is the one the session was built under.
                capture.DeviceGeneration = deviceGeneration;
                Sessions[id] = capture;
                Windows[id] = capture.Hwnd;
                reply["ok"] = true;
                reply["sessionId"] = id;
                reply["width"] = capture.Width;
                reply["height"] = capture.Height;
                return reply;
            }
        }

        internal static bool DeviceLost(string error) {
            string s=error ?? "";
            return s.Contains("887A0005") || s.Contains("887A0006") || s.Contains("887A0007") || s.Contains("887A0020");
        }
        private static void ResetDevice() {
            // The wgcopen cold path has no "generation this request saw"; that is equivalent to "rebuild
            // once no matter which generation is current".
            ResetDeviceIfCurrent(long.MinValue);
        }
        /// <summary>
        /// Plan 6.4: a lost device is rebuilt once, and only for the **generation this request observed**.
        /// The whole body runs inside `deviceGate`, so "the current generation" and the "session table"
        /// are one and the same snapshot pair: a generation that already moved means another request
        /// rebuilt, so its finished result is reused -- no repeated Dispose, no second device (one
        /// invalidation, one rebuild).
        ///
        /// At most one recovery per request is guaranteed by the call sites; "the window really closed /
        /// plain cancellation" does not come through here.
        /// </summary>
        internal static void ResetDeviceIfCurrent(long generationSeen) {
            lock (deviceGate) {
                if (deviceGeneration != generationSeen) return;
                foreach(var old in Sessions.Values) if(old!=null)old.Dispose();
                Sessions.Clear();
                var oldDevice=graphicsDevice;graphicsDevice=null;
                var disposable=oldDevice as IDisposable;if(disposable!=null)disposable.Dispose();
                deviceGeneration++;
            }
        }
        /// <summary>Session-table lookup (short lock, only takes the reference; serialising the session itself is the job of `WgcCapture.Sync`).</summary>
        private static WgcCapture FindSession(long id) {
            lock (deviceGate) { WgcCapture capture; return Sessions.TryGetValue(id,out capture)?capture:null; }
        }
        /// <summary>
        /// Reopen one session (cold start or recovery). Inside `deviceGate` the current table is looked at
        /// first: if somebody else already built a capture for the same id (a different object from
        /// `expected`), that one is used and the freshly built object is **not** overwritten; a new
        /// capture and the generation it belongs to are written as a pair in this critical section.
        /// `expected` is the old session this request replaces (null when there is none); it is disposed
        /// once the replacement succeeded.
        /// </summary>
        private static WgcCapture Reopen(long id, WgcCapture expected, out string error) {
            error="";
            lock (deviceGate) {
                long hwnd;if(!Windows.TryGetValue(id,out hwnd)){error=SessionMissing;return null;}
                WgcCapture current;
                if(Sessions.TryGetValue(id,out current)&&current!=null&&!Object.ReferenceEquals(current,expected))return current;
                object device=Device(out error);if(device==null)return null;
                var capture=WgcCapture.Open(hwnd,device,out error);if(capture==null)return null;
                capture.DeviceGeneration=deviceGeneration;
                if(!capture.Start(out error)){capture.Dispose();return null;}
                Sessions[id]=capture;
                if(expected!=null&&!Object.ReferenceEquals(expected,capture))expected.Dispose();
                return capture;
            }
        }

        private static bool Flag(System.Collections.IDictionary map, string name)
        {
            string text = Text(map, name);
            return text == "true" || text == "True" || text == "1";
        }

        /// <summary>
        /// Is there a new frame since the last delivery, and what is the source's frame time? (S2)
        ///
        /// `hasNewFrame:false` is the only evidence this command provides: it means no frame arrived in
        /// the pool inside `waitMs`. Turning that into "the pixels are reusable" is the host's decision,
        /// which also needs the age and the write ledger: a window can look identical and still be a
        /// different frame.
        /// </summary>
        private static Dictionary<string, object> Fresh(System.Collections.IDictionary map)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            long id = Number(map, "sessionId", 0);
            WgcCapture capture = FindSession(id);
            if (capture == null)
            {
                reply["ok"] = false;
                reply["error"] = SessionMissing;
                return reply;
            }
            int wait = (int)Number(map, "waitMs", 0);
            // Plan 5.1: the freshness probe also waits under this request's own cancel/deadline
            // semantics (`wgcfresh` consumes the frame pool and maintains pending, so it still goes
            // through the session Sync, but a shared cancel file no longer hits it by mistake).
            Action check = CaptureGate.Begin((int)Number(map, "timeoutMs", 0));
            long frameTime;
            int width;
            int height;
            string error;
            bool hasNewFrame = capture.TryPeekFrame(wait, check, out frameTime, out width, out height, out error);
            reply["ok"] = error == "";
            if (error != "") reply["error"] = error;
            reply["hasNewFrame"] = hasNewFrame;
            reply["frameTime"] = frameTime;
            reply["lastFrameTime"] = capture.LastFrameTime;
            reply["width"] = width;
            reply["height"] = height;
            reply["started"] = capture.Started;
            return reply;
        }

        private static Dictionary<string, object> Grab(System.Collections.IDictionary map)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            var clock = System.Diagnostics.Stopwatch.StartNew();
            RequestContext ctx = RequestContext.Current;

            long id = Number(map, "sessionId", 0);
            string path = Text(map, "path");
            if (path == "")
            {
                reply["ok"] = false;
                reply["error"] = CaptureFailed + " no path was given";
                return reply;
            }

            // This request's own image policy: it travels with the call instead of being read back out of
            // a process-wide field that a concurrent request would have overwritten (plan 6.5).
            ImageRequest request = ImageRequest.FromArgs(map, "png", 90);
            int timeout = (int)Number(map, "timeoutMs", 5000);
            if (timeout <= 0) timeout = 5000;

            // Plan 5.1: one request starts its clock exactly once. Cancellation/deadline both follow that
            // one clock (`CaptureGate.Begin` has already tightened this request's ctx budget in), and the
            // shared cancel file is no longer consulted -- cancelling A cannot hit an in-flight B.
            Action check = CaptureGate.Begin(timeout);
            long generationAtStart = GenerationSnapshot();
            // The frame wait ends a little before the request deadline: the remaining margin is for writing
            // the cache and publishing when there is no new frame (see FrameWaitMs).
            int frameWait = FrameWaitMs(timeout);

            WgcCapture capture = FindSession(id);
            if (capture == null)
            {
                string coldError;
                capture = Reopen(id, null, out coldError);
                if (capture == null)
                {
                    reply["ok"] = false;
                    reply["error"] = coldError;
                    return reply;
                }
            }

            // This request's own output sink: encode into the temp file only, then Commit on the coordinator
            // thread inside the publish callback (plan 5.4).
            using (CaptureOutput output = CaptureOutput.Create(path, ctx != null ? ctx.Id : 0))
            {
                // S2: the caller saying "reuse" is only an **intent**; whether reuse is possible is decided
                // by the current state inside the session lock (frame time, encoding policy, cache age and
                // the zero-wait probe of the frame pool), never by an earlier check of another command.
                if (Flag(map, "reuse"))
                {
                    WgcGrabResult reusedResult;
                    string reuseError;
                    if (capture.TryReusePng(output.TempPath, request, Number(map, "frameTime", 0), Number(map, "maxAgeMs", 0), false, true, false, check, out reusedResult, out reuseError))
                        return DeliverReuse(reply, output, reusedResult, request, check, clock);
                    reply["reuseRefused"] = reuseError;
                }

                WgcGrabResult result = null;
                string error;
                bool saved;
                if (injectDeviceLoss)
                {
                    injectDeviceLoss = false;
                    error = "WGC_DEVICE_LOST 0x887A0005 (injected)";
                    saved = false;
                }
                else saved = capture.TrySaveFramePng(output.TempPath, frameWait, request, check, out result, out error);

                // At most one recovery per request (plan 6.4): if the generation already changed, reuse the
                // rebuild another request completed; otherwise rebuild once. A changed frame-pool geometry
                // only needs the session reopened at the new size (no device rebuild), and the next round
                // asks for its pixel budget at the new size.
                if (!saved && NeedsRecovery(error))
                {
                    check();
                    if (DeviceLost(error)) ResetDeviceIfCurrent(generationAtStart);
                    string reopenError;
                    WgcCapture reopened = Reopen(id, capture, out reopenError);
                    if (reopened == null)
                    {
                        error = reopenError;
                    }
                    else
                    {
                        capture = reopened;
                        int left = Math.Max(1, frameWait - (int)clock.ElapsedMilliseconds);
                        saved = capture.TrySaveFramePng(output.TempPath, left, request, check, out result, out error);
                    }
                }

                if (saved && result != null)
                {
                    reply["deviceRebuilt"] = GenerationSnapshot() != generationAtStart;
                    return Deliver(reply, output, result, generationAtStart, check, clock);
                }

                // Cancellation/timeout have already been thrown upwards (no catch here); reaching this line
                // means only "no new frame" or a real failure. The stale fallback is allowed only while the
                // request is **not cancelled and not timed out** (plan 5.1); otherwise it fails as-is instead
                // of passing off an old cache. This fallback relaxes "the encoding policy is exactly equal":
                // as long as region/scale cover the same picture and both size and bytes are within this
                // request's limits, the old image is delivered and marked explicitly in the reply with
                // policyAdjusted + cacheNote (a caller-named reuse does not qualify).
                check();
                WgcGrabResult staleResult;
                string staleError;
                if (capture.TryReusePng(output.TempPath, request, 0, 0, true, false, true, check, out staleResult, out staleError))
                {
                    reply["waitedMs"] = clock.ElapsedMilliseconds;
                    reply["nothingNew"] = error;
                    reply["deviceRebuilt"] = GenerationSnapshot() != generationAtStart;
                    return DeliverReuse(reply, output, staleResult, request, check, clock);
                }
                reply["ok"] = false;
                reply["error"] = error == "" ? CaptureFailed : error;
                if (staleError != null && staleError != "") reply["cacheNote"] = staleError;
                reply["deviceRebuilt"] = GenerationSnapshot() != generationAtStart;
                reply["captureSpanMs"] = clock.ElapsedMilliseconds;
                return reply;
            }
        }

        /// <summary>
        /// Plan 5.1: the frame wait ends a little before the request deadline (at most 500 ms earlier, at
        /// least 1 ms reserved). The remaining margin is for writing the cached bytes out when "the source
        /// has no new frame" and publishing them on the coordinator thread, instead of letting a legitimate
        /// stale answer run into its own deadline.
        /// </summary>
        private static int FrameWaitMs(int timeoutMs)
        {
            int reserve = Math.Min(500, Math.Max(1, timeoutMs / 10));
            return Math.Max(1, timeoutMs - reserve);
        }

        /// <summary>Only a lost device or a changed frame-pool geometry is worth one retry; an ordinary failure (window closed, encoding failed) is not retried.</summary>
        private static bool NeedsRecovery(string error)
        {
            string text = error ?? "";
            return DeviceLost(text) || text.Contains("WGC_GEOMETRY_MISMATCH");
        }

        /// <summary>
        /// Plan 5.4: the reply's path is `FinalPath`, and the temp file is committed only inside the publish
        /// callback; `using`/finally owns the cleanup. The callback checks once more: a request refused
        /// before the coordinator thread runs it leaves no committed file behind.
        /// </summary>
        private static void Publish(Dictionary<string, object> reply, CaptureOutput output, Action check)
        {
            reply["path"] = output.FinalPath;
            Program.PublishCaptureOutput(() =>
            {
                if (check != null) check();
                output.Commit();
                reply["path"] = output.FinalPath;
            });
        }

        /// <summary>Bytes actually written out (disk is the source of truth: the encoding result may have been replaced atomically).</summary>
        private static long WrittenBytes(CaptureOutput output, WgcGrabResult result)
        {
            try { return new FileInfo(output.TempPath).Length; }
            catch (Exception) { return result != null && result.EncodedBytes != null ? result.EncodedBytes.Length : 0; }
        }

        /// <summary>
        /// The receipt for a real capture: **built only from this call's result** (plan 6.1). Reading
        /// `capture.LastEncoding` / `capture.LastFrameTime` after a successful return is forbidden:
        /// another request can overwrite them between the two reads.
        /// </summary>
        private static Dictionary<string, object> Deliver(Dictionary<string, object> reply, CaptureOutput output, WgcGrabResult result, long generationAtStart, Action check, System.Diagnostics.Stopwatch clock)
        {
            // Plan 7.13: the pixels are already copied to the CPU, so this frame is still deliverable; but if
            // the device was rebuilt between "the copy finished" and "publish", say plainly that this is a
            // sample from the previous generation, rather than letting the caller believe it came from the
            // device that was just built.
            reply["deviceRebuiltDuringCapture"] = GenerationSnapshot() != generationAtStart;
            reply["captureGeneration"] = generationAtStart;
            reply["ok"] = true;
            reply["width"] = result.SourceWidth;
            reply["height"] = result.SourceHeight;
            reply["encodedWidth"] = result.EncodedWidth;
            reply["encodedHeight"] = result.EncodedHeight;
            reply["frameTime"] = result.FrameTime;
            reply["sampledAtUnixMs"] = result.SampledAtUnixMs;
            reply["reused"] = false;
            reply["stale"] = false;
            reply["policyAdjusted"] = false;
            reply["nativeEncoding"] = ImageFiles.EncodingReceipt(result.Encoding);
            reply["deviceGeneration"] = result.Generation != 0 ? result.Generation : GenerationSnapshot();
            reply["captureSpanMs"] = clock.ElapsedMilliseconds;
            reply["bytes"] = WrittenBytes(output, result);
            Publish(reply, output, check);
            return reply;
        }

        /// <summary>
        /// The reuse receipt: this call did not sample and did not encode (samples=1 / encodes=0 /
        /// cacheHits=1, plan 6.3), and both the source frame time and the real sample time keep the values
        /// from the cache -- reuse does not refresh the sample time, and an old image must not be relabelled
        /// as freshly sampled.
        ///
        /// When `result.PolicyAdjusted` is true (only the stale fallback does that) the receipt has to say it
        /// plainly: these bytes are an old image encoded under a different policy, with size/bytes merely
        /// inside this request's limits.
        /// </summary>
        private static Dictionary<string, object> DeliverReuse(Dictionary<string, object> reply, CaptureOutput output, WgcGrabResult result, ImageRequest request, Action check, System.Diagnostics.Stopwatch clock)
        {
            if (!reply.ContainsKey("deviceRebuilt")) reply["deviceRebuilt"] = false;
            reply["ok"] = true;
            reply["width"] = result.SourceWidth;
            reply["height"] = result.SourceHeight;
            reply["encodedWidth"] = result.EncodedWidth;
            reply["encodedHeight"] = result.EncodedHeight;
            reply["frameTime"] = result.FrameTime;
            reply["sampledAtUnixMs"] = result.SampledAtUnixMs;
            reply["reused"] = true;
            reply["stale"] = result.Stale;
            reply["policyAdjusted"] = result.PolicyAdjusted;
            if (result.PolicyAdjusted)
            {
                long bytes = result.EncodedBytes == null ? 0 : result.EncodedBytes.Length;
                reply["cacheNote"] = "the cached encoding is " + result.EncodedWidth + "x" + result.EncodedHeight + " (" + bytes
                    + " B) and this request asked maxEdge=" + (request == null ? 0 : request.MaxEdge)
                    + " maxBytes=" + (request == null ? 0 : request.MaxBytes)
                    + "; policy differs; the image is old";
            }
            reply["nativeEncoding"] = ImageFiles.EncodingReceipt(result.Encoding);
            reply["deviceGeneration"] = result.Generation != 0 ? result.Generation : GenerationSnapshot();
            reply["captureSpanMs"] = clock.ElapsedMilliseconds;
            reply["bytes"] = WrittenBytes(output, result);
            Publish(reply, output, check);
            return reply;
        }

        private static Dictionary<string, object> Close(System.Collections.IDictionary map)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            long id = Number(map, "sessionId", 0);
            lock (deviceGate)
            {
                Windows.Remove(id);
                WgcCapture capture;
                if (Sessions.TryGetValue(id, out capture) && capture != null)
                {
                    capture.Dispose();
                    Sessions.Remove(id);
                    reply["ok"] = true;
                    reply["released"] = true;
                    return reply;
                }
            }
            // 
            reply["ok"] = true;
            reply["released"] = false;
            reply["note"] = SessionMissing + " " + id + " was already closed";
            return reply;
        }
    }
}
