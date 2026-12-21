'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');
const { render, viewerHtml } = require('./render.cjs');
const { createDocumentWatches } = require('./watch.cjs');

let browser, directory, template, watches;
const origin = 'https://reader.test';
const viewport = { width: 390, height: 540 };
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const top = locator => locator.evaluate(node =>
  node.getBoundingClientRect().top - node.closest('main').getBoundingClientRect().top);
const scrollTo = locator => locator.evaluate(node => node.scrollIntoView({ behavior: 'instant' }));
const paragraphs = size => Array.from({ length: size }, (_, i) =>
  '第 ' + i + ' 段。保存文章后，在离线状态下也可以阅读内容和添加笔记。\n\n').join('');

before(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-reader-')));
  watches = createDocumentWatches({ render });
  template = await viewerHtml();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined });
});

after(async () => {
  await browser?.close();
  watches?.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

async function preview(t, text, options = {}) {
  const context = await browser.newContext({ viewport, offline: true, reducedMotion: 'reduce', ...options });
  const errors = [], requests = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
  });
  const pages = new Map();
  await context.route('**/*', route => {
    const document = pages.get(route.request().url());
    if (!document) {
      requests.push(route.request().url());
      return route.abort();
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: template.replace('<script>',
      () => '<script>window.openai={toolOutput:' + JSON.stringify(document).replace(/</g, '\\u003c') + '}</script><script>') });
  });
  const open = async (markdown, folder = 'a', hash = '', size = viewport) => {
    const name = 'guide.md';
    const dir = path.join(directory, folder);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    await fs.writeFile(file, markdown);
    const resourceUri = 'codex-resource://opaque-' + pages.size;
    // These pages receive snapshots directly. Polling without a parent host
    // would insert a refresh error while a link is being clicked.
    const { watchId, ...snapshot } = await watches.open({ path: file, name, resourceUri });
    watches.release(watchId);
    const url = origin + '/' + pages.size;
    pages.set(url, snapshot);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize(size);
    await page.goto(url + hash);
    await page.locator('#content').waitFor();
    await settle(page);
    return page;
  };
  return { page: await open(text), open };
}

async function saveDocument(page, text) {
  const next = await render(path.join(directory, 'a/guide.md'), text);
  await page.evaluate(update => {
    const toolOutput = { ...window.openai.toolOutput, ...update };
    window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { toolOutput } } }));
  }, { ...next, text, bytes: Buffer.byteLength(text), revision: 2 });
}

test('Heading copy round-trips Markdown, distinct anchors and manual selection without sharing the host URL', async t => {
  const heading = '## 记录 [甲] 与 **乙** (A)\n\n';
  const text = '# 目录\n\n标题\n---\n\n' + heading + paragraphs(15) + heading
    + '### 结尾 {#part(1)}\n\n' + paragraphs(12);
  const { page, open } = await preview(t, text);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async value => { window.copied = value; }
    } });
    document.execCommand = () => false;
  });
  const second = page.locator('h2').last();
  const button = second.getByRole('button', { name: '复制标题链接' });
  await button.press('Enter');
  await page.locator('#heading-feedback').getByText('已复制标题链接').waitFor();
  const link = await page.evaluate(() => window.copied);
  assert.equal(link, '[记录 \\[甲\\] 与 乙 (A)](#' + encodeURIComponent(await second.getAttribute('id')) + ')');
  assert.notEqual(await second.getAttribute('id'), await page.locator('h2').nth(1).getAttribute('id'));
  assert.equal(await page.locator('h2').first().getAttribute('id'), '标题');
  assert.equal(await page.locator('#source').textContent(), text);
  assert.doesNotMatch(link, /reader\.test|codex-resource|guide\.md/);
  const pasted = await open(link + '\n\n' + text, 'paste');
  await pasted.locator('#content p a').first().click();
  assert.ok(Math.abs(await top(pasted.locator('h2').last()) - 20) < 1);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied'); }; });
  await page.locator('h3 button').click();
  const field = page.locator('#heading-link input');
  await field.waitFor();
  assert.equal(await field.inputValue(), '[结尾](#part%281%29)');
  assert.ok(await field.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length));
  await page.keyboard.press('Escape');
  assert.equal(await field.isVisible(), false);
});

