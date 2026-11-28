using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;

namespace DshWorker {
// Primitive snapshots only. No COM objects or worker-local frame handles cross this boundary.
internal static class FrameRuntime {
    internal static Scope Scope;
    [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
    static object M(object o,string k){return R.Member(o,k);}
    static double N(object o,string k){return Convert.ToDouble(M(o,k)??0,CultureInfo.InvariantCulture);}
    static string T(object o,string k){return R.Str(M(o,k));}
    static object Call(string name,params object[] args){return R.Call(Scope,name,new Args(args));}
    static object Clone(object o){return o==null?null:R.Parse(R.Serialize(o));}
    internal static string ProcessStart(long pid){using(var process=System.Diagnostics.Process.GetProcessById((int)pid))return process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(CultureInfo.InvariantCulture);}
    internal static void Enrich(object value,object args,long started,string command="screenshot") {
        var map=value as IDictionary;if(map==null)return;
        var treeWindow=M(value,"window") as IDictionary;
        if(M(value,"nodes")!=null && treeWindow!=null){
            long pid=Convert.ToInt64(M(treeWindow,"pid")??M(treeWindow,"processId")??0);
            if(pid>0)treeWindow["processCreatedAt"]=ProcessStart(pid);
        }
        if(M(value,"path")!=null && (M(value,"imageWidth")!=null||M(value,"encodedWidth")!=null)) {
            var local=R.Index(Scope.Get("script:FrameRegistry"),T(value,"frame"));
            long hwnd=Convert.ToInt64(M(local,"hwnd")??M(M(value,"window"),"hwnd")??M(args,"hwnd")??M(args,"window")??0);
            object win=hwnd>0?Call("Get-WindowInfoForHwnd",new IntPtr(hwnd)):null;
            long pid=Convert.ToInt64(M(local,"pid")??M(win,"pid")??0);
            long completed=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if(M(local,"captureStartedMonoMs")!=null){
                long age=Math.Max(0,Convert.ToInt64(M(Scope.Get("script:Clock"),"ElapsedMilliseconds"))-Convert.ToInt64(M(local,"captureStartedMonoMs")));
                started=completed-age-Math.Max(0,Convert.ToInt64(M(value,"captureSpanMs")??0));
            }
            var snapshot=new Dictionary<string,object>{
                ["hwnd"]=hwnd.ToString(CultureInfo.InvariantCulture),["pid"]=pid,
                ["processStart"]=R.Str(M(local,"processStart")??(pid>0?Call("Get-ProcessStartTicks",pid):null)),
                ["dpi"]=M(local,"dpi")??Call("Get-WindowDpi",hwnd),
                ["windowRect"]=Clone(M(local,"windowRect")??(hwnd>0?Call("Get-WindowRectInfo",new IntPtr(hwnd)):null)),
                ["topology"]=R.Serialize(Call("Get-ScreenList")),
                ["capturedAt"]=started,["completedAt"]=completed,
                ["provider"]=command=="dxgigrab"?"dxgi":command.StartsWith("wgc",StringComparison.Ordinal)?"wgc":hwnd>0?"printwindow":"gdi",
                ["source"]=T(value,"source"),["surfaceDigest"]=T(local,"surfaceDigest"),
                ["sourceSequence"]=T(value,"frame"),["producerGeneration"]=ProtocolWriter.Generation
            };
            snapshot["surface"]=Clone(M(local,"surface")??M(value,"surface")??R.Map(new object[]{"x",M(value,"x"),"y",M(value,"y"),"width",M(value,"width"),"height",M(value,"height")}));
            snapshot["crop"]=Clone(M(local,"crop")??M(value,"cropRectSurface")??R.Map(new object[]{"x",0,"y",0,"width",M(value,"width"),"height",M(value,"height")}));
            snapshot["encoded"]=Clone(M(local,"encoded")??R.Map(new object[]{"width",M(value,"encodedWidth")??M(value,"imageWidth"),"height",M(value,"encodedHeight")??M(value,"imageHeight")}));
            map["frameIdentity"]=snapshot;
        }
        foreach(string key in new[]{"shot","screenshot","state","tree"})Enrich(M(value,key),args,started,command);
        foreach(var child in R.Array(M(value,"captures")))Enrich(child,args,started,command);
    }
    static string RectProblem(object a,object b) {
        if(a==null||b==null)return "GEOMETRY_UNKNOWN";
        foreach(string k in new[]{"x","y","width","height"})if(N(a,k)!=N(b,k))return "GEOMETRY_CHANGED";
        return "";
    }
    internal static string Check(object descriptor,object payload) {
        if(Scope==null)return "FRAME_RUNTIME_UNAVAILABLE";
        var native=M(descriptor,"nativeSnapshot");if(native==null)return "FRAME_IDENTITY_REQUIRED";
        if(T(M(descriptor,"freshness"),"status")!="fresh")return "FRAME_STALE";
        if(T(native,"topology")!=R.Serialize(Call("Get-ScreenList")))return "DISPLAY_TOPOLOGY_CHANGED";
        long hwnd=Convert.ToInt64(M(native,"hwnd")??0);
        if(hwnd>0 && (T(M(descriptor,"target"),"hwnd")!=hwnd.ToString(CultureInfo.InvariantCulture) || T(descriptor,"source")!="window"))return "TARGET_CHANGED";
        if(hwnd>0) {
            var ptr=new IntPtr(hwnd);if(!DshNative.IsWindow(ptr)||DshNative.IsIconic(ptr))return "TARGET_UNAVAILABLE";
            var live=Call("Get-WindowInfoForHwnd",ptr);long pid=Convert.ToInt64(M(live,"pid")??0);
            if(pid<=0||pid!=Convert.ToInt64(M(native,"pid")??0))return "TARGET_CHANGED";
            string start=R.Str(Call("Get-ProcessStartTicks",pid));
            if(start==""||start=="0"||start!=T(native,"processStart"))return "PROCESS_INSTANCE_CHANGED";
            if(N(native,"dpi")!=Convert.ToDouble(Call("Get-WindowDpi",hwnd)))return "DPI_CHANGED";
            string geometry=RectProblem(M(native,"windowRect"),Call("Get-WindowRectInfo",ptr));if(geometry!="")return geometry;
        }
        string action=T(payload,"action");if(action!="click"&&action!="drag"&&action!="scroll"&&action!="move")return "FRAME_ACTION_UNSUPPORTED";
        var points=new List<object>();var many=M(payload,"framePoints");
        if(many!=null)foreach(var p in R.Array(many))points.Add(p);else if(M(payload,"framePoint")!=null)points.Add(M(payload,"framePoint"));
        if(points.Count==0||points.Count>64)return "FRAME_POINTS_REQUIRED";
        var attached=M(descriptor,"attachedSizePx");var surface=M(native,"surface");var crop=M(native,"crop");
        double aw=N(attached,"width"),ah=N(attached,"height");if(aw<=0||ah<=0)return "MAPPING_UNKNOWN";
        var matrix=R.Array(M(descriptor,"imageToDesktop"));
        double sx=N(crop,"width")/aw,sy=N(crop,"height")/ah,ox=N(surface,"x")+N(crop,"x"),oy=N(surface,"y")+N(crop,"y");
        var canonical=new[]{sx,0d,ox,0d,sy,oy};if(matrix.Length!=6)return "TRANSFORM_INVALID";
        for(int i=0;i<6;i++)if(Math.Abs(Convert.ToDouble(matrix[i])-canonical[i])>0.000001)return "TRANSFORM_MISMATCH";
        object args=M(payload,"args");var path=R.Array(M(args,"path"));
        if(!(M(args,"verifyContent") is bool && !(bool)M(args,"verifyContent")) && T(native,"surfaceDigest")!=""){
            var check=Clone(native);R.SetMember(check,"frameAgeMs",DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()-Convert.ToInt64(M(native,"completedAt")));
            var content=Call("Test-FrameContentUnchanged",check);if(R.Bool(M(content,"changed")))return "FRAME_CONTENT_CHANGED";
        }
        bool continuation=action=="drag" && R.Bool(M(args,"fromLast"));
        if(continuation){
            if(T(args,"continueFrom")=="")return "DRAG_HANDLE_MISSING";
            var found=Call("Get-DragHandle",T(args,"continueFrom"));if(!R.Bool(M(found,"ok")))return T(found,"code");
            var handle=M(found,"handle");double hx=N(handle,"x"),hy=N(handle,"y");
            if(sx<=0||sy<=0||!R.Bool(M(FrameValidator.CheckLanding(descriptor,(hx-ox)/sx,(hy-oy)/sy),"ok")))return "DRAG_START_OUTSIDE";
            if(hwnd>0 && GetAncestor(WindowFromPoint(new Point{X=(int)hx,Y=(int)hy}),2)!=GetAncestor(new IntPtr(hwnd),2))return "LANDING_TARGET_CHANGED";
        }
        for(int i=0;i<points.Count;i++){
            var p=points[i];if(!R.Bool(M(FrameValidator.CheckLanding(descriptor,N(p,"x"),N(p,"y")),"ok")))return "POINT_OUTSIDE";
            double x=Math.Floor(ox+sx*N(p,"x")+0.5),y=Math.Floor(oy+sy*N(p,"y")+0.5);
            double ax,ay;
            if(action=="drag"){
                if(path.Length>0){if(path.Length!=points.Count)return "PAYLOAD_MAPPING_MISMATCH";ax=N(path[i],"x");ay=N(path[i],"y");}
                else if(continuation){if(points.Count!=1)return "PAYLOAD_MAPPING_MISMATCH";ax=N(args,"toX");ay=N(args,"toY");}
                else {if(points.Count!=2)return "PAYLOAD_MAPPING_MISMATCH";ax=N(args,i==0?"fromX":"toX");ay=N(args,i==0?"fromY":"toY");}
            }else{if(points.Count!=1)return "PAYLOAD_MAPPING_MISMATCH";ax=N(args,"x");ay=N(args,"y");}
            if(x!=ax||y!=ay)return "PAYLOAD_MAPPING_MISMATCH";
            if(hwnd>0){
                var guard=Call("Test-LandingGuard",hwnd,Convert.ToInt32(M(native,"pid")),(int)x,(int)y,M(args,"allowWindows"));
                if(!R.Bool(M(guard,"ok")) && R.Bool(M(args,"allowActivate"))){
                    DshNative.ForceForeground(new IntPtr(hwnd));
                    if(RectProblem(M(native,"windowRect"),Call("Get-WindowRectInfo",new IntPtr(hwnd)))!="")return "GEOMETRY_CHANGED";
                    guard=Call("Test-LandingGuard",hwnd,Convert.ToInt32(M(native,"pid")),(int)x,(int)y,M(args,"allowWindows"));
                }
                if(!R.Bool(M(guard,"ok")))return "LANDING_TARGET_CHANGED";
            }
        }
        if(RequestCancellation.Cancelled)return "CANCELED";
        return "";
    }
    internal static object Execute(object payload) {
        string action=T(payload,"action");object args=M(payload,"args");
        if(action=="move") {Call("Do-MouseMove",N(args,"x"),N(args,"y"));return R.Map(new object[]{"x",M(args,"x"),"y",M(args,"y")});}
        var handler=R.Index(Scope.Get("handler"),action);if(handler==null)throw new InvalidOperationException("FRAME_ACTION_UNSUPPORTED");
        return R.Call(Scope,handler,new Args(new[]{args}));
    }
}
}
