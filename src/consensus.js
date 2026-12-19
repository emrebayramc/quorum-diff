// Build a commit that contains only what the attempts agree on.
//
// Starting from the base, every region whose change is supported by enough
// attempts is applied; contested, solo and minority regions stay as they are
// in the base. The result is a starting point, not something to merge blind:
// it can be incomplete in exactly the places where the attempts disagreed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitTry } from './git.js';
import { supporters } from './analyze.js';

const enough = (k, n, threshold) => (threshold === 'unanimous' ? k === n : k * 2 > n);

/**
 * Decide what the agreed version of one file is.
 * @returns {null | { path: string, remove?: boolean, removeOld?: string, mode?: string, sha?: string, lines?: string[] }}
 */
export function consensusForFile(file, n, threshold) {
  const { entry } = file;
  const { base, sides } = entry;
  const present = sides.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);

  const deleters = present.filter((i) => sides[i].status === 'D');
  if (base && enough(deleters.length, n, threshold)) return { path: file.path, remove: true };

  // Follow a rename only when enough attempts chose the same new name.
  let target = file.path;
  let removeOld;
  const names = new Map();
  for (const i of present) {
    const to = sides[i].renamedTo;
    if (to) names.set(to, (names.get(to) || 0) + 1);
  }
  for (const [to, k] of names) {
    if (enough(k, n, threshold)) {
      target = to;
      removeOld = file.path;
    }
  }

  const modeOf = (attempts) => {
    const i = attempts.find((x) => sides[x] && sides[x].status !== 'D');
    return i === undefined ? (base ? base.mode : '100644') : sides[i].mode;
  };

  const first = file.regions[0];
  if (first && first.opaque) {
    const top = first.variants[0];
    if (!enough(supporters(top).length, n, threshold)) return removeOld ? keepBase(base, target, removeOld) : null;
    if (top.deleted) return { path: file.path, remove: true };
    return { path: target, removeOld, mode: modeOf(top.attempts), sha: sides[top.attempts[0]].sha };
  }

  if (!base && !enough(present.length, n, threshold)) return null;

  const start = base ? base.lines : file.skeleton || [];
  const accepted = file.regions.filter(
    (r) => !r.skeleton && enough(supporters(r.variants[0]).length, n, threshold),
  );
  // A new file whose content is identical across its authors is one region.
  if (!base && !file.skeleton) {
    const r = file.regions[0];
    return { path: target, mode: modeOf(r.variants[0].attempts), lines: r.variants[0].lines };
  }
  if (base && !accepted.length) return removeOld ? keepBase(base, target, removeOld) : null;

  const lines = [];
  let pos = 0;
  for (const r of accepted) {
    for (; pos < r.start; pos++) lines.push(start[pos]);
    for (const s of r.variants[0].lines) lines.push(s);
    pos = r.end;
  }
  for (; pos < start.length; pos++) lines.push(start[pos]);
  // A new file the attempts share nothing of is not agreed content, unless
  // enough of them really did add it empty.
  if (!base && !lines.length) {
    const empty = present.filter((i) => sides[i].lines.length === 0);
    if (!enough(empty.length, n, threshold)) return null;
  }
  return { path: target, removeOld, mode: base ? base.mode : modeOf(present), lines };
}

const keepBase = (base, target, removeOld) => ({ path: target, removeOld, mode: base.mode, sha: base.sha });

/**
 * Create `branch` pointing at a commit on top of the base that holds the
 * agreed changes. Does not touch the index or the working tree.
 */
export function writeConsensusBranch(cwd, model, branch, { threshold = 'majority', force = false } = {}) {
  const n = model.attempts.length;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-diff-'));
  const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  let changed = 0;
  try {
    git(['read-tree', model.base.commit], { cwd, env });
    for (const file of model.files) {
      const c = consensusForFile(file, n, threshold);
      if (!c) continue;
      changed++;
      if (c.removeOld) git(['update-index', '--force-remove', '--', c.removeOld], { cwd, env });
      if (c.remove) {
        git(['update-index', '--force-remove', '--', c.path], { cwd, env });
        continue;
      }
      const sha =
        c.sha ??
        git(['hash-object', '-w', '--stdin'], { cwd, input: c.lines.length ? c.lines.join('\n') + '\n' : '' });
      git(['update-index', '--add', '--cacheinfo', `${c.mode},${sha},${c.path}`], { cwd, env });
    }
    const tree = git(['write-tree'], { cwd, env });
    const names = model.attempts.map((a) => a.name).join(', ');
    const msg = `quorum-diff: changes agreed by ${threshold === 'unanimous' ? 'all' : 'most'} of ${names}\n\nBuilt from the regions where the attempts made the same change.\nContested and one-off changes are left out.`;
    // On a machine with no git identity (a CI runner, a fresh container)
    // commit-tree would refuse to run. The commit is ours, so sign it as us.
    const me = { name: 'quorum-diff', email: 'quorum-diff@localhost' };
    const ident = gitTry(['var', 'GIT_COMMITTER_IDENT'], { cwd })
      ? {}
      : {
          GIT_AUTHOR_NAME: me.name,
          GIT_AUTHOR_EMAIL: me.email,
          GIT_COMMITTER_NAME: me.name,
          GIT_COMMITTER_EMAIL: me.email,
        };
    const commit = git(['commit-tree', tree, '-p', model.base.commit, '-m', msg], { cwd, env: ident });
    git(['branch', ...(force ? ['--force'] : []), branch, commit], { cwd });
    return { commit, files: changed };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
