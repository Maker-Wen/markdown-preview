'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');
const { render, viewerHtml } = require('./render.cjs');

let browser, directory, template, png;
const text = '# 读书笔记\n\n前文，**选中内容**与后文。\n';
const illustrated = text + '\n![书架](shelf.png)\n';
const gallery = illustrated + '\n![封面](cover.png)\n';
const capabilities = { experimental: { 'openai/message': {} }, message: { text: {}, image: {} } };

before(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-draft-')));
  template = await viewerHtml();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined });
  const sample = await browser.newPage({ viewport: { width: 280, height: 140 } });
  await sample.setContent('<body style="background:#e0effe">离线书架</body>');
  png = await sample.screenshot({ path: path.join(directory, 'shelf.png') });
  await sample.setContent('<body style="background:#d4f4e5">小说封面</body>');
  await sample.screenshot({ path: path.join(directory, 'cover.png') });
  await sample.close();
});

after(async () => {
  await browser?.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

async function reader(t, hostCapabilities = capabilities, markdown = text, {
  initialization = 'ready', annotations = false, viewport = { width: 320, height: 480 }
} = {}) {
  const context = await browser.newContext({ viewport, offline: true });
  if (annotations) await context.addInitScript(() => {
    window.requests = [];
    document.oai = { annotation: {
      request(target, options) {
        const rect = target.getBoundingClientRect();
        window.requests.push({
          text: target instanceof Range ? target.toString() : null,
          image: target instanceof HTMLImageElement ? target.alt : null,
          viewer: target instanceof HTMLElement && !!target.closest('dialog[open]'),
          visible: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight,
          active: navigator.userActivation.isActive,
          options
        });
        return { accepted: true };
      }
    } };
  });
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.route('**/*', route => { errors.push(route.request().url()); return route.abort(); });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  page.on('pageerror', error => errors.push(error.message));
  const output = { name: 'guide.md', resourceUri: 'codex-resource://private', text: markdown,
    bytes: Buffer.byteLength(markdown), ...await render(path.join(directory, 'guide.md'), markdown) };
  if (hostCapabilities.serverTools) Object.assign(output, { watchId: 'draft-test', revision: 1 });
  const html = template.replace('<script>', () => '<script>window.openai={toolOutput:'
    + JSON.stringify(output).replace(/</g, '\\u003c') + '}</script><script>');
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe></iframe>');
  await page.evaluate(({ html, hostCapabilities, initialization }) => {
    const iframe = document.querySelector('iframe');
    window.messages = [];
    window.addEventListener('message', event => {
      const { method, params, id } = event.data;
      if (event.source !== iframe.contentWindow || !id) return;
      let result;
      if (method === 'ui/initialize') {
        if (initialization === 'retry') {
          initialization = 'ready';
          iframe.contentWindow.postMessage({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Try again' } }, '*');
          return;
        }
        result = { protocolVersion: '2026-01-26', hostCapabilities, hostContext: {},
          hostInfo: { name: 'offline-draft-test', version: '1' } };
        if (initialization === 'delayed') {
          window.finishHandshake = () => iframe.contentWindow.postMessage({ jsonrpc: '2.0', id, result }, '*');
          return;
        }
      } else if (method === 'tools/call' && params.name === 'markdown_preview_refresh') {
        window.refreshed = true;
        result = { structuredContent: params.arguments };
      } else {
        window.messages.push({ method, params });
        if (window.hold) {
          window.reply = response => iframe.contentWindow.postMessage({ jsonrpc: '2.0', id, ...response }, '*');
          return;
        }
        result = {};
      }
      iframe.contentWindow.postMessage({ jsonrpc: '2.0', id, result }, '*');
    });
    iframe.srcdoc = html;
  }, { html, hostCapabilities, initialization });
  const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
  await frame.locator('#content strong').waitFor();
  if (initialization === 'delayed') await page.waitForFunction(() => window.finishHandshake);
  return { frame, page, action: frame.getByRole('button', { name: '添加到对话' }),
    messages: () => page.evaluate(() => window.messages) };
}

const selectText = locator => locator.evaluate(node => {
  const range = document.createRange();
  range.selectNodeContents(node);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
});

test('仅向声明查找能力的宿主注册，接收前后查找命令时不创建批注或草稿', async t => {
  const host = { experimental: { 'openai/find': {} } };
  const { page, frame, action, messages } = await reader(t, host, text + '\n选中内容\n', { annotations: true });
  const notify = (page, command) => page.evaluate(command => {
    document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc: '2.0', method: 'ui/notifications/openai/find', params: { command }
    }, '*');
  }, command);
  const registration = [{ method: 'ui/openai/find', params: { enabled: true } }];
  await page.waitForFunction(() => window.messages.length, null, { timeout: 1500 });
  assert.deepEqual(await messages(), registration);
  await frame.evaluate(() => window.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/openai/find', params: { command: 'open' }
  }, '*'));
  await notify(page, 'unknown');
  await frame.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await frame.getByRole('searchbox').isVisible(), false);
  await notify(page, 'open');
  await frame.getByRole('searchbox').fill('选中内容');
  await notify(page, 'next');
  await frame.getByText('2 / 2', { exact: true }).waitFor();
  await notify(page, 'previous');
  await frame.getByText('1 / 2', { exact: true }).waitFor();
  assert.equal(await action.isVisible(), false);
  assert.deepEqual(await frame.evaluate(() => window.requests), []);
  assert.deepEqual(await messages(), registration);
  const legacy = await reader(t);
  await notify(legacy.page, 'open');
  await legacy.frame.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await legacy.frame.getByRole('searchbox').isVisible(), false);
  await legacy.frame.getByRole('button', { name: '全文搜索' }).click();
  assert.ok(await legacy.frame.getByRole('searchbox').isVisible());
  assert.deepEqual(await legacy.messages(), []);
});

