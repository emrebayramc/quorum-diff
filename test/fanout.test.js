import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';
import { parseAgents, AGENTS } from '../src/fanout.js';

function sh(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

function repo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qd-fanout-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  sh(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  return { root, dir };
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

// Stand-ins for real agents: they read the task from the environment and edit a file.
const WRITER = `node -e "const fs=require('fs');fs.writeFileSync('a.txt','one\\n'+process.env.QUORUM_TASK+'\\nthree\\n')"`;
const OTHER = `node -e "const fs=require('fs');fs.writeFileSync('a.txt','one\\nsomething else\\nthree\\n');fs.writeFileSync('task-copy.txt',fs.readFileSync(process.env.QUORUM_TASK_FILE))"`;

test('parseAgents: built-ins, counts, custom commands and unique names', () => {
  assert.deepEqual(parseAgents('claude,codex'), [
    { name: 'claude', cmd: AGENTS.claude },
    { name: 'codex', cmd: AGENTS.codex },
  ]);
  assert.deepEqual(parseAgents('claude:2,mine', ['mine=echo hi']).map((a) => a.name), ['claude-1', 'claude-2', 'mine']);
  assert.deepEqual(parseAgents(undefined, ['x=echo 1', 'y=echo 2']).map((a) => a.name), ['x', 'y']);
  assert.equal(parseAgents('claude', ['claude=my-wrapper'])[0].cmd, 'my-wrapper');
  assert.throws(() => parseAgents('nope'), /no command known for nope/);
  assert.throws(() => parseAgents(undefined), /name the agents/);
  assert.throws(() => parseAgents('x', ['x']), /expected name=command/);
  assert.throws(() => parseAgents('x:0', ['x=echo']), /bad count/);
  assert.throws(() => parseAgents(undefined, ['bad name=echo']), /not a usable name/);
});

test('fanout runs every agent in its own worktree and compares the results', async (t) => {
  const { dir, root } = repo(t);
  const out = path.join(root, 'attempts');
  const task = 'two; echo "$(injected)" `x`'; // must reach the agent verbatim, not through the shell
  const res = await run(dir, 'fanout', '--dir', out, '--agent', `w=${WRITER}`, '--agent', `o=${OTHER}`, '--agents', 'w:2,o', '--format', 'json', task);
  assert.equal(res.code, 0, res.err);
  const j = JSON.parse(res.out);
  assert.deepEqual(j.attempts.map((a) => a.name), ['w-1', 'w-2', 'o']);
  assert.deepEqual(j.attempts.map((a) => a.dirty), [true, true, true]);
  const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath['a.txt'].regions.map((r) => r.kind), ['majority']);
  assert.deepEqual(byPath['a.txt'].regions[0].variants[0].lines, [task]);
  assert.deepEqual(byPath['task-copy.txt'].regions.map((r) => r.kind), ['solo']);
  assert.equal(fs.readFileSync(path.join(out, 'o', 'task-copy.txt'), 'utf8'), task + '\n');

  assert.match(res.err, /started 3 agents/);
  assert.match(res.err, /w-1: finished in \d+s \(exit 0\), 1 uncommitted file/);
  assert.ok(fs.readFileSync(path.join(out, 'w-1.log'), 'utf8').startsWith('$ node -e'));
  assert.deepEqual(sh(dir, 'branch', '--list', 'attempt/*').split('\n').map((s) => s.replace(/^[+* ]+/, '')), ['attempt/o', 'attempt/w-1', 'attempt/w-2']);
  assert.equal(sh(dir, 'status', '--porcelain'), '', 'the main checkout is untouched');

  // A second fanout must not clobber the first.
  const again = await run(dir, 'fanout', '--dir', out, '--agent', `w=${WRITER}`, '--agents', 'w:2', 'x');
  assert.equal(again.code, 2);
  assert.match(again.err, /already exists/);
  const single = await run(dir, 'fanout', '--dir', out, '--agent', `solo=${WRITER}`, 'x');
  assert.equal(single.code, 2);
  assert.match(single.err, /nothing to compare/);
  assert.equal(fs.existsSync(path.join(out, 'solo')), false);

  // clean: dry run first, then for real.
  const dry = await run(dir, 'clean');
  assert.match(dry.out, /would remove 3 worktrees/);
  assert.match(dry.out, /has uncommitted work/);
  assert.equal(sh(dir, 'worktree', 'list').split('\n').length, 4);
  const real = await run(dir, 'clean', '--yes');
  assert.equal(real.code, 0);
  assert.equal(sh(dir, 'worktree', 'list').split('\n').length, 1);
  assert.equal(sh(dir, 'branch', '--list', 'attempt/*'), '');
  assert.equal(fs.existsSync(out), false, 'the attempts folder is removed once empty');
  assert.match((await run(dir, 'clean')).out, /no worktrees/);
});

test('fanout: failing and idle agents are reported, options are validated first', async (t) => {
  const { dir, root } = repo(t);
  const out = path.join(root, 'attempts');
  const bad = await run(dir, 'fanout', '--dir', out, '--agent', 'a=true', '--format', 'xml', 'task');
  assert.equal(bad.code, 2);
  assert.equal(fs.existsSync(out), false, 'nothing is created when an option is wrong');
  assert.equal((await run(dir, 'fanout', '--agent', 'a=true')).code, 2);
  assert.equal((await run(dir, 'fanout', '--agents', 'claude,ghost', 'task')).code, 2);

  const res = await run(dir, 'fanout', '--dir', out, '--agent', 'idle=true', '--agent', 'boom=exit 3', '--agent', `w=${WRITER}`, '--no-compare', '--prefix', 'try/', 'two!');
  assert.equal(res.code, 0);
  assert.match(res.err, /boom: finished in \d+s \(exit 3\), no changes/);
  assert.match(res.err, /note: idle changed nothing/);
  assert.match(res.err, /quorum-diff clean --prefix try\//);
  assert.equal(res.out, '');
  assert.match((await run(dir, 'clean')).out, /no worktrees on a branch starting with attempt\//);
  assert.match((await run(dir, 'clean', '--prefix', 'try/', '--yes')).out, /removed try\/idle/);
});

test('fanout: an agent that exceeds --agent-timeout is stopped with its children', async (t) => {
  const { dir, root } = repo(t);
  const out = path.join(root, 'attempts');
  const marker = path.join(root, 'child-survived');
  // The agent starts a child that would write a marker later, then hangs.
  const hang = `(sleep 2; touch '${marker}') & sleep 30`;
  const started = Date.now();
  const res = await run(dir, 'fanout', '--dir', out, '--agent', `slow=${hang}`, '--agent', `w=${WRITER}`, '--agent-timeout', '0.01', '--no-compare', 'two!');
  assert.equal(res.code, 0);
  assert.match(res.err, /slow: timed out/);
  assert.ok(Date.now() - started < 15_000);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(fs.existsSync(marker), false, 'the child process was stopped too');
  await run(dir, 'clean', '--yes');
});
