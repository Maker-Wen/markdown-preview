# 开发指南

本文说明源码环境、测试、本地安装和依赖维护。用户安装与更新见 [README](../README.md#安装)。

## 维护者文档

- [兼容性与宿主接口](compatibility.md)：文件打开、渲染与链接范围、自动刷新和浏览器预览。
- [市场分发](distribution.md)：市场构建、归档、验证与发布。
- [发布指南](releasing.md)：GitHub Release 与远程安装脚本流程。
- [插件发现与公开上架评估](plugin-discovery.md)：公开安装入口、宿主适配边界与官方目录评估。
- [领域词汇](../GLOSSARY.md)：文档快照、文档监听和浏览器预览的术语约定。

## 环境准备

- Node.js 22.12.0 或更新版本，以及 npm。
- 本地安装需要支持 `plugin` 命令的 Codex CLI；Git 来源安装还需要 Git。
- 浏览器测试需要 Chromium 或兼容的 Chrome。

以下命令均从仓库根目录执行：

```sh
npm ci --include=dev --ignore-scripts
NPM_CONFIG_ENGINE_STRICT=true npm run setup --prefix plugins/markdown-preview
```

`setup` 按服务层和 `runtime/renderer` 的两份锁文件安装依赖，包含开发依赖及可选平台依赖，并禁用安装脚本。`node_modules/` 不纳入源码版本控制。

验证最低支持版本时，使用 Node.js 22.12.0 并启用严格 engine 校验。PowerShell 可先设置 `$env:NPM_CONFIG_ENGINE_STRICT = 'true'`，再执行 `npm run setup --prefix plugins/markdown-preview`。

## 代码结构

以下路径相对于 `plugins/markdown-preview/`：

| 路径 | 职责 |
| --- | --- |
| `plugin.json`、`.codex-plugin/plugin.json` | 插件标识、版本和展示信息 |
| `mcp.json` | MCP 服务启动配置 |
| `scripts/server.cjs` | 注册文件查看器、校验宿主上下文并返回渲染结果 |
| `scripts/files.cjs` | 读取文件并校验读取期间的文件变化 |
| `scripts/watch.cjs` | 统一读取与渲染文档快照、监听保存、校验路径、按版本返回更新并回收闲置监听 |
| `scripts/browser-preview.cjs`、`scripts/browser-html.cjs` | 提供仅本机可访问的浏览器阅读页，并复用文档监听 |
| `scripts/browser.cjs`、`assets/browser-bridge.js` | 启动默认浏览器及浏览器页面的更新通信 |
| `scripts/render.cjs` | 解析 Markdown、处理本地图片并组装页面 |
| `runtime/renderer/` | 锁定的 Crossnote 渲染依赖 |
| `assets/viewer.html` | 阅读页结构与 reader 初始化 |
| `assets/reader.js` | 当前文档接收、展示、监听重连、页面暂停与恢复，以及目录、主题和源码交互 |
| `assets/navigation.js` | 当前章节跟踪、跳转提示、切换正文和源码时的阅读位置恢复 |
| `assets/outline.js` | 目录分层、分支开合、标题筛选和保存后的开合恢复 |
| `assets/reading-location.js` | 保存时按内容和出现顺序找回正文。页内返回和换窗阅读使用行摘要、代码块摘要与段内偏移。表格和代码块的横向位置、手动折行选择只在当前页面内恢复 |
| `assets/reader-copy.js` | 整份 Markdown 和页内标题链接的复制、受限时的手动复制 |
| `assets/find.js` | 按正文或源码查找，维护命中范围、高亮、计数与前后跳转 |
| `assets/draft.js` | 正文、源码和本地图片的批注目标、直接添加到草稿的操作与反馈 |
| `assets/image-viewer.js` | 本地图片和 Mermaid 图表的缩放、拖动与键盘操作 |
| `assets/table-headers.js` | 原生表格的表头吸顶、首列固定和末列对齐。`.reader-table` 负责横滚，搜索和保存定位使用它的可见范围 |
| `assets/code-copy.js` | 测量代码原始行宽，供顶层代码块扩宽、折行选择和按钮避让使用，处理复制回退 |
| `assets/appearance.js` | 宿主样式验证与应用、字体回退、宿主及系统主题选择 |
| `assets/host-bridge.js` | MCP Apps 通信、原生批注、草稿能力协商、文件及外部链接打开请求 |
| `scripts/test-mcp.cjs`、`scripts/test-browser.cjs` | 服务和浏览器回归测试 |
| `scripts/test-reader-tools.cjs` | 目录筛选和折叠、视图切换、文档信息、搜索与复制、阅读位置、跳转返回、图片缩放、表格排版与滚动、代码与触屏回归测试 |
| `scripts/test-draft.cjs` | 用模拟宿主检查正文和源码的文字选区、图片批注、直接添加到草稿、拒绝重试和跨文档切换 |
| `scripts/test-host-styles.cjs` | 真实 iframe 模拟宿主的字体、配色、主题及回退集成验证 |
| `scripts/test-watch.cjs`、`scripts/test-live-preview.cjs` | 文件监听与真实文件保存至页面更新的回归测试 |
| `scripts/test-browser-launch.cjs`、`scripts/test-browser-preview.cjs`、`scripts/test-open-browser.cjs` | 默认浏览器启动、HTTP 服务及按钮联动回归 |
| `tests/fixtures/` | 固定测试样例 |

文件访问保持只读，本地图片的真实路径必须位于文档目录内。仓库根目录的 `scripts/install.cjs` 负责源码安装，市场构建与发布工具见[市场分发](distribution.md)。

## 测试

```sh
npm test --prefix plugins/markdown-preview
npx --prefix plugins/markdown-preview playwright install chromium
npm run test:browser --prefix plugins/markdown-preview
npm run test:styles --prefix plugins/markdown-preview
npm run test:live --prefix plugins/markdown-preview
npm run test:open-browser --prefix plugins/markdown-preview
node --test tests/test-node-version.cjs tests/test-installer.cjs
node tests/test-release-package.cjs
node tests/test-remote-installer.cjs
node --test tests/test-remote-installer-powershell.cjs
git diff --check
```

已有兼容 Chromium 时，可通过 `PLAYWRIGHT_EXECUTABLE_PATH` 指定可执行文件，再运行浏览器测试。

PowerShell 远程安装器测试使用本地 ZIP 和网络夹具，需要 `pwsh`；可通过 `MARKDOWN_PREVIEW_TEST_PWSH` 指定可执行文件。未提供 PowerShell 时明确跳过；Windows CI 设置 `MARKDOWN_PREVIEW_REQUIRE_PWSH=1`，缺少该环境会失败。

服务测试覆盖 MCP 与渲染逻辑。浏览器测试覆盖图表、公式、目录、主题、源码复制、对话草稿和链接通信。宿主中的查看器选择及普通 Markdown 点击按[兼容性说明](compatibility.md)验收。市场产物测试见[市场分发](distribution.md#验证)。

本地测试用模拟宿主控制批注请求、连接时机和 `ui/message` 的响应。验收原生评论框时，还需在 Codex 内嵌预览里用临时文档检查以下操作。

1. 选中正文和源码，分别点「添加到对话」。确认评论框指向选区，分别试填评论和取消。记录当前客户端是否允许留空确认。
2. 在图片上悬停和打开大图后分别发起批注，检查目标与截图范围。取消后草稿应保持原样。
3. 在草稿中先输入一句话，按住 Shift 点击按钮直接添加原文或原图。检查原有文字仍在、附件只出现一次、对话没有自动发送。
4. 从草稿中的评论卡片重新打开批注，检查选区或图片是否仍正确。按 Esc 退出批注模式后，单击正文不应弹出评论框。

服务入口校验宿主文件上下文后，将已授权文档交给文档监听 module。该 module 统一读取、渲染和组装文档快照；浏览器首次打开和监听过期后的重开也使用同一个 `open` interface。首次打开仍先显示一次读取的内容，首轮刷新追上读取或渲染期间的保存。领域词汇见 [GLOSSARY.md](../GLOSSARY.md)。

阅读页通过 `initializeReader({ nodes, host, mermaid })` 启动 reader module。`nodes` 在文档标题进入页面前捕获；`host` 沿用宿主和浏览器两个通信 adapter。当前文档、版本接收、监听重连与异步图表完成规则由 module 私有管理。主题变化只重画当前文档的 Mermaid 图表，保留折叠块和键盘焦点。`pagehide` 暂停监听并使未完成的图表任务失效，`pageshow` 恢复监听并补绘阅读模式下的图表，不重建正文 DOM。源码模式保持当前内容和位置，返回阅读时再绘制图表。切换源码视图会使旧图表任务的错误和滚动恢复失效。reader 与图表、样式一起内联到页面，保持独立 HTML 无额外资源请求。

折叠块由 Markdown-it 的块规则逐层配对，只有成功配对且标题有效的标记才生成原生 `details`。阅读页在替换正文前记录阅读位置。`createDisclosureState` 记录源码中默认展开的块，刷新时按父级和唯一标题恢复开合状态及折叠标题焦点，并返回本次刷新的新旧块对应表。恢复焦点时使用 `preventScroll`，滚动位置由 `createReadingPosition` 统一处理。

定位先在原折叠块内查找，块无法对应时才扩大到全文。Crossnote 会给标题自动编号。渲染器根据原始行确认手写 ID，只给全文唯一的手写 ID 标记 `data-reader-fixed-id`。保存前后都有此标记且 ID 相同的标题优先匹配。其余标题、段落、列表项、代码块或表格行按同类型且前后均唯一的文字匹配，重复标题还会结合相邻正文判断。若目标已收起，刷新只定位到可见的折叠标题，用户点击目录或链接时才展开目标路径。

阅读页在正文上捕获原生 `toggle` 事件。图表的所有外层折叠块都展开时才交给 Mermaid。提交绘制前保留源码节点副本，避免连续展开多层时重复绘制。切换主题时用副本替换旧图，仍处于收起状态的图表会等到下次展开时使用新主题绘制。

刷新和跳转共用一次可取消的定位。刷新先还原阅读位置，目录和页内链接则立即滚动到标题。定位时记录实际滚动距离，暂时关闭浏览器的自动滚动锚定。跳转既等新展开的图表，也等已经开始绘制的图表。绘制完成时只在目标标题已超出视野时补一次跳转。用户滚动会取消定位，下一次跳转会替换上一次请求。旧请求结束时不能覆盖新位置或提前结束新请求。

可用[三层报告](../plugins/markdown-preview/tests/fixtures/disclosures.md)复现。在插件目录执行 `npm test` 检查渲染与异常输入，`npm run test:styles` 检查图表重绘期间的滚动和静止阅读，`npm run test:open-browser` 在模拟宿主和本机 HTTP 页面检查交互、双窗口及保存刷新。

阅读页每页调用一次同步接口 `connect(onDocument, onAppearance, onDraftReady, onFind)`，从返回值中读取适用的 `initialDocument`、`initialPosition`、`tocVisible`、`initialAppearance` 和 `surface` 字段。传入的目录设置优先于本地存储。两者均未指定时，根据窗口宽度、标题数量和滚动范围决定是否展开。自动判断不写入偏好，打开浏览器时也不传递由窗口尺寸推算的结果。是否提供 `openBrowser` 操作决定浏览器入口是否显示。

- **Codex 内嵌预览** 先绑定通知再读取初始值，读取失败时将 `Error` 交给阅读页。MCP Apps 初始化异步进行，文档可以先显示。各项能力调用共用初始化结果，页面暂停期间仍接收文档和 `hostContext` 更新。
- **全文搜索** 在页面本地使用文字范围和 CSS 自定义高亮，不改写正文或源码。宿主声明实验能力 `openai/find` 时，插件通过 `ui/openai/find` 注册，接收来自父窗口的 `ui/notifications/openai/find` 命令。模拟宿主覆盖 `open`、`next`、`previous` 和不支持该能力的情况。桌面客户端的快捷键分发仍需在实际宿主内验收。
- **添加到对话** 可选回调 `onDraftReady` 先提供检测到的原生批注操作 `comment`。宿主协商成功后，仅在支持草稿及相应内容类型时补充 `text` 或 `image`。两次通知复用同一个对象，阅读页只绑定一次事件。仅支持普通消息的宿主不会启用直接添加。
- **原生批注** 在点击时同步调用 [`document.oai.annotation.request`](https://learn.chatgpt.com/docs/annotations-extensibility#open-an-annotation-from-your-website)，传入当前选区的 `Range` 或可见的图片元素。返回 `accepted: true` 仅表示请求已受理，无法据此确认评论框已打开或评论已保存。插件不会补发 `ui/message`，也不会显示草稿添加成功。
- **独立浏览器预览** 提供文档快照、初始位置、目录设置和 `browser` 标识，使用系统主题，不触发草稿回调。

正文和源码共用一个滚动区域。切到源码时，阅读页根据渲染块对应的源码行号定位，代码块按折行前的逻辑行定位。切回正文时，如果源码没有滚动，阅读页会恢复原位置，否则会根据当前源码行定位。搜索只遍历当前视图。保存同一文件后，目录按完整的标题路径匹配分支，同级标题重复时清除有歧义的开合状态。

重新打开文档时默认从顶部开始，指定有效的标题锚点时优先跳到标题。「在浏览器打开」通过可选的 `preferences.position` 传递滚动比例、行号、行摘要和段内位置。预览服务仅在第一次生成该会话的 HTML 时加入这个位置。浏览器会展开目标所在的折叠块。

独立浏览器页面离开时，通过 `saveReloadPosition` 在当前标签页的 `sessionStorage` 中暂存一个位置。下次加载时取出并清除，仅在同一文档的 `reload` 导航中使用。刷新时保留折叠块的默认开合状态。内嵌预览和浏览器都不再从 `localStorage` 读写文档进度。

页内跳转的起点只保存在当前页面内。返回代码块时，优先用代码内容摘要找到原块，再按块内比例恢复位置。代码改变时按源码行定位。换窗阅读沿用逻辑行号，适应不同窗口的折行宽度。

appearance module 只投影使用中的标准颜色及字体变量，采用 CSS 属性验证并清除替换快照中缺失的值；字体样式解析后仅保留本地或字体 MIME 内嵌来源的 `@font-face`。宿主主题优先于系统，没有宿主主题时响应系统变化；不相关上下文更新不会重画正文。图表使用相同主题和正文字体，并等待字体加载以确定文本布局。`test:styles` 验证模拟宿主支持、回退与来源边界，不代表当前 Codex 已实际提供完整样式。

reader 处理文档锚点，并通过 host adapter 打开文件与外链。宿主 adapter 对 HTTPS 优先使用可用的 `openExternal`，其余情况通过 `ui/open-link` 请求宿主；快捷打开失败时保留原错误，不再尝试另一条打开路径。浏览器 adapter 继续通过新标签打开外链。

自动刷新通过父目录 `fs.watch` 捕获保存事件，并在界面约每秒查询时用文件元数据兜底，兼容原子替换保存。未变化时只返回版本，有变化才重新渲染；读取和渲染期间再次变化的内容会重试，成功后才发布新版本。会话闲置 5 分钟后回收；界面再次查询发现过期时，通过原文件查看工具重新建立监听。`test:live` 使用真实文件和 MCP 服务，并模拟宿主消息代理；它不能替代实际 Codex 宿主验收。

浏览器阅读页复用相同 UI 和渲染资源，通过仅绑定 `127.0.0.1` 的 HTTP 服务更新。每次打开拥有独立会话与随机地址，接口只处理该会话已经授权的文件，不接收浏览器指定的路径。浏览器会话闲置 5 分钟或 MCP 服务结束后失效，需要从插件重新打开。启动器采用独立参数调用系统默认 HTTP 浏览器；`test:open-browser` 注入启动钩子，避免测试时打开本机浏览器窗口。

## 本地源码安装

macOS / Linux：

```sh
./install.sh
```

Windows PowerShell：

```powershell
.\install.ps1
```

也可使用跨平台入口 `node scripts/install.cjs`。重跑同一命令可更新本地安装。

安装器在临时目录准备源码和生产依赖，按 `mcp.json` 中的启动命令完成 MCP 自检后注册市场并安装插件。默认安装目录为 `~/.local/share/markdown-preview/marketplace`。Codex 不接受插件把本机绝对路径用作启动命令，因此安装器保留 `node`。请确保 Codex 能从 `PATH` 找到 Node.js。

| 参数 | 用途 |
| --- | --- |
| `--source PATH` | 本地源码目录，默认为安装器所在仓库 |
| `--repo URL`、`--ref REF` | Git 来源及分支或标签 |
| `--install-dir PATH` | 市场安装的绝对路径 |
| `--codex PATH` | Codex CLI 可执行文件 |
| `--dry-run` | 检查环境并显示安装计划 |
| `--help` | 显示用法 |

安装器只替换带管理标记的目标目录。若同名市场指向其他路径，应使用原安装位置或先处理市场配置。失败时按输出提示重试；如提示遗留安装锁，确认没有安装任务后再移除。目录回滚后仍需重跑安装器核对 Codex 配置与缓存。

## 依赖维护

Crossnote 使用精确版本声明，由 `runtime/renderer/package-lock.json` 固定；服务层的 `package-lock.json` 独立维护。`npm ci` 按锁文件重建依赖。

升级前查询已发布版本，并审阅目标版本的变更：

```sh
npm view crossnote version
npm view crossnote versions --json
```

[Dependabot](../.github/dependabot.yml) 每周检查 Crossnote 更新。渲染器的 `package.json` 用 `packageManager` 指定 npm 10 生成锁文件。npm 11 和 12 在升级时可能移除 `qiniu → urllib` 所需的可选 peer 依赖，导致 Node.js 22.12.0 自带的 npm 10 无法执行 `npm ci`。调整这个版本时，请用一次实际升级验证最低支持版本和 Node.js 24 都能从锁文件安装。

手动升级时，将 `X.Y.Z` 替换为选定版本。以下命令用 Corepack 读取渲染器指定的 npm 版本。若没有 Corepack，可在使用该版本 npm 的环境中直接运行同一条 `npm install` 命令。

```sh
cd plugins/markdown-preview/runtime/renderer
corepack npm install --save-exact --ignore-scripts --package-lock-only crossnote@X.Y.Z
cd ../../../..
```

npm 10 不支持 `--min-release-age`，Dependabot 的冷却期不会通过这个参数覆盖传递依赖。审查升级 PR 时，请核对 Crossnote 的精确版本以及锁文件中新增或升级的传递依赖。服务层锁文件仅在其依赖发生变化时更新。若最低 Node.js 要求提高，同步两层包和锁文件的 `engines.node`、安装入口、文档及 CI。

重新执行环境准备和测试，并审计两层生产依赖：

```sh
npm audit --prefix plugins/markdown-preview --omit=dev
npm audit --prefix plugins/markdown-preview/runtime/renderer --omit=dev
```

重点复核 Markdown 规则、生成的 HTML、KaTeX 字体、Mermaid 资源、本地图片及链接处理，再完成 Codex 中的渲染验收。插件版本与 Crossnote 版本独立，发版流程见[发布指南](releasing.md)。

## 命名约定

- 展示名称为 **Markdown Preview** ，目录和包名称使用 `markdown-preview` 前缀。
- MCP 标识见[接口说明](compatibility.md#mcp-接口)，修改时同步清单、服务和测试。
- 测试脚本使用 `test-*.cjs`，固定样例位于 `tests/fixtures/`。
- 正式版本标签使用 `vMAJOR.MINOR.PATCH`。
