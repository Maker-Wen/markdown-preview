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

  return { capture, resolve };
};
