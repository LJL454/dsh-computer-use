using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;

internal static partial class PrivateApp {
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetParent(IntPtr childWindow, IntPtr parent);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr childWindow);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr window);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from,uint to,bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiInfo info);
    [StructLayout(LayoutKind.Sequential)] struct GuiInfo {public int size,flags; public IntPtr active,focus,capture,menu,move,caret; public Rect rect;}
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int WindowStyle(IntPtr window, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongW")] static extern int SetStyle(IntPtr window, int index, int style);
    [DllImport("user32.dll", SetLastError=true)] static extern bool SetWindowPos(IntPtr window, IntPtr order, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
    static bool hosted;
    static IntPtr appWindow, sidebarHost;
    static IntPtr previousFocus;
    static int savedStyle, savedExtendedStyle;
    static string slotId;
    static AutomationElement slot;
    static System.Windows.Rect previousBounds;
    static string dshImage = null;

    // The app remains at its original HWND across observe, take over and return.
    static void Park() {
        var host=sidebarHost;
        manual=false; slot=null; sidebarHost=IntPtr.Zero;
        if(!IsWindow(appWindow))return;
        ShowWindow(appWindow,0);
        if(GetParent(appWindow)!=IntPtr.Zero)SetParent(appWindow,IntPtr.Zero);
        SetStyle(appWindow,-16,savedStyle & ~0x10000000);
        SetStyle(appWindow,-20,(savedExtendedStyle & ~0x40000) | 0x80 | 0x08000000);
        // Normal-sized, nonactivating surface for PrintWindow; no taskbar button.
        SetWindowPos(appWindow,IntPtr.Zero,-30000,-30000,900,680,0x10|0x20|0x40);
        RestoreHostFocus(host);
        previousBounds=System.Windows.Rect.Empty;
    }
    static void RestoreHostFocus(IntPtr host) {
        if(host==IntPtr.Zero || GetForegroundWindow()!=host)return;
        var target=previousFocus!=IntPtr.Zero && IsChild(host,previousFocus)?previousFocus:host;
        FocusWindow(target);
    }
    static void FocusWindow(IntPtr target) {
        int pid;var hostThread=GetWindowThreadProcessId(target,out pid);
        uint here=GetCurrentThreadId();
        if(!AttachThreadInput(here,hostThread,true))return;
        try{SetFocus(target);}finally{AttachThreadInput(here,hostThread,false);}
    }
    static AutomationElement LocateSlot(string id) {
        var nameCond=new PropertyCondition(AutomationElement.NameProperty,"DSH 原生应用视图 "+id);
        var groupCond=new AndCondition(new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Group),nameCond);
        foreach(var proc in Process.GetProcessesByName("DeepSeek Harness"))using(proc){
            try{
                var w=proc.MainWindowHandle;
                if(w==IntPtr.Zero || IsIconic(w) || !IsWindowVisible(w) ||
                   proc.SessionId!=Process.GetCurrentProcess().SessionId)continue;
                string exe=proc.MainModule.FileName;
                if(!String.IsNullOrEmpty(dshImage)
                    ? !String.Equals(exe,dshImage,StringComparison.OrdinalIgnoreCase)
                    : !String.Equals(Path.GetFileName(exe),"DeepSeek Harness.exe",StringComparison.OrdinalIgnoreCase))continue;
                var root=AutomationElement.FromHandle(w);
                var element=root.FindFirst(TreeScope.Descendants,groupCond) ?? root.FindFirst(TreeScope.Descendants,nameCond);
                if(element!=null && !element.Current.IsOffscreen){sidebarHost=w;return element;}
            }catch(ElementNotAvailableException){}catch(Win32Exception){}
        }
        return null;
    }
    static bool PositionSlot() {
        if(slot==null || !IsWindow(sidebarHost) || IsIconic(sidebarHost) || slot.Current.IsOffscreen)return false;
        var box=slot.Current.BoundingRectangle;
        if(box.IsEmpty || box.Width<120 || box.Height<100)return false;
        var p=new Point{x=(int)Math.Ceiling(box.Left),y=(int)Math.Ceiling(box.Top)};
        Rect client;
        if(!ScreenToClient(sidebarHost,ref p) || !GetClientRect(sidebarHost,out client))return false;
        int x=Math.Max(0,p.x),y=Math.Max(0,p.y);
        int width=Math.Min(client.right,p.x+(int)Math.Floor(box.Width))-x;
        int height=Math.Min(client.bottom,p.y+(int)Math.Floor(box.Height))-y;
        if(width<120 || height<100)return false;
        var bounds=new System.Windows.Rect(x,y,width,height);
        if(bounds!=previousBounds){
            if(!SetWindowPos(appWindow,IntPtr.Zero,x,y,width,height,0x10|0x20|0x40))throw new Win32Exception();
            previousBounds=bounds;
        }
        return true;
    }
    static object HostedCommand(string op, System.Collections.Generic.Dictionary<string,object> req) {
        try {
            if(op=="return"){Park();return new{ok=true,manual=false};}
            if(op=="takeover"){
                slotId=Convert.ToString(req["slot"]);
                slot=LocateSlot(slotId);
                if(slot==null)throw new InvalidOperationException("请在本机 DSH 中打开当前任务的后台应用侧栏");
                var focus=new GuiInfo{size=Marshal.SizeOf(typeof(GuiInfo))};
                int hostPid;
                previousFocus=GetGUIThreadInfo(GetWindowThreadProcessId(sidebarHost,out hostPid),ref focus)?focus.focus:IntPtr.Zero;
                ShowWindow(appWindow,0);
                SetStyle(appWindow,-20,savedExtendedStyle & ~(0x08000000|0x40000));
                SetStyle(appWindow,-16,(savedStyle & ~unchecked((int)0xB1CF0000)) | 0x40000000);
                SetParent(appWindow,sidebarHost);
                if(GetParent(appWindow)!=sidebarHost)throw new Win32Exception(Marshal.GetLastWin32Error(),"Windows 未接受原生窗口内嵌");
            }else if(op!="layout" || !manual)return new{ok=false,error="请在侧栏中操作原生窗口"};
            if(!PositionSlot())throw new InvalidOperationException("侧栏已收起或尺寸不足，接管已暂停");
            if(GetForegroundWindow()==sidebarHost) {
                var focused=new GuiInfo{size=Marshal.SizeOf(typeof(GuiInfo))};
                if(GetGUIThreadInfo(0,ref focused) && focused.focus!=appWindow && !IsChild(appWindow,focused.focus))FocusWindow(appWindow);
            }
            manual=true;return new{ok=true,manual=true};
        }catch(Exception e){Park();return new{ok=false,manual=false,error=e.Message};}
    }
}
