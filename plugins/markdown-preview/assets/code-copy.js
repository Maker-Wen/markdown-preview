'use strict';

window.createCodeCopy = function createCodeCopy(content, template) {
  const metrics = new WeakMap();
  const choices = new Map();

  // Browsers allow wrapping between the hyphens in "--format". Keep a
  // switch together whether or not Prism recognized it as a parameter.
  function groupOptions(pre) {
    if (!pre.textContent.includes('--')) return;
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    const matches = [];
    for (let node; node = walker.nextNode();) {
      if (node.data.includes('--')) matches.push(node);
    }
    for (const node of matches) {
      const parts = node.data.split(/((?<!\S)--\w[\w-]*)/);
      if (parts.length === 1) continue;
      const fragment = document.createDocumentFragment();
      for (let i = 0; i < parts.length; i++) {
        if (!parts[i]) continue;
        if (i % 2 === 0) fragment.append(parts[i]);
        else {
          const span = document.createElement('span');
          span.className = 'code-option';
          span.textContent = parts[i];
          fragment.append(span);
        }
      }
      node.replaceWith(fragment);
    }
  }

  // Measure once with the original whitespace and actual highlighted font.
  // A wrapped block's scrollWidth cannot tell us when to hide the button.
  function measure(pre) {
    const range = document.createRange();
    range.selectNodeContents(pre.querySelector('code') || pre);
    const longest = range.getBoundingClientRect().width;
    const text = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    for (let node; node = text.nextNode();) {
      const end = node.data.indexOf('\n');
      if (end < 0) continue;
      range.setEnd(node, end);
      break;
    }
    return { first: range.getBoundingClientRect().width, longest };
  }

  function layout(boxes) {
    const sizes = boxes.map(box => {
      const width = box.clientWidth;
      if (!width) return;
      const pre = box.firstElementChild;
      if (!metrics.has(box)) metrics.set(box, measure(pre));
      const { first, longest } = metrics.get(box);
      const inset = 16;
      const copySpace = 36 + 9; // Copy button with right margin and text clearance.
      const inlineActions = !pre.dataset.readerLanguage;
      // 只传递代码原本需要的宽度，左右能借多少空间由正文栏决定。
      const needed = Math.max(longest + 2 * inset, inlineActions ? first + inset + copySpace : 0);
      const overflow = longest > 0 && needed > width;
      const wrap = overflow && (choices.get(pre.dataset.sourceLine)?.wrap ?? width <= 540);
      return { needed, overflow, wrap, gutter: inlineActions && overflow && !wrap && first + inset + copySpace + 32 > width };
    });
    boxes.forEach((box, i) => {
      if (!sizes[i]) return;
      const { needed, overflow, wrap, gutter } = sizes[i];
      if (box.parentElement === content) box.style.setProperty('--code-width', Math.ceil(needed) + 'px');
      const toggle = box.querySelector('.wrap-code');
      toggle.hidden = !overflow;
      toggle.setAttribute('aria-pressed', String(wrap));
      toggle.title = wrap ? '关闭自动折行' : '开启自动折行';
      box.toggleAttribute('data-wrapped', wrap);
      box.toggleAttribute('data-gutter', gutter);
    });
  }

  const observer = new ResizeObserver(entries => layout(entries.map(entry => entry.target)));

  function remeasure() {
    const boxes = [...content.querySelectorAll('.reader-code')];
    for (const box of boxes) {
      metrics.delete(box);
      box.removeAttribute('data-wrapped');
    }
    layout(boxes);
  }
  document.fonts.addEventListener('loadingdone', remeasure);

  function showFeedback(box, feedback, message) {
    feedback.textContent = message;
    const pane = content.closest('main').getBoundingClientRect();
    const bounds = box.getBoundingClientRect();
    const height = feedback.offsetHeight;
    // Prefer the gap above the code. At the top of the pane use the space
    // below, clamping the message into view even for a screenful of code.
    const above = bounds.top - height - 4;
    const top = above >= pane.top ? above : Math.min(bounds.bottom + 4, pane.bottom - height - 8);
    feedback.style.top = (top - bounds.top) + 'px';
  }

  async function copy(code) {
    try {
      await navigator.clipboard.writeText(code.textContent);
      return true;
    } catch {
      // Some embedded readers lack clipboard access. If browser copy also
      // fails, leave the exact code selected for a manual copy.
      if (!code.checkVisibility()) return false;
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        if (!document.execCommand('copy')) return false;
      } catch {
        return false;
      }
      selection.removeAllRanges();
      return true;
    }
  }

  function decorate(pre) {
    groupOptions(pre);
    const box = document.createElement('div');
    box.className = 'reader-code';
    pre.replaceWith(box);
    box.append(pre, template.content.cloneNode(true));
    if (pre.dataset.readerLanguage) {
      const label = document.createElement('span');
      label.className = 'code-language';
      label.textContent = label.title = pre.dataset.readerLanguage;
      box.append(label);
    }
    const code = pre.querySelector('code') || pre;
    const button = box.querySelector('.copy-code');
    const toggle = box.querySelector('.wrap-code');
    const line = pre.dataset.sourceLine;
    if (choices.get(line)?.text !== code.textContent) choices.delete(line);
    toggle.addEventListener('click', () => {
      choices.set(line, { wrap: !box.hasAttribute('data-wrapped'), text: code.textContent });
      pre.scrollLeft = 0;
      layout([box]);
    });
    const feedback = box.querySelector('.copy-feedback');
    let timer;
    button.addEventListener('click', async () => {
      const copied = await copy(code);
      if (!button.checkVisibility()) return;
      button.toggleAttribute('data-copied', copied);
      showFeedback(box, feedback, copied ? '已复制' : '已选中代码，请手动复制');
      clearTimeout(timer);
      timer = setTimeout(() => {
        button.removeAttribute('data-copied');
        feedback.textContent = '';
      }, copied ? 1500 : 4000);
    });
    observer.observe(box);
    return box;
  }

  function refresh(sameFile) {
    observer.disconnect();
    if (!sameFile) choices.clear();
    // Establish the final block heights before restoring a reading position.
    layout(Array.from(content.querySelectorAll('pre'), decorate));
  }

  return { refresh, remeasure, layout: () => layout([...content.querySelectorAll('.reader-code')]) };
};