test('Native comments receive the selected passage directly and never double-attach it to the draft', async t => {
  const { frame, action, messages } = await reader(t, capabilities, text, { annotations: true });
  await selectText(frame.locator('#content strong'));
  await action.waitFor();
  assert.deepEqual(await frame.evaluate(() => window.requests), []);
  await action.click();
  assert.deepEqual(await frame.evaluate(() => window.requests), [{
    text: '选中内容', image: null, viewer: false, visible: true, active: true, options: { omitScreenshot: true }
  }]);
  assert.equal(await frame.getByRole('status').filter({ hasText: '已添加' }).count(), 0);
  assert.deepEqual(await messages(), []);
});

test('Reading and zooming after a comment request do not request another comment', async t => {
  const { frame, action, messages } = await reader(t, capabilities, illustrated, { annotations: true });
  await selectText(frame.locator('article strong'));
  await action.click();
  assert.equal(await frame.evaluate(() => window.requests.length), 1);
  await frame.locator('article p').first().click();
  assert.equal(await action.isVisible(), false);
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const image = frame.getByRole('dialog').getByRole('img', { name: '书架' });
  const width = () => image.evaluate(img => img.clientWidth);
  const initial = await width();
  await image.click();
  assert.equal(await width(), initial);
  await image.dblclick();
  assert.ok(await width() > initial);
  await image.dblclick();
  assert.equal(await width(), initial);
  assert.equal(await frame.evaluate(() => window.requests.length), 1);
  assert.deepEqual(await messages(), []);
});

