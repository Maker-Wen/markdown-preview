'use strict';

window.createReadingLocation = function createReadingLocation({ main, content, source, navigation }) {
  // A small lookup hint for moved source lines. Do not store the text,
  // heading, file path, or either of the session's temporary identifiers.
  function fingerprint(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return hash >>> 0;
  }

  function capture({ followCodeLine = false } = {}) {
    if (main.scrollTop <= 1) return { ratio: 0 };
    const block = navigation.topBlock();
    // A separate window can use a different wrap width. Follow its logical
    // code line, but keep the precise within-block offset for local returns.
    const line = followCodeLine ? block?.line : Number(block?.node.dataset.sourceLine) || block?.line;
    const row = source.children[line - 1];
    const ratio = Math.min(1, main.scrollTop / Math.max(1, main.scrollHeight - main.clientHeight));
    if (!row) return { ratio };
    const offset = main.getBoundingClientRect().top - block.top;
    const position = {
      ratio, line, signature: fingerprint(row.textContent.trim()),
      // Store a fraction within a tall paragraph, code block or image.
      offset: Math.min(0, offset),
      fraction: Math.min(1, Math.max(0, offset) / Math.max(1, block.node.getBoundingClientRect().height))
    };
    // A fence identifies the language, not the code. Local returns keep the
    // block's identity separate from its scroll fraction and the handoff line.
    if (!followCodeLine && block.node.matches('pre')) position.codeSignature = fingerprint(block.node.textContent);
    return position;
  }

  function locate(saved) {
    if (Number.isInteger(saved.codeSignature)) {
      let closest;
      for (const block of content.querySelectorAll('pre[data-source-line]')) {
        const line = Number(block.dataset.sourceLine);
        if (closest && Math.abs(line - saved.line) >= Math.abs(closest - saved.line)) continue;
        if (fingerprint(block.textContent) === saved.codeSignature) closest = line;
      }
      if (closest) return closest;
    }
    // 代码块被编辑过时，退回到源码行定位。
    const lines = source.children;
    const matches = line => line && fingerprint(line.textContent.trim()) === saved.signature;
    if (matches(lines[saved.line - 1])) return saved.line;
    // An insertion before this passage can move it. Prefer the closest
    // occurrence in case the same short label appears more than once.
    let best;
    for (let i = 0; i < lines.length; i++) {
      const delta = Math.abs(i + 1 - saved.line);
      if ((!best || delta < Math.abs(best - saved.line)) && matches(lines[i])) best = i + 1;
    }
    return best;
  }

  function resolve(saved, reveal = false) {
    if (Number.isInteger(saved.line) && Number.isFinite(saved.offset) && Number.isFinite(saved.fraction)) {
      const line = locate(saved);
      const block = line && (content.hidden ? { node: source.children[line - 1] } : navigation.blockForLine(line, reveal));
      if (block) {
        // 已定位到折叠标题或代码块中的具体行时，不再叠加段内偏移。
        if (!content.hidden && Number(block.node.dataset.sourceLine) !== line) return block;
        // A pinned heading near the end of a tall window may otherwise
        // land below the viewport when reopened in a shorter one.
        const gap = -saved.offset > main.clientHeight - 48 ? 20 : Math.max(0, -saved.offset);
        return { node: block.node, top: main.getBoundingClientRect().top + gap,
          fraction: Math.max(0, Math.min(1, saved.fraction)) };
      }
    }
    return { ratio: saved.ratio };
  }

  // 保存前后按内容和出现次序找回普通正文。重名数量变了就保留原滚动位置，
  // 避免改名时跳到别处的同名标题。折叠块继续按自己的层级和开合状态定位。
  function trackPassage() {
    if (content.hidden || main.scrollTop <= 1) return;
    const block = navigation.topBlock();
    if (!block || block.node.closest('details')) return;
    const { node, top } = block;
    const text = node.textContent;
    const peers = () => [...content.querySelectorAll(node.localName + '[data-source-line]')]
      .filter(item => item.textContent === text && !item.closest('details'));
    const original = peers();
    const index = original.indexOf(node);
    return () => {
      const current = peers();
      if (current.length === original.length) return { node: current[index], top };
    };
  }

  // 只在同一阅读页保存横滚位置，不随「在浏览器打开」传出。
  const wideBlocks = 'table[data-source-line],pre[data-source-line]';
  const viewport = block => block.matches('table') ? block.parentElement : block;

  function captureBlocks(choice, pending) {
    const states = new Map();
    let hasState = false;
    for (const block of content.querySelectorAll(wideBlocks)) {
      const left = content.hidden ? pending?.get(block)?.left ?? 0 : viewport(block).scrollLeft;
      const wrap = choice(block);
      // 没有横滚的块也参加匹配，避免删除一段代码后，同语言的下一段继承它的状态。
      states.set(block, { left, wrap });
      if (left || wrap !== undefined) hasState = true;
    }
    if (!hasState) states.clear();
    return states;
  }

  function groupBlocks(blocks) {
    const groups = new Map();
    for (const block of blocks) {
      const key = block.localName + ':' + (block.dataset.readerLanguage || '') + ':' + block.textContent;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(block);
    }
    return groups;
  }

  function matchBlocks(previous) {
    if (!previous.size) return previous;
    const matched = new Map();
    const originals = [...previous.keys()], blocks = [...content.querySelectorAll(wideBlocks)];
    const before = groupBlocks(originals);
    const used = new Set();
    // 先配对未改的内容，包括移动的块和数量不变的重复块。
    for (const [key, group] of groupBlocks(blocks)) {
      const old = before.get(key);
      if (old?.length !== group.length) continue;
      group.forEach((block, i) => {
        matched.set(block, previous.get(old[i]));
        used.add(old[i]);
      });
    }
    // 只在块数量不变时尝试原位编辑，避免删除一段后状态落在下一段上。
    if (originals.length === blocks.length) {
      blocks.forEach((block, i) => {
        const old = originals[i];
        if (matched.has(block) || used.has(old) || block.localName !== old.localName
            || block.tHead?.textContent !== old.tHead?.textContent
            || block.dataset.readerLanguage !== old.dataset.readerLanguage) return;
        matched.set(block, previous.get(old));
      });
    }
    return matched;
  }

  function restoreHorizontal(states, fitColumns) {
    for (const [block, state] of states) {
      if (!state.left) continue;
      if (block.matches('table')) fitColumns(block);
      viewport(block).scrollLeft = state.left;
    }
    states.clear();
  }

  return { capture, resolve, trackPassage, captureBlocks, matchBlocks, restoreHorizontal };
};
