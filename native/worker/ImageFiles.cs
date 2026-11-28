using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace DshWorker
{
    /// <summary>
    /// Encoding one sample into the variants a request needs (第二阶段 S1).
    ///
    /// 原来的形状：`RequestedScale`/`LastWidth`/`LastHeight`/`LastEncodes` 是**进程状态**，一次
    /// 捕获写、下一次读；`Save` 里还藏着一条"超预算就缩小重来"的循环。那两条合起来有两个毛病：
    ///
    ///   1. 两个请求会互相覆盖对方的字段（第二个请求没设 `detail`，第一个的还在）；
    ///   2. 宿主为了让 `detail: high` 的图进预算，只能**重新截一次**——多一次真采样，而屏幕可能已经变了。
    ///
    /// 现在的形状：请求是不可变的 <see cref="ImageRequest"/>，结果是 <see cref="ImageEncodingResult"/>；
    /// `EncodeVariants` 对**同一份像素**生成需要的那几种尺寸/质量，先查内容寻址的编码缓存，命中就不编码。
    /// 交付的那一份写盘，其余变体留在缓存里，下一次同规格请求直接命中。
    /// </summary>
    static class ImageFiles
    {
        static readonly Lazy<ImageCodecInfo> Jpeg = new Lazy<ImageCodecInfo>(() =>
            ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid));

        /// <summary>
        /// This command's immutable image policy. Rebuilt by <see cref="Configure"/> on every request.
        ///
        /// 方案 §6.5：它原来是**进程级**静态字段，两条截图同时 `Configure` 会互相覆盖——第二个请求的
        /// 策略顶掉第一个，而第一个还在编码。现在它是 `[ThreadStatic]`：`Configure` 由执行线程在派发
        /// 前调用，同一条执行线程上的编码读到的永远是它自己那条请求的策略。真正的快路径
        /// （`CaptureWork` 与 WGC/DXGI）还把 <see cref="ImageRequest"/> **显式**传进 `SaveFrame`，连这个
        /// 线程槽都不读；它只是给"只能读字段"的旧调用点（生成的 `Save-BitmapToFile`）留的兼容位。
        /// </summary>
        [ThreadStatic]
        public static ImageRequest Current = ImageRequest.FromArgs(null, "png", 90);

        // 旧调用方（生成代码 `Save-BitmapToFile`、DXGI/WGC 回执）读的是这几个字段。它们现在是**输出**，
        // 而且都按执行线程隔离（`[ThreadStatic]`）：两条并发请求各自读自己的那一份，不再互相串味。
        // 新代码不读它们——`SaveFrame`/`EncodeVariants` 把 `ImageEncodingResult` 直接返回。
        [ThreadStatic]
        public static int LastWidth, LastHeight, LastEncodes;
        [ThreadStatic]
        public static bool LastCacheHit;

        /// <summary>Last result, for call sites that can only read a field (the generated handler).</summary>
        [ThreadStatic]
        public static ImageEncodingResult LastResult;

        /// <summary>Rebuild the request from one command's arguments. Nothing survives from the previous one.</summary>
        public static void Configure(object args)
        {
            Current = ImageRequest.FromArgs(args, "png", 90);
            LastEncodes = 0;
            LastCacheHit = false;
            // 每条请求在自己的执行线程上从空结果开始：失败/取消的请求不会把上一条的尺寸与编码数留给调用方。
            LastResult = new ImageEncodingResult();
        }

        const int CacheEntries = 12;
        const int CacheBytes = 24 * 1024 * 1024;
        static readonly Dictionary<string, byte[]> Cache = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        static readonly Queue<string> Order = new Queue<string>();
        static long cacheBytes;
        /// <summary>
        /// 方案 §6.6：只保护"查找 / 插入 / 淘汰"这三步的短锁。像素摘要、Resize、编码、磁盘写都在锁外——
        /// 两条请求可以同时在算各自的图，只有改表的那一下排队。并发 miss 同一 key 允许各算一次，插入时
        /// 二次检查，容量不会被重复累加，`Order` 也不会出现同一个 key 两次。
        /// </summary>
        static readonly object cacheGate = new object();

        static int Limit(object args, string key, int fallback, int min, int max)
        {
            object value = R.Member(args, key);
            if (value == null) return fallback;
            try { return Math.Max(min, Math.Min(max, Convert.ToInt32(value))); }
            catch (Exception) { return fallback; }
        }

        /// <summary>
        /// One digest over every pixel of the sample, plus its size and pixel format.
        ///
        /// 逐像素、不缩放：`Get-BitmapDigestScaled` 那种"缩略图摘要"能证明两张图**看着像**，不能证明
        /// 像素相同；而编码缓存要的正是后者。尺寸与格式一起进摘要，所以同内容不同尺寸不会被当成同一张。
        /// </summary>
        static string PixelDigest(Bitmap bitmap)
        {
            using (var sha = SHA256.Create())
            {
                byte[] header = Encoding.UTF8.GetBytes(bitmap.Width.ToString() + "x" + bitmap.Height.ToString() + "|" + bitmap.PixelFormat.ToString());
                sha.TransformBlock(header, 0, header.Length, null, 0);
                BitmapData data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    byte[] row = new byte[checked(bitmap.Width * 4)];
                    for (int y = 0; y < bitmap.Height; y++)
                    {
                        Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, row.Length);
                        sha.TransformBlock(row, 0, row.Length, null, 0);
                    }
                }
                finally { bitmap.UnlockBits(data); }
                sha.TransformFinalBlock(new byte[0], 0, 0);
                return BitConverter.ToString(sha.Hash);
            }
        }

        /// <summary>Encode one already-sized bitmap, through the content-addressed cache.</summary>
        static byte[] EncodeCached(Bitmap bitmap, ImageRequest request, EncodedVariant variant, Action check)
        {
            string digest = PixelDigest(bitmap);
            string key = request.CacheKey(digest, bitmap.Width, bitmap.Height, variant.Format, variant.Quality);
            byte[] cached;
            lock (cacheGate) { Cache.TryGetValue(key, out cached); }
            if (cached != null)
            {
                variant.CacheHit = true;
                variant.Bytes = cached.Length;
                return cached;
            }
            check?.Invoke();
            var clock = System.Diagnostics.Stopwatch.StartNew();
            byte[] bytes;
            using (var stream = new MemoryStream())
            {
                if (variant.Format == "jpeg" || variant.Format == "jpg")
                {
                    using (var parameters = new EncoderParameters(1))
                    {
                        parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(1, Math.Min(100, variant.Quality)));
                        bitmap.Save(stream, Jpeg.Value, parameters);
                    }
                }
                else bitmap.Save(stream, ImageFormat.Png);
                bytes = stream.ToArray();
            }
            variant.EncodeMs = clock.ElapsedMilliseconds;
            variant.Bytes = bytes.Length;
            if (bytes.Length <= 8 * 1024 * 1024)
            {
                // 插入与淘汰是唯一的持锁段。并发 miss 同一 key 时第二次插入直接让位：容量不重复累加，
                // `Order` 也不出现重复的 key。淘汰只移除引用——仍然被某条请求持有的 byte[] 不会被清空。
                lock (cacheGate)
                {
                    if (Cache.ContainsKey(key)) return bytes;
                    while (Order.Count > 0 && (Order.Count >= CacheEntries || cacheBytes + bytes.Length > CacheBytes))
                    {
                        string old = Order.Dequeue();
                        byte[] evicted;
                        if (Cache.TryGetValue(old, out evicted)) { cacheBytes -= evicted.Length; Cache.Remove(old); }
                    }
                    Cache[key] = bytes;
                    Order.Enqueue(key);
                    cacheBytes += bytes.Length;
                }
            }
            return bytes;
        }

        static Bitmap Resize(Bitmap source, int width, int height)
        {
            var variant = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            try
            {
                using (var graphics = Graphics.FromImage(variant))
                {
                    graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                    graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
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

        /// <summary>
        /// Encode one sample into the variants this request needs, and deliver the first one that fits.
        ///
        /// 停止条件与旧循环一致：`legacy` 只编码一次；其余按**实际字节数**决定要不要再小一档
        /// （`sqrt(ceiling/bytes)*0.95`，夹在 0.2–0.9）。区别只在于下一档是**对同一份像素重采样**，
        /// 不是重新截屏。`request.ExplicitVariants` 非空时按调用方给的顺序试，不再自己算下一档。
        /// </summary>
        public static ImageEncodingResult EncodeVariants(ImageBuffer buffer, string path, ImageRequest request, double plannedScale, string format, int quality, Action check = null)
        {
            if (buffer == null) throw new ArgumentNullException("buffer");
            var result = new ImageEncodingResult { Path = path, Format = format };
            var variants = new List<EncodedVariant>();
            var explicitVariants = request == null ? new ImageVariantSpec[0] : request.ExplicitVariants;
            int ceiling = request == null ? int.MaxValue : request.ByteCeiling;
            bool budgeted = request != null && request.Budgeted;

            int sourceWidth, sourceHeight;
            using (var lease = buffer.Acquire())
            {
                sourceWidth = lease.Bitmap.Width;
                sourceHeight = lease.Bitmap.Height;
            }
            double scale = plannedScale <= 0 ? 1 : Math.Min(1, plannedScale);
            if (request != null && explicitVariants.Length == 0) scale = Math.Min(scale, request.BaseScale(sourceWidth, sourceHeight));

            byte[] delivered = null;
            int deliveredWidth = 0, deliveredHeight = 0;
            double deliveredScale = scale;
            string deliveredFormat = format;
            byte[] lastDelivered = null;
            int lastWidth = 0, lastHeight = 0;
            double lastScale = scale;
            string lastFormat = format;

            int attempts = explicitVariants.Length > 0 ? Math.Max(1, explicitVariants.Length) : 4;
            for (int attempt = 0; attempt < attempts; attempt++)
            {
                check?.Invoke();
                var spec = explicitVariants.Length > 0
                    ? explicitVariants[Math.Min(attempt, explicitVariants.Length - 1)]
                    : new ImageVariantSpec(scale, quality, format);
                if (explicitVariants.Length > 0 && attempt >= explicitVariants.Length) break;
                double usingScale = explicitVariants.Length > 0 ? spec.Scale : scale;
                int width = Math.Max(1, (int)Math.Round(sourceWidth * usingScale));
                int height = Math.Max(1, (int)Math.Round(sourceHeight * usingScale));
                var variant = new EncodedVariant
                {
                    Format = spec.Format == "" ? format : spec.Format,
                    Scale = usingScale,
                    Quality = spec.Quality,
                    Width = width,
                    Height = height,
                };
                byte[] bytes;
                using (var lease = buffer.Acquire())
                {
                    if (width == lease.Bitmap.Width && height == lease.Bitmap.Height)
                    {
                        bytes = EncodeCached(lease.Bitmap, request, variant, check);
                    }
                    else
                    {
                        using (var scaled = Resize(lease.Bitmap, width, height))
                        {
                            bytes = EncodeCached(scaled, request, variant, check);
                        }
                    }
                }
                variants.Add(variant);
                bool fits = !budgeted || bytes.Length <= ceiling;
                // 交付**第一条装得下的**；没有一条装得下时交付最后一条，下面统一报预算失败。
                // （早先这里写的是"没交付过或者装得下就覆盖"，于是第二个尺寸会顶掉第一个——
                //   一张要 400x300 的调用会收到 200x150，而两者都"装得下"。）
                lastDelivered = bytes;
                lastWidth = width;
                lastHeight = height;
                lastScale = usingScale;
                lastFormat = variant.Format;
                if (delivered == null && fits)
                {
                    delivered = bytes;
                    deliveredWidth = width;
                    deliveredHeight = height;
                    deliveredScale = usingScale;
                    deliveredFormat = variant.Format;
                }
                if (explicitVariants.Length > 0)
                {
                    // 调用方点名要的那几种尺寸**都要生成**：它要的可能就是两张不同大小的图，而不是
                    // "给我一张能装下的"。所以这里不早停。
                    continue;
                }
                if (fits || !budgeted) break;
                scale = Math.Max(0.2, Math.Min(0.9, Math.Sqrt((double)ceiling / Math.Max(1, bytes.Length)) * 0.95)) * usingScale;
                if (scale <= 0.05) break;
            }
            if (delivered == null)
            {
                delivered = lastDelivered;
                deliveredWidth = lastWidth;
                deliveredHeight = lastHeight;
                deliveredScale = lastScale;
                deliveredFormat = lastFormat;
            }

            if (budgeted && delivered != null && delivered.Length > ceiling)
            {
                throw new InvalidOperationException("[IMAGE_BUDGET_EXCEEDED] four variants from this sample could not meet the byte ceiling");
            }
            check?.Invoke();
            // 方案 §6.8：临时名里带 generation + requestId + 随机尾，不用共享的 RequestSeq 当唯一依据——
            // 两条请求即使在同一轮里被受理，也不会算出同一个名字。
            string pending = path + ".pending-" + TempTag();
            try
            {
                File.WriteAllBytes(pending, delivered ?? new byte[0]);
                check?.Invoke();
                if (File.Exists(path)) File.Replace(pending, path, null);
                else File.Move(pending, path);
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception e)
            {
                throw new IOException("[CAPTURE_WRITE_FAILED] Cannot commit screenshot destination '" + path + "': " + e.Message, e);
            }
            finally
            {
                if (File.Exists(pending)) File.Delete(pending);
            }

            result.Width = deliveredWidth;
            result.Height = deliveredHeight;
            result.Scale = deliveredWidth <= 0 ? deliveredScale : (double)deliveredWidth / Math.Max(1, sourceWidth);
            result.Bytes = delivered == null ? 0 : delivered.Length;
            result.Format = deliveredFormat;
            result.Variants.AddRange(variants);
            foreach (var variant in variants)
            {
                if (variant.CacheHit) result.CacheHits += 1;
                else result.Encodes += 1;
            }
            result.EncodeMs = variants.Sum(v => v.EncodeMs);
            LastWidth = deliveredWidth;
            LastHeight = deliveredHeight;
            LastEncodes = result.Encodes;
            LastCacheHit = result.CacheHits > 0;
            LastResult = result;
            return result;
        }

        /// <summary>
        /// The `nativeEncoding` receipt for one result: one sample, how many encodings it cost, how many
        /// came from the cache, and the size of every variant that was produced. The host reads this to
        /// decide whether it still has to re-capture for the byte budget — it does not.
        /// </summary>
        public static object EncodingReceipt(ImageEncodingResult result)
        {
            if (result == null) return R.Map(new object[] { "samples", 0, "encodes", 0, "cacheHits", 0, "cacheHit", false });
            var variants = new List<object>();
            foreach (var one in result.Variants)
            {
                variants.Add(R.Map(new object[]{
                    "scale", one.Scale, "quality", one.Quality, "width", one.Width, "height", one.Height,
                    "bytes", one.Bytes, "cacheHit", one.CacheHit, "encodeMs", one.EncodeMs
                }));
            }
            return R.Map(new object[]{
                "samples", result.Samples, "encodes", result.Encodes, "cacheHits", result.CacheHits,
                "cacheHit", result.CacheHit, "encodeMs", result.EncodeMs, "variants", variants.ToArray()
            });
        }

        /// <summary>
        /// The encoding entry point the capture fast path uses: an **explicit** request, an explicit
        /// result, and no dependency on the process-wide `Last*` fields.
        ///
        /// `WithScale(1)` is deliberate: the caller already resized the bitmap to the encoded size, so the
        /// request's own `scale` must not be applied a second time.
        /// </summary>
        public static ImageEncodingResult SaveFrame(Bitmap bitmap, string path, string format, int quality, ImageRequest request, Action check = null)
        {
            ImageRequest policy = request ?? Current ?? ImageRequest.FromArgs(null, format, quality);
            return EncodeVariants(bitmap, path, policy.WithScale(1), 1, format, quality, check);
        }

        /// <summary>Convenience overload for a bitmap the caller keeps alive for this call.</summary>
        public static ImageEncodingResult EncodeVariants(Bitmap source, string path, ImageRequest request, double plannedScale, string format, int quality, Action check = null)
        {
            using (var buffer = ImageBuffer.Watch(source))
            {
                return EncodeVariants(buffer, path, request, plannedScale, format, quality, check);
            }
        }

        /// <summary>
        /// The old single-image entry point, kept as an adapter: one format, one quality, the request's
        /// own policy — **without** applying `scale` again.
        ///
        /// 这一点是必须的：生成的 `screenshot` 处理器已经按 `scale` 把位图缩过一次，再按同一份
        /// `args.scale` 缩第二次会得到 0.5 × 0.5 = 0.25 的图（`native-runtime-test` 抓到过：300×200
        /// 的 `scale: 0.5` 区域交付成 75 宽）。需要的调用方用 `SaveScaled` 显式给出比例。
        /// </summary>
        public static ImageEncodingResult Save(Bitmap bitmap, string path, string format, int quality, Action check = null)
        {
            ImageRequest request = Current ?? ImageRequest.FromArgs(null, format, quality);
            // `WithScale(1)`：位图已经是调用方要的尺寸，请求里的 scale 不能再乘一次。
            return EncodeVariants(bitmap, path, request.WithScale(1), 1, format, quality, check);
        }

        /// <summary>Like <see cref="Save"/>, but the caller asks for a scale the bitmap has not had yet.</summary>
        public static ImageEncodingResult SaveScaled(Bitmap bitmap, string path, string format, int quality, double scale, Action check = null)
        {
            ImageRequest request = Current ?? ImageRequest.FromArgs(null, format, quality);
            double planned = scale <= 0 ? 1 : Math.Min(1, scale);
            return EncodeVariants(bitmap, path, request.WithScale(planned), planned, format, quality, check);
        }

        /// <summary>The same, with the request owned by the caller instead of by the executing thread.</summary>
        public static ImageEncodingResult SaveScaled(Bitmap bitmap, string path, string format, int quality, double scale, ImageRequest request, Action check = null)
        {
            ImageRequest policy = request ?? Current ?? ImageRequest.FromArgs(null, format, quality);
            double planned = scale <= 0 ? 1 : Math.Min(1, scale);
            return EncodeVariants(bitmap, path, policy.WithScale(planned), planned, format, quality, check);
        }

        /// <summary>Generation + request id + a random tail: unique per request, and readable in a leftover file.</summary>
        static string TempTag()
        {
            RequestContext ctx = RequestContext.Current;
            string generation = ctx != null ? ctx.Generation : ProtocolWriter.Generation;
            long id = ctx != null ? ctx.Id : 0;
            var builder = new StringBuilder();
            foreach (char c in generation ?? "") builder.Append(Char.IsLetterOrDigit(c) ? c : '_');
            if (builder.Length == 0) builder.Append("gen");
            builder.Append('-').Append(id.ToString(System.Globalization.CultureInfo.InvariantCulture));
            builder.Append('-').Append(Guid.NewGuid().ToString("N").Substring(0, 8));
            return builder.ToString();
        }

        static void Check(Action extra = null)
        {
            if (extra != null) extra.Invoke();
            // 编码是两条请求真正重叠的地方（方案 §五.1）：这里只能看"本请求"的取消，
            // 共享标记文件里写的是别人的 request id 时不能把 B 的编码也打断。
            // RequestCancellation.Cancelled 解析 RequestContext.Current（lane 线程已绑定），
            // 数字 body 只命中对应的 id，空 body 仍保留"整个 worker 停止"的旧语义。
            if (RequestCancellation.Cancelled) throw new OperationCanceledException("[CANCELED] encoding cancelled before commit");
        }

        // Open the destination in managed code: GDI+ otherwise collapses path, access,
        // sharing and encoder failures into the same "generic error".
        public static void SaveUncached(Bitmap bitmap, string path, string format, int quality)
        {
            FileStream stream;
            try { stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read); }
            catch (Exception e) { throw new IOException("[CAPTURE_WRITE_FAILED] Cannot open screenshot destination '" + path + "': " + e.Message, e); }
            using (stream)
            {
                try
                {
                    if (format == "jpeg" || format == "jpg")
                    {
                        using (var parameters = new EncoderParameters(1))
                        {
                            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(1, Math.Min(100, quality)));
                            bitmap.Save(stream, Jpeg.Value, parameters);
                        }
                    }
                    else bitmap.Save(stream, ImageFormat.Png);
                }
                catch (Exception e) { throw new IOException("[CAPTURE_ENCODE_FAILED] Cannot encode " + format + " screenshot to '" + path + "': " + e.Message, e); }
            }
        }
    }
}
