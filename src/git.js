// Thin wrappers around the git CLI. Nothing here changes the user's index,
// working tree or branches.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class GitError extends Error {}

/** Run git and return stdout as a Buffer. Throws GitError on failure. */
export function gitRaw(args, { cwd, input, env } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    input,
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: Infinity,
  });
  if (r.error) {
    if (r.error.code === 'ENOENT') throw new GitError('git was not found on PATH');
    throw new GitError(`git ${args[0]} failed: ${r.error.message}`);
  }
  if (r.status !== 0) {
    const msg = r.stderr.toString().trim() || `exit code ${r.status}`;
    throw new GitError(`git ${args.join(' ')}: ${msg}`);
  }
  return r.stdout;
}

/** Run git and return trimmed stdout as a string. */
export function git(args, opts) {
  return gitRaw(args, opts).toString().trim();
}

/** Like git(), but returns null instead of throwing. */
export function gitTry(args, opts) {
  try {
    return git(args, opts);
  } catch (e) {
    if (e instanceof GitError) return null;
    throw e;
  }
}

/** Absolute path of the directory shared by all worktrees of a repository. */
export function commonDir(cwd) {
  const out = gitTry(['rev-parse', '--git-common-dir'], { cwd });
  return out === null ? null : fs.realpathSync(path.resolve(cwd, out));
}

/** @returns {{ path: string, head: string, branch: string | null, main: boolean }[]} */
export function listWorktrees(cwd) {
  const out = git(['worktree', 'list', '--porcelain'], { cwd });
  const list = [];
  out.split(/\n\n+/).forEach((block, index) => {
    const wt = { path: '', head: '', branch: null, main: index === 0 };
    let skip = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9);
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'bare' || line.startsWith('prunable')) skip = true;
    }
    if (wt.path && wt.head && !skip) list.push(wt);
  });
  return list;
}

/**
 * Tree id of a working directory as it is right now: committed, staged,
 * unstaged and untracked files (ignored files excluded). Uses a throwaway
 * index, so the real index and working tree are left alone.
 */
export function snapshotTree(dir) {
  const dirty = git(['status', '--porcelain', '--untracked-files=normal'], { cwd: dir });
  if (!dirty) return { tree: git(['rev-parse', 'HEAD^{tree}'], { cwd: dir }), dirty: false };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-diff-'));
  const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  try {
    git(['read-tree', 'HEAD'], { cwd: dir, env });
    git(['add', '-A'], { cwd: dir, env });
    return { tree: git(['write-tree'], { cwd: dir, env }), dirty: true };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Changed paths between two trees.
 * @returns {{ status: string, oldMode: string, newMode: string, oldSha: string, newSha: string, path: string, newPath?: string }[]}
 */
export function diffRaw(cwd, from, to, pathspecs = []) {
  const out = gitRaw(
    ['diff', '--raw', '-z', '--no-abbrev', '-M', '--no-ext-diff', from, to, '--', ...pathspecs],
    { cwd },
  ).toString();
  const parts = out.split('\0');
  const records = [];
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++];
    if (!head) continue;
    const [oldMode, newMode, oldSha, newSha, st] = head.slice(1).split(' ');
    const rec = { status: st[0], oldMode, newMode, oldSha, newSha, path: parts[i++] };
    if (rec.status === 'R' || rec.status === 'C') rec.newPath = parts[i++];
    records.push(rec);
  }
  return records;
}

/** Fetch many blobs in one git process. @returns {Map<string, Buffer>} */
export function readBlobs(cwd, shas) {
  const blobs = new Map();
  if (!shas.length) return blobs;
  const out = gitRaw(['cat-file', '--batch'], { cwd, input: shas.join('\n') + '\n' });
  let at = 0;
  while (at < out.length) {
    const nl = out.indexOf(10, at);
    if (nl < 0) break;
    const [sha, type, size] = out.toString('latin1', at, nl).split(' ');
    at = nl + 1;
    if (type === 'missing' || size === undefined) continue;
    const len = Number(size);
    if (type === 'blob') blobs.set(sha, out.subarray(at, at + len));
    at += len + 1;
  }
  return blobs;
}
