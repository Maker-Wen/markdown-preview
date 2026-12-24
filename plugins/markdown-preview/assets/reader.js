'use strict';

window.initializeReader = function initializeReader({ nodes, host, mermaid }) {
  const $ = id => nodes.get(id);
  let documentOutput;
  let diagrams = [];
  const activeDraws = new Set();
  let generation = 0;
  let watching;
  let suspended = false;
  const expiredWatches = new Set();
  let browserRequest;
  let previousLocation;
  let blockStates = new Map();
  const code = createCodeCopy($('content'), $('code-actions'));
  const headers = createTableHeaders($('main'), $('content'));
  const disclosures = createDisclosureState($('content'), target => {
    // 展开后的首次定位早于 ResizeObserver，先确定折行和固定首列占用的空间。
    code.layout();
    headers.fitColumns(target);
  });
  const reading = createReadingPosition($('main'), $('content'));
  const outline = createOutline({ nodes, onChange: () => navigation.sync() });
  const navigation = createReaderNavigation({
    main: $('main'), content: $('content'), source: $('source'), toc: $('toc'), pane: $('toc-pane'),
    reading, code, disclosures, outline, headers
  });
  const locations = createReadingLocation({ main: $('main'), content: $('content'), source: $('source'), navigation });
  const resetCopy = createReaderCopy({
    content: $('content'), copyAll: $('copy-all'), feedback: $('copy-feedback'), dialog: $('copy-dialog'),
    markdown: () => documentOutput.text
  });
  let draftActions;
  const images = createImageViewer($('content'), $('image-viewer'), () => draftActions?.sync());
  const appearance = createReaderAppearance(refreshTheme);
  const tocLayout = createTocLayout({
    reader: $('reader'), separator: $('toc-resizer'), toggle: $('toggle-toc'),
    main: $('main'), pane: $('toc-pane'), shade: $('toc-shade'), navigation,
    saveVisibility: visible => savePreference('toc', visible ? 'visible' : 'hidden')
  });
  $('open-browser').hidden = typeof host.openBrowser !== 'function';
  const find = createDocumentFind({ nodes, reveal(target, scroll) {
    tocLayout.dismiss();
    reading.reset();
    disclosures.reveal(target);
    scroll();
    alignAfterDiagrams(reading.afterDraw(scroll));
  } });

  function refreshControls(sameFile) {
    if (!sameFile) setPreviousLocation();
    else if (previousLocation) previousLocation.link = null;
    resetCopy();
    $('copy-all').disabled = !documentOutput?.text;
    draftActions?.reset();
    images.refresh();
    code.refresh(blockStates);
    headers.replace();
    const count = outline.replace(sameFile);
    navigation.replace();
    tocLayout.refresh(count);
    $('toggle-search').disabled = !documentOutput;
    find.refresh(sameFile);
  }

  function stopWatching() {
    if (watching) clearTimeout(watching.timer);
    watching = undefined;
  }

  function setWatchStatus(message = '', detail = '') {
    $('status').textContent = message;
    $('status').title = detail;
    $('status').hidden = !message;
  }

  function validDocument(output) {
    return output && typeof output.text === 'string' && typeof output.name === 'string'
      && typeof output.resourceUri === 'string' && typeof output.html === 'string'
      && typeof output.toc === 'string' && Number.isFinite(output.bytes);
  }

  function currentWatch(state) {
    return !suspended && watching === state && documentOutput?.watchId === state.watchId
      && documentOutput?.resourceUri === state.resourceUri;
  }

  function scheduleWatch(state, delay = 1000) {
    if (currentWatch(state) && !state.unsupported) {
      state.timer = setTimeout(() => refreshDocument(state), delay);
    }
  }

  async function refreshDocument(state) {
    if (!currentWatch(state)) return;
    try {
      let update;
      try {
        update = await host.refreshDocument(state.watchId, state.revision);
      } catch (error) {
        if (error.code !== 'WATCH_EXPIRED' || !currentWatch(state)) throw error;
        // Sleeping computers and throttled background tabs may outlive a watch lease.
        const reopened = await host.reopenDocument({
          name: documentOutput.name, resourceUri: state.resourceUri
        });
        if (!currentWatch(state)) return;
        if (!validDocument(reopened) || reopened.resourceUri !== state.resourceUri
          || typeof reopened.watchId !== 'string' || !Number.isInteger(reopened.revision)) {
          throw new Error('宿主返回了无效的文档更新。');
        }
        expiredWatches.add(state.watchId);
        await acceptDocument(reopened);
        return;
      }
      if (!currentWatch(state)) return;
      if (update.document) {
        const next = update.document;
        if (!validDocument(next) || next.resourceUri !== state.resourceUri
          || next.watchId !== state.watchId || next.revision !== update.revision) {
          throw new Error('宿主返回了无效的文档更新。');
        }
        if (update.revision > state.revision) await acceptDocument(next);
      } else if (update.revision !== state.revision) {
        throw new Error('文档更新缺少渲染内容。');
      }
      if (!currentWatch(state)) return;
      state.failures = 0;
      state.message = state.detail = '';
      setWatchStatus();
    } catch (error) {
      if (!currentWatch(state)) return;
      state.unsupported = error.unsupported === true;
      state.message = state.unsupported ? '自动刷新不可用' : '自动刷新失败';
      state.detail = error.message;
      state.failures++;
      setWatchStatus(state.message, state.detail);
    } finally {
      scheduleWatch(state, Math.min(10000, 1000 * 2 ** Math.min(state.failures, 4)));
    }
  }

  function watchDocument(output) {
    if (suspended || typeof output.watchId !== 'string' || !Number.isInteger(output.revision)) {
      stopWatching();
      return;
    }
    if (watching?.watchId === output.watchId && watching.resourceUri === output.resourceUri) {
      watching.revision = output.revision;
      return;
    }
    stopWatching();
    watching = { watchId: output.watchId, resourceUri: output.resourceUri,
      revision: output.revision, failures: 0, message: '', detail: '' };
    scheduleWatch(watching);
  }

  function suspend(event) {
    if (!event.persisted && documentOutput) host.saveReloadPosition?.(documentOutput.documentKey, locations.capture());
    // Pausing keeps the same document and any in-flight draft requests.
    draftActions?.dismiss();
    tocLayout.cancel();
    reading.cancelRestore();
    suspended = true;
    generation++;
    stopWatching();
  }

  function resume() {
    if (!suspended) return;
    suspended = false;
    draftActions?.sync();
    if (documentOutput) {
      watchDocument(documentOutput);
      // A font wait retired by pagehide still needs a drawing in the current view.
      renderDiagrams();
    }
  }

  function readPreference(name, allowed) {
    try {
      const value = localStorage.getItem('markdown-preview:' + name);
      return allowed.includes(value) ? value : null;
    } catch {
      return null;
    }
  }

  function savePreference(name, value) {
    try {
      localStorage.setItem('markdown-preview:' + name, value);
    } catch {
      // Hosts may disable storage; the controls must still work in this page.
    }
  }

  function refreshTheme(dark) {
    if (documentOutput) code.remeasure();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: dark ? 'dark' : 'default',
      themeVariables: { fontFamily: getComputedStyle($('content')).fontFamily }
    });
    if (!documentOutput || !diagrams.length) return;
    // The document hasn't changed. Recreate only the diagrams so even
    // indistinguishable disclosures retain their state and keyboard focus.
    const scroll = $('main').scrollTop;
    for (const diagram of diagrams) {
      if (!diagram.source) continue;
      diagram.node.replaceWith(diagram.source);
      diagram.node = diagram.source;
      diagram.source = null;
    }
    drawAndRestore(scroll);
  }

  function setError(message, floating = false) {
    $('error').textContent = message;
    $('error').classList.toggle('link-error', floating);
    $('error').hidden = !message;
  }

  function showSource(text) {
    const fragment = document.createDocumentFragment();
    const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || [''];
    if (/[\r\n]$/.test(text)) lines.push('');
    for (const line of lines) {
      const span = document.createElement('span');
      span.textContent = line;
      fragment.append(span);
    }
    $('source').replaceChildren(fragment);
  }

  function setView(view, follow = true) {
    const reader = $('reader');
    if (view !== 'source') view = 'read';
    if (reader.dataset.view === view) return;
    // Changing views retires the previous diagram's error and scroll continuation.
    generation++;
    draftActions?.dismiss();
    reading.reset();
    $('view-read').setAttribute('aria-pressed', String(view === 'read'));
    $('toggle-source').setAttribute('aria-pressed', String(view === 'source'));
    if (view === 'source') blockStates = locations.captureBlocks(code.choice);
    const realign = navigation.changeView(view, follow, () => {
      reader.dataset.view = view;
      $('source').hidden = view === 'read';
      $('content').hidden = view === 'source';
      tocLayout.cancel();
      tocLayout.refresh();
    });
    if (view === 'read') locations.restoreHorizontal(blockStates, headers.fitColumns);
    find.refresh(true);
    if (!follow) return;
    if (view === 'source') realign();
    else alignAfterDiagrams(realign);
  }

  function showReadError(message) {
    generation++;
    stopWatching();
    documentOutput = null;
    blockStates.clear();
    reading.reset();
    diagrams = [];
    $('open-browser').disabled = true;
    setWatchStatus();
    setError(message);
    $('content').replaceChildren();
    $('toc').replaceChildren();
    $('source').textContent = '';
    refreshControls();
    tocLayout.dismiss();
  }

  async function renderDiagrams(id = generation) {
    if (suspended || $('content').hidden || !diagrams.length) return;
    let drawing;
    const nodes = [];
    try {
      await document.fonts.ready;
      if (suspended || id !== generation || $('content').hidden) return;
      for (const diagram of diagrams) {
        if (diagram.source || diagram.node.closest('details:not([open])')) continue;
        // Save the original before Mermaid mutates it. Further toggle events
        // must not queue the same node again while it is being drawn.
        diagram.source = diagram.node.cloneNode(true);
        nodes.push(diagram.node);
      }
      if (nodes.length) {
        drawing = mermaid.run({ nodes });
        activeDraws.add(drawing);
        await drawing;
      }
    } catch {
      if (id === generation) {
        setError('有一张图表无法渲染，可切换到源码检查语法。');
      }
    } finally {
      if (drawing) activeDraws.delete(drawing);
      // 切到源码再返回会取消旧定位，但仍在当前正文里的图表画完后，页面高度还会变化。
      const current = nodes.filter(node => node.isConnected);
      for (const node of current) if (node.querySelector('svg')) images.enable(node);
      if (current.length && !suspended && !$('content').hidden) {
        navigation.refreshVisible();
        tocLayout.refresh();
        find.refresh(true);
      }
    }
  }

  async function acceptDocument(output, initialPosition) {
    // Adapter read failures are values, including an explicitly empty message.
    if (output instanceof Error) {
      showReadError(output.message);
      return;
    }
    if (output?.error) {
      showReadError(typeof output.error === 'string'
        ? output.error : '无法读取文档，请关闭后重新打开。');
      return;
    }
    if (!output) return;
    if (expiredWatches.has(output.watchId)) return;
    if (!validDocument(output)) {
      showReadError('插件返回了无效的文档内容，请关闭后重新打开。');
      return;
    }
    if (documentOutput?.watchId && documentOutput.watchId === output.watchId
      && output.revision < documentOutput.revision) return;

    const sameFile = documentOutput?.resourceUri === output.resourceUri
      && documentOutput.documentKey === output.documentKey;
    if (!sameFile) tocLayout.reset();
    const scroll = sameFile ? $('main').scrollTop : 0;
    documentOutput = output;
    watchDocument(output);
    await paintDocument(scroll, sameFile, initialPosition);
  }

  function paintDocument(scroll, sameFile, initialPosition) {
    const output = documentOutput;
    $('open-browser').disabled = Boolean(browserRequest);
    $('name').textContent = output.name;
    document.title = output.name + ' · Markdown Preview';
    const previous = sameFile && reading.capture();
    const resolvePassage = sameFile && !previous ? locations.trackPassage() : undefined;
    blockStates = sameFile ? locations.captureBlocks(code.choice, blockStates) : new Map();
    showSource(output.text);
    setError('');
    const matches = disclosures.replace(output.html, sameFile);
    blockStates = locations.matchBlocks(blockStates);
    diagrams = Array.from($('content').querySelectorAll('.mermaid'), node => ({ node, source: null }));
    $('toc').innerHTML = output.toc;
    refreshControls(sameFile);
    if (!$('content').hidden) locations.restoreHorizontal(blockStates, headers.fitColumns);
    setWatchStatus(watching?.message, watching?.detail);
    if (sameFile) return drawAndRestore(scroll, reading.resolve(previous, matches) || resolvePassage?.());
    reading.reset();
    const id = fragment();
    if (id) return revealHeading(id);
    if (!initialPosition) return drawAndRestore(0);
    return drawAndRestore(0, locations.resolve(initialPosition, initialPosition.reveal), true);
  }

  async function waitForLayout() {
    const pending = [...$('content').querySelectorAll('img')].filter(img => !img.complete);
    await Promise.allSettled([document.fonts.ready, ...pending.map(img => img.decode())]);
  }

  async function drawAndRestore(scroll, position, waitForImages = false) {
    const id = ++generation;
    activeDraws.clear();
    const realign = reading.restore(scroll, position);
    await renderDiagrams(id);
    if (waitForImages) await waitForLayout();
    if (id === generation) realign();
  }

  document.addEventListener('copy', event => {
    if ($('copy-dialog').open) return;
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
    const range = selection.getRangeAt(0);
    // A whole code selection from the clipboard fallback also needs the last
    // newline, which the browser's visual selection can omit.
    const node = range.startContainer;
    const fullCode = node === range.endContainer && node.nodeType === Node.ELEMENT_NODE
      && node.matches('.reader-code > pre, .reader-code > pre > code')
      && range.startOffset === 0 && range.endOffset === node.childNodes.length;
    if (!fullCode && !$('source').contains(range.commonAncestorContainer)) return;
    event.clipboardData.setData('text/plain', range.cloneContents().textContent);
    event.preventDefault();
  });

  // Native details toggles do not bubble. A parent opening can reveal charts
  // in descendants that were already open.
  $('content').addEventListener('toggle', event => {
    if (!$('content').hidden) tocLayout.refresh();
    if (event.target.open) renderDiagrams();
  }, true);
  $('content').addEventListener('load', event => {
    if (event.target.matches('img') && !$('content').hidden) tocLayout.refresh();
  }, true);

  $('toggle-source').addEventListener('click', () => setView('source'));
  $('view-read').addEventListener('click', () => setView('read'));

  $('open-browser').addEventListener('click', async () => {
    if (!documentOutput || browserRequest) return;
    const request = { resourceUri: documentOutput.resourceUri };
    browserRequest = request;
    $('open-browser').disabled = true;
    try {
      setError('');
      const preferences = { position: locations.capture({ followCodeLine: true }) };
      const tocVisible = tocLayout.preference();
      if (tocVisible !== undefined) preferences.tocVisible = tocVisible;
      await host.openBrowser({ name: documentOutput.name, resourceUri: request.resourceUri }, preferences);
    } catch (error) {
      if (documentOutput?.resourceUri === request.resourceUri) setError('无法打开浏览器：' + error.message);
    } finally {
      if (browserRequest === request) browserRequest = undefined;
      $('open-browser').disabled = !documentOutput;
    }
  });

  async function alignAfterDiagrams(realign) {
    await renderDiagrams();
    // A manual expansion may already be drawing a chart above this position.
    if (activeDraws.size) await Promise.allSettled(activeDraws);
    await waitForLayout();
    realign();
  }

  function fragment() {
    if (!location.hash) return;
    try {
      const id = decodeURIComponent(location.hash.slice(1));
      if ($('content').querySelector('[id="' + CSS.escape(id) + '"]')) return id;
    } catch {
      // Ignore incomplete URL escapes in a host-provided fragment.
    }
  }

  window.addEventListener('hashchange', () => {
    const id = fragment();
    if (id) revealHeading(id);
  });

  function setPreviousLocation(location) {
    previousLocation = location;
    $('return-position').hidden = !location;
  }

  $('return-position').addEventListener('click', () => {
    if (!previousLocation) return;
    const { position, view, link } = previousLocation;
    setPreviousLocation();
    tocLayout.dismiss();
    reading.reset();
    setView(view, false);
    const target = locations.resolve(position, true);
    const realign = reading.restore(0, target);
    navigation.arrive();
    if (link?.checkVisibility()) link.focus({ preventScroll: true });
    else ($('toggle-toc').hidden ? $('toggle-source') : $('toggle-toc')).focus({ preventScroll: true });
    if (view === 'source') realign();
    else alignAfterDiagrams(realign);
  });

  function revealHeading(id, link) {
    const heading = $('content').querySelector('[id="' + CSS.escape(id) + '"]');
    if (!heading) throw new Error('没有找到链接指向的标题。');
    const scroll = $('main').scrollTop;
    const origin = link && { position: locations.capture(), view: $('reader').dataset.view, link };
    if ($('content').hidden) setView('read', false);
    disclosures.reveal(heading);
    if (tocLayout.dismiss()) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    const realign = reading.jumpTo(heading, navigation.arrive);
    if (origin && (origin.view === 'source' || Math.abs(scroll - $('main').scrollTop) > 1)) setPreviousLocation(origin);
    return alignAfterDiagrams(realign);
  }

  document.addEventListener('click', async event => {
    if ($('error').classList.contains('link-error')) setError('');
    const link = event.target.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    const documentAtClick = documentOutput;
    const href = link.getAttribute('href');
    try {
      setError('');
      if (link.dataset.linkError) throw new Error(link.dataset.linkError);
      if (link.dataset.filePath) {
        await host.openFile(link.dataset.filePath);
      } else if (href.startsWith('#')) {
        await revealHeading(decodeURIComponent(href.slice(1)), link);
      } else {
        await host.openLink(href);
      }
    } catch (error) {
      if (documentOutput === documentAtClick) setError('无法打开链接：' + error.message, href.startsWith('#'));
    }
  });

  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', resume);
  const { initialDocument, initialPosition, tocVisible, initialAppearance, surface } =
    host.connect(acceptDocument, appearance.update, draft => {
      if (draftActions) return draftActions.updateHints();
      draftActions = createDraftActions({ content: $('content'), source: $('source'), button: $('add-to-chat'),
        feedback: $('draft-feedback'), viewer: images, name: () => documentOutput.name, draft });
      if (!suspended) draftActions.sync();
    }, find.command);
  document.documentElement.dataset.surface = surface === 'browser' ? 'browser' : 'embedded';
  const savedToc = readPreference('toc', ['visible', 'hidden']);
  tocLayout.setPreference(typeof tocVisible === 'boolean' ? tocVisible : savedToc ? savedToc === 'visible' : undefined);
  appearance.update(initialAppearance);
  appearance.refresh();
  acceptDocument(initialDocument, initialPosition);
};

