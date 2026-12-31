export const COALESCE_MS = 700;

/** Undo/redo stack. Edits that share a key in quick succession form one step, and so does a whole drag. */
export function createHistory(limit = 100) {
  let past = [];
  let future = [];
  let lastKey = null;
  let lastTime = 0;
  return {
    /** Returns true when the edit belongs to the step before it. */
    record(before, key = null, now = Date.now()) {
      const merge = key !== null && key === lastKey && (key.startsWith('drag-') || now - lastTime < COALESCE_MS);
      lastKey = key;
      lastTime = now;
      future = [];
      if (!merge) past.push(before);
      if (past.length > limit) past.shift();
      return merge;
    },
    undo(current) {
      if (!past.length) return null;
      future.push(current);
      lastKey = null;
      return past.pop();
    },
    redo(current) {
      if (!future.length) return null;
      past.push(current);
      lastKey = null;
      return future.pop();
    },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
  };
}
