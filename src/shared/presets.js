import { sanitizeEq } from './eq.js';

const preset = (name, preamp, ...bands) => ({
  name,
  builtin: true,
  eq: sanitizeEq({
    preamp,
    bands: bands.map(([type, freq, gain, q], i) => ({ id: `b${i + 1}`, type, freq, gain, q })),
  }),
});

// Preamp keeps every peak at or below 0 dB, so a preset cannot clip. test/eq.test.js checks this.
export const BUILTIN_PRESETS = [
  preset('Flat', 0),
  preset('Bass boost', -6.5, ['lowshelf', 90, 6, 0.7], ['peak', 250, -1.5, 1]),
  preset('Small speakers', -5, ['highpass', 42, 0, 0.7], ['lowshelf', 120, 4, 0.7]),
  preset('Vocal clarity', -4, ['highpass', 80, 0, 0.7], ['peak', 300, -2.5, 1], ['peak', 3000, 3.5, 0.9]),
  preset('Warm', -3.5, ['lowshelf', 200, 3, 0.6], ['highshelf', 6000, -2.5, 0.6]),
  preset('Bright', -4.5, ['peak', 250, -1, 0.8], ['highshelf', 6000, 4, 0.7]),
  preset('Loudness', -6.5, ['lowshelf', 100, 6, 0.6], ['peak', 1000, -1, 0.5], ['highshelf', 9000, 4, 0.7]),
  preset('Podcast', -4, ['highpass', 90, 0, 0.7], ['peak', 200, -2, 1], ['peak', 2500, 3, 0.8], ['lowpass', 14000, 0, 0.7]),
  preset('Night', 0, ['lowshelf', 150, -8, 0.7], ['highshelf', 8000, -3, 0.7]),
  preset('De-harsh', 0, ['peak', 3200, -3, 1.4], ['peak', 7000, -4, 2]),
];
