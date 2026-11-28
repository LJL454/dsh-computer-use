/**
 * FrameTransactions：frame 坐标动作的两段提交（方案 P1-4 / W04）.
 *
 * 与 `WriterTransactions.cs`（v4 元素票据）并列，不是替换：那条链已被验证，这一条只补"动作依据是一张图"的情形。
 * 规则全部来自方案 §4.4，而每一条都是"宁可拒绝"的方向：
 *
 *   * **prepare 不接受覆盖**：动作、目标、descriptor 在 prepare 时就固定成哈希；commit 只收 ticket（外加可选的
 *     哈希用于比对），传新 payload 过来不会覆盖已绑定的那份；
 *   * **一次消费发生在派发之前**：`Consumed` 在 `execute` 之前置位，于是"commit 发了两次"时第二次一定拿不到票；
 *   * **commit 前再核一次**：descriptor 重新过 `FrameValidator`（含 expiresAt 与落点），策略/身份/几何任何一项
 *     变了就拒绝，而不是拿 prepare 时的结论硬执行；
 *   * **过期即无效**：TTL 到点的 ticket 既不能被 commit，也不会被悄悄回收后重用。
 *
 * 它不做的事：不派发输入（执行体由调用方注入）、不判断批准、不持有写租约。哈希只用于"是不是同一份"，
 * 不是签名。
 */
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace DshWorker
{
    public static class FrameTransactions
    {
        internal sealed class Ticket
        {
            public string Token = "";
            public string Session = "";
            public string Generator = "";
            public string DescriptorHash = "";
            public string PayloadHash = "";
            public string TargetHash = "";
            public long ExpiresAt;
            public long MonotonicExpires;
            public object Descriptor;
            public object Payload;
            public bool Consumed;
        }

        private static readonly ConcurrentDictionary<string, Ticket> Pending = new ConcurrentDictionary<string, Ticket>();
        private const int MaxPending = 64;
        internal static bool SelfTest;
        private static readonly System.Diagnostics.Stopwatch Clock=System.Diagnostics.Stopwatch.StartNew();

        public static Dictionary<string, object> Prepare(object args)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            string session = Text(args, "session");
            object descriptor = R.Parse(R.Serialize(Member(args, "descriptor")));
            object payload = R.Parse(R.Serialize(Member(args, "payload")));
            string generator = ProtocolWriter.Generation;
            if(!SelfTest && (session.Length==0 || session!=Text(descriptor,"ownerSession")))return Deny("SESSION_MISMATCH","prepare requires the descriptor owner session");
            if(!SelfTest && Text(args,"generation")!=generator)return Deny("GENERATION_MISMATCH","prepare requires the current writer generation");
            if(!SelfTest && Text(Member(args,"target"),"hwnd")!=(Text(descriptor,"source")=="screen"?"0":Text(Member(descriptor,"target"),"hwnd")))return Deny("TARGET_CHANGED","prepare target must match the descriptor");
            long now = Now(args);
            long ttl = ClampLong(Long(args, "ttlMs", 15_000), 1_000, 120_000);

            // 过期票据先清掉：一个有界表靠"到点就清"维持，而不是靠无限增长后再一次性丢弃。
            Sweep(now);
            if (Pending.Count >= MaxPending)
            {
                return Deny("TICKET_LIMIT", "there are already " + Pending.Count + " prepared frame tickets; commit or abort one first");
            }

            Dictionary<string, object> verdict = FrameValidator.Validate(descriptor, now);
            if (!(verdict["ok"] is bool) || !(bool)verdict["ok"]) return Deny(Str(verdict, "code"), Str(verdict, "reason"));
            if (Str(verdict, "actionability") != "actionable") return Deny("PREVIEW_ONLY", "a preview frame may be projected but not dispatched");
            if (payload == null) return Deny("PAYLOAD_REQUIRED", "a frame transaction needs the immutable action it will execute");

            string descriptorHash = HashOf(descriptor);
            string payloadHash = HashOf(payload);
            string targetHash = HashOf(Member(args, "target"));
            string token = Guid.NewGuid().ToString("N");
            Ticket ticket = new Ticket
            {
                Token = token,
                Session = session,
                Generator = generator,
                DescriptorHash = descriptorHash,
                PayloadHash = payloadHash,
                TargetHash = targetHash,
                ExpiresAt = now + ttl,
                MonotonicExpires = Clock.ElapsedMilliseconds + ttl,
                Descriptor = descriptor,
                Payload = payload,
            };
            if (!Pending.TryAdd(token, ticket)) return Deny("TICKET_LIMIT", "the ticket table refused a new entry");
            reply["ok"] = true;
            reply["code"] = "OK";
            reply["ticket"] = token;
            reply["descriptorHash"] = descriptorHash;
            reply["payloadHash"] = payloadHash;
            reply["targetHash"] = targetHash;
            reply["expiresAt"] = ticket.ExpiresAt;
            return reply;
        }

        /** 一次消费 + 派发前复核。`execute` 是真正的输入派发，由调用方传入。 */
        public static Dictionary<string, object> Commit(object args, Func<object, object> execute)
        {
            return Commit(args, execute, null);
        }

        /**
         * @param validate - 可选：在**消费票据之前**检查这份 payload 能不能执行；返回非空字符串即拒绝理由。
         *   没有它的话，"动作名不认识"会在消费之后才被发现，于是票据被烧掉却什么都没做。
         */
        public static Dictionary<string, object> Commit(object args, Func<object, object> execute, Func<object, string> validate)
        {
            // 没有执行体就没有"已执行"。这一步必须在消费票据**之前**拒绝：否则一条什么都没做的 commit 会
            // 把票据烧掉，并回一个 executed:true——比失败更糟，因为它让 W04 的签收被一个空壳满足。
            if (execute == null)
            {
                return Deny("FRAME_EXECUTOR_UNAVAILABLE", "this build has no frame execution chain wired, so a frame commit is refused rather than reported as executed");
            }
            string token = Text(args, "ticket");
            long now = Now(args);
            Ticket ticket;
            if (!Pending.TryGetValue(token, out ticket)) return Deny("TICKET_UNKNOWN", "no prepared frame ticket with that id");
            if (now >= ticket.ExpiresAt || Clock.ElapsedMilliseconds >= ticket.MonotonicExpires)
            {
                Pending.TryRemove(token, out _);
                return Deny("TICKET_EXPIRED", "the frame ticket expired before it was committed");
            }
            if (Text(args, "session") != ticket.Session)
            {
                return Deny("SESSION_MISMATCH", "that frame ticket belongs to another session");
            }
            // 只比对，不接收：commit 带着不同的 payload/target 过来时，答案是一个拒绝，而不是"用新的那份"。
            if(!SelfTest && (Text(args,"generation")!=ticket.Generator || ticket.Generator!=ProtocolWriter.Generation))return Deny("GENERATION_MISMATCH","commit must name the prepared writer generation");
            if(Member(args,"payload")!=null||Member(args,"descriptor")!=null||Member(args,"target")!=null)return Deny("BINDING_MISMATCH","commit cannot override prepared inputs");
            string descriptorHash=Text(args,"descriptorHash");
            if(descriptorHash.Length>0 && descriptorHash!=ticket.DescriptorHash)return Deny("BINDING_MISMATCH","descriptor hash mismatch");
            string payloadHash = Text(args, "payloadHash");
            if (payloadHash.Length > 0 && payloadHash != ticket.PayloadHash) return Deny("BINDING_MISMATCH", "the payload hash does not match what prepare bound");
            string targetHash = Text(args, "targetHash");
            if (targetHash.Length > 0 && targetHash != ticket.TargetHash) return Deny("BINDING_MISMATCH", "the target hash does not match what prepare bound");
            Dictionary<string, object> verdict = FrameValidator.Validate(ticket.Descriptor, now);
            if (!(verdict["ok"] is bool) || !(bool)verdict["ok"])
            {
                Pending.TryRemove(token, out _);
                return Deny(Str(verdict, "code"), "the frame no longer holds at commit time: " + Str(verdict, "reason"));
            }
            // 落点在**消费票据之前**复核（方案 §4.4「执行前最后校验实际窗口/落点」）。不在 prepare 时一劳永逸：
            // attached 尺寸会因为一次晚到的重新附图而变，而两段提交的全部意义就是"按准备时绑定的那一份核"。
            string landing = LandingProblem(ticket.Descriptor, ticket.Payload);
            if (landing.Length > 0)
            {
                Pending.TryRemove(token, out _);
                return Deny("POINT_OUTSIDE", "the prepared landing point is not inside this frame's attachment: " + landing);
            }
            // 消费在派发**之前**：这一刻之后，同一个 ticket 再也拿不到第二次。
            if (validate != null)
            {
                string problem = "";
                try { problem = validate(ticket.Payload) ?? ""; }
                catch (Exception error) { problem = "VALIDATION_FAILED: " + error.Message; }
                if (problem.Length > 0) return Deny("FRAME_EXECUTION_UNAVAILABLE", problem);
            }
            if(!SelfTest){
                string problem=FrameRuntime.Check(ticket.Descriptor,ticket.Payload);
                if(problem.Length>0){Pending.TryRemove(token,out _);return Deny(problem,"live frame validation refused before dispatch");}
                if(Now(null)>=ticket.ExpiresAt||Clock.ElapsedMilliseconds>=ticket.MonotonicExpires)return Deny("TICKET_EXPIRED","validation spent the ticket lifetime");
            }
            ticket.Consumed = true;
            if (!Pending.TryRemove(token, out _)) return Deny("TICKET_CONSUMED", "another commit already consumed that frame ticket");
            object result;
            try
            {
                result = execute == null ? null : execute(ticket.Payload);
            }
            catch (Exception error)
            {
                // 派发之后没有任何终态：只能是 unknown，不许补一个"失败"把它说成没落地。
                Dictionary<string, object> unknown = Deny("DELIVERY_UNKNOWN", error.Message);
                unknown["delivery"] = "unknown";
                return unknown;
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = true;
            reply["code"] = "OK";
            reply["delivery"] = "executed";
            reply["descriptorHash"] = ticket.DescriptorHash;
            reply["payloadHash"] = ticket.PayloadHash;
            reply["result"] = result;
            return reply;
        }

        public static Dictionary<string, object> Abort(object args)
        {
            string token = Text(args, "ticket");
            Ticket candidate;
            if(!SelfTest && Pending.TryGetValue(token,out candidate) && (Text(args,"session")!=candidate.Session||Text(args,"generation")!=candidate.Generator))return Deny("SESSION_MISMATCH","abort requires the prepared owner and generation");
            Ticket removed;
            if (!Pending.TryRemove(token, out removed)) return Deny("TICKET_UNKNOWN", "no prepared frame ticket with that id");
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = true;
            reply["code"] = "OK";
            reply["aborted"] = true;
            return reply;
        }

        /** 诊断：只报计数，不报 descriptor。 */
        public static Dictionary<string, object> Stats(long now)
        {
            Sweep(now);
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["pending"] = Pending.Count;
            reply["limit"] = MaxPending;
            return reply;
        }

        private static void Sweep(long now)
        {
            foreach (KeyValuePair<string, Ticket> entry in Pending)
            {
                if (now >= entry.Value.ExpiresAt) Pending.TryRemove(entry.Key, out _);
            }
        }

        /**
         * 落点复核：payload 带 `framePoint`（**附件空间**）时按同一份 descriptor 再核一次。
         *
         * 两种坐标分开是有意的：`payload.args` 是交给输入链的**桌面**坐标（已经投影过），`framePoint` 是
         * 调用方在图上点的那个像素。只核桌面坐标等于没核——越界的图内点投影之后仍在桌面上，只是落到了
         * 调用方没有瞄准的窗口。返回空串表示"不是坐标动作，或者这个点没问题"。
         */
        private static string LandingProblem(object descriptor, object payload)
        {
            System.Collections.IDictionary map = payload as System.Collections.IDictionary;
            if (map == null) return "";
            // 一次动作可能不止一个落点：drag 有起点和终点（还有一条路径），方案要求"drag 两端分别验证"。
            // `framePoints` 是通用的那份；`framePoint` 保留给单点动作，两者都给时都核。
            string single = LandingProblemFor(map, "framePoint", descriptor);
            if (single.Length > 0) return single;
            object many = map.Contains("framePoints") ? map["framePoints"] : null;
            if (many == null) return "";
            System.Collections.IEnumerable list = many as System.Collections.IEnumerable;
            if (list == null || many is string) return "framePoints must be an array of points";
            int index = 0;
            foreach (object one in list)
            {
                System.Collections.IDictionary point = one as System.Collections.IDictionary;
                if (point == null) return "framePoints[" + index + "] is not an object";
                string problem = LandingProblemFor(point, null, descriptor);
                if (problem.Length > 0) return "framePoints[" + index + "]: " + problem;
                index += 1;
            }
            return "";
        }

        /** 一个点在附件空间里是否合法。`holder` 为 null 时 `point` 自己就是那个点。 */
        private static string LandingProblemFor(System.Collections.IDictionary holder, string key, object descriptor)
        {
            System.Collections.IDictionary point = holder;
            if (key != null)
            {
                if (!holder.Contains(key) || holder[key] == null) return "";
                point = holder[key] as System.Collections.IDictionary;
                if (point == null) return key + " is not an object";
            }
            double x;
            double y;
            if (!TryNumber(point, "x", out x) || !TryNumber(point, "y", out y)) return "a landing point needs numeric x and y";
            Dictionary<string, object> verdict = FrameValidator.CheckLanding(descriptor, x, y);
            if (verdict["ok"] is bool && (bool)verdict["ok"]) return "";
            return Str(verdict, "code") + ": " + Str(verdict, "reason");
        }

        private static bool TryNumber(System.Collections.IDictionary map, string key, out double value)
        {
            value = 0;
            if (map == null || !map.Contains(key) || map[key] == null) return false;
            try
            {
                value = Convert.ToDouble(map[key], CultureInfo.InvariantCulture);
                return !Double.IsNaN(value) && !Double.IsInfinity(value);
            }
            catch
            {
                return false;
            }
        }

        private static string HashOf(object value)
        {
            string text;
            try { text = value == null ? "null" : R.Serialize(value); }
            catch { text = value == null ? "null" : Convert.ToString(value, CultureInfo.InvariantCulture) ?? ""; }
            using (SHA256 sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(text));
                StringBuilder builder = new StringBuilder(digest.Length * 2);
                for (int index = 0; index < digest.Length; index += 1) builder.Append(digest[index].ToString("x2", CultureInfo.InvariantCulture));
                return builder.ToString();
            }
        }

        private static Dictionary<string, object> Deny(string code, string reason)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = false;
            reply["code"] = code;
            reply["reason"] = reason;
            return reply;
        }

        private static object Member(object args, string key)
        {
            System.Collections.IDictionary map = args as System.Collections.IDictionary;
            if (map == null || !map.Contains(key)) return null;
            return map[key];
        }

        private static string Text(object args, string key)
        {
            object value = Member(args, key);
            return value == null ? "" : Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        }

        private static long Now(object args)
        {
            long now = SelfTest ? Long(args, "now", 0) : 0;
            return now > 0 ? now : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        private static long Long(object args, string key, long fallback)
        {
            object value = Member(args, key);
            if (value == null) return fallback;
            long parsed;
            return long.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : fallback;
        }

        private static long ClampLong(long value, long low, long high)
        {
            return value < low ? low : (value > high ? high : value);
        }

        private static string Str(Dictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value) || value == null) return "";
            return Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        }
    }
}