test('Return is a single in-document step and ignores failed links, new files and direct fragments', async t => {
  const text = '# 开头\n\n[坏链接](#missing)\n\n' + paragraphs(16)
    + '[原始链接](#目标)\n\n' + paragraphs(18) + '## 目标\n\n[下一跳](#尾声)\n\n'
    + paragraphs(26) + '## 尾声\n\n' + paragraphs(20);
  const { page, open } = await preview(t, text);
  const back = page.getByRole('button', { name: '返回原处' });
  const start = page.getByRole('link', { name: '原始链接' });
  const jump = page.getByRole('link', { name: '下一跳' });
  const height = () => page.locator('header').evaluate(node => node.offsetHeight);
  const browserButton = () => page.locator('#open-browser').evaluate(node => ({
    left: node.getBoundingClientRect().left,
    arrow: getComputedStyle(node, '::after').content !== 'none',
  }));
  const scroll = () => page.locator('main').evaluate(node => node.scrollTop);
  await page.getByRole('link', { name: '坏链接' }).click();
  assert.equal(await back.isVisible(), false);
  for (const width of [250, 260, 280, 301, 315, 316, 320, 336, 337, 390, 900]) {
    await page.setViewportSize({ width, height: 530 });
    await scrollTo(start);
    const before = await scroll(), initialHeight = await height();
    const initialButton = await browserButton();
    assert.equal(initialButton.arrow, width > 315);
    await start.press('Enter');
    await back.waitFor();
    assert.equal((await back.innerText()).trim(), '返回原处');
    assert.equal(await back.locator('svg').isVisible(), width > 336);
    assert.deepEqual(await browserButton(), initialButton);
    assert.equal(await height(), initialHeight, 'Toolbar height changed at ' + width + 'px');
    assert.ok(Math.abs(await top(page.locator('article h2').first()) - 20) < 1);
    await back.press('Enter');
    assert.equal(await scroll(), before);
    assert.equal(await back.isVisible(), false);
    assert.ok(await start.evaluate(el => document.activeElement === el));
  }
  await start.click();
  const middle = await scroll();
  await page.getByRole('button', { name: '查看源码' }).click();
  assert.ok(await back.isVisible());
  await page.getByRole('button', { name: '查看正文' }).click();
  assert.ok(await page.getByRole('button', { name: '查看源码' }).isVisible());
  assert.equal(await scroll(), middle);
  await jump.click();
  assert.ok(Math.abs(await top(page.locator('article h2').last()) - 20) < 1);
  await back.click();
  assert.equal(await scroll(), middle);
  assert.equal(await back.isVisible(), false);
  await jump.click();
  await page.evaluate(() => {
    const toolOutput = { ...window.openai.toolOutput, resourceUri: 'codex-resource://another', documentKey: 'd'.repeat(64) };
    window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { toolOutput } } }));
  });
  assert.equal(await back.isVisible(), false);
  assert.equal(await scroll(), 0);
  const fragment = await open(text, 'fragment', '#' + encodeURIComponent('目标'));
  assert.equal(await fragment.locator('#return-position').isVisible(), false);
});

test('Wider system glyphs keep the full return label and browser action on one row', async t => {
  const { page } = await preview(t, '# 开头\n\n[跳转](#目标)\n\n' + paragraphs(12) + '## 目标\n\n' + paragraphs(8));
  // Exercise wider fallback metrics without depending on fonts installed on the runner.
  await page.addStyleTag({ content: `
    body > header button { letter-spacing: .45px }
    body > header #open-browser::after { letter-spacing: 3px }
  ` });
  await page.getByRole('link', { name: '跳转' }).click();
  await page.getByRole('button', { name: '返回原处' }).waitFor();
  for (const width of [250, 270, 271, 280, 300, 301, 315, 316, 317, 318, 320, 336, 337, 360, 361]) {
    await page.setViewportSize({ width, height: 530 });
    const buttons = await page.locator('header button').evaluateAll(nodes => nodes.map(node => ({
      label: node.innerText.trim(), top: node.offsetTop, right: node.getBoundingClientRect().right
    })));
    assert.deepEqual(buttons.map(item => item.label), ['目录', '查看源码', '返回原处', '在浏览器打开']);
    assert.ok(buttons.every(item => item.top === buttons[0].top && item.right <= width),
      'Toolbar wrapped or overflowed at ' + width + 'px');
  }
});

