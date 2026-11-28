/**
 * FrameValidator：v2 frame descriptor 与落点的 native 侧校验（方案 P1-4 / W04）.
 *
 * host 已经用 `registry-dtos.mjs` 校验过一次，但 native 侧不能因此少校验一次：两段提交的 prepare 阶段要
 * 绑定的是**native 看到的那份** descriptor，如果它和 host 记下的不是同一件事（被替换、被截断、代次不同），
 * 那么"commit 之前再核一次身份"就核错了对象。所以这里把同一组不变量重写一遍，宁可重复也不留一个信任跳跃：
 *
 *   * provider 只有 gdi/wgc/dxgi 三个真值；source 只有 window/screen；window 帧必须有正的十进制 HWND；
 *   * `imageToDesktop` 是 2×3 仿射 `[a,b,c,d,e,f]`，行列式 `a·e − b·d` 必须非零——奇异矩阵意味着两个不同的
 *     图像像素会落到同一个桌面点，那种"投影"不能用来落点；
 *   * 附件实际尺寸未知时 `actionability` 只能是 `preview`，且必须带 reasonCode；
 *   * 落点必须落在**附件**尺寸之内（不是编码尺寸，也不是窗口尺寸）；
 *   * `expiresAt` 与调用方给的 `now`（QPC/单调域）比较，不是一个猜出来的 0。
 *
 * 它不做的事：不读 COM、不派发输入、不改任何状态。纯函数，所以能被自检直接调用。
 */
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;

namespace DshWorker
{
    public static class FrameValidator
    {
        private static readonly HashSet<string> Providers = new HashSet<string>(StringComparer.Ordinal) { "gdi", "wgc", "dxgi" };
        private static readonly HashSet<string> Sources = new HashSet<string>(StringComparer.Ordinal) { "window", "screen" };

        /** @returns `{ok, code, reason}`；失败也是答案。 */
        public static Dictionary<string, object> Validate(object descriptor, long now)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            IDictionary map = descriptor as IDictionary;
            if (map == null)
            {
                return Deny("SCHEMA_INVALID", "there is no descriptor object");
            }
            if (Text(map, "schema") != "dsh.frame/v2") return Deny("SCHEMA_INVALID", "schema is " + Text(map, "schema"));
            foreach (string field in new[] { "observationId", "ownerSession", "hostBootId", "producerGeneration" })
            {
                if (Text(map, field).Length == 0) return Deny("IDENTITY_REQUIRED", field + " is required");
            }
            string provider = Text(map, "provider").ToLowerInvariant();
            if (!Providers.Contains(provider)) return Deny("PROVIDER_INVALID", "provider " + provider + " is not one of gdi/wgc/dxgi");
            string source = Text(map, "source").ToLowerInvariant();
            if (!Sources.Contains(source)) return Deny("SOURCE_INVALID", "source " + source + " is not one of window/screen");

            if (source == "window")
            {
                IDictionary target = map["target"] as IDictionary;
                string hwnd = target == null ? "" : Text(target, "hwnd");
                long parsedHwnd;
                if (hwnd.Length == 0 || !long.TryParse(hwnd, NumberStyles.None, CultureInfo.InvariantCulture, out parsedHwnd) || parsedHwnd <= 0)
                {
                    return Deny("IDENTITY_REQUIRED", "a window frame needs a positive decimal HWND");
                }
            }

            string sizeProblem = SizeProblem(map["sourceRectPx"], "sourceRectPx");
            if (sizeProblem.Length > 0) return Deny("GEOMETRY_INVALID", sizeProblem);
            string rasterProblem = SizeProblem(map["rasterSizePx"], "rasterSizePx");
            if (rasterProblem.Length > 0) return Deny("GEOMETRY_INVALID", rasterProblem);
            string encodedProblem = SizeProblem(map["encodedSizePx"], "encodedSizePx");
            if (encodedProblem.Length > 0) return Deny("GEOMETRY_INVALID", encodedProblem);

            IDictionary attached = map["attachedSizePx"] as IDictionary;
            bool hasAttached = attached != null && Number(attached, "width") > 0 && Number(attached, "height") > 0;
            string actionability = Text(map, "actionability");
            if (actionability != "actionable" && actionability != "preview") return Deny("ACTIONABILITY_REQUIRED", "actionability is " + actionability);
            if (actionability == "actionable" && !hasAttached) return Deny("MAPPING_UNKNOWN", "an actionable frame has no positive attachment size");
            if (actionability == "preview")
            {
                IEnumerable reasons = map["reasonCodes"] as IEnumerable;
                bool any = false;
                if (reasons != null) foreach (object one in reasons) { if (Convert.ToString(one, CultureInfo.InvariantCulture).Length > 0) { any = true; break; } }
                if (!any) return Deny("ACTIONABILITY_REQUIRED", "a preview frame must carry at least one reason code");
            }

