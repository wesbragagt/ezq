import { execFile } from 'node:child_process';

/** Runs a program with an argument array and resolves to its stdout. Never goes through a shell. */
export function run(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, timeout: 15000, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  });
}