test('Return follows a saved insertion, reopens the original disclosure and restores the source view', async t => {
  const text = '# 目录\n\n' + paragraphs(14) + '<details>\n<summary>原文</summary>\n\n'
    + '需保留位置的段落。\n\n[查看附录](#附录)\n\n</details>\n\n' + paragraphs(22)
    + '## 附录\n\n' + paragraphs(12);
  const { page } = await preview(t, text);
  const back = page.locator('#return-position');
  const anchor = page.locator('article p').filter({ hasText: '需保留位置' });
  await page.locator('summary').click();
  await scrollTo(anchor);
  const before = await top(anchor);
  await page.getByRole('link', { name: '查看附录' }).click();
  await page.locator('details').evaluate(block => { block.open = false; });
  await saveDocument(page, '插入内容\n\n'.repeat(12) + text);
  await back.click();
  assert.equal(await page.locator('details').evaluate(block => block.open), true);
  assert.ok(Math.abs(await top(anchor) - before) < 1);
  await page.locator('#toggle-source').click();
  const line = page.locator('#source span').filter({ hasText: '需保留位置' });
  const sourceTop = await top(line);
  await page.locator('#toggle-toc').click();
  await page.locator('#toc a').last().click();
  assert.equal(await page.locator('#source').isVisible(), false);
  await back.click();
  assert.equal(await page.locator('#source').isVisible(), true);
  assert.ok(Math.abs(await top(line) - sourceTop) < 1);
});

test('Return follows the original code block when a save inserts a similar block at its old line', async t => {
  const intro = '# 示例\n\n' + paragraphs(8);
  const code = label => '~~~js\nfunction read() {\n' + Array.from({ length: 40 }, (_, i) =>
    '  log("' + (i === 22 ? label : i) + '");\n').join('') + '}\n~~~\n\n';
  const rest = code('原有示例') + paragraphs(12) + '## 附录\n\n' + paragraphs(12);
  const { page } = await preview(t, intro + rest);
  const original = page.locator('#content pre').filter({ hasText: '原有示例' });
  await scrollTo(original);
  await page.locator('main').evaluate(main => main.scrollBy({ top: 320, behavior: 'instant' }));
  const before = await top(original);
  assert.ok(before < -300);
  await page.locator('#toggle-toc').click();
  await page.locator('#toc a').last().click();
  await saveDocument(page, intro + code('新增示例') + rest);
  await page.locator('#return-position').click();
  await settle(page);
  assert.ok(Math.abs(await top(original) - before) < 1);
});

test('Long screenshots open at the top, zoom, pan and return focus. Linked pictures still navigate', async t => {
  const dir = path.join(directory, 'a');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'tall.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="2800">'
    + '<rect width="960" height="2800" fill="#789"/></svg>');
  const text = '# 图片\n\n![长图](tall.svg)\n\n[![跳转](tall.svg)](#目标)\n\n## 目标\n\n' + paragraphs(20);
  const { page } = await preview(t, text);
  const image = page.locator('#content img').first();
  const dialog = page.locator('#image-viewer');
  const stage = dialog.locator('.image-stage');
  await image.focus();
  const before = await top(image);
  await page.keyboard.press('Enter');
  await dialog.waitFor();
  assert.ok(await stage.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollTop === 0));
  await dialog.getByRole('button', { name: '适应窗口' }).click();
  assert.ok(await stage.evaluate(el => el.scrollHeight === el.clientHeight && el.scrollWidth === el.clientWidth));
  await page.keyboard.press('1');
  assert.equal(await dialog.locator('img').evaluate(el => el.clientWidth), 960);
  const startY = await stage.evaluate(el => el.scrollTop);
  await page.keyboard.press('ArrowDown');
  assert.equal(await stage.evaluate(el => el.scrollTop), startY + 48);
  const start = await stage.evaluate(el => [el.scrollLeft, el.scrollTop]);
  await page.mouse.move(195, 270);
  await page.mouse.down();
  await page.mouse.move(140, 210, { steps: 4 });
  await page.mouse.up();
  const end = await stage.evaluate(el => [el.scrollLeft, el.scrollTop]);
  assert.deepEqual(end, [start[0] + 55, start[1] + 60]);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await top(image), before);
  assert.ok(await image.evaluate(node => node === document.activeElement));
  const linked = page.locator('#content a img');
  assert.equal(await linked.getAttribute('role'), null);
  await linked.click();
  assert.equal(await dialog.isVisible(), false);
  assert.ok(Math.abs(await top(page.locator('#content h2')) - 20) < 1);
});

