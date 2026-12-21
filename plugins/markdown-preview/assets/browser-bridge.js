(() => {
  'use strict';
  const reloadKey = 'markdown-preview:reload';

  // 只接续同一标签页的刷新。普通导航也要丢弃上一页留下的位置。
  function takeReloadPosition(documentKey) {
    try {
      const raw = sessionStorage.getItem(reloadKey);
      if (!raw) return;
      sessionStorage.removeItem(reloadKey);
      if (!documentKey || performance.getEntriesByType('navigation')[0]?.type !== 'reload') return;
      const saved = JSON.parse(raw);
      if (saved?.documentKey !== documentKey) return;
      const ratio = saved.position?.ratio;
      if (Number.isFinite(ratio) && ratio > 0 && ratio <= 1) return saved.position;
    } catch {
      // 禁用存储或记录损坏时，仍可正常打开预览。
    }
  }

  async function request(action, body) {
    let response;
    try {
      response = await fetch(new URL(action, location.href), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.timeout(60000)
      });
    } catch {
      throw new Error('无法连接预览服务，请保持 Codex 聊天开启；服务结束后可从插件重新打开。');
    }
    let output;
    try { output = await response.json(); }
    catch { throw new Error('预览服务返回了无效的响应，请从插件重新打开。'); }
    if (!response.ok) {
      const error = new Error(output.error || '无法更新文档，请从插件重新打开。');
      error.code = output.code || output.errorCode;
      throw error;
    }
    return output;
  }

  window.markdownHost = {
    connect() {
      // Browser pages receive one initial snapshot; saves arrive through refresh.
      const { document: initialDocument, position, tocVisible } = window.markdownBrowser ?? {};
      const reload = takeReloadPosition(initialDocument?.documentKey);
      return {
        surface: 'browser',
        initialDocument,
        initialPosition: position ? { ...position, reveal: true } : reload,
        tocVisible: tocVisible ?? true
      };
    },
    saveReloadPosition(documentKey, position) {
      if (!documentKey || !position.ratio) return;
      try {
        sessionStorage.setItem(reloadKey, JSON.stringify({ documentKey, position }));
      } catch {
        // 浏览器可能禁止写入标签页存储。
      }
    },
    async refreshDocument(watchId, revision) {
      const output = await request('refresh', { watchId, revision });
      if (output.watchId !== watchId || !Number.isInteger(output.revision) || output.revision < revision) {
        throw new Error('预览服务返回了无效的文档更新。');
      }
      return output;
    },
    async reopenDocument() { return request('reopen', {}); },
    async openFile() {
      throw new Error('浏览器预览暂不支持打开本地文件，请返回 Codex 打开。');
    },
    async openLink(url) {
      if (typeof url !== 'string' || !/^(https?:|mailto:)/i.test(url) || /[\u0000-\u001f]/.test(url)) {
        throw new Error('暂不支持此链接类型。');
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };
})();
