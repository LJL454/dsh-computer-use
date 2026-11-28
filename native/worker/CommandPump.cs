using System;
using System.Collections.Generic;
using System.Globalization;
using System.Threading;

namespace DshWorker
{
    /// <summary>
    /// The worker's line pump（方案 P1-4 的 R6，§4.5 之后的第二版）.
    ///
    /// The executor reads a line and then runs it on that same thread, so a `uitree` that never
    /// returns also stops `health` from being *read*. The pump fixes exactly that, and only that:
    ///
    ///   * a background thread owns `Console.In`;
    ///   * `health`/`ping`/`stop`/`cancel` are answered on that thread and never reach the executor
    ///     (a `cancel` for a queued request must work while something else is running);
    ///   * every other line becomes a <see cref="RequestContext"/> and is handed to the coordinator,
    ///     which decides when it is dispatched;
    ///   * a full inbound queue answers `COMMAND_QUEUE_FULL` for that one request and keeps reading —
    ///     the reader thread must never die on back-pressure, or `stop` is lost exactly when it is
    ///     needed;
    ///   * EOF closes admission first and then cancels what was already accepted.
    ///
    /// Control ids share the same numbering space as normal ids (the host allocates both from one
    /// counter). The pump keeps a bounded, short-lived record of the control ids it has answered so a
    /// duplicate `cancel` cannot be applied twice while an unrelated request is unaffected.
    /// </summary>
    public sealed class CommandPump
    {
        readonly Func<string> readLine;
        readonly Action<string> answerHere;
        readonly Func<RequestContext, bool> accept;
        readonly Func<RequestContext, string> admit;
        readonly Action onEof;
        readonly Func<bool> executorBusy;
        readonly bool inlineHealth;
        readonly Thread reader;

        readonly object controlGate = new object();
        readonly Dictionary<long, long> controlSeen = new Dictionary<long, long>();
        readonly Queue<long> controlOrder = new Queue<long>();

        const int MaxControlIds = 64;
        /// <summary>How long a control id stays "already answered" — short, so nothing accumulates.</summary>
        public const long ControlWindowMs = 30000;

        volatile bool finished;

        /// <summary>
        /// @param readLine - 读一行（生产环境是 `Console.ReadLine`）。
        /// @param answerHere - 就地作答的控制行处理器（拿到整行原文）。
        /// @param inlineHealth - 观察者角色把 health 也留在读线程上；宿主角色让它走执行槽。
        /// @param accept - 把已构建上下文的请求交给协调循环；false = 入站队列满。
        /// @param onEof - EOF 之后的收尾通知（关准入与取消已在 finally 里做过）。
        /// @param executorBusy - 报告"有请求在跑或在排"，只用于控制回执里的 `busy` 字段。
        /// </summary>
        public CommandPump(Func<string> readLine, Action<string> answerHere, bool inlineHealth, Func<RequestContext, string> admit, Func<RequestContext, bool> accept, Action onEof, Func<bool> executorBusy)
        {
            this.readLine = readLine ?? (() => null);
            this.answerHere = answerHere;
            this.inlineHealth = inlineHealth;
            this.admit = admit;
            this.accept = accept;
            this.onEof = onEof;
            this.executorBusy = executorBusy;
            reader = new Thread(Loop);
            reader.IsBackground = true;
            reader.Name = "dsh-cmd-pump";
        }

        public void Start()
        {
            reader.Start();
        }

        /// <summary>
        /// Whether the executor is working: a request in flight or one accepted and still queued.
        /// Queue depth alone would answer "idle" exactly when a long read is running.
        /// </summary>
        public bool Busy
        {
            get
            {
                if (executorBusy != null && executorBusy()) return true;
                return RequestRegistry.LiveCount > 0;
            }
        }

        public bool Finished
        {
            get { return finished; }
        }

        /// <summary>
        /// Claim a control id for one answer. False = the same id was already answered within
        /// <see cref="ControlWindowMs"/>; the caller answers "duplicate" instead of acting twice.
        /// Bounded: at most <see cref="MaxControlIds"/> ids are remembered, oldest forgotten first.
        /// </summary>
        public bool TryClaimControlId(long id)
        {
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            lock (controlGate)
            {
                while (controlOrder.Count > 0)
                {
                    long oldest = controlOrder.Peek();
                    long at;
                    if (controlSeen.TryGetValue(oldest, out at) && now - at <= ControlWindowMs) break;
                    controlOrder.Dequeue();
                    controlSeen.Remove(oldest);
                }
                long seenAt;
                if (controlSeen.TryGetValue(id, out seenAt) && now - seenAt <= ControlWindowMs) return false;
                controlSeen[id] = now;
                controlOrder.Enqueue(id);
                while (controlOrder.Count > MaxControlIds)
                {
                    long evicted = controlOrder.Dequeue();
                    controlSeen.Remove(evicted);
                }
                return true;
            }
        }

