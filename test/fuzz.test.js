// Randomized end-to-end check against real git repositories.
//
// Each round builds a repository with random files, then random attempts at
// changing them, and checks properties that must hold whatever the input:
//
//  1. Round trip: for every file and attempt, base + that attempt's version of
//     each region rebuilds exactly the file the attempt has.
//  2. Majority: with attempts [X, X', Y] where X and X' have identical content,
//     the consensus branch has exactly X's tree (content, modes, final newline).
//  3. Identical: with attempts that are all the same, every region is
//     unanimous and the consensus tree equals the attempt tree.
//  4. Nothing in the repository's working tree changes.
//
// QD_FUZZ_ROUNDS and QD_FUZZ_SEED override the defaults, e.g.
//   QD_FUZZ_ROUNDS=200 QD_FUZZ_SEED=7 node --test test/fuzz.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from '../src/cli.js';
import { writeConsensusBranch } from '../src/consensus.js';

const ROUNDS = Number(process.env.QD_FUZZ_ROUNDS || 12);
const SEED = Number(process.env.QD_FUZZ_SEED || 20261220);
let seed = SEED;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const int = (n) => Math.floor(rand() * n);
const pick = (a) => a[int(a.length)];

const VOCAB = ['', '}', '{', '  return x;', 'const a = 1;', 'foo()', 'bar()', '// note', 'if (x) {', 'else {', 'x += 1;', 'let y;'];
// Distinctive lines that different attempts may add at different places.
const SHARED = ["  stat: { type: 'boolean' },", "if (opts.stat) return out.join('');", 'export const FEATURE_FLAG = true;'];
const line = () => (rand() < 0.6 ? pick(VOCAB) : `v${int(500)}`);
const lines = (n) => Array.from({ length: n }, line);
const text = (ls, eol = true, exec = false) => ({ lines: ls, eol, exec });

