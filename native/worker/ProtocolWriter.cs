using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace DshWorker
{
    /// <summary>The single writer for the worker's protocol lines.</summary>
    internal static class ProtocolWriter
    {
        /// <summary>
        /// The protocol this build speaks. `2` means "results only, no events"; `4` adds the two-phase writer
        /// commit; `5` adds the host frame registry, frame transactions, the batch step gate and real pattern
        /// states (方案 §3.2). Each of those is also a named capability, so a host checks the ability it needs
        /// rather than the version number alone.
        /// </summary>
        public const int ProtocolVersion = 5;

        /// <summary>
        /// What one request's reply looks like while it is alive: its own `seq` and its own `terminal`
        /// bit. Replacing the old process-wide `currentId/sequence/terminal` with this table is what
        /// makes `A.event, B.result, A.result` legal (方案 §4.2): two requests never share a counter.
        /// </summary>
        sealed class RequestReply
        {
            public readonly object Gate = new object();
            public long Sequence;
            public bool Terminal;
        }

        /// <summary>
        /// Held for exactly one line: serialize happens outside it, then `WriteLine` + `Flush` inside.
        /// Never around capture, encoding, UIA, file writes or waits.
        /// </summary>
        static readonly object OutputGate = new object();

        static readonly object RepliesGate = new object();
        static readonly Dictionary<long, RequestReply> Replies = new Dictionary<long, RequestReply>();
        static readonly Queue<long> TerminalOrder = new Queue<long>();
        const int MaxTrackedReplies = 256;

        static string generation = "";
        static bool outputBroken;
        static long eventsWritten;
        static long terminalWritten;
        static long inlineWritten;
        static long droppedEvents;

        public static bool SingleWrite(string cmd, object args)
        {
            switch (cmd)
            {
                case "click": case "doubleclick": case "rightclick": case "move": case "drag":
                case "scroll": case "type": case "key": case "paste": case "launch": case "focus":
                case "release": case "uiact": return true;
                case "clipboard":
                    var op = R.Str(R.Member(args, "op"));
                    return String.Equals(op, "set", StringComparison.OrdinalIgnoreCase) || String.Equals(op, "clear", StringComparison.OrdinalIgnoreCase);
                default: return false;
            }
        }

        /// <summary>How many events this process has emitted (diagnostics; never protocol).</summary>
        public static long EventsWritten { get { lock (RepliesGate) { return eventsWritten; } } }

        /// <summary>How many terminal lines this process has emitted.</summary>
        public static long TerminalsWritten { get { lock (RepliesGate) { return terminalWritten; } } }

        /// <summary>Events dropped because no request could be resolved for them (legacy call sites).</summary>
        public static long DroppedEvents { get { lock (RepliesGate) { return droppedEvents; } } }

        /// <summary>True once a write failed: the pipe is gone and no further line can be sent.</summary>
        public static bool OutputBroken { get { return outputBroken; } }

        /// <summary>Remember the worker generation the host will see, so every line can carry it.</summary>
        public static void SetGeneration(string value)
        {
            lock (RepliesGate) { generation = value == null ? "" : value; }
        }

        public static string Generation
        {
            get { lock (RepliesGate) { return generation; } }
        }

        /* ───────────────────────── 每请求状态（方案 §4.2） ───────────────────────── */

        /// <summary>
        /// Start one request: give it a fresh reply record. Called once per dispatched request, before
        /// its handler runs. A queued request that never runs never gets here.
        /// </summary>
        public static void Begin(RequestContext ctx)
        {
            if (ctx == null) return;
            lock (RepliesGate)
            {
                Replies[ctx.Id] = new RequestReply();
            }
        }

        static RequestReply ReplyFor(long id, bool create)
        {
            lock (RepliesGate)
            {
                RequestReply reply;
                if (Replies.TryGetValue(id, out reply)) return reply;
                if (!create) return null;
                reply = new RequestReply();
                Replies[id] = reply;
                return reply;
            }
        }

        /// <summary>Remember one terminal id and forget the oldest one — a bounded table, never a leak.</summary>
        static void RememberTerminal(long id)
        {
            lock (RepliesGate)
            {
                TerminalOrder.Enqueue(id);
                while (TerminalOrder.Count > MaxTrackedReplies)
                {
                    long oldest = TerminalOrder.Dequeue();
                    Replies.Remove(oldest);
                }
            }
        }

        /* ───────────────────────── 事件 ───────────────────────── */

        /// <summary>
        /// One progress event for <paramref name="ctx"/>. Events are progress, never results: an event
        /// cannot settle a request, and one arriving after that request's terminal is dropped here.
        /// </summary>
        public static bool Step(RequestContext ctx, string stage, object step, object completed, object total)
        {
            if (ctx == null) return false;
            RequestReply reply = ReplyFor(ctx.Id, false);
            if (reply == null) return false;
            lock (reply.Gate)
            {
                if (reply.Terminal) return false;
                reply.Sequence += 1;
                object message = R.Map(new object[]
                {
                    "type", "event",
                    "requestId", ctx.Id.ToString(CultureInfo.InvariantCulture),
                    "id", ctx.RawId,
                    "generation", Generation,
                    "seq", reply.Sequence,
                    "stage", stage ?? "",
                    "step", ToInt(step),
                    "completed", ToInt(completed),
                    "total", ToInt(total),
                });
                if (!Write(message)) return false;
                lock (RepliesGate) { eventsWritten += 1; }
                return true;
            }
        }

        /// <summary>
        /// The legacy form used by the migrated routines (`ProtocolWriter.Step("dispatch", i, ...)`).
        /// It resolves the request through the thread-bound adapter / single executing slot; when
        /// neither exists the event is dropped and counted instead of being written with a wrong id.
        /// </summary>
        public static bool Step(string stage, object step, object completed, object total)
        {
            RequestContext ctx = RequestContext.Current;
            if (ctx == null)
            {
                lock (RepliesGate) { droppedEvents += 1; }
                return false;
            }
            return Step(ctx, stage, step, completed, total);
        }

        /* ───────────────────────── 终态 ───────────────────────── */

        /// <summary>The one successful result line for this request.</summary>
        public static bool WriteResult(RequestContext ctx, object result)
        {
            if (ctx == null) return false;
            return WriteTerminal(ctx.RawId, ctx.Id, null, result, false);
        }

        /// <summary>The one failure line for this request. `canceled` keeps the existing meaning.</summary>
        public static bool WriteError(RequestContext ctx, string error, bool canceled)
        {
            if (ctx == null) return false;
            return WriteTerminal(ctx.RawId, ctx.Id, error == null ? "" : error, null, canceled);
        }

        /// <summary>Legacy form: the id carries its own key, resolved through the current request.</summary>
        public static bool WriteResult(object id, object result)
        {
            long key = ToLong(id);
            RequestContext ctx = RequestContext.Current;
            object raw = ctx != null && ctx.Id == key ? ctx.RawId : id;
            return WriteTerminal(raw, key, null, result, false);
        }

        public static bool WriteError(object id, string error, bool canceled)
        {
            long key = ToLong(id);
            RequestContext ctx = RequestContext.Current;
            object raw = ctx != null && ctx.Id == key ? ctx.RawId : id;
            return WriteTerminal(raw, key, error == null ? "" : error, null, canceled);
        }

        static bool WriteTerminal(object rawId, long key, string error, object result, bool canceled)
        {
            RequestReply reply = ReplyFor(key, true);
            lock (reply.Gate)
            {
                if (reply.Terminal) return false;
                reply.Terminal = true;
                reply.Sequence += 1;
                object message = error == null
                    ? R.Map(new object[]
                    {
                        "type", "result",
                        "id", rawId,
                        "requestId", key.ToString(CultureInfo.InvariantCulture),
                        "generation", Generation,
                        "seq", reply.Sequence,
                        "ok", true,
                        "result", result,
                    })
                    : R.Map(new object[]
                    {
                        "type", "error",
                        "id", rawId,
                        "requestId", key.ToString(CultureInfo.InvariantCulture),
                        "generation", Generation,
                        "seq", reply.Sequence,
                        "ok", false,
                        "error", error,
                        "canceled", canceled,
                    });
                bool written = Write(message);
                if (written) lock (RepliesGate) { terminalWritten += 1; }
                RememberTerminal(key);
                return written;
            }
        }

        /* ───────────────────────── 控制回复与拒绝 ───────────────────────── */

        /// <summary>
        /// A reply to a control line (health/ping/stop/cancel) answered by the stdin pump while the
        /// executor is busy. It deliberately owns no reply record: control ids never share a request's
        /// `seq`/`terminal`, and the pump may answer one while a normal request is mid-flight.
        /// </summary>
        public static bool WriteInline(RequestContext controlCtx, object payload)
        {
            if (controlCtx == null) return false;
            return WriteInlineCore(controlCtx.RawId, controlCtx.Id, payload);
        }

        public static bool WriteInline(object id, object payload)
        {
            return WriteInlineCore(id, ToLong(id), payload);
        }

        static bool WriteInlineCore(object rawId, long key, object payload)
        {
            object message = R.Map(new object[]
            {
                "type", "result",
                "id", rawId,
                "requestId", key.ToString(CultureInfo.InvariantCulture),
                "generation", Generation,
                "seq", 1,
                "ok", true,
                "inline", true,
                "result", payload,
            });
            if (!Write(message)) return false;
            lock (RepliesGate) { inlineWritten += 1; }
            return true;
        }

        /// <summary>
        /// A terminal for a line that never became a request: the inbound queue was full, or the line
        /// could not be read at all. It is written with a fixed `seq` like a control reply and keeps
        /// the pump reading stdin instead of throwing the reader thread away (方案 §4.5).
        /// </summary>
        public static bool WriteRejection(object rawId, long key, string code, string error)
        {
            object message = R.Map(new object[]
            {
                "type", "error",
                "id", rawId,
                "requestId", key.ToString(CultureInfo.InvariantCulture),
                "generation", Generation,
                "seq", 1,
                "ok", false,
                "error", (code == null || code == "" ? "" : code + ": ") + (error == null ? "" : error),
                "code", code ?? "",
                "canceled", false,
            });
            if (!Write(message)) return false;
            lock (RepliesGate) { terminalWritten += 1; }
            return true;
        }

        /// <summary>The `ready` handshake, which is not a terminal for any request.</summary>
        public static void WriteReady(object info)
        {
            Write(R.Map(new object[] { "ready", true, "type", "ready", "protocol", ProtocolVersion, "info", info }));
        }

        /// <summary>
        /// One line. The JSON is built **outside** the gate; only `WriteLine` + `Flush` are inside it,
        /// so a slow encoder or a big frame never blocks another request's reply (方案 §4.2).
        /// A failed write is a failed pipe: no second terminal is invented for anyone.
        /// </summary>
        static bool Write(object message)
        {
            if (outputBroken) return false;
            string line;
            try { line = R.Serialize(message); }
            catch (Exception) { return false; }
            lock (OutputGate)
            {
                if (outputBroken) return false;
                try
                {
                    Console.Out.WriteLine(line);
                    Console.Out.Flush();
                    return true;
                }
                catch (Exception)
                {
                    outputBroken = true;
                }
            }
            // 输出失败 = 管道没了：关闭准入、取消已受理任务，让协调循环收尾（不补第二个终态）。
            RequestCancellation.Close();
            return false;
        }

        static long ToLong(object value)
        {
            if (value == null) return 0;
            long parsed;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            return long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }

        static int ToInt(object value)
        {
            if (value == null) return 0;
            int parsed;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            return int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }
    }
}
