using System;
using System.Globalization;
using System.IO;
using System.Threading;

namespace DshWorker {
/// <summary>
/// Cancellation for the dispatcher（方案 §5.7）: the global `bool` is gone.
///
/// What is left is (a) one token per accepted request — held by <see cref="RequestContext"/> — and
/// (b) <see cref="closed"/>, which still means "this whole worker is shutting down" (owner pipe gone).
/// Cancelling one request therefore cannot reset another: there is nothing global left to reset.
///
/// The legacy static surface (`Cancelled`, `ThrowIfCancelled`, `Begin()`, `Cancel()`, `Close()`) is
/// kept because the 222 migrated routines and the batch transaction hooks call it without a context
/// argument. It resolves the request through <see cref="RequestContext.Current"/>: the thread-bound
/// adapter while a synchronous handler runs, or the single executing slot for callbacks that arrive
/// on another thread. When that resolution is ambiguous those helpers say "not cancelled" instead of
/// cancelling the wrong request.
/// </summary>
internal static class RequestCancellation {

    /// <summary>The entire worker is closing (owner pipe gone). Not per-request state.</summary>
    static volatile bool closed;

    public static bool Closed { get { return closed; } }

    /// <summary>
    /// Whether the request this thread is inside has been cancelled — or the whole worker has.
    /// Kept cheap on the common path: the marker file is only read when it actually exists.
    /// </summary>
    public static bool Cancelled {
        get {
            if (closed) return true;
            RequestContext ctx = RequestContext.Current;
            if (ctx != null && ctx.IsCancellationRequested) return true;
            return CancelFileTargets(ctx);
        }
    }

    /// <summary>The whole worker is shutting down; a request that has not started must not run.</summary>
    public static void ThrowIfClosed() {
        if (closed) throw new OperationCanceledException("[CANCELED] owner pipe closed");
    }

    /// <summary>采样/编码之间的检查点（`CaptureWork` 的 `check` 钩子用它）。</summary>
    public static void Checkpoint() {
        ThrowIfCancelled();
    }

    public static void ThrowIfCancelled() {        RequestContext ctx = RequestContext.Current;
        if (ctx != null && ctx.IsCancellationRequested) {
            string why = ctx.CancelReason;
            throw new OperationCanceledException("[CANCELED] request cancelled before dispatch" + (why.Length == 0 ? "" : " (" + why + ")"));
        }
        if (closed) throw new OperationCanceledException("[CANCELED] owner pipe closed");
        if (ctx == null && CancelFileTargets(null)) throw new OperationCanceledException("[CANCELED] request cancelled before dispatch");
    }

    /// <summary>Bind the request this (executor) thread is inside. Paired with <see cref="End"/>.</summary>
    public static void Begin(RequestContext ctx) {
        RequestContext.Bind(ctx);
    }

    /// <summary>Legacy no-argument form: a request with no context has nothing to reset here.</summary>
    public static void Begin() {
        RequestContext.Bind(null);
    }

    public static void End() {
        RequestContext.Bind(null);
    }

    /// <summary>
    /// The legacy `stop` semantics: stop what the worker is doing, and leave the same marker the old
    /// process-wide flag wrote so an out-of-band reader sees the same thing.
    /// </summary>
    public static void Cancel() {
        CancelAllLive("stop");
        string file = CancelFile;
        if (!String.IsNullOrEmpty(file)) try { File.WriteAllText(file, "cancel"); } catch (IOException) { /* best effort */ }
    }

    /// <summary>Cancel every accepted, unfinished request. Returns how many were newly cancelled.</summary>
    public static int CancelAllLive(string reason) {
        RequestContext[] live = RequestRegistry.Snapshot();
        int cancelled = 0;
        for (int i = 0; i < live.Length; i++) {
            if (live[i] != null && live[i].Cancel(reason)) cancelled += 1;
        }
        return cancelled;
    }

    /// <summary>
    /// Cancel exactly one accepted request by id（方案 §5.8）. A generation mismatch or an unknown id
    /// changes nothing; nothing is remembered about either, so there is no tombstone table to grow.
    /// </summary>
    public static bool CancelById(long targetId, string generation, out string code) {
        RequestContext target;
        if (!RequestRegistry.TryCancel(targetId, generation, out target, out code)) return false;
        // 迁移过来的 handler 只认 `Test-CancelRequested`（它只看标记文件在不在），所以"正在执行的那一条"
        // 必须真的体现在标记文件上；排队中的请求不用写文件——协调循环会在派发前看到它的 token 并直接
        // 给终态。写的是**目标 id**，与宿主写标记的格式一致，请求结束时由 Clear-CancelRequest 清掉。
        SignalMarkerFor(target);
        return true;
    }

