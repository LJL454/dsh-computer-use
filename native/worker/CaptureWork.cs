// 采样 / 编码 / 发布三段分离（方案 §6 C3）.
//
// 为什么需要它：截图原来是一条从"解析几何"到"写盘 + 登记帧"的长链，跑在执行槽里。C5 打开两个执行槽
// 之后，这条链会把三件不同性质的事绑在同一段时间里：
//
//   1. **计划**（协调线程能做的短活）：几何快照、像素预算、独占临时路径、独占 save_path 声明；
//   2. **采样 + 编码**（执行槽里的重活）：真的去 PrintWindow/CopyFromScreen 拿像素，裁剪、缩放、编码到
//      本请求私有的临时文件，产出一份**只含 CPU 侧数据**的 `PendingCapture`；
//   3. **发布**（协调线程的短活）：确认请求仍然有效，把临时文件原子地提交成目标文件，再由调用方
//      （生成代码的后半段）登记帧、Enrich、回复。
//
// 三条硬规则，写在这里是因为它们比实现更容易被后来的改动破坏：
//
//   * 第二阶段**不碰 `Scope`**：不改根作用域变量、不登记帧、不动焦点、不改进程级 DPI、不写任何共享
//     表。它需要的位图辅助函数（内容检测、缩略摘要）在本文件里有一份与生成代码逐位等价的 C# 实现，
//     就是为了让第二阶段不必回调脚本函数（那些函数会写 `Scope`）。
//   * 返回值里没有活 COM 对象、没有"等别人来 Dispose"的位图：`PendingCapture` 只有数字、字符串和一
//     个已经落盘的私有路径。
//   * 位图生命周期与线程安全是两件事：每个 `CaptureAndEncode` 独占自己新建的 Bitmap，同一次采样的多
//     个变体在**本调用内**顺序编码；跨请求交付的是文件与数字，不是位图对象。
//
// 像素预算是"排队，不偷偷缩小"（方案 §6.9）：`PixelBudget.Reserve` 在预算不够时等，等到超时才报
// `[PIXEL_BUDGET_EXHAUSTED]`——绝不像旧代码那样把用户要的图悄悄降一档尺寸。

using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Security.Cryptography;
using System.Threading;

namespace DshWorker
{
    /// <summary>One request's capture plan: everything decided before a pixel is touched.</summary>
    internal sealed class CapturePlan
    {
        public long RequestId;
        public string Generation = "";

        public IntPtr Hwnd;
        public string CaptureSource = "screen";

        /// <summary>The whole surface that will be sampled, in screen pixels.</summary>
        public int SurfaceX, SurfaceY, SurfaceWidth, SurfaceHeight;

        /// <summary>The part of that surface this request wants, in surface pixels.</summary>
        public int CropX, CropY, CropWidth, CropHeight;

        /// <summary>Where the delivered region sits on the desktop (the receipt's x/y/width/height).</summary>
        public int DeliverX, DeliverY, DeliverWidth, DeliverHeight;

        public double Scale = 1;
        public string Format = "png";
        public int Quality = 85;

        /// <summary>The path the caller named. Only published once the file is complete.</summary>
        public string FinalPath = "";

        /// <summary>This request's own scratch file, next to the final one so the commit is a rename.</summary>
        public string TempPath = "";

        public ImageRequest Request;
        public object EvidenceRect;
        public bool DeferScreenFallback;
        public long BudgetBytes;
    }

    /// <summary>What one sample produced: numbers, digests and a private file on disk. No live objects.</summary>
    internal sealed class PendingCapture
    {
        public string TempPath = "";
        public string FinalPath = "";
        public int EncodedWidth;
        public int EncodedHeight;
        public int SourceWidth;
        public int SourceHeight;
        public long Bytes;
        public string SurfaceDigest = "";
        public string EvidenceDigest = "";
        public bool HasContent;
        public string CaptureSource = "screen";
        public readonly List<string> Verification = new List<string>();
        public long SampledAtUnixMs;
        public long BudgetBytes;
    }

    /// <summary>
    /// The worker's peak pixel budget (方案 §6.9). Starts at 192 MiB, counted in bytes an owner has
    /// reserved for a sample and its encodings. A request that cannot be admitted **waits** for another
    /// request to finish; it never shrinks what the caller asked for, and it never silently degrades.
    /// </summary>
    internal static class PixelBudget
    {
        public const long CeilingBytes = 192L * 1024 * 1024;
        /// <summary>A request that cannot be admitted inside this window is refused by name.</summary>
        public const int WaitMs = 30000;

