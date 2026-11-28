using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;

namespace DshWorker
{
    /// <summary>
    /// One accepted worker request (方案 §4.1).
    ///
    /// It holds exactly what the transport needs to keep the request apart from every other one:
    /// the id the bridge sent (echoed verbatim), the generation it was accepted under, the command
    /// name, a reference to the parsed arguments (handlers only read them), its own cancellation
    /// token source, the budget the bridge is willing to spend (measured from receipt) and the
    /// "accepted -> dispatched -> terminal" state. No DTO is duplicated here: the handler still gets
    /// the same parsed dictionary it always got.
    ///
    /// Two layers of "which request is this thread inside?" exist on purpose:
    ///
    ///   * <see cref="Bind"/> / <see cref="Bound"/> — a temporary adapter for the old synchronous
    ///     handlers (and the 222 migrated routines they call) that take no context argument. The
    ///     executor sets it around one request in try/finally and clears it afterwards.
    ///   * <see cref="Executing"/> — the single-slot fallback used only while this worker runs one
    ///     request at a time, so a callback that arrives on another thread (UIA apartment, WGC
    ///     capture thread) still resolves the same request the way the old global state did.
    ///
    /// A parallel lane must pass the context explicitly. Reaching a different request through the
    /// thread-bound adapter or through <see cref="Executing"/> is never allowed: when more than one
    /// request is executing, <see cref="Executing"/> is null and un-attributed events are dropped
    /// rather than written to the wrong request.
    /// </summary>
    public sealed class RequestContext
    {
        /// <summary>The id exactly as it arrived, so the reply echoes the same JSON value.</summary>
        public readonly object RawId;
        /// <summary>The id as a number: the key for every table in this process.</summary>
        public readonly long Id;
        public readonly string Cmd;
        /// <summary>The parsed arguments. Handlers only read them; nothing here mutates them.</summary>
        public readonly object Args;
        /// <summary>The worker generation this request was accepted under.</summary>
        public readonly string Generation;
        /// <summary>Budget from the bridge in milliseconds; 0 means "the bridge gave no budget here".</summary>
        public readonly int BudgetMs;
        /// <summary>The envelope's `events` flag: this request asked for progress events.</summary>
        public readonly bool Events;
        /// <summary>Worker-side dispatch class (方案 §8.2 第 7 条): "capture-read" or "exclusive".</summary>
        public string ParallelClass { get; set; }
        /// <summary>Normalized output path this request writes, or "" when it writes none.</summary>
        public string PathKey { get; set; }
        /// <summary>Wall-clock receipt time, kept for the frame envelope the host consumes.</summary>
        public readonly long AcceptedAtUnixMs;

        readonly Stopwatch elapsed;
        readonly CancellationTokenSource cancellation = new CancellationTokenSource();
        int state;          // 0 accepted, 1 dispatched, 2 terminal
        int canceled;
        string cancelReason = "";

        public RequestContext(object rawId, long id, string cmd, object args, string generation, int budgetMs, bool events)
        {
            RawId = rawId;
            Id = id;
            Cmd = cmd ?? "";
            Args = args;
            Generation = generation ?? "";
            BudgetMs = budgetMs;
            Events = events;
            AcceptedAtUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            elapsed = Stopwatch.StartNew();
        }

        /// <summary>Per-request token: the only thing a cancellation may flip (方案 §5.7).</summary>
        public CancellationToken Token { get { return cancellation.Token; } }

        public bool IsCancellationRequested
        {
            get { return Volatile.Read(ref canceled) != 0 || cancellation.IsCancellationRequested; }
        }

        public string CancelReason { get { return Volatile.Read(ref cancelReason) ?? ""; } }

        public long ElapsedMs { get { return elapsed.ElapsedMilliseconds; } }

        /// <summary>What is left of the budget the bridge named, or 0 when it named none.</summary>
        public int RemainingBudgetMs
        {
            get
            {
                if (BudgetMs <= 0) return 0;
                long left = BudgetMs - elapsed.ElapsedMilliseconds;
                return left <= 0 ? 0 : (int)Math.Min(int.MaxValue, left);
            }
        }

        public bool ExpiredByBudget
        {
            get { return BudgetMs > 0 && RemainingBudgetMs == 0; }
        }

        /// <summary>Mark this request cancelled once. Safe from any thread; never resets another one.</summary>
        public bool Cancel(string reason)
        {
            if (Interlocked.CompareExchange(ref canceled, 1, 0) != 0) return false;
            Volatile.Write(ref cancelReason, reason ?? "");
            try { cancellation.Cancel(); }
            catch (ObjectDisposedException) { /* a late cancel has no side effect */ }
            return true;
        }

