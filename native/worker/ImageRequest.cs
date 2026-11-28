// 一张图的**请求**与**结果**（第二阶段 S1：采集与编码分离）.
//
// 这里搬走的是原先挂在 `ImageFiles` 上的四个静态可变字段：`RequestedScale`、`LastWidth`、
// `LastHeight`、`LastEncodes`。它们是"上一次请求"的残留，于是同一个进程里两次捕获会互相串味：
// 第二次只设了 `scale` 没设 `detail`，第一次的 `detail` 还在；一次失败的编码会把上一次的编号留给
// 调用方读。请求是不可变的，结果是独立对象，两者都不再是进程状态。
//
// 契约（与 internal/image-budget.mjs 的 `nativeEncodingReceipt` 一一对应）：
//   * `ImageRequest.FromArgs(args)` —— 每次命令一条，字段来自 `detail`/`scale`/`maxEdge`/
//     `maxBytes`/`quality`/`format`/`variants`，以及"要的是哪块画面"（window/display/surface/
//     region/regionSpace/cropKey）。
//   * `Variants` —— 这一次**允许**生成的编码变体，按优先级排列。空表示"按 detail 自己算第一档，
//     再按实际字节数往下收"。生成是逐级的：够小就停，只生成真正需要的那些；全部命中缓存时一次编码
//     都不做。
//   * `ImageEncodingResult` —— 交付的那一份（路径/宽高/字节/比例）加上每一步的记账：几次采样、
//     几次编码、几次缓存命中、每个变体的尺寸。回执里的 `nativeEncoding` 就是它，不用再去读静态字段。
//
// 编码器版本参与缓存键：换了编码器（或换了缩放算法）就必须换键，否则"同一份像素"会被一份旧编码
// 冒充。`EncoderVersion` 由此递增，`ImageFiles` 的缓存键里带着它。

using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;

namespace DshWorker
{
    /// <summary>One encoding a caller *may* want from a single sample.</summary>
    public sealed class ImageVariantSpec
    {
        public readonly double Scale;
        public readonly int Quality;
        public readonly string Format;

        public ImageVariantSpec(double scale, int quality, string format)
        {
            Scale = scale <= 0 ? 1 : Math.Min(1, scale);
            Quality = quality < 1 ? 90 : (quality > 100 ? 100 : quality);
            Format = string.IsNullOrEmpty(format) ? "png" : format;
        }

        /// <summary>
        /// `args.variants` as a list. A malformed entry is skipped rather than turned into a failure:
        /// variants are an optimisation, and a bad hint must not stop the capture itself.
        /// </summary>
        public static ImageVariantSpec[] FromArgs(object args, string fallbackFormat, int fallbackQuality)
        {
            var list = new List<ImageVariantSpec>();
            object raw = R.Member(args, "variants");
            var rows = raw as IEnumerable;
            if (raw == null || rows == null || raw is string) return list.ToArray();
            foreach (object row in rows)
            {
                if (row == null) continue;
                double scale = 1;
                int quality = fallbackQuality;
                string format = fallbackFormat;
                object scaleValue = R.Member(row, "scale");
                if (scaleValue != null) { try { scale = Convert.ToDouble(scaleValue, CultureInfo.InvariantCulture); } catch (Exception) { continue; } }
                object qualityValue = R.Member(row, "quality");
                if (qualityValue != null) { try { quality = Convert.ToInt32(qualityValue, CultureInfo.InvariantCulture); } catch (Exception) { quality = fallbackQuality; } }
                object formatValue = R.Member(row, "format");
                if (formatValue != null) { string text = R.Str(formatValue); if (text != "") format = text; }
                if (scale <= 0 || scale > 1) continue;
                list.Add(new ImageVariantSpec(scale, quality, format));
                if (list.Count >= 8) break;
            }
            return list.ToArray();
        }
    }

    /// <summary>Immutable per-request image policy. Nothing here is shared between two commands.</summary>
    public sealed class ImageRequest
    {
        /// <summary>Bumped when the encoder, the resampler or the cache key layout changes.</summary>
        public const int EncoderVersion = 2;

