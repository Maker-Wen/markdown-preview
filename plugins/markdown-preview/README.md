# Markdown Preview 插件市场

在 Codex 中预览 Markdown，保存后自动刷新。可转到浏览器阅读，或把文字和本地图片加入对话草稿。

支持目录导航、表格、代码高亮、KaTeX 公式、Mermaid 图表和源码对照。[查看截图与完整说明](https://github.com/Maker-Wen/markdown-preview#readme)

## 安装

需要 Node.js 22.12.0 或更高版本、Git 和支持 `plugin` 命令的 Codex CLI。请确保 `node` 在 `PATH` 中。市场包已包含运行依赖，无需 npm。

```sh
codex plugin marketplace add Maker-Wen/markdown-preview --ref codex/marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

## 使用

1. 在 Codex 中新建对话，打开一个 `.md` 或 `.markdown` 文件。
2. 从文件的查看器菜单选择 **Open in ChatGPT → Markdown Preview** 开启预览。

Codex 会记住你的选择。在同一菜单中选择 **Built-in** 可切回内置查看器。

- 在 Codex 内嵌预览中，选中正文、源码或打开本地图片，点击「添加到对话」。支持原生批注时可附上评论，按住 Shift 点击可直接将原文或原图加入草稿，不会自动发送。
- 点击「在浏览器打开」，默认浏览器会尽量定位到当前段落。请保持 Codex 对话开启。
- 内嵌预览优先使用 Codex 的主题和字体，缺少主题时跟随系统。浏览器预览始终跟随系统外观。

## 更新

依次运行以下命令，更新插件市场并安装最新版。

```sh
codex plugin marketplace upgrade markdown-preview-marketplace
codex plugin add markdown-preview@markdown-preview-marketplace
```

更新后请重新打开预览或新建 Codex 对话。

## 分发信息

版本：`0.1.0+marketplace.b2a8a4c5e93416e6` · [源码与文档](https://github.com/Maker-Wen/markdown-preview/tree/15e71302e51170af2cb45825456a7bd9eb237a6b)

由 [yomori](https://github.com/Maker-Wen) 维护。市场包包含运行依赖和上游许可证材料。