        private void Loop()
        {
            try
            {
                while (true)
                {
                    string line = readLine();
                    if (line == null) break;
                    if (line.Trim().Length == 0) continue;
                    string controlName; object controlId;
                    if (TryAnswerHere(line, out controlName, out controlId) && (inlineHealth || controlName != "health"))
                    {
                        if (answerHere != null)
                        {
                            try { answerHere(line); }
                            catch (Exception e)
                            {
                                ProtocolWriter.WriteInline(controlId, R.Map(new object[] { "ok", false, "code", "CONTROL_INVALID", "error", e.Message }));
                            }
                        }
                        continue;
                    }
                    AcceptOne(line);
                }
            }
            catch (Exception)
            {
                // 读线程死了也只意味着"没有更多命令"；已受理的请求照常由协调循环收尾。
            }
            finally
            {
                finished = true;
                // 方案 §4.5：先关准入，再取消已受理任务。顺序反了，取消之后到的那一行就没人负责。
                RequestCancellation.Close();
                if (onEof != null)
                {
                    try { onEof(); } catch (Exception) { /* 收尾通知失败不改变"输入已结束"这个事实 */ }
                }
            }
        }

        /// <summary>Turn one normal line into a request context and hand it to the coordinator.</summary>
        void AcceptOne(string line)
        {
            object rawId; long key; string cmd; object args; bool events;
            if (!TryReadEnvelope(line, out rawId, out key, out cmd, out args, out events))
            {
                ProtocolWriter.WriteRejection(0, 0, "BAD_REQUEST", "the line is not a JSON request envelope; nothing was dispatched");
                return;
            }
            var ctx = new RequestContext(rawId, key, cmd, args, ProtocolWriter.Generation, BudgetOf(args), events);
            // 方案 §8.2 第 7 条：worker 自己决定这条请求能不能并发（不信调用方给的 mode），并且拒绝
            // 自带并发声明的请求。拒绝在这里落终态：它一次都没有进入执行槽。
            string rejection = admit == null ? "" : admit(ctx);
            if (rejection.Length != 0)
            {
                int split = rejection.IndexOf('|');
                string code = split < 0 ? rejection : rejection.Substring(0, split);
                string message = split < 0 ? "" : rejection.Substring(split + 1);
                ProtocolWriter.WriteRejection(rawId, key, code, message);
                return;
            }
            bool accepted = false;
            try { accepted = accept != null && accept(ctx); }
            catch (Exception) { accepted = false; }
            if (!accepted)
            {
                // 入站队列满：只拒绝这一条，读线程继续读（否则 stop/cancel 会在最需要的时候丢失）。
                ProtocolWriter.WriteRejection(rawId, key, "COMMAND_QUEUE_FULL",
                    "the worker already holds " + RequestRegistry.LiveCount + " accepted request(s); retry after a result");
                RequestRegistry.Complete(key);
            }
        }

        static bool TryReadEnvelope(string line, out object rawId, out long key, out string cmd, out object args, out bool events)
        {
            rawId = null; key = 0; cmd = ""; args = null; events = false;
            object parsed;
            try { parsed = R.Parse(line); }
            catch (Exception) { return false; }
            if (!(parsed is System.Collections.IDictionary)) return false;
            rawId = R.Member(parsed, "id");
            key = ToLong(rawId);
            cmd = R.Str(R.Member(parsed, "cmd"));
            args = R.Member(parsed, "args");
            events = R.Bool(R.Member(parsed, "events"));
            return true;
        }

        /// <summary>
        /// The budget the bridge named for this call, in milliseconds, or 0 when it named none. The
        /// bridge in 2.91.x sends no budget (it keeps the deadline on its own side); the field exists
        /// so a later revision can hand it over without changing the envelope again.
        /// </summary>
        static int BudgetOf(object args)
        {
            object[] candidates = new object[]
            {
                R.Member(args, "remainingBudgetMs"),
                R.Member(args, "budgetMs"),
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (candidates[i] == null) continue;
                int value;
                if (int.TryParse(Convert.ToString(candidates[i], CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out value) && value > 0) return value;
            }
            return 0;
        }

        static long ToLong(object value)
        {
            if (value == null) return 0;
            long parsed;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            return long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }

        /// <summary>
        /// The control commands that must never wait behind a stuck executor.
        ///
        /// 方案 P1-4 的 W07 明确禁止用"字符串里有没有 `stop`"来判断控制命令：`{"cmd":"type","args":{"text":"stop"}}`
        /// 会被就地作答，于是那条打字的命令永远不会执行，而调用方收到一个"ok"。所以这里严格解析
        /// envelope：`cmd` 必须是这几个名字之一，且必须带 `id`（没有 id 的请求没法作答，交给执行槽按它
        /// 自己的错误路径报）。解析失败一律 false——畸形行保持原有行为，不在读线程里被"猜"成控制命令。
        /// </summary>
        public static bool TryAnswerHere(string line, out string cmd, out object id)
        {
            cmd = "";
            id = null;
            if (line == null) return false;
            object parsed;
            try { parsed = R.Parse(line); }
            catch (Exception) { return false; }
            if (parsed == null || !(parsed is System.Collections.IDictionary)) return false;
            System.Collections.IDictionary map = (System.Collections.IDictionary)parsed;
            if (!map.Contains("cmd")) return false;
            string name = R.Str(map["cmd"]);

            if (name != "health" && name != "ping" && name != "stop" && name != "cancel") return false;
            if (!map.Contains("id") || map["id"] == null) return false;
            cmd = name;
            id = map["id"];
            return true;
        }
    }
}
