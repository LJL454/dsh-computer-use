using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace DshGuestAgent
{
    // Both endpoints are the installed guest executable. Only the child enters the GUI loop.
    internal static class ChildChannel
    {
        [DllImport("wtsapi32.dll", SetLastError = true)]
        private static extern bool WTSGetChildSessionId(out uint id);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
        private static readonly Encoding Utf8 = new UTF8Encoding(false);

        private static void CheckPeer(uint pid, int session)
        {
            using (var self = Process.GetCurrentProcess())
            using (var other = Process.GetProcessById(checked((int)pid)))
            {
                if (other.SessionId != session || !String.Equals(other.MainModule.FileName,
                    self.MainModule.FileName, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("Unexpected peer session or executable.");
            }
        }

        internal static int Open(string mode, int peer, TextWriter error, string nonce = null)
        {
            using (var self = Process.GetCurrentProcess())
            using (var user = WindowsIdentity.GetCurrent())
            {
                int own = self.SessionId;
                if (own <= 0 || own == peer)
                    throw new IOException("Two distinct interactive Windows sessions are required.");
                string app = nonce == null ? null : mode.Substring(mode.LastIndexOf('-') + 1);
                bool serving = mode.StartsWith("--serve-", StringComparison.Ordinal);
                if (new WindowsPrincipal(user).IsInRole(WindowsBuiltInRole.Administrator)) {
                    if (app != null) return IdleTransport.StartOrdinaryPeer(peer, nonce, app, serving);
                    throw new IOException("A token without enabled Administrator membership is required.");
                }
                int parent = serving ? peer : own;
                int child = serving ? own : peer;
                string name = "dsh-computer-use-child-" + user.User.Value + "-" + parent + "-" + child;
                if (nonce != null) name += "-" + app + "-" + nonce;
                if (serving) return Serve(name, user.User, parent, error, app);

                uint actual;
                if (!WTSGetChildSessionId(out actual) || actual != (uint)child)
                    throw new IOException("WTS did not confirm the requested child session.");
                using (var scheduled = nonce == null ? null : new ScheduledEditor(parent, child, nonce, app))
                using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut,
                    PipeOptions.Asynchronous, TokenImpersonationLevel.Identification))
                {
                    pipe.Connect(nonce == null ? 3000 : 15000);
                    uint pid;
                    if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid))
                        throw new IOException("Cannot identify the child endpoint.");
                    CheckPeer(pid, child);
                    if (scheduled != null) scheduled.Dispose();
                    using (var input = new StreamReader(pipe, Utf8, false, 8192, true))
                    using (var output = new StreamWriter(Console.OpenStandardOutput(), Utf8))
                    {
                        output.AutoFlush = true;
                        string first = input.ReadLine();
                        var hello = MiniJson.Parse(first ?? "") as Dictionary<string, object>;
                        if (hello == null || !Object.Equals(hello["kind"], "hello") ||
                            Convert.ToUInt32(hello["pid"]) != pid || Convert.ToInt32(hello["sessionId"]) != child)
                            throw new IOException("Guest hello does not match the Windows pipe peer.");
                        output.WriteLine(first);
                        var receive = Task.Run(delegate {
                            string line;
                            while ((line = input.ReadLine()) != null) output.WriteLine(line);
                        });
                        var send = Task.Run(delegate { Console.OpenStandardInput().CopyTo(pipe); });
                        Task.WaitAny(receive, send);
                    }
                }
                return 0;
            }
        }

        private static int Serve(string name, SecurityIdentifier owner, int parent, TextWriter error, string app)
        {
            var acl = new PipeSecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            acl.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.FullControl, AccessControlType.Allow));
            using (var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 65536, 65536, acl))
            {
                var wait = pipe.BeginWaitForConnection(null, null);
                using (var ready = wait.AsyncWaitHandle)
                {
                    if (!ready.WaitOne(60000)) throw new IOException("No host connected within one minute.");
                    pipe.EndWaitForConnection(wait);
                }
                uint pid;
                if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid))
                    throw new IOException("Cannot confirm a local host endpoint.");
                CheckPeer(pid, parent);
                Program.DpiAwareness = GuestNative.EnableDpiAwareness();
                var identity = Identity.Probe();
                var writer = new FrameWriter(pipe);
                writer.Write(Frames.Hello(identity, Program.ProtocolVersion));
                if (app == "idle") return IdleTransport.Run(pipe, identity, parent);
                using (var gui = app == null ? null : new GuiAppSession(app))
                    return Program.RunLoop(writer, error, identity, pipe, app == null, gui);
            }
        }
    }
}
