'use strict';

window.createReadingHistory = function createReadingHistory({ main, content, source, navigation }) {
  const storageKey = 'markdown-preview:positions';
  let key, lastTop, timer, handoff;

  // A small lookup hint for moved source lines. Do not store the text,
  // heading, file path, or either of the session's temporary identifiers.
  function fingerprint(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return hash >>> 0;
  }

  function entries() {
    const raw = localStorage.getItem(storageKey);
    let list;
    try { list = JSON.parse(raw); } catch { return []; }
    return Array.isArray(list) ? list.filter(item => item && typeof item.key === 'string') : [];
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

  function flush() {
    clearTimeout(timer);
    if (!key || lastTop === main.scrollTop) return;
    lastTop = main.scrollTop;
    try {
      const list = entries().filter(item => item.key !== key);
      if (lastTop > 1) list.unshift({ key, ...capture() });
      localStorage.setItem(storageKey, JSON.stringify(list.slice(0, 50)));
    } catch {
      // The host can disable storage or run out of space.
      key = null;
    }
  }

  function close() {
    flush();
    key = null;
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
    // Existing bookmarks and edits within the block still use the source line.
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

  function open(output, initialPosition) {
    lastTop = 0;
    key = /^[a-f0-9]{64}$/.test(output.documentKey) ? output.documentKey : 'uri-' + fingerprint(output.resourceUri);
    handoff = Boolean(initialPosition);
    if (handoff) {
      lastTop = -1;
      return resolve(initialPosition, true);
    }
    let saved;
    try {
      saved = entries().find(item => item.key === key);
    } catch {
      key = null;
    }
    if (!saved || !Number.isFinite(saved.ratio) || saved.ratio <= 0 || saved.ratio > 1) return;
    lastTop = -1;
    return resolve(saved);
  }

  function resolve(saved, reveal = false) {
    if (Number.isInteger(saved.line) && Number.isFinite(saved.offset) && Number.isFinite(saved.fraction)) {
      const line = locate(saved);
      const block = line && (source.hidden ? navigation.blockForLine(line, reveal) : { node: source.children[line - 1] });
      if (block) {
        // A closed disclosure should retain its authored default on reopen.
        if (source.hidden && Number(block.node.dataset.sourceLine) !== line) return block;
        // A pinned heading near the end of a tall window may otherwise
        // land below the viewport when reopened in a shorter one.
        const gap = -saved.offset > main.clientHeight - 48 ? 20 : Math.max(0, -saved.offset);
        return { node: block.node, top: main.getBoundingClientRect().top + gap,
          fraction: Math.max(0, Math.min(1, saved.fraction)) };
      }
    }
    return { ratio: saved.ratio };
  }

  main.addEventListener('scroll', () => {
    if (!key) return;
    clearTimeout(timer);
    if (main.scrollTop <= 1) flush();
    else timer = setTimeout(flush, 280);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flush();
  });

  // An inactive tab that only restored a bookmark must not write it over
  // a newer position from a different tab when it eventually closes.
  function restored() {
    if (handoff) {
      handoff = false;
      flush();
    } else lastTop = main.scrollTop;
  }

  return { open, close, flush, capture, resolve, restored };
};