        public readonly string Detail;
        public readonly string Format;
        public readonly string Context;
        public readonly string CropKey;
        public readonly double Scale;
        public readonly int MaxEdge;
        public readonly int MaxBytes;
        public readonly int Quality;
        public readonly ImageVariantSpec[] Variants;

        private ImageRequest(string detail, string format, string context, string cropKey, double scale, int maxEdge, int maxBytes, int quality, ImageVariantSpec[] variants)
        {
            Detail = detail;
            Format = format;
            Context = context;
            CropKey = cropKey;
            Scale = scale;
            MaxEdge = maxEdge;
            MaxBytes = maxBytes;
            Quality = quality;
            Variants = variants ?? new ImageVariantSpec[0];
        }

        public static ImageRequest FromArgs(object args, string defaultFormat, int defaultQuality)
        {
            string detail = R.Str(R.Member(args, "detail"));
            if (detail == "") detail = "legacy";
            string format = R.Str(R.Member(args, "format"));
            if (format == "") format = defaultFormat;
            double scale = 1;
            object rawScale = R.Member(args, "scale");
            if (rawScale != null)
            {
                try { scale = Math.Max(0.05, Math.Min(1, Convert.ToDouble(rawScale, CultureInfo.InvariantCulture))); }
                catch (Exception) { scale = 1; }
            }
            int quality = defaultQuality;
            object rawQuality = R.Member(args, "quality");
            if (rawQuality != null) { try { quality = Convert.ToInt32(rawQuality, CultureInfo.InvariantCulture); } catch (Exception) { quality = defaultQuality; } }
            if (quality < 1) quality = 1;
            if (quality > 100) quality = 100;
            string context = R.Serialize(R.Map(new object[]{
                "window", R.Member(args, "window"), "display", R.Member(args, "display"),
                "surface", R.Member(args, "surface"), "region", R.Member(args, "region"),
                "regionSpace", R.Member(args, "regionSpace")
            }));
            string crop = R.Str(R.Member(args, "cropKey"));
            return new ImageRequest(
                detail,
                format,
                context,
                crop,
                scale,
                Limit(args, "maxEdge", 1600, 64, 16384),
                Limit(args, "maxBytes", 1500000, 1024, 16000000),
                quality,
                ImageVariantSpec.FromArgs(args, format, quality));
        }

        private static int Limit(object args, string key, int fallback, int min, int max)
        {
            object value = R.Member(args, key);
            if (value == null) return fallback;
            try { return Math.Max(min, Math.Min(max, Convert.ToInt32(value, CultureInfo.InvariantCulture))); }
            catch (Exception) { return fallback; }
        }

        /// <summary>The same request, tied to the region actually taken (the crop is part of the cache identity).</summary>
        public ImageRequest WithCrop(string cropKey)
        {
            return new ImageRequest(Detail, Format, Context, cropKey ?? "", Scale, MaxEdge, MaxBytes, Quality, Variants);
        }

        /// <summary>
        /// The same request with a different scale. `Save` uses this to say "the caller already applied
        /// the scale" (1), so the request's own `scale` is not applied a second time.
        /// </summary>
        public ImageRequest WithScale(double scale)
        {
            return new ImageRequest(Detail, Format, Context, CropKey, scale <= 0 ? 1 : Math.Min(1, scale), MaxEdge, MaxBytes, Quality, Variants);
        }