        static readonly object Gate = new object();
        static long inUse;
        static int waiting;

        public static long InUse { get { lock (Gate) { return inUse; } } }
        public static int Waiting { get { lock (Gate) { return waiting; } } }

        /// <summary>
        /// Reserve `bytes` for one sample. blocks while the ceiling is reached, then gives up with
        /// `[PIXEL_BUDGET_EXHAUSTED]` rather than delivering a smaller image than the caller asked for.
        /// </summary>
        public static long Reserve(long bytes, Action check)
        {
            if (bytes < 0) bytes = 0;
            if (bytes > CeilingBytes) throw new InvalidOperationException("[PIXEL_BUDGET_EXHAUSTED] one capture exceeds the pixel budget");
            lock (Gate)
            {
                if (inUse + bytes <= CeilingBytes && waiting == 0)
                {
                    inUse += bytes;
                    return bytes;
                }
                waiting += 1;
                try
                {
                    var timer = System.Diagnostics.Stopwatch.StartNew();
                    while (inUse + bytes > CeilingBytes)
                    {
                        if (check != null) check();
                        int left = WaitMs - (int)timer.ElapsedMilliseconds;
                        if (left <= 0)
                            throw new TimeoutException("[PIXEL_BUDGET_EXHAUSTED] " + (inUse / (1024 * 1024)) + " MiB of the "
                                + (CeilingBytes / (1024 * 1024)) + " MiB pixel budget is in use and this sample needs "
                                + ((bytes + 1023) / 1024) + " KiB more; it was not queued forever and the requested image was not shrunk");
                        Monitor.Wait(Gate, Math.Min(50, left));
                    }
                    inUse += bytes;
                    return bytes;
                }
                finally { waiting -= 1; }
            }
        }

        public static void Release(long bytes)
        {
            if (bytes <= 0) return;
            lock (Gate)
            {
                inUse -= bytes;
                if (inUse < 0) inUse = 0;
                Monitor.PulseAll(Gate);
            }
        }

        /// <summary>
        /// A conservative reservation for one sample: the surface, the scaled delivery, and one encoder
        /// scratch buffer. Over-estimating only costs throughput; under-estimating costs the machine.
        /// </summary>
        public static long Estimate(int surfaceWidth, int surfaceHeight, int encodedWidth, int encodedHeight)
        {
            long surface = 4L * Math.Max(0, surfaceWidth) * Math.Max(0, surfaceHeight);
            long scaled = 4L * Math.Max(0, encodedWidth) * Math.Max(0, encodedHeight);
            long scratch = 8L * 1024 * 1024;
            return surface + scaled + scratch;
        }
    }

    /// <summary>
    /// `save_path` ownership (方案 §6.8): one request at a time may write a given file, even when the
    /// parameters differ. Two screenshots aimed at the same path would otherwise interleave their
    /// commits and leave one caller with the other's pixels.
    /// </summary>
    internal static class CapturePaths
    {
        static readonly object Gate = new object();
        static readonly Dictionary<string, long> Claims = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        static string Normalize(string path)
        {
            try { return Path.GetFullPath(path); }
            catch (Exception) { return path ?? ""; }
        }

        /// <summary>Take the path for this request. False means somebody else is still committing to it.</summary>
        public static bool TryClaim(string path, long requestId)
        {
            string key = Normalize(path);
            if (key == "") return false;
            lock (Gate)
            {
                long owner;
                if (Claims.TryGetValue(key, out owner) && owner != requestId) return false;
                Claims[key] = requestId;
                return true;
            }
        }

        public static void Release(string path, long requestId)
        {
            string key = Normalize(path);
            lock (Gate)
            {
                long owner;
                if (Claims.TryGetValue(key, out owner) && owner == requestId) Claims.Remove(key);
            }
        }

        /// <summary>Drop any claim this request still holds (a failed request must not lock a path forever).</summary>
        public static void ReleaseAll(long requestId)
        {
            lock (Gate)
            {
                var stale = new List<string>();
                foreach (var pair in Claims) if (pair.Value == requestId) stale.Add(pair.Key);
                foreach (string key in stale) Claims.Remove(key);
            }
        }

        public static int Count { get { lock (Gate) { return Claims.Count; } } }
    }

