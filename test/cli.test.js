import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';

const BASE = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];

function sh(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

function write(dir, file, lines) {
  const p = path.join(dir, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Array.isArray(lines) ? lines.join('\n') + '\n' : lines);
}

/** A repo with a base commit on main. */
function repo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qd-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  sh(dir, 'init', '-q', '-b', 'main');
  write(dir, 'a.txt', BASE);
  write(dir, 'gone.txt', ['bye']);
  write(dir, 'logo.bin', Buffer.from([0, 1, 2, 3]));
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  return { root, dir };
}

/** Create branch `name` from main with the given file changes. */
function branch(dir, name, changes) {
  sh(dir, 'checkout', '-q', '-b', name, 'main');
  for (const [file, content] of Object.entries(changes)) {
    if (content === null) fs.rmSync(path.join(dir, file));
    else write(dir, file, content);
  }
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', name);
  sh(dir, 'checkout', '-q', 'main');
}

async function run(cwd, ...argv) {
  let out = '';
  let err = '';
  const code = await main(argv, {
    cwd,
    stdout: { write: (s) => (out += s), isTTY: false },
    stderr: { write: (s) => (err += s) },
  });
  return { code, out, err };
}

const edit = (changes) => BASE.map((l) => changes[l] ?? l);

function threeAttempts(dir) {
  branch(dir, 'try/a', { 'a.txt': edit({ two: 'TWO', six: 'six-a' }), 'new.txt': ['hello'] });
  branch(dir, 'try/b', { 'a.txt': edit({ two: 'TWO', four: 'FOUR', six: 'six-b' }), 'new.txt': ['hello'] });
  branch(dir, 'try/c', { 'a.txt': edit({ two: 'TWO', six: 'six-c' }), 'gone.txt': null });
}

test('json: kinds, names and scores for three branches', async (t) => {
  const { dir } = repo(t);
  threeAttempts(dir);
  const { code, out } = await run(dir, 'try/*', '--format', 'json');
  assert.equal(code, 0);
  const j = JSON.parse(out);
  assert.deepEqual(j.attempts.map((a) => a.name), ['a', 'b', 'c']);
  assert.deepEqual(j.attempts.map((a) => a.id), ['A', 'B', 'C']);
  const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath['a.txt'].regions.map((r) => r.kind), ['unanimous', 'solo', 'contested']);
  assert.deepEqual(byPath['a.txt'].regions[1].variants[0].attempts, ['B']);
  assert.deepEqual(byPath['new.txt'].regions.map((r) => r.kind), ['majority']);
  assert.deepEqual(byPath['gone.txt'].regions.map((r) => r.kind), ['solo']);
  assert.equal(byPath['gone.txt'].regions[0].variants[0].deleted, true);
  assert.deepEqual(j.totals, { contested: 1, solo: 2, minority: 0, majority: 1, unanimous: 1 });
  assert.equal(j.attempts[2].missed, 1);
});

test('text and markdown reports mention every kind and attempt', async (t) => {
  const { dir } = repo(t);
  threeAttempts(dir);
  const text = await run(dir, 'try/a', 'try/b', 'try/c');
  assert.equal(text.code, 0);
  for (const s of ['CONTESTED', 'SOLO', 'MAJORITY', 'UNANIMOUS', 'six-a', 'six-b', 'six-c', 'a.txt:6']) {
    assert.ok(text.out.includes(s), `text output should include ${s}`);
  }
  assert.ok(!text.out.includes('\x1b['), 'no colors when not a TTY');
  const md = await run(dir, 'try/a', 'try/b', 'try/c', '--format', 'md', '--only', 'contested');
  assert.ok(md.out.includes('## Contested (1)'));
  assert.ok(!md.out.includes('## Solo'));
  assert.ok(md.out.includes('```diff'));
});