    /// <summary>
    /// Materialise a cancellation for a request that is **already dispatched** — and only for it.
    /// A queued request is stopped through its token, never through the shared marker (a marker is
    /// just "the file exists" for the migrated handlers, so writing it for a queued id would stop
    /// whichever request happens to be running). With two read lanes the target is not necessarily
    /// the single `Executing` request, so the condition is "dispatched and not finished".
    /// </summary>
    static void SignalMarkerFor(RequestContext ctx) {
        if (ctx == null) return;
        if (!ctx.Dispatched || ctx.Terminal) return;
        string file = CancelFile;
        if (String.IsNullOrEmpty(file)) return;
        try { File.WriteAllText(file, ctx.Id.ToString(CultureInfo.InvariantCulture)); }
        catch (IOException) { /* best effort: the token still cancels at the next explicit check */ }
        catch (UnauthorizedAccessException) { /* best effort */ }
    }

    /// <summary>
    /// A marker that names a *different* request than the one about to run cannot be acted on here:
    /// in a single-slot worker the only request a marker can legitimately point at is the one in the
    /// slot. Removing it keeps "cancel A" from being read as "cancel B" at dispatch time.
    /// </summary>
    public static void ClearStaleMarker(RequestContext ctx) {
        if (ctx == null) return;
        string file = CancelFile;
        if (String.IsNullOrEmpty(file)) return;
        string text;
        try {
            if (!File.Exists(file)) return;
            text = File.ReadAllText(file).Trim();
        } catch (Exception) { return; }
        long id;
        if (!long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) return;
        if (id == ctx.Id) return;
        // 两条请求可以同时在飞：标记属于另一条**还活着**的请求时，删掉它等于吞掉那条的协作取消。
        if (RequestRegistry.Find(id) != null) return;
        try { File.Delete(file); } catch (IOException) { /* best effort */ }
    }

    /// <summary>
    /// The marker names this request — or carries no id, which keeps the old whole-worker meaning.
    /// Generated `Test-CancelRequested` calls this so a marker aimed at request A cannot cancel B.
    /// </summary>
    public static bool CancelFileNames(RequestContext ctx) {
        string file = CancelFile;
        if (String.IsNullOrEmpty(file)) return false;
        string text;
        try {
            if (!File.Exists(file)) return false;
            text = File.ReadAllText(file).Trim();
        } catch (Exception) { return true; }
        if (text.Length == 0) return true;
        long id;
        if (long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) return ctx == null || ctx.Id == id;
        return true;
    }

    /// <summary>Delete the marker only when it is ours (or names no id); another live request keeps its own.</summary>
    public static void ClearCancelFileFor(RequestContext ctx) {
        string file = CancelFile;
        if (String.IsNullOrEmpty(file)) return;
        string text;
        try {
            if (!File.Exists(file)) return;
            text = File.ReadAllText(file).Trim();
        } catch (Exception) { return; }
        long id;
        if (text.Length != 0 && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) {
            if (ctx != null && id != ctx.Id) return;
        }
        try { File.Delete(file); } catch (IOException) { /* best effort */ }
    }

    /// <summary>
    /// EOF/管道断开: close admission first, then cancel everything already accepted — including the
    /// request that is executing, which can only learn about it through the marker file.
    /// </summary>
    public static void Close() {
        closed = true;
        CancelAllLive("owner pipe closed");
        // 整机关闭用**非数字**标记：迁移 handler 的 `Test-Path` 语义下它对每一条都成立，
        // 于是两条在飞的读都会在下一个步骤边界停下（按 id 的标记只能点名一条）。
        string file = CancelFile;
        if (!String.IsNullOrEmpty(file)) try { File.WriteAllText(file, "cancel"); } catch (IOException) { /* best effort */ }
    }

    static string CancelFile {
        get { return Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_CANCEL_FILE"); }
    }

    /// <summary>
    /// The bridge's cancel marker (it clears it before every dispatch). A numeric body is the id of
    /// the request to cancel — that is what the host has always written — so only that request is
    /// stopped. A non-numeric body keeps the old whole-worker meaning.
    /// </summary>
    static bool CancelFileTargets(RequestContext ctx) {
        string file = CancelFile;
        if (String.IsNullOrEmpty(file)) return false;
        bool exists;
        try { exists = File.Exists(file); } catch (Exception) { return false; }
        if (!exists) return false;
        string text = "";
        try { text = File.ReadAllText(file).Trim(); } catch (Exception) { return true; }
        if (text.Length == 0) return true;
        long id;
        if (long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) {
            return ctx == null ? true : ctx.Id == id;
        }
        return true;
    }
}
}
