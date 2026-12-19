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
  assert.deepEqual(byPath['a.txt'].regions.map((r) => [r.kind, r.aspect]), [['unanimous', undefined], ['solo', 'name']]);
  assert.deepEqual(byPath['a.txt'].regions[1].variants, [{ attempts: ['A'], lines: ['moved.txt'] }]);
  assert.deepEqual(byPath['a.txt'].regions[1].base, ['a.txt']);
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

test('the final newline and the file mode follow the majority into the consensus', async (t) => {
  const { dir } = repo(t);
  write(dir, 'tool.sh', 'echo hi'); // no newline at the end
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'tool');
  const attempt = (name, { text, exec, a }) => {
    sh(dir, 'checkout', '-q', '-b', name, 'main');
    fs.writeFileSync(path.join(dir, 'tool.sh'), text);
    if (exec) fs.chmodSync(path.join(dir, 'tool.sh'), 0o755);
    if (a) fs.writeFileSync(path.join(dir, 'a.txt'), a);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '--allow-empty', '-m', name);
    sh(dir, 'checkout', '-q', 'main');
  };
  // Two attempts add the newline and make it executable; two drop a.txt's final newline.
  attempt('x', { text: 'echo hi\n', exec: true, a: BASE.join('\n') });
  attempt('y', { text: 'echo hi\n', exec: true, a: BASE.join('\n') });
  attempt('z', { text: 'echo hi' });

  const res = await run(dir, 'x', 'y', 'z', '--consensus-branch', 'agreed', '--format', 'json');
  assert.equal(res.code, 0, res.err);
  const files = Object.fromEntries(JSON.parse(res.out).files.map((f) => [f.path, f]));
  assert.deepEqual(files['tool.sh'].regions.map((r) => [r.kind, r.aspect, r.base[0], r.variants[0].lines[0]]), [
    ['majority', 'mode', 'mode 100644 (regular file)', 'mode 100755 (executable)'],
    ['majority', 'eol', 'no newline at end of file', 'newline at end of file'],
  ]);
  assert.deepEqual(files['a.txt'].regions.map((r) => [r.kind, r.aspect]), [['majority', 'eol']]);
  const text = await run(dir, 'x', 'y', 'z');
  assert.match(text.out, /3 changed regions: 3 majority/);
  assert.match(text.out, /tool\.sh \(file mode\)/);
  assert.equal(sh(dir, 'rev-parse', 'agreed^{tree}'), sh(dir, 'rev-parse', 'x^{tree}'));

  // Unanimous threshold: nothing changes, and the missing newline is not invented.
  assert.equal((await run(dir, 'x', 'y', 'z', '--consensus-branch', 'strict', '--threshold', 'unanimous')).code, 0);
  assert.equal(sh(dir, 'rev-parse', 'strict^{tree}'), sh(dir, 'rev-parse', 'main^{tree}'));
});

test('works from a subfolder, renames included', async (t) => {
  const { dir } = repo(t);
  write(dir, 'src/deep/old.txt', BASE);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'more');
  const moved = (name, extra) => {
    sh(dir, 'checkout', '-q', '-b', name, 'main');
    sh(dir, 'mv', 'src/deep/old.txt', 'src/deep/new.txt');
    write(dir, 'src/deep/new.txt', [...BASE, extra]);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', name);
    sh(dir, 'checkout', '-q', 'main');
  };
  moved('x', 'eight');
  moved('y', 'eight');
  branch(dir, 'z', { 'src/deep/old.txt': ['zero', ...BASE] });

  const sub = path.join(dir, 'src', 'deep');
  const res = await run(sub, 'x', 'y', 'z', '--consensus-branch', 'agreed', '--run', 'test -f a.txt', '--html', 'r.html');
  assert.equal(res.code, 0, res.err);
  assert.equal(sh(dir, 'rev-parse', 'agreed^{tree}'), sh(dir, 'rev-parse', 'x^{tree}'));
  assert.match(res.out, /pass/);
  assert.ok(fs.existsSync(path.join(sub, 'r.html')), '--html is relative to where the command ran');
});

