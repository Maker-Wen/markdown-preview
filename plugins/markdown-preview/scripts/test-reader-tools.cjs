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

test('宽窄窗口都只提供正文和源码两种视图，宽屏搜索不挤动正文', async t => {
  const { page } = await preview(t, '# 文档\n\n' + paragraphs(35));
  const views = page.getByRole('group', { name: '浏览方式' }).locator('button[aria-pressed]');
  assert.deepEqual(await views.allTextContents(), ['正文', '源码']);
  await page.setViewportSize({ width: 1128, height: 640 });
  assert.deepEqual(await views.allTextContents(), ['正文', '源码']);
  const read = page.getByRole('button', { name: '查看正文' });
  const source = page.getByRole('button', { name: '查看源码' });
  const search = page.getByRole('button', { name: '全文搜索' });
  assert.ok(await read.isVisible());
  assert.equal(await read.innerText(), '正文');
  assert.equal(await source.innerText(), '源码');
  assert.equal(await read.getAttribute('aria-pressed'), 'true');
  assert.ok((await source.boundingBox()).x < 120 && (await search.boundingBox()).x > 800);
  await source.click();
  await source.click();
  assert.ok(await page.locator('pre#source').isVisible());
  assert.ok(await page.locator('article').isHidden());
  assert.equal(await source.getAttribute('aria-pressed'), 'true');
  await read.click();
  assert.ok(await page.locator('pre#source').isHidden());
  const article = page.locator('article');
  const before = await article.boundingBox();
  await search.click();
  const field = await page.getByRole('searchbox').boundingBox();
  assert.ok(field.x > 200 && field.width > 150 && field.y < before.y);
  assert.deepEqual(await article.boundingBox(), before);
  await page.setViewportSize({ width: 390, height: 640 });
  assert.ok((await page.getByRole('searchbox').boundingBox()).y >= 32);
});

test('窄窗口里能用快捷键打开和关闭全文搜索', async t => {
  const { page } = await preview(t, '# 快捷键\n\n' + paragraphs(20));
  const query = page.getByRole('searchbox');
  await page.keyboard.press('Control+f');
  await query.fill('保存');
  assert.equal(await page.getByRole('search').getByRole('status').innerText(), '1 / 20');
  await page.keyboard.press('Escape');
  assert.equal(await query.isVisible(), false);
});

test('正文与源码来回切换保留目录，缩窄再拉宽仍停留在选中的视图', async t => {
  const text = ('# 对照\n\n' + paragraphs(35) + '## 清单\n\n' + paragraphs(20) +
    '## 结果\n\n' + paragraphs(30)).replaceAll('\n', '\r\n');
  const { page } = await preview(t, text);
  const source = page.locator('pre#source'), toc = page.locator('aside');
  const resize = async width => { await page.setViewportSize({ width, height: 640 }); await settle(page); };
  await resize(1100);
  assert.ok(await toc.isVisible());
  const heading = page.locator('article h2').first();
  await scrollTo(heading);
  const before = await top(heading);
  await page.getByRole('button', { name: '查看源码' }).click();
  assert.ok(await toc.isVisible());
  assert.equal(await source.textContent(), text);
  assert.equal((await source.locator('.source-target').textContent()).trim(), '## 清单');
  await page.getByRole('button', { name: '查看正文' }).click();
  assert.ok(Math.abs(await top(heading) - before) <= 2);

  await page.getByRole('button', { name: '目录', exact: true }).click();
  await page.getByRole('button', { name: '查看源码' }).click();
  for (const width of [700, 960, 1200]) {
    await resize(width);
    assert.ok(await source.isVisible());
    assert.ok(await page.locator('article').isHidden());
  }
  await scrollTo(source.locator('span').filter({ hasText: '第 28 段。' }).first());
  await page.getByRole('button', { name: '查看正文' }).click();
  assert.ok(await toc.isHidden());
  assert.ok(Math.abs(await top(page.locator('article p').nth(28)) - 20) <= 2);
});

test('查看源码期间缩窄窗口，切回正文时自动折行仍对准原代码行', async t => {
  const lines = Array.from({ length: 60 }, (_, i) => 'send(' + i + ', "' + 'word '.repeat(i % 4 * 8) + '");');
  const { page } = await preview(t, '# 折行\n\n~~~js\n' + lines.join('\n') + '\n~~~\n');
  await page.setViewportSize({ width: 1020, height: 580 });
  const code = page.locator('article .reader-code');
  // 等待从窄窗切到宽窗后关闭自动折行，再测量目标行。
  await page.locator('article .reader-code:not([data-wrapped])').waitFor();
  const line = n => code.locator('.token.function').nth(n);
  const readLine = async n => {
    await line(n).evaluate(node => {
      const main = node.closest('main');
      const y = node.getBoundingClientRect().top - main.getBoundingClientRect().top;
      main.scrollBy({ top: y + 4, behavior: 'instant' });
    });
    await settle(page);
    assert.ok(Math.abs(await top(line(n)) + 4) < 1);
  };
  await readLine(24);
  const before = await top(line(24));
  await page.getByRole('button', { name: '查看源码' }).click();
  assert.equal((await page.locator('pre#source .source-target').textContent()).trim(), lines[24]);
  await page.setViewportSize({ width: 450, height: 580 });
  await settle(page);
  await page.getByRole('button', { name: '查看正文' }).click();
  await settle(page);
  assert.ok(await code.evaluate(el => el.hasAttribute('data-wrapped')));
  assert.ok(Math.abs(await top(line(24)) - before) < 2);
});

test('在源码与长表间切换时，固定表头不会遮挡目标行', async t => {
  const rows = Array.from({ length: 60 }, (_, i) => '| 任务 ' + i + ' | 正常 |');
  const { page } = await preview(t, '# 同步\n\n| 任务 | 状态 |\n|---|---|\n' + rows.join('\n'));
  await page.setViewportSize({ width: 1050, height: 580 });
  await page.getByRole('button', { name: '查看源码' }).click();
  const target = page.locator('pre#source span').filter({ hasText: '任务 28 ' });
  await scrollTo(target);
  await page.getByRole('button', { name: '查看正文' }).click();
  await settle(page);
  const row = page.locator('article tbody tr').nth(28);
  const head = await page.locator('article thead.pinned').boundingBox();
  const gap = (await row.boundingBox()).y - (head.y + head.height);
  assert.ok(gap >= -1 && gap < 12, '表头与目标行间距 ' + gap);
  await scrollTo(page.locator('article tbody tr').nth(40));
  await settle(page);
  const first = await page.locator('article tbody tr').evaluateAll(list => {
    const edge = list[0].closest('table').tHead.getBoundingClientRect().bottom;
    return list.findIndex(r => r.getBoundingClientRect().top >= edge - 1);
  });
  await page.getByRole('button', { name: '查看源码' }).click();
  assert.equal((await page.locator('pre#source .source-target').textContent()).trim(), rows[first]);
});

