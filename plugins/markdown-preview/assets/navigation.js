'use strict';

window.createReaderNavigation = function createReaderNavigation({ main, content, source, toc, pane, reading, code, disclosures, outline, headers }) {
  const headings = 'h1,h2,h3,h4,h5,h6';
  const blocks = ':is(' + headings + ',p,li,pre,tr,summary,.mermaid)[data-source-line]';
  let sections = [], visible = [];
  let active, destination, highlightTimer, returnTo, frame;
  // Both views are in document order. Scrolling a long document only needs
  // a few geometry reads, even when it has hundreds of sections.
  function lastBefore(items, test) {
    let start = 0, end = items.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (test(items[mid])) start = mid + 1;
      else end = mid;
    }
    return start - 1;
  }

  // Several end-of-document headings may share the same clamped scroll
  // position. Keep an explicit destination until the reader actually moves.
  function pin(section) {
    destination = section && { section, scroll: main.scrollTop };
  }

  function pinned() {
    if (!destination) return;
    const { section, scroll } = destination;
    const node = content.hidden ? section.line : section.node;
    if (scroll === main.scrollTop && node.checkVisibility()) return section;
    destination = null;
  }

  function sync(force = false) {
    let next = pinned()?.link;
    if (!next) {
      const entries = content.hidden ? sections : visible;
      const top = main.getBoundingClientRect().top + 36;
      const atEnd = main.scrollTop > 0 && main.scrollTop + main.clientHeight >= main.scrollHeight - 1;
      const index = atEnd ? entries.length - 1 : lastBefore(entries, item =>
        (content.hidden ? item.line : item.node).getBoundingClientRect().top <= top);
      next = entries[Math.max(index, 0)]?.link;
    }
    next = outline.visibleLink(next);
    if (next !== active) {
      active?.removeAttribute('aria-current');
      active = next;
      active?.setAttribute('aria-current', 'location');
    } else if (!force) return;
    // Do not fight someone browsing the outline independently.
    if (!active || !pane.clientHeight) return;
    if (!force && (pane.matches(':hover') || pane.querySelector(':focus-visible'))) return;
    const row = active.getBoundingClientRect(), bounds = pane.getBoundingClientRect();
    const top = bounds.top + pane.querySelector('.toc-tools').offsetHeight;
    if (row.top < top + 6) pane.scrollTop += row.top - top - 8;
    else if (row.bottom > bounds.bottom - 6) pane.scrollTop += row.bottom - bounds.bottom + 8;
  }

  function schedule() {
    frame ??= requestAnimationFrame(() => {
      frame = null;
      sync();
    });
  }

  function refreshVisible() {
    visible = sections.filter(item => !item.node.closest('details:not([open])'));
    schedule();
  }

  function replace() {
    returnTo = destination = active = null;
    const links = toc.querySelectorAll('a');
    // Only pair headings that have a destination in the outline.
    const targets = content.querySelectorAll(':is(' + headings + ')[id]:not([id=""])');
    sections = Array.from(targets, (node, index) => ({
      node, link: links[index], line: source.children[Number(node.dataset.sourceLine) - 1]
    })).filter(item => item.link && item.line);
    refreshVisible();
  }

  function arrive(node) {
    const section = sections.find(item => item.node === node);
    pin(section);
    clearTimeout(highlightTimer);
    content.querySelector('[data-reader-target]')?.removeAttribute('data-reader-target');
    if (section) {
      node.setAttribute('data-reader-target', '');
      highlightTimer = setTimeout(() => node.removeAttribute('data-reader-target'), 1100);
    }
    sync();
  }

  // Highlighting can split one source line across many spans. Index only
  // real line starts, then measure the few needed by the binary search.
  const starts = new WeakMap();
  function codeLayout(pre) {
    const style = getComputedStyle(pre);
    const padding = parseFloat(style.paddingTop), height = parseFloat(style.lineHeight);
    if (!pre.parentElement.hasAttribute('data-wrapped')) {
      return {
        lineAt: y => Math.floor((y - padding) / height),
        topAt: line => padding + line * height
      };
    }
    if (!starts.has(pre)) {
      const points = [];
      const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
      let start = true;
      for (let text; text = walker.nextNode();) {
        for (let i = 0; i < text.length;) {
          if (start) points.push({ text, index: i });
          const end = text.data.indexOf('\n', i);
          start = end !== -1;
          if (!start) break;
          i = end + 1;
        }
      }
      starts.set(pre, points);
    }
    const points = starts.get(pre);
    const range = document.createRange();
    function yOf(point) {
      range.setStart(point.text, point.index);
      range.collapse(true);
      return range.getBoundingClientRect().top;
    }
    const origin = yOf(points[0]) - padding;
    return {
      lineAt: y => lastBefore(points, point => yOf(point) - origin <= y),
      topAt: line => points[line] ? yOf(points[line]) - origin : Infinity
    };
  }

  function topBlock(trackCode = false) {
    const inSource = content.hidden;
    const target = !inSource && pinned()?.node;
    if (target) {
      return { node: target, top: target.getBoundingClientRect().top, line: Number(target.dataset.sourceLine) };
    }
    const items = inSource ? source.children : Array.from(content.querySelectorAll(blocks))
      .filter(node => !node.matches('thead.pinned > tr') && node.checkVisibility());
    if (!items.length) return;
    const top = main.getBoundingClientRect().top;
    let index = Math.max(0, lastBefore(items, node => node.getBoundingClientRect().top <= top + 21));
    if (items[index].getBoundingClientRect().bottom <= top && index + 1 < items.length) index++;
    let node = items[index];
    const height = node.matches('tbody > tr') && headers.pinnedHeight(node.closest('table'));
    if (height) {
      // A row hidden under the header can change height on a narrower
      // screen. Anchor the first unobscured row, unless a tall cell itself
      // occupies most of the reading area.
      const edge = top + height;
      while (node.nextElementSibling && node.getBoundingClientRect().top < edge - 1
          && node.nextElementSibling.getBoundingClientRect().top < top + main.clientHeight / 2) {
        node = node.nextElementSibling;
      }
    }
    const y = node.getBoundingClientRect().top;
    const mark = { node, top: y, line: inSource ? index + 1 : Number(node.dataset.sourceLine) };
    if (node.matches('pre') && y < top) {
      const layout = codeLayout(node);
      const offset = layout.lineAt(top - y);
      if (offset >= 0) {
        mark.line += offset + (node.dataset.role === 'codeBlock' ? 1 : 0);
        if (trackCode) mark.codeLine = { offset, top: y + layout.topAt(offset) };
      }
    }
    return mark;
  }

  // 查看源码期间窗口宽度可能变化。回到正文时，按代码行恢复折行后的阅读位置。
  function afterLayout(mark) {
    if (!mark?.codeLine) return mark;
    const { node, codeLine: { offset, top } } = mark;
    const layout = codeLayout(node);
    const start = layout.topAt(offset);
    if (!Number.isFinite(start)) return mark;
    const end = Math.min(node.clientHeight, layout.topAt(offset + 1));
    return { node, top: Math.max(top - start, main.getBoundingClientRect().top - end + 1) };
  }

  function blockForLine(line, expand = false) {
    const nodes = content.querySelectorAll(blocks);
    const index = lastBefore(nodes, node => Number(node.dataset.sourceLine) <= line);
    const node = nodes[index];
    if (!node) return;
    if (expand) disclosures.reveal(node);
    const closed = disclosures.firstClosed(node);
    const top = main.getBoundingClientRect().top + 20;
    if (closed) return { node: closed.firstElementChild, top };
    if (node.matches('thead > tr')) return { node: node.closest('table'), top };
    if (node.matches('tbody > tr')) {
      const height = headers.pinnedHeight(node.closest('table'));
      if (height) return { node, top: main.getBoundingClientRect().top + height + 4 };
    }
    if (node.matches('pre')) {
      const offset = line - Number(node.dataset.sourceLine) - (node.dataset.role === 'codeBlock' ? 1 : 0);
      const distance = codeLayout(node).topAt(offset);
      if (offset >= 0 && distance < node.clientHeight) return { node, top: top - distance };
    }
    return { node, top };
  }

  function changeView(view, follow, layout) {
    const showSource = view === 'source';
    const scroll = main.scrollTop;
    const selected = pinned();
    const mark = follow && topBlock(true);
    destination = null;
    source.querySelector('.source-target')?.classList.remove('source-target');
    layout();
    if (!showSource) code.layout();
    schedule();
    if (!follow) {
      returnTo = null;
      return;
    }
    if (showSource) {
      const line = source.children[mark?.line - 1];
      line?.classList.add('source-target');
      const position = line && (scroll || selected) ? { node: line, top: main.getBoundingClientRect().top + 20 } : null;
      const realign = reading.restore(scroll, position);
      pin(selected);
      returnTo = { mark, scroll, sourceScroll: main.scrollTop };
      return realign;
    }
    // A glance at the source should be reversible even if its shorter content
    // forced a scroll clamp. A deliberate move in source follows the new line.
    const previous = returnTo;
    returnTo = null;
    const unchanged = previous?.sourceScroll === scroll;
    let position;
    if (unchanged && previous.mark?.node.isConnected) position = afterLayout(previous.mark);
    else if (scroll && mark) position = blockForLine(mark.line);
    const realign = reading.restore(unchanged ? previous.scroll : scroll, position);
    if (position) pin(sections.find(item => item.node === position.node));
    return realign;
  }

  main.addEventListener('scroll', schedule);
  content.addEventListener('toggle', refreshVisible, true);
  const resize = new ResizeObserver(schedule);
  for (const element of [main, content, source]) resize.observe(element);

  return { replace, arrive, changeView, topBlock, blockForLine, sync, refreshVisible };
};