function createDisclosureState(content, layout) {
  // Native details.open changes on interaction. Keep only the original source default.
  const openByDefault = new WeakSet();

  function index() {
    const groups = new Map();
    for (const block of content.querySelectorAll('details')) {
      const parent = block.parentElement.closest('details');
      if (!groups.has(parent)) groups.set(parent, new Map());
      const siblings = groups.get(parent);
      const title = block.classList.contains('reader-metadata') ? null : block.firstElementChild.textContent;
      siblings.set(title, siblings.has(title) ? null : block);
    }
    return groups;
  }

  function replace(html, sameFile) {
    const previous = sameFile ? index() : null;
    const focused = document.activeElement?.closest('summary')?.parentElement;
    content.innerHTML = html;
    for (const block of content.querySelectorAll('details[open]')) openByDefault.add(block);
    if (!previous?.size) return;

    // Parent groups come first. Ambiguous siblings on either side cannot
    // inherit state, and neither can their descendants.
    const current = index();
    const matches = new Map([[null, null]]);
    for (const [parent, siblings] of previous) {
      const group = current.get(matches.get(parent));
      if (!group) continue;
      for (const [title, before] of siblings) {
        const after = group.get(title);
        if (!before || !after) continue;
        matches.set(before, after);
        if (openByDefault.has(before) === openByDefault.has(after)) after.open = before.open;
      }
    }
    const block = matches.get(focused);
    if (block) {
      const visible = firstClosed(block) || block;
      visible.firstElementChild.focus({ preventScroll: true });
    }
    return matches;
  }

  function firstClosed(target) {
    return disclosurePath(target).find(block => !block.open);
  }

  function reveal(target) {
    let changed = false;
    for (const block of disclosurePath(target)) {
      if (block.open || block.firstElementChild === target) continue;
      block.open = true;
      changed = true;
    }
    if (changed) layout(target);
  }

  return { replace, reveal, firstClosed };
}