test('Mermaid opens as a self-contained image, closes on backdrop and remains usable after a theme change', async t => {
  const { page } = await preview(t, '# 图表\n\n~~~mermaid\nflowchart LR\nA[正文] --> B[批注]\n~~~');
  const chart = page.locator('.mermaid[data-reader-zoom]');
  const dialog = page.locator('#image-viewer');
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.locator('html[data-theme="' + theme + '"]').waitFor();
    await chart.locator('svg').click();
    const image = dialog.locator('img');
    await image.evaluate(img => img.decode());
    assert.ok((await image.getAttribute('src')).startsWith('data:image/svg+xml'));
    const width = await image.evaluate(img => img.clientWidth);
    await dialog.getByRole('button', { name: '放大', exact: true }).click();
    assert.ok(await image.evaluate(img => img.clientWidth) > width);
    await dialog.locator('.image-stage').click({ position: { x: 5, y: 5 } });
    assert.equal(await dialog.isVisible(), false);
    assert.equal(await chart.locator('svg').count(), 1);
  }
});

test('The original table header tracks vertical reading, horizontal panning and resize, then exits with its table', async t => {
  const rows = Array.from({ length: 45 }, (_, i) => '| ' + i + ' | 离线下载 | 2026 年 12 月 | 自动 | 213.4 MB | 正常 | 继续 |').join('\n');
  const text = '# 清单\n\n| 序号 | 文件名称 | 最近更新时间 | 下载方式 | 文件大小 | 下载状态 | 后续操作 |\n'
    + '|---|---|---|---|---|---|---|\n' + rows + '\n\n## 后文\n\n' + paragraphs(16);
  const { page, open } = await preview(t, text);
  const table = page.locator('table');
  const head = table.locator('thead');
  for (const width of [320, 870, 380]) {
    await page.setViewportSize({ width, height: 480 });
    await scrollTo(table.locator('tbody tr').nth(16));
    await table.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await settle(page);
    if (width === 320) assert.ok(await table.evaluate(el => el.scrollLeft > 0));
    assert.ok(await table.evaluate(el => {
      const first = el.rows[18].cells[0];
      const cell = first.getBoundingClientRect();
      const pane = el.getBoundingClientRect();
      const at = (x, y) => document.elementFromPoint(x, y).closest('td,th');
      const left = cell.left + cell.width / 2;
      return Math.abs(cell.left - pane.left - el.clientLeft) < 1
        && at(left, cell.top + 10) === first
        && at(left, el.tHead.getBoundingClientRect().top + 10) === el.rows[0].cells[0]
        && el.hasAttribute('data-frozen') === (el.scrollWidth > el.clientWidth);
    }), 'The fixed corner stays above the frozen body cells at width ' + width);
    assert.ok(Math.abs(await top(head)) < 1);
    assert.equal(await head.count(), 1);
    assert.ok(await table.evaluate(el => {
      const row = el.rows[17];
      const rect = el.getBoundingClientRect();
      const cell = document.elementFromPoint(rect.left + 50, el.closest('main').getBoundingClientRect().top + 10);
      return cell.closest('thead') === el.tHead && el.scrollHeight === el.clientHeight
        && [2, 4].every(i => getComputedStyle(row.cells[i]).whiteSpace === 'nowrap')
        && Array.from(el.rows[0].cells).every((th, i) =>
          Math.abs(th.getBoundingClientRect().left - row.cells[i].getBoundingClientRect().left) < 1);
    }));
  }
  const row = table.locator('tbody tr').nth(16);
  await page.locator('main').evaluate(el => el.scrollBy({ top: -60, behavior: 'instant' }));
  await settle(page);
  const before = await top(row);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  const wide = await open(text, 'a', '', { width: 1040, height: 620 });
  assert.equal(await wide.locator('main').evaluate(el => el.scrollTop), 0);
  assert.equal(await wide.locator('thead.pinned').count(), 0);
  await scrollTo(wide.locator('tbody tr').nth(16));
  await wide.locator('thead.pinned').waitFor();
  assert.ok(Math.abs(await top(wide.locator('thead'))) < 1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
  assert.ok(Math.abs(await top(row) - before) < 1);
  await scrollTo(page.locator('#content h2'));
  await settle(page);
  assert.ok(await top(head) < 0);
  assert.equal(await head.evaluate(node => node.style.transform), '');
});

test('Short wide tables freeze a compact label only, with no duplicated cells or covered links', async t => {
  const grid = label => '| ' + label + ' | 文件类型 | 生效平台 | 状态 | 同步时间 | 下载方式 | 文件大小 |\n'
    + '|---|---|---|---|---|---|---|\n| [甲](#下文) | 文件 | 桌面 | 有效 | 09:06 | 手动 | 123 MB |\n\n';
  const { page } = await preview(t, grid('设备') + grid('设备名称与编号')
    + '<details>\n<summary>更多</summary>\n\n' + grid('编号') + '</details>\n\n## 下文\n\n' + paragraphs(15));
  await page.setViewportSize({ width: 320, height: 600 });
  await page.locator('summary').click();
  await settle(page);
  const tables = page.locator('table');
  assert.ok(await tables.nth(1).evaluate(el => el.rows[0].cells[0].offsetWidth > el.clientWidth * .3));
  await tables.evaluateAll(list => list.forEach(table => { table.scrollLeft = table.scrollWidth; }));
  await settle(page);
  assert.deepEqual(await tables.evaluateAll(list => list.map(el => {
    const x = el.rows[1].cells[0].getBoundingClientRect().left - el.getBoundingClientRect().left;
    return [el.scrollLeft > 0, x === 1, el.querySelectorAll('td').length, el.tHead.classList.contains('pinned')];
  })), [[true, true, 7, false], [true, false, 7, false], [true, true, 7, false]]);
  assert.ok(await tables.first().evaluate(table => {
    const cells = [...table.rows[1].cells].map(cell => cell.getBoundingClientRect());
    const edge = cells[0].right;
    return cells.slice(1).every(rect => rect.right < edge + 1 || rect.left > edge - 1);
  }), 'The last visible columns must meet the frozen column without a clipped value');
  await tables.first().locator('a').click();
  assert.ok(Math.abs(await top(page.locator('article h2')) - 20) < 1);
  await page.locator('#return-position').click();
  await page.setViewportSize({ width: 1100, height: 700 });
  await settle(page);
  assert.equal(await page.locator('table[data-frozen]').count(), 0);
});

test('Only overflowing code offers soft wrap. The choice is per block, reversible across resize and safe to copy', async t => {
  const command = 'reader export -d 7 --highlights --format markdown --path ' + 'notes/'.repeat(20) + 'week.md\n\t# 下次同步\n';
  const text = '~~~bash\n' + command + '~~~\n\n~~~js\ncall();\n~~~\n\n    ' + 'v'.repeat(140) + '\n';
  const { page } = await preview(t, text);
  const boxes = page.locator('.reader-code');
  const first = boxes.first(), last = boxes.last();
  const toggle = first.getByRole('button', { name: '代码自动折行' });
  const overflow = box => box.locator('pre').evaluate(el => el.scrollWidth - el.clientWidth);
  assert.equal(await page.locator('.wrap-code:visible').count(), 2);
  assert.equal(await boxes.nth(1).locator('.copy-code').isVisible(), true);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await overflow(first), 0);
  assert.equal(await overflow(last), 0);
  assert.ok(await first.evaluate(box => {
    const wrap = box.querySelector('.wrap-code').getBoundingClientRect();
    const flags = [...box.querySelectorAll('.code-option')];
    return flags.length === 3 && flags.every(flag => {
      const range = document.createRange();
      range.selectNodeContents(flag);
      const rect = range.getBoundingClientRect();
      return range.getClientRects().length === 1 && (rect.right <= wrap.left || rect.top >= wrap.bottom);
    });
  }), 'An option should keep both hyphens with its name and stay clear of the actions');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
  });
  await first.locator('.copy-code').click();
  assert.equal(await page.evaluate(() => window.copied), command);
  await toggle.press('Space');
  assert.ok(await overflow(first) > 0);
  assert.equal(await overflow(last), 0);
  for (const width of [1080, 320, 410]) {
    await page.setViewportSize({ width, height: 620 });
    await settle(page);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.ok(await overflow(first) > 0);
    assert.equal(await overflow(last) > 0, width > 540);
    assert.equal(await page.locator('main').evaluate(el => el.scrollWidth - el.clientWidth), 0);
  }
  await first.locator('pre').evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await toggle.press('Enter');
  assert.equal(await overflow(first), 0);
  assert.equal(await first.locator('pre').evaluate(el => el.scrollLeft), 0);
  assert.equal(await page.locator('#source').textContent(), text);
});