test('Image comments target the visible picture in the page or zoom dialog without sending image bytes', async t => {
  const { frame, action, messages } = await reader(t, capabilities, illustrated, { annotations: true });
  const photo = frame.getByRole('button', { name: '放大查看书架' });
  await photo.hover();
  await action.click();
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await action.isVisible(), false, 'The shortcut must not cover the image being annotated');
  await frame.locator('article h1').hover();
  await photo.hover();
  await action.waitFor();
  await photo.click();
  const viewer = frame.getByRole('dialog');
  await viewer.getByRole('button', { name: '放大', exact: true }).click();
  await viewer.getByRole('button', { name: '添加到对话' }).click();
  assert.deepEqual(await frame.evaluate(() => window.requests), [false, true].map(inViewer => ({
    text: null, image: '书架', viewer: inViewer, visible: true, active: true,
    options: { metadata: { source: 'guide.md · 第 5 行' } }
  })));
  assert.ok(await viewer.isVisible());
  assert.deepEqual(await messages(), []);
});

test('Comments work without draft support and keyboard activation keeps the exact source range', async t => {
  const { frame, action, messages } = await reader(t, { message: capabilities.message }, illustrated, { annotations: true });
  await frame.getByRole('button', { name: '查看源码' }).click();
  await selectText(frame.locator('#source > :nth-child(3)'));
  await action.waitFor();
  assert.equal(await action.getAttribute('title'), '添加可选评论');
  await action.press('Enter');
  assert.equal((await frame.evaluate(() => window.requests))[0].text.trim(), '前文，**选中内容**与后文。');
  await frame.getByRole('button', { name: '查看正文' }).click();
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  await frame.getByRole('dialog').getByRole('button', { name: '添加到对话' }).click();
  assert.equal(await frame.evaluate(() => window.requests.length), 2);
  assert.deepEqual(await messages(), []);
});

test('A declined or failed comment never attaches anything until Shift explicitly requests the original', async t => {
  const { frame, action, messages } = await reader(t, capabilities, illustrated, { annotations: true });
  await frame.evaluate(() => { document.oai.annotation.request = () => ({ accepted: false }); });
  await selectText(frame.locator('article strong'));
  await action.click();
  await frame.getByText('未能打开评论框').waitFor();
  assert.deepEqual(await messages(), []);
  assert.equal(await frame.evaluate(() => getSelection().toString()), '选中内容');
  assert.match(await action.getAttribute('title'), /Shift.*原文/);
  await action.click({ modifiers: ['Shift'] });
  await frame.getByText('已添加到对话草稿').waitFor();
  await frame.evaluate(() => { document.oai.annotation.request = () => { throw new Error('Unavailable'); }; });
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const viewer = frame.getByRole('dialog');
  const add = viewer.getByRole('button', { name: '添加到对话' });
  await add.click();
  await viewer.getByText('未能打开评论框').waitFor();
  assert.equal((await messages()).length, 1);
  assert.match(await add.getAttribute('title'), /Shift.*原图/);
  await add.click({ modifiers: ['Shift'] });
  await viewer.getByText('已添加到对话草稿').waitFor();
  const drafts = await messages();
  assert.deepEqual(drafts.map(({ params }) => params.content[0]), [
    { type: 'text', text: '选中内容', _meta: { 'openai/title': 'guide.md · 第 3 行' } },
    { type: 'image', data: png.toString('base64'), mimeType: 'image/png', _meta: { 'openai/title': 'guide.md · 第 5 行' } }
  ]);
  for (const { params } of drafts) assert.equal(params._meta['openai/message'].send, false);
});

test('Late draft support does not reopen the toolbar over a requested comment', async t => {
  const { frame, page, action, messages } = await reader(t, capabilities, text, { initialization: 'delayed', annotations: true });
  await selectText(frame.locator('article strong'));
  await action.click();
  await page.evaluate(() => window.finishHandshake());
  await frame.locator('#add-to-chat[title*="Shift"]').waitFor({ state: 'attached' });
  assert.equal(await action.isVisible(), false);
  assert.equal(await frame.evaluate(() => window.requests.length), 1);
  assert.deepEqual(await messages(), []);
});