test('--stat keeps the text and Markdown summaries and omits region details', async (t) => {
  const { dir } = repo(t);
  threeAttempts(dir);
  for (const [format, heading] of [['text', 'CONTESTED (1)'], ['md', '## Contested (1)']]) {
    const args = ['try/*', '--format', format, '--all'];
    const full = await run(dir, ...args);
    const stat = await run(dir, ...args, '--stat');
    assert.equal(stat.code, 0);
    const start = full.out.indexOf(heading);
    assert.ok(start > 0);
    assert.equal(stat.out, full.out.slice(0, start));
  }
  assert.equal((await run(dir, 'try/*', '--stat', '--exit-code')).code, 1);
});

test('--stat leaves JSON and HTML reports unchanged', async (t) => {
  const { dir, root } = repo(t);
  threeAttempts(dir);
  const file = path.join(root, 'r.html');
  const args = ['try/*', '--format', 'json', '--html', file];
  const full = await run(dir, ...args);
  assert.equal(full.code, 0);
  const html = fs.readFileSync(file, 'utf8');
  const stat = await run(dir, ...args, '--stat');
  assert.equal(stat.code, 0);
  assert.equal(stat.out, full.out);
  assert.equal(fs.readFileSync(file, 'utf8'), html);
});

test('html report is written and escapes content', async (t) => {
  const { dir, root } = repo(t);
  branch(dir, 'x', { 'a.txt': edit({ two: '<script>alert(1)</script>' }) });
  branch(dir, 'y', { 'a.txt': edit({ two: 'a & b' }) });
  const file = path.join(root, 'r.html');
  const { code } = await run(dir, 'x', 'y', '--html', file);
  assert.equal(code, 0);
  const html = fs.readFileSync(file, 'utf8');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(html.includes('a &amp; b'));
});

test('worktree folders are read as they are, without touching them', async (t) => {
  const { dir, root } = repo(t);
  const w1 = path.join(root, 'w1');
  const w2 = path.join(root, 'w2');
  sh(dir, 'worktree', 'add', '-q', '-b', 'w1', w1, 'main');
  sh(dir, 'worktree', 'add', '-q', '-b', 'w2', w2, 'main');
  write(w1, 'a.txt', edit({ two: 'TWO' })); // unstaged
  write(w1, 'untracked.txt', ['u']); // untracked
  write(w2, 'a.txt', edit({ two: 'TWO' }));
  sh(w2, 'add', '-A'); // staged, not committed
  const before = [sh(w1, 'status', '--porcelain'), sh(w2, 'status', '--porcelain')];

  const { code, out } = await run(dir, '--worktrees', '--format', 'json');
  assert.equal(code, 0);
  const j = JSON.parse(out);
  assert.deepEqual(j.attempts.map((a) => [a.name, a.kind, a.dirty]), [
    ['w1', 'worktree', true],
    ['w2', 'worktree', true],
  ]);
  const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath['a.txt'].regions.map((r) => r.kind), ['unanimous']);
  assert.deepEqual(byPath['untracked.txt'].regions.map((r) => r.kind), ['solo']);
  assert.deepEqual([sh(w1, 'status', '--porcelain'), sh(w2, 'status', '--porcelain')], before);

  // A folder path works the same as --worktrees.
  const again = await run(dir, w1, w2, '--format', 'json');
  assert.deepEqual(JSON.parse(again.out).totals, j.totals);
});

test('--run records pass and fail and steers the suggestion', async (t) => {
  const { dir, root } = repo(t);
  const good = path.join(root, 'good');
  const bad = path.join(root, 'bad');
  sh(dir, 'worktree', 'add', '-q', '-b', 'good', good, 'main');
  sh(dir, 'worktree', 'add', '-q', '-b', 'bad', bad, 'main');
  write(good, 'a.txt', edit({ two: 'TWO' }));
  write(bad, 'a.txt', edit({ two: 'TWO', four: 'broken' }));
  const { code, out, err } = await run(dir, good, bad, '--format', 'json', '--run', 'node -e "process.exit(require(\'fs\').readFileSync(\'a.txt\',\'utf8\').includes(\'broken\')?3:0)"');
  assert.equal(code, 0);
  const j = JSON.parse(out);
  assert.equal(j.attempts[0].check.ok, true);
  assert.equal(j.attempts[1].check.ok, false);
  assert.equal(j.attempts[1].check.code, 3);
  assert.equal(j.suggestion.pick, 'A');
  assert.ok(err.includes('running check'));
});

