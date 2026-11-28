const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'terminal', 'pty']);
const APP_OPERATION = /(?:后台|子会话)[\s里内]*(?:打开|启动|接管|操作|点击)|(?:打开|启动|接管|操作).{0,24}(?:在后台|子会话)/u;
const APP_TARGET = /客户端|应用|软件|浏览器|网页|B\s*站|哔哩哔哩|画图|记事本|\bIDLE\b|\.exe\b/iu;
const NO_FRONT = /后台|子会话|不抢.{0,6}(?:鼠标|焦点)|不占.{0,6}(?:屏幕|主桌面)/u;
const GUI_TASK_VERB = /打开|启动|搜索|点击|输入|接管|浏览|运行/u;
const PROCESS_OR_INPUT = /\b(?:Start-Process|Stop-Process|taskkill(?:\.exe)?|tskill(?:\.exe)?|ShowWindow(?:Async)?|SetWindowPos|SetWindowPlacement|MoveWindow|BringWindowToTop|SwitchToThisWindow|SetForegroundWindow|SetCursorPos|SendInput|SendKeys|mouse_event|keybd_event)\b/iu;

export function isBackgroundGuiRequest(text) {
  return APP_OPERATION.test(text) || (APP_TARGET.test(text) && NO_FRONT.test(text) && GUI_TASK_VERB.test(text));
}

export function isBackgroundLaunchRequest(text) {
  return /^(?:请\s*)?(?:帮我\s*)?(?:在\s*)?(?:后台|子会话)[\s里内]*(?:打开|启动)/u.test(text.trim()) &&
    !/(?:不要|别|无需|不必|禁止)\s*(?:实际\s*)?(?:打开|启动)/u.test(text);
}

export function blocksBackgroundShell(name, args, isolatedLaunch = false) {
  if (!SHELL_TOOLS.has(name)) return false;
  if (isolatedLaunch) return true;
  const command = typeof args === 'string' ? args : args?.command ?? args?.script;
  return typeof command === 'string' && PROCESS_OR_INPUT.test(command);
}
