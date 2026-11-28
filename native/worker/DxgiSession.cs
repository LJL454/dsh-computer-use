// DXGI 会话：保持 device/duplication，并在"确实没有新帧"时复用上一帧（第二阶段 S2 第 1–4 条）.
//
// 原来的形状是**每次采集都重来一遍**：CreateDXGIFactory → 枚举 → D3D11CreateDevice → DuplicateOutput →
// AcquireNextFrame → 释放全部。一次静止画面的连拍因此要重复付设备初始化与 duplication 的钱，而这正是
// 方案说"连续截图少初始化、少复制"要省掉的那部分。
//
// 这里保留的是一条**可解释**的会话：
//
//   * 一个显示输出一条会话（device / context / output1 / duplication），由 worker 的单一执行流访问；
//   * 每次请求先 `AcquireNextFrame`：拿到新帧就用新帧；`WAIT_TIMEOUT` **且**手里有基线、且基线没超过
//     `maxAgeMs` 才复用；其余情况一律报错——错误不是"没变化"；
//   * 会话不健康（device lost / access lost）时就地销毁，下一次请求重建；不把坏会话当缓存；
//   * 池最多 2 条会话、30 秒没有请求就关，关的时候按 COM 的逆序释放（staging → duplication → output1 →
//     context → device）。
//
// 指针只在这个文件的 finally 里释放，任何一条错误路径都不留下泄漏。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

namespace DshWorker
{
    internal sealed class DxgiSession : IDisposable
    {
        [DllImport("d3d11.dll")]
        private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int Duplicate(IntPtr self, IntPtr device, out IntPtr duplication);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int Acquire(IntPtr self, uint timeout, IntPtr info, out IntPtr resource);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ReleaseFrame(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void TextureDescCall(IntPtr self, out TextureDesc desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateTexture(IntPtr self, ref TextureDesc desc, IntPtr initial, out IntPtr texture);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void CopyResource(IntPtr self, IntPtr destination, IntPtr source);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MapResource(IntPtr self, IntPtr resource, uint subresource, uint mode, uint flags, out Mapped mapped);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void UnmapResource(IntPtr self, IntPtr resource, uint subresource);

        [StructLayout(LayoutKind.Sequential)] private struct TextureDesc { public uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage, BindFlags, CpuAccess, MiscFlags; }
        [StructLayout(LayoutKind.Sequential)] private struct Mapped { public IntPtr Data; public uint RowPitch, DepthPitch; }

        private const int WaitTimeout = unchecked((int)0x887A0027);
        private const int AccessLost = unchecked((int)0x887A0022);
        private const int DeviceRemoved = unchecked((int)0x887A0005);
        private const int DeviceReset = unchecked((int)0x887A0007);

        private IntPtr device;
        private IntPtr context;
        private IntPtr output1;
        private IntPtr duplication;
        // 跨线程读：置 false 的是持有 Session.Gate 的抓帧线程，判"还能不能借"的是池的 Gate。用 volatile
        // 而不是普通字段，否则池可能读到旧值，把一条已经掉线的会话又借出去（方案 §七末段）。
        private volatile bool healthy = true;

        internal string Key = "";
        internal int Width;
        internal int Height;
        internal long LastPresentTime;
        /// <summary>这条会话的设备代次；只由池在自己 Gate 内递增赋值，回执用它说明像素来自第几代设备。</summary>
        internal long Generation;
        internal long LastUsedAtMs;
        internal long LastGrabAtMs;
        internal int Reuses;
        internal int Grabs;
        private Bitmap cached;

        private static T Method<T>(IntPtr p, int slot) where T : class
        {
            return Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(p), slot * IntPtr.Size), typeof(T)) as T;
        }

        private static void Release(ref IntPtr p)
        {
            if (p != IntPtr.Zero) { Marshal.Release(p); p = IntPtr.Zero; }
        }

        private static void Check(int hr, string stage)
        {
            if (hr < 0) throw new InvalidOperationException("[DXGI_CAPTURE_FAILED] " + stage + " 0x" + hr.ToString("X8"));
        }

        internal bool Healthy { get { return healthy; } }

