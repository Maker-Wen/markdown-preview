'use strict';

window.createDocumentFind = function createDocumentFind({ nodes, reveal }) {
  const $ = id => nodes.get(id);
  const toggle = $('toggle-search'), bar = $('find-bar'), query = $('find-query');
  const counter = $('find-count'), previous = $('find-previous'), next = $('find-next');
  const main = $('main'), source = $('source');
  let sections, matches = [], index = 0;

  // 同一段的普通文字、链接和强调可以一起匹配，段落、单元格和换行之间不能拼成一个词。
  function collect(root) {
    const groups = [];
    let group;
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.data.length) return;
        if (!group) {
          group = { text: '', parts: [] };
          groups.push(group);
        }
        group.parts.push({ node, start: group.text.length });
        group.text += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node.matches(
        'button,script,style,title,desc,[hidden],.copy-feedback,.code-language,.reader-metadata > summary,'
        + '.katex-mathml,.mermaid:not(:has(svg))'
      )) return;
      const block = node.matches('br,hr,p,h1,h2,h3,h4,h5,h6,li,div,summary,details,pre,th,td,dt,dd,blockquote');
      if (block) group = null;
      for (const child of node.childNodes) visit(child);
      if (block) group = null;
    }
    visit(root);
    return groups;
  }

  function search(value) {
    const pattern = new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    sections ??= collect($('content').hidden ? source : $('content'));
    const results = [];
    for (const { text, parts } of sections) {
      let part = 0;
      for (const match of text.matchAll(pattern)) {
        while (parts[part + 1]?.start <= match.index) part++;
        const range = document.createRange();
        range.setStart(parts[part].node, match.index - parts[part].start);
        const end = match.index + match[0].length;
        while (parts[part + 1]?.start < end) part++;
        range.setEnd(parts[part].node, end - parts[part].start);
        results.push(range);
      }
    }
    return results;
  }

  function scrollTo(range) {
    const pane = main.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    if (rect.top < pane.top + pane.height / 3 || rect.bottom > pane.bottom - 12) {
      main.scrollBy({ top: rect.top - pane.top + (rect.height - pane.height) / 2, behavior: 'instant' });
    }
    const parent = range.startContainer.parentElement;
    const scroller = parent.closest('.reader-table,pre,.mermaid,.katex-display');
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return;
    if (scroller.hasAttribute('data-frozen') && parent.closest('tr > :first-child')) return;
    // 和键盘定位共用首列预留宽度，避免把命中滚到固定列下面。
    const frozen = parseFloat(getComputedStyle(scroller).scrollPaddingInlineStart) || 0;
    const bounds = scroller.getBoundingClientRect();
    const left = bounds.left + scroller.clientLeft;
    if (rect.left < left + frozen || rect.right > left + scroller.clientWidth) {
      const gap = Math.min(8, Math.max(0, scroller.clientWidth - frozen - rect.width));
      scroller.scrollLeft += rect.left - left - frozen - gap;
    }
  }

  function select(position, move) {
    const count = matches.length;
    index = count ? (position + count) % count : 0;
    counter.textContent = query.value ? (count ? index + 1 : 0) + ' / ' + count : '';
    counter.toggleAttribute('data-empty', Boolean(query.value && !count));
    previous.disabled = next.disabled = !count;
    CSS.highlights?.delete('current-match');
    if (!count) return;
    const range = matches[index];
    if (CSS.highlights) CSS.highlights.set('current-match', new Highlight(range));
    if (move) {
      reveal(range.startContainer.parentElement, () => {
        if (matches[index]) scrollTo(matches[index]);
      });
    }
  }

  function update(move = true) {
    const current = !move && matches[index];
    matches = query.value ? search(query.value) : [];
    CSS.highlights?.delete('reader-match');
    if (matches.length && CSS.highlights) {
      const all = new Highlight();
      for (const range of matches) all.add(range);
      CSS.highlights.set('reader-match', all);
    }
    // 折叠块内的图表画完可能在当前命中之前插入新文字。
    const retained = current && !current.collapsed ? matches.findIndex(hit =>
      hit.startContainer === current.startContainer && hit.startOffset === current.startOffset) : -1;
    const position = retained >= 0 ? retained : Math.min(index, matches.length - 1);
    select(move ? 0 : position, move);
  }

  function close() {
    bar.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    CSS.highlights?.delete('reader-match');
    CSS.highlights?.delete('current-match');
    sections = null;
    matches = [];
  }

  function command(action) {
    if (toggle.disabled || document.querySelector('dialog[open]')) return;
    if (action === 'open' || bar.hidden) {
      const opening = bar.hidden;
      bar.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      query.focus();
      query.select();
      if (opening) update();
    } else if (action === 'next' || action === 'previous') {
      select(index + (action === 'next' ? 1 : -1), true);
    }
  }

  function dismiss() {
    close();
    toggle.focus({ preventScroll: true });
  }

  toggle.addEventListener('click', () => bar.hidden ? command('open') : dismiss());
  $('find-close').addEventListener('click', dismiss);
  previous.addEventListener('click', () => command('previous'));
  next.addEventListener('click', () => command('next'));
  query.addEventListener('input', event => { if (!event.isComposing) update(); });
  query.addEventListener('compositionend', () => update());
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || toggle.disabled || document.querySelector('dialog[open]')) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      command('open');
    } else if (!bar.hidden && event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    } else if (event.target === query && event.key === 'Enter') {
      event.preventDefault();
      command(event.shiftKey ? 'previous' : 'next');
    }
  });

  function refresh(sameFile) {
    sections = null;
    query.placeholder = $('content').hidden ? '搜索源码' : '搜索正文';
    if (!sameFile) {
      query.value = '';
      close();
    } else if (!bar.hidden) update(false);
  }

  return { refresh, command };
};
