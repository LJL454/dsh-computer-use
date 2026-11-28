// 一张采样出来的位图，可以被多个消费者同时读（第二阶段 S1 第 3 条）.
//
// 为什么需要它：一次采样现在要生成多个编码变体，而且采集缓冲区在别的线程/别的请求里也可能还被引用
// （S2 的会话缓存就是这样）。`using (var bmp = ...)` 的语义是"我说了算"，编码一旦跑在另一个执行流上，
// 它就会在编码中途把像素释放掉——那是**静默的错图**，不是崩溃。
//
// 所以这里的规则是显式的：
//   * `Adopt(bitmap)` —— 接管所有权，最后一个释放者负责 Dispose；
//   * `Watch(bitmap)`  —— 不接管所有权，只保证"我正在读的时候别人不能把它拿走"；
//   * `Acquire()`      —— 取一份租约；`Dispose()` 归还。计数到 0 且所有权在缓冲上时才真正释放位图。
//
// 计数与释放都在同一把锁里，因为"归零"和"再加一个引用"必须原子地二选一：先判后加会让释放方在缝里
// 把位图 Dispose 掉。

using System;
using System.Drawing;

namespace DshWorker
{
    /// <summary>One reader's claim on an <see cref="ImageBuffer"/>. Always dispose it.</summary>
    sealed class ImageLease : IDisposable
    {
        private ImageBuffer owner;

        internal ImageLease(ImageBuffer owner)
        {
            this.owner = owner;
        }

        public Bitmap Bitmap { get { return owner == null ? null : owner.Pixels; } }

        public void Dispose()
        {
            // 方案 §6.7：owner 的"读 + 清空"必须一次完成（`Interlocked.Exchange`），否则两个线程同时
            // Dispose 同一个租约会让引用计数少减一次——写法上只是把原本两行的判空与清空合成一步。
            ImageBuffer held = System.Threading.Interlocked.Exchange(ref owner, null);
            if (held != null) held.Release();
        }
    }

    /// <summary>A reference-counted bitmap. The pixels are read-only by contract, not by type.</summary>
    sealed class ImageBuffer : IDisposable
    {
        private readonly object gate = new object();
        private Bitmap pixels;
        private int refs;
        private bool owns;

        private ImageBuffer(Bitmap bitmap, bool ownsPixels)
        {
            pixels = bitmap;
            owns = ownsPixels;
            refs = 1;
        }

        /// <summary>Take ownership: the last release disposes the bitmap.</summary>
        public static ImageBuffer Adopt(Bitmap bitmap)
        {
            if (bitmap == null) throw new ArgumentNullException("bitmap");
            return new ImageBuffer(bitmap, true);
        }

        /// <summary>Guard a bitmap somebody else owns; the last release does not dispose it.</summary>
        public static ImageBuffer Watch(Bitmap bitmap)
        {
            if (bitmap == null) throw new ArgumentNullException("bitmap");
            return new ImageBuffer(bitmap, false);
        }

        public Bitmap Pixels
        {
            get
            {
                lock (gate) { return pixels; }
            }
        }

        public int References
        {
            get { lock (gate) { return refs; } }
        }

        /// <summary>Claim the pixels for the duration of one encode. The caller disposes the lease.</summary>
        public ImageLease Acquire()
        {
            lock (gate)
            {
                if (pixels == null) throw new ObjectDisposedException("ImageBuffer", "[IMAGE_BUFFER_RELEASED] the sample was already released before it could be encoded");
                refs += 1;
                return new ImageLease(this);
            }
        }

        internal void Release()
        {
            Bitmap doomed = null;
            lock (gate)
            {
                if (refs <= 0) return;
                refs -= 1;
                if (refs == 0 && owns)
                {
                    doomed = pixels;
                    pixels = null;
                }
            }
            if (doomed != null) doomed.Dispose();
        }

        public void Dispose()
        {
            Release();
        }
    }
}