test('跳转后能返回正文，搜索和源码定位跟随已保存的内容', async t => {
  const body = '# 起点\n\n[跳到结果](#结果)\n\n' + paragraphs(30) + '## 结果\n\n'
    + '保留这段 **原文**。\n\n' + paragraphs(24);
  const { page } = await preview(t, body);
  await page.setViewportSize({ width: 1160, height: 620 });
  const read = page.getByRole('button', { name: '查看正文' });
  await page.getByRole('link', { name: '跳到结果' }).click();
  await page.getByRole('button', { name: '查看源码' }).click();
  const current = page.locator('pre#source .source-target');
  assert.equal((await current.textContent()).trim(), '## 结果');
  await page.getByRole('button', { name: '返回原处' }).click();
  assert.equal(await read.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
  const next = '新版本内容\n\n'.repeat(10) + body.replace('原文', '新内容');
  await saveDocument(page, next);
  await page.keyboard.press('Control+f');
  const query = page.getByRole('searchbox');
  await query.fill('新内容');
  assert.equal(await page.getByRole('search').getByRole('status').innerText(), '1 / 1');
  await query.press('Escape');
  const passage = page.locator('article p').filter({ hasText: '保留这段' });
  await scrollTo(passage);
  await settle(page);
  const before = await top(passage);
  await page.getByRole('button', { name: '查看源码' }).click();
  assert.equal(await page.locator('pre#source').textContent(), next);
  assert.equal((await current.textContent()).trim(), '保留这段 **新内容**。');
  await read.click();
  assert.ok(Math.abs(await top(passage) - before) < 2);
});

test('智能目录只在宽窗口的多标题长文中自动展开，不覆盖手动开合，也不显示空目录', async t => {
  const { page } = await preview(t, '没有标题的正文');
  const button = page.locator('#toggle-toc'), pane = page.locator('aside');
  const resize = async width => { await page.setViewportSize({ width, height: 640 }); await settle(page); };
  await resize(1040);
  assert.equal(await pane.isVisible(), false);
  assert.equal(await button.isVisible(), false);
  const article = '# 标题\n\n' + paragraphs(24);
  const guide = article + '## 验收\n\n' + paragraphs(15);
  await saveDocument(page, article);
  assert.ok(await button.isVisible());
  assert.equal(await pane.isVisible(), false);
  await saveDocument(page, '# 标题\n\n## 简介\n\n一行。');
  assert.equal(await pane.isVisible(), false);
  await saveDocument(page, guide);
  assert.ok(await pane.isVisible());
  for (const width of [700, 701, 720, 899]) {
    await resize(width);
    assert.equal(await pane.isVisible(), false);
    assert.equal(await page.locator('main').evaluate(el => el.offsetWidth), width);
  }
  await resize(900);
  assert.ok(await pane.isVisible());
  assert.equal(await page.evaluate(() => localStorage.getItem('markdown-preview:toc')), null);
  await button.click();
  await resize(720);
  await resize(960);
  assert.equal(await pane.isVisible(), false);
  await button.click();
  await resize(720);
  await saveDocument(page, article);
  assert.ok(await pane.isVisible());
  await saveDocument(page, '正文');
  assert.equal(await pane.isVisible(), false);
  assert.equal(await page.locator('#toc-resizer').isVisible(), false);
  await saveDocument(page, guide);
  assert.ok(await pane.isVisible());
});

test('拉宽窗口自动展开目录时，当前章节出现在目录工具栏下方', async t => {
  const text = '# 手册\n\n' + Array.from({ length: 52 }, (_, i) =>
    '## 章节 ' + i + '\n\n' + paragraphs(4)).join('');
  const { page } = await preview(t, text);
  const pane = page.locator('aside');
  await page.setViewportSize({ width: 840, height: 560 });
  await scrollTo(page.locator('article h2').nth(39));
  await settle(page);
  const active = pane.locator('a[aria-current]');
  assert.equal((await active.textContent()).trim(), '章节 39');
  assert.ok(await pane.isHidden());
  await page.setViewportSize({ width: 1050, height: 560 });
  await settle(page);
  assert.equal(await active.innerText(), '章节 39');
  const row = await active.boundingBox(), tools = await pane.locator('.toc-tools').boundingBox();
  assert.ok(row.y >= tools.y + tools.height && row.y + row.height <= 560);
  await pane.evaluate(el => { el.scrollTop = 0; });
  await page.setViewportSize({ width: 1051, height: 560 });
  await settle(page);
  assert.equal(await pane.evaluate(el => el.scrollTop), 0, '目录已经打开时，保留手动浏览的位置');
});

test('图表绘制后重新判断自动目录，尊重手动收起', async t => {
  const intro = '# 手册\n\n## 流程\n\n';
  const chart = intro + '~~~mermaid\nflowchart TB\nA --> B --> C --> D --> E --> F --> G\n~~~\n';
  const { page } = await preview(t, intro);
  await page.setViewportSize({ width: 1040, height: 550 });
  await settle(page);
  const pane = page.locator('aside');
  assert.ok(await pane.isHidden());
  for (const opened of [true, false]) {
    await saveDocument(page, chart);
    await page.locator('.mermaid svg').waitFor();
    await settle(page);
    assert.ok(await page.locator('main').evaluate(el => el.scrollHeight > el.clientHeight));
    assert.equal(await pane.isVisible(), opened);
    if (opened) {
      assert.equal(await page.evaluate(() => localStorage.getItem('markdown-preview:toc')), null);
      await page.locator('#toggle-toc').click();
    }
  }
});

test('图表绘制期间切到源码再返回，目录和搜索按画完后的正文更新', async t => {
  const intro = '# 手册\n\n## 流程\n\n';
  const { page } = await preview(t, intro);
  await page.setViewportSize({ width: 1040, height: 550 });
  await page.evaluate(() => {
    const run = mermaid.run;
    mermaid.run = async function (...args) {
      mermaid.run = run;
      await new Promise(resolve => { window.finishChart = resolve; });
      return run.apply(this, args);
    };
  });
  await saveDocument(page, intro + '~~~mermaid\nflowchart TB\nA[确认收件] --> B --> C --> D --> E --> F --> G\n~~~\n');
  await page.waitForFunction(() => window.finishChart !== undefined);
  await page.locator('#toggle-source').click();
  await page.locator('#view-read').click();
  assert.ok(await page.locator('aside').isHidden());
  await page.locator('#toggle-search').click();
  await page.locator('#find-query').fill('确认收件');
  assert.equal(await page.locator('#find-count').innerText(), '0 / 0');
  await page.evaluate(() => window.finishChart());
  await page.locator('.mermaid svg').waitFor();
  await settle(page);
  assert.ok(await page.locator('aside').isVisible());
  assert.equal(await page.locator('#find-count').innerText(), '1 / 1');
  assert.equal(await page.evaluate(() => [...CSS.highlights.get('current-match')][0].toString()), '确认收件');
});

test('自动目录随折叠内容和当前视图的实际高度更新', async t => {
  const text = '# 手册\n\n## 日志\n\n<details>\n<summary>查看日志</summary>\n\n' + paragraphs(25) + '</details>';
  const { page } = await preview(t, text);
  await page.setViewportSize({ width: 1040, height: 550 });
  await settle(page);
  const pane = page.locator('aside');
  assert.ok(await pane.isHidden());
  for (const [selector, expected] of [['summary', true], ['summary', false], ['#toggle-source', true], ['#view-read', false]]) {
    await page.locator(selector).click();
    await settle(page);
    assert.equal(await pane.isVisible(), expected, selector);
  }
});

test('按层级收起目录，筛选保留上级，清空恢复原来的分支，保存后仍可跳转', async t => {
  const guide = '# 阅读手册\n\n## 下载\n\n#### 离线清单\n\n' + paragraphs(25) +
    '## 帮助\n\n### 如何离线？\n\n' + paragraphs(15) + '### 其他问题\n\n' + paragraphs(8);
  const { page } = await preview(t, guide);
  await page.setViewportSize({ width: 1020, height: 660 });
  const aside = page.locator('aside');
  const titles = () => aside.locator('a:visible').allInnerTexts();
  const button = name => aside.getByRole('button', { name, exact: true });
  const query = aside.getByRole('searchbox');
  await aside.waitFor();
  assert.ok(await button('收起 下载').isVisible());
  await button('收起 下载').click();
  const folded = ['阅读手册', '下载', '帮助', '如何离线？', '其他问题'];
  assert.deepEqual(await titles(), folded);
  await button('筛选目录').click();
  assert.ok(await query.evaluate(el => document.activeElement === el));
  await query.fill('离线');
  assert.deepEqual(await titles(), ['阅读手册', '下载', '离线清单', '帮助', '如何离线？']);
  await query.fill('添加笔记');
  assert.deepEqual(await titles(), []);
  assert.ok(await aside.getByText('没有匹配的章节').isVisible());
  await query.fill('');
  assert.deepEqual(await titles(), folded);
  await saveDocument(page, guide + '\n\n## 补充');
  assert.deepEqual(await titles(), [...folded, '补充']);
  await query.fill('如何');
  await query.press('Enter');
  assert.ok(Math.abs(await top(page.locator('article h3').first()) - 20) < 1);
  await query.press('Escape');
  await button('全部展开').click();
  assert.equal((await titles()).length, 7);
  await button('全部收起').click();
  assert.deepEqual(await titles(), ['阅读手册', '下载', '帮助', '补充']);
  await button('全部展开').click();
  await page.setViewportSize({ width: 390, height: 540 });
  await page.getByRole('button', { name: '目录', exact: true }).click();
  await button('筛选目录').click();
  await query.fill('清单');
  await query.press('Escape');
  assert.ok(await aside.isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await aside.isVisible(), false);
});

test('目录收起当前小节时标出可见上级，保存后同名分支互不借用开合状态', async t => {
  const intro = '# 手册\n\n' + paragraphs(12);
  const part = name => '## ' + name + '\n\n### 配置\n\n#### 参数 ' + name + '\n\n' + paragraphs(14);
  const { page } = await preview(t, intro + part('甲') + part('乙'));
  await page.setViewportSize({ width: 1060, height: 590 });
  const pane = page.locator('aside');
  await pane.getByRole('link', { name: '参数 甲' }).click();
  await pane.getByRole('button', { name: '收起 配置' }).first().click();
  assert.equal(await pane.locator('a[aria-current]').innerText(), '配置');
  await saveDocument(page, intro + part('乙') + part('甲'));
  assert.ok(await pane.getByRole('link', { name: '参数 乙' }).isVisible());
  assert.equal(await pane.getByRole('link', { name: '参数 甲' }).count(), 0);
  await saveDocument(page, intro + part('甲') + part('乙') + part('甲'));
  assert.equal(await pane.getByRole('link', { name: '参数 甲' }).count(), 2);
});

test('已有的字号和密度记录不改变默认排版，目录偏好仍然生效', async t => {
  const { page } = await preview(t, '# 手册\n\n' + paragraphs(30) + '## 附录\n\n内容');
  await page.setViewportSize({ width: 1060, height: 600 });
  await page.locator('aside').waitFor();
  await page.getByRole('button', { name: '目录', exact: true }).click();
  await page.evaluate(() => {
    localStorage.setItem('markdown-preview:size', '20');
    localStorage.setItem('markdown-preview:density', 'loose');
  });
  await page.reload();
  const article = page.locator('article');
  await article.waitFor();
  assert.deepEqual(await article.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.fontSize, style.lineHeight];
  }), ['16px', '27px']);
  assert.equal(await page.locator('aside').isVisible(), false);
  assert.equal(await page.getByRole('button', { name: '阅读设置', includeHidden: true }).count(), 0);
  await page.getByRole('button', { name: '目录', exact: true }).click();
  assert.ok(await page.locator('aside').isVisible());
});