test('--run on a branch that is not checked out uses a temporary checkout and cleans up', async (t) => {
  const { dir } = repo(t);
  branch(dir, 'x', { 'a.txt': edit({ two: 'X' }) });
  branch(dir, 'y', { 'a.txt': edit({ two: 'Y' }) });
  const { out } = await run(dir, 'x', 'y', '--format', 'json', '--run', 'grep -q X a.txt');
  const j = JSON.parse(out);
  assert.deepEqual(j.attempts.map((a) => a.check.ok), [true, false]);
  assert.equal(j.attempts[0].check.temp, true);
  assert.equal(sh(dir, 'worktree', 'list').split('\n').length, 1);
});

test('--consensus-branch keeps agreed changes and leaves the rest as in the base', async (t) => {
  const { dir } = repo(t);
  threeAttempts(dir);
  const head = sh(dir, 'rev-parse', 'HEAD');
  const { code, err } = await run(dir, 'try/*', '--consensus-branch', 'agreed');
  assert.equal(code, 0);
  assert.ok(err.includes('created branch agreed'));
  assert.equal(sh(dir, 'show', 'agreed:a.txt'), edit({ two: 'TWO' }).join('\n'));
  assert.equal(sh(dir, 'show', 'agreed:new.txt'), 'hello');
  assert.equal(sh(dir, 'show', 'agreed:gone.txt'), 'bye'); // deleted by one attempt only
  assert.equal(sh(dir, 'rev-parse', 'agreed^'), head);
  assert.equal(sh(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(sh(dir, 'status', '--porcelain'), '');

  const strict = await run(dir, 'try/*', '--consensus-branch', 'strict', '--threshold', 'unanimous');
  assert.equal(strict.code, 0);
  assert.equal(sh(dir, 'show', 'strict:a.txt'), edit({ two: 'TWO' }).join('\n'));
  assert.throws(() => sh(dir, 'show', 'strict:new.txt'));

  const clash = await run(dir, 'try/*', '--consensus-branch', 'agreed');
  assert.equal(clash.code, 2);
});

test('renames, deletions and binary files', async (t) => {
  const { dir } = repo(t);
  branch(dir, 'x', { 'a.txt': null, 'moved.txt': edit({ two: 'TWO' }), 'logo.bin': Buffer.from([0, 9, 9]) });
  branch(dir, 'y', { 'a.txt': edit({ two: 'TWO' }), 'logo.bin': Buffer.from([0, 9, 9]), 'gone.txt': null });
  branch(dir, 'z', { 'a.txt': edit({ two: 'TWO' }), 'logo.bin': Buffer.from([0, 7, 7]), 'gone.txt': null });
  const { code, out } = await run(dir, 'x', 'y', 'z', '--format', 'json');
  assert.equal(code, 0);
  const byPath = Object.fromEntries(JSON.parse(out).files.map((f) => [f.path, f]));
  assert.deepEqual(byPath['a.txt'].regions.map((r) => r.kind), ['unanimous']);
  assert.deepEqual(byPath['a.txt'].notes, [{ attempt: 'A', text: 'renamed to moved.txt' }]);
  assert.equal(byPath['moved.txt'], undefined);
  assert.deepEqual(byPath['logo.bin'].regions.map((r) => [r.kind, r.opaque]), [['majority', true]]);
  assert.deepEqual(byPath['gone.txt'].regions.map((r) => r.kind), ['majority']);

  const res = await run(dir, 'x', 'y', 'z', '--consensus-branch', 'agreed');
  assert.equal(res.code, 0);
  assert.throws(() => sh(dir, 'show', 'agreed:gone.txt'));
  assert.equal(sh(dir, 'show', 'agreed:a.txt'), edit({ two: 'TWO' }).join('\n'));
  assert.equal(sh(dir, 'rev-parse', 'agreed:logo.bin'), sh(dir, 'rev-parse', 'y:logo.bin'));
});

test('same lines at different places: one change by default, separate with --strict', async (t) => {
  const { dir } = repo(t);
  const line = "  stat: { type: 'boolean' },";
  const at = (i) => [...BASE.slice(0, i), line, ...BASE.slice(i)];
  branch(dir, 'x', { 'a.txt': at(2) });
  branch(dir, 'y', { 'a.txt': at(2) });
  branch(dir, 'z', { 'a.txt': at(5) });
  const j = JSON.parse((await run(dir, 'x', 'y', 'z', '--format', 'json')).out);
  assert.deepEqual(j.totals, { contested: 0, solo: 0, minority: 0, majority: 0, unanimous: 1 });
  assert.deepEqual(j.files[0].regions[0].variants[0].elsewhere, [{ attempts: ['C'], line: 6 }]);
  assert.equal(j.agreement[0][2], 1);
  const text = await run(dir, 'x', 'y', 'z', '--all');
  assert.ok(text.out.includes('C added the same lines at line 6'));

  const strict = JSON.parse((await run(dir, 'x', 'y', 'z', '--format', 'json', '--strict')).out);
  assert.deepEqual(strict.totals, { contested: 0, solo: 1, minority: 0, majority: 1, unanimous: 0 });

  // The consensus places the lines once, where most attempts put them.
  assert.equal((await run(dir, 'x', 'y', 'z', '--consensus-branch', 'agreed')).code, 0);
  assert.equal(sh(dir, 'rev-parse', 'agreed^{tree}'), sh(dir, 'rev-parse', 'x^{tree}'));
});

test('an empty file added by the majority is part of the consensus', async (t) => {
  const { dir } = repo(t);
  branch(dir, 'x', { 'empty.txt': '' });
  branch(dir, 'y', { 'empty.txt': '' });
  branch(dir, 'z', { 'empty.txt': ['not empty'] });
  assert.equal((await run(dir, 'x', 'y', 'z', '--consensus-branch', 'agreed')).code, 0);
  assert.equal(sh(dir, 'rev-parse', 'agreed^{tree}'), sh(dir, 'rev-parse', 'x^{tree}'));
});

test('-w ignores whitespace-only differences', async (t) => {
  const { dir } = repo(t);
  branch(dir, 'x', { 'a.txt': edit({ two: 'x = 1' }) });
  branch(dir, 'y', { 'a.txt': edit({ two: 'x  =  1' }) });
  const strict = JSON.parse((await run(dir, 'x', 'y', '--format', 'json')).out);
  assert.equal(strict.totals.contested, 1);
  const loose = JSON.parse((await run(dir, 'x', 'y', '--format', 'json', '-w')).out);
  assert.equal(loose.totals.unanimous, 1);
  assert.equal(loose.totals.contested, 0);
});

test('--base, pathspecs and --exit-code', async (t) => {
  const { dir } = repo(t);
  threeAttempts(dir);
  const scoped = JSON.parse((await run(dir, 'try/*', '--format', 'json', '--', 'new.txt')).out);
  assert.deepEqual(scoped.files.map((f) => f.path), ['new.txt']);
  assert.equal((await run(dir, 'try/*', '--exit-code')).code, 1);
  assert.equal((await run(dir, 'try/*', '--exit-code', '--', 'new.txt')).code, 0);
  const based = JSON.parse((await run(dir, 'try/a', 'try/b', '--base', 'try/c', '--format', 'json')).out);
  assert.equal(based.base.label, 'try/c');
});

test('usage errors exit with 2 and a message', async (t) => {
  const { dir, root } = repo(t);
  branch(dir, 'x', { 'a.txt': edit({ two: 'X' }) });
  assert.equal((await run(dir)).code, 2);
  const one = await run(dir, 'x');
  assert.equal(one.code, 2);
  assert.match(one.err, /only one attempt/);
  const nope = await run(dir, 'x', 'does-not-exist');
  assert.equal(nope.code, 2);
  assert.match(nope.err, /not a branch, commit or worktree folder/);
  assert.equal((await run(dir, 'x', 'main', '--format', 'xml')).code, 2);
  assert.equal((await run(dir, 'x', 'main', '--bogus')).code, 2);
  const outside = await run(root, 'x', 'main');
  assert.equal(outside.code, 2);
  assert.match(outside.err, /not inside a git repository/);
});
