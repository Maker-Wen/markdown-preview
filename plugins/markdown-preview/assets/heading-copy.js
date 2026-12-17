'use strict';

window.createHeadingCopy = function createHeadingCopy(content, feedback, dialog) {
  const field = dialog.querySelector('input');
  let timer, pending;

  function reset() {
    pending = null;
    clearTimeout(timer);
    feedback.textContent = '';
    dialog.close();
  }

  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });

  content.addEventListener('click', async event => {
    const button = event.target.closest('button.copy-heading');
    if (!button) return;
    const heading = button.parentElement;
    // The local browser URL is a temporary capability. The same-document
    // Markdown fragment can be pasted into the file without sharing it.
    const title = heading.textContent.trim() || heading.querySelector('img')?.alt || heading.id;
    const label = title.replace(/\s+/g, ' ').replace(/[\\[\]*_~\x60<>&$|]/g, '\\$&');
    const hash = encodeURIComponent(heading.id).replaceAll('(', '%28').replaceAll(')', '%29');
    const link = '[' + label + '](#' + hash + ')';
    reset();
    pending = button;
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      if (pending !== button || !button.checkVisibility()) return;
      field.value = link;
      dialog.showModal();
      field.select();
      try {
        if (!document.execCommand('copy')) return;
      } catch {
        // Leave the actual link selected for manual copy in restricted hosts.
        return;
      }
      dialog.close();
    }
    if (pending !== button || !button.checkVisibility()) return;
    feedback.textContent = '已复制标题链接';
    timer = setTimeout(reset, 1650);
  });

  return reset;
};
