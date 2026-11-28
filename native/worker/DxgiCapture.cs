using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace DshWorker {
// ABI slots verified against Windows SDK 10.0.22621 dxgi.h/dxgi1_2.h/d3d11.h.
// 采集本身在 `DxgiSession`（S2：保持 device/duplication，按源帧时间复用）；这里只负责"把每个输出
// 画到同一张桌面画布上、编码、回执"。
internal static class DxgiCapture {
 [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid,out IntPtr factory);
 [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int Enumerate(IntPtr self,uint index,out IntPtr value);
 [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutputDescCall(IntPtr self,out OutputDesc desc);
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct OutputDesc {
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)] public string Device;
  public int Left,Top,Right,Bottom; public int Attached,Rotation; public IntPtr Monitor;
 }
 static T Method<T>(IntPtr p,int slot) where T:class {return Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(p),slot*IntPtr.Size),typeof(T)) as T;}
 static void Release(ref IntPtr p){if(p!=IntPtr.Zero){Marshal.Release(p);p=IntPtr.Zero;}}
 static void Check(int hr,string stage){if(hr<0)throw new InvalidOperationException("[DXGI_CAPTURE_FAILED] "+stage+" 0x"+hr.ToString("X8"));}
 /// <summary>本 provider 一条请求的总预算（毫秒）。取消/期限由 `CaptureGate.Begin` 的 check 统一裁决。</summary>
 const int BudgetMs=5000;
 /// <summary>`args.scale` for this capture (the canvas has not been scaled yet).</summary>
 static double RequestedScale(object args){object raw=R.Member(args,"scale");if(raw==null)return 1;try{return Math.Max(0.05,Math.Min(1,Convert.ToDouble(raw)));}catch(Exception){return 1;}}
 internal static object Run(Scope scope,object args) {
  if(Convert.ToInt64(R.Member(args,"window")??0)!=0)throw new ArgumentException("[DXGI_WINDOW_UNSUPPORTED] desktop duplication captures displays/desktop regions, not covered windows");
  var screen=SystemInformation.VirtualScreen;object region=R.Member(args,"region"),display=R.Member(args,"display");
  if(display!=null){int at=Convert.ToInt32(display);var screens=Screen.AllScreens;if(at<0||at>=screens.Length)throw new ArgumentException("[DISPLAY_UNKNOWN]");screen=screens[at].Bounds;}
  if(region!=null)screen=new Rectangle(Convert.ToInt32(R.Member(region,"x")),Convert.ToInt32(R.Member(region,"y")),Convert.ToInt32(R.Member(region,"width")),Convert.ToInt32(R.Member(region,"height")));
  if(screen.Width<=0||screen.Height<=0||(long)screen.Width*screen.Height>64000000)throw new ArgumentException("[CAPTURE_TOO_LARGE] invalid DXGI region");
  if(!SystemInformation.VirtualScreen.Contains(screen))throw new ArgumentException("[REGION_OUTSIDE_DESKTOP]");
  string path=R.Str(R.Member(args,"path")),format=R.Str(R.Member(args,"format"));if(path=="")throw new ArgumentException("capture requires path");
  // S2：复用窗口。默认 150 ms —— 方案里"整帧无变化复用"的那条线；调用方可以调小到 0 表示不复用。
  int reuseMaxAge=150;object rawAge=R.Member(args,"reuseMaxAgeMs");if(rawAge!=null){try{reuseMaxAge=Math.Max(0,Math.Min(5000,Convert.ToInt32(rawAge)));}catch(Exception){reuseMaxAge=150;}}
  double scale=RequestedScale(args);
  // 方案 §五.1：一条请求只启动一次计时，取消/期限由它给出的 check 统一裁决。原来"共享取消文件存在
  // 即取消"的判定删掉了——那会让取消 A 顺手取消 B（方案 §二.7）。
  RequestContext ctx=RequestContext.Current;
  Action check=CaptureGate.Begin(BudgetMs);
  // span 只是回执里的观测量，不是第二份期限；期限只有 `check` 一处裁决。
  var clock=Stopwatch.StartNew();
  int outputs=0,newFrames=0,reusedFrames=0,sessionsReused=0;IntPtr factory=IntPtr.Zero;long deviceGeneration=0;ImageEncodingResult encoded=null;
  var outputRows=new List<object>();
  // 方案 §五.4：只往本请求私有的临时文件编码，提交留给协调线程的发布回调。`using` 保证即使发布回调
  // 因取消被拒绝，临时文件也会被清掉（`CaptureOutput.Dispose` 只删自己的临时文件，不碰目标文件）。
  using(CaptureOutput capture=CaptureOutput.Create(path,ctx!=null?ctx.Id:0)) {
   using(var canvas=new Bitmap(screen.Width,screen.Height,PixelFormat.Format32bppArgb)) {
    try {
     DxgiSessions.Sweep();
     Guid iid=new Guid("770aae78-f26f-4dba-a829-253c83d1b387");Check(CreateDXGIFactory1(ref iid,out factory),"factory");
     for(uint a=0;;a++) {IntPtr adapter;int hr=Method<Enumerate>(factory,12)(factory,a,out adapter);if(hr==unchecked((int)0x887A0002))break;Check(hr,"adapter");
      try {for(uint o=0;;o++){IntPtr output;hr=Method<Enumerate>(adapter,7)(adapter,o,out output);if(hr==unchecked((int)0x887A0002))break;Check(hr,"output");
       try {OutputDesc desc;Check(Method<OutputDescCall>(output,7)(output,out desc),"description");var bounds=Rectangle.FromLTRB(desc.Left,desc.Top,desc.Right,desc.Bottom);var clip=Rectangle.Intersect(screen,bounds);if(desc.Attached==0||clip.IsEmpty)continue;
        // 键里带旋转：输出方向变了就是另一条会话（缓存里的像素方向不再成立）。
        string key=a.ToString()+":"+o.ToString()+":"+desc.Rotation.ToString();
        bool reusedSession;string openError;
        // 方案 §七：每次只借一个显示输出，复制完就归还；不能先把所有输出的租约都拿齐——两个跨屏请求
        // 各占一条资源再互相等，会直接卡死。
        var lease=DxgiSessions.Borrow(key,adapter,output,check,out openError,out reusedSession);
        if(lease==null)throw new InvalidOperationException(openError==""?"[DXGI_SESSION_OPEN_FAILED]":openError);
        if(lease.Session.Generation>deviceGeneration)deviceGeneration=lease.Session.Generation;
        if(reusedSession)sessionsReused++;
        long reserved=0;Bitmap pixels=null;long presentTime=0;bool reused=false;string grabError="";
        try {
         // 像素预算按**显示输出的全尺寸**估：这个 provider 无论要多小的 crop，duplication 都要复制整块
         // 输出，只按 crop 面积估会少算一个数量级（方案 §二.10）。申请发生在借到会话之后，且不持池
         // Gate、也不持 session.Gate。
         reserved=PixelBudget.Reserve(PixelBudget.Estimate(bounds.Width,bounds.Height,Math.Max(1,(int)Math.Round(clip.Width*scale)),Math.Max(1,(int)Math.Round(clip.Height*scale))),check);
         int remaining=Math.Max(1,BudgetMs-(int)clock.ElapsedMilliseconds);
         if(!lease.Session.TryGrab(remaining,reuseMaxAge,check,out pixels,out presentTime,out reused,out grabError))
          throw new InvalidOperationException(grabError==""?"[DXGI_CAPTURE_FAILED] the session produced no frame":grabError);
         if(pixels.Width!=bounds.Width||pixels.Height!=bounds.Height)throw new InvalidOperationException("[DXGI_GEOMETRY_MISMATCH]");
         using(var g=Graphics.FromImage(canvas)){g.DrawImage(pixels,new Rectangle(clip.X-screen.X,clip.Y-screen.Y,clip.Width,clip.Height),new Rectangle(clip.X-bounds.X,clip.Y-bounds.Y,clip.Width,clip.Height),GraphicsUnit.Pixel);}
         if(reused)reusedFrames++;else newFrames++;
         outputs++;
         outputRows.Add(R.Map(new object[]{"output",key,"width",bounds.Width,"height",bounds.Height,"presentTime",presentTime,"reused",reused,"sessionReused",reusedSession,"deviceGeneration",lease.Session.Generation}));
        }finally{
         // 归还顺序：先放开这一次的像素预算，再把会话交回池。两条都在 finally，异常/取消也一样走。
         if(pixels!=null)pixels.Dispose();
         PixelBudget.Release(reserved);
         DxgiSessions.Return(lease);
        }
       }finally{Release(ref output);}
      }}finally{Release(ref adapter);}
     }
    }finally{Release(ref factory);}
    if(outputs==0)throw new InvalidOperationException("[DXGI_NO_OUTPUT]");
    check();
    // 方案 §6.5/§7.12：这条请求自己的图像策略显式传下去，不读进程级 `Current`；编码发生在所有输出都
    // 已经复制完、会话也已经全部归还之后——画布是纯 CPU 位图。
    ImageRequest request=ImageRequest.FromArgs(args,"png",90);
    // 方案 §十末段：encode-begin/encode-end 包住 canvas 的编码/落盘，落在 session.Gate 与租约之外，
    // 失败路径也成对（成对写在 finally 里）。
    Program.Trace("encode-begin",ctx);
    try {encoded=ImageFiles.SaveScaled(canvas,capture.TempPath,format,Convert.ToInt32(R.Member(args,"quality")??90),scale,request,check);}
    finally {Program.Trace("encode-end",ctx);}
   }
   var rect=R.Map(new object[]{"x",screen.X,"y",screen.Y,"width",screen.Width,"height",screen.Height});
   var dxgi=R.Map(new object[]{"outputs",outputs,"newFrames",newFrames,"reusedFrames",reusedFrames,"sessionsReused",sessionsReused,"liveSessions",DxgiSessions.Count,"opened",DxgiSessions.Opened,"closedIdle",DxgiSessions.ClosedIdle,"reuseMaxAgeMs",reuseMaxAge,"outputDetail",outputRows.ToArray()});
   // 回执按契约 C4：原有键一个不动，新增 reused/stale/deviceGeneration。DXGI 的 reused 表示"至少有一条
   // 输出返回了复用帧"，stale 用同一口径（只要混进一块复用像素，交付的画布就不是"刚采集的新图"，
   // 方案 §八.3；精确到哪几块是新的看 dxgi.outputDetail[].reused 与 dxgi.newFrames）。
   var result=R.Map(new object[]{"path",path,"format",encoded.Format=="jpeg"?"jpeg":"png","bytes",encoded.Bytes,"width",screen.Width,"height",screen.Height,"x",screen.X,"y",screen.Y,"encodedWidth",encoded.Width,"encodedHeight",encoded.Height,"scale",encoded.Scale,"effectiveScale",encoded.Scale,"source","screen","surface",rect,"cropRectSurface",R.Map(new object[]{"x",0,"y",0,"width",screen.Width,"height",screen.Height}),"captureSpanMs",clock.ElapsedMilliseconds,"dxgi",dxgi,"nativeEncoding",ImageFiles.EncodingReceipt(encoded),"reused",reusedFrames>0,"stale",reusedFrames>0,"deviceGeneration",deviceGeneration});
   // 方案 §五.4：提交与帧登记都在协调线程的发布回调里（单槽模式仍是原地执行）。回执路径从
   // `CaptureOutput.FinalPath` 取，不在已经交给缓存的对象上事后改路径。
   Program.PublishCaptureOutput(()=>{
    check();
    capture.Commit();
    result["path"]=capture.FinalPath;
    result["frame"]=R.Call(scope,"New-CaptureFrame",new Args(new object[]{result}));
   });
   return result;
  }
 }
}
}
