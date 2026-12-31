import { h } from './dom.js';
import { glyph } from './icons.js';

let close = null;
export const closeMenu = (restore) => close?.(restore);

/**
 * Popup menu. groups: [{ title?, items: [{ label, hint?, icon?, checked?, disabled?, onPick, onActive?,
 * action?: { label, run } }] }]. `at` is an element or a {x, y} point.
 */
export function openMenu({ at, label, groups, onClose, cls = '' }) {
  closeMenu(); // returns focus, so reopening keeps the real opener
  const opener = document.activeElement;
  const anchor = at instanceof Element ? at : null;
  const menu = h('div', { class: `menu ${cls}`, role: 'menu', 'aria-label': label });
  const rows = [];

  const done = (restore = true) => {
    if (!close) return;
    close = null;
    menu.remove();
    removeEventListener('pointerdown', outside, true);
    removeEventListener('resize', onResize);
    anchor?.setAttribute('aria-expanded', 'false');
    onClose?.();
    if (restore && opener?.isConnected) opener.focus();
  };
  const outside = (e) => { if (!menu.contains(e.target) && !anchor?.contains(e.target)) done(false); };
  const onResize = () => done(false);

  for (const group of groups) {
    if (group.title) menu.append(h('div', { class: 'menu-title', role: 'presentation' }, group.title));
    if (!group.items.length) menu.append(h('div', { class: 'menu-empty', role: 'presentation' }, group.empty || 'None'));
    for (const item of group.items) {
      const main = h('button', {
        type: 'button', class: 'menu-item', tabindex: '-1',
        role: item.checked === undefined ? 'menuitem' : 'menuitemradio',
        'aria-checked': item.checked === undefined ? undefined : String(item.checked),
        'aria-disabled': item.disabled ? 'true' : undefined,
        onclick: () => { if (item.disabled) return; done(); item.onPick(); },
        onfocus: () => item.onActive?.(),
        onpointermove: () => { if (document.activeElement !== main) main.focus(); },
      }, item.icon, h('span', { class: 'menu-label' }, item.label), item.hint && h('span', { class: 'menu-hint' }, item.hint));
      const action = item.action && h('button', {
        type: 'button', class: 'menu-action', tabindex: '-1', role: 'menuitem',
        'aria-label': item.action.label, title: item.action.label,
        onclick: () => { done(); item.action.run(); },
      }, glyph('trash'));
      rows.push({ main, action });
      menu.append(h('div', { class: 'menu-row', role: 'none' }, main, action));
    }
  }

  menu.addEventListener('keydown', (e) => {
    const i = rows.findIndex((r) => r.main === document.activeElement || r.action === document.activeElement);
    const go = (n) => rows[(n + rows.length) % rows.length]?.main.focus();
    const keys = {
      ArrowDown: () => go(i + 1),
      ArrowUp: () => go(i - 1),
      Home: () => go(0),
      End: () => go(rows.length - 1),
      ArrowRight: () => rows[i]?.action?.focus(),
      ArrowLeft: () => rows[i]?.main.focus(),
      Delete: () => rows[i]?.action?.click(),
      Escape: () => done(),
      Tab: () => done(),
    };
    if (!keys[e.key]) return;
    if (e.key !== 'Tab') e.preventDefault();
    e.stopPropagation();
    keys[e.key]();
  });

  document.body.append(menu);
  close = done;
  const r = anchor?.getBoundingClientRect();
  const x = r ? r.left : at.x;
  const y = r ? r.bottom + 4 : at.y;
  if (r) menu.style.minWidth = `${r.width}px`;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  const top = y + menu.offsetHeight > innerHeight - 8 ? Math.max(8, (r ? r.top - 4 : at.y) - menu.offsetHeight) : y;
  menu.style.top = `${top}px`;
  anchor?.setAttribute('aria-expanded', 'true');
  addEventListener('pointerdown', outside, true);
  addEventListener('resize', onResize);
  (rows.find((row) => row.main.getAttribute('aria-checked') === 'true') ?? rows[0])?.main.focus();
}
