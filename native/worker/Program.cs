using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Collections.Concurrent;
using System.Globalization;
using System.Threading;
namespace DshWorker {
partial class Program {
 static string BuildHash(){using(var sha=SHA256.Create())return BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(Assembly.GetExecutingAssembly().Location))).Replace("-","").ToLowerInvariant().Substring(0,16);}
 static readonly string[] Capabilities={"capture.spec","capture.crop","frame.v2","guard.landing","wait.three-valued","wait.held","batch.deadline","batch.expected-transitions","observe.epoch","text.observe","text.bounded","uia.thread-isolation","capture.native-encoding","capture.dxgi","writer.two-phase","reply.traversal","reply.pushdown","input.partial","deadline.enforced","release.independent","batch.events","audit.pattern-state.v1","registry.host-frame.v2","writer.frame-transaction.v1"};
 [STAThread] static int Main(string[] args){
  Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
  try{
   ProcessIntegrity.RequireDesktopAccess();
   if(args.Length>0&&args[0]=="--test-uia-isolation"){
    var timer=Stopwatch.StartNew();int timeouts=0;var release=new System.Threading.ManualResetEvent(false);
    for(int i=0;i<4;i++){try{UiaCallHost.Run(()=>{release.WaitOne();return "late";},30);}catch(TimeoutException){timeouts++;}}
    bool exhausted=false;try{UiaCallHost.Run(()=>"unexpected",100);}catch(InvalidOperationException e){exhausted=e.Message.Contains("UIA_ISOLATION_EXHAUSTED");}
    long boundedMs=timer.ElapsedMilliseconds;release.Set();while(UiaCallHost.Active>0&&timer.ElapsedMilliseconds<3000)System.Threading.Thread.Sleep(10);
    var next=UiaCallHost.Run(()=>"fresh",1000);Console.WriteLine(R.Serialize(new {timeouts,exhausted,next,boundedMs,active=UiaCallHost.Active}));return timeouts==4&&exhausted&&next=="fresh"&&UiaCallHost.Active==0?0:10;
   }
   if(args.Length>0&&args[0]=="--test-frame-transactions"){FrameTransactions.SelfTest=true;
    int bad=0;long at=1000;
    var descriptor=new Dictionary<string,object>{["schema"]="dsh.frame/v2",["observationId"]="o",["ownerSession"]="s",["hostBootId"]="b",["producerGeneration"]="p",["provider"]="gdi",["source"]="window",["target"]=new Dictionary<string,object>{["hwnd"]="66052"},["sourceRectPx"]=new Dictionary<string,object>{["x"]=0,["y"]=0,["width"]=800,["height"]=600},["rasterSizePx"]=new Dictionary<string,object>{["width"]=800,["height"]=600},["encodedSizePx"]=new Dictionary<string,object>{["width"]=800,["height"]=600},["attachedSizePx"]=new Dictionary<string,object>{["width"]=800,["height"]=600},["imageToDesktop"]=new[]{1.0,0,100,0,1,50},["actionability"]="actionable",["reasonCodes"]=new string[0],["expiresAt"]=9000.0};
    Action<string,bool,Dictionary<string,object>> want=(string label,bool expectOk,Dictionary<string,object> reply)=>{bool ok=reply!=null&&reply.ContainsKey("ok")&&(bool)reply["ok"]==expectOk;if(!ok){bad++;Console.Error.WriteLine("frame transaction case failed: "+label+" -> "+R.Serialize(reply));}};
    var prepared=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["x"]=10,["y"]=20},["target"]=new Dictionary<string,object>{["hwnd"]="66052"},["now"]=at,["ttlMs"]=5000});
    want("prepare",true,prepared);
    string ticket=R.Str(R.Member(prepared,"ticket"));
    var committed=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=ticket,["session"]="s1",["now"]=at+10},payload=>payload);
    want("commit",true,committed);
    var second=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=ticket,["session"]="s1",["now"]=at+20},payload=>payload);
    want("second commit refused",false,second);
    var prepared2=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["x"]=1},["now"]=at,["ttlMs"]=5000});
    string ticket2=R.Str(R.Member(prepared2,"ticket"));
    var wrongHash=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=ticket2,["session"]="s1",["payloadHash"]="deadbeef",["now"]=at+10},payload=>payload);
    want("a different payload hash is refused",false,wrongHash);
    var wrongSession=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=ticket2,["session"]="s2",["now"]=at+10},payload=>payload);
    want("another session is refused",false,wrongSession);
    var noExecutor=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=ticket2,["session"]="s1",["now"]=at+10},null);
    want("a commit without an executor is refused",false,noExecutor);
    if(R.Str(R.Member(noExecutor,"code"))!="FRAME_EXECUTOR_UNAVAILABLE"){bad++;Console.Error.WriteLine("a missing executor must be named, not reported as executed");}
    var aborted=FrameTransactions.Abort(new Dictionary<string,object>{["ticket"]=ticket2});
    want("abort",true,aborted);
    var afterAbort=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=ticket2,["session"]="s1",["now"]=at+10},payload=>payload);
    want("commit after abort is refused",false,afterAbort);
    var prepared3=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["x"]=2},["now"]=at,["ttlMs"]=1000});
    var late=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=R.Str(R.Member(prepared3,"ticket")),["session"]="s1",["now"]=at+5000},payload=>payload);
    want("an expired ticket is refused",false,late);
    var preview=new Dictionary<string,object>(descriptor);preview["attachedSizePx"]=null;preview["actionability"]="preview";preview["reasonCodes"]=new[]{"MAPPING_UNKNOWN"};
    var previewPrepare=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=preview,["payload"]=new Dictionary<string,object>{["x"]=3},["now"]=at});
    want("a preview frame cannot prepare a dispatch",false,previewPrepare);
    var outsidePoint=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["action"]="click",["args"]=new Dictionary<string,object>{["x"]=900,["y"]=40},["framePoint"]=new Dictionary<string,object>{["x"]=900,["y"]=20}},["now"]=at,["ttlMs"]=5000});
    want("prepare with a landing point",true,outsidePoint);
    string outsideTicket=R.Str(R.Member(outsidePoint,"ticket"));
    bool executedOutside=false;
    var outsideCommit=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=outsideTicket,["session"]="s1",["now"]=at+10},payload=>{executedOutside=true;return payload;});
    want("a point outside the attachment is refused",false,outsideCommit);
    if(R.Str(R.Member(outsideCommit,"code"))!="POINT_OUTSIDE"){bad++;Console.Error.WriteLine("an out-of-frame landing point must be named POINT_OUTSIDE, got "+R.Str(R.Member(outsideCommit,"code")));}
    if(executedOutside){bad++;Console.Error.WriteLine("a refused landing point must not reach the executor");}
    var afterOutside=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=outsideTicket,["session"]="s1",["now"]=at+20},payload=>payload);
    want("and its ticket is spent by the refusal",false,afterOutside);
    if(R.Str(R.Member(afterOutside,"code"))!="TICKET_UNKNOWN"){bad++;Console.Error.WriteLine("a refused commit must consume the ticket, got "+R.Str(R.Member(afterOutside,"code")));}
    var insidePoint=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["action"]="click",["args"]=new Dictionary<string,object>{["x"]=110,["y"]=70},["framePoint"]=new Dictionary<string,object>{["x"]=10,["y"]=20}},["now"]=at,["ttlMs"]=5000});
    bool executedInside=false;
    var insideCommit=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=R.Str(R.Member(insidePoint,"ticket")),["session"]="s1",["now"]=at+10},payload=>{executedInside=true;return payload;});
    want("a point inside the attachment executes",true,insideCommit);
    if(!executedInside){bad++;Console.Error.WriteLine("an in-frame landing point must reach the executor");}
    if(R.Str(R.Member(insideCommit,"delivery"))!="executed"){bad++;Console.Error.WriteLine("a successful frame commit must report delivery=executed");}
    var dragOk=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["action"]="drag",["args"]=new Dictionary<string,object>{["fromX"]=110,["fromY"]=70,["toX"]=310,["toY"]=170},["framePoints"]=new[]{new Dictionary<string,object>{["x"]=10,["y"]=20},new Dictionary<string,object>{["x"]=210,["y"]=120}}},["now"]=at,["ttlMs"]=5000});
    bool executedDrag=false;
    var dragCommit=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=R.Str(R.Member(dragOk,"ticket")),["session"]="s1",["now"]=at+10},payload=>{executedDrag=true;return payload;});
    want("a drag with both endpoints inside executes",true,dragCommit);
    if(!executedDrag){bad++;Console.Error.WriteLine("a drag whose two points are inside must reach the executor");}
    var dragBad=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["action"]="drag",["args"]=new Dictionary<string,object>{["fromX"]=110,["fromY"]=70,["toX"]=999,["toY"]=170},["framePoints"]=new[]{new Dictionary<string,object>{["x"]=10,["y"]=20},new Dictionary<string,object>{["x"]=900,["y"]=120}}},["now"]=at,["ttlMs"]=5000});
    bool executedBad=false;
    var dragBadCommit=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=R.Str(R.Member(dragBad,"ticket")),["session"]="s1",["now"]=at+10},payload=>{executedBad=true;return payload;});
    want("the second endpoint outside is refused",false,dragBadCommit);
    if(executedBad){bad++;Console.Error.WriteLine("a drag with an outside endpoint must not reach the executor");}
    if(R.Str(R.Member(dragBadCommit,"code"))!="POINT_OUTSIDE"){bad++;Console.Error.WriteLine("an outside drag endpoint must be POINT_OUTSIDE, got "+R.Str(R.Member(dragBadCommit,"code")));}
    var broken=new Dictionary<string,object>(descriptor);broken["provider"]="printwindow";
    var brokenPrepare=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=broken,["payload"]=new Dictionary<string,object>{["x"]=4},["now"]=at});
    want("an invalid descriptor cannot prepare",false,brokenPrepare);
    var throwing=FrameTransactions.Prepare(new Dictionary<string,object>{["session"]="s1",["descriptor"]=descriptor,["payload"]=new Dictionary<string,object>{["x"]=5},["now"]=at,["ttlMs"]=5000});
    var unknown=FrameTransactions.Commit(new Dictionary<string,object>{["ticket"]=R.Str(R.Member(throwing,"ticket")),["session"]="s1",["now"]=at+10},payload=>{throw new InvalidOperationException("the worker stopped answering");});
    want("an execute that throws is not a success",false,unknown);
    if(R.Str(R.Member(unknown,"delivery"))!="unknown"){bad++;Console.Error.WriteLine("a thrown execute must report delivery=unknown");}
    Console.WriteLine(R.Serialize(new object[]{"frameTransactionCases",22,"failed",bad}));return bad==0?0:10;
   }
   if(args.Length>0&&args[0]=="--test-frame-validator"){
    int bad=0;long at=1000;Func<object,string,bool> want=(descriptor,expect)=>{var got=FrameValidator.Validate(descriptor,at);string code=R.Str(R.Member(got,"code"));if(code!=expect){bad++;Console.Error.WriteLine("validator case failed: expected "+expect+" got "+code);}return code==expect;};
    var good=new Dictionary<string,object>{["schema"]="dsh.frame/v2",["observationId"]="o",["ownerSession"]="s",["hostBootId"]="b",["producerGeneration"]="p",["provider"]="wgc",["source"]="window",["target"]=new Dictionary<string,object>{["hwnd"]="66052"},["sourceRectPx"]=new Dictionary<string,object>{["x"]=0,["y"]=0,["width"]=800,["height"]=600},["rasterSizePx"]=new Dictionary<string,object>{["width"]=800,["height"]=600},["encodedSizePx"]=new Dictionary<string,object>{["width"]=800,["height"]=600},["attachedSizePx"]=new Dictionary<string,object>{["width"]=400,["height"]=300},["imageToDesktop"]=new[]{1.0,0,100,0,1,50},["actionability"]="actionable",["reasonCodes"]=new string[0],["expiresAt"]=5000.0};
    want(good,"OK");
    var preview=new Dictionary<string,object>(good);preview["attachedSizePx"]=null;preview["actionability"]="preview";preview["reasonCodes"]=new[]{"MAPPING_UNKNOWN"};want(preview,"OK");
    var previewNoReason=new Dictionary<string,object>(preview);previewNoReason["reasonCodes"]=new string[0];want(previewNoReason,"ACTIONABILITY_REQUIRED");
    var noMapping=new Dictionary<string,object>(good);noMapping["attachedSizePx"]=null;want(noMapping,"MAPPING_UNKNOWN");
    var badProvider=new Dictionary<string,object>(good);badProvider["provider"]="printwindow";want(badProvider,"PROVIDER_INVALID");
    var badSource=new Dictionary<string,object>(good);badSource["source"]="monitor";want(badSource,"SOURCE_INVALID");
    var noHwnd=new Dictionary<string,object>(good);noHwnd["target"]=new Dictionary<string,object>();want(noHwnd,"IDENTITY_REQUIRED");
    var singular=new Dictionary<string,object>(good);singular["imageToDesktop"]=new[]{1.0,0,0,1,0,0};want(singular,"TRANSFORM_INVALID");
    var zeroRaster=new Dictionary<string,object>(good);zeroRaster["rasterSizePx"]=new Dictionary<string,object>{{"width",0},{"height",600}};want(zeroRaster,"GEOMETRY_INVALID");
    var expired=new Dictionary<string,object>(good);expired["expiresAt"]=500.0;want(expired,"EXPIRED");
    string code1=R.Str(R.Member(FrameValidator.CheckLanding(good,10,10),"code"));
    string code2=R.Str(R.Member(FrameValidator.CheckLanding(good,399,299),"code"));
    string code3=R.Str(R.Member(FrameValidator.CheckLanding(good,400,10),"code"));
    if(code1!="OK"||code2!="OK"||code3!="POINT_OUTSIDE"){bad++;Console.Error.WriteLine("landing cases failed: "+code1+","+code2+","+code3);}
    Console.WriteLine(R.Serialize(new object[]{"validatorCases",13,"failed",bad}));return bad==0?0:10;
   }
   if(args.Length>0&&args[0]=="--test-pump-envelope"){int bad=0;Func<string,string,bool,bool> want=(line,expect,answered)=>{string cmd;object id;bool got=CommandPump.TryAnswerHere(line,out cmd,out id);bool ok=got==answered&&(!answered||cmd==expect)&&(!answered||id!=null);if(!ok){bad++;Console.Error.WriteLine("envelope case failed: "+line+" -> "+got+" "+cmd);}return ok;};
    want("{\"id\":1,\"cmd\":\"health\"}","health",true);
    want("{\"id\":2,\"cmd\":\"ping\"}","ping",true);
    want("{\"id\":3,\"cmd\":\"stop\"}","stop",true);
    want("{\"id\":4,\"cmd\":\"type\",\"args\":{\"text\":\"stop\"}}","",false);
    want("{\"id\":5,\"cmd\":\"uitree\",\"args\":{\"note\":\"health\"}}","",false);
    want("{\"cmd\":\"health\"}","",false);
    want("{\"id\":6}","",false);
    want("not json at all","",false);
    want("{\"id\":7,\"cmd\":\"health\",\"args\":{\"note\":\"stop\"}}","health",true);
    Console.WriteLine(R.Serialize(new object[]{"envelopeCases",9,"failed",bad}));return bad==0?0:10;
   }
   if(args.Length>0&&args[0]=="--inspect-windows")return InspectWindows(args.Skip(1).ToArray());
   // Explicit references retain the same WinForms, Drawing and managed UIA implementations.
   GC.KeepAlive(typeof(System.Windows.Forms.Clipboard));GC.KeepAlive(typeof(System.Drawing.Bitmap));GC.KeepAlive(typeof(System.Windows.Automation.AutomationElement));GC.KeepAlive(typeof(System.Windows.Automation.TextPattern));GC.KeepAlive(typeof(System.Windows.Rect));
   if(args.Length>0&&args[0]=="--release-input")return ReleaseInput(args.Skip(1).ToArray());
