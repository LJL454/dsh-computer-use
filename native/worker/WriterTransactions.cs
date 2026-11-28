using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

namespace DshWorker {
internal static class WriterTransactions {
 sealed class Ticket {public string Session,Reference,Payload,Descriptor;public long Expires;}
 static readonly Dictionary<string,Ticket> Pending=new Dictionary<string,Ticket>();
 static readonly Dictionary<string,long> Reserved=new Dictionary<string,long>();
 static readonly Stopwatch Clock=Stopwatch.StartNew();
 static string Text(object value,string key){return R.Str(R.Member(value,key));}
 static void Prune(){var expired=new List<string>();foreach(var pair in Pending)if(pair.Value.Expires<=Clock.ElapsedMilliseconds)expired.Add(pair.Key);foreach(var key in expired){Reserved.Remove(Pending[key].Reference);Pending.Remove(key);}expired.Clear();foreach(var pair in Reserved)if(pair.Value<=Clock.ElapsedMilliseconds)expired.Add(pair.Key);foreach(var key in expired)Reserved.Remove(key);}
 internal static object Prepare(object args) {
  if(Environment.GetEnvironmentVariable("DSH_COMPUTER_UI_ENGINE")=="managed")throw new InvalidOperationException("[WRITER_COM_REQUIRED] v4 transactions require the COM identity reader");
  Prune();if(Pending.Count>=128||Reserved.Count>=512)throw new InvalidOperationException("[WRITER_CAPACITY] transaction registry full");
  string session=Text(args,"session"),reference=Text(args,"reference"),generation=Text(args,"generation");
  if(session==""||reference==""||generation=="")throw new ArgumentException("[WRITER_AUTHORITY_REQUIRED] session, reference and observation generation required");
  string key=R.Serialize(new[]{session,generation,reference});
  if(Reserved.ContainsKey(key))throw new InvalidOperationException("[REF_ALREADY_RESERVED] reference reserved or consumed");
  object payload=R.Member(args,"payload"),descriptor=R.Member(args,"descriptor");
  string action=Text(payload,"action");
  if(!new HashSet<string>{"invoke","set_value","toggle","select","expand","collapse","focus","scroll_into_view","legacy_action","close","minimize","maximize","restore","select_text","click_text"}.Contains(action))throw new ArgumentException("[WRITER_ACTION_UNSUPPORTED] transactional action "+action);
  UiaCallHost.Run(()=>{using(DshUia.Engine.BindTransaction(payload,descriptor)){}return true;},5000);
  string token=Guid.NewGuid().ToString("N");
  int ttl=Math.Max(1000,Math.Min(300000,Convert.ToInt32(R.Member(args,"ttlMs")??10000)));
  Pending[token]=new Ticket{Session=session,Reference=key,Payload=R.Serialize(payload),Descriptor=R.Serialize(descriptor),Expires=Clock.ElapsedMilliseconds+ttl};
  Reserved[key]=Clock.ElapsedMilliseconds+ttl;
  return R.Map(new object[]{"ticket",token,"expiresInMs",ttl,"state","prepared"});
 }
 internal static object Commit(object args,Func<object,object> execute) {
  Prune();string token=Text(args,"commitTicket");Ticket ticket;
  if(!Pending.TryGetValue(token,out ticket))throw new InvalidOperationException("[WRITER_TICKET_UNKNOWN] expired, consumed or different writer generation");
  if(Text(args,"commitSession")!=ticket.Session)throw new InvalidOperationException("[WRITER_SESSION_MISMATCH]");
  string cancel=Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_CANCEL_FILE");
  if(!String.IsNullOrEmpty(cancel)&&File.Exists(cancel))throw new OperationCanceledException("[CANCELED] commit canceled before dispatch");
  // Consume before any provider call: a lost response is never permission to replay a write.
  Pending.Remove(token);Reserved[ticket.Reference]=Clock.ElapsedMilliseconds+300000;
  object payload=R.Parse(ticket.Payload);
  using(DshUia.Engine.BindTransaction(payload,R.Parse(ticket.Descriptor)))return execute(payload);
 }
 internal static object Abort(object args){string token=Text(args,"ticket");Ticket ticket;if(Pending.TryGetValue(token,out ticket)&&ticket.Session==Text(args,"session")){Pending.Remove(token);Reserved.Remove(ticket.Reference);return new {aborted=true};}return new {aborted=false};}
}
}
namespace DshUia {
public static partial class Engine {
 [ThreadStatic] private static IUIAutomationElement transactionTarget;
 [ThreadStatic] private static object[] transactionRows;
 sealed class BoundTarget:IDisposable {public void Dispose(){var old=transactionTarget;transactionTarget=null;transactionRows=null;if(old!=null&&Marshal.IsComObject(old))Marshal.ReleaseComObject(old);}}
 static IUIAutomationElement TransactionElement(long hwnd,string expected) {
  IUIAutomationElement root=null;IUIAutomationElementArray all=null;IUIAutomationCondition condition=null;
  try {
   Marshal.ThrowExceptionForHR(automation.ElementFromHandle(new IntPtr(hwnd),out root));
   if(FormatRuntimeId(ReadRuntimeId(root))==expected){var result=root;root=null;return result;}
   Marshal.ThrowExceptionForHR(automation.CreateTrueCondition(out condition));
   Marshal.ThrowExceptionForHR(root.FindAll(TreeScope_Descendants,condition,out all));int count;Marshal.ThrowExceptionForHR(all.get_Length(out count));
   if(count>20000)throw new InvalidOperationException("[WRITER_LOOKUP_LIMIT] narrow the observation before writing");
   for(int i=0;i<count;i++){IUIAutomationElement item;Marshal.ThrowExceptionForHR(all.GetElement(i,out item));if(FormatRuntimeId(ReadRuntimeId(item))==expected)return item;if(item!=null&&Marshal.IsComObject(item))Marshal.ReleaseComObject(item);}
   throw new InvalidOperationException("[WRITER_TARGET_CHANGED] observed runtime identity no longer exists in this window");
  }finally{foreach(object item in new object[]{all,condition,root})if(item!=null&&Marshal.IsComObject(item))Marshal.ReleaseComObject(item);}
 }
 internal static IDisposable BindTransaction(object args,object descriptor) {
  Init();string expected=DshWorker.R.Str(DshWorker.R.Member(descriptor,"runtimeId"));
  if(expected=="")throw new InvalidOperationException("[WRITER_NO_RUNTIME_ID] re-observe with a strong identity");
  long hwnd=Convert.ToInt64(DshWorker.R.Member(descriptor,"windowHwnd"));
  if(hwnd!=Convert.ToInt64(DshWorker.R.Member(args,"hwnd")))throw new InvalidOperationException("[WRITER_TARGET_CHANGED]");
  string expectedStart=DshWorker.R.Str(DshWorker.R.Member(descriptor,"processCreatedAt"));
  if(expectedStart!="" && expectedStart!=DshWorker.FrameRuntime.ProcessStart(Convert.ToInt64(DshWorker.R.Member(descriptor,"processId"))))throw new InvalidOperationException("[WRITER_PROCESS_INSTANCE_CHANGED]");
  var target=TransactionElement(hwnd,expected);
  try {
   if(FormatRuntimeId(ReadRuntimeId(target))!=expected || Number(target,UIA_ProcessIdPropertyId,true).ToString()!=DshWorker.R.Str(DshWorker.R.Member(descriptor,"processId")))throw new InvalidOperationException("[WRITER_TARGET_CHANGED]");
   transactionTarget=target;transactionRows=new object[]{Row(target,0,false,true)};return new BoundTarget();
  }catch{if(Marshal.IsComObject(target))Marshal.ReleaseComObject(target);throw;}
 }
}
}
