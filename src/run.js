// Run a check command (tests, build, lint…) once per attempt.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitTry } from './git.js';

const TAIL = 4000;
const POSIX = process.platform !== 'win32';

// Commands currently running, so a timeout or Ctrl-C can stop them together
// with whatever they started (test runners, dev servers…).
const running = new Set();

function stop(child) {
  try {
    if (POSIX) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

// Things to undo if we are interrupted (temporary worktrees).
const cleanups = new Set();
let hooked = false;

/** On Ctrl-C, take the running commands down with us instead of orphaning them. */
function hook() {
  if (hooked) return;
  hooked = true;
  const bail = (code) => () => {
    for (const child of running) stop(child);
    for (const undo of cleanups) {
      try {
        undo();
      } catch {
        /* best effort */
      }
    }
    process.exit(code);
  };
  process.once('SIGINT', bail(130));
  process.once('SIGTERM', bail(143));
  process.once('SIGHUP', bail(129));
}

/**
 * @typedef {object} Check
 * @property {boolean} ok
 * @property {number | null} code exit code, null when killed
 * @property {number} ms
 * @property {string} tail last part of the combined output
 * @property {boolean} temp ran in a throwaway checkout (no installed dependencies)
 * @property {boolean} timedOut
 */

/**
 * Run a shell command and wait for it.
 * @param {string} cmd
 * @param {string} cwd
 * @param {Record<string, string>} env added to the environment
 * @param {number} timeoutMs
 * @param {{ logFile?: string }} [opts] logFile: append all output to this file
 */
export function exec(cmd, cwd, env, timeoutMs, { logFile, reap = false } = {}) {
  hook();
  return new Promise((resolve) => {
    const started = Date.now();
    const sink = logFile ? fs.createWriteStream(logFile, { flags: 'a' }) : null;
    let tail = '';
    let timedOut = false;
    const child = spawn(cmd, {
      cwd,
      shell: true,
      detached: POSIX, // own process group, so stop() reaches its children too
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.add(child);
    const add = (chunk) => {
      tail = (tail + chunk.toString()).slice(-TAIL);
      sink?.write(chunk);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(
      () => {
        timedOut = true;
        stop(child);
      },
      Math.min(timeoutMs, 2 ** 31 - 1), // a longer delay overflows and fires at once
    );
    const done = (code) => {
      clearTimeout(timer);
      running.delete(child);
      const result = { ok: code === 0 && !timedOut, code, ms: Date.now() - started, tail: tail.trimEnd(), timedOut };
      if (sink) sink.end(() => resolve(result));
      else resolve(result);
    };
    child.on('error', (err) => {
      add(String(err.message));
      finish(null);
    });
    // The command is over when its process exits. A background job it left
    // behind can hold the output pipes open for much longer; give the last
    // output a moment to arrive, then stop listening.
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      // Jobs a check left running would outlive the checkout they run in.
      if (reap && child.pid) stop(child);
      child.stdout.destroy();
      child.stderr.destroy();
      done(code);
    };
    child.on('exit', (code) => setTimeout(() => finish(code), 150));
    child.on('close', (code) => finish(code));
  });
}

/**
 * @param {string} cwd
 * @param {import('./collect.js').Attempt[]} attempts
 * @param {string} cmd
 * @param {{ parallel?: boolean, timeoutMs?: number, onStart?: (a: any) => void, onDone?: (a: any, c: Check) => void }} opts
 * @returns {Promise<Check[]>}
 */
export async function runChecks(cwd, attempts, cmd, { parallel = false, timeoutMs = 600_000, onStart, onDone } = {}) {
  const one = async (a) => {
    onStart?.(a);
    // A branch is judged by what it has committed. If its checkout holds
    // uncommitted edits, running there would test something else.
    let dir = a.kind === 'ref' && a.dir && gitTry(['status', '--porcelain'], { cwd: a.dir }) ? null : a.dir;
    let temp = null;
    if (!dir) {
      // The attempt is not checked out anywhere: use a throwaway worktree.
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-diff-run-'));
      dir = path.join(temp, 'wt');
      git(['worktree', 'add', '--detach', '--quiet', dir, a.commit], { cwd });
    }
    const undo = () => {
      if (!temp) return;
      try {
        git(['worktree', 'remove', '--force', dir], { cwd });
      } catch {
        /* leave it for `git worktree prune` */
      }
      fs.rmSync(temp, { recursive: true, force: true });
    };
    cleanups.add(undo);
    try {
      const res = await exec(cmd, dir, { QUORUM_ATTEMPT: a.name, QUORUM_ATTEMPT_ID: a.id }, timeoutMs, { reap: true });
      const check = { ...res, temp: Boolean(temp) };
      onDone?.(a, check);
      return check;
    } finally {
      cleanups.delete(undo);
      undo();
    }
  };

  if (parallel) return Promise.all(attempts.map(one));
  const out = [];
  for (const a of attempts) out.push(await one(a));
  return out;
}
