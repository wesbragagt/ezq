import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Actions } from '../../src/main/actions.js';
import { Engine } from '../../src/main/engine.js';
import { ActionLog } from '../../src/main/log.js';
import { flatEq } from '../../src/shared/eq.js';

/** An engine with sinks but without PipeWire: enough for EQ edits, history and the log. */
export function offlineEngine(ids = ['aaaa1111', 'bbbb2222'], notify) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezq-offline-'));
  fs.mkdirSync(path.join(dir, 'config'));
  fs.writeFileSync(path.join(dir, 'config/state.json'), JSON.stringify({
    sinks: ids.map((id, i) => ({ id, name: `Sink ${i + 1}`, color: '#112233', target: 'hw', targetLabel: 'HW', enabled: true, preset: null, eq: flatEq() })),
    presets: [],
  }));
  const engine = new Engine({ env: { PATH: '/nowhere' }, configDir: path.join(dir, 'config'), dataDir: path.join(dir, 'data'), pluginSource: '', launcher: {} });
  engine.load();
  const log = new ActionLog(path.join(dir, 'state/actions.json'));
  const actions = new Actions({ engine, log, ready: async () => {}, notify });
  return {
    dir, engine, log, actions, ids,
    async remove() {
      await engine.stop();
      log.end();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
