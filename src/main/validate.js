import { sanitizeEq } from '../shared/eq.js';
import { BUILTIN_PRESETS } from '../shared/presets.js';

export const COLORS = ['#4f8ef7', '#f2994a', '#4fc38a', '#c678dd', '#e06c75', '#e5c07b', '#56b6c2', '#9aa5b1'];

export const isBuiltin = (name) => BUILTIN_PRESETS.some((p) => p.name.toLowerCase() === name.toLowerCase());

export const isId = (id) => typeof id === 'string' && /^[a-z0-9]{8}$/.test(id);

export function cleanName(name, what = 'name') {
  if (typeof name !== 'string') throw new Error(`Enter a ${what}.`);
  const clean = name.toWellFormed().replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  if (!clean) throw new Error(`Enter a ${what}.`);
  if (clean.length > 64) throw new Error(`The ${what} can have at most 64 characters.`);
  return clean;
}

export function cleanColor(color) {
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('The color is not valid.');
  return color.toLowerCase();
}

export function cleanTarget(target) {
  if (typeof target !== 'string' || !target || target.length > 512 || /\p{Cc}/u.test(target)) {
    throw new Error('Choose an output.');
  }
  return target;
}

const text = (value, max) => (typeof value === 'string' && value.length <= max ? value : null);

/** A stored sink with every field checked, or null when it cannot be used. */
export function cleanSink(raw) {
  try {
    if (!isId(raw.id)) return null;
    const target = cleanTarget(raw.target);
    return {
      id: raw.id,
      name: cleanName(raw.name),
      color: /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : COLORS[0],
      target,
      targetLabel: text(raw.targetLabel, 512) || target,
      enabled: raw.enabled === true,
      preset: text(raw.preset, 64),
      eq: sanitizeEq(raw.eq),
    };
  } catch {
    return null;
  }
}

export function cleanPreset(raw) {
  try {
    return { name: cleanName(raw.name), builtin: false, eq: sanitizeEq(raw.eq) };
  } catch {
    return null;
  }
}
