import fs from 'node:fs';
import path from 'node:path';
import { sinkUnit, unitName } from './conf.js';
import { writeIfChanged } from './files.js';
import { run } from './run.js';

/** Runs sinks as instances of a systemd user template, so they outlive the app and return at login. */
export class SystemdLauncher {
  constructor({ env, configHome, pipewire }) {
    this.env = env;
    this.unitFile = path.join(configHome, 'systemd/user/ezq-sink@.service');
    this.pipewire = pipewire;
  }

  #systemctl(...args) { return run('systemctl', ['--user', ...args], this.env); }

  async prepare(confDir) {
    if (!writeIfChanged(this.unitFile, sinkUnit(this.pipewire, confDir))) return;
    try {
      await this.#systemctl('daemon-reload');
    } catch (error) {
      fs.rmSync(this.unitFile); // so the next start writes and loads it again
      throw error;
    }
  }

  async start(id) {
    await this.#clearFailure(id);
    await this.#systemctl('enable', '--now', unitName(id));
  }

  async stop(id) {
    await this.#systemctl('disable', '--now', unitName(id));
    await this.#clearFailure(id);
  }

  async restart(id) {
    await this.#clearFailure(id);
    await this.#systemctl('restart', unitName(id));
  }

  /** Why the sink has no node, as a message for the user. */
  async problem(id) {
    const state = (await this.#systemctl('show', '--property=ActiveState', '--value', unitName(id))).trim();
    const cause = state === 'failed' ? 'The sink failed to start several times.' : 'The sink is not running.';
    return `${cause} Turn it off and on again. Details: journalctl --user -u ${unitName(id)}`;
  }

  // The start limit would block a manual retry. This fails when nothing has failed, which is fine.
  #clearFailure(id) { return this.#systemctl('reset-failed', unitName(id)).catch(() => {}); }
}
