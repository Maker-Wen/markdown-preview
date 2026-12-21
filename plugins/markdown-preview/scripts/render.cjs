'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { AsyncLocalStorage } = require('node:async_hooks');
const { readRegularFile } = require('./files.cjs');
const crossnotePath = require.resolve('crossnote', { paths: [path.join(__dirname, '../runtime/renderer')] });
const { Notebook, MarkdownEngine, HeadingIdGenerator, utility } = require(crossnotePath);
const cheerio = require(require.resolve('cheerio', { paths: [path.dirname(crossnotePath)] }));
const build = utility.getCrossnoteBuildDirectory();
const notebooks = new Map();
const renderContext = new AsyncLocalStorage();
const escape = value => String(value).replace(/[&<>"']/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x]));
const imageTypes = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml'
};

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

async function localFile(file, root) {
  if (!inside(root, path.resolve(file))) throw new Error('资源不在当前文档目录内。');
  const real = await fs.realpath(file);
  if (!inside(root, real)) throw new Error('资源链接指向当前文档目录之外。');
  return real;
}
// The callback is process-wide: keep it independent of the active document.
utility.useExternalAddFileProtocolFunction(file => pathToFileURL(file).href);

// Read one opening tag, consuming quoted values as a unit. Only the presence
// of a real open attribute survives; no author-supplied markup is forwarded.
function readTag(line, tag) {
  if (line.slice(0, tag.length + 1).toLowerCase() !== '<' + tag) return null;
  const part = /[ \t]*>|[ \t]+([a-z_:][\w:.-]*)(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/iy;
  part.lastIndex = tag.length + 1;
  let open = false;
  let match;
  while ((match = part.exec(line))) {
    if (!match[1]) return { open, rest: line.slice(part.lastIndex).trim() };
    if (match[1].toLowerCase() === 'open') open = true;
  }
  return null;
}

// Split only the delimiters out of HTML blocks. Markdown-it still parses the
// body, so a closing tag inside a code fence is never a delimiter.
function detailsBlock(state, start, end, silent) {
  if (silent || state.level !== 0 || state.sCount[start] >= 4) return false;
  const offset = state.bMarks[start] + state.tShift[start];
  if (state.src[offset] !== '<') return false;
  const line = state.src.slice(offset, state.eMarks[start]).trimEnd();
  const details = readTag(line, 'details');
  if (!details && !/^<\/details>$/i.test(line)) return false;
  let next = start + 1;
  let title;
  if (details) {
    const row = details.rest ? start : state.skipEmptyLines(next);
    if (row < end && state.sCount[row] < 4) {
      const heading = details.rest || state.src.slice(state.bMarks[row], state.eMarks[row]).trim();
      const summary = readTag(heading, 'summary');
      if (summary && /<\/summary>$/i.test(summary.rest)) {
        title = summary.rest.slice(0, -'</summary>'.length).trim();
        next = row + 1;
      }
    }
  }

  // Start escaped and promote only a matched pair. An unclosed parent
  // must not invalidate an independent pair further down the document.
  const stack = state.readerDetails ??= [];
  const token = state.push('html_block', '', 0);
  token.map = [start, next];
  token.content = state.getLines(start, next, state.blkIndent, true);
  state.line = next;
  if (details) {
    stack.push({ opening: token, title, open: details.open });
  } else if (stack.length) {
    const { opening, title, open } = stack.pop();
    // A titleless block owns its closing marker, even inside a valid parent.
    if (!title) return true;
    opening.type = 'reader_details_open';
    opening.meta = { open };
    opening.content = title;
    token.type = 'reader_details_close';
  }
  return true;
}

async function notebookFor(root) {
  if (notebooks.has(root)) return notebooks.get(root);
  const deny = async () => { throw new Error('文档预览只读。'); };
  const notebook = await Notebook.init({ notebookPath: pathToFileURL(root).href, fs: {
    readFile: async (file, encoding = 'utf8') => fs.readFile(await localFile(file, root), encoding),
    exists: async file => !path.relative(root, file).split(path.sep).includes('.crossnote') && !!(await localFile(file, root).catch(() => null)),
    stat: async file => fs.stat(await localFile(file, root)), readdir: async () => [],
    writeFile: deny, mkdir: deny, unlink: deny
  }, config: {
    enableScriptExecution: false, enableHTML5Embed: false, enableWikiLinkSyntax: false,
    alwaysShowBacklinksInPreview: false, enableEmojiSyntax: false,
    mathRenderingOption: 'KaTeX', katexConfig: { trust: false, strict: 'warn' },
    mermaidConfig: { securityLevel: 'strict' },
    parserConfig: { onWillParseMarkdown: async text => {
      const marker = renderContext.getStore();
      // Crossnote imports standalone images/wiki embeds as well as @import directives.
      // Hide imports everywhere, including HTML comments, until preprocessing has finished.
      return text.replace(/<!--(?=\s+@import\b)/g, '<' + marker + '!--')
        .replace(/@import\b/g, '@' + marker + 'import')
        .replaceAll('![[', '!' + marker + '[[')
        .replace(/^([^\S\n]*(?:>+[^\S\n]?)*[^\S\n]*)(!\[)/gm,
        (_, prefix, opening) => prefix + opening[0] + marker + opening.slice(1));
    } }
  } });
  const renderMarkdown = notebook.renderMarkdown;
  notebook.renderMarkdown = function (text, options) {
    // Restore our unique marker before Markdown parses code, entities, escapes or attributes.
    // The context belongs to this render, even when the cached notebook renders concurrently.
    return renderMarkdown.call(this, text.replaceAll(renderContext.getStore(), ''), options);
  };
  notebook.md.block.ruler.before('html_block', 'reader-details', detailsBlock);
  notebook.md.renderer.rules.reader_details_open = (tokens, i) =>
    (tokens[i].meta.open ? '<details open>' : '<details>') +
    '<summary data-source-line="' + tokens[i].map[1] + '">' + escape(tokens[i].content) + '</summary>\n';
  notebook.md.renderer.rules.reader_details_close = () => '</details>\n';
  const validateLink = notebook.md.validateLink;
  notebook.md.validateLink = href => /^file:\/\/(?:\/|localhost\/)/i.test(href) || validateLink(href);
  const linkOpen = notebook.md.renderer.rules.link_open;
  notebook.md.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    // Crossnote rewrites local hrefs; keep the Markdown target until we resolve it ourselves.
    tokens[index].attrSet('data-reader-href', tokens[index].attrGet('href'));
    return linkOpen ? linkOpen(tokens, index, options, env, renderer) : renderer.renderToken(tokens, index, options);
  };
  notebook.md.core.ruler.push('readonly-fences', state => {
    for (const token of state.tokens) {
      if (token.type === 'fence' || token.type === 'colon_fence') {
        const language = (token.info.trim().match(/^[a-zA-Z0-9_-]+/) || ['text'])[0];
        // Use the parser's own location, never a source-line attribute from the file.
        const line = token.map[0] + 1;
        const options = language === 'mermaid' ? '' : 'code_block=true ';
        token.info = `${language} {${options}data-source-line="${line}"}`;
      } else if (token.type === 'code_block') {
        token.attrSet('data-source-line', String(token.map[0] + 1));
      } else if (token.type === 'colon_div_open') token.info = '';
    }
  });
  notebook.md.renderer.rules.html_block = (tokens, i) => /^<p data-source-line="\d+" class="empty-line final-line end-of-document" style="margin:0;"><\/p>\s*$/.test(tokens[i].content) ? '' : escape(tokens[i].content);
  notebook.md.renderer.rules.html_inline = (tokens, i) => {
    const html = tokens[i].content;
    if (/^<input type="checkbox" class="task-list-item-checkbox"(?: data-source-line="\d+")?\s*(?:checked)?>$/.test(html)) return html.replace('>', ' disabled>');
    return /^<\/?span>$/.test(html) ? html : escape(html);
  };
  notebooks.set(root, notebook);
  return notebook;
}

// Crossnote emits the same HTML id for an authored anchor and an automatic slug.
// Only trust an ID confirmed by the original heading's trailing attributes.
function hasExplicitId(line, id) {
  const attributes = line?.match(/\{([^{}]*)\}\s*$/)?.[1];
  if (!attributes) return false;
  const fields = attributes.match(/(?:[^\s,"']+|"[^"]*"|'[^']*')+/g);
  return fields?.some(field => field === '#' + id || field === 'id=' + id
    || field === 'id="' + id + '"' || field === "id='" + id + "'");
}

async function render(file, text) {
  const root = path.dirname(file);
  const notebook = await notebookFor(root);
  const engine = new MarkdownEngine({ notebook, filePath: file });
  // An absent format-character sequence survives preprocessing without changing heading slugs.
  // Exclude raw and single-pass decoded sequences, so restoration cannot eat authored entities.
  const decodedText = notebook.md.utils.unescapeAll(text);
  let marker = '\u2063'.repeat(16);
  while (text.includes(marker) || decodedText.includes(marker)) marker += marker;
  // Crossnote treats an empty string as a request to reread its file.
  const result = await renderContext.run(marker, () => engine.parseMD(text === '' ? '\n' : text, {
    isForPreview: true, useRelativeFilePath: false,
    hideFrontMatter: false, runAllCodeChunks: false, triggeredBySave: false, vscodePreviewPanel: {} }));
  // Front matter tables can bypass renderMarkdown.
  const $ = cheerio.load(result.html.replaceAll(marker, ''), {}, false);
  for (const img of $('img').toArray()) {
    const src = $(img).attr('src') || '';
    try {
      if (!src.startsWith('file:')) throw new Error('外部图片暂未载入');
      // Crossnote emits a properly encoded file URL; decode exactly once to preserve literal % sequences.
      const imagePath = await localFile(fileURLToPath(src), root);
      const type = imageTypes[path.extname(imagePath).toLowerCase()];
      if (!type) throw new Error('不支持此图片格式');
      const bytes = await readRegularFile(imagePath);
      $(img).attr('src', `data:${type};base64,${bytes.toString('base64')}`).removeAttr('srcset');
    } catch (error) {
      const reason = error.code ? '无法读取' : error.message;
      $(img).replaceWith($('<span class="image-unavailable"></span>')
        .text(`[${$(img).attr('alt') || '图片'}：${reason}]`));
    }
  }
  // Only generated markup reaches the widget. Authored HTML is escaped above.
  $('script,iframe,object,embed,form,base,link,meta').remove();
  // Keep compact labels and inline commands together. Long headers and paths
  // must still be able to wrap, even in a narrow preview.
  for (const node of $('th, td, p > code, td > code').toArray()) {
    const text = $(node).text();
    const value = text.length <= 18 && /^(?:[+-]?\d[\d,.]*\s*(?:[a-z%]+|毫秒|秒|分钟|小时|天)|\d{4}\s*年\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?|\d{4}[-/]\d{1,2}[-/]\d{1,2})$/i.test(text);
    const short = node.tagName === 'td' ? text.length <= 5 || value
      : text.length <= 8 || /^[\x20-\x7e]{1,18}$/.test(text);
    if (short) $(node).attr('data-reader-short', '');
  }
  const idCounts = new Map();
  for (const element of $('*').toArray()) {
    const id = element.attribs.id;
    if (id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
    for (const key of Object.keys(element.attribs || {})) {
      if (/^on/i.test(key) || key === 'srcdoc' || key === 'data-reader-fixed-id') $(element).removeAttr(key);
    }
  }
  for (const a of $('a[href]').toArray()) {
    const link = $(a);
    const href = link.attr('data-reader-href') ?? link.attr('href');
    link.removeAttr('data-reader-href').removeAttr('data-file-path').removeAttr('data-link-error');
    try {
      if (href.startsWith('#') || /^(https?:\/\/|mailto:)/i.test(href)) {
        link.attr('href', href);
      } else {
        if (/^[/\\]{2}/.test(href)) throw new Error('暂不支持网络共享路径。');
        const url = new URL(href, pathToFileURL(file));
        if (url.protocol !== 'file:') throw new Error('暂不支持此链接类型。');
        const target = fileURLToPath(url);
        if (/[\x00-\x1f\x7f]/.test(target) || !path.isAbsolute(target)) throw new Error('文件链接的路径无效。');
        if (target === file && url.hash) link.attr('href', url.hash);
        else {
          link.attr('href', url.href).attr('data-file-path', target);
          if (url.hash) link.attr('title', '打开目标文件；暂不定位到文件内的标题。');
        }
      }
    } catch (error) {
      link.attr('href', '#').attr('data-link-error', error.code ? '文件链接的路径无效。' : error.message);
    }
  }
  // Crossnote's tocHTML includes raw heading HTML. Build link labels as text instead.
  const toc = $('<div class="md-toc"></div>');
  const lines = text.split('\n');
  const used = new Set();
  const slugs = new HeadingIdGenerator();
  for (const heading of $('h1,h2,h3,h4,h5,h6').toArray()) {
    let id = $(heading).attr('id');
    const line = lines[Number($(heading).attr('data-source-line')) - 1];
    // Setext headings can lack an ID. Give them and repeated authored IDs
    // distinct destinations without taking any existing anchor away.
    if (!id || used.has(id)) {
      const base = slugs.generateId($(heading).text()) || 'section';
      id = base;
      for (let n = 1; idCounts.has(id) || used.has(id); n++) id = base + '-' + n;
      $(heading).attr('id', id);
    } else if (idCounts.get(id) === 1 && hasExplicitId(line, id)) {
      $(heading).attr('data-reader-fixed-id', '');
    }
    used.add(id);
    toc.append($('<a class="md-toc-link"></a>').attr('href', '#' + encodeURIComponent(id))
      .attr('data-level', heading.tagName.slice(1)).text($(heading).text()));
    $(heading).append('<button type="button" class="copy-heading" aria-label="复制标题链接" title="复制标题链接（Markdown）"></button>');
  }
  return { html: $.html(), toc: toc.children().length ? $.html(toc) : '' };
}

async function viewerHtml({ hostBridge: suppliedBridge } = {}) {
  const template = await fs.readFile(path.join(__dirname, '../assets/viewer.html'), 'utf8');
  let katex = await fs.readFile(path.join(build, 'dependencies/katex/katex.min.css'), 'utf8');
  const fonts = [...new Set([...katex.matchAll(/url\((fonts\/[^)]+\.woff2)\)/g)].map(x => x[1]))];
  for (const font of fonts) {
    const data = await fs.readFile(path.join(build, 'dependencies/katex', font));
    katex = katex.replaceAll(`url(${font})`, `url(data:font/woff2;base64,${data.toString('base64')})`);
  }
  // Drop fallback font URLs: every supported Codex browser supports the embedded WOFF2 fonts.
  katex = katex.replace(/,url\(fonts\/[^)]+\) format\("[^"]+"\)/g, '');
  const styles = ['styles/prism_theme/github.css', 'styles/markdown-it-admonition.css', 'styles/markdown-it-callout.css'];
  const css = (await Promise.all(styles.map(file => fs.readFile(path.join(build, file), 'utf8')))).join('\n') + katex;
  const mermaid = await fs.readFile(path.join(build, 'dependencies/mermaid/mermaid.min.js'), 'utf8');
  const hostBridge = suppliedBridge ?? await fs.readFile(path.join(__dirname, '../assets/host-bridge.js'), 'utf8');
  const parts = ['navigation', 'reading-location', 'code-copy', 'heading-copy', 'image-viewer', 'table-headers', 'draft', 'reader'];
  const reader = (await Promise.all(parts.map(name =>
    fs.readFile(path.join(__dirname, '../assets/' + name + '.js'), 'utf8')))).join('\n');
  const appearance = await fs.readFile(path.join(__dirname, '../assets/appearance.js'), 'utf8');
  return template.replace('/* BUNDLED_STYLES */', () => css.replace(/<\/style/gi, '<\\/style'))
    .replace('/* BUNDLED_HOST_BRIDGE */', () => hostBridge.replace(/<\/script/gi, '<\\/script'))
    .replace('/* BUNDLED_MERMAID */', () => mermaid.replace(/<\/script/gi, '<\\/script'))
    .replace('/* BUNDLED_APPEARANCE */', () => appearance.replace(/<\/script/gi, '<\\/script'))
    .replace('/* BUNDLED_READER */', () => reader.replace(/<\/script/gi, '<\\/script'));
}
module.exports = { render, viewerHtml };
