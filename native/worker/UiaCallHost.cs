using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace DshWorker {
// A timed-out COM apartment is never reused. Its result is private to that invocation.
// Cancellation is cooperative at COM/RPC; non-cooperative providers are quarantined,
// with a strict process-level ceiling instead of unsafe Thread.Abort/TerminateThread.
public static class UiaCallHost {
 [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr reserved, uint mode);
 [DllImport("ole32.dll")] static extern void CoUninitialize();
 [DllImport("ole32.dll")] static extern int CoEnableCallCancellation(IntPtr reserved);
 [DllImport("ole32.dll")] static extern int CoDisableCallCancellation(IntPtr reserved);
 [DllImport("ole32.dll")] static extern int CoCancelCall(uint thread, uint timeout);
 [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
 static int active;
 public static int Active { get { return Volatile.Read(ref active); } }
 public static T Run<T>(Func<T> work, int timeoutMs) {
  if (Interlocked.Increment(ref active) > 4) { Interlocked.Decrement(ref active); throw new InvalidOperationException("[UIA_ISOLATION_EXHAUSTED] four read apartments are still occupied; recycle observer"); }
  T result = default(T); Exception failure = null; uint tid = 0; int done = 0;
  var thread = new Thread(() => {
   int initialized = CoInitializeEx(IntPtr.Zero, 0); bool cancellation = false;
   try { tid = GetCurrentThreadId(); cancellation = CoEnableCallCancellation(IntPtr.Zero) >= 0; result = work(); }
   catch (Exception e) { failure = e; }
   finally {
    // Release apartment-owned UIA state on its own thread, never from the watchdog.
    try { DshUia.Engine.Reset(); } catch { }
    if(cancellation) CoDisableCallCancellation(IntPtr.Zero);
    if(initialized >= 0) CoUninitialize();
    Interlocked.Decrement(ref active); Volatile.Write(ref done, 1);
   }
  });
  thread.IsBackground = true; thread.Name = "dsh-uia-read";
  thread.SetApartmentState(ApartmentState.MTA);
  try { thread.Start(); } catch { Interlocked.Decrement(ref active); throw; }
  var clock = Stopwatch.StartNew();
  string cancel = Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_CANCEL_FILE");
  while (Volatile.Read(ref done) == 0) {
   bool canceled = !String.IsNullOrEmpty(cancel) && File.Exists(cancel);
   if(canceled || clock.ElapsedMilliseconds >= Math.Max(1, timeoutMs)) {
    if(tid != 0) CoCancelCall(tid, 0);
    if(canceled) throw new OperationCanceledException("[CANCELED] isolated UIA read canceled");
    throw new TimeoutException("[UIA_READ_TIMEOUT] isolated UIA read exceeded its budget; late result discarded");
   }
   Thread.Sleep(5);
  }
  if(failure != null) throw failure;
  return result;
 }
}
public static class TextRequest {
 [ThreadStatic] public static string Range;
 [ThreadStatic] public static int MaxChars;
 [ThreadStatic] public static string ExpectedRuntimeId;
 public static void Configure(object args) {
  ExpectedRuntimeId=R.Str(R.Member(args,"expectedRuntimeId"));
  Range = R.Str(R.Member(args,"textRange")); if(Range == "") Range = "both";
  if(Range != "both" && Range != "head" && Range != "tail") throw new ArgumentException("[BAD_REQUEST] invalid textRange");
  object count = R.Member(args,"maxTextChars");
  MaxChars = count == null ? 20000 : Math.Max(1,Math.Min(20000,Convert.ToInt32(count)));
 }
}
}