test('标题、段落、列表、引用和表格长文本自然换行，保留原文的硬换行', async t => {
  const text = '# 预览\n\n## 下载\n\n### 关闭自动同步后再打开阅读器，如何在另一台设备上找回原来的书签\n\n'
    + '#### 设备\n\n##### 记录\n\n###### 时间\n\n第一行<br>第二行\n\n'
    + '> 下载中途断网，本机的书签仍然可用。等网络恢复，阅读器会从上次保存的位置继续。\n\n'
    + '- 重新连接网络后继续同步\n\n| 设备 | 如何恢复之前的阅读进度 |\n|---|---|\n| 手机 | 在书架里重新打开上次的书 |';
  const { page } = await preview(t, text);
  for (const width of [320, 540, 590, 1200]) {
    await page.setViewportSize({ width, height: 660 });
    const narrow = width <= 540;
    const layout = await page.locator('article').evaluate(article => {
      const style = selector => getComputedStyle(article.querySelector(selector));
      const pane = article.closest('main');
      const quote = article.querySelector('blockquote');
      const title = article.querySelector('h3');
      const link = title.querySelector('.copy-heading').getBoundingClientRect();
      return {
        width: article.clientWidth, overflow: pane.scrollWidth - pane.clientWidth,
        headings: ['h1', 'h2', 'h3'].map(tag => style(tag).fontSize),
        adjusted: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'blockquote p', 'th:last-child', 'td:last-child']
          .filter(tag => style(tag).textWrap !== 'wrap' || style(tag).lineBreak !== 'auto'),
        firstLine: title.getBoundingClientRect().top + parseFloat(style('h3').lineHeight) / 2,
        linkCenter: link.top + link.height / 2,
        body: [style('p').fontSize, style('p').lineHeight, style('p').marginBottom],
        line: [style('blockquote').borderInlineStartWidth, style('blockquote').backgroundColor],
        gap: style('blockquote').marginBlockStart,
        quoteHeight: quote.offsetHeight - quote.firstElementChild.offsetHeight,
        breaks: [article.querySelectorAll('br').length, quote.querySelectorAll('br,wbr').length]
      };
    });
    assert.equal(layout.width, Math.min(720, width));
    assert.equal(layout.overflow, 0);
    assert.deepEqual(layout.adjusted, [], '标题和正文应使用浏览器的自然换行，窗宽 ' + width);
    assert.ok(Math.abs(layout.linkCenter - layout.firstLine) < 1, '复制链接应与标题首行对齐');
    assert.deepEqual(layout.headings, narrow ? ['24px', '20px', '17px'] : ['27px', '22px', '18px']);
    assert.deepEqual(layout.body, narrow ? ['16px', '26px', '13px'] : ['16px', '27px', '15px']);
    assert.deepEqual(layout.line, ['3px', 'rgba(0, 0, 0, 0)']);
    assert.equal(layout.gap, width <= 480 ? '24px' : '26px');
    assert.equal(layout.quoteHeight, 0);
    assert.deepEqual(layout.breaks, [1, 0]);
  }
});

