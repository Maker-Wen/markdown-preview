# Markdown Preview

Codex 的 Markdown 预览插件（Markdown preview），支持 `.md` 和 `.markdown`，提供 KaTeX 公式、Mermaid 图表、代码高亮和目录导航。保存 Markdown 后自动更新，也可在独立浏览器阅读。

## 预览截图

实际浏览器阅读页的浅色与深色主题：

![Markdown Preview 浏览器预览，浅色主题](https://raw.githubusercontent.com/Maker-Wen/markdown-preview/main/docs/images/browser-preview-light.jpg)

![Markdown Preview 浏览器预览，深色主题](https://raw.githubusercontent.com/Maker-Wen/markdown-preview/main/docs/images/browser-preview-dark.jpg)

## 安装

需要 Node.js 22.12.0 或更新版本、Git 和支持 `plugin` 命令的 Codex CLI；`node` 必须在 `PATH` 中。市场包已携带运行依赖，无需 npm。

```sh
codex plugin marketplace add Maker-Wen/markdown-preview --ref codex/marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

更新方法见[更新说明](https://github.com/Maker-Wen/markdown-preview#更新)。本地源码安装见[开发指南](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/development.md#本地源码安装)。

## 使用

安装后打开新的 Codex 聊天，从 Markdown 文件的查看器菜单选择 **Open in ChatGPT → Markdown Preview** 。Codex 使用保存的首选查看器；选择 **Built-in** 可返回内置查看器。保存文件后自动刷新；插件更新后需重新打开预览。

## 支持范围

- 目录高亮当前章节，窄窗口选中章节后自动收起。页内跳转后可返回原处，标题旁可复制页内 Markdown 链接。
- 长表格滚动时保留表头，宽表横向滚动时可固定较短的首列。支持任务列表、代码高亮、代码块一键复制和 KaTeX 数学公式。
- 长代码在窄窗口默认折行。点击复制按钮旁的折行开关，可切回横向滚动。复制结果始终保留原有换行。
- 点击本地图片和 Mermaid 图表可放大查看。只载入文档目录及子目录内的图片，外部图片以说明文字替代。
- 在允许本地存储的同一预览环境中重开文档时，可继续上次阅读。滚回顶部会清除该文件的记录。
- 阅读和源码视图之间按段落定位，源码选区复制保留原字符与换行。
- 在支持草稿的 Codex 内嵌预览中，选中正文、源码或打开本地图片，点击「添加到对话」即可附到当前草稿。插件不会发送消息。
- 嵌入预览优先使用宿主主题、字体与配色，缺失时采用中性默认样式；独立浏览器跟随系统外观。
- 保存后自动更新正文、源码和目录，保留滚动位置、源码视图及目录设置。宿主不支持自动刷新时，页面会显示提示。
- 点击「在浏览器打开」可在系统默认浏览器从当前段落继续阅读，保留目录、公式、图表和代码高亮，并跟随当前文件保存自动刷新。请保持当前 Codex 聊天的预览服务运行。本地文件链接请返回 Codex 打开。
- 只读预览。

## 文档

- [兼容性说明](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/compatibility.md)：渲染范围、链接行为与宿主要求。
- [开发指南](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/development.md)：环境准备、测试和本地源码安装。

## 作者

[yomori](https://github.com/Maker-Wen) 维护本插件。问题和功能建议可提交到 [GitHub Issues](https://github.com/Maker-Wen/markdown-preview/issues)。

## 致谢

感谢 [Crossnote](https://github.com/shd101wyy/crossnote)、[KaTeX](https://github.com/KaTeX/KaTeX)、[Mermaid](https://github.com/mermaid-js/mermaid) 和 [Prism](https://github.com/PrismJS/prism) 的作者及贡献者。Crossnote 的许可见 [LICENSE](https://github.com/shd101wyy/crossnote/blob/develop/LICENSE.md)。
