'use strict';

window.createImageViewer = function createImageViewer(content, dialog, onOpen) {
  const stage = dialog.querySelector('.image-stage');
  const image = stage.querySelector('img');
  const caption = dialog.querySelector('.image-caption span');
  const hint = dialog.querySelector('.image-caption small');
  const zoomIn = dialog.querySelector('[data-action="in"]');
  const zoomOut = dialog.querySelector('[data-action="out"]');
  const percent = dialog.querySelector('[data-action="actual"]');
  const selector = 'img[data-reader-zoom],.mermaid[data-reader-zoom]';
  let width, height, scale, drag, fit, current;

  // Keep the point under the pointer (or the center of the view) stationary.
  function zoom(value, point) {
    const before = image.getBoundingClientRect();
    const box = stage.getBoundingClientRect();
    const x = point?.clientX ?? box.left + stage.clientWidth / 2;
    const y = point?.clientY ?? box.top + stage.clientHeight / 2;
    const minimum = Math.min(1, fit);
    const next = Math.max(minimum, Math.min(8, value));
    const ratio = next / scale;
    scale = next;
    image.style.width = width * scale + 'px';
    image.style.height = height * scale + 'px';
    const after = image.getBoundingClientRect();
    stage.scrollLeft += after.left + (x - before.left) * ratio - x;
    stage.scrollTop += after.top + (y - before.top) * ratio - y;
    percent.textContent = Math.round(scale * 100) + '%';
    zoomIn.disabled = scale === 8;
    zoomOut.disabled = scale === minimum;
    const pan = stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight;
    image.classList.toggle('pannable', pan);
    hint.textContent = pan ? '拖动查看' : zoomIn.disabled ? '' : '双击放大';
  }

  function layout() {
    // Vector artwork stays crisp when enlarged. Start raster screenshots
    // at most at native resolution and leave further zoom to the reader.
    const limit = image.src.startsWith('data:image/svg+xml') ? 2 : 1;
    const available = Math.min(limit, stage.clientWidth / width);
    fit = Math.min(available, stage.clientHeight / height);
    if (!fit) return;
    // Open long screenshots at a readable width, starting at the top.
    const tall = height * available > stage.clientHeight * 1.6;
    scale = 1;
    zoom(tall ? available : fit);
    stage.scrollTo(0, 0);
  }

  function open(node) {
    if (dialog.open) return;
    const svg = node.querySelector('svg');
    if (svg) {
      const box = svg.viewBox.baseVal;
      width = box.width || svg.clientWidth;
      height = box.height || svg.clientHeight;
      // Render an isolated image. The document keeps its original SVG IDs,
      // diagram state and layout, including when the user closes the viewer.
      const copy = svg.cloneNode(true);
      copy.style.maxWidth = 'none';
      if (box.width && box.height) {
        const pad = Math.min(20, box.width * 0.02);
        width += 2 * pad;
        height += 2 * pad;
        copy.setAttribute('viewBox', [box.x - pad, box.y - pad, width, height].join(' '));
      }
      copy.setAttribute('width', width);
      copy.setAttribute('height', height);
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy));
    } else {
      width = node.naturalWidth;
      height = node.naturalHeight;
      image.src = node.currentSrc || node.src;
    }
    if (!width || !height) return;
    image.style.backgroundColor = getComputedStyle(document.body).backgroundColor;
    caption.textContent = image.alt = node.alt || (svg ? 'Mermaid 图表' : '图片');
    node.focus({ preventScroll: true });
    current = node;
    dialog.showModal();
    onOpen();
    layout();
  }

  function enable(node) {
    if (node.closest('a,button') || node.hasAttribute('data-reader-zoom')) return;
    node.setAttribute('data-reader-zoom', '');
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.setAttribute('aria-haspopup', 'dialog');
    node.setAttribute('aria-label', '放大查看' + (node.alt || (node.matches('img') ? '图片' : '图表')));
  }

  function refresh() {
    dialog.close();
    for (const node of content.querySelectorAll('img')) {
      if (node.naturalWidth) enable(node);
      else node.addEventListener('load', () => enable(node), { once: true });
    }
  }

  content.addEventListener('click', event => {
    const node = event.target.closest(selector);
    if (node && !event.target.closest('a')) open(node);
  });
  content.addEventListener('keydown', event => {
    if (!event.target.matches(selector) || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    open(event.target);
  });

  dialog.addEventListener('click', event => {
    const button = event.target.closest('button');
    switch (button?.dataset.action) {
      case 'close': dialog.close(); break;
      case 'out': zoom(scale / 1.4); break;
      case 'in': zoom(scale * 1.4); break;
      case 'actual': zoom(1); break;
      case 'fit': zoom(fit); break;
      default:
        if (event.target === stage || event.target === dialog) dialog.close();
    }
  });
  dialog.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (['+', '='].includes(event.key)) zoom(scale * 1.4);
    else if (event.key === '-') zoom(scale / 1.4);
    else if (event.key === '0') zoom(fit);
    else if (event.key === '1') zoom(1);
    else if (event.key === 'ArrowRight') stage.scrollBy(48, 0);
    else if (event.key === 'ArrowLeft') stage.scrollBy(-48, 0);
    else if (event.key === 'ArrowDown') stage.scrollBy(0, 48);
    else if (event.key === 'ArrowUp') stage.scrollBy(0, -48);
    else return;
    event.preventDefault();
  });
  image.addEventListener('dblclick', event => zoom(image.classList.contains('pannable') ? fit : Math.max(1, scale * 2), event));
  stage.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    zoom(scale * Math.exp(-event.deltaY / 250), event);
  }, { passive: false });
  image.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.pointerType === 'touch' || !image.classList.contains('pannable')) return;
    image.setPointerCapture(event.pointerId);
    drag = { x: event.clientX + stage.scrollLeft, y: event.clientY + stage.scrollTop };
  });
  image.addEventListener('pointermove', event => {
    if (drag) stage.scrollTo(drag.x - event.clientX, drag.y - event.clientY);
  });
  image.addEventListener('lostpointercapture', () => { drag = null; });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    current = null;
    image.removeAttribute('src');
    drag = null;
  });
  window.addEventListener('resize', () => {
    if (dialog.open) layout();
  });

  return { refresh, enable, dialog, image, get current() { return dialog.open ? current : null; } };
};