    /// <summary>
    /// 一条采集请求的取消/期限闸门（方案 §五.1）。
    ///
    /// `Begin` 在**执行槽线程**上取一次 `RequestContext.Current`（它是 [ThreadStatic] 绑定：换线程就换
    /// 请求，所以在别的线程上取会拿到错的那条或拿不到），并且只启动一次计时；返回的委托就是交给底层
    /// （等会话锁、取帧、复制、编码、发布前）的那一个 `check`，整条请求共享它。
    ///
    /// 为什么不能继续用"共享取消文件存在"：那是一个进程级开关，取消 A 会顺带取消 B。这里的判断只读
    /// 本请求自己的 ctx，别的请求取消与否与它无关。
    /// </summary>
    internal static class CaptureGate
    {
        /// <summary>调用方没给上限时的采集期限，与各 provider 现有的 30000 ms 默认值一致。</summary>
        internal const int DefaultTimeoutMs = 30000;

        /// <summary>等会话锁时的检查间隔：它是"每隔多久看一次取消"，不是另一层总超时。</summary>
        internal const int PollMs = 20;

        /// <summary>
        /// 本请求的 `check` 委托。只有两条语义，按顺序判断：
        ///
        ///   * worker 管道关闭、或本请求已被取消 → `OperationCanceledException`；
        ///   * 请求预算已用尽、或本次采集的本地上限到了 → `TimeoutException`。
        ///
        /// 两种异常都必须原样向上抛：不能被"没有新帧就退回旧缓存"的兜底吞掉，否则取消/超时会被
        /// 报告成一次成功的旧图。
        /// </summary>
        internal static Action Begin(int timeoutMs)
        {
            RequestContext ctx = RequestContext.Current;
            var clock = System.Diagnostics.Stopwatch.StartNew();
            int effectiveMs = timeoutMs > 0 ? timeoutMs : DefaultTimeoutMs;
            // 请求自己的预算只收紧上限，不会放宽。BudgetMs == 0 表示"桥没给预算"，这时
            // RemainingBudgetMs 也是 0，但那不表示已经超时——只有 ExpiredByBudget 才算。
            if (ctx != null && ctx.BudgetMs > 0) effectiveMs = Math.Min(effectiveMs, Math.Max(0, ctx.RemainingBudgetMs));
            if (effectiveMs < 0) effectiveMs = 0;
            return () =>
            {
                if (RequestCancellation.Closed || (ctx != null && ctx.IsCancellationRequested))
                    throw new OperationCanceledException("[CANCELED] capture cancelled");
                if ((ctx != null && ctx.ExpiredByBudget) || clock.ElapsedMilliseconds >= effectiveMs)
                    throw new TimeoutException("[DEADLINE_EXHAUSTED] capture budget spent");
            };
        }

        /// <summary>
        /// 等会话锁，但要能响应取消（方案 §五.2）：20 ms 一轮 `TryEnter`，每轮先跑 `check()`；拿到锁之后
        /// 再检查一次，避免"等锁等过了期限却照样采集"。
        ///
        /// 返回 true 表示**本线程此刻持有 gate**，调用方必须在 finally 里 `Monitor.Exit`；抛出的路径上
        /// 一定不持锁（这里已经退掉了），所以调用方不需要也不应该在 catch 里再退一次。
        /// </summary>
        internal static bool Enter(object gate, Action check)
        {
            if (gate == null) throw new ArgumentNullException("gate");
            bool entered = false;
            try
            {
                while (!(entered = Monitor.TryEnter(gate, PollMs)))
                {
                    if (check != null) check();
                }
                if (check != null) check();
                return true;
            }
            catch (Exception)
            {
                if (entered) Monitor.Exit(gate);
                throw;
            }
        }
    }

    /// <summary>
    /// 一条采集请求自己的输出文件（方案 §五.4）：先编码到**同目录**的临时文件，发布时（协调线程）再
    /// 原子地换成目标文件。
    ///
    /// 三条规则：
    ///
    ///   * `Dispose` 只删未提交的本请求临时文件。`FinalPath` 属于调用方，任何失败路径都不动它——
    ///     "这次采集没成功"不能变成"用户原来的文件没了"。
    ///   * `Commit` 只搬一次：第二次调用不再碰文件系统，所以同一条请求不可能把两个文件搬成同一张图。
    ///   * 临时文件名带 request id 与随机尾缀：调用方可能已经留下同名临时文件，两条并发请求也不许撞名。
    /// </summary>
    internal sealed class CaptureOutput : IDisposable
    {
        /// <summary>调用方要求的最终路径；回执里的 `path` 只能从这里取值。</summary>
        internal readonly string FinalPath;