            string transformProblem = TransformProblem(map["imageToDesktop"]);
            if (transformProblem.Length > 0) return Deny("TRANSFORM_INVALID", transformProblem);

            double expiresAt = Number(map, "expiresAt");
            if (Double.IsNaN(expiresAt) || expiresAt <= 0) return Deny("ACTIONABILITY_REQUIRED", "expiresAt is missing or not a number");
            if (expiresAt <= now) return Deny("EXPIRED", "the frame expired " + (now - expiresAt) + " in the past");

            reply["ok"] = true;
            reply["code"] = "OK";
            reply["reason"] = "v2 invariants hold";
            reply["actionability"] = actionability;
            reply["attachedWidth"] = hasAttached ? Number(attached, "width") : 0;
            reply["attachedHeight"] = hasAttached ? Number(attached, "height") : 0;
            return reply;
        }

        /**
         * 落点检查：坐标必须**有限**、且落在附件尺寸之内。越界的点不是"夹到边缘"，而是一次拒绝——
         * 夹边会让一次点击落到调用方没有瞄准的地方。
         */
        public static Dictionary<string, object> CheckLanding(object descriptor, double x, double y)
        {
            IDictionary map = descriptor as IDictionary;
            IDictionary attached = map == null ? null : map["attachedSizePx"] as IDictionary;
            if (attached == null)
            {
                return Deny("MAPPING_UNKNOWN", "this frame has no attachment size, so no landing point can be inside it");
            }
            double width = Number(attached, "width");
            double height = Number(attached, "height");
            if (Double.IsNaN(x) || Double.IsInfinity(x) || Double.IsNaN(y) || Double.IsInfinity(y)) return Deny("POINT_INVALID", "the point is not finite");
            if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return Deny("POINT_OUTSIDE", "(" + x + "," + y + ") is outside a " + width + "x" + height + " attachment");
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = true;
            reply["code"] = "OK";
            reply["reason"] = "the point is inside the attachment";
            return reply;
        }

        private static Dictionary<string, object> Deny(string code, string reason)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = false;
            reply["code"] = code;
            reply["reason"] = reason;
            return reply;
        }

        private static string SizeProblem(object value, string label)
        {
            IDictionary map = value as IDictionary;
            if (map == null) return label + " is missing";
            double width = Number(map, "width");
            double height = Number(map, "height");
            if (Double.IsNaN(width) || Double.IsNaN(height)) return label + " needs finite width and height";
            if (width <= 0 || height <= 0) return label + " has a non-positive size (" + width + "x" + height + ")";
            return "";
        }

        private static string TransformProblem(object value)
        {
            IEnumerable list = value as IEnumerable;
            if (list == null || value is string) return "imageToDesktop must be six finite numbers";
            List<double> numbers = new List<double>();
            foreach (object one in list) numbers.Add(Convert.ToDouble(one, CultureInfo.InvariantCulture));
            if (numbers.Count != 6) return "imageToDesktop must have exactly six numbers";
            for (int index = 0; index < numbers.Count; index += 1)
            {
                if (Double.IsNaN(numbers[index]) || Double.IsInfinity(numbers[index])) return "imageToDesktop[" + index + "] is not finite";
            }
            // [a,b,c,d,e,f] ⇒ 线性部分 [[a,b],[d,e]]；c/f 是平移，不参与奇异性。
            double determinant = numbers[0] * numbers[4] - numbers[1] * numbers[3];
            if (Math.Abs(determinant) < 1e-12) return "the transform is singular, so two image pixels would land on one desktop point";
            return "";
        }

        private static string Text(IDictionary map, string key)
        {
            if (map == null || !map.Contains(key) || map[key] == null) return "";
            return Convert.ToString(map[key], CultureInfo.InvariantCulture) ?? "";
        }

        private static double Number(IDictionary map, string key)
        {
            if (map == null || !map.Contains(key) || map[key] == null) return Double.NaN;
            try { return Convert.ToDouble(map[key], CultureInfo.InvariantCulture); }
            catch { return Double.NaN; }
        }
    }
}