test('A late handshake adds the original-image shortcut to an open viewer without repeating comments', async t => {
  const { frame, page, messages } = await reader(t, capabilities, illustrated, { initialization: 'delayed', annotations: true });
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const add = frame.getByRole('dialog').getByRole('button', { name: '添加到对话' });
  assert.equal(await add.getAttribute('title'), '添加可选评论');
  await add.click();
  await page.evaluate(() => window.finishHandshake());
  await frame.locator('dialog [title*="Shift"]').waitFor();
  await add.click();
  assert.equal(await frame.evaluate(() => window.requests.length), 2);
  assert.deepEqual(await messages(), []);
  await add.click({ modifiers: ['Shift'] });
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.equal((await messages()).length, 1);
  assert.equal(await frame.evaluate(() => window.requests.length), 2);
});

test('Only an explicit click attaches the selected words to the active draft without sending', async t => {
  const { frame, action, messages } = await reader(t);
  await selectText(frame.locator('#content strong'));
  await action.waitFor();
  assert.deepEqual(await messages(), []);
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.deepEqual(await messages(), [{ method: 'ui/message', params: {
    role: 'user', content: [{ type: 'text', text: '选中内容', _meta: { 'openai/title': 'guide.md · 第 3 行' } }],
    _meta: { 'openai/message': { target: 'active', send: false } }
  } }]);
});

test('A successful refresh handshake after a failed connection enables text and image drafts once', async t => {
  const { frame, page, action, messages } = await reader(t, { ...capabilities, serverTools: {} }, illustrated, { initialization: 'retry' });
  await page.waitForFunction(() => window.refreshed);
  await selectText(frame.locator('article strong'));
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const viewer = frame.getByRole('dialog');
  await viewer.getByRole('button', { name: '添加到对话' }).click();
  await viewer.getByText('已添加到对话草稿').waitFor();
  const requests = await messages();
  assert.deepEqual(requests.map(({ params }) => params.content[0].type), ['text', 'image']);
  for (const { params } of requests) assert.equal(params._meta['openai/message'].send, false);
});

test('Late draft support picks up the existing selection without submitting it', async t => {
  const { frame, page, action, messages } = await reader(t, capabilities, text, { initialization: 'delayed' });
  await selectText(frame.locator('article strong'));
  await frame.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await action.isVisible(), false);
  await page.evaluate(() => window.finishHandshake());
  await action.waitFor();
  assert.deepEqual(await messages(), []);
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.equal((await messages())[0].params.content[0].text, '选中内容');
});

test('从正文切到源码后，可以分别引用同一行的阅读文本和原始 Markdown', async t => {
  const { frame, page, action, messages } = await reader(t, capabilities, '# 指南\r\n\r\n**选中内容**\r\n',
    { viewport: { width: 1080, height: 660 } });
  await selectText(frame.locator('#content strong'));
  await action.waitFor();
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  await frame.getByRole('button', { name: '查看源码' }).click();
  await selectText(frame.locator('#source > :nth-child(3)'));
  await action.waitFor();
  await action.click();
  await page.waitForFunction(() => window.messages.length === 2);
  const references = (await messages()).map(message => message.params.content[0]);
  assert.deepEqual(references.map(item => item.text), ['选中内容', '**选中内容**\r\n']);
  assert.ok(references.every(item => item._meta['openai/title'] === 'guide.md · 第 3 行'));
});

test('A source selection keeps the exact Markdown, indentation and line endings across lines', async t => {
  const { frame, action, messages } = await reader(t, capabilities, '# 示例\r\n\r\n未选  **第一行**\r\n  第二行和后文\r\n');
  await frame.getByRole('button', { name: '查看源码' }).click();
  await frame.locator('#source').evaluate(source => {
    const lines = source.children;
    getSelection().setBaseAndExtent(lines[3].firstChild, 5, lines[2].firstChild, 2);
  });
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  const [{ params }] = await messages();
  assert.deepEqual(params.content, [{ type: 'text', text: '  **第一行**\r\n  第二行',
    _meta: { 'openai/title': 'guide.md · 第 3–4 行' } }]);
});

const restorePage = frame => frame.evaluate(() => {
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
});

