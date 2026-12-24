(() => {
  'use strict';
  const protocolVersion = '2026-01-26';
  const requestPrefix = `markdown-files-${crypto.getRandomValues(new Uint32Array(2)).join('-')}-`;
  let nextId = 0;
  let initialized;
  let hostContext = {};
  let onAppearance, onCapabilities;
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

  function updateHostContext(update) {
    if (!isObject(update)) return;
    // MCP Apps updates merge top-level fields; an explicit styles field replaces it.
    hostContext = { ...hostContext, ...update };
    onAppearance?.(hostContext);
  }

  function request(method, params, timeoutMs = 10000) {
    if (window.parent === window) return Promise.reject(new Error('此页面没有可用的文件宿主。'));
    return new Promise((resolve, reject) => {
      const id = `${requestPrefix}${++nextId}`;
      const finish = (error, result) => {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        error ? reject(error) : resolve(result);
      };
      const onMessage = event => {
        const data = event.data;
        if (event.source !== window.parent || !isObject(data)
          || data.jsonrpc !== '2.0' || data.id !== id || 'method' in data) return;
        if (Object.hasOwn(data, 'error')) {
          const error = new Error(typeof data.error?.message === 'string'
            ? data.error.message : '宿主返回了无效的错误响应。');
          if (Number.isInteger(data.error?.code)) error.code = data.error.code;
          finish(error);
        } else if (isObject(data.result)) {
          finish(null, data.result);
        } else {
          finish(new Error('宿主返回了无效的响应。'));
        }
      };
      const timer = setTimeout(() => finish(new Error('等待文件宿主响应超时。')), timeoutMs);
      window.addEventListener('message', onMessage);
      try {
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
      } catch (error) {
        finish(error);
      }
    });
  }

  function initialize() {
    if (initialized) return initialized;
    initialized = request('ui/initialize', {
      protocolVersion,
      appInfo: { name: 'markdown-preview', version: '0.1.0' },
      appCapabilities: {},
    }).then(result => {
      if (result.protocolVersion !== protocolVersion) {
        throw new Error(`宿主使用了不支持的 MCP Apps 协议：${result.protocolVersion ?? '未知'}。`);
      }
      updateHostContext(result.hostContext);
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
      return result.hostCapabilities;
    }).catch(error => {
      initialized = undefined;
      throw error;
    });
    // A refresh or file operation may be the first successful handshake.
    // Notify once per connection, independently of the caller awaiting it.
    initialized.then(onCapabilities, () => {});
    return initialized;
  }

  // Plain ui/message sends immediately. Only offer this action when the
  // host explicitly implements drafts as well as the requested modality.
  async function addToDraft(block, title) {
    const result = await request('ui/message', {
      role: 'user', content: [{ ...block, _meta: { 'openai/title': title } }],
      _meta: { 'openai/message': { target: 'active', send: false } }
    });
    if (result.isError) throw new Error('无法添加到对话草稿。');
  }

  window.markdownHost = {
    // Bind future inputs before reading the initial value. Each page connects once;
    // pagehide pauses document watches, but must keep receiving host inputs.
    connect(onDocument, appearanceListener, onDraftReady, onFind) {
      onAppearance = appearanceListener;
      let findEnabled = false;
      function documentFromGlobals(globals) {
        // Partial notifications must not restore an older initial host output.
        if (!globals || (!Object.hasOwn(globals, 'toolOutput')
          && globals.toolResponseMetadata?.status !== 'error')) return;
        const output = globals.toolOutput ?? window.openai?.toolOutput;
        const response = globals.toolResponseMetadata ?? window.openai?.toolResponseMetadata;
        if (response?.status === 'error') {
          return new Error(typeof output?.error === 'string'
            ? output.error : '无法读取文档，请关闭后重新打开。');
        }
        return output;
      }

      window.addEventListener('openai:set_globals', event => {
        const output = documentFromGlobals(event.detail?.globals);
        if (output !== undefined) onDocument(output);
      });
      window.addEventListener('message', event => {
        const data = event.data;
        if (event.source !== window.parent || !isObject(data)
          || data.jsonrpc !== '2.0' || Object.hasOwn(data, 'id')) return;
        if (data.method === 'ui/notifications/host-context-changed') updateHostContext(data.params);
        if (findEnabled && data.method === 'ui/notifications/openai/find'
          && ['open', 'next', 'previous'].includes(data.params?.command)) onFind(data.params.command);
      });
      // 原生批注可独立使用。草稿能力稍后就绪时，复用同一组操作和事件监听。
      const draft = {};
      const annotation = document.oai?.annotation;
      if (typeof annotation?.request === 'function') {
        draft.comment = (target, options) => annotation.request(target, options)?.accepted === true;
        onDraftReady?.(draft);
      }
      onCapabilities = capabilities => {
        if (onFind && isObject(capabilities?.experimental?.['openai/find'])) {
          // 注册失败时，工具栏和页面自己的快捷键仍可用。
          findEnabled = true;
          request('ui/openai/find', { enabled: true }).catch(() => { findEnabled = false; });
        }
        if (!isObject(capabilities?.experimental?.['openai/message'])) return;
        if (isObject(capabilities.message?.text)) {
          draft.text = (text, title) => addToDraft({ type: 'text', text }, title);
        }
        if (isObject(capabilities.message?.image)) {
          draft.image = (data, mimeType, title) => addToDraft({ type: 'image', data, mimeType }, title);
        }
        if (draft.text || draft.image) onDraftReady?.(draft);
      };
      // Optional negotiation must never delay or reject the document.
      initialize();
      return {
        surface: 'embedded',
        initialAppearance: hostContext,
        // Read getters directly: the host may expose these on its prototype.
        initialDocument: documentFromGlobals({
          toolOutput: window.openai?.toolOutput,
          toolResponseMetadata: window.openai?.toolResponseMetadata
        })
      };
    },
    async openBrowser(file, preferences) {
      const capabilities = await initialize();
      if (!isObject(capabilities?.serverTools)) {
        throw new Error('当前宿主不支持在浏览器打开，请更新 Codex 后重试。');
      }
      const result = await request('tools/call', {
        name: 'markdown_preview_open_browser', arguments: { file, preferences }
      }, 60000);
      if (result.isError === true) {
        throw new Error(result.content?.find(item => item.type === 'text')?.text || '无法打开浏览器。');
      }
      if (typeof result.structuredContent?.url !== 'string') throw new Error('宿主未返回有效的浏览器地址。');
      return result.structuredContent;
    },
    async refreshDocument(watchId, revision) {
      const capabilities = await initialize();
      if (!isObject(capabilities?.serverTools)) {
        const error = new Error('当前宿主不支持自动刷新，请关闭后重新打开预览以更新内容。');
        error.unsupported = true;
        throw error;
      }
      const result = await request('tools/call', {
        name: 'markdown_preview_refresh', arguments: { watchId, revision }
      });
      if (result.isError === true) {
        const error = new Error(result.content?.find(item => item.type === 'text')?.text || '无法刷新文档。');
        error.code = result.structuredContent?.errorCode;
        throw error;
      }
      const output = result.structuredContent;
      if (!isObject(output) || output.watchId !== watchId || !Number.isInteger(output.revision)
        || output.revision < revision) throw new Error('宿主返回了无效的文档更新。');
      return output;
    },
    async reopenDocument(file) {
      const result = await request('tools/call', { name: 'markdown_preview_open', arguments: { file } });
      if (result.isError === true) {
        throw new Error(result.content?.find(item => item.type === 'text')?.text || '无法重新读取文档。');
      }
      return result.structuredContent;
    },
    async openFile(path) {
      if (typeof path !== 'string' || !path.length || path.includes('\0')) {
        throw new Error('文件路径无效。');
      }
      const capabilities = await initialize();
      if (!isObject(capabilities?.experimental?.['openai/files'])) {
        throw new Error('当前宿主不支持从预览打开本地文件。');
      }
      const result = await request('openai/files/open', { path });
      if (result.isError === true) throw new Error('宿主未能打开此文件。');
    },
    async openLink(url) {
      // Enter the existing HTTPS shortcut before any capability negotiation.
      if (typeof url === 'string' && /^https:\/\//i.test(url)
        && typeof window.openai?.openExternal === 'function') {
        return window.openai.openExternal({ href: url });
      }
      if (typeof url !== 'string' || !url.length || url.includes('\0')) throw new Error('链接无效。');
      const capabilities = await initialize();
      if (!isObject(capabilities?.openLinks)) throw new Error('当前宿主不支持打开外部链接。');
      const result = await request('ui/open-link', { url });
      if (result.isError === true) throw new Error('宿主未能打开此链接。');
    },
  };
})();
