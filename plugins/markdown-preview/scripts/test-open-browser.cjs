'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { render, viewerHtml } = require('./render.cjs');
const { createDocumentWatches } = require('./watch.cjs');
const { createBrowserPreviews } = require('./browser-preview.cjs');
const { buildBrowserHtml } = require('./browser-html.cjs');

const openTool = 'markdown_preview_open_browser';
const timeout = 15000;
const markdown = (title, marker) => '# ' + title + '\n\n' + marker + '\n\n'
  + '$E=mc^2$\n\n```mermaid\nflowchart LR\n  A[Source] --> B[Browser]\n```\n\n'
  + '```javascript\nconst browserPreview = true;\n```\n\n'
  + '[External page](https://example.com/browser-preview-external)\n\n'
  + '[Local document](./other.md)\n\n'
  + Array.from({ length: 65 }, (_, i) => 'Paragraph ' + i + ' keeps this document scrollable.\n\n').join('')
  + '## Destination section\n\nDESTINATION_SECTION\n';

(async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-preview-browser-test-')));
  const transport = new StdioClientTransport({
    command: process.execPath,
    // Exercise MCP validation and HTML bootstrapping without launching a desktop application.
    args: ['--no-global-search-paths', '-e',
      'require(' + JSON.stringify(require.resolve('./browser.cjs')) + ').openBrowser = async () => {};\n'
      + 'require(' + JSON.stringify(require.resolve('./server.cjs')) + ');'],
    stderr: 'pipe', env: { ...process.env },
  });
  const client = new Client({ name: 'markdown-preview-browser-test', version: '1.0.0' });
  const watches = createDocumentWatches({ render });
  const launches = [];
  const previews = createBrowserPreviews({ watches, buildHtml: buildBrowserHtml,
    openBrowser: async url => { launches.push(url); } });
  const results = [], pageErrors = [], serverLog = [];
  transport.stderr?.on('data', chunk => serverLog.push(chunk.toString()));
  let browser, template;

  const check = async (name, run) => {
    try {
      const evidence = await run();
      results.push({ name, pass: true, evidence });
    } catch (error) {
      results.push({ name, pass: false, error: error.stack });
    }
    console.log((results.at(-1).pass ? 'PASS: ' : 'FAIL: ') + name);
  };

  const openDocument = async (name, text) => {
    const file = path.join(directory, name + '.md');
    await fs.writeFile(file, text);
    const result = await client.callTool({ name: 'markdown_preview_open',
      arguments: { file: { name: path.basename(file), resourceUri: 'codex-resource://browser-' + name } },
      _meta: { 'openai/resource': { path: file } } });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.structuredContent.text, text);
    return { file, output: result.structuredContent };
  };

  const withViewer = async (document, options, run) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
    const host = await context.newPage();
    const session = { file: document?.file, output: document?.output, calls: [], browserReplies: [], urls: [] };
    host.on('pageerror', error => pageErrors.push(error.message));
    try {
      await host.exposeFunction('__callMarkdownTool', async params => {
        const request = { name: params.name, arguments: params.arguments,
          _meta: { 'openai/resource': { path: session.file } } };
        let result;
        if (request.name === openTool && !options.viaMcp) {
          // Exercise the real HTTP service and renderer without opening a native browser window.
          result = session.browserReplies.length ? session.browserReplies.shift() : {
            structuredContent: await previews.open({ path: session.file,
              name: request.arguments.file.name, resourceUri: request.arguments.file.resourceUri },
            request.arguments.preferences),
          };
        } else result = await client.callTool(request);
        if (request.name === openTool && result.structuredContent?.url) session.urls.push(result.structuredContent.url);
        session.calls.push({ request, result });
        return result;
      });
      await host.setContent('<iframe title="Markdown Preview" style="width:100%;height:850px;border:0"></iframe>');
      const html = template.replace('<script>', () => '<script>window.openai='
        + JSON.stringify({ toolOutput: document?.output }).replace(/</g, '\\u003c') + ';</script><script>');
      await host.evaluate(({ html, supportsTools }) => {
        const iframe = document.querySelector('iframe');
        window.__toolCalls = [];
        window.__holdBrowser = false;
        window.__heldBrowser = null;
        window.addEventListener('message', async event => {
          const message = event.data;
          if (event.source !== iframe.contentWindow || message?.jsonrpc !== '2.0' || !message.method || !message.id) return;
          let result;
          if (message.method === 'ui/initialize') {
            result = { protocolVersion: '2026-01-26', hostInfo: { name: 'browser-test-host', version: '1.0.0' },
              hostCapabilities: supportsTools ? { serverTools: {} } : {} };
          } else if (message.method === 'tools/call') {
            window.__toolCalls.push(message);
            try { result = await window.__callMarkdownTool(message.params); }
            catch (error) {
              iframe.contentWindow.postMessage({ jsonrpc: '2.0', id: message.id,
                error: { code: -32603, message: error.message } }, '*');
              return;
            }
            if (message.params.name === 'markdown_preview_open_browser' && window.__holdBrowser) {
              window.__heldBrowser = { id: message.id, result };
              window.__holdBrowser = false;
              return;
            }
          } else {
            iframe.contentWindow.postMessage({ jsonrpc: '2.0', id: message.id,
              error: { code: -32601, message: 'Unsupported test host method: ' + message.method } }, '*');
            return;
          }
          iframe.contentWindow.postMessage({ jsonrpc: '2.0', id: message.id, result }, '*');
        });
        iframe.srcdoc = html;
      }, { html, supportsTools: options?.supportsTools !== false });
      const frame = await (await host.locator('iframe').elementHandle()).contentFrame();
      await frame.locator('#open-browser').waitFor({ timeout });
      if (document) {
        await frame.waitForFunction(text => document.getElementById('source').textContent === text, document.output.text, { timeout });
      }
      await run({ host, frame, session, context });
    } finally { await context.close(); }
  };

  const releaseBrowser = host => host.evaluate(() => {
    const held = window.__heldBrowser;
    document.querySelector('iframe').contentWindow.postMessage({ jsonrpc: '2.0', id: held.id, result: held.result }, '*');
    window.__heldBrowser = null;
  });

  const waitForOpened = async (host, frame) => {
    await host.waitForFunction(() => window.__toolCalls.some(call => call.params.name === 'markdown_preview_open_browser'), undefined, { timeout });
    await frame.waitForFunction(() => !document.getElementById('open-browser').disabled, undefined, { timeout });
  };

  const waitForDocument = (page, text, title) => page.waitForFunction(({ text, title }) =>
    document.getElementById('source').textContent === text
      && document.getElementById('content').textContent.includes(title)
      && document.getElementById('toc').textContent.includes('Destination section'), { text, title }, { timeout });

  const withBrowserPage = async (url, run) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await page.goto(url);
      await page.locator('#content h1').waitFor({ timeout });
      await run({ page, context });
    } finally { await context.close(); }
  };

  const withReport = async (name, run) => {
    const sample = (await fs.readFile(path.join(__dirname, '../tests/fixtures/disclosures.md'), 'utf8')).replaceAll('\r\n', '\n');
    let text = '# 验收\n\n[定位原因](#失败原因)\n\n' + '前文段落\n\n'.repeat(40)
      + sample + '\n[查看详情](#不存在)\n\n' + '后文段落\n\n'.repeat(40);
    const document = await openDocument(name, text);
    await withViewer(document, {}, async ({ host, frame, session }) => {
      await frame.locator('#open-browser').click();
      await waitForOpened(host, frame);
      await withBrowserPage(session.urls[0], async ({ page }) => {
        const save = async next => {
          text = next;
          await fs.writeFile(document.file, text);
          await Promise.all([frame, page].map(reader => reader.waitForFunction(
            expected => document.getElementById('source').textContent === expected, text, { timeout })));
        };
        await run({ frame, page, text, save });
      });
    });
    assert.equal(await fs.readFile(document.file, 'utf8'), text);
  };

  const openTitles = reader => reader.locator('#content details[open] > summary').allTextContents();
  const summary = (reader, name) => reader.locator('#content summary').filter({ hasText: name });
  const inView = locator => locator.evaluate(el => {
    const rect = el.getBoundingClientRect(), pane = document.getElementById('main').getBoundingClientRect();
    return el.checkVisibility() && rect.height > 0 && rect.top >= pane.top && rect.bottom <= pane.bottom;
  });

  try {
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some(tool => tool.name === openTool));
    template = await viewerHtml();
    browser = await chromium.launch({ headless: true,
      executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined });

    await check('The browser button requires a valid current document', async () => {
      await withViewer(null, {}, async ({ frame, session }) => {
        assert.equal(await frame.locator('#open-browser').isDisabled(), true);
        assert.equal(session.calls.some(call => call.request.name === openTool), false);
      });
      const document = await openDocument('valid-document', markdown('Valid title', 'VALID_DOCUMENT'));
      await withViewer(document, {}, async ({ frame }) => {
        assert.equal(await frame.getByRole('button', { name: '在浏览器打开', exact: true }).isEnabled(), true);
        assert.match(await frame.locator('#open-browser').innerText(), /在浏览器打开/);
      });
      return { disabledWithoutDocument: true, enabledWithDocument: true };
    });

    await check('The button passes the current file and TOC preference, including from source mode', async () => {
      const document = await openDocument('source-mode-open', markdown('Source mode title', 'SOURCE_MODE_OPEN'));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await frame.locator('#toggle-source').click();
        await frame.locator('#toggle-toc').click();
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        const calls = session.calls.filter(call => call.request.name === openTool);
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].request.arguments, { file: {
          name: document.output.name, resourceUri: document.output.resourceUri,
        }, preferences: { tocVisible: false, position: { ratio: 0 } } });
        assert.equal(calls[0].request._meta['openai/resource'].path, document.file);
        assert.equal(session.urls.length, 1);
        const url = new URL(session.urls[0]);
        assert.equal(url.protocol, 'http:');
        assert.equal(url.hostname, '127.0.0.1');
        await withBrowserPage(session.urls[0], async ({ page }) => {
          assert.equal(await page.locator('#content').isVisible(), true);
          assert.equal(await page.locator('#source').isVisible(), false);
          assert.equal(await page.locator('aside').isVisible(), false);
          assert.equal(await page.locator('#open-browser').isVisible(), false);
          assert.equal(await page.locator('#name').innerText(), document.output.name);
          await page.evaluate(() => localStorage.setItem('markdown-preview:toc', 'visible'));
          await page.addInitScript(() => {
            document.oai = { annotation: { request() { throw new Error('Unexpected annotation'); } } };
          });
          await page.reload();
          await waitForDocument(page, document.output.text, 'Source mode title');
          assert.equal(await page.locator('aside').isVisible(), false,
            'The browser bootstrap TOC preference must take precedence over saved browser preferences');
          await page.locator('#content h1').evaluate(heading => getSelection().selectAllChildren(heading));
          await page.evaluate(() => new Promise(requestAnimationFrame));
          assert.equal(await page.locator('#add-to-chat').isVisible(), false,
            'A standalone browser must not connect to chat even if it has an annotation API');
        });
      });
      return { trustedFileContext: true, tocPreferencePassed: true, renderedReadingViewFromSourceMode: true };
    });

    await check('The browser tab keeps the filename and both readers align their controls before and after a jump', async () => {
      const document = await openDocument('移动端多设备同步与离线阅读指南',
        '# 指南\n\n[前往附录](#附录)\n\n' + '前文\n\n'.repeat(30) + '## 附录\n\n' + '后文\n\n'.repeat(20));
      const toolbar = reader => reader.locator('body > header').evaluate(header => ({
        height: header.offsetHeight,
        buttons: [...header.querySelectorAll('[role=group] > button:not(#open-browser)')].filter(button => button.checkVisibility()).map(button => {
          const { x, y, width, height } = button.getBoundingClientRect();
          const tools = button.closest('[aria-label="阅读工具"]');
          const inset = tools ? tools.getBoundingClientRect().left : 0;
          return { label: button.ariaLabel || button.innerText.trim(), x: x - inset, y, width, height, radius: getComputedStyle(button).borderRadius };
        }),
      }));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], async ({ page }) => {
          assert.equal(await page.title(), document.output.name + ' · Markdown Preview');
          assert.ok(await page.locator('header #name').evaluate(node => node.offsetWidth <= 1 && node.offsetHeight <= 1));
          assert.equal(await page.locator('#open-browser').isVisible(), false);
          for (const width of [280, 400, 960]) {
            await host.locator('iframe').evaluate((node, width) => { node.style.width = width + 'px'; }, width);
            await page.setViewportSize({ width, height: 850 });
            const before = await toolbar(frame);
            assert.deepEqual(await toolbar(page), before);
            for (const reader of [frame, page]) await reader.getByRole('link', { name: '前往附录' }).click();
            const jumped = await toolbar(page);
            assert.deepEqual(jumped, await toolbar(frame));
            assert.equal(jumped.height, before.height);
            assert.deepEqual(jumped.buttons.map(button => button.label), ['目录', '查看正文', '查看源码',
              '返回原处', '全文搜索', '复制全文']);
            for (const reader of [frame, page]) await reader.getByRole('button', { name: '返回原处' }).click();
            assert.deepEqual(await toolbar(page), before);
          }
        });
      });
      return { matchingToolbars: true, fullNameInTab: true };
    });

    await check('Embedded actions stay grouped while opening and reject duplicate clicks', async () => {
      const document = await openDocument('markdown-browser-layout-sample-document', markdown('Busy title', 'BUSY_BUTTON'));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        const geometry = () => frame.evaluate(() => Object.fromEntries([
          ['header', 'body > header'], ['title', '#name'], ['actions', '.reader-actions'],
          ['toc', '#toggle-toc'], ['read', '#view-read'], ['source', '#toggle-source'], ['button', '#open-browser'], ['main', '#main'],
        ].map(([name, selector]) => {
          const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
          return [name, { x, y, width, height }];
        })));
        // End on the narrow pane to exercise the busy state where space is tight.
        const viewportWidth = 320;
        await frame.evaluate(() => document.fonts.ready);
        for (const width of [960, 621, 280, viewportWidth]) {
          await host.setViewportSize({ width, height: 900 });
          const { header, toc, read, source, button } = await geometry();
          assert.equal(toc.y, source.y);
          assert.equal(source.y, button.y);
          const rightInset = header.width - (button.x + button.width);
          assert.ok(toc.x <= 12 && Math.abs(toc.x - rightInset) < 1,
            'Reading controls and browser action should sit at opposite edges');
          const gap = read.x - (toc.x + toc.width);
          assert.ok(gap >= 0 && gap <= 8 && source.x >= read.x + read.width && button.x >= source.x + source.width,
            'Source should stay next to the table of contents');
        }
        const before = await geometry();
        assert.equal(await frame.locator('html').getAttribute('data-surface'), 'embedded');
        assert.ok(before.title.width <= 1 && before.title.height <= 1,
          'The embedded toolbar must not repeat the visible host filename');
        assert.ok(before.actions.x >= 0 && before.actions.x + before.actions.width <= viewportWidth,
          'Reading actions must stay within the narrow pane');
        const label = await frame.locator('#open-browser').innerText();
        const screenshotArea = { x: 0, y: 0, width: viewportWidth, height: 300 };
        await host.screenshot({ path: path.join(directory, 'open-button-before.png'), clip: screenshotArea });
        await host.evaluate(() => { window.__holdBrowser = true; });
        await frame.locator('#open-browser').evaluate(button => { button.click(); button.click(); });
        await host.waitForFunction(() => window.__heldBrowser !== null, undefined, { timeout });
        assert.equal(await frame.locator('#open-browser').isDisabled(), true);
        const pendingLabel = await frame.locator('#open-browser').innerText();
        const pending = await geometry();
        await host.screenshot({ path: path.join(directory, 'open-button-pending.png'), clip: screenshotArea });
        await frame.locator('#open-browser').evaluate(button => button.click());
        assert.equal(session.calls.filter(call => call.request.name === openTool).length, 1);
        await releaseBrowser(host);
        await frame.waitForFunction(() => !document.getElementById('open-browser').disabled, undefined, { timeout });
        const after = await geometry();
        await fs.writeFile(path.join(directory, 'open-button-layout.json'), JSON.stringify({
          viewportWidth, label, pendingLabel, before, pending, after,
        }, null, 2));
        assert.deepEqual(pending, before, 'Opening must not change header, title, controls, button, or document bounds');
        assert.deepEqual(after, before, 'Completing the open operation must preserve the layout');
        assert.equal(pendingLabel, label, 'The button label must remain stable while opening');
        assert.equal(await frame.locator('#open-browser').innerText(), label);
      });
      return { oneOpenForRepeatedClicks: true, busyStateCleared: true, stableLabelAndLayout: true };
    });

    await check('An opening error is visible and can be retried successfully', async () => {
      const document = await openDocument('retry-button', markdown('Retry title', 'RETRY_BUTTON'));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        session.browserReplies.push({ isError: true, content: [{ type: 'text', text: 'TEST_BROWSER_FAILURE' }] });
        await frame.locator('#open-browser').click();
        await frame.locator('#error').filter({ hasText: 'TEST_BROWSER_FAILURE' }).waitFor({ timeout });
        assert.equal(await frame.locator('#open-browser').isEnabled(), true);
        assert.equal(await frame.locator('#source').textContent(), document.output.text);
        await frame.locator('#open-browser').click();
        await host.waitForFunction(() => window.__toolCalls.filter(call => call.params.name === 'markdown_preview_open_browser').length === 2, undefined, { timeout });
        await frame.waitForFunction(() => !document.getElementById('open-browser').disabled
          && document.getElementById('error').hidden, undefined, { timeout });
        assert.equal(session.urls.length, 1);
      });
      return { usefulError: true, retryEnabled: true, successfulRetryClearsError: true };
    });

    await check('A delayed error for the previous document cannot affect the newly selected file', async () => {
      const first = await openDocument('old-open', markdown('Old title', 'OLD_OPEN'));
      const second = await openDocument('new-open', markdown('New title', 'NEW_OPEN'));
      await withViewer(first, {}, async ({ host, frame, session }) => {
        session.browserReplies.push({ isError: true, content: [{ type: 'text', text: 'STALE_BROWSER_FAILURE' }] });
        await host.evaluate(() => { window.__holdBrowser = true; });
        await frame.locator('#open-browser').click();
        await host.waitForFunction(() => window.__heldBrowser !== null, undefined, { timeout });
        session.file = second.file;
        session.output = second.output;
        await frame.evaluate(output => {
          const globals = { toolOutput: output, toolResponseMetadata: {} };
          Object.assign(window.openai, globals);
          window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals } }));
        }, second.output);
        await waitForDocument(frame, second.output.text, 'New title');
        await releaseBrowser(host);
        await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await frame.locator('#error').isVisible(), false);
        assert.equal(await frame.locator('#open-browser').isEnabled(), true);
        assert.equal(await frame.locator('#source').textContent(), second.output.text);
        await frame.locator('#open-browser').click();
        await frame.waitForFunction(() => !document.getElementById('open-browser').disabled, undefined, { timeout });
        const latest = session.calls.filter(call => call.request.name === openTool).at(-1);
        assert.equal(latest.request.arguments.file.resourceUri, second.output.resourceUri);
        assert.equal(latest.request._meta['openai/resource'].path, second.file);
      });
      return { staleFailureIgnored: true, followingClickUsesNewFile: true };
    });

    await check('Hosts without serverTools explain why browser opening is unavailable', async () => {
      const document = await openDocument('unsupported-browser-host', markdown('Unsupported title', 'UNSUPPORTED_BROWSER_HOST'));
      await withViewer(document, { supportsTools: false }, async ({ frame, session }) => {
        await frame.locator('#open-browser').click();
        await frame.locator('#error').waitFor({ timeout });
        assert.match(await frame.locator('#error').innerText(), /宿主|serverTools/);
        assert.equal(await frame.locator('#open-browser').isEnabled(), true);
        assert.equal(await frame.locator('#source').textContent(), document.output.text);
        assert.equal(session.calls.length, 0);
      });
      return { capabilityChecked: true, readableFailure: true, noToolCalls: true };
    });

    await check('Native details work by mouse and keyboard in the embedded reader and HTTP page', async () => {
      const text = '# 折叠块\n\n<details>\n<summary>查看运行日志</summary>\n\n**构建通过**\n\n## 日志末尾\n\n</details>';
      const document = await openDocument('details', text);
      const checkDetails = async reader => {
        const summary = reader.locator('#content details > summary');
        const body = reader.locator('#content details strong');
        assert.equal(await summary.count(), 1);
        assert.equal(await summary.innerText(), '查看运行日志');
        assert.equal(await body.textContent(), '构建通过');
        assert.equal(await body.isVisible(), false);
        await summary.click();
        assert.equal(await body.isVisible(), true);
        await summary.click();
        assert.equal(await body.isVisible(), false);
        await summary.press('Enter');
        assert.equal(await body.isVisible(), true);
        await summary.press('Space');
        assert.equal(await body.isVisible(), false);
        if (!await reader.locator('aside').isVisible()) await reader.locator('#toggle-toc').click();
        await reader.locator('#toc a').filter({ hasText: '日志末尾' }).click();
        assert.equal(await reader.locator('#content details h2').isVisible(), true);
        assert.equal(await reader.locator('#source').textContent(), text);
      };
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await checkDetails(frame);
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], ({ page }) => checkDetails(page));
      });
      return { embedded: true, loopbackPage: true, mouse: true, enter: true, space: true, tocNavigation: true };
    });

    await check('Nested report links reveal the full path and preserve both open and closed siblings', async () => {
      await withReport('nested-links', async ({ frame, page }) => {
        for (const reader of [frame, page]) {
          const target = reader.locator('#content h2');
          const report = summary(reader, '构建报告');
          const logs = summary(reader, '测试日志');
          const packageLogs = summary(reader, '打包日志');
          const toc = reader.locator('#toc a').filter({ hasText: '失败原因' });
          assert.deepEqual(await openTitles(reader), ['构建报告']);
          assert.equal(await target.isVisible(), false);
          await report.click();
          await toc.click();
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录']);
          assert.ok(await inView(target));
          const top = await target.evaluate(el => el.getBoundingClientRect().top);
          await reader.locator('#content a').filter({ hasText: '查看详情' }).click();
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录']);
          assert.match(await reader.locator('#error').innerText(), /没有找到/);
          assert.ok(await inView(reader.locator('#error')), 'Error must be visible without scrolling to the top');
          assert.equal(await target.evaluate(el => el.getBoundingClientRect().top), top);
          await summary(reader, '超时记录').click();
          await logs.click();
          await packageLogs.click();
          await report.click();
          await reader.locator('#content a').filter({ hasText: '定位原因' }).click();
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录', '打包日志']);
          assert.ok(await inView(target));
          await report.click();
          await reader.locator('#toggle-source').click();
          await toc.click();
          assert.equal(await reader.locator('#source').isVisible(), false);
          assert.ok(await inView(target));
        }
      });
      return { embedded: true, loopbackPage: true, toc: true, source: true, inlineLink: true };
    });

    await check('Nested summaries show their depth and hidden controls leave the tab order', async () => {
      await withReport('report-keyboard', async ({ frame, page }) => {
        for (const reader of [frame, page]) {
          const parent = summary(reader, '测试日志');
          const child = summary(reader, '超时记录');
          const sibling = summary(reader, '打包日志');
          const focused = target => target.evaluate(el => el.matches(':focus-visible')
            && getComputedStyle(el).outlineStyle !== 'none');
          await summary(reader, '构建报告').press('Tab');
          assert.ok(await focused(parent));
          await parent.press('Enter');
          assert.ok(await focused(parent));
          await parent.press('Tab');
          assert.ok(await focused(child));
          await child.press('Space');
          assert.ok(await focused(child));
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录']);
          const [rootX, parentX, childX, siblingX] = await reader.locator('#content summary')
            .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().left));
          assert.ok(rootX < parentX && parentX < childX && parentX === siblingX);
          await parent.press('Space');
          assert.equal(await child.isVisible(), false);
          await parent.press('Tab');
          assert.ok(await focused(sibling));
          await parent.press('Enter');
          assert.equal(await reader.locator('#content h2').isVisible(), true);
        }
      });
      return { keyboard: true, visibleFocus: true, independentNesting: true };
    });

    await check('Saving keeps keyboard focus on the same visible summary', async () => {
      await withReport('report-keyboard-save', async ({ frame, page, text, save }) => {
        const windows = [[frame, frame.page().keyboard], [page, page.keyboard]];
        for (const [reader, keyboard] of windows) {
          await summary(reader, '构建报告').press('Tab');
          await keyboard.press('Enter');
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志']);
        }
        await save(text.replace('30 s', '45 s'));
        for (const [reader, keyboard] of windows) {
          // Locator.press would refocus the new node and mask a lost focus.
          assert.ok(await summary(reader, '测试日志').evaluate(el => el.matches(':focus-visible')));
          await keyboard.press('Space');
          assert.deepEqual(await openTitles(reader), ['构建报告']);
        }
        await save(text.replace('<details open>', '<details>'));
        for (const [reader, keyboard] of windows) {
          assert.ok(await summary(reader, '构建报告').evaluate(el => el.matches(':focus-visible')));
          assert.deepEqual(await openTitles(reader), []);
          await keyboard.press('Enter');
          assert.deepEqual(await openTitles(reader), ['构建报告']);
        }
      });
      return { keyboardAfterSave: true, focusOnVisibleAncestor: true };
    });

    await check('The two report windows preserve independent choices on save and obey changes to open', async () => {
      await withReport('report-save', async ({ frame, page, text, save }) => {
        await frame.locator('#toggle-source').click();
        await frame.locator('#toc a').filter({ hasText: '失败原因' }).click();
        await summary(page, '打包日志').click();
        const modified = text.replace('30 s', '45 s').replace('## 失败原因', '## 失败详情');
        await save(modified);
        assert.deepEqual(await openTitles(frame), ['构建报告', '测试日志', '超时记录']);
        assert.deepEqual(await openTitles(page), ['构建报告', '打包日志']);
        assert.equal(await frame.locator('#content code').innerText(), '45 s');
        assert.ok(await inView(frame.locator('#content h2')));
        assert.match(await page.locator('#toc').innerText(), /失败详情/);
        await save(modified.replace('<details open>', '<details>'));
        assert.deepEqual(await openTitles(frame), ['测试日志', '超时记录']);
        assert.deepEqual(await openTitles(page), ['打包日志']);
        assert.ok(await inView(summary(frame, '构建报告')), 'The newly collapsed report should be in view');
        await summary(frame, '构建报告').click();
        assert.equal(await frame.locator('#content h2').isVisible(), true);
        await save(modified);
        assert.deepEqual(await openTitles(frame), ['构建报告', '测试日志', '超时记录']);
        assert.deepEqual(await openTitles(page), ['构建报告', '打包日志']);
        await page.reload();
        await page.locator('#content h1').waitFor({ timeout });
        assert.deepEqual(await openTitles(page), ['构建报告']);
      });
      return { independent: true, sourceChanges: true, reopen: true };
    });

    await check('The reader stays on the same heading when earlier report sections move', async () => {
      await withReport('report-position', async ({ frame, page, text, save }) => {
        for (const reader of [frame, page]) {
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
          assert.ok(await inView(reader.locator('#content h2')));
        }
        const moved = text.replace('<details open>', '插入段落\n\n'.repeat(30) + '<details open>');
        await save(moved);
        for (const reader of [frame, page]) assert.ok(await inView(reader.locator('#content h2')));
        // The other report takes the old heading ID. The original log also grows.
        const other = '<details><summary>其他报告</summary>\n\n## 失败原因\n\n</details>\n\n';
        await save(moved.replace('<details open>', other + '<details open>')
          .replace('<summary>超时记录</summary>', '<summary>超时记录</summary>\n\n' + '新增记录\n\n'.repeat(24)));
        for (const reader of [frame, page]) {
          assert.ok(await inView(reader.locator('#content h2').last()), 'Stay in the original report');
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录']);
        }
        // Even without the heading or the inner title, the closed parent is still identifiable.
        await save(moved.replace('<details open>', '<details>').replace('超时记录', '归档记录')
          .replace('## 失败原因', '## 测试结论'));
        for (const reader of [frame, page]) assert.ok(await inView(summary(reader, '构建报告')));
      });
      return { visibleAfterInsertion: true, fallbackAfterCollapse: true };
    });

    await check('A repeated heading in the same log stays with the original failure on save', async () => {
      await withReport('report-repeated-heading', async ({ frame, page, text, save }) => {
        for (const reader of [frame, page]) {
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
        }
        const latest = '## 失败原因\n\n本次失败\n\n' + '新版日志记录\n\n'.repeat(30);
        await save(text.replace('## 失败原因', latest + '## 失败原因'));
        for (const reader of [frame, page]) {
          assert.ok(await inView(reader.locator('#content h2').last()), 'Keep the original heading in view');
          assert.ok(await inView(reader.locator('#content p').filter({ hasText: '等待测试服务响应' })));
          assert.ok(!await inView(reader.locator('#content h2').first()));
        }
      });
      return { originalHeadingVisible: true };
    });

    await check('A heading without a fixed ID stays in place when its level changes', async () => {
      await withReport('report-heading-level', async ({ frame, page, text, save }) => {
        for (const reader of [frame, page]) {
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
        }
        await save(text.replace('## 失败原因', '前文改动\n\n'.repeat(25) + '### 失败原因'));
        for (const reader of [frame, page]) assert.ok(await inView(reader.locator('#content h3')));
      });
      return { changedLevel: true };
    });

    await check('A fixed heading ID survives a rename even when another section takes the old title', async () => {
      await withReport('report-heading-id', async ({ frame, page, text, save }) => {
        const fixed = text.replace('## 失败原因', '## 失败原因 {#timeout-issue}');
        await save(fixed);
        for (const reader of [frame, page]) {
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
        }
        const added = '## 失败原因\n\n' + '前文改动\n\n'.repeat(25);
        await save(fixed.replace('## 失败原因', added + '### 超时原因'));
        for (const reader of [frame, page]) {
          assert.ok(await inView(reader.locator('#content h3#timeout-issue')));
          assert.ok(!await inView(reader.locator('#content h2')));
        }
      });
      return { explicitIdRetained: true };
    });

    await check('Only a fixed ID unique before and after saving takes precedence over the text', async () => {
      await withReport('report-id-conflicts', async ({ frame, page, text, save }) => {
        const fixed = text.replace('## 失败原因', '## 失败原因 {#original}');
        const earlier = heading => fixed.replace('## 失败原因',
          heading + '\n\n等待测试服务响应超过 `30 s`。\n\n' + '新增内容\n\n'.repeat(25) + '## 失败原因');
        await save(fixed);
        for (const reader of [frame, page]) {
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
        }
        // Identical heading and first paragraph. Only the authored IDs distinguish the sections.
        await save(earlier('## 失败原因 {#other}'));
        for (const reader of [frame, page]) assert.ok(await inView(reader.locator('#content #original')));

        // A duplicate ID in either snapshot must not redirect the reader to the first match.
        await save(fixed);
        const duplicate = earlier('### 另一节 {#original}');
        for (const report of [duplicate, duplicate.replace('失败原因 {#original}', '失败原因 {#renamed}')]) {
          await save(report);
          for (const reader of [frame, page]) assert.ok(await inView(reader.locator('#content h2')));
        }
      });
      return { sameText: true, duplicateBefore: true, duplicateAfter: true };
    });

    await check('A renamed disclosure keeps its default and shows the title hiding the current heading', async () => {
      await withReport('report-renamed', async ({ frame, page, text, save }) => {
        const report = text.replace('## 失败原因', '日志段落\n\n'.repeat(35) + '## 失败原因');
        await save(report);
        for (const reader of [frame, page]) {
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
          assert.ok(await inView(reader.locator('#content h2')));
        }
        await save(report.replace('测试日志', '归档日志'));
        for (const reader of [frame, page]) {
          assert.deepEqual(await openTitles(reader), ['构建报告']);
          assert.ok(await inView(summary(reader, '归档日志')), 'The visible parent should replace the hidden heading');
          await summary(reader, '归档日志').click();
          await summary(reader, '超时记录').click();
          await reader.locator('#content p').filter({ hasText: '等待测试服务响应' })
            .evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
        }
        // This time there is no TOC target, only the paragraph being read.
        await save(report);
        for (const reader of [frame, page]) {
          assert.deepEqual(await openTitles(reader), ['构建报告']);
          assert.ok(await inView(summary(reader, '测试日志')), 'Show the summary hiding the paragraph');
        }
      });
      return { renamedParentVisible: true, defaultRetained: true, paragraphFallback: true };
    });

    await check('A paragraph read without a TOC jump stays in place as the log grows above it', async () => {
      await withReport('report-paragraph', async ({ frame, page, text, save }) => {
        const report = text.replace('## 失败原因', '日志段落\n\n'.repeat(35) + '正在查看的日志\n\n## 失败原因');
        const current = reader => reader.locator('#content p').filter({ hasText: '正在查看的日志' });
        // Cover both a line of text and the gap immediately above it.
        const offsets = [[frame, 15], [page, 30]];
        await save(report);
        for (const [reader, offset] of offsets) {
          await summary(reader, '测试日志').click();
          await summary(reader, '超时记录').click();
          await current(reader).evaluate((el, offset) => {
            el.scrollIntoView({ block: 'start', behavior: 'instant' });
            document.getElementById('main').scrollBy({ top: -offset, behavior: 'instant' });
          }, offset);
        }
        await save(report.replace('正在查看的日志', '新增记录\n\n'.repeat(24) + '正在查看的日志'));
        for (const [reader, offset] of offsets) {
          const top = await current(reader).evaluate(el =>
            el.getBoundingClientRect().top - document.getElementById('main').getBoundingClientRect().top);
          assert.ok(Math.abs(top - offset) < 2, 'Expected the paragraph at ' + offset + 'px, got ' + top);
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录']);
        }

        // Put identical copies well above and below the old spot. Neither is a safe match.
        const scroll = reader => reader.locator('#main').evaluate(el => el.scrollTop);
        const before = await Promise.all([scroll(frame), scroll(page)]);
        await save(report.replace('## 失败原因', '其他记录\n\n'.repeat(48) + '正在查看的日志\n\n## 失败原因'));
        assert.deepEqual(await Promise.all([scroll(frame), scroll(page)]), before);
      });
      return { anchoredAfterInsertion: true, ignoredDuplicates: true };
    });

    await check('List items, code blocks and table rows stay in place after an insertion', async () => {
      await withReport('report-blocks', async ({ frame, page, text, save }) => {
        const log = '- 编译失败\n\n```text\n请求超时\n```\n\n| 原因 | 时间 |\n| --- | --- |\n| 未连接 | 23:30 |';
        const report = text.replace('## 失败原因', log + '\n\n## 失败原因');
        await save(report);
        for (const reader of [frame, page]) {
          await summary(reader, '测试日志').click();
          await summary(reader, '超时记录').click();
        }
        const added = '前面的记录\n\n'.repeat(24);
        let next = report;
        // The pane center can land in the gap above a short table or beside a row.
        for (const [selector, offset] of [['li', 0], ['pre', 0], ['thead tr', 30], ['tbody tr', 0]]) {
          const target = reader => reader.locator('#content details ' + selector);
          for (const reader of [frame, page]) {
            await target(reader).evaluate((el, offset) => {
              el.scrollIntoView({ block: 'start', behavior: 'instant' });
              document.getElementById('main').scrollBy({ top: -offset, behavior: 'instant' });
            }, offset);
          }
          next = selector === 'tbody tr'
            ? next.replace('| 未连接', '| 重试 | 23:29 |\n'.repeat(24) + '| 未连接')
            : next.replace(log, added + log);
          await save(next);
          for (const reader of [frame, page]) {
            const top = await target(reader).last().evaluate(el =>
              el.getBoundingClientRect().top - document.getElementById('main').getBoundingClientRect().top);
            assert.ok(Math.abs(top - offset) < 2, selector + ' moved from ' + offset + ' to ' + top);
          }
        }
      });
      return { listItem: true, codeBlock: true, tableRow: true };
    });

    await check('Only uniquely titled siblings keep state across edits, even after reordering', async () => {
      await withReport('report-identity', async ({ frame, page, text, save }) => {
        const readers = [frame, page];
        const extra = '<details><summary>环境信息</summary>\n\nCI\n\n</details>\n\n';
        const log = '<details>\n<summary>测试日志</summary>';
        const packaging = '<details>\n<summary>打包日志</summary>';
        for (const reader of readers) await summary(reader, '测试日志').click();
        for (const changed of [text.replace(log, extra + log), text.replace(packaging, extra + packaging)]) {
          await save(changed);
          for (const reader of readers) assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志']);
        }
        await save(text.replace('测试日志', '测试详情'));
        for (const reader of readers) {
          assert.deepEqual(await openTitles(reader), ['构建报告']);
          await summary(reader, '测试详情').click();
        }
        await save(text.replace('打包完成。', extra.replace('环境信息', '测试详情')));
        for (const reader of readers) {
          assert.deepEqual(await openTitles(reader), ['构建报告']);
          await summary(reader, '测试日志').click();
        }
        await save(text.replace(log, extra.replace('环境信息', '测试日志') + log));
        for (const reader of readers) {
          assert.deepEqual(await openTitles(reader), ['构建报告']);
          await summary(reader, '测试日志').last().click();
        }
        for (const colorScheme of ['dark', 'light']) {
          await Promise.all([frame.page(), page].map(p => p.emulateMedia({ colorScheme })));
          for (const reader of readers) {
            await reader.locator('html[data-theme="' + colorScheme + '"]').waitFor({ timeout });
            assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志']);
            assert.ok(await summary(reader, '超时记录').isVisible());
          }
        }
      });
      return { insertion: true, rename: true, move: true, ambiguity: true, theme: true };
    });

    await check('A first draw above a link destination near the end keeps the heading in view', async () => {
      await withReport('report-end-jump', async ({ frame, page, text, save }) => {
        // With little text below the heading the initial jump stops at the bottom of the pane.
        const chart = '~~~mermaid\nflowchart TD\n A --> B --> C\n~~~\n\n';
        const report = text.split('[查看详情]')[0].replace('## 失败原因', chart + '## 失败原因');
        await save(report);
        for (const reader of [frame, page]) {
          assert.equal(await reader.locator('#content .mermaid svg').count(), 0);
          const link = reader === frame ? reader.locator('#toc a').filter({ hasText: '失败原因' })
            : reader.locator('#content a').filter({ hasText: '定位原因' });
          await link.click();
          await reader.locator('#content .mermaid svg').waitFor({ timeout });
          assert.ok(await inView(reader.locator('#content h2')), 'The chart pushed the destination out of view');
        }
      });
      return { toc: true, inlineLink: true, nearEnd: true };
    });

    await check('A jump can wait for an ongoing drawing without undoing later input', async () => {
      await withReport('report-ongoing-draw', async ({ frame, page, text, save }) => {
        const chart = '~~~mermaid\nflowchart TD\n A --> B --> C --> D --> E\n~~~\n\n';
        await save(text.split('[查看详情]')[0].replace('## 失败原因', chart + '## 失败原因'));
        for (const reader of [frame, page]) {
          // Start the real drawing from a manual expansion, before the TOC is used.
          await reader.evaluate(() => {
            const run = mermaid.run;
            mermaid.run = async function (options) {
              await new Promise(resolve => { window.drawChart = resolve; });
              return run.call(this, options);
            };
          });
          await summary(reader, '测试日志').click();
          await summary(reader, '超时记录').click();
          await reader.waitForFunction(() => Boolean(window.drawChart), undefined, { timeout });
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
          assert.ok(await inView(reader.locator('#content h2')), 'Navigation must be immediate');
        }
        const scroll = () => page.locator('#main').evaluate(el => el.scrollTop);
        const initial = await scroll();
        await page.locator('#main').hover();
        await page.mouse.wheel(0, -480);
        await page.waitForFunction(top => document.getElementById('main').scrollTop < top, initial, { timeout });
        const moved = await scroll();
        for (const reader of [frame, page]) {
          await reader.evaluate(() => window.drawChart());
          await reader.locator('#content .mermaid svg').waitFor({ timeout });
        }
        assert.ok(await inView(frame.locator('#content h2')), 'Keep the destination visible after drawing');
        assert.equal(await scroll(), moved, 'Scrolling must supersede the jump');
      });
      return { ongoingDraw: true, manualScroll: true };
    });

    await check('A folded Mermaid chart draws on first reveal and survives reopening', async () => {
      await withReport('report-charts', async ({ frame, page, text, save }) => {
        const chart = '~~~mermaid\nflowchart TD\n A[Source] --> B --> C --> D --> E --> F --> G --> H --> I --> J --> K[Report]\n~~~\n\n';
        const report = text.replace('## 失败原因', chart + '## 失败原因')
          .replace('打包完成。', chart) + '\n' + chart;
        await save(report);
        for (const reader of [frame, page]) {
          await reader.locator('#content > .mermaid svg').waitFor({ timeout });
          const nested = reader.locator('#content details .mermaid svg');
          assert.equal(await nested.count(), 0, 'Hidden diagrams should not be drawn on save');
          await summary(reader, '测试日志').click();
          assert.equal(await nested.count(), 0, 'The inner section is still closed');
          const inner = summary(reader, '超时记录');
          // Pause at the font boundary so the first open can be inspected before the SVG is ready.
          await reader.evaluate(() => {
            const ready = new Promise(resolve => { window.releaseFonts = resolve; });
            Object.defineProperty(document.fonts, 'ready', { value: ready });
          });
          await inner.press('Enter');
          assert.doesNotMatch(await reader.locator('#content').innerText(), /flowchart TD/);
          await reader.evaluate(() => window.releaseFonts());
          await nested.waitFor({ timeout });
          assert.match(await nested.textContent(), /Report/);
          const first = await nested.elementHandle();
          await inner.press('Space');
          await inner.press('Space');
          assert.ok(await first.isVisible(), 'Reopening should reuse the original chart');
          assert.equal(await nested.count(), 1);

          // A theme change retires the hidden chart. A TOC jump must draw it
          // in the new theme without pushing the destination below the viewport.
          const fill = () => nested.locator('.node rect').first().evaluate(node => getComputedStyle(node).fill);
          const light = await fill();
          await summary(reader, '测试日志').click();
          await (reader === frame ? frame.page() : page).emulateMedia({ colorScheme: 'dark' });
          await reader.locator('html[data-theme="dark"]').waitFor({ timeout });
          assert.equal(await nested.count(), 0);
          if (reader === frame) await reader.locator('#toggle-source').click();
          await reader.locator('#toc a').filter({ hasText: '失败原因' }).click();
          await nested.waitFor({ timeout });
          assert.notEqual(await fill(), light);
          assert.ok(await inView(reader.locator('#content h2')));
          assert.deepEqual(await openTitles(reader), ['构建报告', '测试日志', '超时记录']);
        }
      });
      return { hiddenChartsDeferred: true, reusedOnReopen: true, themeAndToc: true };
    });

    await check('窄面板转入宽浏览器后重新判断目录，保存同时更新两边的搜索与复制内容', async () => {
      const text = '---\nstatus: 草稿\n---\n\n# 流程\n\n第一步<br>第二步\n\n'
        + '~~~sh\necho ok\n~~~\n\n' + '段落\n\n'.repeat(50) + '## 验收\n';
      const document = await openDocument('reader-tools', text);
      await withViewer(document, { viaMcp: true }, async ({ host, frame, session }) => {
        await host.setViewportSize({ width: 720, height: 800 });
        await frame.locator('aside').waitFor({ state: 'hidden', timeout });
        await frame.getByRole('button', { name: '全文搜索' }).click();
        await frame.getByRole('searchbox').fill('验收');
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        assert.equal(Object.hasOwn(session.calls.find(call => call.request.name === openTool).request.arguments.preferences,
          'tocVisible'), false);
        await withBrowserPage(session.urls[0], async ({ page }) => {
          assert.ok(await page.locator('aside').isVisible());
          assert.equal(await page.getByRole('searchbox').isVisible(), false);
          await page.keyboard.press('Control+f');
          await page.getByRole('searchbox').fill('验收');
          for (const reader of [frame, page]) {
            assert.equal(await reader.getByRole('search').getByRole('status').innerText(), '1 / 1');
            assert.equal(await reader.locator('#content p br').count(), 1);
            assert.equal(await reader.locator('.code-language').innerText(), 'sh');
          }
          const updated = text.replace('草稿', '已确认') + '\n验收通过。\n';
          await fs.writeFile(document.file, updated);
          for (const reader of [frame, page]) {
            await reader.locator('dd').filter({ hasText: '已确认' }).waitFor({ timeout });
            assert.equal(await reader.getByRole('search').getByRole('status').innerText(), '1 / 2');
            await reader.evaluate(() => {
              Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
            });
            await reader.getByRole('button', { name: '复制全文' }).click();
            assert.equal(await reader.evaluate(() => window.copied), updated);
          }
        });
      });
      return { viaMcp: true, automaticToc: true, twoReaders: true };
    });

    await check('面板和浏览器查看源码时同步更新，切回正文后可用目录筛选定位表格', async () => {
      const text = '# 阅读手册\n\n## 导航\n\n' + '章节示例\n\n'.repeat(35)
        + '### 离线清单\n\n| 设备 | 操作 |\n| --- | --- |\n| 手机 | 下载 |\n\n' + '更多内容\n\n'.repeat(25);
      const document = await openDocument('source-table', text);
      const button = (reader, name) => reader.getByRole('button', { name }).first();
      await withViewer(document, { viaMcp: true }, async ({ host, frame, session }) => {
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], async ({ page }) => {
          for (const reader of [frame, page]) await button(reader, '查看源码').click();
          await fs.writeFile(document.file, text.replace('下载', '下载完成'));
          for (const reader of [frame, page]) {
            await reader.locator('pre#source').filter({ hasText: '下载完成' }).waitFor({ timeout });
            assert.ok(await reader.locator('article').isHidden());
            await button(reader, '查看正文').click();
            await reader.locator('article td').filter({ hasText: '下载完成' }).waitFor({ timeout });
            await button(reader, '筛选目录').click();
            await reader.getByRole('searchbox', { name: '筛选标题' }).fill('离线');
            await reader.getByRole('link', { name: '离线清单' }).click();
            const cell = reader.locator('article td').last();
            assert.equal(await cell.innerText(), '下载完成');
            assert.ok(await inView(cell));
            assert.equal(await reader.getByRole('button', { name: /展开表格/ }).count(), 0);
          }
        });
      });
      return { viaMcp: true, sourceRefresh: true, tableNavigation: true };
    });

    await check('The actual HTTP page renders formulas, diagrams, highlighted code, and navigable headings', async () => {
      const document = await openDocument('http-rendering', markdown('HTTP rendering title', 'HTTP_RENDERING'));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], async ({ page }) => {
          assert.ok(await page.locator('#content .katex').count() > 0);
          await page.locator('#content .mermaid svg').waitFor({ timeout });
          assert.ok(await page.locator('#content pre .token').count() > 0);
          assert.equal(await page.getByRole('button', { name: '复制代码' }).count(), 1,
            'The JavaScript block gets a copy action, the Mermaid diagram does not');
          assert.equal(await page.locator('#open-browser').isVisible(), false);
          assert.equal(await page.evaluate(() => 'openai' in window), false,
            'Browser preview must receive its initial document without creating a Codex host global');
          assert.equal(await page.locator('aside').isVisible(), true);
          await page.locator('#toc a').filter({ hasText: 'Destination section' }).click();
          assert.match(await page.locator('#toc a[aria-current="location"]').innerText(), /Destination section/);
          await page.waitForFunction(() => {
            const main = document.getElementById('main');
            const bounds = main.getBoundingClientRect();
            const heading = document.querySelector('#content h2').getBoundingClientRect();
            return main.scrollTop > 1000 && heading.top >= bounds.top && heading.bottom <= bounds.bottom;
          }, undefined, { timeout });
          const scroll = await page.locator('main').evaluate(node => node.scrollTop);
          await page.locator('#toggle-source').click();
          assert.equal((await page.locator('#source .source-target').textContent()).trim(), '## Destination section');
          await page.locator('#view-read').click();
          assert.equal(await page.locator('main').evaluate(node => node.scrollTop), scroll);
        });
      });
      return { loopbackPage: true, katex: true, mermaid: true, codeHighlight: true, tocNavigation: true };
    });

    await check('A handoff crosses widths and disclosures once, then gives reloads back to the browser', async () => {
      const text = '# 离线阅读\n\n' + '开头\n\n'.repeat(30)
        + '<details>\n<summary>目录一</summary>\n\n<details>\n<summary>目录二</summary>\n\n'
        + '~~~js\n' + 'const longLine = "a deliberately long line";\n'.repeat(6) + '~~~\n\n'
        + '继续阅读这一段。\n\n' + '段落\n\n'.repeat(10) + '</details>\n</details>\n\n'
        + '## 后续章节\n\n浏览器的新位置。\n\n' + '尾部\n\n'.repeat(28);
      const doc = await openDocument('browser-handoff', text);
      await withViewer(doc, { viaMcp: true }, async ({ host, frame, session }) => {
        const at = (reader, value) => reader.locator('#content p').filter({ hasText: value });
        const top = locator => locator.evaluate(node => node.getBoundingClientRect().top
          - node.closest('main').getBoundingClientRect().top);
        const visit = locator => locator.evaluate(node => node.scrollIntoView({ behavior: 'instant' }));
        const open = async () => {
          await frame.locator('#open-browser').click();
          await waitForOpened(host, frame);
          assert.equal(await frame.locator('#error').textContent(), '');
          return session.urls.at(-1);
        };
        await host.setViewportSize({ width: 366, height: 900 });
        for (const item of await frame.locator('summary').all()) await item.click();
        const original = at(frame, '继续阅读');
        await visit(original);
        const before = await top(original);
        const url = await open();
        const prefs = session.calls.find(call => call.request.name === openTool).request.arguments.preferences;
        assert.deepEqual(Object.keys(prefs.position).sort(), ['fraction', 'line', 'offset', 'ratio', 'signature']);
        assert.ok(Object.values(prefs.position).every(Number.isFinite));
        assert.equal(prefs.position.line, text.split('\n').indexOf('继续阅读这一段。') + 1);
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}\/$/);
        await withBrowserPage(url, async ({ page }) => {
          assert.deepEqual(await openTitles(page), ['目录一', '目录二']);
          assert.ok(Math.abs(await top(at(page, '继续阅读')) - before) < 1);
          assert.equal(await page.locator('#return-position').isVisible(), false);
          const newer = at(page, '浏览器的新位置');
          await visit(newer);
          assert.ok(Math.abs(await top(newer)) < 1);
          await page.reload();
          assert.deepEqual(await openTitles(page), []);
          assert.ok(Math.abs(await top(newer)) < 1);
          // 同一网址另开标签页时，既不重放首次定位，也不沿用已打开页面的位置。
          const other = await page.context().newPage();
          await other.goto(url);
          assert.deepEqual(await openTitles(other), []);
          assert.equal(await other.locator('main').evaluate(el => el.scrollTop), 0);
          await other.close();
          await page.goto(url);
          assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
          await frame.locator('#toggle-source').click();
          await visit(frame.locator('#source span').filter({ hasText: '继续阅读' }));
          await page.goto(await open());
          assert.equal(await page.locator('#source').isVisible(), false);
          assert.deepEqual(await openTitles(page), ['目录一', '目录二']);
          assert.ok(Math.abs(await top(at(page, '继续阅读'))) < 1);
          await page.reload();
          assert.deepEqual(await openTitles(page), []);
          assert.ok(Math.abs(await top(page.locator('summary').first()) - 20) < 1);
          await frame.locator('main').evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
          await page.goto(await open());
          assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
          assert.deepEqual(await openTitles(page), []);
        });
      });
      return { viaMcp: true, expandedPath: true, reloadIndependent: true, sourceAndTop: true };
    });

    await check('A new loopback session starts at the top and heading links omit the secret URL', async () => {
      const document = await openDocument('http-reopen', markdown('重新打开', 'HTTP_REOPEN'));
      const open = resourceUri => previews.open({
        path: document.file, name: document.output.name, resourceUri
      });
      const first = await open(document.output.resourceUri);
      await withBrowserPage(first.url, async ({ page }) => {
        const target = page.locator('#content p').filter({ hasText: 'Paragraph 38 ' });
        await page.locator('#content .mermaid svg').waitFor({ timeout });
        await target.evaluate(node => node.scrollIntoView({ behavior: 'instant' }));
        assert.ok(await page.locator('main').evaluate(el => el.scrollTop) > 0);
        const second = await open('codex-resource://new-handle');
        assert.notEqual(first.url, second.url);
        await page.goto(second.url);
        await page.locator('#content .mermaid svg').waitFor({ timeout });
        assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0);
        assert.equal(await page.evaluate(() => localStorage.getItem('markdown-preview:positions')), null);
        await page.evaluate(() => {
          Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
        });
        await page.locator('#content h2 button.copy-heading').click();
        assert.equal(await page.evaluate(() => window.copied), '[Destination section](#destination-section)');
        await page.locator('.mermaid[data-reader-zoom]').click();
        await page.locator('dialog[open] img').evaluate(img => img.decode());
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('dialog[open]').count(), 0);
      });
      return { newSession: true, startsAtTop: true, localFragment: true, diagram: true };
    });

    await check('The actual HTTP page refreshes ordinary and atomic saves while preserving reading state', async () => {
      const document = await openDocument('http-live-refresh', markdown('HTTP original title', 'HTTP_ORIGINAL'));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], async ({ page }) => {
          await page.locator('#main').evaluate(node => node.scrollTo({ top: 460, behavior: 'instant' }));
          const scroll = await page.locator('#main').evaluate(node => node.scrollTop);
          assert.ok(scroll > 400);
          const ordinary = markdown('HTTP ordinary title', 'HTTP_ORDINARY');
          await fs.writeFile(document.file, ordinary);
          await waitForDocument(page, ordinary, 'HTTP ordinary title');
          await page.waitForFunction(scroll => Math.abs(document.getElementById('main').scrollTop - scroll) < 2, scroll, { timeout });
          await page.locator('#toggle-source').click();
          await page.locator('#toggle-toc').click();
          await page.locator('#main').evaluate(node => node.scrollTo({ top: 580, behavior: 'instant' }));
          const sourceScroll = await page.locator('#main').evaluate(node => node.scrollTop);
          for (const version of [1, 2]) {
            const title = 'HTTP atomic title ' + version;
            const text = markdown(title, 'HTTP_ATOMIC_' + version);
            const replacement = document.file + '.replacement';
            await fs.writeFile(replacement, text);
            await fs.rename(replacement, document.file);
            await waitForDocument(page, text, title);
            await page.waitForFunction(scroll => Math.abs(document.getElementById('main').scrollTop - scroll) < 2, sourceScroll, { timeout });
            assert.equal(await page.locator('#source').isVisible(), true);
            assert.equal(await page.locator('#content').isVisible(), false);
            assert.equal(await page.locator('aside').isVisible(), false);
          }
        });
      });
      return { ordinarySave: true, consecutiveAtomicSaves: 2, readingScroll: true, sourceState: true, tocState: true };
    });

    await check('The actual HTTP page reconnects an expired watch and keeps following ordinary and atomic saves', async () => {
      const document = await openDocument('http-expired-watch', markdown('HTTP expiry original title', 'HTTP_EXPIRY_ORIGINAL'));
      let evidence;
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], async ({ page }) => {
          await page.locator('#toggle-source').click();
          await page.locator('#toggle-toc').click();
          await page.locator('#main').evaluate(node => node.scrollTo({ top: 580, behavior: 'instant' }));
          const scroll = await page.locator('#main').evaluate(node => node.scrollTop);
          assert.ok(scroll > 500);

          const refreshRequests = [];
          page.on('request', request => {
            if (new URL(request.url()).pathname.endsWith('/refresh')) {
              refreshRequests.push(request.postDataJSON());
            }
          });
          let expiredWatchId;
          const reconnectResponses = Promise.all([
            page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/refresh')
              && response.status() === 410, { timeout }),
            page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/reopen')
              && response.status() === 200, { timeout }),
          ]);
          await page.route('**/refresh', async route => {
            if (!expiredWatchId) {
              expiredWatchId = route.request().postDataJSON().watchId;
              // Retire the real watch; let the owned HTTP transport produce WATCH_EXPIRED.
              watches.release(expiredWatchId);
            }
            await route.continue();
          });

          const [expiredResponse, reopenedResponse] = await reconnectResponses;
          const expired = await expiredResponse.json();
          const reopened = await reopenedResponse.json();
          assert.equal(expired.code, 'WATCH_EXPIRED');
          assert.equal(expired.errorCode, 'WATCH_EXPIRED');
          assert.equal(reopened.resourceUri, document.output.resourceUri);
          assert.equal(reopened.text, document.output.text);
          assert.equal(typeof reopened.watchId, 'string');
          assert.notEqual(reopened.watchId, expiredWatchId);
          assert.equal(reopened.revision, 1);

          const nextRefresh = await page.waitForRequest(request =>
            new URL(request.url()).pathname.endsWith('/refresh')
              && request.postDataJSON().watchId === reopened.watchId, { timeout });
          assert.equal(nextRefresh.postDataJSON().revision, reopened.revision);
          const retiredRequests = refreshRequests.filter(request => request.watchId === expiredWatchId).length;
          assert.equal(retiredRequests, 1);

          const assertReadingState = async () => {
            await page.waitForFunction(scroll =>
              Math.abs(document.getElementById('main').scrollTop - scroll) < 2, scroll, { timeout });
            assert.equal(await page.locator('#source').isVisible(), true);
            assert.equal(await page.locator('#content').isVisible(), false);
            assert.equal(await page.locator('aside').isVisible(), false);
            assert.equal(await page.locator('#toggle-toc').getAttribute('aria-expanded'), 'false');
            assert.equal(await page.locator('#status').isVisible(), false);
            assert.equal(await page.locator('#error').isVisible(), false);
          };
          await assertReadingState();

          let revision = reopened.revision;
          for (const [kind, title, marker] of [
            ['ordinary', 'HTTP expiry ordinary title', 'HTTP_EXPIRY_ORDINARY'],
            ['atomic', 'HTTP expiry atomic title', 'HTTP_EXPIRY_ATOMIC'],
          ]) {
            const text = markdown(title, marker);
            const updatedResponse = page.waitForResponse(async response => {
              const request = response.request();
              if (!new URL(response.url()).pathname.endsWith('/refresh')
                || response.status() !== 200
                || request.postDataJSON().watchId !== reopened.watchId) return false;
              const update = await response.json();
              return update.document?.text === text && update.document.watchId === reopened.watchId;
            }, { timeout });
            if (kind === 'atomic') {
              const replacement = document.file + '.replacement';
              await fs.writeFile(replacement, text);
              await fs.rename(replacement, document.file);
            } else await fs.writeFile(document.file, text);
            const updated = await (await updatedResponse).json();
            assert.ok(updated.revision > revision);
            assert.equal(updated.document.revision, updated.revision);
            revision = updated.revision;
            await waitForDocument(page, text, title);
            await assertReadingState();
            assert.equal(refreshRequests.filter(request => request.watchId === expiredWatchId).length,
              retiredRequests, 'The expired token must not be used after reconnecting');
          }
          evidence = { expiryFromActualHttp: true, reopenedWatchId: reopened.watchId,
            expiredWatchId, expiredTokenRequests: retiredRequests, ordinarySave: true,
            atomicSave: true, sourceState: true, tocState: true, scroll: true };
        });
      });
      return evidence;
    });

    await check('Browser links use browser tabs and local-file links explain the unsupported action', async () => {
      const document = await openDocument('http-links', markdown('HTTP links title', 'HTTP_LINKS'));
      await withViewer(document, {}, async ({ host, frame, session }) => {
        await frame.locator('#open-browser').click();
        await waitForOpened(host, frame);
        await withBrowserPage(session.urls[0], async ({ page, context }) => {
          await context.route('https://example.com/browser-preview-external', route => route.fulfill({
            status: 200, contentType: 'text/html', body: '<!doctype html><title>External browser page</title><h1>External target reached</h1>',
          }));
          await page.evaluate(() => {
            window.__codexMessages = [];
            window.addEventListener('message', event => {
              if (event.data?.jsonrpc === '2.0') window.__codexMessages.push(event.data);
            });
          });
          const popupEvent = context.waitForEvent('page', { timeout });
          await page.locator('#content a').filter({ hasText: 'External page' }).click();
          const popup = await popupEvent;
          await popup.locator('h1').filter({ hasText: 'External target reached' }).waitFor({ timeout });
          assert.equal(popup.url(), 'https://example.com/browser-preview-external');
          assert.equal(await popup.evaluate(() => window.opener), null);
          assert.match(page.url(), /^http:\/\/127\.0\.0\.1:/);
          await popup.close();
          await page.locator('#content a').filter({ hasText: 'Local document' }).click();
          await page.locator('#error').waitFor({ timeout });
          assert.match(await page.locator('#error').innerText(), /浏览器预览暂不支持打开本地文件|返回 Codex/);
          assert.match(page.url(), /^http:\/\/127\.0\.0\.1:/);
          assert.deepEqual(await page.evaluate(() => window.__codexMessages), []);
        });
      });
      return { externalBrowserNavigation: true, noopener: true, localFileMessage: true, noCodexBridgeCalls: true };
    });

    await check('Browser opening and refresh produce no uncaught page errors', async () => {
      assert.ok(launches.length >= 1, 'The real browser service must call the injected launch hook');
      assert.deepEqual(pageErrors, []);
      return { launchHookInvoked: true, nativeBrowserWindowsOpened: 0, pageErrors: 0 };
    });
  } finally {
    await browser?.close();
    await client.close();
    await previews.close();
    watches.close();
    await fs.writeFile(path.join(directory, 'results.json'), JSON.stringify({ results, pageErrors, launches }, null, 2));
    await fs.writeFile(path.join(directory, 'server.log'), serverLog.join(''));
    for (const result of results.filter(result => !result.pass)) console.log('DETAIL: ' + result.name + '\n' + result.error);
    console.log('Artifacts: ' + directory);
    if (results.some(result => !result.pass)) process.exitCode = 1;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
