'use strict';

window.createTableHeaders = function createTableHeaders(main, content) {
  // A table is its own horizontal scroll container, so position: sticky
  // inside it cannot track the page. Move the original row group vertically
  // only. Column widths, links and horizontal scrolling then stay native.
  const visible = new Set();
  let frame;

  function update() {
    frame = null;
    const pane = main.getBoundingClientRect();
    const offsets = [];
    for (const table of visible) {
      const head = table.tHead;
      const height = head.offsetHeight;
      const distance = pane.top - table.getBoundingClientRect().top - table.clientTop;
      const limit = table.clientHeight - height;
      const y = height > pane.height / 3 ? 0 : Math.max(0, Math.min(distance, limit));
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
    const table = event.currentTarget;
    table.toggleAttribute('data-shifted', table.scrollLeft > 0);
  }

  function fitColumns(table) {
    const cells = [...table.tHead.rows[0].cells];
    for (const cell of cells) cell.style.minWidth = '';
    const width = table.clientWidth;
    const first = cells[0].getBoundingClientRect().width;
    const freeze = first > 0 && first <= width * .3 && table.scrollWidth > width;
    table.toggleAttribute('data-frozen', freeze);
    table.style.scrollPaddingInlineStart = freeze ? first + 'px' : '';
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
  }

  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target.matches('table')) fitColumns(target);
    }
    schedule();
  });
  main.addEventListener('scroll', schedule);

  return function replace() {
    intersection.disconnect();
    resize.disconnect();
    visible.clear();
    for (const table of content.querySelectorAll('table')) {
      if (!table.tHead?.rows[0]?.cells.length) continue;
      if (table.rows.length >= 7) intersection.observe(table);
      resize.observe(table.tHead);
      if (table.tHead.rows[0].cells.length < 2 || table.querySelector('[colspan],[rowspan]')) continue;
      table.addEventListener('scroll', markShift);
      resize.observe(table);
    }
    if (content.querySelector('thead')) {
      resize.observe(main);
      resize.observe(content);
    }
  };
};
