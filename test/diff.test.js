import test from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, applyEdits, commonLines, diffRows } from '../src/diff.js';

// Small deterministic PRNG so failures can be reproduced.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test('identical inputs produce no edits', () => {
  assert.deepEqual(diffLines(['a', 'b'], ['a', 'b']), []);
  assert.deepEqual(diffLines([], []), []);
});

test('pure insertion and pure deletion', () => {
  assert.deepEqual(diffLines(['a', 'c'], ['a', 'b', 'c']), [{ start: 1, del: 0, ins: ['b'] }]);
  assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'c']), [{ start: 1, del: 1, ins: [] }]);
  assert.deepEqual(diffLines([], ['x']), [{ start: 0, del: 0, ins: ['x'] }]);
  assert.deepEqual(diffLines(['x'], []), [{ start: 0, del: 1, ins: [] }]);
});

test('replacement is one edit', () => {
  assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'B', 'c']), [{ start: 1, del: 1, ins: ['B'] }]);
});

test('edits are ordered, never touch, and rebuild the target (random)', () => {
  const rand = rng(42);
  const alphabet = ['a', 'b', 'c', 'd', 'e', 'f', ''];
  for (let round = 0; round < 400; round++) {
    const make = () => Array.from({ length: Math.floor(rand() * 30) }, () => alphabet[Math.floor(rand() * alphabet.length)]);
    const a = make();
    const b = make();
    const edits = diffLines(a, b);
    assert.deepEqual(applyEdits(a, edits), b, `round ${round}`);
    for (let i = 1; i < edits.length; i++) {
      assert.ok(edits[i].start > edits[i - 1].start + edits[i - 1].del, 'edits must not touch');
    }
    for (const e of edits) assert.ok(e.del > 0 || e.ins.length > 0);
  }
});

test('key function controls equality but output keeps real lines', () => {
  const key = (s) => s.replace(/\s+/g, '');
  assert.deepEqual(diffLines(['a  b', 'c'], ['a b', 'c'], key), []);
  assert.deepEqual(diffLines(['a'], ['a', '  x  '], key), [{ start: 1, del: 0, ins: ['  x  '] }]);
});

test('very different large inputs fall back to one edit and stay correct', () => {
  const a = Array.from({ length: 4000 }, (_, i) => `a${i}`);
  const b = Array.from({ length: 4000 }, (_, i) => `b${i}`);
  const edits = diffLines(a, b);
  assert.equal(edits.length, 1);
  assert.deepEqual(applyEdits(a, edits), b);
});

test('commonLines returns a subsequence of both', () => {
  assert.deepEqual(commonLines(['a', 'x', 'b', 'c'], ['a', 'b', 'y', 'c']), ['a', 'b', 'c']);
});

test('diffRows marks context, removed and added lines', () => {
  assert.deepEqual(diffRows(['a', 'b'], ['a', 'c']), [
    { t: ' ', s: 'a' },
    { t: '-', s: 'b' },
    { t: '+', s: 'c' },
  ]);
});