test('粗体、显式标记、链接与行内代码各自保留语义，提示框和普通引用独立', async t => {
  const text = '**重点**、==标记==、`limit` 与 [`示例`](#示例)\n\n> 引用\n\n'
    + '> [!TIP]- 可折叠提示\n> 说明\n\n!!! warning 注意\n    不要删除原件。\n\n## 示例';
  const { page } = await preview(t, text, { colorScheme: 'light' });
  const title = page.locator('summary.callout-title');
  await title.click();
  assert.ok(await page.locator('.callout p').isVisible());
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await settle(page);
    const info = await page.locator('article').evaluate(article => {
      const style = selector => getComputedStyle(article.querySelector(selector));
      const inline = style('p > code');
      return {
        code: [inline.color, inline.backgroundColor],
        link: [style('a').color, style('a code').color],
        bold: [style('strong').backgroundColor, style('strong').backgroundImage],
        mark: style('mark').backgroundColor,
        panels: ['blockquote', '.callout', '.admonition'].map(selector => style(selector).backgroundColor),
        icons: [...article.querySelectorAll('.admonition-title,.callout-title')]
          .map(el => getComputedStyle(el, '::before').content)
      };
    });
    if (colorScheme === 'light') assert.deepEqual(info.code, ['rgb(63, 83, 112)', 'rgb(245, 245, 245)']);
    else assert.notEqual(info.code[1], 'rgb(245, 245, 245)');
    assert.equal(info.link[0], info.link[1]);
    assert.deepEqual(info.bold, ['rgba(0, 0, 0, 0)', 'none']);
    assert.equal(info.mark, colorScheme === 'light' ? 'rgb(255, 236, 168)' : 'rgb(103, 79, 31)');
    assert.equal(new Set(info.panels).size, 3);
    assert.equal(info.icons.length, 2);
    assert.ok(info.icons.every(content => content !== 'none'));
  }
  await title.click();
  assert.equal(await page.locator('.callout p').isVisible(), false);
});

test('文档信息可以收起，保存时与同名正文折叠块分别保留状态', async t => {
  const text = '---\nname: 试读\ndescription: ' + 'long-value'.repeat(30) + '\n---\n\n# 标题\n\n'
    + '<details><summary>文档信息</summary>\n\n正文\n\n</details>';
  const { page } = await preview(t, text);
  const panels = page.locator('article details');
  const metadata = panels.first();
  assert.equal(await panels.count(), 2);
  await page.setViewportSize({ width: 250, height: 540 });
  assert.equal(await page.locator('main').evaluate(el => el.scrollWidth - el.clientWidth), 0);
  assert.ok(await metadata.getByText('description', { exact: true }).evaluate(el => {
    const text = document.createRange();
    text.selectNodeContents(el);
    return text.getClientRects().length === 1;
  }), '常用字段名不应只剩最后一个字母换行');
  await metadata.locator('summary').click();
  await panels.last().locator('summary').click();
  await saveDocument(page, text.replace('试读', '更新'));
  assert.equal(await metadata.locator('dd').first().textContent(), '更新');
  assert.equal(await metadata.evaluate(el => el.open), false);
  assert.equal(await panels.last().evaluate(el => el.open), true);
  assert.ok(await panels.last().locator('summary').evaluate(el => el === document.activeElement));
});

test('保存时文档头的高度和默认开合改变，普通正文仍停在原段落', async t => {
  const body = '# 手册\n\n' + paragraphs(48);
  const fields = 'title: 阅读\nauthor: 小夏\ndate: 2026-12-24\ntags: [文档]\nstatus: 草稿\nversion: 1';
  const document = header => '---\n' + header + '\n---\n\n' + body;
  const { page } = await preview(t, document(fields));
  const anchor = page.locator('article p').nth(30);
  await scrollTo(anchor);
  await settle(page);
  const before = await top(anchor);
  for (const header of [fields + '\nstage: 审核', 'description: |\n' + '  说明文字\n'.repeat(12), fields]) {
    await saveDocument(page, document(header));
    await settle(page);
    assert.ok(Math.abs(await top(anchor) - before) < 1, '文档头不应推走当前段落');
  }
  await page.locator('main').evaluate(el => { el.scrollTop = 0; });
  await saveDocument(page, document('title: 新标题'));
  await settle(page);
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
});

test('增删文档头时，重复段落和相同的代码块不会认错位置', async t => {
  const example = '~~~js\n' + 'example'.repeat(45) + '\n~~~\n\n';
  const body = '# 操作步骤\n\n' + '再次打开文件。\n\n'.repeat(24) + example + example + paragraphs(16);
  const { page } = await preview(t, body);
  await page.setViewportSize({ width: 960, height: 560 });
  await settle(page);
  const code = page.locator('article pre');
  await code.last().evaluate(el => { el.scrollLeft = 125; });
  const anchor = page.locator('article p').nth(23);
  await scrollTo(anchor);
  await settle(page);
  const before = await top(anchor);
  const header = '---\ntitle: 阅读\n---\n\n';
  for (const next of [header + body, body, header + body + '补充。\n\n', body]) {
    await saveDocument(page, next);
    await settle(page);
    assert.ok(Math.abs(await top(anchor) - before) < 1);
    assert.deepEqual(await code.evaluateAll(list => list.map(el => el.scrollLeft)), [0, 125]);
  }
});

test('修改正在读的同名标题时，保存不会跳回前面的同名章节', async t => {
  const text = '# 接口\n\n## 初始化\n\n### 参数\n\n' + paragraphs(16) + '## 刷新\n\n### 参数\n\n' + paragraphs(20);
  const { page } = await preview(t, text);
  const target = page.locator('article h3').last();
  await scrollTo(target);
  await settle(page);
  const before = await top(target);
  await saveDocument(page, text.replace('## 刷新\n\n### 参数', '## 刷新\n\n### 网络参数'));
  await settle(page);
  assert.ok(Math.abs(await top(target) - before) < 1);
});

