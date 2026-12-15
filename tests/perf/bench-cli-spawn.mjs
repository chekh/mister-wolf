#!/usr/bin/env node
// NFR-02 measurement: warm CLI spawns are discarded, then N timed spawns report
// wall-clock samples (process.hrtime.bigint around spawn, including Node start).
// Usage: node tests/perf/bench-cli-spawn.mjs --cli <cli.js> --cwd <project> --cmd "search tool-037" --warmup 2 --runs 7

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    out[key.slice(2)] = value;
    i++;
  }
  return out;
}

function splitCommand(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current !== '') {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) throw new Error('Unterminated quote in --cmd');
  if (current !== '') tokens.push(current);
  return tokens;
}

function positiveInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid --${name} value: ${value}`);
  return n;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function p90(sorted) {
  const rank = Math.max(1, Math.ceil(0.9 * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}

const args = parseArgs(process.argv.slice(2));
if (!args.cli || !args.cwd || !args.cmd) {
  console.error(
    'Usage: node tests/perf/bench-cli-spawn.mjs --cli <cli.js> --cwd <dir> --cmd "<command>" [--warmup 2] [--runs 7]'
  );
  process.exit(1);
}

const cli = resolve(process.cwd(), args.cli);
const cwd = resolve(process.cwd(), args.cwd);
const warmup = args.warmup === undefined ? 2 : positiveInt(args.warmup, 'warmup');
const runs = args.runs === undefined ? 7 : positiveInt(args.runs, 'runs');
if (!existsSync(cli)) {
  console.error(`CLI not found: ${cli}`);
  process.exit(1);
}
if (runs < 1) {
  console.error('--runs must be at least 1');
  process.exit(1);
}

let cmdArgs;
try {
  cmdArgs = splitCommand(args.cmd);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
if (cmdArgs.length === 0) {
  console.error('--cmd must not be empty');
  process.exit(1);
}

const { npm_command: _npxGuard, ...baseEnv } = process.env;

function timedRun() {
  const start = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [cli, ...cmdArgs], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: baseEnv,
  });
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  if (result.error) throw new Error(`CLI failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `CLI exited with ${result.status}: ${(result.stderr || result.stdout || '').trim()}`
    );
  }
  return elapsedMs;
}

try {
  for (let i = 0; i < warmup; i++) timedRun();
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(timedRun());
  const sorted = [...samples].sort((a, b) => a - b);
  const output = {
    cli,
    cwd,
    cmd: args.cmd,
    warmup,
    runs,
    samples: samples.map(round3),
    median_ms: round3(median(sorted)),
    p90_ms: round3(p90(sorted)),
    min_ms: round3(sorted[0]),
    max_ms: round3(sorted[sorted.length - 1]),
  };
  console.log(JSON.stringify(output, null, 2));
} catch (error) {
  console.error(`bench failed: ${error.message}`);
  process.exit(1);
}