test('Soft wrap preserves logical code line numbers when following source in either direction', async t => {
  const lines = Array.from({ length: 36 }, (_, i) =>
    'send(' + i + ', "' + 'word '.repeat(i % 4 * 9) + '");');
  const text = '# 折行\n\n~~~js\n' + lines.join('\n') + '\n~~~\n\n' + paragraphs(12);
  const { page } = await preview(t, text);
  const code = page.locator('.reader-code[data-wrapped] pre');
  const toggle = page.locator('#toggle-source');
  const lineY = i => code.locator('.token.function').nth(i).evaluate(node =>
    node.getBoundingClientRect().top - node.closest('main').getBoundingClientRect().top);
  await page.locator('main').evaluate((main, y) => main.scrollBy({ top: y + 4, behavior: 'instant' }), await lineY(13));
  const before = await lineY(13);
  await toggle.click();
  assert.equal((await page.locator('.source-target').textContent()).trim(), lines[13]);
  await toggle.click();
  assert.ok(Math.abs(await lineY(13) - before) < 1);
  await toggle.click();
  await scrollTo(page.locator('#source span').filter({ hasText: 'send(20,' }));
  await toggle.click();
  assert.ok(Math.abs(await lineY(20) - 20) < 6);
});

test('Reopening starts at the top even with legacy progress, while a heading link opens its target', async t => {
  const text = '# 阅读记录\n\n' + paragraphs(32) + '## 指定章节\n\n' + paragraphs(24);
  const { page, open } = await preview(t, text);
  await scrollTo(page.locator('#content h2'));
  assert.ok(await page.locator('main').evaluate(el => el.scrollTop) > 0);
  await page.evaluate(() => {
    const key = window.openai.toolOutput.documentKey;
    localStorage.setItem('markdown-preview:positions', JSON.stringify([{ key, ratio: 0.5 }]));
  });
  await page.close();
  const changed = '新增内容\n\n'.repeat(10) + text;
  const again = await open(changed, 'a', '', { width: 1040, height: 620 });
  assert.equal(await again.locator('main').evaluate(el => el.scrollTop), 0);
  const specified = await open(changed, 'a', '#' + encodeURIComponent('指定章节'));
  assert.ok(Math.abs(await top(specified.locator('#content h2')) - 20) < 1);
  assert.equal(await specified.locator('#return-position').isVisible(), false);
});

