// Resolve what the user pointed at (branches, commits, worktree folders) into
// trees, then gather every file any attempt touched.

import fs from 'node:fs';
import path from 'node:path';
import { git, gitTry, commonDir, listWorktrees, snapshotTree, diffRaw, readBlobs } from './git.js';
import { analyzeEntry } from './analyze.js';

export class UsageError extends Error {}

const MAX_TEXT_BYTES = 1024 * 1024;
const SYMLINK = '120000';
const GITLINK = '160000';

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * @typedef {object} Attempt
 * @property {string} id short tag: A, B, C…
 * @property {string} name
 * @property {string} spec what the user typed (or the worktree path)
 * @property {'ref' | 'worktree'} kind
 * @property {string} commit
 * @property {string} tree
 * @property {string | null} dir working directory holding this attempt, if any
 * @property {boolean} dirty the snapshot includes uncommitted work
 */

/** @returns {Attempt[]} */
export function resolveAttempts(cwd, specs, { worktrees = false } = {}) {
  const shared = commonDir(cwd);
  if (!shared) throw new UsageError('not inside a git repository');
  const wts = listWorktrees(cwd);
  const byPath = new Map(wts.map((w) => [real(w.path), w]));

  /** @type {Attempt[]} */
  const out = [];
  const seen = new Set();
  const push = (a, sig) => {
    // Only the same thing named twice is a duplicate: a branch given twice, or
    // a branch and the folder it is checked out in. Two branches at one commit
    // are two attempts that happened to do the same (or nothing).
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push(a);
  };
  const fromWorktree = (dir, wt) => {
    const snap = snapshotTree(dir);
    push({
      id: '',
      name: (wt && wt.branch) || path.basename(dir),
      spec: dir,
      kind: 'worktree',
      commit: git(['rev-parse', 'HEAD'], { cwd: dir }),
      tree: snap.tree,
      dir,
      dirty: snap.dirty,
    }, wt && wt.branch ? `branch:${wt.branch}` : `dir:${dir}`);
  };
  const fromRef = (ref) => {
    const commit = gitTry(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd });
    if (!commit) throw new UsageError(`not a branch, commit or worktree folder: ${ref}`);
    const full = gitTry(['rev-parse', '--symbolic-full-name', ref], { cwd });
    const short = full && full.startsWith('refs/heads/') ? full.slice(11) : ref;
    const wt = wts.find((w) => w.branch === short && w.head === commit);
    push({
      id: '',
      name: ref,
      spec: ref,
      kind: 'ref',
      commit,
      tree: git(['rev-parse', `${commit}^{tree}`], { cwd }),
      dir: wt ? wt.path : null,
      dirty: false,
    }, full && full.startsWith('refs/heads/') ? `branch:${full.slice(11)}` : `ref:${ref}`);
  };

  if (worktrees) {
    // Skip our own throwaway checkouts, should an interrupted --run have left one.
    for (const wt of wts) if (!wt.main && !/quorum-diff-run-/.test(wt.path)) fromWorktree(wt.path, wt);
  }

  for (const spec of specs) {
    const abs = real(path.resolve(cwd, spec));
    if (abs && fs.statSync(abs).isDirectory()) {
      const top = gitTry(['rev-parse', '--show-toplevel'], { cwd: abs });
      if (top && real(top) === abs) {
        if (commonDir(abs) !== shared) {
          throw new UsageError(
            `${spec} belongs to a different repository. Attempts must be branches or worktrees of the same repository.`,
          );
        }
        fromWorktree(abs, byPath.get(abs));
        continue;
      }
    }
    if (/[*?[]/.test(spec)) {
      const refs = git(['for-each-ref', '--format=%(refname:short)', `refs/heads/${spec}`], { cwd })
        .split('\n')
        .filter(Boolean);
      if (!refs.length) throw new UsageError(`no branch matches ${spec}`);
      refs.forEach(fromRef);
      continue;
    }
    fromRef(spec);
  }

  if (out.length < 2) {
    throw new UsageError(
      out.length === 0
        ? 'nothing to compare. Pass two or more branches or worktree folders, or use --worktrees.'
        : 'only one attempt found. quorum-diff compares two or more attempts.',
    );
  }

  const short = shorten(out.map((a) => a.name));
  out.forEach((a, i) => {
    a.name = short[i];
    a.id = i < 26 ? String.fromCharCode(65 + i) : `#${i + 1}`;
  });
  return out;
}