test('An open picture gains the draft action after connection and keeps it across page restoration', async t => {
  const { frame, page, messages } = await reader(t, capabilities, illustrated, { initialization: 'delayed' });
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const viewer = frame.getByRole('dialog');
  const add = viewer.getByRole('button', { name: '添加到对话' });
  assert.equal(await add.isVisible(), false);
  await page.evaluate(() => window.finishHandshake());
  await add.waitFor();
  await restorePage(frame);
  assert.ok(await viewer.isVisible());
  assert.deepEqual(await messages(), []);
  await add.click();
  await viewer.getByText('已添加到对话草稿').waitFor();
  const requests = await messages();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].params.content[0].data, png.toString('base64'));
});

test('The image viewer attaches the displayed local image bytes to a draft and keeps zoom usable', async t => {
  const { frame, messages } = await reader(t, capabilities, illustrated);
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const viewer = frame.getByRole('dialog', { name: '查看大图' });
  await viewer.getByRole('button', { name: '添加到对话' }).click();
  await viewer.getByText('已添加到对话草稿').waitFor();
  assert.deepEqual(await messages(), [{ method: 'ui/message', params: {
    role: 'user', content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png',
      _meta: { 'openai/title': 'guide.md · 第 5 行' } }],
    _meta: { 'openai/message': { target: 'active', send: false } }
  } }]);
  await viewer.getByRole('button', { name: '放大', exact: true }).click();
  await viewer.getByRole('button', { name: '关闭大图' }).click();
  assert.equal(await viewer.isVisible(), false);
});

test('An image attachment confirmation disappears when another picture opens', async t => {
  const { frame, messages } = await reader(t, capabilities, gallery);
  const viewer = frame.getByRole('dialog');
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  await viewer.getByRole('button', { name: '添加到对话' }).click();
  await viewer.getByText('已添加到对话草稿').waitFor();
  await viewer.getByRole('button', { name: '关闭大图' }).click();
  await frame.getByRole('button', { name: '放大查看封面' }).click();
  assert.equal(await viewer.getByText('已添加到对话草稿').isVisible(), false);
  const requests = await messages();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].params.content[0].data, png.toString('base64'));
});

test('A pending picture stays protected across reopen and its late result cannot confirm another picture', async t => {
  const { frame, page, messages } = await reader(t, capabilities, gallery);
  const viewer = frame.getByRole('dialog');
  const add = viewer.getByRole('button', { name: '添加到对话' });
  const close = viewer.getByRole('button', { name: '关闭大图' });
  const shelf = frame.getByRole('button', { name: '放大查看书架' });
  const cover = frame.getByRole('button', { name: '放大查看封面' });
  await page.evaluate(() => { window.hold = true; });
  await shelf.click();
  await add.click();
  await page.waitForFunction(() => !!window.reply);
  await close.click();
  await cover.click();
  assert.ok(await add.isEnabled());
  await close.click();
  await shelf.click();
  assert.ok(await add.isDisabled());
  await close.click();
  await cover.click();
  await page.evaluate(() => { window.hold = false; window.reply({ result: {} }); });
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await viewer.getByText('已添加到对话草稿').isVisible(), false);
  assert.equal((await messages()).length, 1);
  await add.click();
  await viewer.getByText('已添加到对话草稿').waitFor();
  const attachments = (await messages()).map(({ params }) => params.content[0]);
  assert.deepEqual(attachments.map(block => block._meta['openai/title']), ['guide.md · 第 5 行', 'guide.md · 第 7 行']);
  assert.notEqual(attachments[0].data, attachments[1].data);
  await close.click();
  await shelf.click();
  assert.ok(await add.isEnabled());
  assert.equal(await viewer.getByText('已添加到对话草稿').isVisible(), false);
});

