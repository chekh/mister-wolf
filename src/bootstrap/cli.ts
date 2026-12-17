#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { runCli } from '../adapters/cli/cli-entry.js';

// A parent deadline also bounds synchronous scans and SQLite lock waits.
const [, entry, command, subcommand] = process.argv;
const optionalLookup =
  command === 'brief' ||
  (command === 'wiki' && ['search', 'context', 'map', 'open'].includes(subcommand)) ||
  (command === 'tool' && ['find', 'list'].includes(subcommand));
const timeout = Number(process.env.WOLF_LOOKUP_TIMEOUT_MS);
if (optionalLookup && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647) {
  const env = { ...process.env };
  delete env.WOLF_LOOKUP_TIMEOUT_MS;
  const child = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
    env,
    stdio: 'inherit',
    timeout,
    killSignal: 'SIGKILL',
  });
  if (child.error || child.signal) {
    console.error('UNKNOWN: optional project lookup failed or timed out. Discard partial output.');
    process.exitCode = (child.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' ? 124 : 1;
  } else {
    process.exitCode = child.status ?? 1;
  }
} else {
  void runCli(process.argv);
}
