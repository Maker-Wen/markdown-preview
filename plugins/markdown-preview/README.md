# Markdown Preview

在 Codex 中预览 Markdown，保存后自动刷新。可转到浏览器阅读，或把文字和本地图片加入对话草稿。

[快速安装](#安装) · [开始使用](#使用) · [更新插件](#更新) · [查看示例](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/examples/preview-demo.md)

## 预览截图

内嵌预览优先使用 Codex 的主题和字体，缺少主题时跟随系统。浏览器预览始终跟随系统外观。

![Markdown Preview 内嵌预览，浅色主题](https://raw.githubusercontent.com/Maker-Wen/markdown-preview/main/docs/images/browser-preview-light.jpg)

<details>
<summary>查看深色主题</summary>

![Markdown Preview 内嵌预览，深色主题](https://raw.githubusercontent.com/Maker-Wen/markdown-preview/main/docs/images/browser-preview-dark.jpg)

</details>

## 功能介绍

| 使用场景 | 操作与效果 |
| --- | --- |
| 浏览长文 | 宽窗口里，多标题长文会自动展开目录。可收起章节或按标题筛选。跳转后点「返回原处」，标题旁的图标可复制页内链接。 |
| 全文搜索 | 点放大镜，或按 `⌘F` / `Ctrl+F`。用 `Enter`、`Shift+Enter` 前后查找，`Esc` 关闭。正文和源码都能搜索。 |
| 查看图文 | 顶部可展开或收起 YAML 文档信息。支持任务列表、折叠块和 KaTeX 公式。点击本地图片或 Mermaid 图表可放大。 |
| 对比表格 | 长表滚动时保留表头。宽表可左右滚动，首列较窄时自动固定。正文和表格都支持 `<br>` 换行。 |
| 对照源码 | 点「源码」高亮当前段落对应的行，点「正文」回到原来的阅读位置。 |
| 阅读代码 | 代码块显示作者标注的语言，支持高亮、折行和单独复制。 |
| 复制全文 | 点放大镜旁的复制图标，复制整份已保存的 Markdown，保留文档头、缩进和换行。 |
| 添加到对话 | 在 Codex 内嵌预览中引用正文、源码或本地图片。支持原生批注时可以附上评论，不会自动发送。 |
| 浏览器阅读 | 点击「在浏览器打开」，默认浏览器会尽量定位到当前段落。请保持 Codex 对话开启。 |
| 自动刷新 | 在编辑器中保存文档后，预览自动更新，保留阅读位置、当前视图和目录设置。 |

## 安装

需要 Node.js 22.12.0 或更高版本、Git 和支持 `plugin` 命令的 Codex CLI。请确保 `node` 在 `PATH` 中。市场包已包含运行依赖，无需 npm。

```sh
codex plugin marketplace add Maker-Wen/markdown-preview --ref codex/marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

如需从源码安装，请参阅[开发指南](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/development.md#本地源码安装)。

## 使用

1. 在 Codex 中新建对话，打开一个 `.md` 或 `.markdown` 文件。
2. 从文件的查看器菜单选择 **Open in ChatGPT → Markdown Preview** 开启预览。

Codex 会记住你的选择。在同一菜单中选择 **Built-in** 可切回内置查看器。

选中正文或源码后，点击选区旁的「添加到对话」。点开本地图片后，这个按钮在大图左上角。

如果弹出评论框，写下想法后点击对勾即可。只想把原文或原图加入草稿时，按住 Shift 点击「添加到对话」。

## 更新

依次运行以下命令，更新插件市场并安装最新版。

```sh
codex plugin marketplace upgrade markdown-preview-marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

更新后请重新打开预览或新建 Codex 对话。

## 相关文档

[兼容性说明](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/compatibility.md) · [开发指南](https://github.com/Maker-Wen/markdown-preview/blob/main/docs/development.md) · [更新日志](https://github.com/Maker-Wen/markdown-preview/blob/main/CHANGELOG.md) · [Markdown 语法示例](https://github.com/Maker-Wen/markdown-preview/blob/main/plugins/markdown-preview/tests/fixtures/markdown-sample.md)

## 作者

[yomori](https://github.com/Maker-Wen) 维护本插件。问题和功能建议可提交到 [GitHub Issues](https://github.com/Maker-Wen/markdown-preview/issues)。

## 致谢

感谢 [Crossnote](https://github.com/shd101wyy/crossnote)、[KaTeX](https://github.com/KaTeX/KaTeX)、[Mermaid](https://github.com/mermaid-js/mermaid) 和 [Prism](https://github.com/PrismJS/prism) 的作者及贡献者。本插件使用 Crossnote 渲染 Markdown，许可见 [LICENSE](https://github.com/shd101wyy/crossnote/blob/develop/LICENSE.md)。
