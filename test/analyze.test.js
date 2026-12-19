import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, analyzeLines, analyzeEntry } from '../src/analyze.js';
import { score, suggest } from '../src/score.js';

const base = ['one', 'two', 'three', 'four', 'five'];
const kinds = (regions) => regions.map((r) => r.kind);

test('classify', () => {
  assert.equal(classify([3], 3), 'unanimous');
  assert.equal(classify([2], 3), 'majority');
  assert.equal(classify([2, 1], 3), 'majority');
  assert.equal(classify([1], 3), 'solo');
  assert.equal(classify([1, 1], 3), 'contested');
  assert.equal(classify([1, 1, 1], 3), 'contested');
  assert.equal(classify([2, 2], 4), 'contested');
  assert.equal(classify([2], 4), 'minority');
  assert.equal(classify([1, 1], 2), 'contested');
  assert.equal(classify([2], 2), 'unanimous');
});

test('same change by everyone is unanimous', () => {
  const v = ['one', 'TWO', 'three', 'four', 'five'];
  const { regions } = analyzeLines(base, [v, v, v]);
  assert.deepEqual(kinds(regions), ['unanimous']);
  assert.deepEqual(regions[0].variants[0].attempts, [0, 1, 2]);
  assert.deepEqual(regions[0].base, ['two']);
});

test('separate regions are classified independently', () => {
  const a = ['one', 'TWO', 'three', 'four', 'FIVE'];
  const b = ['one', 'TWO', 'three', 'four', 'five!'];
  const c = ['one', 'TWO', 'three', 'four', 'five', 'six'];
  const { regions } = analyzeLines(base, [a, b, c]);
  assert.deepEqual(kinds(regions), ['unanimous', 'contested']);
  assert.equal(regions[1].variants.length, 3);
});

test('an attempt that left the file alone is untouched, not a dissenter', () => {
  const a = ['one', 'TWO', 'three', 'four', 'five'];
  const { regions } = analyzeLines(base, [a, a, null]);
  assert.deepEqual(kinds(regions), ['majority']);
  assert.deepEqual(regions[0].untouched, [2]);
});

test('touching edits from different attempts fall into one region', () => {
  const a = ['one', 'TWO', 'three', 'four', 'five'];
  const b = ['one', 'two', 'THREE', 'four', 'five'];
  const { regions } = analyzeLines(base, [a, b]);
  assert.equal(regions.length, 1);
  assert.equal(regions[0].kind, 'contested');
  assert.deepEqual(regions[0].base, ['two', 'three']);
  assert.deepEqual(regions[0].variants.map((v) => v.lines), [
    ['TWO', 'three'],
    ['two', 'THREE'],
  ]);
});

test('one big edit and several small ones that add up to the same text agree', () => {
  const target = ['ONE', 'two', 'THREE', 'four', 'five'];
  const { regions } = analyzeLines(base, [target, target, ['ONE', 'two', 'three', 'four', 'five']]);
  // Attempts 0 and 1 made two edits each; attempt 2 only the first.
  assert.deepEqual(kinds(regions), ['unanimous', 'majority']);
});

test('insertions at the same point are compared', () => {
  const a = ['one', 'x', 'two', 'three', 'four', 'five'];
  const b = ['one', 'y', 'two', 'three', 'four', 'five'];
  const { regions } = analyzeLines(base, [a, b, a]);
  assert.deepEqual(kinds(regions), ['majority']);
  assert.deepEqual(regions[0].variants[0].attempts, [0, 2]);
  assert.deepEqual(regions[0].variants[1].lines, ['y']);
});

test('pos gives the line of the region in each attempt', () => {
  const a = ['zero', 'one', 'two', 'three', 'four', 'FIVE'];
  const b = ['one', 'two', 'three', 'four', 'FIVE'];
  const { regions } = analyzeLines(base, [a, b]);
  const last = regions[regions.length - 1];
  assert.equal(last.pos[0], 6);
  assert.equal(last.pos[1], 5);
});

