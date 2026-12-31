import { s } from './dom.js';

const icon = (viewBox, d, cls = '') =>
  s('svg', { viewBox, class: `icon ${cls}`, 'aria-hidden': 'true', focusable: 'false' }, s('path', { d }));

// Each path sketches the filter's frequency response.
const SHAPES = {
  peak: 'M1 12H6C9 12 9 3 12 3S15 12 18 12H23',
  lowshelf: 'M1 4H7C11 4 12 11 16 11H23',
  highshelf: 'M1 11H8C12 11 13 4 17 4H23',
  lowpass: 'M1 6H12C17 6 19 9 22 14',
  highpass: 'M2 14C5 9 7 6 12 6H23',
  notch: 'M1 5H8C11 5 11.4 14 12 14S13 5 16 5H23',
};
export const shapeIcon = (type) => icon('0 0 24 16', SHAPES[type], 'shape');

const GLYPHS = {
  plus: 'M8 3v10M3 8h10',
  close: 'M4 4l8 8M12 4l-8 8',
  chevron: 'M4 6l4 4 4-4',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.5M9.2 7v3.5',
  undo: 'M6 3.5 3 6.5l3 3M3 6.5h6.5a3.5 3.5 0 0 1 0 7H7',
  redo: 'M10 3.5l3 3-3 3M13 6.5H6.5a3.5 3.5 0 0 0 0 7H9',
  power: 'M8 2.5v5M5 4.3a5 5 0 1 0 6 0',
  bluetooth: 'M5 5l6 6-3 2.5v-11L11 5l-6 6',
  usb: 'M8 13V3M6 5l2-2 2 2M8 10 4.5 8V6.5M8 9l3.5-2V5.5',
  hdmi: 'M2.5 5h11v3l-2 2.5h-7l-2-2.5zM5 7h6',
  analog: 'M3 10V8a5 5 0 0 1 10 0v2M3 9h2v4H3zM11 9h2v4h-2z',
  save: 'M3 3h8l2 2v8H3zM5.5 3v3.5h4V3M5.5 13V9.5h5V13',
};
export const glyph = (name) => icon('0 0 16 16', GLYPHS[name]);

/** EZQ wordmark; the Q's tail is a graph node. */
export const wordmark = () =>
  s('svg', { viewBox: '0 0 66 20', class: 'wordmark', role: 'img', 'aria-label': 'EZQ' },
    s('path', { d: 'M14 3H2v14h12M2 10h9M21 3h13L21 17h13' }),
    s('path', { d: 'M49 3a7 7 0 1 0 0 14a7 7 0 1 0 0-14M51.500 12.500 58 17' }),
    s('circle', { cx: '60', cy: '17', r: '2.600' }));