test('全文搜索按正文计数，可跨行内格式、前后循环并展开嵌套结果，关闭后不改变选区和源码', async t => {
  const text = '# 测试QA\n\n测试**QA**\n\n' + paragraphs(20)
    + '<details><summary>外层</summary>\n<details><summary>内层</summary>\n\n'
    + '| 结果 |\n| --- |\n| 测试qa |\n\n</details>\n</details>\n\n' + paragraphs(16)
    + '~~~js\nconst a = "测试Qa";\n~~~\n\n<details><summary>无关</summary>\n\n不打开\n\n</details>';
  const { page } = await preview(t, text);
  const button = page.getByRole('button', { name: '全文搜索' });
  const search = page.getByRole('searchbox');
  const counter = page.getByRole('search').getByRole('status');
  assert.ok(await button.isVisible());
  await page.keyboard.press('Control+f');
  assert.ok(await search.evaluate(el => el === document.activeElement));
  await search.fill('测试qa');
  assert.equal(await counter.innerText(), '1 / 4');
  assert.equal(await page.locator('details[open]').count(), 0);
  const active = () => page.evaluate(() => {
    const hit = [...CSS.highlights.get('current-match')][0];
    const pane = document.querySelector('main').getBoundingClientRect();
    const rect = hit.getBoundingClientRect();
    return [hit.toString(), rect.top >= pane.top && rect.bottom <= pane.bottom];
  });
  assert.deepEqual(await active(), ['测试QA', true]);
  await search.press('Enter');
  assert.equal(await counter.innerText(), '2 / 4');
  assert.deepEqual(await active(), ['测试QA', true]);
  await search.press('Enter');
  assert.equal(await page.locator('details[open]').count(), 2);
  assert.deepEqual(await active(), ['测试qa', true]);
  await page.getByRole('button', { name: '下一处' }).click();
  assert.deepEqual(await active(), ['测试Qa', true]);
  await page.getByRole('button', { name: '下一处' }).click();
  assert.equal(await counter.innerText(), '1 / 4');
  await search.press('Shift+Enter');
  assert.equal(await counter.innerText(), '4 / 4');
  await page.getByRole('button', { name: '上一处' }).click();
  assert.equal(await counter.innerText(), '3 / 4');
  await search.fill('[.*');
  assert.equal(await counter.innerText(), '0 / 0');
  assert.ok(await page.getByRole('button', { name: '下一处' }).isDisabled());
  await search.fill('测试qa');
  await search.press('Escape');
  assert.equal(await search.isVisible(), false);
  assert.equal(await page.evaluate(() => CSS.highlights.size), 0);
  assert.equal(await page.evaluate(() => getSelection().toString()), '');
  assert.equal(await page.locator('#source').textContent(), text);
  await button.click();
  assert.equal(await search.inputValue(), '测试qa');
  await page.getByRole('button', { name: '关闭搜索' }).click();
  assert.ok(await button.evaluate(el => el === document.activeElement));
});

test('搜索跟随视图和保存更新，切换文档后清除旧查询；宽表和长代码中的命中可见', async t => {
  const text = '---\ndescription: 验收\n---\n\n# 验收\n\n'
    + '| 项 | 说明 | 路径 | 位置 | 结果 |\n| --- | --- | --- | --- | --- |\n'
    + '| a | 阅读检查 | 01234567890123456789 | 第二行 | 宽表命中 |\n\n'
    + '~~~js\nconst word = "' + 'abc'.repeat(60) + '代码命中";\n~~~\n\n标记<br>换行。\n';
  const { page } = await preview(t, text);
  await page.locator('.wrap-code').click();
  await page.keyboard.press('Meta+f');
  const query = page.getByRole('searchbox'), count = page.getByRole('search').getByRole('status');
  for (const value of ['宽表命中', '代码命中']) {
    await query.fill(value);
    assert.equal(await count.innerText(), '1 / 1');
    assert.ok(await page.evaluate(() => {
      const range = [...CSS.highlights.get('current-match')][0];
      const rect = range.getBoundingClientRect();
      const box = range.startContainer.parentElement.closest('.reader-table,pre');
      const left = box.querySelector('th')?.getBoundingClientRect().right || box.getBoundingClientRect().left;
      return rect.left >= left && rect.right <= box.getBoundingClientRect().right;
    }), value);
  }
  for (const value of ['标记换行', '复制代码', '<br>']) {
    await query.fill(value);
    assert.equal(await count.innerText(), '0 / 0');
  }
  await page.locator('#toggle-source').click();
  assert.equal(await count.innerText(), '1 / 1');
  await query.fill('验收');
  await query.press('Enter');
  await saveDocument(page, text + '\n\n验收通过。');
  assert.equal(await query.inputValue(), '验收');
  assert.equal(await count.innerText(), '2 / 3');
  await page.locator('#view-read').click();
  assert.equal(await count.innerText(), '2 / 3');
  await page.evaluate(() => {
    const toolOutput = { ...window.openai.toolOutput, resourceUri: 'codex-resource://other' };
    window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { toolOutput } } }));
  });
  assert.equal(await query.isVisible(), false);
  assert.equal(await page.evaluate(() => CSS.highlights.size), 0);
  await page.keyboard.press('Meta+f');
  assert.equal(await query.inputValue(), '');
});

test('搜索不计界面标签，图表重绘后仍高亮当前图中的文字', async t => {
  const text = '---\ntitle: 示例\n---\n\n# 流程\n\n~~~mermaid\nflowchart LR\n  A["检查明细"] --> B["完成"]\n~~~\n';
  const { page } = await preview(t, text, { colorScheme: 'light' });
  await page.locator('.mermaid svg').waitFor();
  await page.locator('#toggle-search').click();
  const query = page.getByRole('searchbox');
  const current = () => page.evaluate(() => [...(CSS.highlights.get('current-match') || [])][0]?.toString());
  await query.fill('检查明细');
  assert.equal(await current(), '检查明细');
  const before = await page.locator('.mermaid svg').elementHandle();
  await page.emulateMedia({ colorScheme: 'dark' });
  await before.waitForElementState('hidden');
  await page.locator('.mermaid svg').waitFor();
  await settle(page);
  assert.equal(await current(), '检查明细');
  await query.fill('文档信息');
  assert.equal(await current(), undefined);
});