        /// <summary>Take the single execution right for this request. False when already taken.</summary>
        public bool TryBeginDispatch()
        {
            return Interlocked.CompareExchange(ref state, 1, 0) == 0;
        }

        public bool Dispatched { get { return Volatile.Read(ref state) >= 1; } }
        public bool Terminal { get { return Volatile.Read(ref state) == 2; } }
        public void MarkTerminal() { Interlocked.Exchange(ref state, 2); }

        /* ───── 临时线程绑定适配器（方案 §4.1：旧同步 handler 用，try/finally 设置清除） ───── */

        [ThreadStatic] static RequestContext bound;

        /// <summary>The request this thread is inside, if the executor bound one here.</summary>
        public static RequestContext Bound { get { return bound; } }

        public static void Bind(RequestContext ctx) { bound = ctx; }
        public static void Unbind() { bound = null; }

        /// <summary>The single request a single-slot worker is executing, for callbacks on other threads.</summary>
        static RequestContext executing;

        public static RequestContext Executing { get { return Volatile.Read(ref executing); } }

        /// <summary>Only the executor's single slot sets this; a parallel lane must not.</summary>
        public static void SetExecuting(RequestContext ctx) { Volatile.Write(ref executing, ctx); }

        /// <summary>
        /// What the legacy static helpers resolve to: the thread-bound adapter first, then the single
        /// executing request. Returns null once two requests could be in flight — a legacy caller then
        /// has no correct answer, and dropping is better than attributing an event to the wrong id.
        /// </summary>
        public static RequestContext Current
        {
            get
            {
                RequestContext boundHere = bound;
                if (boundHere != null) return boundHere;
                return Volatile.Read(ref executing);
            }
        }
    }

    /// <summary>
    /// The accepted-request table (方案 §4.1/§5.8): what the stdin pump registers, what a `cancel`
    /// control line looks up, and what EOF walks to cancel. Bounded on purpose — a long-lived worker
    /// must not grow an unbounded record of ids — and it holds no tombstones: a cancel for an id that
    /// is not here is answered with "no effect" instead of being remembered forever.
    /// </summary>
    internal static class RequestRegistry
    {
        /// <summary>More than the 32-deep inbound queue plus the executing slot; a real bound, not a guess.</summary>
        public const int MaxLive = 64;

        static readonly object Gate = new object();
        static readonly Dictionary<long, RequestContext> Live = new Dictionary<long, RequestContext>();

        /// <summary>Register an accepted request. False = the worker is holding too many already.</summary>
        public static bool TryRegister(RequestContext ctx)
        {
            if (ctx == null) return false;
            lock (Gate)
            {
                if (Live.Count >= MaxLive) return false;
                Live[ctx.Id] = ctx;
                return true;
            }
        }

        public static RequestContext Find(long id)
        {
            lock (Gate)
            {
                RequestContext ctx;
                return Live.TryGetValue(id, out ctx) ? ctx : null;
            }
        }

        public static void Complete(long id)
        {
            lock (Gate) { Live.Remove(id); }
        }

        public static int LiveCount
        {
            get { lock (Gate) { return Live.Count; } }
        }

        /// <summary>
        /// Cancel exactly one accepted request (queued or executing). A generation mismatch or an
        /// unknown id reports itself and changes nothing — no tombstone is kept for either.
        /// </summary>
        public static bool TryCancel(long id, string generation, out RequestContext target, out string code)
        {
            target = null;
            lock (Gate)
            {
                RequestContext found;
                if (!Live.TryGetValue(id, out found))
                {
                    code = "UNKNOWN_TARGET";
                    return false;
                }
                target = found;
                if (!string.Equals(generation ?? "", found.Generation ?? "", StringComparison.Ordinal))
                {
                    code = "GENERATION_MISMATCH";
                    return false;
                }
            }
            bool applied = target.Cancel("cancel command");
            code = applied ? "OK" : "ALREADY_CANCELED";
            return applied;
        }

        /// <summary>A snapshot for EOF/close: everything still accepted and unfinished.</summary>
        public static RequestContext[] Snapshot()
        {
            lock (Gate)
            {
                var copy = new RequestContext[Live.Count];
                Live.Values.CopyTo(copy, 0);
                return copy;
            }
        }
    }
}