const side = (lines, status = 'M', sha = lines.join('|')) => ({ status, mode: '100644', sha, lines });

test('new file added identically by a majority', () => {
  const lines = ['a', 'b'];
  const file = analyzeEntry({ path: 'n.js', base: null, sides: [side(lines, 'A'), side(lines, 'A'), null] });
  assert.equal(file.isNew, true);
  assert.deepEqual(kinds(file.regions), ['majority']);
  assert.deepEqual(file.stats.map((s) => s && s.adds), [2, 2, null]);
});

test('new file with different content is aligned on shared lines', () => {
  const file = analyzeEntry({
    path: 'n.js',
    base: null,
    sides: [side(['head', 'x = 1', 'tail'], 'A'), side(['head', 'x = 2', 'tail'], 'A'), side(['head', 'x = 1', 'tail', 'extra'], 'A')],
  });
  assert.deepEqual(file.skeleton, ['head', 'tail']);
  assert.equal(file.regions[0].skeleton, true);
  assert.equal(file.regions[0].kind, 'unanimous');
  assert.deepEqual(kinds(file.regions.slice(1)), ['majority', 'solo']);
});

test('deleting a file while another attempt edits it is contested', () => {
  const b = { mode: '100644', sha: 'base', lines: base };
  const file = analyzeEntry({
    path: 'f.js',
    base: b,
    sides: [{ status: 'D', mode: '000000', sha: '0', lines: null }, side(['one', 'TWO', 'three', 'four', 'five'])],
  });
  assert.deepEqual(kinds(file.regions), ['contested']);
  assert.equal(file.regions[0].variants.some((v) => v.deleted), true);
  assert.equal(file.stats[0].dels, 5);
});

test('binary files are compared by content id', () => {
  const b = { mode: '100644', sha: 'base', lines: null, opaque: true };
  const bin = (sha) => ({ status: 'M', mode: '100644', sha, lines: null, opaque: true });
  const file = analyzeEntry({ path: 'logo.png', base: b, sides: [bin('aaa'), bin('aaa'), bin('bbb')] });
  assert.deepEqual(kinds(file.regions), ['majority']);
  assert.equal(file.regions[0].opaque, true);
});

test('scores: agreement matrix, missed and solo counts', () => {
  const a = ['one', 'TWO', 'three', 'four', 'five', 'six'];
  const b = ['one', 'TWO', 'three', 'four', 'five'];
  const c = ['one', 'two', 'three', 'four', 'five'];
  const b0 = { mode: '100644', sha: 'base', lines: base };
  const file = analyzeEntry({ path: 'f.js', base: b0, sides: [side(a), side(b), null] });
  assert.deepEqual(kinds(file.regions), ['majority', 'solo']);
  const s = score([file], 3);
  assert.equal(s.totals.majority, 1);
  assert.equal(s.totals.solo, 1);
  assert.equal(s.attempts[0].solo, 1);
  assert.equal(s.attempts[2].missed, 1);
  assert.equal(s.matrix[0][1], 0.5);
  assert.equal(s.matrix[1][2], 0);
  assert.equal(s.matrix[1][0], s.matrix[0][1]);
  void c;
});

test('suggest prefers passing attempts and reports ties', () => {
  const mk = (agreement, missed = 0, regions = 3) => ({ agreement, missed, dissent: 0, solo: 0, regions });
  const scores = { attempts: [mk(0.9), mk(0.5), mk(0.6)] };
  assert.equal(suggest(scores, null).pick, 0);
  assert.equal(suggest(scores, [{ ok: false }, { ok: true }, { ok: true }]).pick, 2);
  assert.equal(suggest(scores, [{ ok: false }, { ok: false }, { ok: false }]).pick, null);
  assert.equal(suggest({ attempts: [mk(0.5), mk(0.5)] }, null).pick, null);
  // An attempt that changed nothing is never the pick, however little it "disagrees".
  assert.equal(suggest({ attempts: [mk(0, 0, 2), mk(0, 0, 0)] }, null).pick, 0);
  assert.equal(suggest({ attempts: [mk(0, 0, 0), mk(0, 0, 0)] }, null).pick, null);
  assert.equal(suggest({ attempts: [mk(0, 0, 2), mk(0, 0, 0)] }, [{ ok: false }, { ok: true }]).pick, null);
});

