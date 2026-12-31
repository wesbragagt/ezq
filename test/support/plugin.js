import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
export const FIRST_BAND = 6;
export const PORT = { preamp: 4, bypass: 5 };
['type', 'freq', 'gain', 'q', 'channel', 'on'].forEach((name, i) => {
  for (let band = 1; band <= 10; band++) PORT[`${name}${band}`] = FIRST_BAND + (band - 1) * 6 + i;
});

/** Compiles the plugin and its offline host into a temporary directory. */
export function build() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezq-plugin-'));
  const plugin = path.join(dir, 'ezq_eq.so');
  const host = path.join(dir, 'host');
  const cc = process.env.CC ?? 'cc';
  const flags = ['-O2', '-Wall', '-Wextra', '-Werror'];
  execFileSync(cc, [...flags, '-fPIC', '-shared', '-fvisibility=hidden', '-o', plugin, path.join(ROOT, 'native/ezq_eq.c'), '-lm']);
  execFileSync(cc, [...flags, '-o', host, path.join(ROOT, 'test/support/host.c'), '-ldl']);

  /** @param events [frame, port name, value] in time order; @param input interleaved stereo */
  const process_ = ({ rate = 48000, block = 256, inPlace = false, events = [], input }) => {
    const head = Buffer.alloc(4 + events.length * 12);
    head.writeInt32LE(events.length, 0);
    events.forEach(([frame, port, value], i) => {
      head.writeInt32LE(frame, 4 + i * 12);
      head.writeInt32LE(PORT[port], 8 + i * 12);
      head.writeFloatLE(value, 12 + i * 12);
    });
    const out = execFileSync(host, [plugin, String(rate), String(block), inPlace ? '1' : '0'], {
      input: Buffer.concat([head, Buffer.from(input.buffer, input.byteOffset, input.byteLength)]),
      maxBuffer: 1 << 30,
    });
    return new Float32Array(new Uint8Array(out).buffer);
  };
  return { plugin, run: process_, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export const stereo = (frames, sample) => {
  const data = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) data[2 * i] = data[2 * i + 1] = sample(i);
  return data;
};