test('A refusal after closing the picture stays silent and allows an explicit retry on reopen', async t => {
  const { frame, page, messages } = await reader(t, capabilities, illustrated);
  const shelf = frame.getByRole('button', { name: '放大查看书架' });
  const viewer = frame.getByRole('dialog');
  const add = viewer.getByRole('button', { name: '添加到对话' });
  await page.evaluate(() => { window.hold = true; });
  await shelf.click();
  await add.click();
  await page.waitForFunction(() => !!window.reply);
  await viewer.getByRole('button', { name: '关闭大图' }).click();
  await page.evaluate(() => {
    window.hold = false;
    window.reply({ error: { code: -32000, message: 'Denied' } });
  });
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await frame.getByText('未能添加到对话草稿').isVisible(), false);
  assert.equal((await messages()).length, 1);
  await shelf.click();
  await add.click();
  await viewer.getByText('已添加到对话草稿').waitFor();
  const requests = await messages();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
});

test('Restoring a page cannot enable another click on a pending image', async t => {
  const { frame, page, messages } = await reader(t, capabilities, illustrated);
  await page.evaluate(() => { window.hold = true; });
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const viewer = frame.getByRole('dialog');
  const add = viewer.getByRole('button', { name: '添加到对话' });
  await add.click();
  await page.waitForFunction(() => !!window.reply);
  await restorePage(frame);
  assert.ok(await add.isDisabled());
  await page.evaluate(() => window.reply({ result: {} }));
  await viewer.getByText('已添加到对话草稿').waitFor();
  assert.ok(await add.isEnabled());
  assert.equal((await messages()).length, 1);
});

test('Hover offers a shortcut on the picture while leaving the image center available for zoom', async t => {
  const { frame, messages, action } = await reader(t, capabilities, illustrated);
  const image = frame.getByRole('button', { name: '放大查看书架' });
  await image.hover();
  await action.waitFor();
  const rect = await image.boundingBox(), button = await action.boundingBox();
  assert.ok(button.x >= rect.x && button.x + button.width <= rect.x + rect.width);
  assert.ok(button.y >= rect.y && button.y + button.height < rect.y + rect.height / 2);
  assert.deepEqual(await messages(), []);
  await frame.locator('article h1').hover();
  assert.equal(await action.isVisible(), false);
  await image.hover();
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.equal((await messages())[0].params.content[0].data, png.toString('base64'));
  assert.equal(await frame.getByRole('dialog').isVisible(), false);
  await image.click();
  await frame.getByRole('dialog', { name: '查看大图' }).waitFor();
});

test('Dragging, dismissing and keyboard activation keep normal selection and the toolbar accessible', async t => {
  const { frame, page, messages, action } = await reader(t);
  const word = frame.locator('article strong');
  const box = await word.boundingBox();
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 6 });
  assert.equal(await action.isVisible(), false);
  await page.mouse.up();
  await action.waitFor();
  const original = await frame.evaluate(() => getSelection().toString());
  assert.equal(original, '选中内容');
  await page.keyboard.press('Escape');
  assert.equal(await action.isVisible(), false);
  assert.equal(await frame.evaluate(() => getSelection().toString()), original);
  assert.deepEqual(await messages(), []);
  const heading = frame.getByRole('heading');
  await selectText(heading);
  await action.waitFor();
  const rect = await action.boundingBox(), toolbar = await frame.locator('header').boundingBox();
  assert.ok(rect.y >= toolbar.y + toolbar.height && rect.x >= 0 && rect.x + rect.width <= 320);
  await page.keyboard.press('Tab');
  assert.ok(await action.evaluate(node => node === document.activeElement));
  await page.keyboard.press('Enter');
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.equal((await messages())[0].params.content[0].text, '读书笔记');
});