test('versions that differ only in blank lines are one version', () => {
  const a = ['one', 'two', 'return early;', 'three', 'four', 'five'];
  const b = ['one', 'two', '', 'return early;', 'three', 'four', 'five'];
  const { regions } = analyzeLines(base, [a, a, b]);
  assert.deepEqual(kinds(regions), ['unanimous']);
  const [v] = regions[0].variants;
  assert.deepEqual(v.attempts, [0, 1, 2]);
  assert.equal(v.cosmetic, true);
  assert.deepEqual(v.lines, ['return early;'], 'the text most attempts wrote is the one kept');
  assert.deepEqual(v.alts, [{ attempts: [2], lines: ['', 'return early;'] }]);

  const strict = analyzeLines(base, [a, a, b], undefined, { strict: true });
  assert.deepEqual(kinds(strict.regions), ['majority']);
  assert.equal(strict.regions[0].variants.length, 2);
});

test('the same lines inserted at different places count as one change', () => {
  const line = "  stat: { type: 'boolean' },";
  const a = ['one', line, 'two', 'three', 'four', 'five'];
  const b = ['one', 'two', 'three', line, 'four', 'five'];
  const { regions, absorbed } = analyzeLines(base, [a, a, b]);
  assert.deepEqual(kinds(regions), ['unanimous']);
  assert.equal(regions[0].start, 1);
  assert.deepEqual(regions[0].variants[0].attempts, [0, 1]);
  assert.deepEqual(regions[0].variants[0].elsewhere, [{ attempts: [2], line: 4 }]);
  assert.deepEqual(regions[0].untouched, []);
  assert.equal(absorbed.length, 1);
  assert.deepEqual(absorbed[0].variants[0].attempts, [2]);

  const strict = analyzeLines(base, [a, a, b], undefined, { strict: true });
  assert.deepEqual(kinds(strict.regions), ['majority', 'solo']);
});

test('short lines inserted in different places stay separate changes', () => {
  const a = ['one', '}', 'two', 'three', 'four', 'five'];
  const b = ['one', 'two', 'three', '}', 'four', 'five'];
  const { regions, absorbed } = analyzeLines(base, [a, b]);
  assert.deepEqual(kinds(regions), ['solo', 'solo']);
  assert.equal(absorbed.length, 0);
});

test('an insertion is not folded into a region where its author did something else', () => {
  const line = 'export const FEATURE_FLAG = true;';
  const a = ['one', line, 'two', 'three', 'four', 'five'];
  const b = ['one', 'TWO', 'three', line, 'four', 'five']; // b touches the host region too
  const { regions, absorbed } = analyzeLines(base, [a, b]);
  assert.equal(absorbed.length, 0);
  assert.deepEqual(kinds(regions), ['contested', 'solo']);
});

test('agreement counts regions, not lines', () => {
  const long = Array.from({ length: 40 }, (_, i) => `a${i}`);
  const a = ['one', 'TWO', 'three', 'four', 'five', ...long];
  const b = ['one', 'TWO', 'three', 'four', 'five', ...long.map((s) => s + '!')];
  const b0 = { mode: '100644', sha: 'base', lines: base };
  const file = analyzeEntry({ path: 'f.js', base: b0, sides: [side(a), side(b)] });
  assert.deepEqual(kinds(file.regions), ['unanimous', 'contested']);
  assert.equal(score([file], 2).matrix[0][1], 0.5);
});