        /// <summary>
        /// 方案 §六.3：两条请求的编码策略是否**会产生同一份交付**。用于"复用的字节还算不算这次要的图"。
        ///
        /// 直接比较字段（Detail/Format/CropKey/Scale/MaxEdge/MaxBytes/Quality 及有序 Variants），
        /// 不序列化、不做哈希（§九：本轮新增摘要数为 0）。`Context` 不参与：它描述"要的是哪块画面"，
        /// 同一条 WGC 会话只有同一个窗口，画面由会话本身确定。
        /// </summary>
        public bool SameEncodingPolicy(ImageRequest other)
        {
            if (other == null) return false;
            if (Object.ReferenceEquals(this, other)) return true;
            if (!String.Equals(Detail, other.Detail, StringComparison.Ordinal)) return false;
            if (!String.Equals(Format, other.Format, StringComparison.Ordinal)) return false;
            if (!String.Equals(CropKey, other.CropKey, StringComparison.Ordinal)) return false;
            if (Scale != other.Scale) return false;
            if (MaxEdge != other.MaxEdge) return false;
            if (MaxBytes != other.MaxBytes) return false;
            if (Quality != other.Quality) return false;
            ImageVariantSpec[] mine = Variants ?? new ImageVariantSpec[0];
            ImageVariantSpec[] theirs = other.Variants ?? new ImageVariantSpec[0];
            if (mine.Length != theirs.Length) return false;
            for (int i = 0; i < mine.Length; i++)
            {
                ImageVariantSpec a = mine[i];
                ImageVariantSpec b = theirs[i];
                if (a == null || b == null)
                {
                    if (!Object.ReferenceEquals(a, b)) return false;
                    continue;
                }
                if (a.Scale != b.Scale) return false;
                if (a.Quality != b.Quality) return false;
                if (!String.Equals(a.Format, b.Format, StringComparison.Ordinal)) return false;
            }
            return true;
        }

        /// <summary>Whether a delivered image has to fit the byte budget at all (`legacy` never re-encodes).</summary>
        public bool Budgeted { get { return Detail != "legacy"; } }

        /// <summary>The byte ceiling for what is delivered. `original` keeps resolution, not bytes.</summary>
        public int ByteCeiling { get { return Detail == "original" ? MaxBytes * 4 : MaxBytes; } }

        /// <summary>Where the first attempt starts: the caller's scale, capped by the edge policy in `high`.</summary>
        public double BaseScale(int sourceWidth, int sourceHeight)
        {
            double longest = Math.Max(1, Math.Max(sourceWidth, sourceHeight));
            double capped = Detail == "high" ? Math.Min(1, MaxEdge / longest) : 1;
            return Math.Max(0.05, Math.Min(Scale, capped));
        }

        /// <summary>
        /// The variants the caller named, in priority order. Empty means "one variant at the scale this
        /// policy resolves to"; a budget miss then steps down by the ratio actually measured. Either way
        /// every step re-encodes **this sample** instead of re-capturing the desktop.
        /// </summary>
        public ImageVariantSpec[] ExplicitVariants { get { return Variants; } }

        /// <summary>
        /// The cache identity of one encoding: the pixels it came from, the size it was written at, the
        /// crop it was taken from, the format and quality, and the encoder that produced it. A digest
        /// alone is not enough — the same pixels at another size are a different image.
        /// </summary>
        public string CacheKey(string pixelDigest, int width, int height, string format, int quality)
        {
            return pixelDigest + "|" + width.ToString(CultureInfo.InvariantCulture) + "x" + height.ToString(CultureInfo.InvariantCulture)
                + "|" + format + "|" + quality.ToString(CultureInfo.InvariantCulture)
                + "|" + CropKey + "|" + EncoderVersion.ToString(CultureInfo.InvariantCulture);
        }
    }

    /// <summary>One produced encoding, whether it was written out or only cached.</summary>
    public sealed class EncodedVariant
    {
        public string Format;
        public double Scale;
        public int Quality;
        public int Width;
        public int Height;
        public int Bytes;
        public bool CacheHit;
        public long EncodeMs;
    }

    /// <summary>The result of encoding one sample: what was delivered, and what it cost.</summary>
    public sealed class ImageEncodingResult
    {
        public string Path = "";
        public string Format = "png";
        public int Width;
        public int Height;
        public int Bytes;
        public double Scale = 1;
        public int Encodes;
        public int CacheHits;
        public long EncodeMs;
        public readonly List<EncodedVariant> Variants = new List<EncodedVariant>();

        public bool CacheHit { get { return CacheHits > 0 && Encodes == 0; } }
        public int Samples { get { return 1; } }
    }
}
