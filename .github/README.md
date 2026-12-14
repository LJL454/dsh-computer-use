# DSH Computer Use 3.1.2

DeepSeek Harness 的 Windows 电脑操作插件。支持截图、键鼠、剪贴板、UI Automation、后台浏览器，以及通过独立 Windows 子会话运行已接入的应用。

本版已在 DSH 0.3.0-rc.1 上验证，修复启动失败、桌面端开关返回 403 及关闭后 PTC 工具仍可见的问题。

## 安装

### DSH 自定义插件市场

在 DeepSeek Harness 的「设置 → 实验性功能」启用「自定义插件市场」。打开插件市场的「发现」页，添加下面的源地址，然后搜索「电脑操作」安装。

[https://ljl454.github.io/dsh-computer-use/index.json](https://ljl454.github.io/dsh-computer-use/index.json)

### npm

适用于 Windows 10/11 x64 的 DeepSeek Harness 桌面版。先完整退出 DeepSeek Harness，再运行以下命令，安装后重新打开。

```powershell
dsh plugin --profile desktop add dsh-computer-use-ljl454@3.1.2
```

如果已经安装 `@local/dsh-computer-use`，请先在插件管理里移除该本地版，避免重复挂载。也可以下载 `dsh-computer-use-3.1.2-user.zip`，解压后在插件目录执行 `node setup.mjs`。[GitHub Release](https://github.com/LJL454/dsh-computer-use/releases/tag/v3.1.2)

## 发行文件

3.1.2 的 ZIP、npm 包和市场正式版使用同一构建，标识为 `b40cbe24d1d70bbf`。仓库也包含桌面 worker、guest agent、子会话配置工具和弹窗守卫的源码。

[功能说明](../README.md) · [安装与排障](../INSTALL.md) · [npm](https://www.npmjs.com/package/dsh-computer-use-ljl454)