        /// <summary>最近一次被请求用到（空闲退休用）。写方是抓帧线程，读方是池，所以统一走 Volatile。</summary>
        internal void Touch(long now) { Volatile.Write(ref LastUsedAtMs, now); }

        /// <summary>同 <see cref="Touch"/>：这个时间戳只表示"用没用过"，不是图像年龄。</summary>
        internal long LastUsedMs { get { return Volatile.Read(ref LastUsedAtMs); } }

        /// <summary>Monotonic milliseconds. `Environment.TickCount64` is .NET Core only; this build targets net48.</summary>
        internal static long NowMs()
        {
            return (long)(Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency);
        }

        internal static DxgiSession Open(string key, IntPtr adapter, IntPtr output, out string error)
        {
            error = "";
            IntPtr device = IntPtr.Zero;
            IntPtr context = IntPtr.Zero;
            IntPtr output1 = IntPtr.Zero;
            IntPtr duplication = IntPtr.Zero;
            try
            {
                int level;
                Check(D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context), "device");
                Guid iid = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
                Check(Marshal.QueryInterface(output, ref iid, out output1), "output1");
                Check(Method<Duplicate>(output1, 22)(output1, device, out duplication), "DuplicateOutput");
                var session = new DxgiSession
                {
                    Key = key,
                    device = device,
                    context = context,
                    output1 = output1,
                    duplication = duplication,
                    LastUsedAtMs = NowMs(),
                };
                // 引用转移到会话：会话负责释放，调用方不再持有。
                device = IntPtr.Zero;
                context = IntPtr.Zero;
                output1 = IntPtr.Zero;
                duplication = IntPtr.Zero;
                return session;
            }
            catch (Exception problem)
            {
                error = "[DXGI_SESSION_OPEN_FAILED] " + problem.Message;
                Release(ref duplication);
                Release(ref output1);
                Release(ref context);
                Release(ref device);
                return null;
            }
        }

        /// <summary>
        /// Take one frame from this session, or explain why it cannot.
        ///
        /// `reused: true` only when **no frame arrived** and a baseline exists that is still inside
        /// `maxAgeMs`. Everything else is an error: "no new frame" with no usable baseline is not
        /// "the screen did not change", and pretending otherwise is exactly the stale picture the
        /// plan forbids.
        ///
        /// 方案 §五.2：等会话锁也要响应本请求的取消/期限，所以进门用 `CaptureGate.Enter`（20 ms 一次
        /// `TryEnter` + `check`）而不是一把不听取消的 `lock`；取消/超时异常原样上抛。
        /// </summary>
        internal bool TryGrab(int timeoutMs, int maxAgeMs, Action check, out Bitmap frame, out long presentTime, out bool reused, out string error)
        {
            // 方案 §7.12：这个会话的 device/context/duplication 只有一个所有者线程能同时用。D3D11 的
            // device 支持多线程，但 **device context 不能**被两个线程同时调用；把整次抓取放在会话自己的
            // Gate 里，就是"由所有者顺序完成 AcquireNextFrame → Copy/Map → 复制私有像素 → ReleaseFrame"。
            bool entered = false;
            try
            {
                entered = CaptureGate.Enter(Gate, check != null ? check : NoopCheck);
                return TryGrabOwned(timeoutMs, maxAgeMs, check, out frame, out presentTime, out reused, out error);
            }
            finally
            {
                if (entered) Monitor.Exit(Gate);
            }
        }

        /// <summary>The session's device owner (方案 §7.12). Anything touching device/context takes it.</summary>
        internal readonly object Gate = new object();

        /// <summary>`CaptureGate.Enter` 需要一个非空 check；没有请求上下文时用它占位。</summary>
        internal static readonly Action NoopCheck = delegate { };

