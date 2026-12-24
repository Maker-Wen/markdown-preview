'use strict';

window.createTableHeaders = function createTableHeaders(main, content) {
  // 横向滚动交给外层，表头仅跟随阅读区上下移动，保留原始单元格和链接。
  const visible = new Set();
  const columnsByViewport = new WeakMap();
  let frame;

  // 定位到数据行时也使用相同的吸顶条件，提前留出表头所在的位置。
  function pinnedHeight(table) {
    if (table.rows.length < 7 || !table.tHead) return 0;
    const height = table.tHead.offsetHeight;
    return height <= main.clientHeight / 3 ? height : 0;
  }

  function update() {
    frame = null;
    const pane = main.getBoundingClientRect();
    const offsets = [];
    for (const table of visible) {
      const head = table.tHead;
      const height = pinnedHeight(table);
      const distance = pane.top - table.getBoundingClientRect().top;
      const limit = table.clientHeight - height;
      const y = height ? Math.max(0, Math.min(distance, limit)) : 0;
      offsets.push([head, y]);
    }
    for (const [head, y] of offsets) {
      head.classList.toggle('pinned', y > 0);
      head.style.transform = y ? 'translateY(' + y + 'px)' : '';
    }
  }

  function schedule() {
    if (!visible.size) return;
    frame ??= requestAnimationFrame(update);
  }

  const intersection = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) visible.add(target);
      else {
        visible.delete(target);
        target.tHead.classList.remove('pinned');
        target.tHead.style.transform = '';
      }
    }
    schedule();
  }, { root: main });
  // Keep the real cells (including links) in the horizontal scroller. An
  // oversized label would leave too little space to compare other columns.
  function markShift(event) {
    const viewport = event.currentTarget;
    viewport.toggleAttribute('data-shifted', viewport.scrollLeft > 0);
  }

  function fitColumns(target) {
    const viewport = target.closest('.reader-table');
    const cells = columnsByViewport.get(viewport);
    if (!cells) return;
    const width = viewport.clientWidth;
    if (!width) return;
    // 清空列宽测量时浏览器会暂时缩小横滚范围，保留读者在最右几列的位置。
    const left = viewport.scrollLeft;
    for (const cell of cells) cell.style.minWidth = '';
    const first = cells[0].getBoundingClientRect().width;
    const freeze = first > 0 && first <= width * .3 && viewport.scrollWidth > width;
    viewport.toggleAttribute('data-frozen', freeze);
    viewport.style.scrollPaddingInlineStart = freeze ? first + 'px' : '';
    if (!freeze) return;

    // At the right edge leave whole columns next to the pinned label, not
    // the last digit of a partially obscured value. The native table shares
    // these minimum widths with the body. Never shrink an authored cell.
    const tail = [];
    let room = width - first;
    for (let i = cells.length - 1; i > 0; i--) {
      const size = cells[i].getBoundingClientRect().width;
      if (size > room) break;
      tail.push({ cell: cells[i], size });
      room -= size;
    }
    for (const { cell, size } of tail) cell.style.minWidth = (size + room / tail.length) + 'px';
    if (left) viewport.scrollLeft = left;
  }

  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target.matches('.reader-table')) fitColumns(target);
    }
    schedule();
  });
  main.addEventListener('scroll', schedule);

  function replace() {
    intersection.disconnect();
    resize.disconnect();
    visible.clear();
    for (const table of content.querySelectorAll('table')) {
      // 按表格所在位置的实际宽度排版，兼顾引用和折叠块内的窄表格。
      const wrapper = document.createElement('div');
      wrapper.className = 'reader-table';
      table.replaceWith(wrapper);
      wrapper.append(table);
      const cells = table.tHead?.rows[0]?.cells;
      if (!cells?.length) continue;
      const merged = table.querySelector('[colspan],[rowspan]');
      if (cells.length < 5 && !merged) table.classList.add('simple-table');
      if (table.rows.length >= 7) intersection.observe(table);
      resize.observe(table.tHead);
      if (cells.length < 2 || merged) continue;
      columnsByViewport.set(wrapper, cells);
      wrapper.addEventListener('scroll', markShift);
      resize.observe(wrapper);
    }
    if (content.querySelector('thead')) {
      resize.observe(main);
      resize.observe(content);
    }
  }

  return { replace, pinnedHeight, fitColumns };
};