// Outermost first, both when following a link and when finding the first visible summary.
function disclosurePath(node) {
  const path = [];
  for (let block = node.closest('details'); block; block = block.parentElement?.closest('details')) {
    path.push(block);
  }
  return path.reverse();
}

function createReadingPosition(main, content) {
  const headings = 'h1,h2,h3,h4,h5,h6';
  let jumpTarget;
  let pending;

  function cancelRestore() {
    if (!pending) return;
    pending = null;
    main.style.overflowAnchor = '';
  }

  main.addEventListener('scroll', () => {
    // The initial scrollTo can also dispatch a delayed scroll event.
    if (pending && main.scrollTop !== pending.top) cancelRestore();
  });

  function jumpTo(heading, arrive) {
    jumpTarget = heading;
    const jump = () => {
      heading.scrollIntoView({ block: 'start', behavior: 'instant' });
      arrive(heading);
    };
    jump();
    return afterDraw(() => {
      // Near the end of a document the first jump can stop short. A new chart
      // above the heading can then push it out of view.
      const rect = heading.getBoundingClientRect(), pane = main.getBoundingClientRect();
      if (heading.checkVisibility() && (rect.top < pane.top || rect.bottom > pane.bottom)) jump();
    });
  }

  function reset() {
    cancelRestore();
    jumpTarget = null;
  }

  function capture() {
    if (content.hidden || !content.querySelector('details')) return;
    const pane = main.getBoundingClientRect();
    const rect = jumpTarget?.getBoundingClientRect();
    const x = pane.left + pane.width / 2;
    const y = pane.top + 24;
    let target = rect && rect.height && rect.top >= pane.top && rect.bottom <= pane.bottom
      ? jumpTarget : document.elementFromPoint(x, y);
    const block = target?.closest('details');
    if (!block) return;
    // Look past a paragraph gap. If the center falls beside a short table
    // or on its border, sample inside the row instead.
    if (target === block || target.matches('table,.reader-table')) {
      let sampleX = x, sampleY = y + 20;
      for (const viewport of block.querySelectorAll('.reader-table')) {
        const bounds = viewport.getBoundingClientRect();
        if (bounds.top > sampleY || bounds.bottom <= y) continue;
        sampleX = bounds.left + bounds.width / 2;
        sampleY = Math.max(bounds.top + 2, Math.min(y, bounds.bottom - 2));
        break;
      }
      const next = document.elementFromPoint(sampleX, sampleY);
      if (next?.closest('details') === block) target = next;
    }
    // A pinned header is still the first source row. Track the first
    // visible body row so a save cannot jump back to the start of a table.
    const head = target.closest('thead.pinned');
    if (head) {
      const bounds = head.getBoundingClientRect();
      const viewport = head.closest('.reader-table').getBoundingClientRect();
      const next = document.elementFromPoint(viewport.left + viewport.width / 2, bounds.bottom + 8);
      if (next?.closest('table') === head.parentElement) target = next;
    }
    const anchor = target.closest(headings + ',p,li,pre,tr');
    // A section can change heading level without changing its name.
    const selector = anchor?.matches(headings) ? headings : anchor?.localName;
    return { block, blockTop: block.getBoundingClientRect().top,
      anchor, top: anchor?.getBoundingClientRect().top,
      selector, candidates: anchor && content.querySelectorAll(selector) };
  }

  function uniqueText(candidates, block, anchor, following) {
    const { textContent } = anchor;
    let match;
    for (const node of candidates) {
      if (node.textContent !== textContent || (block && node.closest('details') !== block)) continue;
      if (following && node.nextElementSibling?.textContent !== following) continue;
      if (match) return;
      match = node;
    }
    return match;
  }

  function findAnchor({ block, anchor, selector, candidates }, current) {
    if (!anchor) return;
    // A unique authored ID survives renaming, even if another section takes
    // the old title. Generated IDs can be reassigned when a heading is inserted.
    if (anchor.hasAttribute('data-reader-fixed-id')) {
      const fixed = content.querySelector('[data-reader-fixed-id]#' + CSS.escape(anchor.id));
      if (fixed && (!current || fixed.closest('details') === current)) return fixed;
    }
    if (!anchor.textContent) return;
    // A renamed block cannot inherit state. It can still contain a passage
    // that is unique in both versions of the document.
    const after = (current || content).querySelectorAll(selector);
    const find = following => uniqueText(candidates, current && block, anchor, following)
      && uniqueText(after, current, anchor, following);
    const match = find();
    if (match || !anchor.id) return match;
    // Duplicate headings are renumbered on insertion. Their following content
    // can identify the original section only if it is unique on both sides.
    const following = anchor.nextElementSibling?.textContent;
    if (following) return find(following);
  }

  function resolve(previous, matches) {
    reset();
    if (!previous) return;
    const current = matches.get(previous.block);
    const anchor = findAnchor(previous, current);
    // If the target disappeared, follow the matched part of the old path.
    const path = anchor ? disclosurePath(anchor)
      : disclosurePath(previous.block).filter(old => old.open).map(old => matches.get(old));
    const closed = path.find(node => node && !node.open);
    if (closed) return { node: closed.firstElementChild, top: main.getBoundingClientRect().top + 12 };
    if (anchor) {
      if (anchor.id) jumpTarget = anchor;
      return { node: anchor, top: previous.top };
    }
    if (current) return { node: current, top: previous.blockTop };
  }

  function restore(scroll, position) {
    function align() {
      let top = scroll;
      if (position?.node) {
        const rect = position.node.getBoundingClientRect();
        top = main.scrollTop + rect.top - position.top + rect.height * (position.fraction || 0);
      } else if (position?.ratio) {
        top = position.ratio * (main.scrollHeight - main.clientHeight);
      }
      main.scrollTo({ top, behavior: 'instant' });
    }
    align();
    return afterDraw(align);
  }

  function afterDraw(align) {
    // Let just one mechanism adjust for diagram height. Give native anchoring
    // back to the browser as soon as the reader moves or the redraw finishes.
    main.style.overflowAnchor = 'none';
    const request = { top: main.scrollTop };
    pending = request;
    return () => {
      if (pending !== request) return;
      // The pane can move before its scroll event is delivered.
      if (main.scrollTop === request.top) align();
      cancelRestore();
    };
  }

  return { capture, resolve, restore, cancelRestore, jumpTo, reset, afterDraw };
}