test('Pending attachments cannot be duplicated and a late reply belongs only to the original document', async t => {
  const { frame, page, messages } = await reader(t, capabilities, illustrated);
  await page.evaluate(() => { window.hold = true; });
  await frame.getByRole('button', { name: '放大查看书架' }).click();
  const add = frame.getByRole('dialog').getByRole('button', { name: '添加到对话' });
  await add.click();
  await page.waitForFunction(() => !!window.reply);
  assert.ok(await add.isDisabled());
  await add.evaluate(button => button.click());
  await frame.evaluate(() => {
    const toolOutput = { ...window.openai.toolOutput, name: 'second.md', resourceUri: 'codex-resource://other' };
    window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { toolOutput } } }));
  });
  await page.evaluate(() => { window.reply({ result: {} }); window.hold = false; });
  await selectText(frame.locator('article strong'));
  const action = frame.getByRole('button', { name: '添加到对话' });
  await action.waitFor();
  assert.equal(await frame.getByText('已添加到对话草稿').count(), 0);
  assert.equal((await messages()).length, 1);
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.equal((await messages())[1].params.content[0]._meta['openai/title'], 'second.md · 第 3 行');
});

test('A denied draft preserves the selection for retry and never falls back to sending', async t => {
  const { page, frame, messages, action } = await reader(t);
  await page.evaluate(() => { window.hold = true; });
  await selectText(frame.locator('#content strong'));
  await action.click();
  await page.waitForFunction(() => !!window.reply);
  await page.evaluate(() => {
    window.hold = false;
    window.reply({ error: { code: -32000, message: 'Denied' } });
  });
  await frame.getByText('未能添加到对话草稿').waitFor();
  assert.equal(await frame.evaluate(() => getSelection().toString()), '选中内容');
  assert.equal((await messages()).length, 1);
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  const requests = await messages();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[1].params._meta['openai/message'].send, false);
});

test('Standard messaging alone never enables a shortcut that might send instead of appending', async t => {
  const { frame, messages, action } = await reader(t, { message: capabilities.message }, illustrated);
  await selectText(frame.locator('article strong'));
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await action.isVisible(), false);
  const image = frame.getByRole('button', { name: '放大查看书架' });
  await image.hover();
  assert.equal(await action.isVisible(), false);
  await image.click();
  await frame.getByRole('dialog').waitFor();
  assert.equal(await action.isVisible(), false);
  assert.deepEqual(await messages(), []);
});

test('Wrapped code uses its actual source line and selected table cells keep their columns', async t => {
  const line = '  --include ' + 'file-with-a-long-name/'.repeat(3);
  const markdown = text + '\n~~~text\nfirst line\n' + line + '\nlast line\n~~~\n\n| A | B |\n|---|---|\n|甲|乙|\n';
  const { frame, action, messages } = await reader(t, capabilities, markdown);
  await frame.locator('pre code').evaluate(code => {
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const first = walker.nextNode();
    range.setStart(first, first.data.indexOf('\n') + 1);
    for (let node = first; node; node = walker.nextNode()) {
      const i = node.data.indexOf('\nlast line');
      if (i >= 0) { range.setEnd(node, i); break; }
    }
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  const code = (await messages())[0].params.content[0];
  assert.equal(code.text, line);
  assert.equal(code._meta['openai/title'], 'guide.md · 第 7 行');
  const row = frame.locator('tbody tr');
  await row.scrollIntoViewIfNeeded();
  await row.evaluate(({ cells }) => getSelection().setBaseAndExtent(cells[0].firstChild, 0, cells[1].firstChild, 1));
  await action.click();
  await frame.getByText('已添加到对话草稿').waitFor();
  assert.equal((await messages())[1].params.content[0].text, '甲\t乙');
});

test('Text-only hosts never offer image attachments or forward toolbar text', async t => {
  const { frame, messages, action } = await reader(t,
    { experimental: capabilities.experimental, message: { text: {} } }, illustrated);
  await selectText(frame.locator('article strong'));
  await action.waitFor();
  await selectText(frame.locator('header'));
  await action.waitFor({ state: 'hidden' });
  const image = frame.getByRole('button', { name: '放大查看书架' });
  await image.hover();
  assert.equal(await action.isVisible(), false);
  await image.click();
  await frame.getByRole('dialog').waitFor();
  assert.equal(await action.isVisible(), false);
  assert.deepEqual(await messages(), []);
});
