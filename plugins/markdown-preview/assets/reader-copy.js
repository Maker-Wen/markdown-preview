'use strict';

window.createReaderCopy = function createReaderCopy({ content, copyAll, feedback, dialog, markdown }) {
  const field = dialog.querySelector('textarea');
  let timer, pending;

  function reset() {
    pending = null;
    clearTimeout(timer);
    feedback.textContent = '';
    dialog.close();
    field.value = '';
  }

  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('copy', event => {
    // textarea 会把 CRLF 变成 LF。手动全选复制时也交付原始换行。
    if (!pending || !event.clipboardData || field.selectionStart || field.selectionEnd !== field.value.length) return;
    event.clipboardData.setData('text/plain', pending.text);
    event.preventDefault();
  });

  copyAll.addEventListener('click', () => copy(copyAll, markdown(), '全文'));
  content.addEventListener('click', event => {
    const button = event.target.closest('button.copy-heading');
    if (!button) return;
    const heading = button.parentElement;
    // The local browser URL is a temporary capability. The same-document
    // Markdown fragment can be pasted into the file without sharing it.
    const title = heading.textContent.trim() || heading.querySelector('img')?.alt || heading.id;
    const label = title.replace(/\s+/g, ' ').replace(/[\\[\]*_~\x60<>&$|]/g, '\\$&');
    const hash = encodeURIComponent(heading.id).replaceAll('(', '%28').replaceAll(')', '%29');
    const link = '[' + label + '](#' + hash + ')';
    copy(button, link, '标题链接');
  });

  async function copy(button, text, label) {
    reset();
    const request = { text };
    pending = request;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (pending !== request || !button.checkVisibility()) return;
      dialog.setAttribute('aria-label', '复制' + label);
      dialog.querySelector('label span').textContent = '已选中' + label + '，请手动复制';
      field.rows = button === copyAll ? 8 : 2;
      field.value = text;
      dialog.showModal();
      field.select();
      try {
        if (!document.execCommand('copy')) return;
      } catch {
        // 不能自动写入时保留选区，供手动复制。
        return;
      }
      dialog.close();
    }
    if (pending !== request || !button.checkVisibility()) return;
    feedback.textContent = '已复制' + label;
    timer = setTimeout(reset, 1650);
  }

  return reset;
};