function createTocLayout({ reader, separator, toggle, main, pane, shade, navigation, saveVisibility }) {
  const defaultWidth = 200;
  // Operable-pane floors, not a comfortable reading width or a fixed TOC maximum.
  const minimumWidth = 120;
  const minimumBodyWidth = 120;
  const collapseWidth = 60;
  const narrow = matchMedia('(max-width:700px)');
  let preferredWidth = defaultWidth;
  let preference, headings = 0;
  // A popover is temporary. Opening it must not change the desktop preference.
  let popup = false;
  let visible = false;
  let drag;

  const maximumWidth = () => Math.max(minimumWidth, reader.clientWidth - minimumBodyWidth);
  const clampWidth = width => Math.min(maximumWidth(), Math.max(minimumWidth, width));

  function remember(value) {
    preference = value;
    saveVisibility(value);
  }

  function refresh(count = headings) {
    headings = count;
    if (!count) {
      finish(false);
      popup = false;
    }
    if (drag) return;
    // 自动展开后，正文仍保留至少 700px。手动调过宽度的目录在本页保持展开。
    const automatic = reader.clientWidth >= defaultWidth + 700 && count > 1 && main.scrollHeight > main.clientHeight;
    const next = count > 0 && (preference ?? (preferredWidth !== defaultWidth || automatic));
    const changed = next !== visible;
    const anchor = changed && main.scrollTop && navigation.topBlock();
    visible = next;
    draw();
    if (anchor) main.scrollBy({ top: anchor.node.getBoundingClientRect().top - anchor.top, behavior: 'instant' });
    if (changed && visible) navigation.sync(true);
  }

  function draw() {
    const width = clampWidth(drag ? drag.width : preferredWidth);
    reader.style.setProperty('--toc-width', width + 'px');
    toggle.hidden = !headings;
    const expanded = narrow.matches ? popup : visible;
    reader.dataset.toc = expanded ? 'visible' : 'hidden';
    toggle.setAttribute('aria-expanded', String(expanded));
    separator.hidden = !expanded || narrow.matches;
    separator.setAttribute('aria-valuemax', String(maximumWidth()));
    separator.setAttribute('aria-valuenow', String(visible ? Math.round(width) : 0));
    separator.setAttribute('aria-valuetext', visible ? Math.round(width) + ' 像素' : '已收起');
  }

  function focusAfterCollapse() {
    if (!visible) toggle.focus({ preventScroll: true });
  }

  function dismiss() {
    if (!popup) return false;
    popup = false;
    draw();
    return true;
  }

  shade.addEventListener('click', () => {
    if (dismiss()) toggle.focus({ preventScroll: true });
  });
  document.addEventListener('focusin', event => {
    if (popup && event.target !== toggle && !pane.contains(event.target)) dismiss();
  });

  function finish(commit) {
    if (!drag) return;
    const finished = drag;
    drag = undefined;
    delete reader.dataset.tocResizing;
    if (commit) {
      // A collapsed gesture preserves the settled width from before it began.
      if (visible && finished.moved) preferredWidth = finished.width;
      if (visible !== finished.visible) remember(visible);
    } else {
      visible = finished.visible;
    }
    if (reader.hasPointerCapture(finished.pointerId)) reader.releasePointerCapture(finished.pointerId);
    draw();
    focusAfterCollapse();
  }

  function move(event) {
    if (event.pointerId !== drag?.pointerId) return;
    // The media-query change notification may follow the final pointer event.
    if (narrow.matches) {
      finish(false);
      return;
    }
    drag.moved ||= event.clientX !== drag.startX;
    const width = event.clientX - reader.getBoundingClientRect().left - drag.offset;
    // Hysteresis prevents flicker around the snap point.
    if (visible && width <= collapseWidth) visible = false;
    else if (!visible && width >= minimumWidth) visible = true;
    drag.width = clampWidth(width);
    draw();
  }

  separator.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag || !visible || narrow.matches) return;
    event.preventDefault();
    separator.focus({ preventScroll: true });
    const width = clampWidth(preferredWidth);
    drag = { pointerId: event.pointerId, width, visible, startX: event.clientX, moved: false,
      offset: event.clientX - reader.getBoundingClientRect().left - width };
    // The reader stays present when the separator is hidden on collapse.
    reader.setPointerCapture(event.pointerId);
    reader.dataset.tocResizing = 'true';
  });
  reader.addEventListener('pointermove', move);
  reader.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.pointerId) return;
    move(event);
    finish(true);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    reader.addEventListener(type, event => {
      if (event.pointerId === drag?.pointerId) finish(false);
    });
  }
  window.addEventListener('blur', () => finish(false));
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || (!drag && !popup)) return;
    event.preventDefault();
    finish(false);
    if (dismiss()) toggle.focus({ preventScroll: true });
  });

  separator.addEventListener('keydown', event => {
    if (drag || !visible || narrow.matches) return;
    const step = event.shiftKey ? 40 : 16;
    let width = clampWidth(preferredWidth);
    if (event.key === 'ArrowLeft') width -= step;
    else if (event.key === 'ArrowRight') width += step;
    else if (event.key === 'Home' || event.key === 'Enter') width = 0;
    else if (event.key === 'End') width = maximumWidth();
    else return;
    event.preventDefault();
    // The keyboard can cross the minimum in one step, without a drag gesture.
    if (width < minimumWidth) visible = false;
    else preferredWidth = clampWidth(width);
    draw();
    if (!visible) remember(false);
    focusAfterCollapse();
  });

  toggle.addEventListener('click', event => {
    finish(false);
    if (narrow.matches) {
      popup = !popup;
      draw();
      if (popup) {
        navigation.sync(true);
        if (event.detail === 0) {
          const current = pane.querySelector('[aria-current]') || pane.querySelector('.toc-row:not([hidden]) a')
            || pane.querySelector('input:not([hidden])') || pane;
          current.focus({ preventScroll: true });
        }
      }
      return;
    }
    const anchor = main.scrollTop && navigation.topBlock();
    visible = !visible;
    draw();
    if (anchor) main.scrollBy({ top: anchor.node.getBoundingClientRect().top - anchor.top, behavior: 'instant' });
    navigation.sync(true);
    remember(visible);
  });
  narrow.addEventListener('change', () => {
    finish(false);
    popup = false;
    if (pane.contains(document.activeElement) || document.activeElement === separator) {
      toggle.focus({ preventScroll: true });
    }
    draw();
    navigation.sync(true);
  });
  window.addEventListener('resize', () => refresh());

  return {
    dismiss, refresh,
    preference() { return preference ?? (preferredWidth !== defaultWidth ? true : undefined); },
    setPreference(value) {
      preference = value;
      refresh();
    },
    reset() {
      finish(false);
      popup = false;
      preferredWidth = defaultWidth;
      visible = false;
      draw();
    },
    cancel() { finish(false); dismiss(); }
  };
}