test('复制全文使用当前已保存的 Markdown，保留原始换行和文档头，受限时允许手动复制', async t => {
  const text = '---\r\nname: 试读\r\n---\r\n# 文档\r\n\r\n**原文**<br>第二行  \r\n';
  const { page } = await preview(t, text);
  const copy = page.getByRole('button', { name: '复制全文', exact: true });
  assert.ok(await copy.isVisible());
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
    document.execCommand = () => false;
  });
  await copy.click();
  assert.equal(await page.evaluate(() => window.copied), text);
  await page.getByText('已复制全文', { exact: true }).waitFor();
  assert.equal(await page.locator('#source').isVisible(), false);
  const updated = text + '\t保存后\r\n';
  await page.locator('#toggle-source').click();
  await saveDocument(page, updated);
  await copy.press('Enter');
  assert.equal(await page.evaluate(() => window.copied), updated);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied'); }; });
  await copy.click();
  const dialog = page.getByRole('dialog', { name: '复制全文' });
  await dialog.waitFor();
  const field = dialog.getByRole('textbox');
  assert.equal(await field.inputValue(), updated.replaceAll('\r\n', '\n'));
  assert.ok(await field.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length));
  assert.equal(await field.evaluate(el => {
    const clipboardData = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
    return clipboardData.getData('text/plain');
  }), updated);
  await saveDocument(page, '# 之后的版本');
  assert.equal(await dialog.isVisible(), false);
  await page.evaluate(() => { navigator.clipboard.writeText = () => new Promise((_, fail) => { window.fail = fail; }); });
  await copy.click();
  await saveDocument(page, '# 更新的版本');
  await page.evaluate(() => window.fail(new Error('denied')));
  assert.equal(await dialog.isVisible(), false);
});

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
  await page.getByText('已复制标题链接', { exact: true }).waitFor();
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
  const field = page.getByRole('dialog', { name: '复制标题链接' }).getByRole('textbox');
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
    showLabel: node.querySelector('span').checkVisibility(),
  }));
  const scroll = () => page.locator('main').evaluate(node => node.scrollTop);
  await page.getByRole('link', { name: '坏链接' }).click();
  assert.equal(await back.isVisible(), false);
  for (const width of [250, 260, 280, 301, 315, 316, 320, 336, 337, 390, 900]) {
    await page.setViewportSize({ width, height: 530 });
    await scrollTo(start);
    const before = await scroll(), initialHeight = await height();
    const initialButton = await browserButton();
    assert.equal(initialButton.showLabel, width > 480);
    await start.press('Enter');
    await back.waitFor();
    assert.equal((await back.innerText()).trim(), '返回原处');
    assert.equal(await back.locator('svg').isVisible(), width > 350);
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
  ` });
  await page.getByRole('link', { name: '跳转' }).click();
  await page.getByRole('button', { name: '返回原处' }).waitFor();
  await page.getByRole('button', { name: '全文搜索' }).click();
  await page.getByRole('searchbox').fill('保存');
  for (const width of [250, 270, 271, 280, 300, 301, 315, 316, 317, 318, 320, 336, 337, 360, 361, 380, 381, 390, 410, 421, 440, 480, 481, 789, 790, 910]) {
    await page.setViewportSize({ width, height: 530 });
    const buttons = await page.locator('header > [role=group] button:visible').evaluateAll(nodes => nodes.map(node => ({
      label: node.ariaLabel || node.innerText.trim(), top: node.offsetTop, left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right
    })));
    assert.deepEqual(buttons.map(item => item.label), ['目录', '查看正文', '查看源码', '返回原处', '全文搜索', '复制全文', '在浏览器打开']);
    assert.ok(buttons.every((item, i) => item.top === buttons[0].top && item.right <= width
      && (!i || item.left >= buttons[i - 1].right)),
      'Toolbar wrapped or overflowed at ' + width + 'px');
    assert.ok(await page.getByRole('search').evaluate(bar => {
      const input = bar.querySelector('input');
      return bar.scrollWidth <= bar.clientWidth && input.clientWidth >= 70
        && [...bar.querySelectorAll('button')].every(button =>
          Math.abs(button.offsetTop + button.offsetHeight / 2 - input.offsetTop - input.offsetHeight / 2) <= 1);
    }), '搜索栏挤出可用宽度 ' + width);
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

test('表格前的标题和普通标题同宽，触屏仍能点击标题链接', async t => {
  const title = '这是比较长的说明，包含多列文字与特殊格式的表格';
  const text = '## ' + title + '\n\n| 项目 | 状态 |\n|---|---|\n| 同步 | 完成 |\n\n## ' + title + '\n\n正文';
  const { page } = await preview(t, text, { hasTouch: true });
  const headings = page.locator('article h2');
  for (const width of [250, 280, 320, 440, 600]) {
    await page.setViewportSize({ width, height: 540 });
    const [first, second] = await headings.evaluateAll(list => list.map(el => el.offsetWidth));
    assert.equal(first, second, '表格上方无需预留按钮宽度，窗宽 ' + width);
    await headings.first().locator('button.copy-heading').tap({ trial: true });
  }
});

test('说明表和数据表统一使用细网格，保留列对齐、选区和链接', async t => {
  const text = '# 说明\n\n| 操作 | 位置 | 状态 |\n| --- | --- | ---: |\n| 复制 | 页首 | 正常 |\n\n'
    + paragraphs(10) + '## 清单\n\n| ID | 进度 | 信息 | 记录 | 方法 | 日期 |\n'
    + '|---|---|---|---|---|---:|\n| 1 | [进度说明](#说明) | 设备编号 | 同步时间 | 手动检查 | 2026-12-01 |';
  const { page } = await preview(t, text);
  const article = page.locator('article');
  const tables = article.locator('table');
  assert.equal(await tables.count(), 2);
  assert.equal(await article.getByRole('button', { name: /展开表格/, includeHidden: true }).count(), 0);
  const cellStyle = table => table.locator('td').last().evaluate(el => {
    const style = getComputedStyle(el);
    return [style.borderInlineStartWidth, style.borderTopWidth, style.textAlign, style.verticalAlign];
  });
  for (const table of await tables.all()) {
    assert.deepEqual(await cellStyle(table), ['1px', '1px', 'right', 'middle']);
    assert.equal(await table.evaluate(el => getComputedStyle(el).fontSize), '13.5px');
  }
  await page.setViewportSize({ width: 1120, height: 580 });
  assert.ok(await tables.first().evaluate(el => {
    const box = el.closest('.reader-table');
    return getComputedStyle(el).fontSize === '14px' && getComputedStyle(box).borderRadius === '12px'
      && Math.abs(el.getBoundingClientRect().width - box.clientWidth) < 1;
  }));
  const cell = tables.last().locator('td').nth(4);
  await cell.click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await cell.evaluate(td => {
    getSelection().selectAllChildren(td);
    return getSelection().toString();
  }), '手动检查');
  await tables.last().getByRole('link').click();
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
  await saveDocument(page, '# 新清单\n\n文件已更新');
  assert.equal(await page.locator('table').count(), 0);
});

test('搜索长表末列时，命中在吸顶表头下方、固定首列右侧，整页不会横滚', async t => {
  const rows = Array.from({ length: 25 }, (_, i) =>
    '| ' + (i + 1) + ' | 离线下载 | 2026 年 12 月 | 自动 | 213.4 MB | 正常 | ' + (i === 17 ? '宽表命中' : '继续') + ' |');
  const text = '| 序号 | 文件名称 | 最近更新时间 | 下载方式 | 文件大小 | 下载状态 | 后续操作 |\n'
    + '|---|---|---|---|---:|---|---|\n' + rows.join('\n');
  const { page } = await preview(t, text);
  await page.locator('#toggle-search').click();
  const query = page.getByRole('searchbox');
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    for (const width of [320, 420, 640, 1050]) {
      await page.setViewportSize({ width, height: 535 });
      await query.fill('');
      await page.locator('.reader-table').evaluate(box => { box.scrollLeft = 0; });
      await settle(page);
      await query.fill('宽表命中');
      await settle(page);
      assert.ok(await page.locator('.reader-table').evaluate(box => {
        const main = box.closest('main');
        const table = box.querySelector('table');
        const head = table.tHead.getBoundingClientRect();
        const first = table.rows[18].cells[0].getBoundingClientRect();
        const bounds = box.getBoundingClientRect();
        const rect = [...CSS.highlights.get('current-match')][0].getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return Math.abs(head.top - main.getBoundingClientRect().top) < 1
          && Math.abs(first.left - bounds.left - box.clientLeft) < 1
          && hit?.closest('td') === table.rows[18].cells[6]
          && rect.left >= first.right && rect.right <= bounds.right && rect.top >= head.bottom
          && main.scrollWidth === main.clientWidth;
      }), colorScheme + ' ' + width);
    }
  }
});

test('宽表的横向阅读位置跨视图和保存保留，搜索不会拉回已滚走的读者', async t => {
  const table = '| 序号 | 文件名称 | 最近更新时间 | 下载方式 | 文件大小 | 下载状态 | 备注 | 统计时间 | 负责人 | 核对结果 |\n'
    + '|---|---|---|---|---:|---|---|---|---|---|\n' + Array.from({ length: 30 }, (_, i) =>
      '| ' + i + ' | 离线下载 | 2026 年 12 月 | 自动 | 213.4 MB | 正常 | 特别说明 | 2026-12-24 | 小夏 | '
        + (i === 15 ? '目标单元' : '未完成') + ' |').join('\n');
  const { page } = await preview(t, table);
  await page.locator('#toggle-search').click();
  await page.locator('#find-query').fill('目标单元');
  await settle(page);
  const box = page.locator('.reader-table');
  const left = () => box.evaluate(el => el.scrollLeft);
  const start = await left();
  assert.ok(start > 0);
  await page.locator('#toggle-source').click();
  await settle(page);
  await page.locator('#view-read').click();
  await settle(page);
  assert.equal(await left(), start);
  await saveDocument(page, '新说明\n\n' + table);
  await settle(page);
  assert.equal(await left(), start);
  assert.ok(await box.evaluate(el => {
    const hit = [...CSS.highlights.get('current-match')][0].getBoundingClientRect();
    return hit.right <= el.getBoundingClientRect().right &&
      document.elementFromPoint(hit.x + 2, hit.y + 2)?.closest('td')?.textContent === '目标单元';
  }));
  await saveDocument(page, '新说明\n\n' + table.replace('未完成', '已完成'));
  await settle(page);
  assert.equal(await left(), start, '修改别行时保留宽表位置');
  await box.evaluate(el => { el.scrollLeft = 0; el.closest('main').scrollTop = 0; });
  await saveDocument(page, table + '\n\n后文');
  await settle(page);
  assert.equal(await left(), 0);
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
});

test('长代码保存后保留各自的横向位置，换文件时清空', async t => {
  const first = '~~~js\nconsole.log("' + 'value'.repeat(50) + '");\n~~~\n\n';
  const second = '~~~js\nconsole.log("' + 'word'.repeat(60) + '");\n~~~\n\n';
  const { page } = await preview(t, first + second);
  await page.setViewportSize({ width: 960, height: 560 });
  await settle(page);
  const code = page.locator('article pre');
  const positions = () => code.evaluateAll(list => list.map(el => el.scrollLeft));
  await code.evaluateAll(list => list.forEach((el, i) => { el.scrollLeft = (i + 1) * 125; }));
  await saveDocument(page, second + first + '后文');
  await settle(page);
  assert.deepEqual(await positions(), [250, 125]);
  await saveDocument(page, second.replace('word', 'text') + first);
  await settle(page);
  assert.deepEqual(await positions(), [250, 125], '编辑同一个代码块时保留位置');
  await page.evaluate(() => {
    const toolOutput = { ...window.openai.toolOutput, resourceUri: 'codex-resource://other' };
    window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { toolOutput } } }));
  });
  await settle(page);
  assert.deepEqual(await positions(), [0, 0]);
});

test('查看源码时保存，移位的代码块仍保留手动关闭折行后的横向位置', async t => {
  const first = '~~~js\nconsole.log("' + 'first'.repeat(32) + '");\n~~~\n\n';
  const second = '~~~js\nconsole.log("' + 'second'.repeat(32) + '");\n~~~\n\n';
  const { page } = await preview(t, first + second);
  await page.locator('.wrap-code').first().click();
  const code = page.locator('article pre');
  await code.first().evaluate(el => { el.scrollLeft = 148; });
  await page.locator('#toggle-source').click();
  await saveDocument(page, '# 新标题\n\n' + first + second);
  await page.locator('#view-read').click();
  await settle(page);
  assert.deepEqual(await code.evaluateAll(list => list.map(el => el.scrollLeft)), [148, 0]);
  await saveDocument(page, '# 新标题\n\n' + second.replace('second', 'changed'));
  await settle(page);
  assert.equal(await page.locator('.wrap-code').getAttribute('aria-pressed'), 'true');
  assert.equal(await code.evaluate(el => el.scrollLeft), 0);
});

test('相同代码块分别记住横滚和折行，删前一块或改后一块不会串位', async t => {
  const sample = word => '~~~js\n' + word.repeat(40) + '\n~~~\n\n';
  const a = sample('first'), b = sample('second');
  const { page } = await preview(t, a + b + b);
  const code = page.locator('article pre');
  const states = () => code.evaluateAll(list => list.map(el => [el.scrollLeft, el.parentElement.hasAttribute('data-wrapped')]));
  await page.locator('.wrap-code').nth(1).click();
  await code.nth(1).evaluate(el => { el.scrollLeft = 145; });
  await saveDocument(page, b + b);
  await settle(page);
  assert.deepEqual(await states(), [[145, false], [0, true]]);
  await page.locator('.wrap-code').last().click();
  await code.last().evaluate(el => { el.scrollLeft = 265; });
  for (const text of [b + sample('changed'), b + b]) {
    await saveDocument(page, text);
    await settle(page);
    assert.deepEqual(await states(), [[145, false], [265, false]]);
  }
});

test('搜索自动展开折叠表格时，中间列的首次命中不会被首列覆盖', async t => {
  const text = '<details>\n<summary>同步记录</summary>\n\n'
    + '| 序号 | 书名 | 最近更新 | 完成比例 | 位置 | 页码 | 来源 | 总大小 | 下载方式 | 同步时间 | 设备编号 |\n'
    + '|---|---|---|---|---|---|---|---|---|---|---|\n'
    + '| 16 | 杭州游记 | 2026-12-18 | 80% | 西湖 | 360 | 书签 | 269.8 MB | 自动 | 19:22 | 设备甲 |\n\n</details>';
  const { page } = await preview(t, text);
  await page.setViewportSize({ width: 320, height: 520 });
  await page.locator('#toggle-search').click();
  await page.getByRole('searchbox').fill('西湖');
  await settle(page);
  assert.ok(await page.locator('.reader-table[data-frozen]').evaluate(box => {
    const hit = [...CSS.highlights.get('current-match')][0].getBoundingClientRect();
    return hit.left >= box.querySelector('td').getBoundingClientRect().right
      && document.elementFromPoint(hit.left + 2, hit.top + 2)?.closest('td')?.textContent === '西湖';
  }));
});

test('The original table header tracks vertical reading, horizontal panning and resize, then exits with its table', async t => {
  const rows = Array.from({ length: 45 }, (_, i) => '| ' + i + ' | 离线下载 | 2026 年 12 月 | 自动 | 213.4 MB | 正常 | 继续 |').join('\n');
  const text = '# 清单\n\n| 序号 | 文件名称 | 最近更新时间 | 下载方式 | 文件大小 | 下载状态 | 后续操作 |\n'
    + '|---|---|---|---|---|---|---|\n' + rows + '\n\n## 后文\n\n' + paragraphs(16);
  const { page, open } = await preview(t, text);
  const table = page.locator('table');
  const viewport = page.locator('.reader-table');
  const head = table.locator('thead');
  for (const width of [320, 870, 380]) {
    await page.setViewportSize({ width, height: 480 });
    await scrollTo(table.locator('tbody tr').nth(16));
    await viewport.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await settle(page);
    if (width === 320) assert.ok(await viewport.evaluate(el => el.scrollLeft > 0));
    assert.ok(await table.evaluate(el => {
      const first = el.rows[18].cells[0];
      const cell = first.getBoundingClientRect();
      const viewport = el.closest('.reader-table');
      const pane = viewport.getBoundingClientRect();
      const at = (x, y) => document.elementFromPoint(x, y).closest('td,th');
      const left = cell.left + cell.width / 2;
      return Math.abs(cell.left - pane.left - viewport.clientLeft) < 1
        && at(left, cell.top + 10) === first
        && at(left, el.tHead.getBoundingClientRect().top + 10) === el.rows[0].cells[0]
        && viewport.hasAttribute('data-frozen') === (viewport.scrollWidth > viewport.clientWidth);
    }), 'The fixed corner stays above the frozen body cells at width ' + width);
    assert.ok(Math.abs(await top(head)) < 1);
    assert.equal(await head.count(), 1);
    assert.ok(await table.evaluate(el => {
      const row = el.rows[17];
      const viewport = el.closest('.reader-table');
      const rect = viewport.getBoundingClientRect();
      const cell = document.elementFromPoint(rect.left + 50, el.closest('main').getBoundingClientRect().top + 10);
      return cell.closest('thead') === el.tHead && viewport.scrollHeight === viewport.clientHeight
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
  assert.ok(await tables.nth(1).evaluate(el => el.rows[0].cells[0].offsetWidth > el.parentElement.clientWidth * .3));
  await page.locator('.reader-table').evaluateAll(list => list.forEach(box => { box.scrollLeft = box.scrollWidth; }));
  await settle(page);
  assert.deepEqual(await tables.evaluateAll(list => list.map(el => {
    const box = el.closest('.reader-table');
    const x = el.rows[1].cells[0].getBoundingClientRect().left - box.getBoundingClientRect().left;
    return [box.scrollLeft > 0, x === box.clientLeft, el.querySelectorAll('td').length, el.tHead.classList.contains('pinned')];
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
  assert.equal(await page.locator('.reader-table[data-frozen]').count(), 0);
});

test('代码语言沿用围栏中的写法，换行和复制都不含标签，未标注的代码不猜语言', async t => {
  const body = 'std::cout << "' + 'long'.repeat(24) + '";\n';
  const text = '~~~c++ {cmd=node}\n' + body + '~~~\n\n> ```js\n> 1\n> ```\n\n~~~\nraw\n~~~\n\n    plain\n';
  const { page } = await preview(t, text);
  const boxes = page.locator('.reader-code');
  assert.equal(await boxes.count(), 4);
  assert.deepEqual(await boxes.locator('.code-language').allTextContents(), ['c++', 'js']);
  const box = boxes.first(), pre = box.locator('pre');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
  });
  await box.locator('.copy-code').click();
  assert.equal(await page.evaluate(() => window.copied), body);
  await box.locator('.wrap-code').click();
  assert.equal(await pre.textContent(), body);
  for (const width of [260, 720]) {
    await page.setViewportSize({ width, height: 540 });
    await settle(page);
    assert.ok(await box.evaluate(el => {
      const label = el.querySelector('.code-language').getBoundingClientRect();
      const copy = el.querySelector('.copy-code').getBoundingClientRect();
      const code = el.querySelector('pre').getBoundingClientRect();
      return label.width && label.right < copy.left && copy.bottom <= code.top && label.bottom <= code.top
        && code.width === el.clientWidth;
    }));
  }
});

test('只有顶层长代码可以借用两侧空白，缩窄和重新展开后宽度稳定', async t => {
  const line = 'x'.repeat(160);
  const text = '正文\n\n~~~js\nsum();\n~~~\n\n~~~js\n' + line + '\n~~~\n\n'
    + '> ~~~js\n> ' + line + '\n> ~~~\n\n- 列表\n\n  ~~~js\n  ' + line + '\n  ~~~';
  const { page } = await preview(t, text);
  for (const width of [1140, 780, 720, 320, 1140]) {
    await page.setViewportSize({ width, height: 690 });
    await settle(page);
    const result = await page.locator('article').evaluate(article => {
      const pane = article.closest('main');
      const bounds = el => el.getBoundingClientRect();
      const p = bounds(article.querySelector('p'));
      const [short, long] = article.querySelectorAll(':scope > .reader-code');
      const nested = [...article.querySelectorAll(':is(blockquote, li) .reader-code')];
      return {
        short: [bounds(short).left - p.left, bounds(short).right - p.right],
        extra: [p.left - bounds(long).left, bounds(long).right - p.right],
        nested: nested.map(box => {
          const parent = bounds(box.parentElement);
          return bounds(box).left >= parent.left && bounds(box).right <= parent.right;
        }),
        overflow: pane.scrollWidth - pane.clientWidth,
        wrapped: long.hasAttribute('data-wrapped')
      };
    });
    const extra = Math.max(0, Math.min(50, (width - 720) / 2));
    assert.deepEqual(result, { short: [0, 0], extra: [extra, extra], nested: [true, true],
      overflow: 0, wrapped: width <= 540 }, '阅读栏宽度 ' + width);
  }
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
  await page.locator('#view-read').click();
  assert.ok(Math.abs(await lineY(13) - before) < 1);
  await toggle.click();
  await scrollTo(page.locator('#source span').filter({ hasText: 'send(20,' }));
  await page.locator('#view-read').click();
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

test('在折叠块的宽表中滚到最右侧，保存后仍停在原数据行', async t => {
  const columns = '0123456789'.repeat(12);
  const table = '| 编号 | 路径 | 状态 |\n|---|---|---|\n' + Array.from({ length: 50 }, (_, i) =>
    '| ' + i + ' | ' + columns + ' | 完成 |').join('\n');
  const text = '<details open>\n<summary>进度</summary>\n\n' + table + '\n\n</details>';
  const { page } = await preview(t, text);
  const row = page.locator('tbody tr').nth(22);
  await scrollTo(row);
  await page.locator('thead.pinned').waitFor();
  assert.ok(await page.locator('.reader-table').evaluate(box => {
    box.scrollLeft = box.scrollWidth;
    return box.scrollLeft > box.clientWidth;
  }));
  await settle(page);
  const before = await top(row);
  await saveDocument(page, text.replace('完成 |', '完成 |' + '\n| 新增 | 其他 | 完成 |'));
  await settle(page);
  assert.ok(Math.abs(await top(page.locator('tbody tr').nth(23)) - before) < 1);
});
