import { LIMITS } from '../shared/eq.js';

/**
 * Joins two edits that crossed on the way: what changed from `base` to `mine` is applied to `theirs`.
 * All are { eq, preset }. A band that one side removed stays removed. `dropped` has the new bands without a free slot.
 */
export function merge(base, mine, theirs) {
  const pick = (from, to, other) => (to === from ? other : to);
  const byId = (bands, id) => bands.find((b) => b.id === id);
  const kept = theirs.eq.bands
    .filter((band) => byId(mine.eq.bands, band.id) || !byId(base.eq.bands, band.id))
    .map((band) => {
      const [from, to] = [byId(base.eq.bands, band.id), byId(mine.eq.bands, band.id)];
      return from && to ? Object.fromEntries(Object.keys(band).map((key) => [key, pick(from[key], to[key], band[key])])) : band;
    });
  const added = mine.eq.bands.filter((band) => !byId(base.eq.bands, band.id) && !byId(kept, band.id));
  const free = LIMITS.bands - kept.length;
  return {
    dropped: added.slice(free),
    eq: {
      preamp: pick(base.eq.preamp, mine.eq.preamp, theirs.eq.preamp),
      bypass: pick(base.eq.bypass, mine.eq.bypass, theirs.eq.bypass),
      bands: [...kept, ...added.slice(0, free)],
    },
    preset: pick(base.preset, mine.preset, theirs.preset),
  };
}