/** Drop a prefix shared by every name, such as "attempt/" or "feat-x-". */
export function shorten(names) {
  if (names.length < 2) return names;
  let prefix = names[0];
  for (const n of names) {
    let i = 0;
    while (i < prefix.length && i < n.length && prefix[i] === n[i]) i++;
    prefix = prefix.slice(0, i);
  }
  // Prefer the shortest names, but not ones that say nothing: "claude-1" and
  // "claude-2" stay as they are instead of becoming "1" and "2".
  const cuts = [Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('-'), prefix.lastIndexOf('_')) + 1, prefix.lastIndexOf('/') + 1];
  for (const cut of cuts) {
    const out = names.map((n) => n.slice(cut));
    if (cut > 0 && out.every((n) => /[A-Za-z]/.test(n)) && new Set(out).size === names.length) return out;
  }
  return names;
}

export function resolveBase(cwd, attempts, baseSpec) {
  if (baseSpec) {
    const commit = gitTry(['rev-parse', '--verify', '--quiet', `${baseSpec}^{commit}`], { cwd });
    if (!commit) throw new UsageError(`--base: not a commit: ${baseSpec}`);
    return { commit, label: baseSpec };
  }
  const commit = gitTry(['merge-base', '--octopus', ...attempts.map((a) => a.commit)], { cwd });
  if (!commit) throw new UsageError('the attempts share no common ancestor. Pass --base <ref>.');
  return { commit, label: `fork point ${commit.slice(0, 7)}` };
}

/** @returns {{ lines: string[], eol: boolean } | null} null when the content is not comparable text */
function decode(buf, mode, encoding = 'utf8') {
  if (!buf || mode === SYMLINK || mode === GITLINK || buf.length > MAX_TEXT_BYTES) return null;
  if (buf.subarray(0, 8000).includes(0)) return null;
  const lines = buf.toString(encoding).split('\n');
  const eol = buf.length === 0 || lines[lines.length - 1] === '';
  if (lines[lines.length - 1] === '') lines.pop();
  return { lines, eol };
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
function isUtf8(buf) {
  try {
    strictUtf8.decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Diff every attempt against the base and analyze each touched file.
 * @param {string} cwd
 * @param {{ commit: string }} base
 * @param {Attempt[]} attempts
 */
export function collect(cwd, base, attempts, { pathspecs = [], key, strict = false } = {}) {
  const n = attempts.length;
  /** @type {Map<string, import('./analyze.js').Entry>} */
  const entries = new Map();
  attempts.forEach((a, i) => {
    for (const rec of diffRaw(cwd, base.commit, a.tree, pathspecs)) {
      let e = entries.get(rec.path);
      if (!e) {
        e = { path: rec.path, base: null, sides: new Array(n).fill(null) };
        entries.set(rec.path, e);
      }
      if (rec.status !== 'A') e.base = { mode: rec.oldMode, sha: rec.oldSha, lines: null };
      e.sides[i] = {
        status: rec.status,
        mode: rec.newMode,
        sha: rec.newSha,
        lines: null,
        renamedTo: rec.newPath,
      };
    }
  });

  const want = new Set();
  for (const e of entries.values()) {
    if (e.base && e.base.mode !== GITLINK) want.add(e.base.sha);
    for (const s of e.sides) if (s && s.status !== 'D' && s.mode !== GITLINK) want.add(s.sha);
  }
  const blobs = readBlobs(cwd, [...want]);

  const files = [];
  for (const e of [...entries.values()].sort((p, q) => (p.path < q.path ? -1 : 1))) {
    // A file in a legacy encoding (Latin-1, Windows-1252…) is read byte for
    // byte, so no version of it is altered and every byte counts in the diff.
    const bufs = [e.base && blobs.get(e.base.sha), ...e.sides.map((s) => s && s.status !== 'D' && blobs.get(s.sha))];
    e.encoding = bufs.every((b) => !b || isUtf8(b)) ? 'utf8' : 'latin1';
    if (e.base) {
      const text = decode(blobs.get(e.base.sha), e.base.mode, e.encoding);
      if (text) Object.assign(e.base, text);
      else e.base.opaque = true;
    }
    for (const s of e.sides) {
      if (!s || s.status === 'D') continue;
      const text = decode(blobs.get(s.sha), s.mode, e.encoding);
      if (text) Object.assign(s, text);
      else s.opaque = true;
    }
    const file = analyzeEntry(e, key, { strict });
    file.entry = e; // kept for --consensus-branch; stripped from JSON output
    files.push(file);
  }
  return files;
}
