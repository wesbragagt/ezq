const SVG_NS = 'http://www.w3.org/2000/svg';

function apply(node, props, children) {
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

export const h = (tag, props = {}, ...children) => apply(document.createElement(tag), props, children);
export const s = (tag, props = {}, ...children) => apply(document.createElementNS(SVG_NS, tag), props, children);

/** Lets a mouse wheel scroll a row that has no scrollbar. */
export const wheelScroll = (row) => row.addEventListener('wheel', (e) => { row.scrollLeft += e.deltaY || e.deltaX; }, { passive: true });

export const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
export const announce = (text) => setText(document.getElementById('announcer'), text);

/** Error bubble next to the control whose action was rejected. */
export function showError(anchor, error) {
  document.querySelector('.error-bubble')?.remove();
  const bubble = h('div', { class: 'error-bubble', role: 'alert' },
    h('span', {}, error?.message || String(error)),
    h('button', { type: 'button', 'aria-label': 'Dismiss error', onclick: () => bubble.remove() }, '\u00d7'));
  document.body.append(bubble);
  const r = anchor.getBoundingClientRect();
  bubble.style.top = `${r.bottom + 8}px`;
  bubble.style.left = `${Math.max(8, Math.min(r.left, innerWidth - bubble.offsetWidth - 8))}px`;
  setTimeout(() => bubble.remove(), 8000);
}

export const attempt = (anchor, promise) => promise.catch((e) => showError(anchor, e));
