# Markdown Preview

Markdown Preview 为 Codex 提供 Markdown 预览（Markdown preview），支持 `.md` 和 `.markdown`。在 Codex 文件标签页阅读文档，也可打开独立浏览器预览；保存 Markdown 后，正文、源码和目录自动更新。渲染基于 [Crossnote](https://github.com/shd101wyy/crossnote)。

## 功能

- 目录随滚动标出当前章节，窄窗口选中章节后自动收起。跳转后可一键返回原处，标题旁可复制页内 Markdown 链接。
- 长表格保留表头，宽表横向滚动时可固定较短的首列。支持任务列表、代码语法高亮、长行折行和一键复制。
- 点击本地图片或 Mermaid 图表可放大查看。支持 KaTeX 数学公式、本地文件和外部链接。
- 切换到源码时标出对应行，返回阅读时跟随查看的位置。支持源码选区复制。
- 在支持草稿的 Codex 内嵌预览中，选中文字或打开本地图片，点击[「添加到对话」](docs/compatibility.md#添加到对话)即可附到当前草稿，由你确认发送。
- 嵌入预览优先使用宿主提供的主题、字体与配色，缺失时使用中性默认样式。
- 保存后更新预览，保留阅读位置、源码视图和目录设置。在同一预览环境中重开文档时可[继续上次阅读](docs/compatibility.md#继续上次阅读)。
- 点击「在浏览器打开」即可从当前段落继续阅读，适合分屏或换到另一块屏幕。
- 只读预览。

## 预览截图

以下截图展示实际浏览器阅读页，包含目录导航、KaTeX 公式、Mermaid 图表和代码高亮。

![Markdown Preview 浏览器预览，浅色主题](docs/images/browser-preview-light.jpg)

![Markdown Preview 浏览器预览，深色主题](docs/images/browser-preview-dark.jpg)

## 安装

推荐通过 Codex 插件市场安装。需要 Node.js 22.12.0 或更新版本、Git 和支持 `plugin` 命令的 Codex CLI；`node` 必须在 `PATH` 中。市场包已携带运行依赖，无需 npm。

```sh
codex plugin marketplace add Maker-Wen/markdown-preview --ref codex/marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

需要从本地源码安装时，见[开发指南](docs/development.md#本地源码安装)。

## 更新

需要检查已注册市场并安装更新时，执行：

```sh
codex plugin marketplace upgrade markdown-preview-marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

插件更新后重新打开预览；已有页面不保证立即载入新的插件代码。

## 使用

安装后打开新的 Codex 聊天，在 Markdown 文件的查看器菜单中选择 **Open in ChatGPT → Markdown Preview** 。Codex 使用保存的首选查看器；选择 **Built-in** 可返回内置查看器。

## 使用范围

- 本地图片仅从文档目录及其子目录读取；外部图片以说明文字替代。
- 保存文件后自动刷新预览；宿主不支持自动刷新时，页面会显示提示。
- 点击“在浏览器打开”可在默认浏览器阅读，并跟随当前文件保存自动刷新；使用时保持 Codex 聊天开启。

## 文档

- [兼容性说明](docs/compatibility.md)：渲染范围、链接行为与宿主要求。
- [开发指南](docs/development.md)：环境准备、测试和本地源码安装。
- [更新日志](CHANGELOG.md)与 [Markdown 示例](plugins/markdown-preview/tests/fixtures/markdown-sample.md)。

## 作者

[yomori](https://github.com/Maker-Wen) 维护本插件。问题和功能建议可提交到 [GitHub Issues](https://github.com/Maker-Wen/markdown-preview/issues)。

## 致谢

感谢 [Crossnote](https://github.com/shd101wyy/crossnote)、[KaTeX](https://github.com/KaTeX/KaTeX)、[Mermaid](https://github.com/mermaid-js/mermaid) 和 [Prism](https://github.com/PrismJS/prism) 的作者及贡献者。Crossnote 的许可见 [LICENSE](https://github.com/shd101wyy/crossnote/blob/develop/LICENSE.md)。