test('review findings: attempts at one commit, different renames, folders, encodings, no-ops', async (t) => {
  const { dir } = repo(t);
  fs.writeFileSync(path.join(dir, 'latin.txt'), Buffer.from('caf\xe9\nna\xefve\nline3\n', 'latin1'));
  write(dir, 'pkg/inner.txt', ['inner']);
  write(dir, 'compose.yml', ['services:', '  web:', '    image: web', '    ports: [80]', '', '  cache:', '    image: redis', '', '  queue:', '    image: mq', '', '  db:', '    image: pg']);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'more');

  // Branches that sit on one commit are separate attempts: 2 of 5 is not a majority.
  branch(dir, 'n/a', { 'a.txt': edit({ two: 'TWO' }) });
  branch(dir, 'n/b', { 'a.txt': edit({ two: 'TWO' }) });
  for (const name of ['n/c', 'n/d', 'n/e']) sh(dir, 'branch', name, 'main');
  const five = JSON.parse((await run(dir, 'n/*', '--format', 'json')).out);
  assert.equal(five.attempts.length, 5);
  assert.deepEqual(five.files[0].regions.map((r) => r.kind), ['minority']);
  // …and an attempt that did nothing is never the suggestion.
  const noop = await run(dir, 'n/a', 'n/c');
  assert.match(noop.out, /Suggested starting point: A a — the only attempt that changed anything/);

  // Three different names for one file is a disagreement, not "nothing changed".
  for (const name of ['p', 'q', 'r']) {
    sh(dir, 'checkout', '-q', '-b', `mv/${name}`, 'main');
    sh(dir, 'mv', 'gone.txt', `${name}.txt`);
    sh(dir, 'commit', '-q', '-m', name);
    sh(dir, 'checkout', '-q', 'main');
  }
  const mv = await run(dir, 'mv/*', '--exit-code');
  assert.equal(mv.code, 1);
  assert.match(mv.out, /1 changed region: 1 contested/);
  assert.match(mv.out, /gone\.txt \(file name\)/);

  // A folder replaced by a file, a legacy-encoded file, and one line added to two different blocks.
  const yml = (at) => {
    const lines = ['services:', '  web:', '    image: web', '    ports: [80]', '', '  cache:', '    image: redis', '', '  queue:', '    image: mq', '', '  db:', '    image: pg'];
    lines.splice(at, 0, '    restart: always');
    return lines;
  };
  const latin = (third) => Buffer.from(`caf\xe9\nna\xefve\n${third}\n`, 'latin1');
  branch(dir, 'f/x', { 'pkg/inner.txt': null });
  branch(dir, 'f/y', { 'pkg/inner.txt': null });
  for (const [name, at, third] of [['f/x', 4, 'LINE3'], ['f/y', 13, 'LINE3']]) {
    sh(dir, 'checkout', '-q', name);
    write(dir, 'pkg', ['now a file']);
    write(dir, 'compose.yml', yml(at));
    fs.writeFileSync(path.join(dir, 'latin.txt'), latin(third));
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'more');
    sh(dir, 'checkout', '-q', 'main');
  }
  const res = await run(dir, 'f/x', 'f/y', '--consensus-branch', 'agreed', '--format', 'json');
  assert.equal(res.code, 0, res.err);
  const files = Object.fromEntries(JSON.parse(res.out).files.map((f) => [f.path, f]));
  assert.deepEqual(files['compose.yml'].regions.map((r) => r.kind), ['solo', 'solo'], 'far apart is not the same change');
  assert.equal(sh(dir, 'show', 'agreed:pkg'), 'now a file');
  assert.ok(execFileSync('git', ['show', 'agreed:latin.txt'], { cwd: dir }).equals(latin('LINE3')), 'bytes are kept as they were');
  assert.equal(sh(dir, 'show', 'agreed:compose.yml'), sh(dir, 'show', 'main:compose.yml'));

  // A changed byte in a legacy encoding is a change.
  sh(dir, 'checkout', '-q', '-b', 'enc', 'main');
  fs.writeFileSync(path.join(dir, 'latin.txt'), Buffer.from('caf\xe8\nna\xefve\nline3\n', 'latin1'));
  sh(dir, 'commit', '-q', '-am', 'enc');
  sh(dir, 'checkout', '-q', 'main');
  const enc = JSON.parse((await run(dir, 'enc', 'n/c', '--format', 'json')).out);
  assert.deepEqual(enc.files.map((f) => [f.path, f.regions.map((r) => r.kind)]), [['latin.txt', ['solo']]]);
});

test('--strict tells a deleted line from one replaced by a blank line', async (t) => {
  const { dir } = repo(t);
  branch(dir, 'x', { 'a.txt': BASE.filter((l) => l !== 'two') });
  branch(dir, 'y', { 'a.txt': BASE.map((l) => (l === 'two' ? '' : l)) });
  const kindsOf = async (...flags) => JSON.parse((await run(dir, 'x', 'y', '--format', 'json', ...flags)).out).files[0].regions.map((r) => r.kind);
  assert.deepEqual(await kindsOf('--strict'), ['contested']);
  assert.deepEqual(await kindsOf(), ['unanimous']);
});

