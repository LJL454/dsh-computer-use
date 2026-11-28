// Capture item, frame pool and session for one window - the part of P0-1 that needs a window.
//
// What this file does: turns an hwnd into a `GraphicsCaptureItem` (through the activation factory's
// `IGraphicsCaptureItemInterop`), creates a free-threaded frame pool for that item at its current size,
// opens a capture session, reads frames from its pool, and saves pixels through SoftwareBitmap.
//
// Failures are named: a window that cannot be captured is `WGC_WINDOW_NOT_CAPTURABLE` with the HRESULT,
// not an exception that reads like a bug in the caller. Every COM object created here is released in
// `Dispose`, and the session is closed before the pool: the other order leaves a pool feeding a
// closed session.

using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;

namespace DshWorker
{
    /// <summary>The activation factory interface that turns an hwnd into a capture item.</summary>
    [ComImport]
    [Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IGraphicsCaptureItemInterop
    {
        [PreserveSig]
        int CreateForWindow(IntPtr window, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object result);

        [PreserveSig]
        int CreateForMonitor(IntPtr monitor, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object result);
    }

    /// <summary>
    /// One frame's pixels, already copied off the capture device (方案 §7.11). It holds no COM object and
    /// no reference to the frame pool: the owner released the frame before this was handed over, so the
    /// encoding thread can take as long as it needs without holding up the next grab.
    /// </summary>
    public sealed class WgcPixels : IDisposable
    {
        private System.Drawing.Bitmap bitmap;
        public System.Drawing.Bitmap Bitmap { get { return bitmap; } }
        public int Width { get; private set; }
        public int Height { get; private set; }

        internal WgcPixels(System.Drawing.Bitmap bitmap, int width, int height)
        {
            this.bitmap = bitmap;
            Width = width;
            Height = height;
        }

        public void Dispose()
        {
            System.Drawing.Bitmap doomed = System.Threading.Interlocked.Exchange(ref bitmap, null);
            if (doomed != null) doomed.Dispose();
        }
    }

    /// <summary>
    /// 一次 WGC 抓取的**完整结果**（方案 §六.1）：源尺寸、本次编码尺寸、WGC 源帧时间、真实采样时刻、
    /// 复用/陈旧标记、产出它的设备代次、这条请求自己的编码回执与字节快照、以及所用编码策略。
    ///
    /// 它与会话缓存是**同一个对象**：发布之后不再改字段引用，`EncodedBytes` 的内容也不再改。回执只从
    /// 这里拼，于是两条请求交错时谁都不会读到别人的帧时间（旧实现是成功后再读 `Last*`，那是竞态）。
    /// </summary>
    public sealed class WgcGrabResult
    {
        /// <summary>源窗口/源帧的尺寸（**不是**编码尺寸）。</summary>
        public readonly int SourceWidth, SourceHeight;

        /// <summary>这一次真正交付的编码尺寸；复用一份低分辨率编码时它与源尺寸不同。</summary>
        public readonly int EncodedWidth, EncodedHeight;

        /// <summary>WGC 的系统相对时间（`SystemRelativeTime.Ticks`），不能与墙上时钟相减。</summary>
        public readonly long FrameTime;

        /// <summary>真实的采样时刻（Unix 毫秒），用于年龄判断；复用**不刷新**它。</summary>
        public readonly long SampledAtUnixMs;

        /// <summary>本次是否直接复用了缓存字节：没有取帧、没有编码。</summary>
        public readonly bool Reused;

        /// <summary>复用且源上没有新帧：这是一张旧图，回执必须这么写。</summary>
        public readonly bool Stale;

        /// <summary>产出这条结果的设备代次（与 <see cref="WgcCapture.DeviceGeneration"/> 配对）。</summary>
        public readonly long Generation;

        /// <summary>本次请求自己的编码回执；复用回执是 samples=1 / encodes=0 / cacheHits=1，不沿用旧计数。</summary>
        public readonly ImageEncodingResult Encoding;

        /// <summary>编码字节的私有快照，发布后不可改。</summary>
        public readonly byte[] EncodedBytes;

        /// <summary>产生这条结果所用的编码策略，供字段级相等比较（不做哈希）。</summary>
        public readonly ImageRequest Policy;

        /// <summary>
        /// 这条结果交付的字节**不是**按本次请求的策略编出来的，而是 stale 兜底拿到的一份"策略不同但满足
        /// 本次请求上限"的旧图（crop/format/scale 相同，尺寸与字节都在请求的 maxEdge/maxBytes 之内）。
        /// 回执必须显式带上它，调用方不能把一张旧策略的图当成刚按本次策略编出来的。严格相等或没有请求
        /// 策略时恒为 false。
        /// </summary>
        public readonly bool PolicyAdjusted;

        internal WgcGrabResult(int sourceWidth, int sourceHeight, int encodedWidth, int encodedHeight,
            long frameTime, long sampledAtUnixMs, bool reused, bool stale, long generation,
            ImageEncodingResult encoding, byte[] encodedBytes, ImageRequest policy, bool policyAdjusted)
        {
            SourceWidth = sourceWidth;
            SourceHeight = sourceHeight;
            EncodedWidth = encodedWidth;
            EncodedHeight = encodedHeight;
            FrameTime = frameTime;
            SampledAtUnixMs = sampledAtUnixMs;
            Reused = reused;
            Stale = stale;
            Generation = generation;
            Encoding = encoding;
            EncodedBytes = encodedBytes;
            Policy = policy;
            PolicyAdjusted = policyAdjusted;
        }
    }

    /// <summary>One window's capture: item, pool, session.</summary>
    public sealed class WgcCapture : IDisposable
    {
        /// <summary>
        /// The session owner's lock (方案 §7.11). Frame pool, capture session, the parked `pending` frame
        /// and the `Last*` fields all belong to whoever holds this; the encode half of a grab runs outside
        /// it on purpose, so request A can encode while request B pulls the next frame.
        /// </summary>
        internal readonly object Sync = new object();

        public const string WindowNotCapturable = "WGC_WINDOW_NOT_CAPTURABLE";
        public const string SessionUnknown = "WGC_SESSION_UNKNOWN";
        public const string PoolUnavailable = "WGC_POOL_UNAVAILABLE";
        public const string SessionClosed = "WGC_CLOSED_DURING_CAPTURE";

        private Direct3D11CaptureFramePool pool;
        private GraphicsCaptureSession session;

        // The IID of IGraphicsCaptureItem, not the CLR runtime class GUID.
        // See Microsoft's Windows.UI.Composition-Win32-Samples CaptureHelper.cs.
        private static readonly Guid CaptureItemIid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");

        /// <summary>Item size at the moment the pool was created; a size change needs a new pool.</summary>
        public int Width { get; private set; }
        public long Hwnd { get; private set; }

        /// <summary>
        /// 方案 §六.1/§六.2：会话缓存只剩**一个**引用。原来 `LastEncoding`/`LastFrameTime`/`LastPng`/
        /// `LastPngWidth`/`LastPngHeight` 是五个各自可写的字段，两条请求交错时后到的旧帧会把它们倒退；
        /// 现在只在 `Sync` 里替换这一个引用，并且只接受**不更旧**的源帧时间。
        /// </summary>
        private WgcGrabResult lastResult;

        /// <summary>上一次**交付**该结果的本机时刻（可刷新）。图像年龄看 `lastResult.SampledAtUnixMs`。</summary>
        private long lastUsedAtUnixMs;

        /// <summary>
        /// 上一次成功编码的回执。锁内读取，供仍在用的旧调用点过渡；新回执一律取本次
        /// `WgcGrabResult.Encoding`，不再回头读这里。
        /// </summary>
        public ImageEncodingResult LastEncoding { get { lock (Sync) { return lastResult == null ? null : lastResult.Encoding; } } }

        /// <summary>
        /// 上一次交付的**源**帧时间（S2）。等于下一次 `wgcfresh` 的答案时说明源上没有新帧，这是证据
        /// 而不是证明：年龄与写账本仍由宿主判断。
        /// </summary>
        public long LastFrameTime { get { lock (Sync) { return lastResult == null ? 0 : lastResult.FrameTime; } } }

        /// <summary>上一次编码的字节（不可变快照），锁内读取。</summary>
        public byte[] LastPng { get { lock (Sync) { return lastResult == null ? null : lastResult.EncodedBytes; } } }

        public int LastPngWidth { get { lock (Sync) { return lastResult == null ? 0 : lastResult.EncodedWidth; } } }

        public int LastPngHeight { get { lock (Sync) { return lastResult == null ? 0 : lastResult.EncodedHeight; } } }

        /// <summary>缓存里的结果对象（锁内取引用；发布后不再改）。</summary>
        internal WgcGrabResult LastResult { get { lock (Sync) { return lastResult; } } }

        /// <summary>
        /// 上一次交付/复用该结果的本机时刻（可刷新）。它是"空闲维持时间"，**不是**图像年龄：
        /// 图像年龄看 `LastResult.SampledAtUnixMs`，复用不刷新后者。
        /// </summary>
        internal long LastUsedAtUnixMs { get { lock (Sync) { return lastUsedAtUnixMs; } } }

        /// <summary>
        /// 这条会话（及其缓存）属于哪个设备代次。由 `WgcCommand` 在 `deviceGate` 内与 capture 一起配对写入，
        /// 于是"结果来自哪一代设备"和"会话是哪一代建的"不会读出两个答案。
        /// </summary>
        public long DeviceGeneration { get; internal set; }

        /// <summary>A frame the freshness probe pulled out of the pool and nobody has consumed yet.</summary>
        private Direct3D11CaptureFrame pending;

        public int Height { get; private set; }

        public bool Started { get; private set; }

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsWindow(IntPtr hwnd);

        /// <summary>
        /// Open a capture for one window. Returns null and fills `error` with a named code when the window
        /// cannot be captured (minimised, protected, gone, or not a window at all).
        /// </summary>
        public static WgcCapture Open(long hwnd, object graphicsDevice, out string error)
        {
            error = "";
            if (hwnd == 0)
            {
                error = WindowNotCapturable + " hwnd 0";
                return null;
            }

            // 三种"打不开"要区分开：句柄不是窗口、窗口已经没了、窗口在但系统拒绝。
            // 混成一句"cannot capture"会让调用方分不出该不该重试。
            if (!IsWindow(new IntPtr(hwnd)))
            {
                error = WindowNotCapturable + " hwnd " + hwnd + " is not a window";
                return null;
            }

            GraphicsCaptureItem item;
            try
            {
                object factory = WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
                IGraphicsCaptureItemInterop interop = factory as IGraphicsCaptureItemInterop;
                if (interop == null)
                {
                    error = WindowNotCapturable + " no IGraphicsCaptureItemInterop on the activation factory";
                    return null;
                }
                Guid iid = CaptureItemIid;
                object created;
                int hr = interop.CreateForWindow(new IntPtr(hwnd), ref iid, out created);
                if (hr != 0 || created == null)
                {
                    error = WindowNotCapturable + " CreateForWindow 0x" + hr.ToString("X8");
                    return null;
                }
                item = (GraphicsCaptureItem)created;
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
            {
                error = WindowNotCapturable + " " + problem.GetType().Name + " 0x" + problem.HResult.ToString("X8");
                return null;
            }

            WgcCapture capture = new WgcCapture();
            capture.Hwnd = hwnd;
            capture.Width = item.Size.Width;
            capture.Height = item.Size.Height;

            try
            {
                capture.pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
                    (Windows.Graphics.DirectX.Direct3D11.IDirect3DDevice)graphicsDevice,
                    DirectXPixelFormat.B8G8R8A8UIntNormalized,
                    2,
                    item.Size);
                if (capture.pool == null)
                {
                    error = PoolUnavailable + " CreateFreeThreaded returned null";
                    capture.Dispose();
                    return null;
                }
                capture.session = capture.pool.CreateCaptureSession(item);
                if (capture.session == null)
                {
                    error = PoolUnavailable + " CreateCaptureSession returned null";
                    capture.Dispose();
                    return null;
                }
                return capture;
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
            {
                error = PoolUnavailable + " 0x" + problem.HResult.ToString("X8");
                capture.Dispose();
                return null;
            }
        }

        /// <summary>Start feeding frames. Idempotent: a second call is not an error.</summary>
        public bool Start(out string error)
        {
            error = "";
            if (session == null)
            {
                error = SessionUnknown + " no session";
                return false;
            }
            if (Started) return true;
            try
            {
                // Borderless capture hides the yellow outline Win11 draws around a captured window. It is
                // unavailable before 22H2 and outside a user session, and both cases throw - which is not a
                // reason to refuse the capture: the frame is still correct, it just carries the outline.
                try { session.IsBorderRequired = false; } catch (Exception) { /* older build: keep the outline */ }
                session.StartCapture();
                Started = true;
                return true;
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
            {
                error = SessionClosed + " 0x" + problem.HResult.ToString("X8");
                return false;
            }
        }

        /// <summary>
        /// Wait for one frame and report what arrived. Returns false with a named error when no frame came
        /// inside the budget or the window went away.
        ///
        /// This metadata-only path and the PNG path share the same bounded frame acquisition.
        /// </summary>
        public bool TryGrabFrame(int timeoutMs, out int width, out int height, out long systemRelativeTime, out string error)
        {
            lock (Sync)
            {
                return TryGrabFrameOwned(timeoutMs, out width, out height, out systemRelativeTime, out error);
            }
        }

        private bool TryGrabFrameOwned(int timeoutMs, out int width, out int height, out long systemRelativeTime, out string error)
        {
            width = 0;
            height = 0;
            systemRelativeTime = 0;
            error = "";
            if (pool == null || !Started)
            {
                error = SessionUnknown + " the capture is not running";
                return false;
            }

            Direct3D11CaptureFrame captured = WaitForFrame(timeoutMs, out error);
            if (captured == null) return false;
            using (captured)
            {
                try
                {
                    width = captured.ContentSize.Width;
                    height = captured.ContentSize.Height;
                    systemRelativeTime = captured.SystemRelativeTime.Ticks;
                    return width > 0 && height > 0;
                }
                catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
                {
                    error = SessionClosed + " " + problem.GetType().Name + " 0x" + problem.HResult.ToString("X8") + ": " + problem.Message;
                    return false;
                }
            }
        }

        private Direct3D11CaptureFrame WaitForFrame(int timeoutMs, out string error, Action check = null)
        {
            error = "";
            var timer = System.Diagnostics.Stopwatch.StartNew();
            int budget = Math.Max(1, Math.Min(timeoutMs, 30000));
            try
            {
                do
                {
                    // FrameArrived's second argument is notification data, NOT a frame.
                    // Pull from the pool, including frames queued before this request. A bounded
                    // poll also avoids a callback racing disposal of a per-request wait handle.
                    if (check != null) check();
                    Direct3D11CaptureFrame frame = pool.TryGetNextFrame();
                    if (frame != null) return frame;
                    int remaining = budget - (int)timer.ElapsedMilliseconds;
                    if (remaining <= 0) break;
                    System.Threading.Thread.Sleep(Math.Min(10, remaining));
                } while (timer.ElapsedMilliseconds < budget);
                error = SessionClosed + " no frame within " + budget + " ms";
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
            {
                error = SessionClosed + " " + problem.GetType().Name + " 0x" + problem.HResult.ToString("X8") + ": " + problem.Message;
            }
            return null;
        }

        /// <summary>Stop feeding frames. Safe to call twice, and safe after the window has gone.</summary>
        public void Stop()
        {
            lock (Sync) { StopOwned(); }
        }

        private void StopOwned()
        {
            Started = false;
            if (session != null)
            {
                try { session.Dispose(); } catch (Exception) { /* the window may already be gone */ }
                session = null;
            }
            if (pool != null)
            {
                try { pool.Dispose(); } catch (Exception) { /* same */ }
                pool = null;
            }
        }

        public void Dispose()
        {
            lock (Sync)
            {
                if (pending != null)
                {
                    try { pending.Dispose(); } catch (Exception) { /* the window may already be gone */ }
                    pending = null;
                }
                StopOwned();
            }
        }

        /// <summary>
        /// Save one frame as a PNG and report its size.
        ///
        /// The conversion deliberately goes through WinRT instead of declaring D3D11 interfaces by hand:
        /// `SoftwareBitmap.CreateCopyFromSurfaceAsync` takes the frame's `IDirect3DSurface` directly, so
        /// nothing here has to guess a vtable slot. A partial `ID3D11Texture2D` declaration would compile
        /// and call the wrong method - that is the failure this route avoids.
        ///
        /// Blocking on the async call is intentional: the worker answers one request at a time, and a
        /// bounded wait here is easier to reason about than a callback that resumes after the reply.
        /// </summary>
        /// <summary>
        /// Look for a new frame without committing to a capture (S2 freshness evidence).
        ///
        /// Returns true and parks the frame for the next grab when one arrived; false when nothing
        /// arrived inside `waitMs` — in which case the answer is "no new frame", never "the window did
        /// not change". Only the host, holding the age and the write ledger, may turn that into reuse.
        /// </summary>
        public bool TryPeekFrame(int waitMs, out long frameTime, out int width, out int height, out string error)
        {
            return TryPeekFrame(waitMs, null, out frameTime, out width, out height, out error);
        }

        /// <summary>
        /// 同上，但等待期间响应这条请求自己的取消/截止（方案 §五.1：`wgcfresh` 的等待也用同一个 check）。
        /// </summary>
        public bool TryPeekFrame(int waitMs, Action check, out long frameTime, out int width, out int height, out string error)
        {
            frameTime = 0;
            width = 0;
            height = 0;
            error = "";
            // 方案 §五.2：等会话锁也响应这条请求的取消/截止（wgcfresh 与 wgcgrab 会交错）。
            bool entered = false;
            try
            {
                entered = CaptureGate.Enter(Sync, check ?? NoCheck);
                if (!entered) throw new InvalidOperationException("[WGC_GATE_UNAVAILABLE] the capture session lock could not be entered");
                return TryPeekFrameOwned(waitMs, check, out frameTime, out width, out height, out error);
            }
            finally
            {
                if (entered) System.Threading.Monitor.Exit(Sync);
            }
        }

        private bool TryPeekFrameOwned(int waitMs, Action check, out long frameTime, out int width, out int height, out string error)
        {
            frameTime = LastFrameTime;
            width = 0;
            height = 0;
            error = "";
            if (pool == null || !Started)
            {
                error = SessionUnknown + " the capture is not running";
                return false;
            }
            if (pending != null)
            {
                frameTime = pending.SystemRelativeTime.Ticks;
                width = pending.ContentSize.Width;
                height = pending.ContentSize.Height;
                return true;
            }
            Direct3D11CaptureFrame frame = WaitForFrame(waitMs <= 0 ? 1 : waitMs, out error, check);
            if (frame == null)
            {
                // 没等到帧不是错误：这是"源帧时间没变"的证据，直说没有新帧。
                error = "";
                return false;
            }
            try
            {
                pending = frame;
                frameTime = frame.SystemRelativeTime.Ticks;
                width = frame.ContentSize.Width;
                height = frame.ContentSize.Height;
                return true;
            }
            catch (Exception problem)
            {
                frame.Dispose();
                error = SessionClosed + " " + problem.GetType().Name + " 0x" + problem.HResult.ToString("X8");
                return false;
            }
        }

        /// <summary>Use the parked frame when the probe found one; otherwise wait for the next.</summary>
        private Direct3D11CaptureFrame TakeFrame(int timeoutMs, out string error, Action check)
        {
            error = "";
            if (pending != null)
            {
                Direct3D11CaptureFrame frame = pending;
                pending = null;
                if (check != null) check();
                return frame;
            }
            return WaitForFrame(timeoutMs, out error, check);
        }

        /// <summary>
        /// Re-deliver the last encoded frame **without** grabbing or encoding (S2).
        ///
        /// 旧签名（"帧时间必须相符"）：薄重载，转到下面的完整版本，不做编码策略比较。
        /// The caller must have proven the source frame time did not move and that the pixels are still
        /// fresh enough; this method only checks that the bytes it kept are the frame that was asked for.
        /// </summary>
        public bool TryReusePng(string path, long frameTime, out int width, out int height, out string error)
        {
            WgcGrabResult reused;
            bool ok = ReuseCore(path, null, frameTime, 0, false, false, false, null, out reused, out error);
            width = ok && reused != null ? reused.SourceWidth : 0;
            height = ok && reused != null ? reused.SourceHeight : 0;
            return ok;
        }

        /// <summary>
        /// 方案 §六.3：锁内取一份稳定快照，锁外把**本次**的临时文件写出来，回执用快照拼。
        /// </summary>
        internal bool TryReusePng(string tempPath, Action check, out WgcGrabResult result, out string error)
        {
            return ReuseCore(tempPath, null, 0, 0, false, true, false, check, out result, out error);
        }

        /// <summary>
        /// 完整版本：编码策略相等 + 帧时间相符 + 缓存年龄合格 + 帧池零等待探测（方案 §六.3）。
        /// `stale` 表示这次复用是"源上没有新帧"的兜底；`probeNewFrame` 决定要不要先零等待看一眼帧池
        /// （兜底路径已经自己等过了，不必再看）；`allowPolicyDowngrade` 只给 stale 兜底用：允许多一份
        /// "策略不同但满足本次请求上限"的旧图，并在回执里用 `PolicyAdjusted` 显式标出来。
        /// **调用方点名的 `reuse:true` 一律传 false**（要的就是那份编码，不许换策略）。
        /// </summary>
        internal bool TryReusePng(string tempPath, ImageRequest policy, long frameTime, long maxAgeMs, bool stale,
            bool probeNewFrame, bool allowPolicyDowngrade, Action check, out WgcGrabResult result, out string error)
        {
            return ReuseCore(tempPath, policy, frameTime, maxAgeMs, stale, probeNewFrame, allowPolicyDowngrade, check, out result, out error);
        }

        private bool ReuseCore(string path, ImageRequest policy, long frameTime, long maxAgeMs, bool stale,
            bool probeNewFrame, bool allowPolicyDowngrade, Action check, out WgcGrabResult result, out string error)
        {
            result = null;
            error = "";
            WgcGrabResult cached;
            long ageMs;
            bool policyAdjusted = false;
            // 方案 §五.2：等会话锁也响应取消/截止；锁内只做判断与取引用。
            bool entered = false;
            try
            {
                entered = CaptureGate.Enter(Sync, check ?? NoCheck);
                if (!entered) throw new InvalidOperationException("[WGC_GATE_UNAVAILABLE] the capture session lock could not be entered");
                cached = lastResult;
                if (pool == null || !Started)
                {
                    error = SessionUnknown + " the capture is not running";
                    return false;
                }
                if (cached == null || cached.EncodedBytes == null || cached.EncodedBytes.Length == 0)
                {
                    error = "WGC_NO_CACHED_FRAME no frame has been encoded by this session yet";
                    return false;
                }
                if (frameTime != 0 && frameTime != cached.FrameTime)
                {
                    error = "WGC_CACHED_FRAME_STALE the cached frame is " + cached.FrameTime + " and the request asked about " + frameTime;
                    return false;
                }
                if (policy != null && !policy.SameEncodingPolicy(cached.Policy))
                {
                    // 严格相等只适用于调用方点名的复用。stale 兜底（allowPolicyDowngrade）允许一份"策略
                    // 不同但满足本次请求"的旧图：区域与缩放必须同一块画面，编码尺寸与字节必须落在本次的
                    // maxEdge/maxBytes 之内，出变体的请求不放宽。放宽成功要在回执里显式标出来。
                    if (!allowPolicyDowngrade || !CacheSatisfiesRequest(policy, cached))
                    {
                        error = "WGC_CACHED_FRAME_POLICY the cached frame was encoded for a different image policy (detail/scale/maxEdge/maxBytes/format/quality/crop/variants)";
                        return false;
                    }
                    policyAdjusted = true;
                }
                ageMs = UnixMs() - cached.SampledAtUnixMs;
                if (maxAgeMs > 0 && ageMs > maxAgeMs)
                {
                    error = "WGC_CACHED_FRAME_EXPIRED the cached frame was sampled " + ageMs + " ms ago (limit " + maxAgeMs + " ms)";
                    return false;
                }
                // 不能信任另一条命令早先的探测结果：零等待看一眼，有新帧就挂到 pending 上，让本次改走真实取帧。
                if (probeNewFrame && HasNewFrameLocked())
                {
                    error = "WGC_NEW_FRAME_PENDING a newer frame is waiting in the pool; this request must take it instead of the cache";
                    return false;
                }
                lastUsedAtUnixMs = UnixMs();
            }
            finally
            {
                if (entered) System.Threading.Monitor.Exit(Sync);
            }
            if (check != null) check();
            try
            {
                // 字节是不可变快照；写文件不需要会话所有者（方案 §六.3：写盘放到锁外）。
                System.IO.File.WriteAllBytes(path, cached.EncodedBytes);
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
            {
                error = "WGC_CACHE_WRITE_FAILED " + problem.Message;
                return false;
            }
            if (check != null) check();
            result = new WgcGrabResult(cached.SourceWidth, cached.SourceHeight, cached.EncodedWidth, cached.EncodedHeight,
                cached.FrameTime, cached.SampledAtUnixMs, true, stale, cached.Generation,
                ReuseEncoding(cached), cached.EncodedBytes, cached.Policy, policyAdjusted);
            return true;
        }

        /// <summary>
        /// stale 兜底的四条放宽判据（方案 §六.3 的严格相等之外唯一的例外）。任一条不满足就不许复用：
        ///
        ///   1. `CropKey`/`Format`/`Scale` 相等——必须是同一块画面、同一种格式、同一个缩放；
        ///   2. 有序 `Variants` 相等——出变体的请求一律不许放宽；
        ///   3. `MaxEdge > 0` 时缓存的编码尺寸不得超过它（`MaxEdge <= 0` 不做尺寸上限约束）；
        ///   4. `MaxBytes > 0` 时缓存的字节数不得超过本次的 `ByteCeiling`（`original` 是 ×4 那条）。
        ///
        /// 只是"尺寸/字节都在上限内"，不承诺画质相当：`PolicyAdjusted` 与回执里的 `cacheNote` 负责说清楚。
        /// </summary>
        private static bool CacheSatisfiesRequest(ImageRequest request, WgcGrabResult cached)
        {
            if (request == null || cached == null || cached.Policy == null) return false;
            if (!String.Equals(request.CropKey ?? "", cached.Policy.CropKey ?? "", StringComparison.Ordinal)) return false;
            if (!String.Equals(request.Format ?? "", cached.Policy.Format ?? "", StringComparison.Ordinal)) return false;
            if (request.Scale != cached.Policy.Scale) return false;
            if (!SameVariants(request.Variants, cached.Policy.Variants)) return false;
            if (request.MaxEdge > 0 && (cached.EncodedWidth > request.MaxEdge || cached.EncodedHeight > request.MaxEdge)) return false;
            if (request.MaxBytes > 0 && (cached.EncodedBytes == null ? 0 : cached.EncodedBytes.Length) > request.ByteCeiling) return false;
            return true;
        }

        /// <summary>有序变体表相等（逐项比 Scale/Quality/Format；两边都为空也算相等）。</summary>
        private static bool SameVariants(ImageVariantSpec[] mine, ImageVariantSpec[] theirs)
        {
            ImageVariantSpec[] a = mine ?? new ImageVariantSpec[0];
            ImageVariantSpec[] b = theirs ?? new ImageVariantSpec[0];
            if (a.Length != b.Length) return false;
            for (int i = 0; i < a.Length; i++)
            {
                ImageVariantSpec one = a[i];
                ImageVariantSpec other = b[i];
                if (one == null || other == null)
                {
                    if (!Object.ReferenceEquals(one, other)) return false;
                    continue;
                }
                if (one.Scale != other.Scale) return false;
                if (one.Quality != other.Quality) return false;
                if (!String.Equals(one.Format, other.Format, StringComparison.Ordinal)) return false;
            }
            return true;
        }

        /// <summary>
        /// 零等待看一眼**本会话已挂起**的帧（方案 §六.3）：另一条 `wgcfresh`/`wgcgrab` 可能已经把新帧拉进
        /// `pending`，于是"源上没有新帧"这个旧结论已经不成立，本请求应改走真实取帧。
        ///
        /// 这里**不**主动从帧池拉帧：复用请求点名的是它要的那一帧，帧池里又来了一帧并不改变"那一帧
        /// 是不是本次要交付的东西"——那是宿主的年龄/写账本判断。主动拉帧还会平白消耗一次
        /// `TryGetNextFrame`，并给"探测 → 复用"之间制造一个不必要的竞态。
        /// </summary>
        private bool HasNewFrameLocked()
        {
            return pending != null;
        }

        /// <summary>
        /// 复用的回执：本次没有采样也没有编码，命中一次缓存（方案 §六.3）。**不能**沿用
        /// `cached.Encoding` 里"上一次实际编码了几次"的计数，所以这里新建一份，只抄尺寸/比例。
        /// </summary>
        private static ImageEncodingResult ReuseEncoding(WgcGrabResult cached)
        {
            var receipt = new ImageEncodingResult();
            ImageEncodingResult source = cached.Encoding;
            receipt.Path = "";
            receipt.Format = source != null && !String.IsNullOrEmpty(source.Format) ? source.Format : (cached.Policy != null ? cached.Policy.Format : "png");
            receipt.Width = cached.EncodedWidth;
            receipt.Height = cached.EncodedHeight;
            receipt.Bytes = cached.EncodedBytes == null ? 0 : cached.EncodedBytes.Length;
            receipt.Scale = source != null && source.Scale > 0 ? source.Scale : 1;
            receipt.Encodes = 0;
            receipt.CacheHits = 1;
            receipt.EncodeMs = 0;
            return receipt;
        }

        private static long UnixMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        /// <summary>
        /// 等锁时给 `CaptureGate.Enter` 的"没有取消要求"替身：独立 Probe（没有 worker 请求上下文）
        /// 也会走到这些路径，而 `check == null` 不该变成一次空引用。
        /// </summary>
        private static readonly Action NoCheck = delegate { };

        public bool TrySaveFramePng(string path, int timeoutMs, out int width, out int height, out string error, Action check = null)
        {
            return TrySaveFramePng(path, timeoutMs, null, out width, out height, out error, check);
        }

        /// <summary>
        /// 旧签名（带 request 的版本）：薄重载，直接写 `path`，不经过临时文件与发布回调。
        /// 仍在用的调用点（例如 `native-capture-cancel-test` 的 Probe）因此保持原有语义。
        /// </summary>
        public bool TrySaveFramePng(string path, int timeoutMs, ImageRequest request, out int width, out int height, out string error, Action check = null)
        {
            WgcGrabResult result;
            bool saved = GrabCore(path, timeoutMs, request, check, out result, out error);
            width = saved && result != null ? result.SourceWidth : 0;
            height = saved && result != null ? result.SourceHeight : 0;
            return saved;
        }

        /// <summary>
        /// 方案 §五/§六：真取帧 + 编码到 `tempPath`，并把**本次**结果作为 `WgcGrabResult` 交回。
        ///
        /// `policy` 是这条请求自己的图像策略；`check` 是本请求的取消/截止委托（`CaptureGate.Begin`），
        /// 在等像素预算、取帧、复制前后、编码前后都会被调用。`OperationCanceledException` /
        /// `TimeoutException` 一律向上抛，不在这里变成 `false`。
        /// </summary>
        public bool TrySaveFramePng(string tempPath, int timeoutMs, ImageRequest policy, Action check, out WgcGrabResult result, out string error)
        {
            return GrabCore(tempPath, timeoutMs, policy, check, out result, out error);
        }

        /// <summary>
        /// 一次真实抓取的主体（方案 §6.11）：**预算 → 取帧/复制（持 `Sync`）→ 编码（不持 `Sync`）→
        /// 锁内发布缓存**。预算在取帧之前申请、且不持 `Sync`/`deviceGate`；编码段只碰本请求的私有
        /// Bitmap，所以 A 编码与 B 取帧可以真正重叠。
        /// </summary>
        private bool GrabCore(string path, int timeoutMs, ImageRequest policy, Action check, out WgcGrabResult result, out string error)
        {
            result = null;
            error = "";
            RequestContext ctx = RequestContext.Current;
            long generation = DeviceGeneration;
            ImageRequest effective = policy ?? ImageFiles.Current ?? ImageRequest.FromArgs(null, "png", 90);
            long required = EstimateBytes(effective);
            long reserved = 0;
            try
            {
                // 方案 §五.3：超预算就明确失败/等待，不无声降低画质；申请发生在执行槽上，且不持显卡资源。
                if (required > 0) reserved = PixelBudget.Reserve(required, check);
                WgcPixels pixels;
                long frameTime;
                if (!TryCopyFrame(timeoutMs, out pixels, out frameTime, out error, check)) return false;
                using (pixels)
                {
                    int sourceWidth = pixels.Width;
                    int sourceHeight = pixels.Height;
                    long sampledAt = UnixMs();
                    if (check != null) check();
                    // 方案 §十末段：编码区间必须在锁外，标记才可能显示 A.encode 与 B.copy/encode 的真实重叠。
                    // 没有请求上下文时（独立 Probe 直接调本方法）不写标记，避免给别人的日志行编一个假 id。
                    if (ctx != null) Program.Trace("encode-begin", ctx);
                    ImageEncodingResult encoding;
                    try
                    {
                        encoding = ImageFiles.SaveFrame(pixels.Bitmap, path, "png", 90, effective, check);
                    }
                    finally
                    {
                        if (ctx != null) Program.Trace("encode-end", ctx);
                    }
                    if (check != null) check();
                    // 字节快照：缓存复用写的是它，所以它必须与本请求的编码一致，且发布后不再改。
                    byte[] snapshot = null;
                    try { snapshot = System.IO.File.ReadAllBytes(path); } catch (Exception) { snapshot = null; }
                    int encodedWidth = encoding == null ? sourceWidth : encoding.Width;
                    int encodedHeight = encoding == null ? sourceHeight : encoding.Height;
                    WgcGrabResult produced = new WgcGrabResult(sourceWidth, sourceHeight, encodedWidth, encodedHeight,
                        frameTime, sampledAt, false, false, generation, encoding, snapshot, effective, false);
                    PublishLocked(produced);
                    result = produced;
                    return true;
                }
            }
            finally
            {
                if (reserved > 0) PixelBudget.Release(reserved);
            }
        }

        /// <summary>
        /// 方案 §五.3：一次 WGC 抓取的峰值 ≈ 源帧 raw BGRA（`Estimate` 的 surface 项）+ 私有 Bitmap
        /// （再一个 surface）+ 这一次的编码变体与其暂存（`Estimate` 的 scaled + scratch 项）。
        ///
        /// 只在取帧前按**已知会话尺寸**估算；尺寸变了就退出本次、重开后再按新尺寸申请，不持着显卡
        /// 资源干等更大的预算。
        /// </summary>
        private long EstimateBytes(ImageRequest policy)
        {
            int width = Width;
            int height = Height;
            if (width <= 0 || height <= 0) return 0;
            double scale = policy == null ? 1 : policy.BaseScale(width, height);
            if (scale <= 0 || scale > 1) scale = 1;
            int encodedWidth = Math.Max(1, (int)Math.Round(width * scale));
            int encodedHeight = Math.Max(1, (int)Math.Round(height * scale));
            return PixelBudget.Estimate(width, height, encodedWidth, encodedHeight) + (4L * width * height);
        }

        /// <summary>
        /// 方案 §六.2：缓存只保留**最近源帧**。慢编码的旧帧回来时源帧时间更旧，于是被这条条件挡下，
        /// 不会把较新的缓存倒退；已停止/已关闭的会话不再接收缓存写入（"已关闭对象不再接收缓存写入"）。
        /// </summary>
        private void PublishLocked(WgcGrabResult produced)
        {
            if (produced == null) return;
            lock (Sync)
            {
                if (!Started) return;
                if (lastResult != null && produced.FrameTime < lastResult.FrameTime) return;
                lastResult = produced;
                lastUsedAtUnixMs = UnixMs();
            }
        }

        /// <summary>
        /// Owner side of one grab: pull a frame, copy it to a private bitmap, release the frame. The
        /// caller owns the returned pixels and must dispose them; nothing here outlives the call.
        /// </summary>
        public bool TryCopyFrame(int timeoutMs, out WgcPixels pixels, out long frameTime, out string error, Action check = null)
        {
            pixels = null;
            frameTime = 0;
            error = "";
            // 方案 §五.2：等会话锁也响应本请求的取消/截止（20 ms 一次 TryEnter 轮询，不是另一层总超时）。
            bool entered = false;
            try
            {
                entered = CaptureGate.Enter(Sync, check ?? NoCheck);
                if (!entered) throw new InvalidOperationException("[WGC_GATE_UNAVAILABLE] the capture session lock could not be entered");
                if (pool == null || !Started)
                {
                    error = SessionUnknown + " the capture is not running";
                    return false;
                }

                Direct3D11CaptureFrame captured = TakeFrame(timeoutMs, out error, check);
                if (captured == null) return false;

                try
                {
                    if (check != null) check();
                    int width = captured.ContentSize.Width;
                    int height = captured.ContentSize.Height;
                    frameTime = captured.SystemRelativeTime.Ticks;
                    if (width <= 0 || height <= 0)
                    {
                        error = SessionClosed + " the frame has no size";
                        return false;
                    }

                    // 方案 §十末段：copy-begin/end 落在持 `Sync` 的复制区间上，于是日志能直接看出
                    // 两次请求的复制区间**不重叠**，而编码区间可以在锁外重叠。
                    RequestContext copyContext = RequestContext.Current;
                    if (copyContext != null) Program.Trace("copy-begin", copyContext);
                    try
                    {
                        using (Windows.Graphics.Imaging.SoftwareBitmap bitmap = captured.Surface == null
                            ? null
                            : Windows.Graphics.Imaging.SoftwareBitmap.CreateCopyFromSurfaceAsync(captured.Surface).AsTask().GetAwaiter().GetResult())
                        {
                            if (check != null) check();
                            if (bitmap == null)
                            {
                                error = SessionClosed + " the surface could not be copied to a bitmap";
                                return false;
                            }

                            int pixelWidth = bitmap.PixelWidth, pixelHeight = bitmap.PixelHeight;
                            if (pixelWidth != width || pixelHeight != height) throw new InvalidOperationException("[WGC_GEOMETRY_MISMATCH] capture pool size changed; reopen this window session");
                            if ((long)pixelWidth * pixelHeight > 64000000) throw new InvalidOperationException("[CAPTURE_TOO_LARGE] WGC bitmap exceeds 64 million pixels");
                            byte[] raw = new byte[checked(pixelWidth * pixelHeight * 4)];
                            bitmap.CopyToBuffer(raw.AsBuffer());
                            var raster = new System.Drawing.Bitmap(pixelWidth, pixelHeight, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
                            try
                            {
                                var data = raster.LockBits(new System.Drawing.Rectangle(0, 0, pixelWidth, pixelHeight), System.Drawing.Imaging.ImageLockMode.WriteOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
                                try { for (int y = 0; y < pixelHeight; y++) Marshal.Copy(raw, y * pixelWidth * 4, IntPtr.Add(data.Scan0, y * data.Stride), pixelWidth * 4); }
                                finally { raster.UnlockBits(data); }
                                if (check != null) check();
                                pixels = new WgcPixels(raster, pixelWidth, pixelHeight);
                                raster = null;
                                return true;
                            }
                            finally
                            {
                                if (raster != null) raster.Dispose();
                            }
                        }
                    }
                    finally
                    {
                        // 复制完成（或失败）都要成对收尾；这里只写一行日志，不改控制流、不吞异常。
                        if (copyContext != null) Program.Trace("copy-end", copyContext);
                    }
                }
                catch (OperationCanceledException) { throw; }
                catch (TimeoutException) { throw; }
                catch (Exception problem)
                {
                    error = SessionClosed + " " + problem.GetType().Name + " 0x" + problem.HResult.ToString("X8") + ": " + problem.Message;
                    return false;
                }
                finally
                {
                    captured.Dispose();
                }
            }
            finally
            {
                if (entered) System.Threading.Monitor.Exit(Sync);
            }
        }

        /// <summary>One line for logs: the size the pool was created for.</summary>
        public string Describe()
        {
            return "WGC_CAPTURE " + Width + "x" + Height + (Started ? " started" : " not-started");
        }
    }
}
