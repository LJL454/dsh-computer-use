using System;
using System.Collections;
namespace DshWorker {
internal static class BatchStepTransactions {
    internal static void Prepare(object step) {
        var frame=R.Member(step,"frameAuthority");var element=R.Member(step,"elementAuthority");
        if(frame!=null){var p=FrameTransactions.Prepare(frame);if(!R.Bool(R.Member(p,"ok")))throw new InvalidOperationException("["+R.Str(R.Member(p,"code"))+"] frame step prepare refused");R.SetMember(step,"preparedFrame",p);}
        if(element!=null){var p=WriterTransactions.Prepare(element);R.SetMember(step,"preparedElement",p);}
    }
    internal static void Abort(object step) {
        var f=R.Member(step,"frameAuthority");var e=R.Member(step,"elementAuthority");
        if(f!=null)FrameTransactions.Abort(R.Map(new object[]{"ticket",R.Member(R.Member(step,"preparedFrame"),"ticket"),"session",R.Member(f,"session"),"generation",R.Member(f,"generation")}));
        if(e!=null)WriterTransactions.Abort(R.Map(new object[]{"ticket",R.Member(R.Member(step,"preparedElement"),"ticket"),"session",R.Member(e,"session")}));
    }
    internal static bool Execute(Scope scope,object step,int index,int total) {
        object f=R.Member(step,"frameAuthority"),e=R.Member(step,"elementAuthority");if(f==null&&e==null)return false;
        Func<object,object> dispatch=payload=>{RequestCancellation.ThrowIfCancelled();ProtocolWriter.Step("dispatch",index,index-1,total);return f!=null?FrameRuntime.Execute(payload):R.Call(scope,R.Index(scope.Get("handler"),"uiact"),new Args(new[]{payload}));};
        object result;
        if(f!=null){var p=R.Member(step,"preparedFrame");result=FrameTransactions.Commit(R.Map(new object[]{"ticket",R.Member(p,"ticket"),"session",R.Member(f,"session"),"generation",R.Member(f,"generation"),"descriptorHash",R.Member(p,"descriptorHash"),"payloadHash",R.Member(p,"payloadHash")}),dispatch);
            if(!R.Bool(R.Member(result,"ok")))throw new InvalidOperationException("["+R.Str(R.Member(result,"code"))+"] frame step refused (delivery="+R.Str(R.Member(result,"delivery"))+")");
        }else{var p=R.Member(step,"preparedElement");result=WriterTransactions.Commit(R.Map(new object[]{"commitTicket",R.Member(p,"ticket"),"commitSession",R.Member(e,"session")}),dispatch);}
        R.Invoke(scope.Get("performed"),"Add",new object[]{R.Str(R.Member(step,"action"))+" via host transaction"});
        return true;
    }
}
}