test('a branch with a dirty checkout is checked as committed, and long timeouts work', async (t) => {
  const { dir, root } = repo(t);
  const wt = path.join(root, 'wt');
  sh(dir, 'worktree', 'add', '-q', '-b', 'x', wt);
  write(wt, 'a.txt', edit({ two: 'COMMITTED' }));
  sh(wt, 'commit', '-q', '-am', 'x');
  write(wt, 'a.txt', edit({ two: 'UNCOMMITTED' }));
  branch(dir, 'y', { 'a.txt': edit({ two: 'OTHER' }) });
  const res = await run(dir, 'x', 'y', '--run', 'grep -q COMMITTED a.txt && ! grep -q UNCOMMITTED a.txt', '--timeout', '3000000', '--stat');
  assert.match(res.err, /A x: pass .*temporary checkout/);
  assert.match(res.err, /B y: fail/);
  assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8').includes('UNCOMMITTED'), true);
  assert.equal(sh(dir, 'worktree', 'list').split('\n').length, 2, 'the temporary checkout is gone');
});

test('--timeout stops a check together with the processes it started', async (t) => {
  const { dir } = repo(t);
  branch(dir, 'x', { 'a.txt': edit({ two: 'X' }) });
  branch(dir, 'y', { 'a.txt': edit({ two: 'Y' }) });
  const started = Date.now();
  const res = await run(dir, 'x', 'y', '--run', 'sleep 20; echo done', '--timeout', '1', '--parallel', '--stat');
  assert.ok(Date.now() - started < 10_000, 'did not wait for the sleep');
  assert.match(res.err, /A x: timed out after 1\.\ds/);
});