        private bool TryGrabOwned(int timeoutMs, int maxAgeMs, Action check, out Bitmap frame, out long presentTime, out bool reused, out string error)
        {
            frame = null;
            presentTime = LastPresentTime;
            reused = false;
            error = "";
            if (!healthy || duplication == IntPtr.Zero)
            {
                error = "[DXGI_SESSION_UNHEALTHY] this duplication session was already abandoned";
                return false;
            }
            IntPtr info = Marshal.AllocHGlobal(128);
            IntPtr resource = IntPtr.Zero;
            bool acquired = false;
            try
            {
                int budget = Math.Max(1, timeoutMs);
                var timer = Stopwatch.StartNew();
                int hr;
                // 方案 §七末段：先做一次**零等待**取帧。原来的顺序是先等满近 5 秒，再去看一份只允许
                // 150 ms 的缓存——静态画面上那份缓存必然已经过期，于是"复用"形同虚设，每次连拍都要付满
                // 一整个预算。现在：新帧总优先，零等待拿到了就直接用；没拿到且缓存仍在窗口内才复用。
                // 复用窗口一格没扩大（还是调用方给的 `maxAgeMs`）。
                bool zeroWait = true;
                while (true)
                {
                    if (check != null) check();
                    hr = Method<Acquire>(duplication, 8)(duplication, zeroWait ? 0u : 30u, info, out resource);
                    bool first = zeroWait;
                    zeroWait = false;
                    if (hr == AccessLost || hr == DeviceRemoved || hr == DeviceReset)
                    {
                        healthy = false;
                        error = "[DXGI_DEVICE_LOST] AcquireNextFrame 0x" + hr.ToString("X8") + "; the session was dropped and must be reopened";
                        return false;
                    }
                    if (hr < 0 && hr != WaitTimeout) { Check(hr, "AcquireNextFrame"); }
                    if (hr != WaitTimeout)
                    {
                        if (Marshal.ReadInt64(info) != 0)
                        {
                            acquired = true;
                            break;
                        }
                        // 有"帧"但没有 present 时间：不是一次可用的更新，按"没有更新"处理。
                        Release(ref resource);
                        Method<ReleaseFrame>(duplication, 14)(duplication);
                    }
                    if (first && TryReuseBaseline(maxAgeMs, out frame, out presentTime))
                    {
                        reused = true;
                        Reuses += 1;
                        return true;
                    }
                    if (timer.ElapsedMilliseconds >= budget) break;
                }

                Touch(NowMs());
                if (!acquired)
                {
                    // 预算用完：仍然只在原来的复用窗口内复用，窗口不扩大；否则明确报错——"没新帧"不是
                    // "画面没变"，拿一份过期基线当新图正是方案禁止的那种糊弄。
                    if (TryReuseBaseline(maxAgeMs, out frame, out presentTime))
                    {
                        reused = true;
                        Reuses += 1;
                        return true;
                    }
                    error = cached == null
                        ? "[DXGI_NO_NEW_FRAME] no frame arrived in " + budget + " ms and this session holds no baseline to reuse"
                        : "[DXGI_NO_NEW_FRAME] no frame arrived in " + budget + " ms and the baseline is " + (NowMs() - LastGrabAtMs) + " ms old (limit " + maxAgeMs + " ms)";
                    return false;
                }

                Guid iid = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
                IntPtr texture = IntPtr.Zero;
                IntPtr staging = IntPtr.Zero;
                bool mapped = false;
                // 方案 §十末段：copy-begin/copy-end 必须落在 session.Gate 内，才能证明"同一会话的复制
                // 是顺序的、不同会话的复制才可能重叠"。失败路径也成对（成对写在这个 finally 里）。
                RequestContext traceCtx = RequestContext.Current;
                Program.Trace("copy-begin", traceCtx);
                try
                {
                    Check(Marshal.QueryInterface(resource, ref iid, out texture), "texture2d");
                    TextureDesc desc;
                    Method<TextureDescCall>(texture, 10)(texture, out desc);
                    if (desc.Format != 87 || desc.Width == 0 || desc.Height == 0)
                        throw new InvalidOperationException("[DXGI_FORMAT_UNSUPPORTED] expected BGRA8 desktop texture");
                    desc.Usage = 3;
                    desc.BindFlags = 0;
                    desc.CpuAccess = 0x20000;
                    desc.MiscFlags = 0;
                    Check(Method<CreateTexture>(device, 5)(device, ref desc, IntPtr.Zero, out staging), "staging");
                    Method<CopyResource>(context, 47)(context, staging, texture);
                    Mapped pixels;
                    Check(Method<MapResource>(context, 14)(context, staging, 0, 1, 0, out pixels), "Map");
                    mapped = true;
                    if (check != null) check();
                    var bitmap = new Bitmap((int)desc.Width, (int)desc.Height, PixelFormat.Format32bppArgb);
                    try
                    {
                        BitmapData bits = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                        try
                        {
                            byte[] row = new byte[checked(bitmap.Width * 4)];
                            for (int y = 0; y < bitmap.Height; y++)
                            {
                                Marshal.Copy(IntPtr.Add(pixels.Data, checked(y * (int)pixels.RowPitch)), row, 0, row.Length);
                                for (int x = 3; x < row.Length; x += 4) row[x] = 255;
                                Marshal.Copy(row, 0, IntPtr.Add(bits.Scan0, y * bits.Stride), row.Length);
                            }
                        }
                        finally { bitmap.UnlockBits(bits); }
                    }
                    catch (Exception)
                    {
                        bitmap.Dispose();
                        throw;
                    }
                    Width = bitmap.Width;
                    Height = bitmap.Height;
                    presentTime = Marshal.ReadInt64(info);
                    LastPresentTime = presentTime;
                    LastGrabAtMs = NowMs();
                    if (cached != null) cached.Dispose();
                    cached = bitmap;
                    frame = new Bitmap(cached);
                    Grabs += 1;
                    return true;
                }
                finally
                {
                    Program.Trace("copy-end", traceCtx);
                    if (mapped) Method<UnmapResource>(context, 15)(context, staging, 0);
                    Release(ref staging);
                    Release(ref texture);
                }
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw; }
            catch (Exception problem)
            {
                error = error == "" ? problem.Message : error;
                return false;
            }
            finally
            {
                if (acquired) Method<ReleaseFrame>(duplication, 14)(duplication);
                Release(ref resource);
                Marshal.FreeHGlobal(info);
            }
        }

