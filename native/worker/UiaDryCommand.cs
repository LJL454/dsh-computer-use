/**
 * `uiadry`: resolve the element a `computer_ui_action` would act on, and stop there.
 *
 * `uiact` resolves and dispatches in one step, so there was no way to ask "is this still the element I
 * planned to act on?" before sending input — which is exactly what R4's dry-validate needs. This command
 * calls the *same* resolver `uiact` uses and returns the matched rows; it never invokes a pattern, so its
 * reply can only ever describe.
 *
 * The reply always carries `dispatched: false`, so a caller that logs it cannot mistake a dry resolve for
 * an action.
 */
using System;
using System.Collections.Generic;

namespace DshWorker
{
    public static class UiaDryCommand
    {
        private static string Text(System.Collections.IDictionary map, string name)
        {
            if (map == null || !map.Contains(name) || map[name] == null) return "";
            return Convert.ToString(map[name]);
        }

        private static long Number(System.Collections.IDictionary map, string name)
        {
            long parsed;
            if (map == null || !map.Contains(name) || map[name] == null) return 0;
            return long.TryParse(Convert.ToString(map[name]), out parsed) ? parsed : 0;
        }

        public static Dictionary<string, object> Run(object args)
        {
            System.Collections.IDictionary map = args as System.Collections.IDictionary;
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["dispatched"] = false;
            long hwnd = Number(map, "hwnd");
            if (hwnd == 0)
            {
                reply["ok"] = false;
                reply["code"] = "BAD_REQUEST";
                reply["error"] = "uiadry needs a window handle";
                return reply;
            }
            object[] matched = new object[0];
            string error = "";
            try
            {
                DshUia.Engine.Dry(hwnd, Text(map, "automationId"), Text(map, "name"), Text(map, "controlType"), Text(map, "className"), (int)Number(map, "index"), out matched, out error);
            }
            catch (Exception problem)
            {
                reply["ok"] = false;
                reply["code"] = "UIADR_R_FAILED";
                reply["error"] = problem.GetType().Name + ": " + problem.Message;
                return reply;
            }
            reply["matchedCount"] = matched == null ? 0 : matched.Length;
            reply["matched"] = matched ?? new object[0];
            if (matched == null || matched.Length == 0)
            {
                reply["ok"] = false;
                reply["code"] = "WRITER_NOT_FOUND";
                reply["error"] = error == "" ? "no element matched the selector" : error;
                return reply;
            }
            if (matched.Length > 1)
            {
                reply["ok"] = false;
                reply["code"] = "WRITER_AMBIGUOUS";
                reply["error"] = matched.Length + " elements match the selector, so none of them is 'the' element";
                return reply;
            }
            reply["ok"] = true;
            reply["code"] = error == "" ? "OK" : "UIADR_ WITH_WARNING";
            reply["error"] = error;
            return reply;
        }
    }
}
