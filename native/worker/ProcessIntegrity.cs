using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
namespace DshWorker {
static class ProcessIntegrity {
 [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
 [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int required);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 public static int Read() {
  IntPtr token;
  using (var p=Process.GetCurrentProcess()) if(!OpenProcessToken(p.Handle,8,out token)) throw new System.ComponentModel.Win32Exception();
  try {
   int size; GetTokenInformation(token,25,IntPtr.Zero,0,out size);
   IntPtr buffer=Marshal.AllocHGlobal(size);
   try {
    if(!GetTokenInformation(token,25,buffer,size,out size)) throw new System.ComponentModel.Win32Exception();
    var sid=new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
    return int.Parse(sid.Substring(sid.LastIndexOf('-')+1));
   } finally { Marshal.FreeHGlobal(buffer); }
  } finally { CloseHandle(token); }
 }
 public static void RequireDesktopAccess() {
  if(Read()<8192) throw new InvalidOperationException("[WORKER_LOW_INTEGRITY] Native backend inherited Low integrity from its executable directory. Install its runtime in a normal per-user application directory; Low integrity cannot write ordinary screenshots or control Medium integrity windows. No input was sent.");
 }
}
}
