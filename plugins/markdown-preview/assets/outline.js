'use strict';

window.createOutline = function createOutline({ nodes, onChange }) {
  const $ = id => nodes.get(id);
  const pane = $('toc-pane'), toc = $('toc'), query = $('toc-query');
  const search = $('toc-search'), close = $('toc-clear'), all = $('toc-fold-all');
  let entries = new Map(), branches = [], beforeSearch = 0;

  function label(button, text) {
    button.title = text;
    button.setAttribute('aria-label', text);
  }

  function draw() {
    const term = query.value.trim().toLowerCase();
    const keep = new Set();
    for (const row of entries.values()) {
      row.hit = term && row.title.toLowerCase().includes(term);
      if (!row.hit) continue;
      for (let parent = row; parent; parent = parent.parent) keep.add(parent);
    }
    $('toc-empty').hidden = !term || keep.size > 0;
    for (const row of entries.values()) {
      const parent = row.parent;
      row.box.hidden = term ? !keep.has(row) : Boolean(parent && (parent.closed || parent.box.hidden));
      if (!row.fold) continue;
      row.fold.hidden = Boolean(term);
      row.fold.setAttribute('aria-expanded', String(!row.closed));
      label(row.fold, (row.closed ? '展开 ' : '收起 ') + row.title);
    }
    all.hidden = !query.hidden || !branches.length;
    const expand = branches.some(row => row.closed);
    all.classList.toggle('expand', expand);
    label(all, expand ? '全部展开' : '全部收起');
  }

  function filter(open) {
    if (open) beforeSearch = pane.scrollTop;
    query.hidden = close.hidden = !open;
    search.hidden = $('toc-title').hidden = open;
    query.value = '';
    draw();
    pane.scrollTop = open ? 0 : beforeSearch;
  }

  // 同级同名或祖先重名时不猜测保存前后是哪一支。
  function byTitle(rows) {
    const titles = new Map();
    for (const row of rows) titles.set(row.key, titles.has(row.key) ? null : row);
    return titles;
  }

  function replace(sameFile) {
    const previous = byTitle(sameFile ? entries.values() : []);
    entries = new Map();
    branches = [];
    const stack = [];
    for (const link of toc.querySelectorAll('a')) {
      const level = Number(link.dataset.level);
      while (stack.length && stack.at(-1).level >= level) stack.pop();
      const parent = stack.at(-1);
      const title = link.textContent.trim();
      const key = JSON.stringify([...stack.map(item => item.title), title]);
      const box = document.createElement('div');
      box.className = 'toc-row';
      box.style.setProperty('--indent', Math.max(0, stack.length * 12 - 3) + 'px');
      link.before(box);
      box.append(link);
      const row = { box, link, parent, level, title, key };
      entries.set(link, row);
      stack.push(row);
      if (!parent || parent.fold) continue;
      parent.fold = $('toc-disclosure').content.firstElementChild.cloneNode(true);
      parent.fold.addEventListener('click', () => {
        parent.closed = !parent.closed;
        draw();
        onChange();
      });
      parent.box.prepend(parent.fold);
      branches.push(parent);
    }
    const current = byTitle(entries.values());
    for (const row of entries.values()) {
      const old = previous.get(row.key);
      row.matched = old && current.get(row.key) && (!row.parent || row.parent.matched);
      row.closed = Boolean(row.fold && row.matched && old.closed);
    }
    if (!sameFile || !entries.size) {
      beforeSearch = 0;
      filter(false);
    } else draw();
    return entries.size;
  }

  all.addEventListener('click', () => {
    const collapse = !branches.some(row => row.closed);
    // 单一文档标题下保留章节列表，避免整个目录只剩下书名。
    const root = branches.length > 1 && [...entries.values()].filter(row => !row.parent).length === 1
      ? branches[0] : null;
    for (const row of branches) row.closed = collapse && row !== root;
    draw();
    onChange();
  });

  search.addEventListener('click', () => {
    filter(true);
    query.focus();
  });
  close.addEventListener('click', () => {
    filter(false);
    search.focus({ preventScroll: true });
    onChange();
  });
  query.addEventListener('input', () => {
    draw();
    pane.scrollTop = query.value ? 0 : beforeSearch;
    onChange();
  });
  pane.addEventListener('keydown', event => {
    if (event.isComposing || query.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close.click();
    } else if (event.target === query && event.key === 'Enter') {
      event.preventDefault();
      for (const row of entries.values()) {
        if (!row.hit) continue;
        row.link.click();
        break;
      }
    }
  });

  function visibleLink(link) {
    let row = entries.get(link);
    while (row?.box.hidden) row = row.parent;
    return row?.link;
  }

  return { replace, visibleLink };
};