        /// <summary>
        /// 复用窗口内的基线快照（方案 §七末段）：只有"没有新帧"且缓存年龄仍在 `maxAgeMs` 内才成立。
        /// 复用**不刷新图像年龄**（`LastGrabAtMs` 不动），只刷新会话的"最近被用过"——否则一直复用的
        /// 会话会让一份旧像素永远显得新鲜。
        /// </summary>
        private bool TryReuseBaseline(int maxAgeMs, out Bitmap frame, out long presentTime)
        {
            frame = null;
            presentTime = LastPresentTime;
            if (cached == null || maxAgeMs <= 0) return false;
            long now = NowMs();
            if (now - LastGrabAtMs > maxAgeMs) return false;
            Touch(now);
            frame = new Bitmap(cached);
            presentTime = LastPresentTime;
            return true;
        }

        public void Dispose()
        {
            healthy = false;
            if (cached != null) { cached.Dispose(); cached = null; }
            Release(ref duplication);
            Release(ref output1);
            Release(ref context);
            Release(ref device);
        }
    }

    /// <summary>
    /// The session pool: at most two live outputs, closed after 30 s without a request.
    ///
    /// No timer: `Sweep()` runs on every acquisition, so an idle session costs nothing to notice and
    /// the process never wakes up just to look at its own cache.
    /// </summary>
    internal static class DxgiSessions
    {
        private const int MaxSessions = 2;
        private const int IdleMs = 30_000;

        /// <summary>
        /// 一条池条目（方案 §七）。`Users` 是**借用者数**，包含正在等 `Session.Gate` 的那次请求，
        /// 所以只要它还大于零，别人就不能替换或释放这个会话——否则会出现两份同 key 设备，或者在一个
        /// 仍在被使用的 duplication 上释放设备。
        /// </summary>
        internal sealed class Entry
        {
            internal string Key;
            internal DxgiSession Session;
            internal int Users;     // 含正在等 Session.Gate 的请求
            internal bool Retired;  // 不可再借用；最后一个使用者归还时释放
        }

        private static readonly Dictionary<string, Entry> Pool = new Dictionary<string, Entry>(StringComparer.Ordinal);
        private static int opened;
        private static int closedIdle;
        private static long generation;

        /// <summary>
        /// 方案 §7.12：池的所有权门。`Users`/`Retired` 只在这里读写；表的查找、冷建、插入、淘汰都在门内，
        /// 于是同一个 key 在并发冷启动下只会建一份设备。设备 `Dispose` 在门外做——它要等会话自己的
        /// `Gate`（可能正有一次抓帧在里面），但不需要一边等一边占着池。
        /// </summary>
        private static readonly object Gate = new object();

        /// <summary>
        /// 借一条会话（方案 §七）：取消/期限检查 → 进池 Gate → 复用健康且未退休的同 key 条目（`Users++`）
        /// → 否则冷建。返回 null 时 `error` 说明原因；`reusedSession` 说明这次借的是池里已有的会话。
        ///
        /// 等池锁用 `CaptureGate.Enter`，所以一条被取消的请求不会因为另一条正在冷建设备而卡住不动；
        /// 池满且全部在用则 `Monitor.Wait(Gate, 20)` 放开池锁等一会儿，回来先检查本请求期限。
        /// </summary>
        internal static Entry Borrow(string key, IntPtr adapter, IntPtr output, Action check, out string error, out bool reusedSession)
        {
            error = "";
            reusedSession = false;
            Action poll = check != null ? check : DxgiSession.NoopCheck;
            var doomed = new List<DxgiSession>();
            bool entered = false;
            try
            {
                entered = CaptureGate.Enter(Gate, poll);
                while (true)
                {
                    if (check != null) check();
                    long now = DxgiSession.NowMs();
                    RetireIdle(now, doomed);

                    Entry entry;
                    if (Pool.TryGetValue(key, out entry))
                    {
                        if (!entry.Retired && entry.Session.Healthy)
                        {
                            entry.Users += 1;
                            entry.Session.Touch(now);
                            reusedSession = true;
                            return entry;
                        }
                        // 同 key 的条目已经坏了或在退休：它还有使用者，就先让它退休并等最后一个归还。
                        // 不能在别人取帧期间释放它，也不能另建一份同 key 的设备。
                        if (!entry.Retired) Retire(entry, doomed);
                        if (Pool.ContainsKey(key))
                        {
                            Monitor.Wait(Gate, 20);
                            if (check != null) check();
                            continue;
                        }
                    }

                    // 满池只淘汰 Users == 0 的条目；全部正在使用就放开池锁等。
                    if (Pool.Count >= MaxSessions && !MakeRoom(doomed))
                    {
                        Monitor.Wait(Gate, 20);
                        if (check != null) check();
                        continue;
                    }

                    // 冷建与插入在同一个池 Gate 内完成——这是低频初始化的短期串行，同 key 只建一次。
                    string openError;
                    DxgiSession session = DxgiSession.Open(key, adapter, output, out openError);
                    if (session == null)
                    {
                        error = openError == "" ? "[DXGI_SESSION_OPEN_FAILED] the duplication session could not be created" : openError;
                        return null;
                    }
                    session.Generation = ++generation;
                    var fresh = new Entry { Key = key, Session = session, Users = 1, Retired = false };
                    Pool[key] = fresh;
                    opened += 1;
                    return fresh;
                }
            }
            finally
            {
                if (entered) Monitor.Exit(Gate);
                // 本次调用里被移出池、且已无人使用的条目在这里释放：池 Gate 已经放开。
                DisposeAll(doomed);
            }
        }

        /// <summary>
        /// 归还（方案 §七）。计数只在这里和 <see cref="Borrow"/> 里改；条目退休且这是最后一个使用者时，
        /// 按**对象身份**从池里删掉再释放设备——这样"新同 key 会话"与"旧对象"不会同时存在，也不会双重释放。
        /// </summary>
        internal static void Return(Entry entry)
        {
            if (entry == null) return;
            DxgiSession dispose = null;
            try
            {
                lock (Gate)
                {
                    if (entry.Users > 0) entry.Users -= 1;
                    if (entry.Users == 0 && entry.Retired)
                    {
                        Entry current;
                        if (Pool.TryGetValue(entry.Key, out current) && Object.ReferenceEquals(current, entry))
                        {
                            Pool.Remove(entry.Key);
                            closedIdle += 1;
                            dispose = entry.Session;
                        }
                    }
                    Monitor.PulseAll(Gate);
                }
            }
            finally
            {
                if (dispose != null) DisposeQuietly(dispose);
            }
        }

        internal static void Sweep()
        {
            var doomed = new List<DxgiSession>();
            lock (Gate) { RetireIdle(DxgiSession.NowMs(), doomed); }
            DisposeAll(doomed);
        }

        internal static void Close(string key)
        {
            var doomed = new List<DxgiSession>();
            lock (Gate)
            {
                Entry entry;
                if (Pool.TryGetValue(key, out entry)) Retire(entry, doomed);
            }
            DisposeAll(doomed);
        }

        internal static void CloseAll()
        {
            var doomed = new List<DxgiSession>();
            lock (Gate)
            {
                var all = new List<Entry>(Pool.Values);
                for (int i = 0; i < all.Count; i++) Retire(all[i], doomed);
            }
            DisposeAll(doomed);
        }

        /// <summary>30 秒没请求的条目退休；有使用者的条目退休后留池占位，等最后一个使用者归还（忙会话不被淘汰）。</summary>
        private static void RetireIdle(long now, List<DxgiSession> doomed)
        {
            List<Entry> idle = null;
            foreach (var pair in Pool)
            {
                Entry entry = pair.Value;
                if (entry.Retired) continue;
                if (now - entry.Session.LastUsedMs <= IdleMs) continue;
                if (idle == null) idle = new List<Entry>();
                idle.Add(entry);
            }
            if (idle == null) return;
            for (int i = 0; i < idle.Count; i++) Retire(idle[i], doomed);
        }

        /// <summary>
        /// 满池时的淘汰：只看 `Users == 0` 的条目，挑最久没被用的那个；全部在用就返回 false。
        /// </summary>
        private static bool MakeRoom(List<DxgiSession> doomed)
        {
            Entry victim = null;
            long oldest = long.MaxValue;
            foreach (var pair in Pool)
            {
                Entry entry = pair.Value;
                if (entry.Retired || entry.Users != 0) continue;
                long used = entry.Session.LastUsedMs;
                if (used < oldest) { oldest = used; victim = entry; }
            }
            if (victim == null) return false;
            Retire(victim, doomed);
            return true;
        }

        /// <summary>
        /// 标记退休。没人使用时立刻按对象身份移出池并排队释放；还有使用者就留原 Pool 占位到 `Users`
        /// 归零（方案 §七末段：退休中的条目不可再借用，但继续占位，避免同 key 新会话与旧对象并存）。
        /// </summary>
        private static void Retire(Entry entry, List<DxgiSession> doomed)
        {
            if (entry == null) return;
            entry.Retired = true;
            if (entry.Users > 0) return;
            Entry current;
            if (Pool.TryGetValue(entry.Key, out current) && Object.ReferenceEquals(current, entry)) Pool.Remove(entry.Key);
            closedIdle += 1;
            doomed.Add(entry.Session);
        }

        private static void DisposeAll(List<DxgiSession> doomed)
        {
            if (doomed == null || doomed.Count == 0) return;
            for (int i = 0; i < doomed.Count; i++) DisposeQuietly(doomed[i]);
            doomed.Clear();
        }

        /// <summary>
        /// 设备只在池 Gate 外释放（方案 §七）。仍然拿一次 `Session.Gate`：它保证"正在抓帧"的那一次
        /// 先结束，而此刻我们不占着池，不会形成锁序反转。
        /// </summary>
        private static void DisposeQuietly(DxgiSession session)
        {
            if (session == null) return;
            try { lock (session.Gate) { session.Dispose(); } }
            catch (Exception) { /* 释放失败不能连累正在收尾的请求 */ }
        }

        /// <summary>可借用的会话数（退休中、只剩占位的条目不算）。</summary>
        internal static int Count
        {
            get
            {
                lock (Gate)
                {
                    int live = 0;
                    foreach (var pair in Pool) if (!pair.Value.Retired) live += 1;
                    return live;
                }
            }
        }
        internal static int Opened { get { lock (Gate) { return opened; } } }
        internal static int ClosedIdle { get { lock (Gate) { return closedIdle; } } }
    }
}
