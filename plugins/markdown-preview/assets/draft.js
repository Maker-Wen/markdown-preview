'use strict';

window.createDraftActions = function createDraftActions({ content, source, button, feedback, viewer, name, draft }) {
  const { dialog } = viewer;
  const imageButton = dialog.querySelector('[data-action=add]');
  const main = content.closest('main');
  // The hover shortcut and the dialog address the same source image.
  const pending = new Map();
  let timer, hoverImage, dragging;

  function lineOf(node, offset = 0, end = false) {
    if (node === source) return offset + (end ? 0 : 1);
    const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (element.parentElement === source) {
      return Array.prototype.indexOf.call(source.children, element) + (end && !offset ? 0 : 1);
    }
    const block = element.closest('[data-source-line]');
    const line = Number(block?.dataset.sourceLine);
    if (!block?.matches('pre')) return line;
    // Count actual newlines, not wrapped rows or syntax-highlighting spans.
    const prefix = document.createRange();
    prefix.selectNodeContents(block);
    prefix.setEnd(node, offset);
    const before = prefix.toString();
    return line + (block.dataset.role === 'codeBlock' ? 1 : 0)
      + (before.match(/\n/g)?.length || 0) - (end && before.endsWith('\n') ? 1 : 0);
  }

  function title(first, last) {
    return name() + (first ? ' · 第 ' + first + (last > first ? '–' + last : '') + ' 行' : '');
  }

  function selection() {
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return;
    const range = selected.getRangeAt(0);
    if (!(source.hidden ? content : source).contains(range.commonAncestorContainer)) return;
    // Selection serializes visible text. Range preserves the original line
    // endings between source spans without introducing extra block breaks.
    const text = source.hidden ? selected.toString() : range.toString();
    if (!text.trim()) return;
    return { text, range };
  }

  function show() {
    if (dragging || dialog.open || pending.has(button)) return;
    dismiss();
    const target = selection();
    if (!target) return;
    const rect = target.range.getBoundingClientRect();
    const pane = main.getBoundingClientRect();
    if (!rect.height || rect.bottom <= pane.top || rect.top >= pane.bottom) return;
    button.hidden = false;
    const left = rect.left + (rect.width - button.offsetWidth) / 2;
    const above = rect.top - button.offsetHeight - 7;
    const below = Math.min(rect.bottom + 7, pane.bottom - button.offsetHeight - 6);
    button.style.left = Math.min(Math.max(pane.left + 6, left), pane.right - button.offsetWidth - 6) + 'px';
    button.style.top = (above >= pane.top + 6 ? above : below) + 'px';
  }

  function dismiss() {
    button.hidden = true;
    hoverImage = null;
  }

  function hover(event) {
    const image = event.target;
    if (image === button || event.pointerType !== 'mouse') return;
    if (hoverImage) dismiss();
    if (pending.has(image) || event.buttons || !button.hidden ||
        !content.contains(image) || !image.matches('img[data-reader-zoom]')) return;
    const rect = image.getBoundingClientRect();
    button.hidden = false;
    const top = Math.max(rect.top, main.getBoundingClientRect().top) + 8;
    const left = rect.right - button.offsetWidth - 8;
    // Small images keep their entire click target. The same action is in the viewer.
    if (left < rect.left + 8 || top + button.offsetHeight >= Math.min(innerHeight, rect.top + rect.height / 2)) {
      dismiss();
      return;
    }
    hoverImage = image;
    button.style.left = left + 'px';
    button.style.top = top + 'px';
  }

  function clearFeedback() {
    clearTimeout(timer);
    feedback.textContent = '';
  }

  function notify(message) {
    clearTimeout(timer);
    (dialog.open ? dialog : document.body).append(feedback);
    feedback.textContent = message;
    timer = setTimeout(() => { feedback.textContent = ''; }, 1800);
  }

  // Capability negotiation can finish after a selection or a dialog has opened.
  function sync() {
    dismiss();
    dragging = false;
    clearFeedback();
    imageButton.hidden = !draft.image || !viewer.current?.matches('img');
    imageButton.disabled = pending.has(viewer.current);
    if (draft.text) show();
  }

  function reset() {
    dismiss();
    dragging = false;
    pending.clear();
    imageButton.hidden = true;
    imageButton.disabled = false;
    clearFeedback();
  }

  async function submit(image) {
    const key = image || button;
    if (pending.has(key)) return;
    const target = !image && selection();
    if (!image && !target) return;
    const request = { fromViewer: dialog.open };
    pending.set(key, request);
    if (request.fromViewer) imageButton.disabled = true;
    clearFeedback();
    let added = false;
    try {
      if (image) {
        // Use the rendered bytes, never a filesystem path or a new fetch.
        const src = image.currentSrc || image.src;
        const header = /^data:(image\/[\w.+-]+);base64,/.exec(src);
        if (!header) throw new Error('无法读取图片');
        await draft.image(src.slice(header[0].length), header[1], title(lineOf(image)));
      } else {
        const { startContainer, startOffset, endContainer, endOffset } = target.range;
        await draft.text(target.text, title(lineOf(startContainer, startOffset), lineOf(endContainer, endOffset, true)));
      }
      added = true;
    } catch {
      // A refusal or timeout must never trigger a second message.
    }
    if (pending.get(key) !== request) return;
    pending.delete(key);
    // The same dialog may now be showing a different picture.
    if (dialog.open ? viewer.current !== image : request.fromViewer) return;
    imageButton.disabled = false;
    notify(added ? '已添加到对话草稿' : '未能添加到对话草稿');
    if (!added && target && selection()?.range === target.range) show();
  }

  if (draft.text) {
    document.addEventListener('selectionchange', show);
    document.addEventListener('pointerdown', event => {
      if (event.target === button) return;
      dismiss();
      dragging = event.button === 0 && main.contains(event.target);
    });
    document.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      show();
    });
    document.addEventListener('pointercancel', () => { dragging = false; });
  }
  document.addEventListener('keydown', event => {
    if (button.hidden) return;
    if (event.key === 'Escape') dismiss();
    if (event.key === 'Tab' && !event.shiftKey && !hoverImage && document.activeElement !== button) {
      event.preventDefault();
      button.focus({ preventScroll: true });
    }
  });
  if (draft.image) {
    document.addEventListener('pointerover', hover);
    document.addEventListener('pointerleave', () => { if (hoverImage) dismiss(); });
  }
  document.addEventListener('scroll', dismiss, true);
  window.addEventListener('resize', dismiss);
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', () => {
    const image = hoverImage;
    dismiss();
    submit(image);
  });
  imageButton.addEventListener('click', () => {
    if (!imageButton.hidden && viewer.current) submit(viewer.current);
  });
  dialog.addEventListener('close', () => { if (!dialog.open) clearFeedback(); });
  return { sync, reset, dismiss };
};
