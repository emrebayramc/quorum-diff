// Run a check command (tests, build, lint…) once per attempt.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.js';

const TAIL = 4000;

/**
 * @typedef {object} Check
 * @property {boolean} ok
 * @property {number | null} code exit code, null when killed
 * @property {number} ms
 * @property {string} tail last part of the combined output
 * @property {boolean} temp ran in a throwaway checkout (no installed dependencies)
 * @property {boolean} timedOut
 */

function exec(cmd, cwd, env, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let tail = '';
    let timedOut = false;
    const child = spawn(cmd, { cwd, shell: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (chunk) => {
      tail = (tail + chunk.toString()).slice(-TAIL);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const done = (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, ms: Date.now() - started, tail: tail.trimEnd(), timedOut });
    };
    child.on('error', (err) => {
      add(String(err.message));
      done(null);
    });
    child.on('close', (code) => done(code));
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
    let dir = a.dir;
    let temp = null;
    if (!dir) {
      // The attempt is not checked out anywhere: use a throwaway worktree.
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-diff-run-'));
      dir = path.join(temp, 'wt');
      git(['worktree', 'add', '--detach', '--quiet', dir, a.commit], { cwd });
    }
    try {
      const res = await exec(cmd, dir, { QUORUM_ATTEMPT: a.name, QUORUM_ATTEMPT_ID: a.id }, timeoutMs);
      const check = { ...res, temp: Boolean(temp) };
      onDone?.(a, check);
      return check;
    } finally {
      if (temp) {
        try {
          git(['worktree', 'remove', '--force', dir], { cwd });
        } catch {
          /* leave it for `git worktree prune` */
        }
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
  };

  if (parallel) return Promise.all(attempts.map(one));
  const out = [];
  for (const a of attempts) out.push(await one(a));
  return out;
}
