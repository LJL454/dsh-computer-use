/**
 * The process identity command（方案 P1-6 / P0-5 的 native 一半）.
 *
 * A pid is not an identity:进程号会被复用，"我以为在操作 Notepad 的那个实例"是这类事故最常见的一句话。
 * What makes an instance identifiable is the triple **pid + creation time + image path**, plus what the
 * signature says about the executable. This command reports exactly that, with each field either present
 * or explicitly `null` — never defaulted — and it never throws for a process it cannot open (a protected
 * process is an answer, not a crash).
 *
 * Reachability is the same as the other hand-written commands: `Program.cs` routes `procident` here, so no
 * generated code changes.
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Security.Cryptography.X509Certificates;

namespace DshWorker
{
    public static class ProcessIdentityCommand
    {
        public static Dictionary<string, object> Run(object args)
        {
            System.Collections.IDictionary map = args as System.Collections.IDictionary;
            Dictionary<string, object> reply = new Dictionary<string, object>();
            int pid = 0;
            if (map != null && map.Contains("pid") && map["pid"] != null)
            {
                int.TryParse(Convert.ToString(map["pid"]), out pid);
            }
            if (pid <= 0)
            {
                reply["ok"] = false;
                reply["error"] = "PROCESS_ID_REQUIRED a positive pid is required";
                return reply;
            }
            reply["ok"] = true;
            reply["pid"] = pid;
            reply["createdAt"] = null;
            reply["imagePath"] = null;
            reply["signer"] = null;
            reply["signed"] = null;
            reply["reason"] = null;
            try
            {
                using (Process process = Process.GetProcessById(pid))
                {
                    // Windows 把创建时间当作"这一次进程"的身份证：pid 复用之后它一定会变。
                    reply["createdAt"] = process.StartTime.ToUniversalTime().ToString("o");
                    try
                    {
                        reply["imagePath"] = process.MainModule == null ? null : process.MainModule.FileName;
                    }
                    catch (Exception moduleProblem)
                    {
                        reply["reason"] = "IMAGE_PATH_UNAVAILABLE " + moduleProblem.GetType().Name;
                    }
                }
            }
            catch (ArgumentException)
            {
                reply["ok"] = false;
                reply["error"] = "PROCESS_NOT_FOUND no process with that pid is running";
                return reply;
            }
            catch (Exception problem)
            {
                reply["ok"] = false;
                reply["error"] = "PROCESS_ACCESS_DENIED " + problem.GetType().Name;
                reply["reason"] = problem.Message;
                return reply;
            }

            string path = reply["imagePath"] as string;
            if (string.IsNullOrEmpty(path))
            {
                return reply;
            }
            try
            {
                // 只读签名主体：不解链、不联网。没有签名就是 signed=false，而不是"未知"。
                X509Certificate certificate = X509Certificate.CreateFromSignedFile(path);
                reply["signed"] = certificate != null;
                reply["signer"] = certificate == null ? null : certificate.Subject;
            }
            catch (Exception)
            {
                reply["signed"] = false;
            }
            return reply;
        }
    }
}