        /// <summary>本请求私有的临时文件，与最终文件同目录，所以提交是一次改名而不是跨卷复制。</summary>
        internal readonly string TempPath;

        // 0 = 还没结算（临时文件归本对象），1 = 已提交（临时文件已经是 FinalPath），2 = 已丢弃。
        int state;

        CaptureOutput(string finalPath, string tempPath)
        {
            FinalPath = finalPath;
            TempPath = tempPath;
        }

        /// <summary>
        /// 造一个本请求私有的临时路径：`finalPath + ".tmp-" + requestId + "-" + 8 位随机 hex`。
        /// 不写文件、不算摘要；目录先建出来（与 `PrepareCapture` 同一个错误约定），否则编码阶段只会
        /// 拿到一个更难查的 DirectoryNotFoundException。
        /// </summary>
        internal static CaptureOutput Create(string finalPath, long requestId)
        {
            if (finalPath == null || finalPath.Trim() == "")
                throw new InvalidOperationException("[CAPTURE_WRITE_FAILED] capture requires a path");
            EnsureDirectory(finalPath);
            string tempPath = finalPath + ".tmp-"
                + requestId.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            return new CaptureOutput(finalPath, tempPath);
        }

        /// <summary>
        /// 把临时文件换成最终文件（同目录改名；目标已存在就 `File.Replace` 覆盖）。只在协调线程的发布
        /// 回调里调用；第二次调用是空操作，文件系统只被搬一次。
        /// </summary>
        internal void Commit()
        {
            if (Interlocked.CompareExchange(ref state, 1, 0) != 0) return;
            try
            {
                if (!File.Exists(TempPath))
                    throw new InvalidOperationException("[CAPTURE_PUBLISH_FAILED] the encoded file disappeared before it could be published");
                try
                {
                    if (File.Exists(FinalPath)) File.Replace(TempPath, FinalPath, null);
                    else File.Move(TempPath, FinalPath);
                }
                catch (Exception problem)
                {
                    throw new IOException("[CAPTURE_WRITE_FAILED] Cannot commit capture destination '" + FinalPath + "': " + problem.Message, problem);
                }
            }
            catch (Exception)
            {
                // 没搬成功就不算"已提交"：Dispose 仍然必须清掉这个临时文件。
                Interlocked.Exchange(ref state, 0);
                throw;
            }
        }

        /// <summary>只删**未提交的**本请求临时文件；`FinalPath` 永远不在这里删。</summary>
        public void Dispose()
        {
            if (Interlocked.CompareExchange(ref state, 2, 0) != 0) return;
            TryDelete(TempPath);
        }

        static void EnsureDirectory(string path)
        {
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!String.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            }
            catch (Exception problem)
            {
                throw new IOException("[CAPTURE_WRITE_FAILED] Cannot create the capture directory for '" + path + "': " + problem.Message, problem);
            }
        }