test('Reopening resets disclosures and a first scroll wins over late Mermaid layout', async t => {
  const text = '# 日志\n\n~~~mermaid\nflowchart TD\n A --> B --> C --> D\n~~~\n\n' + paragraphs(20)
    + '<details>\n<summary>检查记录</summary>\n\n## 打开的段落\n\n' + paragraphs(24) + '</details>\n\n' + paragraphs(10);
  const { page, open } = await preview(t, text);
  await page.locator('.mermaid svg').waitFor();
  await page.locator('summary').click();
  await scrollTo(page.locator('#content h2'));
  await page.close();
  await page.context().addInitScript(() => {
    const ready = new Promise(resolve => { window.release = resolve; });
    Object.defineProperty(document.fonts, 'ready', { get: () => ready });
  });
  const still = await open(text);
  assert.equal(await still.locator('details').evaluate(el => el.open), false);
  await still.evaluate(() => window.release());
  await still.locator('.mermaid svg').waitFor();
  await settle(still);
  assert.equal(await still.locator('main').evaluate(el => el.scrollTop), 0);
  const fragment = '#' + encodeURIComponent('打开的段落');
  const moved = await open(text, 'a', fragment);
  assert.equal(await moved.locator('details').evaluate(el => el.open), true);
  await moved.mouse.move(185, 260);
  await moved.mouse.wheel(0, -640);
  await moved.waitForFunction(() => document.querySelector('summary').getBoundingClientRect().top > innerHeight);
  await settle(moved);
  // Native anchoring can increase scrollTop when the chart gets taller.
  // What should stay still is the passage the reader scrolled to.
  const paragraphsInView = moved.locator('#content > p');
  const index = await paragraphsInView.evaluateAll(nodes => {
    const pane = nodes[0].closest('main').getBoundingClientRect();
    return nodes.findIndex(node => {
      const rect = node.getBoundingClientRect();
      return rect.top >= pane.top && rect.bottom <= pane.bottom;
    });
  });
  assert.ok(index >= 0);
  const paragraph = paragraphsInView.nth(index);
  const before = await top(paragraph);
  await moved.evaluate(() => window.release());
  await moved.locator('.mermaid svg').waitFor();
  await settle(moved);
  assert.ok(Math.abs(await top(paragraph) - before) < 1);
  const immediate = await open(text, 'a', fragment);
  await immediate.evaluate(() => {
    document.querySelector('main').scrollTo({ top: 0, behavior: 'instant' });
    window.release();
  });
  await immediate.locator('.mermaid svg').waitFor();
  await settle(immediate);
  assert.equal(await immediate.locator('main').evaluate(el => el.scrollTop), 0);
});