test('second review: binary renames, new-file modes, path conflicts, duplicates, bare repositories', async (t) => {
  const { dir, root } = repo(t);
  const attempt = (name, fn) => {
    sh(dir, 'checkout', '-q', '-b', name, 'main');
    fn();
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '--allow-empty', '-m', name);
    sh(dir, 'checkout', '-q', 'main');
  };
  const json = async (...args) => JSON.parse((await run(dir, ...args, '--format', 'json')).out);
  const kinds = (j) => Object.fromEntries(j.files.map((f) => [f.path, f.regions.map((r) => [r.kind, r.aspect ?? (r.opaque ? 'binary' : 'lines')].join(' '))]));

  // Three names for one binary file is a disagreement, and says nothing about its content.
  const picture = Buffer.alloc(4000, 7);
  picture[0] = 0;
  fs.writeFileSync(path.join(dir, 'big.bin'), picture);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'picture');
  for (const n of ['a', 'b', 'c']) attempt(`bin/${n}`, () => sh(dir, 'mv', 'big.bin', `${n}.bin`));
  assert.deepEqual(kinds(await json('bin/*')), { 'big.bin': ['contested name'] });
  assert.equal((await run(dir, 'bin/*', '--exit-code')).code, 1);
  // Two agree on the name, one of them also changes the content a little.
  attempt('bin/d', () => {
    sh(dir, 'mv', 'big.bin', 'a.bin');
    picture[100] = 9;
    fs.writeFileSync(path.join(dir, 'a.bin'), picture);
  });
  assert.deepEqual(kinds(await json('bin/a', 'bin/d', 'bin/c')), { 'big.bin': ['solo binary', 'majority name'] });
  assert.deepEqual(kinds(await json('bin/a', 'bin/d')), { 'big.bin': ['solo binary', 'unanimous name'] });
  assert.equal((await run(dir, 'bin/a', 'bin/d', 'bin/a', '--consensus-branch', 'bin-agreed')).code, 0);
  assert.equal(sh(dir, 'rev-parse', 'bin-agreed^{tree}'), sh(dir, 'rev-parse', 'bin/a^{tree}'));

  // A new file's mode is compared, and the majority's mode wins whatever the order.
  const script = (exec) => () => {
    fs.writeFileSync(path.join(dir, 'run.sh'), '#!/bin/sh\necho hi\n');
    if (exec) fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  };
  attempt('m/y', script(false));
  attempt('m/x1', script(true));
  attempt('m/x2', script(true));
  assert.deepEqual(kinds(await json('m/y', 'm/x1', 'm/x2')), { 'run.sh': ['unanimous lines', 'majority mode'] });
  for (const order of [['m/y', 'm/x1', 'm/x2'], ['m/x1', 'm/x2', 'm/y']]) {
    assert.equal((await run(dir, ...order, '--consensus-branch', 'mode-agreed', '--force')).code, 0);
    assert.match(sh(dir, 'ls-tree', 'mode-agreed', 'run.sh'), /^100755 /);
  }

  // An agreed new file under a path the attempts did not agree to free is left out, not a crash.
  attempt('df/a', () => {
    sh(dir, 'rm', '-q', 'gone.txt');
    write(dir, 'gone.txt/f', ['new']);
  });
  attempt('df/b', () => {
    sh(dir, 'mv', 'gone.txt', 'z.txt');
    write(dir, 'gone.txt/f', ['new']);
  });
  attempt('df/c', () => {});
  const df = await run(dir, 'df/*', '--consensus-branch', 'df-agreed');
  assert.equal(df.code, 0, df.err);
  assert.match(df.err, /left out gone\.txt\/f/);
  assert.equal(sh(dir, 'rev-parse', 'df-agreed^{tree}'), sh(dir, 'rev-parse', 'main^{tree}'));

  // A branch and the folder it is checked out in are one attempt, however it is spelled.
  attempt('dup/a', () => write(dir, 'a.txt', edit({ two: 'A' })));
  attempt('dup/b', () => write(dir, 'a.txt', edit({ two: 'B' })));
  const wt = path.join(root, 'wt-a');
  sh(dir, 'worktree', 'add', '-q', wt, 'dup/a');
  for (const specs of [[wt, 'dup/a', 'dup/b'], ['dup/a', 'refs/heads/dup/a', 'dup/b'], ['--worktrees', 'dup/*']]) {
    const j = await json(...specs);
    assert.equal(j.attempts.length, 2, specs.join(' '));
    assert.deepEqual(kinds(j), { 'a.txt': ['contested lines'] });
  }
  sh(dir, 'worktree', 'remove', '--force', wt);

  // The same line added close together folds, even when a third attempt put it far away.
  const numbered = Array.from({ length: 30 }, (_, i) => `line number ${i + 1}`);
  write(dir, 'n.txt', numbered);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'numbered');
  const withLine = (at) => () => {
    const lines = numbered.slice();
    lines.splice(at, 0, 'const retries = options.retries ?? 3;');
    write(dir, 'n.txt', lines);
  };
  attempt('near/far', withLine(2));
  attempt('near/c', withLine(20));
  attempt('near/d', withLine(22));
  assert.deepEqual(kinds(await json('near/*')), { 'n.txt': ['solo lines', 'majority lines'] });
  // Closeness is not passed along: the same line in four blocks in a row is not one change.
  for (const [i, at] of [2, 4, 6, 8].entries()) attempt(`chain/${i}`, withLine(at));
  const chain = await json('chain/*');
  assert.equal(chain.files[0].regions.some((r) => r.kind === 'unanimous' || r.kind === 'majority'), false);
  assert.equal(chain.files[0].regions.length, 2);
  assert.equal((await run(dir, 'chain/*', '--consensus-branch', 'chain-agreed')).code, 0);
  assert.equal(sh(dir, 'rev-parse', 'chain-agreed^{tree}'), sh(dir, 'rev-parse', 'main^{tree}'));

  // An idle attempt that passes the check is not what makes the pick "the only one".
  attempt('idle/a', () => write(dir, 'a.txt', edit({ two: 'A' })));
  sh(dir, 'branch', 'idle/b');
  const pick = await run(dir, 'idle/a', 'idle/b', '--run', 'true', '--stat');
  assert.match(pick.out, /the only attempt that changed something and passes the check/);
  assert.equal((await run(dir, 'idle/a', 'idle/b', '--run', 'true', '--timeout', '0')).code, 2);
  const nodir = await run(dir, 'idle/a', 'dup/b', '--html', 'nodir/r.html');
  assert.equal(nodir.code, 2);
  assert.match(nodir.err, /does not exist/);

  // The consensus branch needs no working tree.
  const bare = path.join(root, 'bare.git');
  sh(dir, 'clone', '-q', '--bare', dir, bare);
  const inBare = await run(bare, 'dup/a', 'idle/a', '--consensus-branch', 'agreed', '--stat');
  assert.equal(inBare.code, 0, inBare.err);
  assert.equal(sh(bare, 'rev-parse', 'agreed^{tree}'), sh(bare, 'rev-parse', 'dup/a^{tree}'));
});

test('a check is over when its command exits, even if it left a job running', async (t) => {
  const { dir, root } = repo(t);
  branch(dir, 'x', { 'a.txt': edit({ two: 'X' }) });
  branch(dir, 'y', { 'a.txt': edit({ two: 'Y' }) });
  const started = Date.now();
  const res = await run(dir, 'x', 'y', '--run', '(sleep 6 &); true', '--timeout', '4', '--parallel', '--stat');
  assert.ok(Date.now() - started < 3500, 'did not wait for the background job');
  assert.match(res.err, /A x: pass/);
  // What a check leaves running is stopped: its checkout is about to go away.
  const marker = path.join(root, 'job-survived');
  await run(dir, 'x', 'y', '--run', `(sleep 1; touch '${marker}') & true`, '--stat');
  await new Promise((r) => setTimeout(r, 1600));
  assert.equal(fs.existsSync(marker), false);
});