        static void TryDelete(string path)
        {
            if (String.IsNullOrEmpty(path)) return;
            try { if (File.Exists(path)) File.Delete(path); } catch (Exception) { /* 下一次发布用新的随机尾缀，不会撞上 */ }
        }
    }

    /// <summary>The three stages, plus the pixel helpers stage two needs without touching `Scope`.</summary>
    internal static class CaptureWork
    {
        private const int MaxCapturePixels = 33554432;
        /* ─────────────── 1. prepare（协调线程，短） ─────────────── */

        /// <summary>
        /// Turn the geometry the handler already resolved into a plan: the region, the crop, the scale,
        /// the request policy, the request's own temp file, the exclusive claim on `save_path` and the
        /// pixel budget reservation. Nothing here samples or writes.
        /// </summary>
        public static CapturePlan PrepareCapture(object args, object surface, object cropRect, object hwnd,
            object deliverX, object deliverY, object deliverW, object deliverH,
            object scale, object format, object quality, object path)
        {
            string finalPath = R.Str(path);
            if (finalPath == null || finalPath.Trim() == "") throw new InvalidOperationException("screenshot requires a path");
            var plan = new CapturePlan();
            RequestContext ctx = RequestContext.Current;
            plan.RequestId = ctx != null ? ctx.Id : 0;
            plan.Generation = ctx != null ? ctx.Generation : ProtocolWriter.Generation;
            plan.Hwnd = ToHwnd(hwnd);
            plan.CaptureSource = plan.Hwnd != IntPtr.Zero ? "window" : "screen";

            plan.SurfaceX = Int(surface, "x");
            plan.SurfaceY = Int(surface, "y");
            plan.SurfaceWidth = Int(surface, "width");
            plan.SurfaceHeight = Int(surface, "height");
            plan.CropX = Int(cropRect, "x");
            plan.CropY = Int(cropRect, "y");
            plan.CropWidth = Int(cropRect, "width");
            plan.CropHeight = Int(cropRect, "height");
            plan.DeliverX = ToInt(deliverX);
            plan.DeliverY = ToInt(deliverY);
            plan.DeliverWidth = ToInt(deliverW);
            plan.DeliverHeight = ToInt(deliverH);

            plan.Scale = ToDouble(scale, 1);
            if (plan.Scale <= 0) plan.Scale = 1;
            if (plan.Scale > 1) plan.Scale = 1;
            plan.Format = R.Str(format);
            if (plan.Format == "") plan.Format = "png";
            plan.Quality = ToInt(quality);
            plan.FinalPath = finalPath;
            plan.Request = ImageRequest.FromArgs(args, "png", 90);
            plan.EvidenceRect = R.Member(args, "evidenceRect");
            plan.DeferScreenFallback = R.Bool(R.Member(args, "deferScreenFallback"));

            // The caller's directory is created here, not midway through the sample: a missing directory
            // is a request error, and it must not leave a half-written file behind.
            EnsureDirectory(finalPath);

            if (!CapturePaths.TryClaim(plan.FinalPath, plan.RequestId))
                throw new InvalidOperationException("[CAPTURE_PATH_BUSY] another request is still writing '" + finalPath + "'; the path is exclusive per request, even with different parameters");

            int encodedWidth = Math.Max(1, (int)Math.Round(plan.CropWidth * plan.Scale));
            int encodedHeight = Math.Max(1, (int)Math.Round(plan.CropHeight * plan.Scale));
            // Planning must not wait for another request whose Publish needs this thread.
            plan.BudgetBytes = PixelBudget.Estimate(plan.SurfaceWidth, plan.SurfaceHeight, encodedWidth, encodedHeight);

            if (plan.Hwnd != IntPtr.Zero && DshNative.GetWindowRect(plan.Hwnd, out var raw))
            {
                // Sampling temporarily holds the raw raster alongside the visible surface.
                long rawPixels = (long)(raw.Right - raw.Left) * (raw.Bottom - raw.Top);
                long surfacePixels = (long)plan.SurfaceWidth * plan.SurfaceHeight;
                if (rawPixels > 0 && rawPixels <= MaxCapturePixels)
                    plan.BudgetBytes = Math.Max(plan.BudgetBytes, 4 * (rawPixels + surfacePixels));
            }

            // requestId + generation + a random tail: two requests from the same worker turn never collide,
            // and a leftover temp file says exactly which request produced it.
            plan.TempPath = finalPath + ".pending-" + Safe(plan.Generation) + "-" + plan.RequestId.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            return plan;
        }

        /* ─────────────── 2. sample + encode（执行槽，重） ─────────────── */

        /// <summary>
        /// Take the pixels and encode them into this request's own temp file.
        ///
        /// Touches no `Scope`, mutates no shared table, registers no frame: everything it produces is
        /// either in this object or in `plan.TempPath`. The caller owns the bitmaps it creates here.
        /// </summary>
        public static PendingCapture CaptureAndEncode(object planValue, Action check)
        {
            var plan = planValue as CapturePlan;
            if (plan == null) throw new ArgumentNullException("plan");
            var pending = new PendingCapture
            {
                TempPath = plan.TempPath,
                FinalPath = plan.FinalPath,
                BudgetBytes = 0,
                CaptureSource = plan.CaptureSource,
                SampledAtUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            };
            bool encoded = false;
            try
            {
                if (check != null) check();
                pending.BudgetBytes = PixelBudget.Reserve(plan.BudgetBytes, check);
                using (var surface = new Bitmap(plan.SurfaceWidth, plan.SurfaceHeight, PixelFormat.Format32bppArgb))
                {
                    SampleInto(surface, plan, pending);
                    if (check != null) check();

                    pending.SurfaceDigest = DigestScaled(surface, 320);
                    // The evidence crop reads the *screen* pixels only: a window capture that fell back to
                    // the screen counts as a screen capture here, exactly as the old handler treated it.
                    pending.EvidenceDigest = EvidenceDigest(surface, plan, pending.CaptureSource);

                    bool cropOnly = plan.CropX != 0 || plan.CropY != 0
                        || plan.CropWidth != surface.Width || plan.CropHeight != surface.Height;
                    Bitmap frame = surface;
                    Bitmap cropped = null;
                    Bitmap scaled = null;
                    try
                    {
                        if (cropOnly)
                        {
                            cropped = surface.Clone(
                                new Rectangle(plan.CropX, plan.CropY, plan.CropWidth, plan.CropHeight),
                                PixelFormat.Format32bppArgb);
                            frame = cropped;
                        }
                        pending.SourceWidth = frame.Width;
                        pending.SourceHeight = frame.Height;
                        pending.EncodedWidth = Math.Max(1, (int)Math.Round(frame.Width * plan.Scale));
                        pending.EncodedHeight = Math.Max(1, (int)Math.Round(frame.Height * plan.Scale));
                        Bitmap deliver = frame;
                        if (pending.EncodedWidth != frame.Width || pending.EncodedHeight != frame.Height)
                        {
                            scaled = Resize(frame, pending.EncodedWidth, pending.EncodedHeight);
                            deliver = scaled;
                        }
                        if (check != null) check();
                        // 编码到本请求私有的临时文件；发布阶段才提交成目标文件。
                        ImageEncodingResult result = ImageFiles.SaveFrame(deliver, plan.TempPath, plan.Format, plan.Quality, plan.Request, check);
                        pending.EncodedWidth = result.Width > 0 ? result.Width : pending.EncodedWidth;
                        pending.EncodedHeight = result.Height > 0 ? result.Height : pending.EncodedHeight;
                        encoded = true;
                    }
                    finally
                    {
                        if (scaled != null) scaled.Dispose();
                        if (cropped != null) cropped.Dispose();
                    }
                }
                if (!encoded) throw new InvalidOperationException("[CAPTURE_ENCODE_FAILED] the sample produced no encoding");
                return pending;
            }
            catch (Exception)
            {
                // A failed sample must give its budget and its path back: the next request needs them,
                // and the path must not stay locked because this one died midway.
                PixelBudget.Release(pending.BudgetBytes);
                pending.BudgetBytes = 0;
                CapturePaths.Release(plan.FinalPath, plan.RequestId);
                TryDelete(plan.TempPath);
                throw;
            }
        }

        /* ─────────────── 3. publish（协调线程，短） ─────────────── */

        public static void Discard(object planValue, object pendingValue)
        {
            var plan = planValue as CapturePlan;
            var pending = pendingValue as PendingCapture;
            if (pending != null) PixelBudget.Release(Interlocked.Exchange(ref pending.BudgetBytes, 0));
            if (plan == null) return;
            CapturePaths.Release(plan.FinalPath, plan.RequestId);
            TryDelete(plan.TempPath);
        }

        /// <summary>
        /// Commit the temp file as the caller's file and hand back the receipt fields. Frame registration
        /// stays with the caller: `FrameRuntime`'s tables are only ever touched on the coordinator thread.
        /// </summary>
        public static object PublishCapture(object planValue, object pendingValue)
        {
            var plan = planValue as CapturePlan;
            if (plan == null) throw new InvalidOperationException("[CAPTURE_PUBLISH_FAILED] no capture plan");
            var pending = pendingValue as PendingCapture;
            if (pending == null) throw new InvalidOperationException("[CAPTURE_PUBLISH_FAILED] no pending capture");
            try
            {
                if (!File.Exists(pending.TempPath)) throw new InvalidOperationException("[CAPTURE_PUBLISH_FAILED] the sample file disappeared before it could be published");
                long bytes = new FileInfo(pending.TempPath).Length;
                try
                {
                    if (File.Exists(plan.FinalPath)) File.Replace(pending.TempPath, plan.FinalPath, null);
                    else File.Move(pending.TempPath, plan.FinalPath);
                }
                catch (Exception problem)
                {
                    throw new IOException("[CAPTURE_WRITE_FAILED] Cannot commit screenshot destination '" + plan.FinalPath + "': " + problem.Message, problem);
                }
                pending.Bytes = bytes;
                var verification = new List<object>();
                foreach (string line in pending.Verification) verification.Add(line);
                return R.Map(new object[]{
                    "source", pending.CaptureSource,
                    "hasContent", pending.HasContent,
                    "surfaceDigest", pending.SurfaceDigest,
                    "evidenceDigest", pending.EvidenceDigest,
                    "encodedWidth", pending.EncodedWidth,
                    "encodedHeight", pending.EncodedHeight,
                    "sourceWidth", pending.SourceWidth,
                    "sourceHeight", pending.SourceHeight,
                    "bytes", pending.Bytes,
                    "verification", verification,
                    "sampledAt", pending.SampledAtUnixMs,
                });
            }
            finally
            {
                PixelBudget.Release(pending.BudgetBytes);
                pending.BudgetBytes = 0;
                CapturePaths.Release(plan.FinalPath, plan.RequestId);
                TryDelete(plan.TempPath);
            }
        }

        /* ─────────────── 采样本体 ─────────────── */

        static void SampleInto(Bitmap surface, CapturePlan plan, PendingCapture pending)
        {
            pending.HasContent = false;
            if (plan.CaptureSource == "window")
            {
                var visible = new DshNative.RECT {
                    Left = plan.SurfaceX, Top = plan.SurfaceY,
                    Right = plan.SurfaceX + plan.SurfaceWidth, Bottom = plan.SurfaceY + plan.SurfaceHeight,
                };
                bool drew = DshNative.CaptureWindowToBitmap(plan.Hwnd, surface, visible, MaxCapturePixels);
                if (!drew) pending.Verification.Add("PrintWindow reported failure");
                pending.HasContent = HasContent(surface);
                if (pending.HasContent)
                {
                    pending.Verification.Add("the window rendered its own pixels");
                    return;
                }
                pending.Verification.Add("the window rendered a uniform frame");
                pending.CaptureSource = "screen";
                pending.Verification.Add("fell back to the screen, which shows whatever covers the window");
            }

            if (plan.DeferScreenFallback)
                throw new InvalidOperationException("[CAPTURE_SCREEN_FALLBACK_REQUIRED] the window did not supply a usable frame");
            using (var graphics = Graphics.FromImage(surface))
                graphics.CopyFromScreen(plan.SurfaceX, plan.SurfaceY, 0, 0,
                    new Size(plan.SurfaceWidth, plan.SurfaceHeight), CopyPixelOperation.SourceCopy);
            if (plan.CaptureSource != "window") pending.HasContent = HasContent(surface);
        }

        static string EvidenceDigest(Bitmap surface, CapturePlan plan, string captureSource)
        {
            object raw = plan.EvidenceRect;
            if (raw == null || captureSource != "screen") return "";
            try
            {
                int ex = Int(raw, "x"), ey = Int(raw, "y"), ew = Int(raw, "width"), eh = Int(raw, "height");
                object rawSide = raw is IDictionary ? ((IDictionary)raw)["maxSide"] : null;
                int maxSide = rawSide == null ? 320 : ToInt(rawSide);
                bool inside = ew > 0 && eh > 0
                    && ex >= plan.SurfaceX && ey >= plan.SurfaceY
                    && ex + ew <= plan.SurfaceX + plan.SurfaceWidth
                    && ey + eh <= plan.SurfaceY + plan.SurfaceHeight;
                if (!inside) return "";
                using (Bitmap crop = surface.Clone(new Rectangle(ex - plan.SurfaceX, ey - plan.SurfaceY, ew, eh), PixelFormat.Format32bppArgb))
                {
                    return DigestScaled(crop, maxSide);
                }
            }
            catch (Exception) { return ""; }
        }

        /* ─────────────── 与生成代码逐位等价的位图辅助 ─────────────── */

        /// <summary>
        /// `Test-BitmapHasContent` (Worker.Generated.cs `F_Test_BitmapHasContent_121`): a 24x16 grid of
        /// `GetPixel` samples, luminance = (30R + 59G + 11B) / 100 in integers, and "has content" means
        /// the luminance range over that grid exceeds 8. Same grid, same integer arithmetic, same answer.
        /// </summary>
        internal static bool HasContent(Bitmap bitmap)
        {
            if (bitmap == null) return false;
            int w = bitmap.Width, h = bitmap.Height;
            if (w <= 0 || h <= 0) return false;
            int cols = 24, rows = 16;
            if (w < cols) cols = w;
            if (h < rows) rows = h;
            int minLum = 255, maxLum = 0;
            for (int i = 0; i < cols; i++)
            {
                for (int j = 0; j < rows; j++)
                {
                    int x = (int)((long)i * (w - 1) / Math.Max(1, cols - 1));
                    int y = (int)((long)j * (h - 1) / Math.Max(1, rows - 1));
                    Color c = bitmap.GetPixel(x, y);
                    int lum = (c.R * 30 + c.G * 59 + c.B * 11) / 100;
                    if (lum < minLum) minLum = lum;
                    if (lum > maxLum) maxLum = lum;
                }
            }
            return maxLum - minLum > 8;
        }

        /// <summary>
        /// `Get-BitmapDigest` (`F_Get_BitmapDigest_91`): SHA-256 over `abs(Stride) * Height` bytes of a
        /// 32bppArgb READONLY lock, as lowercase hex without dashes, first 16 chars.
        /// </summary>
        internal static string Digest(Bitmap bitmap)
        {
            if (bitmap == null) return "";
            BitmapData data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            byte[] buffer;
            try
            {
                int length = Math.Abs(data.Stride) * bitmap.Height;
                buffer = new byte[length];
                System.Runtime.InteropServices.Marshal.Copy(data.Scan0, buffer, 0, length);
            }
            finally { bitmap.UnlockBits(data); }
            using (var sha = SHA256.Create())
            {
                string hex = BitConverter.ToString(sha.ComputeHash(buffer)).Replace("-", "");
                return hex.Substring(0, 16).ToLowerInvariant();
            }
        }

        /// <summary>
        /// `Get-BitmapDigestScaled` (`F_Get_BitmapDigestScaled_92`): scale the long side down to `maxSide`
        /// with `InterpolationMode.Low`, then digest the whole bitmap.
        /// </summary>
        internal static string DigestScaled(Bitmap bitmap, int maxSide)
        {
            if (bitmap == null) return "";
            int w = bitmap.Width, h = bitmap.Height;
            if (w <= 0 || h <= 0) return "";
            double scale = 1;
            long longest = Math.Max(w, h);
            if (maxSide > 0 && longest > maxSide) scale = (double)maxSide / longest;
            int iw = Math.Max(1, (int)Math.Round(w * scale));
            int ih = Math.Max(1, (int)Math.Round(h * scale));
            if (iw == w && ih == h) return Digest(bitmap);
            using (var small = new Bitmap(iw, ih, PixelFormat.Format32bppArgb))
            {
                using (var graphics = Graphics.FromImage(small))
                {
                    graphics.InterpolationMode = InterpolationMode.Low;
                    graphics.DrawImage(bitmap, 0, 0, iw, ih);
                }
                return Digest(small);
            }
        }

        /// <summary>The resize the handler used in place: HighQualityBilinear, HighQuality pixel offset.</summary>
        static Bitmap Resize(Bitmap source, int width, int height)
        {
            var variant = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            try
            {
                using (var graphics = Graphics.FromImage(variant))
                {
                    graphics.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    graphics.DrawImage(source, 0, 0, width, height);
                }
                return variant;
            }
            catch (Exception)
            {
                variant.Dispose();
                throw;
            }
        }

        /* ─────────────── 小工具 ─────────────── */

        static int Int(object map, string key)
        {
            object value = R.Member(map, key);
            return ToInt(value);
        }

        static int ToInt(object value)
        {
            if (value == null) return 0;
            try { return Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture); }
            catch (Exception) { return 0; }
        }

        static double ToDouble(object value, double fallback)
        {
            if (value == null) return fallback;
            try { return Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture); }
            catch (Exception) { return fallback; }
        }

        /// <summary>The scope keeps the window handle as an `IntPtr`; anything else is a number.</summary>
        static IntPtr ToHwnd(object value)
        {
            if (value == null) return IntPtr.Zero;
            if (value is IntPtr) return (IntPtr)value;
            try { return new IntPtr(Convert.ToInt64(value, System.Globalization.CultureInfo.InvariantCulture)); }
            catch (Exception) { return IntPtr.Zero; }
        }

        static void EnsureDirectory(string path)
        {
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!String.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            }
            catch (Exception problem)
            {
                throw new IOException("[CAPTURE_WRITE_FAILED] Cannot create the screenshot directory for '" + path + "': " + problem.Message, problem);
            }
        }

        static void TryDelete(string path)
        {
            if (String.IsNullOrEmpty(path)) return;
            try { if (File.Exists(path)) File.Delete(path); } catch (Exception) { /* the next request overwrites it */ }
        }

        static string Safe(string text)
        {
            if (String.IsNullOrEmpty(text)) return "gen";
            var buffer = new System.Text.StringBuilder(text.Length);
            foreach (char c in text) buffer.Append(char.IsLetterOrDigit(c) ? c : '_');
            return buffer.ToString();
        }
    }
}
