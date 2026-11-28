# 失败码（生成文件，请勿手改）

本文件由 `node tools/generate-docs.mjs` 从 `internal/failures.mjs` 的 `FAILURE_RULES` 生成。
代码改了而文档没重新生成时，`node tools/generate-docs.mjs --check` 会失败。

共 42 条规则。

### BACKEND_BLOCKED_BY_AV
- retry: never repeat
- next: 后端被安全软件（AMSI / Defender / AppLocker）拦住，不是插件挂载失败：不要重装插件、不要关闭 AMSI、也不要让用户长期加排除项。先确认宿主加载与工具注册是否正常；若只有 worker 起不来，按发行说明把样本（版本、文件哈希、这段原文）提交给安全厂商做误报分析。
### FRONT_NOT_TARGET
- retry: never repeat
- next: 合成键盘输入发给了前台窗口，而前台不是你要的那个窗口（通常是刚弹出了对话框）。先把它置前（computer_windows 的 focus_hwnd，或在目标窗口里点一下）再输入；不指定 into_hwnd 时插件会在回执里报告实际收到的窗口。
### FOREGROUND_REQUIRED
- retry: never repeat
- next: 没有任何窗口持有前台，键入会无处可去。先用 computer_windows 列出窗口并 focus_hwnd 置前，或用 computer_launch 打开目标，或在目标窗口里点一下，然后再输入。
### POINTER_NOT_SETTLED
- retry: the plugin may retry once; observe before repeating if it still fails
- next: 指针移动了但没在时限内停稳——输入是通的，是桌面慢或被占用（不是锁屏）。直接重试这个动作即可。
### SEND_INPUT_BLOCKED
- retry: never repeat
- next: 系统丢弃了合成输入。常见原因：工作站已锁屏、有 UAC 安全桌面弹窗、会话未连接到控制台（远程/分离）、或目标窗口以管理员身份运行而本进程不是（UIPI）。请先让桌面回到可交互状态；对提权窗口可改用 computer_ui_action 走 UIA 通道（不受 UIPI 限制）。
### SCREEN_LOCKED
- retry: never repeat
- next: 当前不可交互（锁屏或安全桌面）。请先让用户解锁，再重试。
### OUT_OF_BOUNDS
- retry: do not repeat — observe again
- next: 坐标不在虚拟桌面范围内。若你用的是缩放后的截图，记得按信封里的倍数把图像坐标换回屏幕坐标，然后重试。
### EXPIRED_FRAME
- retry: do not repeat — observe again
- next: 这张截图（frame）已经不在 worker 的登记表里了——跨重启、被淘汰，或它对应的窗口已经不存在。重新截图，用新的 frame id。
### FRAME_STALE
- retry: do not repeat — observe again
- next: 截图之后窗口移动了，投影出来的点已经不在那个窗口里——照旧点下去会打到别的地方。重新截图再点。
### FRAME_CONTENT_CHANGED
- retry: do not repeat — observe again
- next: 这张图拍下之后**界面内容自己变了**（窗口内滚动、列表刷新、页面跳转）：矩形、DPI、进程都没变，所以几何检查看不出来，但图上的像素已经不对应现在的位置了。重新截图、重新读面板，或者改成按 ref 动作（ref 每次使用前都会重新解析）。如果这个界面本来就在动（转圈、闪烁的状态、时钟），在该调用上传 verify_content: false。
### TARGET_OCCLUDED
- retry: do not repeat — observe again
- next: 投影出来的落点上面是**别的进程的窗口**——输入会送到它那里，所以一个字节都没发。这不是坐标算错，而是目标被挡住了（或被最小化、被移到别的显示器）。看一眼现在的屏幕（computer_screenshot 或 computer_windows），把目标窗口置前（focus_hwnd），或者改成按控件动作（computer_ui 拿 ref 再 computer_ui_action，UIA 动作不受遮挡影响）。
### COORDINATE_MAPPING_UNKNOWN
- retry: do not repeat — observe again
- next: 这张图到屏幕坐标的变换不确定——附件层报告了它交付的图片尺寸不一致，或者记录里缺少编码尺寸——所以插件拒绝投影而不是猜。重新截一张图再引用它的 frame，或者改成按控件动作。
### CONDITION_TIMEOUT
- retry: do not repeat — observe again
- next: 等待的条件在预算内没有成立，**依赖它的后续步骤没有执行**（默认 stop）。回执里有 nextStep（从哪一步继续）和 waits（它到底看到了什么）。要么延长 timeout_ms 再等一次，要么先自己看一眼窗口确认条件该不该成立；如果这一串本来就不依赖它，在那一步上写 on_timeout: "continue" 明确表示继续。
### FRAME_REGION_OUTSIDE_WINDOW
- retry: never repeat
- next: region 超出了那个窗口自身的范围：region 默认是**屏幕坐标**（region_space: screen），和 window 一起用时会被换算成窗口内部的矩形；如果你给的数字本来就是"窗口内坐标"，就显式写 region_space: "window"。也可以传 clip: true 只取存在的部分，或者去掉 window 让它纯粹按屏幕像素读。
### STALE_REF
- retry: do not repeat — observe again
- next: 这个 ref 已经不在 worker 的登记表里了（跨重启、来自上一个 worker 代次，或它所属的那次观察已被淘汰）——**这不代表控件消失了**。用 computer_ui 重新读一次，用新读出的 ref 再动作。
### TARGET_CHANGED
- retry: do not repeat — observe again
- next: 窗口句柄已被系统回收复用：现在这个 hwnd 属于另一个进程，不再是你读 ref 时的那个窗口。用 computer_windows 重新定位目标窗口，再重新读取并动作。
### REOBSERVE_REQUIRED
- retry: do not repeat — observe again
- next: 批次跑到一半时前台窗口变了（弹窗、菜单或导航），剩下的步骤**没有执行**——照旧跑下去会把输入送进新窗口。先用 computer_windows 看窗口列表、computer_ui 读新窗口的控件，再从回执里的 nextStep 继续；如果这一串本来就要走进某个已知窗口，用 expected_transitions 声明它（比 stop_on_window_change: false 更安全：没预料到的变化仍然会被拦住）。
### ELEMENT_UNAVAILABLE
- retry: do not repeat — observe again
- next: 没有匹配到控件。先用 computer_ui 重新观察该窗口，取当前存在的 automation_id / name 再动作；也可以放宽选择器（只用 control_type）或加大 index。
### AMBIGUOUS_APP
- retry: never repeat
- next: 这个名称同时匹配多个应用，插件不替你挑（"用得最多"不等于"你要的那个"）。回执里列出了候选：用完整显示名、可执行文件路径或命令行再调一次；想先看有哪些候选，可以用 computer_windows 或把名称写得更完整。
### AMBIGUOUS_MATCH
- retry: do not repeat — observe again
- next: 多个控件命中同一个选择器。先用 computer_ui 看清有几个匹配，再用 index 指定其中一个，或把选择器写得更精确。
### TEXT_RANGE_SPLITS_SURROGATE_PAIR
- retry: never repeat
- next: 前缀/后缀或搜索文本里含 BMP 之外的字符（emoji、罕见汉字等），而该控件按"字符"而非 UTF-16 码元计数，导致范围边界落在半个字符上。去掉 prefix/suffix 只按正文定位，或把前缀换成纯 BMP 文本。
### NOT_SELECTABLE
- retry: never repeat
- next: 该文本不在这个控件里。先用 computer_ui_action 的 get_text 读到真实内容，再按读到的原文定位。
### CARET_UNAVAILABLE
- retry: never repeat
- next: 托管回退引擎没有 TextPattern2，读不到光标位置——这是引擎能力差异，不是控件问题。设 DSH_COMPUTER_UI_ENGINE=com（默认）后重试；或者改用 select_text 看选区文本。
### ACTION_UNAVAILABLE
- retry: never repeat
- next: 该控件不支持这个动作，或它当前是禁用状态（禁用的控件会忽略动作）。computer_ui 返回的 patterns 列出了它真正支持的动作，换一个；没有任何动作可用时就退回截图加像素点击。
### TREE_UNAVAILABLE
- retry: do not repeat — observe again
- next: 该窗口没有可用的 UIA 树（少数窗口对 UIA 完全惰性）。改用 computer_screenshot 加像素点击，或先 computer_windows 确认焦点窗口。
### CLIPBOARD_BUSY
- retry: the plugin may retry once; observe before repeating if it still fails
- next: 剪贴板被其他程序短暂占用，稍后重试即可。
### RESTORE_UNSUPPORTED
- retry: never repeat
- next: 剪贴板里是这条通道无法还原的内容（图片、文件列表、富文本），而 require_restore: true 要求"要么原样放回、要么别动"。所以这次什么都没写。三个选择：去掉 require_restore 明确接受覆盖、改用 computer_type 逐字输入、或用 computer_ui_action 的 set_value 直接设值（后两者不碰剪贴板）。
### LAUNCH_FAILED
- retry: never repeat
- next: 启动失败。target 可以是可执行文件路径、PATH 里的名字、开始菜单里的显示名，或已安装应用的名称；换一种写法再试。
### CAPTURE_TOO_LARGE
- retry: never repeat
- next: 要抓的范围太大或不在虚拟桌面内。改用 scale 缩小、只抓一个显示器、或传一个更小的 region；region 会被裁剪到桌面内的部分，但完全不相交就会被拒。
### DISPLAY_UNKNOWN
- retry: never repeat
- next: 显示器序号不存在。用信封里 displays 列出的序号（0 是主显示器），或用 display: "all"。
### CAPTURE_SURFACE_UNAVAILABLE
- retry: do not repeat — observe again
- next: 这次捕获拿不到可用的像素：要么窗口什么都没画、要么桌面没给像素（截图全同色）。换个方式——用 region 抓同一块区域、把窗口置前再试，或者（如果是 require=window 拒的）去掉 require 让它回退到屏幕捕获。
### WINDOW_MINIMIZED
- retry: never repeat
- next: 窗口已最小化。可先用 focus、computer_windows({ focus_hwnd }) 或 computer_ui_action（control_type Window、action restore）恢复窗口后重试。
### WINDOW_GONE
- retry: do not repeat — observe again
- next: 这个 hwnd 已经不是一个可用窗口（被关闭、被销毁，或还没有可用的矩形）。用 computer_windows 重新列一次，用当前存在的句柄。
### WINDOW_REUSED
- retry: do not repeat — observe again
- next: 窗口句柄已被另一个进程或进程实例复用。用 computer_windows 重新找到目标窗口，再使用它当前的句柄。
### WINDOW_LIST_UNAVAILABLE
- retry: do not repeat — observe again
- next: 无法读取窗口列表。重新调用 computer_windows，核实目标窗口后再操作。
### DISPLAY_TOPOLOGY_CHANGED
- retry: do not repeat — observe again
- next: 截图之后显示器布局变了（分辨率、缩放或显示器数量），那张图的坐标已经不能映射到现在的屏幕。重新截图再点。
### DPI_CHANGED
- retry: do not repeat — observe again
- next: 截图之后这个窗口（或整个系统）的 DPI 缩放变了——窗口矩形可能一点没动，但图上的像素已经不再对应同一个物理位置（最常见的原因是窗口被拖到了另一台缩放比不同的显示器）。重新截图再点。
### BAD_REQUEST
- retry: never repeat
- next: 参数不合法：按报错里列出的取值修正后重发。
### TIMEOUT
- retry: the plugin may retry once; observe before repeating if it still fails
- next: 后端超时并已被重启。这个动作**不是只读的**：它可能已经发生，也可能没有——**不要直接重发**。先用 computer_ui 或 computer_screenshot 看一眼现在的状态，确认没有生效再重试。
### CANCELLED
- retry: never repeat
- next: 这次调用被取消了（用户关掉了开关、点了停止，或会话被中断）。取消发生在哪一步并不确定：已经发出的动作可能已经生效。先观察屏幕确认状态，再决定要不要继续——不要因为"被取消"就认为什么都没发生。
### UNKNOWN_OUTCOME
- retry: do not repeat — observe again
- next: 这一步是否已经作用到桌面上，无法从失败本身判断。先观察（computer_ui / computer_screenshot），再决定重发还是继续。
### HELPER_UNAVAILABLE
- retry: the plugin may retry once; observe before repeating if it still fails
- next: 后端进程不可用，重试会自动重启它。
