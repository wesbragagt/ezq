import fs from 'node:fs';
import path from 'node:path';

/** Replaces a file in one step, so a crash leaves the old or the new content and never a part. */
export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** Returns true when the file had to change. */
export function writeIfChanged(file, data) {
  const next = Buffer.from(data);
  try {
    if (fs.readFileSync(file).equals(next)) return false;
  } catch { /* missing */ }
  writeAtomic(file, next);
  return true;
}