// 鏂规 P1-4 鐨?R6锛氳鑹插湪鎻℃墜涔嬪墠瀹氫笅鏉ワ紝瑙傚療鑰呭彧鎺ュ彈鍙鍛戒护銆?
for(int roleIndex=0;roleIndex<args.Length-1;roleIndex+=1){if(args[roleIndex]=="--role"){RolePolicy.SetRole(args[roleIndex+1]);}}
   var s=new Scope();Register(s);
   var originalRefAction=s.Find("Do-UiActByRef");
   s.Functions["Do-UiActByRef"]=new Fn(s,(scope,arguments)=>R.Str(R.Member(arguments.At(0),"commitTicket"))!=""?WriterTransactions.Commit(arguments.At(0),payload=>R.Call(scope,"Do-UiAct",new Args(new[]{payload}))):originalRefAction.Run(arguments,scope));
   string hash=BuildHash();
   var info=R.Map(new object[]{"dpi",s.Get("dpiMode"),"dpiActual",s.Get("dpiActual"),"screens",R.Array(R.Call(s,"Get-ScreenList",new Args(new object[0]))),"virtual",R.Call(s,"Get-VirtualBounds",new Args(new object[0])),"pid",Process.GetCurrentProcess().Id,"version","native-dotnet-framework/2.91.1","backend","native","generation",s.Get("BootGen"),"protocol",ProtocolWriter.ProtocolVersion,"role",RolePolicy.Role,"readOnly",R.Array(RolePolicy.ReadOnly),"frameProtocol",s.Get("FrameProtocol"),"build",hash,"releaseBuild",hash,"capabilities",AnnouncedCapabilities(),"concurrency",ConcurrencyProfile(),"actions",R.Array(s.Get("STEP_ACTIONS")),"uiaActions",R.Array(s.Get("UIA_STEP_ACTIONS")),"cancelFile",s.Get("CancelFile"),"pacing",R.Call(s,"Get-PacingConfig",new Args(new object[0]))});
   ProtocolWriter.SetGeneration(R.Str(s.Get("BootGen")));
    // 鏂规 P1-3 绗?1 姝ワ細ready / event / result / error 閮戒粠鍚屼竴涓啓鍏ヨ€呭嚭鍘伙紝涓€琛屼竴娆°€?
      FrameRuntime.Scope=s;ProtocolWriter.WriteReady(info);
      // C5（方案 §3/§8.1）：读槽可配置（workerMaxConcurrentReads，默认 2，上限 2）。=1 时走与 C3/C4 交付
      // 完全相同的老路径（一个执行线程、无跨线程帧登记）；=2 时读请求跑在**惰性创建**的 lane 线程上，
      // 帧登记/发布这些只属于协调线程的调用由 CoordinatorLane 交回协调线程执行。
      var loop=new LoopState();
      var completions=new BlockingCollection<RequestContext>(CompletionCapacity);
      var acceptedReady=new ManualResetEventSlim(false);
      var completedReady=new ManualResetEventSlim(false);
      CommandPump pump=null;
      bool parallel=ReadSlotLimit>1;
      var inboundSingle=new BlockingCollection<RequestContext>(InboundCapacity);
      var dispatchQueue=new BlockingCollection<RequestContext>(1);
      var inboundParallel=new InboundQueue(InboundCapacity);
      LaneHub hub=null;
      if(parallel){
       hub=new LaneHub{S=s,Lanes=new BlockingCollection<RequestContext>(ReadSlotLimit),Completions=completions,CompletedReady=completedReady,Loop=loop};
       CoordinatorLane.Start();
       CoordinatorLane.ArmSharedState(s);
      }
      pump=new CommandPump(()=>Console.ReadLine(),line=>AnswerControl(pump,line),RolePolicy.IsObserver,
        AdmitRequest,
        ctx=>{if(!RequestRegistry.TryRegister(ctx))return false;
              if(parallel){if(!inboundParallel.TryEnqueue(ctx)){RequestRegistry.Complete(ctx.Id);return false;}}
              else{if(!inboundSingle.TryAdd(ctx)){RequestRegistry.Complete(ctx.Id);return false;}}
              acceptedReady.Set();return true;},
        ()=>{loop.Eof=true;},
        ()=>loop.InFlight>0||(parallel?inboundParallel.Count:inboundSingle.Count)>0);
      pump.Start();
      if(!parallel){var executor=new Thread(()=>ExecutorLoop(s,dispatchQueue,completions,completedReady,loop));executor.IsBackground=true;executor.Name="dsh-executor";executor.Start();}
      try{
       if(parallel)RunCoordinatorParallel(s,loop,inboundParallel,hub,completions,acceptedReady,completedReady);
       else RunCoordinatorSingle(loop,inboundSingle,dispatchQueue,completions,acceptedReady,completedReady);
      }
      finally{try{R.Call(s,"Release-HeldInput",new Args(new object[0]));}catch(Exception e){Console.Error.WriteLine(e.Message);}}
      return 0;
  }catch(Exception e){Console.Error.WriteLine(e);return 1;}
 }
  /// <summary>
  /// 协调循环的共享状态：EOF/关闭标志 + 已派发未完成的槽数。方案 §4.1/§4.4。
  /// </summary>
  /// <summary>
  /// 协调循环的共享状态：EOF/关闭标志、已派发未完成数、在飞读槽数，以及读请求的路径占用表。
  /// 方案 §4.1/§4.4 + §3（两个惰性读槽）。
  /// </summary>
  sealed class LoopState {
    public volatile bool Eof;
    public volatile bool Shutdown;
    int inFlight;
    int activeReads;
    public readonly HashSet<string> Paths=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    public int InFlight{get{return Volatile.Read(ref inFlight);}}
    public int ActiveReads{get{return Volatile.Read(ref activeReads);}}
    public void Enter(){Interlocked.Increment(ref inFlight);}
    public void Leave(){Interlocked.Decrement(ref inFlight);}
    public void ReadStarted(){Interlocked.Increment(ref activeReads);}
    public void ReadFinished(){Interlocked.Decrement(ref activeReads);}
  }
  /// <summary>
  /// 读槽上限（方案 §3 第 1 条）：`workerMaxConcurrentReads`（也认 `DSH_WORKER_MAX_CONCURRENT_READS`），
  /// 默认 2，夹在 1..2。=1 是唯一的回退开关：那一刻 worker 的行为与 C3/C4 交付逐字相同。
  /// </summary>
  static readonly int ReadSlotLimit=ResolveReadSlots();
  static int ResolveReadSlots(){
   string raw=Environment.GetEnvironmentVariable("workerMaxConcurrentReads");
   if(String.IsNullOrEmpty(raw))raw=Environment.GetEnvironmentVariable("DSH_WORKER_MAX_CONCURRENT_READS");
   int value;
   if(!String.IsNullOrEmpty(raw)&&Int32.TryParse(raw,NumberStyles.Integer,CultureInfo.InvariantCulture,out value)&&value>0)return Math.Min(2,Math.Max(1,value));
   return 2;
  }
  /// <summary>入站队列容量，与旧 CommandPump 的 BlockingCollection(32) 一致。</summary>
  const int InboundCapacity=32;
  /// <summary>完成通知自己的容量：最多对应活动槽数，绝不与满载的入站队列争容量。</summary>
  const int CompletionCapacity=8;
  /// <summary>worker 侧并发边界（方案 §8.2 第 7 条）：请求不得自带"我很安全"的并发声明。</summary>
  static readonly string[] ForbiddenConcurrencyKeys={"parallel","concurrent","concurrency","capture_parallel","captureparallel","maxconcurrent","maxconcurrentreads","lanes","maxactive","maxactiverequests"};

  /// <summary>
  /// 受理事件与完成事件都进这个循环（方案 §4.4）。派发之后不 Wait/Join：槽位由 <see cref="LoopState"/>
  /// 计数，完成后由执行线程投递完成事件。100 ms 的等待只是活性兜底，不是轮询式忙等。
  /// </summary>
  static void RunCoordinatorSingle(LoopState loop,BlockingCollection<RequestContext> inbound,BlockingCollection<RequestContext> dispatchQueue,BlockingCollection<RequestContext> completions,ManualResetEventSlim acceptedReady,ManualResetEventSlim completedReady){
   while(true){
    RequestContext done;
    while(completions.TryTake(out done)){ /* 完成事件：槽位已在执行线程里释放，这里只排空 */ }
    if(ProtocolWriter.OutputBroken)loop.Shutdown=true;
    if(loop.Shutdown&&loop.InFlight==0)return;
    if(loop.Eof&&loop.InFlight==0&&inbound.Count==0)return;
    bool queuedSome=false;
    while(loop.InFlight<1){
     RequestContext next;
     if(!inbound.TryTake(out next))break;
     queuedSome=true;
     DispatchAccepted(loop,dispatchQueue,next);
    }
    if(queuedSome)continue;
    WaitHandle.WaitAny(new WaitHandle[]{acceptedReady.WaitHandle,completedReady.WaitHandle},100);
    acceptedReady.Reset();completedReady.Reset();
   }
  }

  /// <summary>
  /// 把一个已受理请求放进执行槽；已经取消或正在关闭的直接给终态，不碰桌面（方案 §5.9：队列中的请求
  /// 也要能被取消）。这与旧实现"Begin() 在关闭后立刻抛 [CANCELED]"是同一个结果。
  /// </summary>
  static void DispatchAccepted(LoopState loop,BlockingCollection<RequestContext> dispatchQueue,RequestContext ctx){
   if(RequestCancellation.Closed||ctx.IsCancellationRequested){
    string why=ctx.CancelReason;
    ctx.TryBeginDispatch();
    string message=RequestCancellation.Closed?"[CANCELED] owner pipe closed":"[CANCELED] request cancelled before dispatch"+(why.Length==0?"":" ("+why+")");
    ProtocolWriter.WriteError(ctx,message,true);
    ctx.MarkTerminal();RequestRegistry.Complete(ctx.Id);
    return;
   }
   loop.Enter();
   dispatchQueue.Add(ctx);
  }

  /// <summary>执行线程：从派发队列取一条、跑完、投递完成事件。单线程就是 C1 的"单槽"。</summary>
  static void ExecutorLoop(Scope s,BlockingCollection<RequestContext> dispatchQueue,BlockingCollection<RequestContext> completions,ManualResetEventSlim completedReady,LoopState loop){
   foreach(RequestContext ctx in dispatchQueue.GetConsumingEnumerable()){
    try{ExecuteOne(s,ctx,loop,false);}
    catch(Exception e){ProtocolWriter.WriteError(ctx,"[WORKER_EXECUTOR] "+e.Message,false);}
    finally{ctx.MarkTerminal();RequestRegistry.Complete(ctx.Id);loop.Leave();completions.TryAdd(ctx);completedReady.Set();}
   }
  }

  /// <summary>
  /// 一条请求的完整执行：原 while 循环体原样搬进来，只把"全局当前请求"换成这条请求自己的上下文。
  /// 旧同步 handler 用线程绑定适配器拿到同一条请求（try/finally 清除），新并行路径必须显式传 ctx。
  /// </summary>
  /// <summary>
  /// 一条请求的执行（C5 把 C1 的 ExecuteOne 拆成两半）：handler（含采集）在**执行线程**上跑；
  /// 回执加工、完成事件、帧登记（FrameRuntime.Enrich）与终态写在 lane 模式下落回**协调线程**执行。
  /// 单槽时 onLane=false，整条路径与 C3/C4 交付逐字相同。
  /// </summary>
  static void ExecuteOne(Scope s,RequestContext ctx,LoopState loop,bool onLane){
   string cmd=ctx.Cmd;
   object args=ctx.Args;
   object result=null;
   Exception failure=null;
   bool commandEvents=false;
   long captureStartedAt=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
   if(onLane)LaneTrace("lane-start",ctx);
   try{
    RequestCancellation.ThrowIfClosed();
    ProtocolWriter.Begin(ctx);
    RequestCancellation.Begin(ctx);
    if(!onLane)RequestContext.SetExecuting(ctx);
    RequestCancellation.ClearStaleMarker(ctx);
    RequestCancellation.ThrowIfCancelled();
    TextRequest.Configure(args);ImageFiles.Configure(args);
    if(!RolePolicy.Allowed(cmd))throw new InvalidOperationException("ROLE_FORBIDDEN: this worker is running as "+RolePolicy.Role+" and does not accept '"+cmd+"'");
    commandEvents=ProtocolWriter.SingleWrite(cmd,args) || (cmd!="batch" && ctx.Events);
    if(commandEvents)ProtocolWriter.Step(ctx,"dispatch",1,0,1);
    result=DispatchCommand(s,cmd,args);
    // 编码回执属于**编码它的那个线程**（ImageFiles.LastResult 是 [ThreadStatic]），所以在执行线程上取。
    if(cmd=="screenshot" && result is IDictionary){var image=(IDictionary)result;image["nativeEncoding"]=ImageFiles.EncodingReceipt(ImageFiles.LastResult);}
   }catch(Exception e){failure=e;}
   Action finish=()=>{
    try{
     if(failure==null){
      // 取消若在尾部才到（帧已登记、回执未写），仍然按取消回答——不再发布这条回执。
      try{RequestCancellation.ThrowIfCancelled();}
      catch(Exception late){failure=late;}
     }
     if(failure!=null){
      ProtocolWriter.WriteError(ctx,failure.Message,failure.Message.StartsWith("[CANCELED]",StringComparison.Ordinal));
      if(Environment.GetEnvironmentVariable("DSH_NATIVE_DEBUG")=="1")Console.Error.WriteLine(failure);
     }else{
      // 保留原有回执加工：窗口列表补 minimized/visible。
      if(cmd=="windows")foreach(var row in R.Array(R.Member(result,"windows"))){var map=row as IDictionary;if(map!=null){var hwnd=new IntPtr(Convert.ToInt64(R.Member(row,"hwnd")));map["minimized"]=DshNative.IsIconic(hwnd);map["visible"]=DshNative.IsWindowVisible(hwnd);}}
      if(commandEvents)ProtocolWriter.Step(ctx,"complete",1,1,1);
      FrameRuntime.Enrich(result,args,captureStartedAt,cmd);
      ProtocolWriter.WriteResult(ctx,result);
      if(cmd=="shutdown")loop.Shutdown=true;
     }
    }finally{
     // 这两条都要碰 Root Scope / 标记文件，所以和回执一起留在协调线程上（单槽时同一个线程，顺序不变）。
     R.Call(s,"Clear-CancelRequest",new Args(new object[0]));
     R.Call(s,"Clear-Deadline",new Args(new object[0]));
    }
   };
   try{
    if(onLane)CoordinatorLane.Finish(ctx,finish);else finish();
   }finally{
    if(!onLane)RequestContext.SetExecuting(null);
    RequestCancellation.End();
    if(onLane)LaneTrace("lane-end",ctx);
   }
  }

  /// <summary>
  /// 命令分发（原 while 里的 if/else 链，提取成可读函数；222 个迁移函数不动）。返回 handler 的结果，
  /// 抛出的异常由 <see cref="ExecuteOne"/> 统一转成一条 error 终态。
  /// </summary>
  static object DispatchCommand(Scope s,string cmd,object args){
   object result;
   if(cmd=="uitext"){result=TextCommand.Run(s,args);}
   else if(cmd=="writerprepare"){result=WriterTransactions.Prepare(args);}
   else if(cmd=="writerabort"){result=WriterTransactions.Abort(args);}
   else if(cmd=="uiact" && R.Str(R.Member(args,"commitTicket"))!=""){result=WriterTransactions.Commit(args,payload=>R.Call(s,R.Index(s.Get("handler"),"uiact"),new Args(new[]{payload})));}
   else if(cmd=="dxgigrab"){result=DxgiCapture.Run(s,args);}
   else if(cmd=="writerresolve"){result=WriterCommand.Run(args);}
   else if(cmd.StartsWith("wgc",StringComparison.Ordinal)){result=WgcCommand.Run(cmd,args);}
   else if(cmd=="procident"){result=ProcessIdentityCommand.Run(args);}
   else if(cmd=="uiadry"){result=UiaDryCommand.Run(args);}
   else if(cmd=="uiastate"){result=UiaStateCommand.Run(args);}
   else if(cmd=="writerframeprepare"){result=FrameTransactions.Prepare(args);}
   else if(cmd=="writerframeabort"){result=FrameTransactions.Abort(args);}
   else if(cmd=="writerframecommit"){result=FrameTransactions.Commit(args,FrameRuntime.Execute);}
   else{var handler=R.Index(s.Get("handler"),cmd);if(handler==null)throw new InvalidOperationException("unknown command '"+cmd+"'");result=R.Call(s,handler,new Args(new[]{args}));}
   return result;
  }

  /// <summary>
  /// 控制行（health/ping/stop/cancel）在读线程上就地作答：绕过执行槽，但仍走同一个协议写入器，
  /// 所以并发的普通终态不会与控制回执拼在一行里（方案 §5.8）。health 在宿主角色仍走执行槽。
  /// </summary>
  static void AnswerControl(CommandPump pump,string line){
   object rawId=0;
   try{
    object req=R.Parse(line);
    rawId=R.Member(req,"id");
    long key=RequestIdOf(rawId);
    string cmd=R.Str(R.Member(req,"cmd"));
    if(cmd=="cancel"){
     if(pump!=null && !pump.TryClaimControlId(key)){
      ProtocolWriter.WriteInline(rawId,R.Map(new object[]{"ok",true,"applied",false,"code","DUPLICATE_CONTROL","note","this control id was already answered inside the control window"}));
      return;
     }
     object cargs=R.Member(req,"args");
     long target=RequestIdOf(R.Member(cargs,"targetId"));
     string generation=R.Str(R.Member(cargs,"generation"));
     string code;
     bool applied=RequestCancellation.CancelById(target,generation,out code);
     ProtocolWriter.WriteInline(rawId,R.Map(new object[]{"ok",true,"applied",applied,"targetId",target,"generation",generation,"code",code,"note",applied?"the target request was asked to stop at its next step boundary":"no side effect: nothing was cancelled"}));
     return;
    }
    if(cmd=="stop")RequestCancellation.Cancel();
    ProtocolWriter.WriteInline(rawId,R.Map(new object[]{"ok",true,"interactive",true,"busy",pump!=null&&pump.Busy,"note","control pump alive; executor health is separate"}));
   }catch(Exception e){
    ProtocolWriter.WriteInline(rawId,R.Map(new object[]{"ok",false,"code","CONTROL_INVALID","error",e.Message}));
   }
  }

  static long RequestIdOf(object value){
   if(value==null)return 0;
   long parsed;
   string text=Convert.ToString(value,CultureInfo.InvariantCulture);
   return long.TryParse(text,NumberStyles.Integer,CultureInfo.InvariantCulture,out parsed)?parsed:0;
  }
  /* ════════════════════ C5：两槽调度、并发边界、能力宣布 ════════════════════ */

  static readonly bool LaneTraceEnabled=Environment.GetEnvironmentVariable("DSH_WORKER_TRACE")=="1";
  /// <summary>
  /// 阶段标记（方案 §十末段）：provider 用字符串字面量直接调用
  /// `Program.Trace("copy-begin", RequestContext.Current)` 之类的四个标记，证明 A.encode 与
  /// B.copy/encode 的区间真的重叠。输出格式与既有 `[c5]` 行逐字一致（`[c5] what request=… class=…
  /// thread=… at=…`），所以既有日志的解析面不变；默认零输出，判断在第一行，不做任何字符串拼接。
  /// </summary>
  internal static void Trace(string what,RequestContext ctx){
   if(!LaneTraceEnabled)return;
   Console.Error.WriteLine("[c5] "+what+" request="+(ctx!=null?ctx.Id:0)+" class="+(ctx!=null?(ctx.ParallelClass??""):"")+" thread="+Thread.CurrentThread.ManagedThreadId+" at="+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
  }
  /// <summary>既有调用点（lane-start/lane-end/lane-dispatch）的薄转发，语义与 <see cref="Trace"/> 相同。</summary>
  static void LaneTrace(string what,RequestContext ctx){Trace(what,ctx);}

  /// <summary>ready 里宣布的能力（§8.1）：原有条目一条不动，只在末尾追加本次真的能兑现的两条。</summary>
  static string[] AnnouncedCapabilities(){
   var list=new List<string>(Capabilities);
   if(ReadSlotLimit>1)list.Add("request.concurrent-read.v1");
   list.Add("request.cancel.v1");
   return list.ToArray();
  }

  /// <summary>
  /// `concurrency` 对象只允许三个键（`profile`/`maxActiveRequests`/`parallelCommands`）：JS 侧对未知键
  /// 整条协商作废，所以这里不加任何"有用但没约定"的字段。
  /// </summary>
  static object ConcurrencyProfile(){
   return R.Map(new object[]{
     "profile",ReadSlotLimit>1?"dual":"single",
     "maxActiveRequests",ReadSlotLimit,
     "parallelCommands",ReadSlotLimit>1?new[]{"screenshot","wgcgrab","wgcfresh","dxgigrab"}:new string[0],
   });
  }

  /// <summary>
  /// 采集结果的文件提交（方案 §五.4）：WGC/DXGI 各自在请求私有的临时文件里编码，交付时把"提交成目标
  /// 文件 + 取回执字段"这一段交回协调线程（`FrameRuntime` 的表只在这个线程上写）。单槽模式下
  /// `CoordinatorLane.Publish` 就是原地直跑，行为与以前逐字相同；双槽模式才真的换线程。
  /// 取消闸门不在这里重写：`Publish` 自己先 `RefuseIfCancelled`，让迟到结果既不落盘也不登记帧。
  /// </summary>
  internal static void PublishCaptureOutput(Action publish){
   if(publish==null)return;
   CoordinatorLane.Publish(()=>{publish();return null;});
  }

  /// <summary>
  /// worker 自己的并发边界（§8.2 第 7 条）：先拒"自带并发声明"的请求，再由 worker 自己分类——
  /// 不信 JS 传的任何 mode。分类与 bridge 的判据同构：只有"独立窗口 + 明确 hwnd + 无显式落盘 +
  /// 非 related 多帧 + 非整屏 + 非交付物"的 screenshot 才算 capture-read。
  /// 采集 provider（wgcgrab/wgcfresh/dxgigrab）见 <see cref="ClassifyRequest"/>：它们按会话/显示输出
  /// 分类，不套 screenshot 的 hwnd 限制。
  /// </summary>
  static string AdmitRequest(RequestContext ctx){
   string forbidden=UnknownConcurrencyKey(ctx.Args);
   if(forbidden.Length!=0)return "CONCURRENCY_UNKNOWN_PARAMETER|the request carries '"+forbidden+"', which this worker does not accept: concurrency is decided by the announced profile, not by a request that declares itself safe";
   ctx.ParallelClass=ClassifyRequest(ctx.Cmd,ctx.Args);
   ctx.PathKey=PathKeyOf(ctx.Args);
   // RequestSeq 只是进程内计数（没有任何读者），改成在受理这条单线程上递增，避免两条 lane 同时写 Root。
   Scope root=FrameRuntime.Scope;
   if(root!=null)root.Set("RequestSeq",Convert.ToInt32(root.Get("RequestSeq"))+1);
   return "";
  }

  static string UnknownConcurrencyKey(object args){
   var map=args as IDictionary;
   if(map==null)return "";
   foreach(DictionaryEntry pair in map){
     string key=R.Str(pair.Key);
     for(int i=0;i<ForbiddenConcurrencyKeys.Length;i++)if(String.Equals(key,ForbiddenConcurrencyKeys[i],StringComparison.OrdinalIgnoreCase))return key;
   }
   return "";
  }

  /// <summary>
  /// 三处白名单的最后一道（方案 §四.3）：公开的写图命令是 `screenshot`/`wgcgrab`/`wgcfresh`/`dxgigrab`，
  /// 但"能写图"不等于"能并行"——显式落盘、交付物、related 多帧、maxCaptures 仍然要整条通道。
  /// 判据与 bridge 的 `#classifyDispatch` 同构；参数合法性仍由各 handler 自己检查，这里不复制一份。
  /// </summary>
  static string ClassifyRequest(string cmd,object args){
   if(ReadSlotLimit<2)return "exclusive";
   if(cmd!="screenshot"&&cmd!="wgcgrab"&&cmd!="wgcfresh"&&cmd!="dxgigrab")return "exclusive";
   var map=args as IDictionary;
   if(map==null)return "exclusive";
   // wgcfresh 只消费帧池、维护 pending，是纯探测：它不落盘，也不接受下面这些独占参数。
   if(cmd=="wgcfresh")return "capture-read";
   if(map.Contains("save_path")||map.Contains("savePath"))return "exclusive";
   if(R.Bool(R.Member(args,"deliverable")))return "exclusive";
   if(String.Equals(R.Str(R.Member(args,"captures")),"related",StringComparison.OrdinalIgnoreCase))return "exclusive";
   object many=R.Member(args,"maxCaptures");
   if(many!=null){long count;if(Int64.TryParse(Convert.ToString(many,CultureInfo.InvariantCulture),NumberStyles.Integer,CultureInfo.InvariantCulture,out count)&&count>0)return "exclusive";}
   // WGC/DXGI 采集的是会话或显示输出，没有"必须给窗口句柄"这一条；不要把 screenshot 的限制套过去。
   if(cmd=="wgcgrab"||cmd=="dxgigrab")return "capture-read";
   if(String.Equals(R.Str(R.Member(args,"display")),"all",StringComparison.OrdinalIgnoreCase))return "exclusive";
   return RequestHwnd(args)>0?"capture-read":"exclusive";
  }

  static long RequestHwnd(object args){
   object raw=R.Member(args,"window");
   if(raw==null)raw=R.Member(args,"hwnd");
   if(raw==null)return 0;
   long value;
   return Int64.TryParse(Convert.ToString(raw,CultureInfo.InvariantCulture),NumberStyles.Integer,CultureInfo.InvariantCulture,out value)&&value>0?value:0;
  }

  /// <summary>同一条规范化路径不能被两条并发读同时写（§8.2 第 6 条）。</summary>
  static string PathKeyOf(object args){
   object raw=R.Member(args,"save_path");
   if(raw==null)raw=R.Member(args,"savePath");
   if(raw==null)raw=R.Member(args,"path");
   string path=R.Str(raw);
   if(path==null||path.Trim()=="")return "";
   string full;
   try{full=Path.GetFullPath(path);}catch(Exception){full=path;}
   return Environment.OSVersion.Platform==PlatformID.Win32NT?full.ToLowerInvariant():full;
  }

  static bool PathBusy(LoopState loop,RequestContext ctx){
   if(ctx.PathKey==null||ctx.PathKey.Length==0)return false;
   lock(loop.Paths)return loop.Paths.Contains(ctx.PathKey);
  }
  static void ClaimPath(LoopState loop,RequestContext ctx){
   if(ctx.PathKey==null||ctx.PathKey.Length==0)return;
   lock(loop.Paths)loop.Paths.Add(ctx.PathKey);
  }
  static void ReleasePath(LoopState loop,RequestContext ctx){
   if(ctx==null||ctx.PathKey==null||ctx.PathKey.Length==0)return;
   lock(loop.Paths)loop.Paths.Remove(ctx.PathKey);
  }

  /// <summary>
  /// 双槽协调循环（C5）。队首优先：写请求要整条通道（读在飞时一行都不派发），读请求最多占满
  /// <see cref="ReadSlotLimit"/> 个槽；后来的读不能绕过队首的写。lane 线程交上来的帧登记请求在每个
  /// 迭代先执行，所以"帧登记只被协调线程写"是结构保证，不是锁。
  /// </summary>
  static void RunCoordinatorParallel(Scope s,LoopState loop,InboundQueue inbound,LaneHub hub,BlockingCollection<RequestContext> completions,ManualResetEventSlim acceptedReady,ManualResetEventSlim completedReady){
   while(true){
    CoordinatorLane.Drain();
    RequestContext done;
    while(completions.TryTake(out done)){
     if(done.ParallelClass=="capture-read")loop.ReadFinished();
     ReleasePath(loop,done);
     loop.Leave();
    }
    if(ProtocolWriter.OutputBroken)loop.Shutdown=true;
    if(loop.Shutdown&&loop.InFlight==0)return;
    if(loop.Eof&&loop.InFlight==0&&inbound.Count==0)return;
    RequestContext head;
    if(inbound.TryPeek(out head)){
     if(RequestCancellation.Closed||head.IsCancellationRequested){inbound.TryDequeue(out head);SettleBeforeDispatch(head);continue;}
     if(head.ParallelClass=="capture-read"){
      if(loop.ActiveReads<ReadSlotLimit&&!PathBusy(loop,head)){inbound.TryDequeue(out head);StartRead(loop,hub,head);continue;}
     }else if(loop.ActiveReads==0&&loop.InFlight==0){
      inbound.TryDequeue(out head);RunExclusive(s,loop,head);continue;
     }
    }
    WaitHandle.WaitAny(new WaitHandle[]{acceptedReady.WaitHandle,completedReady.WaitHandle,CoordinatorLane.ReadyHandle},100);
    acceptedReady.Reset();completedReady.Reset();
   }
  }

  /// <summary>已取消/正在关闭的请求：不进任何执行槽，直接给终态（不碰桌面）。</summary>
  static void SettleBeforeDispatch(RequestContext ctx){
   string why=ctx.CancelReason;
   ctx.TryBeginDispatch();
   string message=RequestCancellation.Closed?"[CANCELED] owner pipe closed":"[CANCELED] request cancelled before dispatch"+(why.Length==0?"":" ("+why+")");
   ProtocolWriter.WriteError(ctx,message,true);
   ctx.MarkTerminal();RequestRegistry.Complete(ctx.Id);
  }

  static void StartRead(LoopState loop,LaneHub hub,RequestContext ctx){
   loop.Enter();loop.ReadStarted();ClaimPath(loop,ctx);
   LaneTrace("lane-dispatch",ctx);
   hub.Ensure();
   hub.Lanes.Add(ctx);   // 容量 = ReadSlotLimit，且只在 ActiveReads<limit 时进来，所以不会阻塞协调线程
  }

  /// <summary>独占请求：协调线程就地执行（于是它是唯一碰 FrameRuntime 表的线程）。</summary>
  static void RunExclusive(Scope s,LoopState loop,RequestContext ctx){
   loop.Enter();
   try{ExecuteOne(s,ctx,loop,false);}
   catch(Exception e){ProtocolWriter.WriteError(ctx,"[WORKER_EXECUTOR] "+e.Message,false);}
   finally{ctx.MarkTerminal();RequestRegistry.Complete(ctx.Id);loop.Leave();}
  }

  /// <summary>读槽池：线程**惰性创建**（第一个可并发请求到来才建），最多 ReadSlotLimit 个。</summary>
  sealed class LaneHub {
   public Scope S;
   public BlockingCollection<RequestContext> Lanes;
   public BlockingCollection<RequestContext> Completions;
   public ManualResetEventSlim CompletedReady;
   public LoopState Loop;
   readonly object Gate=new object();
   int threads;
   public void Ensure(){
    lock(Gate){
     int need=Math.Min(Loop.ActiveReads,ReadSlotLimit);
     while(threads<need){
      threads++;
      var thread=new Thread(LaneLoop);
      thread.IsBackground=true;thread.Name="dsh-lane-"+threads;
      thread.Start(this);
     }
    }
   }
   static void LaneLoop(object state){
    var hub=(LaneHub)state;
    foreach(RequestContext ctx in hub.Lanes.GetConsumingEnumerable()){
     try{ExecuteOne(hub.S,ctx,hub.Loop,true);}
     catch(Exception e){ProtocolWriter.WriteError(ctx,"[WORKER_LANE] "+e.Message,false);}
     finally{ctx.MarkTerminal();RequestRegistry.Complete(ctx.Id);hub.Completions.TryAdd(ctx);hub.CompletedReady.Set();}
    }
   }
  }

  /// <summary>可 Peek 的入站队列：队首优先需要"看一眼但不取走"。</summary>
  sealed class InboundQueue {
   readonly Queue<RequestContext> Items=new Queue<RequestContext>();
   readonly object Gate=new object();
   readonly int Capacity;
   public InboundQueue(int capacity){Capacity=Math.Max(1,capacity);}
   public bool TryEnqueue(RequestContext ctx){lock(Gate){if(Items.Count>=Capacity)return false;Items.Enqueue(ctx);return true;}}
   public bool TryPeek(out RequestContext ctx){lock(Gate){if(Items.Count==0){ctx=null;return false;}ctx=Items.Peek();return true;}}
   public bool TryDequeue(out RequestContext ctx){lock(Gate){if(Items.Count==0){ctx=null;return false;}ctx=Items.Dequeue();return true;}}
   public int Count{get{lock(Gate){return Items.Count;}}}
  }

  /// <summary>
  /// 协调线程车道（C5 §3）：lane 线程**不允许**碰 `FrameRuntime.Scope` / `FrameRegistry` / `FrameSeq` /
  /// `Snapshot` 表与 `CaptureWork` 的发布边界，所以这些调用被交回协调线程执行，lane 线程在原地等结果。
  /// 这不是通用 RPC：入口只有四个（Prepare / Publish / 五个共享帧函数 / 回执收尾），且协调循环每次
  /// 迭代先排空它，所以等待时间是一次方法调用，不是一个调度周期。
  /// </summary>
  sealed class CoordinatorLane {
   sealed class Item{public Func<object> Body;public object Result;public bool Done;public Exception Fault;}
   static readonly object Gate=new object();
   static readonly Queue<Item> Queue=new Queue<Item>();
   static Thread owner;
   static readonly ManualResetEventSlim ReadyFlag=new ManualResetEventSlim(false);
   static readonly bool Trace=LaneTraceEnabled;
   /// <summary>迁移来的 handler 只认这几个名字写共享状态（可达性见报告）。</summary>
   static readonly string[] SharedStateFunctions={"New-CaptureFrame","Set-FrameCompleted","Record-Capture","Get-WriteStampInfo","Complete-WriteStamp"};

   public static void Start(){owner=Thread.CurrentThread;}
   /// <summary>协调线程（lane 模式才 Start；单槽模式 owner 为 null，于是所有车道调用原地直跑）。</summary>
   public static bool OnCoordinator{get{return owner==null||Thread.CurrentThread==owner;}}
   public static WaitHandle ReadyHandle{get{return ReadyFlag.WaitHandle;}}

   /// <summary>协调线程专用：把交上来的调用按到达顺序执行完。</summary>
   public static void Drain(){
    while(true){
     Item item;
     lock(Gate){if(Queue.Count==0){ReadyFlag.Reset();return;}item=Queue.Dequeue();}
     try{item.Result=item.Body();}catch(Exception e){item.Fault=e;}
     lock(item){item.Done=true;Monitor.PulseAll(item);}
    }
   }

   /// <summary>在协调线程上执行；协调线程自己调用时直接跑（不排队、不换线程）。</summary>
   static object Run(RequestContext ctx,string label,Func<object> body){
    object value=null;
    if(OnCoordinator){value=Execute(ctx,label,body);return value;}
    var item=new Item{Body=()=>Execute(ctx,label,body)};
    if(Trace)Console.Error.WriteLine("[c5] frame-handoff fn="+label+" thread="+Thread.CurrentThread.ManagedThreadId+" coordinator=0 request="+(ctx!=null?ctx.Id:0));
    lock(Gate){Queue.Enqueue(item);ReadyFlag.Set();}
    // The request deadline/worker lifetime already bounds this wait. A second timeout
    // abandoned queued callbacks and could publish them after their caller had failed.
    lock(item){while(!item.Done)Monitor.Wait(item);}
    if(item.Fault!=null)throw new InvalidOperationException(item.Fault.Message,item.Fault);
    return item.Result;
   }

   static object Execute(RequestContext ctx,string label,Func<object> body){
    if(Trace)Console.Error.WriteLine("[c5] frame-exec fn="+label+" thread="+Thread.CurrentThread.ManagedThreadId+" coordinator="+(OnCoordinator?1:0)+" request="+(ctx!=null?ctx.Id:0));
    RequestContext previous=RequestContext.Bound;
    RequestCancellation.Begin(ctx);
    try{if(label!="Finish"){RefuseIfCancelled(ctx,label);RequestCancellation.Checkpoint();}return body();}
    finally{RequestCancellation.Begin(previous);}
   }

   public static object Prepare(Func<object> body){return RunTimed("PrepareCapture",body);}
   public static object Publish(Func<object> body){return RunTimed("PublishCapture",body);}
   static object RunTimed(string label,Func<object> body){
    RequestContext ctx=RequestContext.Current;
    RefuseIfCancelled(ctx,label);
    return Run(ctx,label,body);
   }
   public static void Finish(RequestContext ctx,Action body){Run(ctx,"Finish",()=>{body();return null;});}

   /// <summary>
   /// 帧边界上的取消闸门：一条已经取消的请求不许在协调线程上登记帧/提交文件，否则"取消 A"仍会留下
   /// 一张属于 A 的帧（方案 §5.10：迟到结果不得发布图片/帧引用）。
   /// </summary>
   static void RefuseIfCancelled(RequestContext ctx,string label){
    if(ctx==null)return;
    if(ctx.IsCancellationRequested)throw new OperationCanceledException("[CANCELED] request cancelled before '"+label+"'");
    if(RequestCancellation.CancelFileNames(ctx))throw new OperationCanceledException("[CANCELED] request cancelled before '"+label+"'");
   }

   /// <summary>把五个共享帧函数换成"交回协调线程执行"的版本（只在两槽模式下执行这一步）。</summary>
   public static void ArmSharedState(Scope root){
    if(root==null)return;
    for(int i=0;i<SharedStateFunctions.Length;i++){
     string name=SharedStateFunctions[i];
     Fn original;
     if(!root.Functions.TryGetValue(name,out original)||original==null)continue;
     Fn target=original;
     root.Functions[name]=new Fn(root,(scope,args)=>{
       RequestContext ctx=RequestContext.Current;
       RefuseIfCancelled(ctx,name);
       return Run(ctx,name,()=>target.Run(args,scope));
     });
    }
   }
  }
 static int InspectWindows(string[] args){
  int pid=args.Length>0?int.Parse(args[0],System.Globalization.CultureInfo.InvariantCulture):0;
  string name=args.Length>1?args[1]:"";long since=args.Length>2?long.Parse(args[2],System.Globalization.CultureInfo.InvariantCulture):0;
  var rows=new Dictionary<int,IDictionary>();
  // Enumerate visible windows once, rather than asking MainWindowTitle for every
  // process (which repeatedly enumerates the entire desktop).
  var titles=new Dictionary<int,string>();
  DshNative.EnumWindows((hwnd,unused)=>{if(DshNative.IsWindowVisible(hwnd)){uint owner;DshNative.GetWindowThreadProcessId(hwnd,out owner);string title=DshNative.WindowText(hwnd);if(title.Length>0&&!titles.ContainsKey((int)owner))titles[(int)owner]=title;}return true;},IntPtr.Zero);
  Action<Process,string> add=(p,source)=>{try{string title;titles.TryGetValue(p.Id,out title);if(!rows.ContainsKey(p.Id))rows[p.Id]=R.Map(new object[]{"pid",p.Id,"name",p.ProcessName,"title",title??"","source",source});}catch{}};
  if(pid>0){try{using(var p=Process.GetProcessById(pid))add(p,"pid");}catch(ArgumentException){}}
  if(name.Length>0)foreach(var p in Process.GetProcessesByName(name)){using(p)add(p,"name");}
  if(since>0){DateTime cutoff=DateTimeOffset.FromUnixTimeMilliseconds(since).LocalDateTime;foreach(int owner in titles.Keys){try{using(var p=Process.GetProcessById(owner)){if(!rows.ContainsKey(owner)&&p.StartTime>=cutoff)add(p,"started");}}catch{}}}
  var unique=rows.OrderBy(p=>p.Key).Select(p=>(object)p.Value).ToArray();
  Console.WriteLine(R.Serialize(R.Map(new object[]{"launchedAlive",rows.ContainsKey(pid),"processes",unique,"windows",unique.Where(p=>R.Str(R.Member(p,"title")).Length>0).ToArray()})));return 0;
 }
 static int ReleaseInput(string[] args){if(args.Length==0)throw new ArgumentException("--release-input requires a state file");string path=args[0];bool keep=args.Contains("--keep-state");var delivered=new List<string>();if(!File.Exists(path)){Console.WriteLine(R.Serialize(R.Map(new object[]{"ok",true,"released",delivered,"note","no held input was recorded"})));return 0;}object state;try{state=R.Parse(File.ReadAllText(path));}catch(Exception e){Console.WriteLine(R.Serialize(R.Map(new object[]{"ok",false,"released",delivered,"error","the held-input record could not be read: "+e.Message})));return 2;}
 var inputs=new List<DshNative.INPUT>();var labels=new List<string>();var extended=new HashSet<int>(new[]{0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2D,0x2E,0x5B,0x5C,0x5D,0x6F,0x0D,0xA3,0xA5});foreach(var k in R.Array(R.Member(state,"keys"))){int vk=Convert.ToInt32(k);if(vk<0||vk>255)throw new InvalidDataException("Invalid recorded key");var i=new DshNative.INPUT();i.type=1;i.U.ki.wVk=(ushort)vk;i.U.ki.dwFlags=(uint)(2|(extended.Contains(vk)?1:0));inputs.Add(i);labels.Add("key:"+vk);}foreach(var b in R.Array(R.Member(state,"buttons"))){int flag=Convert.ToInt32(b);if(flag!=2&&flag!=8&&flag!=32)throw new InvalidDataException("Invalid recorded button");var i=new DshNative.INPUT();i.type=0;i.U.mi.dwFlags=(uint)(flag*2);inputs.Add(i);labels.Add(flag==2?"mouse:left":flag==8?"mouse:right":"mouse:middle");}
 int sent=inputs.Count==0?0:(int)DshNative.Send(inputs.ToArray());bool ok=sent==inputs.Count;delivered.AddRange(labels.Take(Math.Max(0,sent)));if(ok&&!keep)File.Delete(path);Console.WriteLine(R.Serialize(R.Map(new object[]{"ok",ok,"released",delivered,"pid",R.Member(state,"pid"),"error",ok?"":"SendInput did not deliver all recorded releases"})));return ok?0:3;
 }
}
}