function sh(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function mutate(ls) {
  const out = ls.slice();
  if (rand() < 0.5) {
    const block = [pick(SHARED)];
    if (rand() < 0.4) block.push('');
    if (rand() < 0.3) block.unshift('');
    out.splice(int(out.length + 1), 0, ...block);
  }
  const ops = 1 + int(6);
  for (let i = 0; i < ops; i++) {
    const at = int(out.length + 1);
    const r = rand();
    if (r < 0.35) out.splice(at, 0, ...lines(1 + int(4)));
    else if (r < 0.65) out.splice(at, int(4));
    else out.splice(at, 1 + int(3), ...lines(1 + int(3)));
  }
  return out;
}

/** A random set of changes: path -> { lines, eol, exec } | Buffer | null (delete). */
function changes(base) {
  const c = {};
  for (const [p, v] of Object.entries(base)) {
    const r = rand();
    if (Buffer.isBuffer(v)) {
      if (r < 0.3) c[p] = Buffer.from([0, int(255), int(255)]);
      continue;
    }
    if (r < 0.5) c[p] = text(mutate(v.lines), rand() < 0.1 ? !v.eol : v.eol, rand() < 0.1 ? !v.exec : v.exec);
    else if (r < 0.6) c[p] = null;
    else if (r < 0.65) c[p] = text([]);
    else if (r < 0.7) c[p] = text(v.lines, !v.eol, v.exec); // only the final newline
    else if (r < 0.75) c[p] = text(v.lines, v.eol, !v.exec); // only the mode
  }
  const adds = int(3);
  for (let i = 0; i < adds; i++) c[`new${int(3)}.js`] = text(lines(int(25)), rand() < 0.85);
  return c;
}

function writeAll(dir, files) {
  for (const [p, v] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.rmSync(full, { force: true });
    if (v === null) continue;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (Buffer.isBuffer(v)) fs.writeFileSync(full, v);
    else {
      fs.writeFileSync(full, v.lines.length ? v.lines.join('\n') + (v.eol ? '\n' : '') : '');
      fs.chmodSync(full, v.exec ? 0o755 : 0o644);
    }
  }
}

function branch(dir, name, files) {
  sh(dir, 'checkout', '-q', '-b', name, 'main');
  writeAll(dir, files);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', name);
  sh(dir, 'checkout', '-q', 'main');
}

function roundTrip(model, label) {
  const n = model.attempts.length;
  for (const f of model.files) {
    if (f.entry.base?.opaque || f.entry.sides.some((s) => s && s.opaque)) continue;
    const { base, sides } = f.entry;
    const start = base ? base.lines : f.skeleton || [];
    const regions = [...f.regions, ...f.absorbed].filter((r) => !r.skeleton && !r.meta).sort((p, q) => p.start - q.start || p.end - q.end);
    for (let k = 1; k < regions.length; k++) {
      assert.ok(regions[k].start > regions[k - 1].end, `${label}: regions touch in ${f.path}`);
    }
    for (let i = 0; i < n; i++) {
      const s = sides[i];
      if (!s) continue;
      const want = s.status === 'D' ? [] : s.lines;
      let got;
      if (!base && !f.skeleton) got = f.regions.find((r) => !r.meta).variants.find((v) => v.attempts.includes(i)).lines;
      else {
        got = [];
        let pos = 0;
        for (const r of regions) {
          for (; pos < r.start; pos++) got.push(start[pos]);
          const v = r.variants.find((x) => x.attempts.includes(i));
          const alt = v && (v.alts || []).find((x) => x.attempts.includes(i));
          got.push(...(alt ? alt.lines : v ? v.lines : r.base));
          pos = r.end;
        }
        for (; pos < start.length; pos++) got.push(start[pos]);
      }
      assert.equal(got.join('\n'), want.join('\n'), `${label}: round trip of ${f.path} for ${model.attempts[i].name}`);
    }
  }
}

test(`random repositories keep their invariants (${ROUNDS} rounds, seed ${SEED})`, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qd-fuzz-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stats = { files: 0, regions: 0, folded: 0, kinds: {} };

  for (let round = 0; round < ROUNDS; round++) {
    const label = `round ${round} (QD_FUZZ_SEED=${SEED})`;
    const dir = path.join(root, `r${round}`);
    fs.mkdirSync(dir);
    sh(dir, 'init', '-q', '-b', 'main');
    const base = {};
    const nfiles = 2 + int(6);
    for (let i = 0; i < nfiles; i++) base[`src/f${i}.js`] = text(lines(int(120)), rand() < 0.85, rand() < 0.15);
    base['logo.bin'] = Buffer.from([0, 1, 2, 3]);
    writeAll(dir, base);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'base');

    const X = changes(base);
    const Y = changes(base);
    branch(dir, 'x1', X);
    branch(dir, 'x2', X);
    branch(dir, 'y', Y);
    const extra = 1 + int(3);
    for (let i = 0; i < extra; i++) branch(dir, `z${i}`, rand() < 0.3 ? X : changes(base));

    // 1. round trip with many attempts
    const many = await build(dir, ['x1', 'y', ...Array.from({ length: extra }, (_, i) => `z${i}`)]);
    roundTrip(many, label);
    for (const f of many.files) {
      stats.files++;
      stats.folded += f.absorbed.length;
      for (const r of f.regions) {
        stats.regions++;
        stats.kinds[r.kind] = (stats.kinds[r.kind] || 0) + 1;
      }
    }

    // 2. the majority wins, exactly
    const m = await build(dir, ['x1', 'x2', 'y']);
    roundTrip(m, label);
    writeConsensusBranch(dir, m, 'agreed');
    const want = sh(dir, 'rev-parse', 'x1^{tree}');
    if (sh(dir, 'rev-parse', 'agreed^{tree}') !== want) {
      assert.fail(`${label}: consensus of [X, X, Y] differs from X\n${sh(dir, 'diff', '--stat', '--summary', 'x1', 'agreed')}`);
    }

    // 3. identical attempts agree on everything
    const same = await build(dir, ['x1', 'x2']);
    for (const f of same.files) for (const r of f.regions) assert.equal(r.kind, 'unanimous', `${label}: ${f.path}`);
    writeConsensusBranch(dir, same, 'same', { threshold: 'unanimous' });
    assert.equal(sh(dir, 'rev-parse', 'same^{tree}'), want, `${label}: unanimous consensus of [X, X] differs from X`);

    // 4. nothing was touched
    assert.equal(sh(dir, 'status', '--porcelain'), '', `${label}: working tree was modified`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  t.diagnostic(`${stats.files} files, ${stats.regions} regions, ${stats.folded} folded: ${JSON.stringify(stats.kinds)}`);
});