test('On touch screens the heading link stays discoverable, while long and short titles stay inside the pane', async t => {
  const text = '# 离线阅读与多设备同步指南\n\n## ' + '同步规则与注意事项'.repeat(8);
  const { page } = await preview(t, text, { hasTouch: true });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 550 });
    await settle(page);
    const result = await page.evaluate(() => {
      const pane = document.querySelector('main');
      const title = document.querySelector('h1');
      return {
        overflow: pane.scrollWidth - pane.clientWidth,
        lines: Math.round(title.clientHeight / parseFloat(getComputedStyle(title).lineHeight)),
        inside: [...document.querySelectorAll('button.copy-heading')].every(button => {
          const heading = button.parentElement.getBoundingClientRect();
          const rect = button.getBoundingClientRect();
          return getComputedStyle(button).opacity === '1' && rect.height >= 32
            && rect.right <= pane.clientWidth && rect.y >= heading.top - 3 && rect.bottom <= heading.bottom + 3;
        })
      };
    });
    assert.deepEqual(result, { overflow: 0, lines: 1, inside: true });
  }
});

test('Closing in source leaves no reading history. Disabled storage still permits reading and navigating', async t => {
  const code = Array.from({ length: 70 }, (_, i) => 'write(' + i + ');').join('\n');
  const text = '# 前言\n\n' + paragraphs(22) + '## 代码\n\n~~~js\n' + code + '\n~~~\n\n' + paragraphs(12);
  const { page, open } = await preview(t, text);
  await page.locator('#toggle-source').click();
  await scrollTo(page.locator('#source span').filter({ hasText: 'write(39);' }));
  assert.ok(await page.locator('main').evaluate(el => el.scrollTop) > 0);
  await page.goto('about:blank');
  await page.close();
  const again = await open(text);
  assert.equal(await again.locator('#source').isVisible(), false);
  assert.equal(await again.locator('main').evaluate(el => el.scrollTop), 0);
  assert.equal(await again.evaluate(() => localStorage.getItem('markdown-preview:positions')), null);
  await again.context().addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('blocked', 'SecurityError'); }
  }));
  const blocked = await open(text);
  assert.equal(await blocked.locator('main').evaluate(el => el.scrollTop), 0);
  await blocked.locator('#toggle-toc').click();
  await blocked.locator('nav a').last().click();
  assert.ok(Math.abs(await top(blocked.locator('article h2')) - 20) < 1);
});

test('A save while a long disclosure table is pinned retains a body row, not its header', async t => {
  const table = '|编号|内容|\n|---|---|\n' + Array.from({ length: 50 }, (_, i) =>
    '| ' + i + ' | 一段可以在窄窗口内正常阅读的说明 |').join('\n');
  const text = '# 清单\n\n<details open>\n<summary>列表</summary>\n\n' + table + '\n\n</details>';
  const { page } = await preview(t, text);
  const row = page.locator('tbody tr').nth(23);
  await scrollTo(row);
  await page.locator('thead.pinned').waitFor();
  const before = await top(row);
  await saveDocument(page, paragraphs(12) + text);
  await page.locator('thead.pinned').waitFor();
  assert.ok(Math.abs(await top(row) - before) < 1);
});
