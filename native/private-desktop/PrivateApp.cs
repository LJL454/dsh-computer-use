using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

// Stdio companion for the local DSH viewer. The only window it can see belongs to the
// original application it starts on its new desktop. The Windows input desktop never changes.
internal static partial class PrivateApp {
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    struct Startup { public int cb; public string reserved,desktop,title; public int x,y,w,h,cols,rows,fill,flags; public short show,extra;public IntPtr data,stdin,stdout,stderr; }
    [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr process,thread;public int pid,tid; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
    [StructLayout(LayoutKind.Sequential)] struct JobBasic { public long a,b;public uint flags;public UIntPtr min,max;public uint count;public UIntPtr affinity;public uint priority,scheduling; }
    [StructLayout(LayoutKind.Sequential)] struct JobLimits { public JobBasic basic;public ulong a,b,c,d,e,f;public UIntPtr process,job,peakProcess,peakJob; }
    delegate bool EnumWindow(IntPtr w,IntPtr state);
    [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateDesktop(string name,IntPtr device,IntPtr mode,int flags,uint access,IntPtr sa);
    [DllImport("user32.dll",SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll",SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr desktop,int index,StringBuilder name,int bytes,out int needed);
    [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr d,EnumWindow callback,IntPtr state);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w,out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w,out Rect r);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w,IntPtr dc,uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder s,int capacity);
    [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool PostMessage(IntPtr w,uint msg,IntPtr wp,IntPtr lp);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string image,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup start,out Child child);
    [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr sa,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int info,ref JobLimits limits,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int info,IntPtr buf,uint size,out uint written);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr proc);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    static Child child;
    static IntPtr desktop,job;
    static bool chat,manual,dirty;
    static AutomationElement editor;
    static readonly JavaScriptSerializer json=new JavaScriptSerializer{MaxJsonLength=12000000};
    static readonly ImageCodecInfo jpeg=ImageCodecInfo.GetImageEncoders().First(c=>c.MimeType=="image/jpeg");
    static readonly Dictionary<string,int> editKeys=new Dictionary<string,int>(StringComparer.OrdinalIgnoreCase) {
        {"Backspace",8},{"Delete",46},{"ArrowLeft",37},{"ArrowRight",39},{"ArrowUp",38},{"ArrowDown",40},{"Home",36},{"End",35}
    };
    static string ObjectName(IntPtr h) {
        int bytes;var s=new StringBuilder(256);
        return h!=IntPtr.Zero && GetUserObjectInformation(h,2,s,s.Capacity*2,out bytes)?s.ToString():"";
    }
    static bool MainIsInteractive() {
        var d=OpenInputDesktop(0,false,1);
        try{return String.Equals(ObjectName(d),"Default",StringComparison.OrdinalIgnoreCase);}finally{if(d!=IntPtr.Zero)CloseDesktop(d);}
    }
    static HashSet<int> JobPids() {
        var pids=new HashSet<int>();
        if(child.pid>0)pids.Add(child.pid);
        if(job==IntPtr.Zero)return pids;
        int cap=128,size=8+cap*IntPtr.Size;
        IntPtr buf=Marshal.AllocHGlobal(size);
        try{
            uint written;
            if(QueryInformationJobObject(job,3,buf,(uint)size,out written) || Marshal.GetLastWin32Error()==234){
                int count=Math.Min(cap,Math.Max(0,Marshal.ReadInt32(buf,4)));
                for(int i=0;i<count;i++)pids.Add(Marshal.ReadIntPtr(buf,8+i*IntPtr.Size).ToInt32());
            }
        }finally{Marshal.FreeHGlobal(buf);}
        return pids;
    }
    static IntPtr Window() {
        var pids=JobPids();
        if(hosted && appWindow!=IntPtr.Zero) {
            int owner;GetWindowThreadProcessId(appWindow,out owner);
            return pids.Contains(owner) && IsWindow(appWindow)?appWindow:IntPtr.Zero;
        }
        IntPtr largest=IntPtr.Zero;long area=0;
        EnumDesktopWindows(desktop,delegate(IntPtr w,IntPtr unused){
            int pid;Rect r;GetWindowThreadProcessId(w,out pid);
            if(!pids.Contains(pid) || !IsWindowVisible(w) || !GetWindowRect(w,out r))return true;
            var cls=new StringBuilder(64);GetClassName(w,cls,64);
            if(!hosted && cls.ToString()!=(chat?"Chrome_WidgetWin_1":"MSPaintApp"))return true;
            if(hosted && GetParent(w)!=IntPtr.Zero)return true;
            int width=r.right-r.left,height=r.bottom-r.top;long size=(long)width*height;
            if(width>=300 && height>=200 && size>area){largest=w;area=size;}return true;
        },IntPtr.Zero);return largest;
    }
    static object Frame(IntPtr w,int quality) {
        Rect r;if(!GetWindowRect(w,out r))throw new Win32Exception();
        int width=r.right-r.left,height=r.bottom-r.top;
        if(width<=0 || height<=0)return new{ok=false,error="窗口尺寸暂不可用"};
        using(var b=new Bitmap(width,height))using(var g=Graphics.FromImage(b))
        using(var stream=new MemoryStream())using(var options=new EncoderParameters(1)){
            var dc=g.GetHdc();try{if(!PrintWindow(w,dc,2))throw new Win32Exception();}finally{g.ReleaseHdc(dc);}
            options.Param[0]=new EncoderParameter(System.Drawing.Imaging.Encoder.Quality,(long)Math.Max(45,Math.Min(95,quality)));
            b.Save(stream,jpeg,options);return new{ok=true,width,height,jpeg=Convert.ToBase64String(stream.GetBuffer(),0,(int)stream.Length)};
        }
    }
    static AutomationElement Composer(IntPtr w) {
        var root=AutomationElement.FromHandle(w);
        var candidates=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit));
        foreach(AutomationElement el in candidates){
            var a=el.Current;
            if(!a.IsOffscreen && !a.IsPassword && a.IsEnabled && (a.ClassName??"").Split(' ').Contains("ProseMirror"))return el;
        }
        return null;
    }
    static AutomationElement LoginButton(IntPtr w) {
        var names=new OrCondition(new PropertyCondition(AutomationElement.NameProperty,"继续登录"),
            new PropertyCondition(AutomationElement.NameProperty,"Continue to log in"),new PropertyCondition(AutomationElement.NameProperty,"Log in"));
        return AutomationElement.FromHandle(w).FindFirst(TreeScope.Descendants,new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Button),names));
    }
    static object Command(Dictionary<string,object> req) {
        string op=Convert.ToString(req["op"]);
        if(op=="return" && !hosted){manual=false;editor=null;return new{ok=true,manual=false};}
        if(op=="close"){if(hosted && (manual || (appWindow!=IntPtr.Zero && GetParent(appWindow)!=IntPtr.Zero)))Park();return new{ok=true,dirty};}
        if(!MainIsInteractive()){if(hosted && manual)Park();manual=false;editor=null;return new{ok=false,manual=false,error="主桌面已锁定或切换，接管已暂停"};}
        var w=Window();if(w==IntPtr.Zero)return new{ok=false,code="WINDOW_CLOSED",error="独立桌面的应用窗口已关闭"};
        if(op=="frame")return Frame(w,Convert.ToInt32(req["quality"]));
        if(hosted)return HostedCommand(op,req);
        if(!chat)return new{ok=false,error="此版本原版画图的独立桌面仅支持旁观"};
        if(op=="login"){
            var login=LoginButton(w);object invoke;
            if(login==null || !login.TryGetCurrentPattern(InvokePattern.Pattern,out invoke))return new{ok=false,error="当前没有官方登录按钮"};
            ((InvokePattern)invoke).Invoke();return new{ok=true,manual=false};
        }
        if(op=="draft"){
            if(dirty){
                var e=Composer(w);object pattern;
                if(e!=null && e.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)){
                    string v=(((ValuePattern)pattern).Current.Value??"").Trim();
                    if(v.Length==0 || (!String.IsNullOrEmpty(emptyLabel) && v==emptyLabel))dirty=false;
                }
            }
            return new{ok=true,dirty};
        }
        if(op=="takeover"){
            manual=false;
            var watch=Stopwatch.StartNew();
            do {
                try{editor=Composer(w);}catch(ElementNotAvailableException){editor=null;}
                if(editor!=null)break;
                if(LoginButton(w)!=null)return new{ok=false,needsLogin=true,error="请点击小窗中的「登录后台 ChatGPT」完成官方登录"};
                Thread.Sleep(200);
            }while(watch.ElapsedMilliseconds<6500);
            if(editor==null)return new{ok=false,error="请先在此独立资料中登录并打开聊天输入框"};
            if(!dirty)emptyLabel=editor.Current.Name;
            editor.SetFocus();manual=true;return new{ok=true,manual=true};
        }
        if(!manual || editor==null)return new{ok=false,error="请先在 DSH 小窗接管"};
        if(op=="focus"){
            Rect r;if(!GetWindowRect(w,out r))throw new Win32Exception();
            double x=r.left+Convert.ToDouble(req["x"])*(r.right-r.left-1)/100000;
            double y=r.top+Convert.ToDouble(req["y"])*(r.bottom-r.top-1)/100000;
            if(!editor.Current.BoundingRectangle.Contains(x,y))return new{ok=false,error="请点击聊天输入框。当前接管支持草稿编辑"};
            editor.SetFocus();return new{ok=true};
        }
        // UIA reports keyboard focus in the target window, including when its desktop is inactive.
        if(!editor.Current.HasKeyboardFocus){editor=Composer(w);if(editor==null)return new{ok=false,error="当前没有聊天输入框"};editor.SetFocus();}
        if(op=="text"){
            string s=Convert.ToString(req["text"]);
            if(s.Length==0 || s.Length>65536 || s.Any(char.IsControl))return new{ok=false,error="草稿输入支持单行文本"};
            foreach(char c in s)if(!PostMessage(w,0x102,new IntPtr(c),new IntPtr(1)))throw new Win32Exception();
        }else if(op=="key"){
            int key;if(!editKeys.TryGetValue(Convert.ToString(req["key"]),out key))return new{ok=false,error="当前接管支持输入文字和编辑草稿"};
            if(!PostMessage(w,0x100,new IntPtr(key),new IntPtr(1)) || !PostMessage(w,0x101,new IntPtr(key),new IntPtr(unchecked((int)0xc0000001))))throw new Win32Exception();
        }else return new{ok=false,error="此独立桌面支持聊天草稿键盘输入"};
        dirty=true;return new{ok=true};
    }
    static string emptyLabel;
    static void Launch(string image,string name) {
        desktop=hosted?OpenInputDesktop(0,false,0x41):CreateDesktop(name,IntPtr.Zero,IntPtr.Zero,0,0x1ff,IntPtr.Zero);if(desktop==IntPtr.Zero)throw new Win32Exception();
        job=CreateJobObject(IntPtr.Zero,null);if(job==IntPtr.Zero)throw new Win32Exception();
        var limits=new JobLimits();limits.basic.flags=0x2000;
        if(!SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(JobLimits))))throw new Win32Exception();
        var start=new Startup{cb=Marshal.SizeOf(typeof(Startup)),desktop="WinSta0\\"+name};
        if(hosted){start.flags=5;start.show=4;start.x=-30000;start.y=-30000;}
        var cmd=new StringBuilder("\""+image+"\"");
        if(chat){
            var profile=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"DSH","BackgroundApps","ChatGPT");
            var data=Path.Combine(profile,"user-data");var config=Path.Combine(profile,"config");
            Directory.CreateDirectory(data);Directory.CreateDirectory(config);
            Environment.SetEnvironmentVariable("CODEX_ELECTRON_USER_DATA_PATH",data);
            Environment.SetEnvironmentVariable("CODEX_HOME",config);
            cmd.Append(" \"--user-data-dir="+data+"\" --force-renderer-accessibility");
            if(hosted)cmd.Append(" --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion");
        }
        if(!CreateProcess(image,cmd,IntPtr.Zero,IntPtr.Zero,false,4,IntPtr.Zero,Path.GetDirectoryName(image),ref start,out child))throw new Win32Exception();
        if(!AssignProcessToJobObject(job,child.process)){var e=new Win32Exception();TerminateProcess(child.process,1);throw e;}
        if(ResumeThread(child.thread)==uint.MaxValue)throw new Win32Exception();
    }
    static void Serve(string name) {
        if(!SetThreadDesktop(desktop))throw new Win32Exception();
        IntPtr w=IntPtr.Zero;
        for(int i=0;i<160 && w==IntPtr.Zero;i++){w=Window();if(w!=IntPtr.Zero)break;if(WaitForSingleObject(child.process,150)==0){if(JobPids().Count<=1)break;Thread.Sleep(150);}}
        if(w==IntPtr.Zero)throw new InvalidOperationException("原版应用未在新建桌面建立独立窗口");
        if(hosted){appWindow=w;savedStyle=WindowStyle(w,-16);savedExtendedStyle=WindowStyle(w,-20);Park();}
        Console.WriteLine(json.Serialize(new{ok=true,desktop=name,pid=child.pid,sessionId=Process.GetCurrentProcess().SessionId}));
        string line;while((line=Console.ReadLine())!=null){
            Dictionary<string,object> req=null;
            try{
                req=json.Deserialize<Dictionary<string,object>>(line);
                Console.WriteLine(json.Serialize(Command(req)));
                if(Convert.ToString(req["op"])=="close")break;
            }catch(Exception e){Console.WriteLine(json.Serialize(new{ok=false,error=e.Message}));}
        }
    }
    [MTAThread] static int Main(string[] args) {
        Console.OutputEncoding=new UTF8Encoding(false);Console.InputEncoding=new UTF8Encoding(false);
        if(args.Length<2 || args.Length>3)return 2;
        hosted=args[0].StartsWith("sidebar-");
        if(args.Length==3) {
            if(!hosted || !String.Equals(Path.GetFileName(args[2]),"DeepSeek Harness.exe",StringComparison.OrdinalIgnoreCase))return 2;
            dshImage=Path.GetFullPath(args[2]);
        }
        string kind=hosted?args[0].Substring(8):args[0];
        if(kind!="chat" && kind!="paint" && !(hosted && kind=="app"))return 2;
        chat=kind=="chat";string image=Path.GetFullPath(args[1]);
        if(!File.Exists(image))return 2;
        string fileName=Path.GetFileName(image);
        if(kind=="chat" && !String.Equals(fileName,"ChatGPT.exe",StringComparison.OrdinalIgnoreCase))return 2;
        if(kind=="paint" && !String.Equals(fileName,"mspaint.exe",StringComparison.OrdinalIgnoreCase))return 2;
        try{
            if(!MainIsInteractive())throw new InvalidOperationException("请先返回已解锁的主桌面");
            if(hosted)SetProcessDpiAwarenessContext(new IntPtr(-4));else SetProcessDPIAware();
            string name=hosted?"Default":"DSH-App-"+Guid.NewGuid().ToString("N");Launch(image,name);
            Exception failed=null;var worker=new Thread(delegate(){try{Serve(name);}catch(Exception e){failed=e;}});
            worker.SetApartmentState(ApartmentState.MTA);worker.Start();worker.Join();if(failed!=null)throw failed;
            return 0;
        }catch(Exception e){Console.WriteLine(json.Serialize(new{ok=false,error=e.Message}));return 1;}
        finally{
            if(hosted && appWindow!=IntPtr.Zero && (manual || GetParent(appWindow)!=IntPtr.Zero))Park();
            if(child.process!=IntPtr.Zero){var w=Window();if(w!=IntPtr.Zero)PostMessage(w,0x10,IntPtr.Zero,IntPtr.Zero);WaitForSingleObject(child.process,1500);CloseHandle(child.thread);CloseHandle(child.process);}
            if(job!=IntPtr.Zero)CloseHandle(job);if(desktop!=IntPtr.Zero)CloseDesktop(desktop);
        }
    }
}
