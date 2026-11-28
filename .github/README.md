# DSH Computer Use 3.1.0

DeepSeek Harness 的 Windows 电脑操作插件。支持截图、键鼠、剪贴板、UI Automation、后台浏览器，以及通过独立 Windows 子会话运行已接入的应用。

## 安装

### DSH 自定义插件市场

在 DeepSeek Harness 的「设置 → 实验性功能」启用「自定义插件市场」。打开插件市场的「发现」页，添加下面的源地址，然后搜索「电脑操作」安装。

[https://ljl454.github.io/dsh-computer-use/index.json](https://ljl454.github.io/dsh-computer-use/index.json)

### npm

适用于 Windows 10/11 x64 的 DeepSeek Harness 桌面版。先完整退出 DeepSeek Harness，再运行以下命令，安装后重新打开。

```powershell
dsh plugin --profile desktop add dsh-computer-use-ljl454@3.1.0
```

如果已经安装 `@local/dsh-computer-use`，请先在插件管理里移除该本地版，避免重复挂载。也可以从 [GitHub Release](https://github.com/LJL454/dsh-computer-use/releases/tag/v3.1.0) 下载 `dsh-computer-use-3.1.0-user.zip`，解压后在插件目录执行 `node setup.mjs`。

## 发行文件

仓库运行文件来自 3.1.0 用户版 ZIP，发行身份为 `8f08a0cbc2871e44`。仓库也包含可通过构建清单核对的桌面 worker 和 guest agent 源码。其余原生二进制随用户版预构建包分发。

[功能说明](../README.md) · [安装与排障](../INSTALL.md) · [npm](https://www.npmjs.com/package/dsh-computer-use-ljl454)
