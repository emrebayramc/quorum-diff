import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';
import { parseAgents, AGENTS } from '../src/fanout.js';
import { shorten } from '../src/collect.js';

const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];

function sh(cwd, ...args) {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' }).trim();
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
  return { root, dir, out: path.join(root, 'attempts') };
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

const worktrees = (dir) => sh(dir, 'worktree', 'list').split('\n').length - 1;
const branches = (dir) => sh(dir, 'branch', '--format', '%(refname:short)').split('\n').filter((b) => b !== 'main');
/** Nothing of a fanout is left: no worktree, no branch, no record, no folder. */
function assertClean(dir, out) {
  assert.equal(worktrees(dir), 0);
  assert.deepEqual(branches(dir), []);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'quorum-diff')), false, 'no record left');
  if (out) assert.equal(fs.existsSync(out), false, 'the attempts folder is gone');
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
  assert.throws(() => parseAgents('constructor,toString'), /no command known for constructor/);
  assert.throws(() => parseAgents(undefined), /name the agents/);
  assert.throws(() => parseAgents('x', ['x']), /expected name=command/);
  assert.throws(() => parseAgents('x:0', ['x=echo']), /name or name:count/);
  assert.throws(() => parseAgents('x:2:3', ['x=echo']), /name or name:count/);
  assert.throws(() => parseAgents(undefined, ['bad name=echo']), /not a usable name/);
  assert.throws(() => parseAgents('x:2,x-1', ['x=echo', 'x-1=echo']), /two agents would be named x-1/);
  assert.throws(() => parseAgents(undefined, ['a=echo', 'A=echo']), /two agents would be named A/);
});

test('names keep their meaning when a shared prefix is dropped', () => {
  assert.deepEqual(shorten(['attempt/claude', 'attempt/codex']), ['claude', 'codex']);
  assert.deepEqual(shorten(['feat-x-claude', 'feat-x-codex']), ['claude', 'codex']);
  assert.deepEqual(shorten(['run/claude-1', 'run/claude-2', 'run/claude-3']), ['claude-1', 'claude-2', 'claude-3']);
  assert.deepEqual(shorten(['try-1', 'try-2']), ['try-1', 'try-2']);
  assert.deepEqual(shorten(['a/x', 'a/x']), ['a/x', 'a/x']);
});

test('fanout runs every agent in its own worktree and compares the results', async (t) => {
  const { dir, out } = repo(t);
  const task = 'two; echo "$(injected)" `x`'; // must reach the agent verbatim, not through the shell
  const res = await run(dir, 'fanout', '--dir', out, '--agent', `w=${WRITER}`, '--agent', `o=${OTHER}`, '--agents', 'w:2,o', '--format', 'json', task);
  assert.equal(res.code, 0, res.err);
  const j = JSON.parse(res.out);
  assert.deepEqual(j.attempts.map((a) => a.name), ['w-1', 'w-2', 'o']);
  assert.deepEqual(j.attempts.map((a) => a.dirty), [true, true, true]);
  assert.match(j.base.label, /^start [0-9a-f]{7}$/);
  const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath['a.txt'].regions.map((r) => r.kind), ['majority']);
  assert.deepEqual(byPath['a.txt'].regions[0].variants[0].lines, [task]);
  assert.deepEqual(byPath['task-copy.txt'].regions.map((r) => r.kind), ['solo']);
  assert.equal(fs.readFileSync(path.join(out, 'o', 'task-copy.txt'), 'utf8'), task + '\n');

  assert.match(res.err, /started 3 agents/);
  assert.match(res.err, /w-1: finished in \d+s \(exit 0\), 1 uncommitted file/);
  const logs = /logs in (\S+);/.exec(res.err)[1];
  assert.ok(logs.startsWith(path.join(out, '.quorum-diff')));
  assert.ok(fs.readFileSync(path.join(logs, 'w-1.log'), 'utf8').startsWith('$ node -e'));
  assert.deepEqual(branches(dir), ['attempt/o', 'attempt/w-1', 'attempt/w-2']);
  assert.equal(sh(dir, 'status', '--porcelain'), '', 'the main checkout is untouched');

  // A second fanout must not clobber the first, and one agent is nothing to compare.
  const again = await run(dir, 'fanout', '--dir', out, '--agent', `w=${WRITER}`, '--agents', 'w:2', 'x');
  assert.equal(again.code, 2);
  assert.match(again.err, /already exists/);
  const single = await run(dir, 'fanout', '--dir', out, '--agent', `solo=${WRITER}`, 'x');
  assert.equal(single.code, 2);
  assert.match(single.err, /nothing to compare/);
  assert.equal(fs.existsSync(path.join(out, 'solo')), false);

  // clean: dry run first, then for real, from inside one of the attempts.
  const dry = await run(dir, 'clean');
  assert.match(dry.out, /would remove 3 attempts/);
  assert.match(dry.out, /has uncommitted work/);
  assert.equal(worktrees(dir), 3);
  const real = await run(path.join(out, 'w-1'), 'clean', '--yes');
  assert.equal(real.code, 0, real.err);
  assert.equal(real.out.match(/^removed /gm).length, 3);
  assertClean(dir, out);
  assert.match((await run(dir, 'clean')).out, /nothing to clean/);
});

test('fanout: failing and idle agents are reported, options are checked before anything starts', async (t) => {
  const { dir, out } = repo(t);
  const refused = async (...args) => {
    const res = await run(dir, 'fanout', '--dir', out, '--agent', `a=${WRITER}`, '--agent', `b=${OTHER}`, ...args);
    assert.equal(res.code, 2, args.join(' '));
    assert.doesNotMatch(res.err, /started/, args.join(' '));
    assertClean(dir, out);
    return res.err;
  };
  await refused('--format', 'xml', 'task');
  await refused('--run', 'true', '--timeout', 'abc', 'task');
  await refused('--run', 'true', '--timeout', '0', 'task');
  await refused('--agent-timeout', '0', 'task');
  await refused('--agent-timeout', '', 'task');
  assert.match(await refused('--consensus-branch', 'main', 'task'), /already exists/);
  assert.match(await refused('--html', 'nodir/r.html', 'task'), /does not exist/);
  assert.match(await refused('--prefix', '', 'task'), /must not be empty/);
  assert.match(await refused('--prefix', 'a~b/', 'task'), /not a valid branch name/);
  assert.match(await refused('--agent', 'bad.lock=true', 'task'), /not a valid branch name/);
  assert.match(await refused('--task-file', 'missing.md'), /task-file/);
  assert.match(await refused('x'.repeat(70_000)), /larger than 64 KB/);
  await refused(); // no task
  assert.equal((await run(dir, 'fanout', '--agents', 'claude,ghost', 'task')).code, 2);

  // A branch that blocks ours is only found by git: everything is rolled back.
  sh(dir, 'branch', 'attempt');
  const blocked = await run(dir, 'fanout', '--dir', out, '--agent', `a=${WRITER}`, '--agent', `b=${OTHER}`, 'task');
  assert.equal(blocked.code, 2);
  assert.match(blocked.err, /nothing was left behind/);
  sh(dir, 'branch', '-D', 'attempt');
  assertClean(dir, out);

  const res = await run(dir, 'fanout', '--dir', out, '--agent', 'idle=true', '--agent', 'boom=exit 3', '--agent', `w=${WRITER}`, '--no-compare', '--prefix', 'try/', 'two!');
  assert.equal(res.code, 0);
  assert.match(res.err, /boom: finished in \d+s \(exit 3\), no changes/);
  assert.match(res.err, /note: idle changed nothing/);
  assert.match(res.err, /quorum-diff clean --prefix try\//);
  assert.equal(res.out, '');
  assert.match((await run(dir, 'clean')).out, /nothing to clean: no fanout with prefix attempt\//);
  assert.match((await run(dir, 'clean', '--prefix', 'try/', '--yes')).out, /removed try\/idle/);
  assertClean(dir, out);

  // When no agent did anything there is nothing to compare, and that is a failure.
  const none = await run(dir, 'fanout', '--dir', out, '--agent', 'a=nosuchcommand-xyz', '--agent', 'b=exit 3', 'task');
  assert.equal(none.code, 1);
  assert.match(none.err, /no agent changed anything/);
  await run(dir, 'clean', '--yes');
  assertClean(dir, out);
});

test('fanout: timeouts stop an agent with its children, background jobs do not hold it up', async (t) => {
  const { dir, root, out } = repo(t);
  const marker = path.join(root, 'child-survived');
  // The agent starts a child that would write a marker later, then hangs.
  const hang = `(sleep 2; touch '${marker}') & sleep 30`;
  // This one finishes at once but leaves a job behind that keeps its output open.
  const lingering = `(sleep 6 &); echo done >> a.txt`;
  const started = Date.now();
  const res = await run(dir, 'fanout', '--dir', out, '--agent', `slow=${hang}`, '--agent', `bg=${lingering}`, '--agent-timeout', '0.02', '--no-compare', 'two!');
  assert.equal(res.code, 0);
  assert.match(res.err, /slow: timed out/);
  assert.match(res.err, /bg: finished in \ds \(exit 0\), 1 uncommitted file/);
  assert.ok(Date.now() - started < 15_000);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(fs.existsSync(marker), false, 'the child process was stopped too');
  await run(dir, 'clean', '--yes');
  assertClean(dir, out);
});

test('fanout compares against the commit the agents started from', async (t) => {
  const { dir, out } = repo(t);
  // Both agents make the very same commit, so their branches meet above the start.
  const commit = `echo hi >> a.txt && git ${GIT_ID.join(' ')} commit -qam fix --date 2026-01-01T00:00:00Z`;
  const res = await run(dir, 'fanout', '--dir', out, '--agent', `x=GIT_COMMITTER_DATE=2026-01-01T00:00:00Z ${commit}`, '--agents', 'x:2', 'task');
  assert.equal(res.code, 0, res.err);
  assert.match(res.err, /x-1: finished in \d+s \(exit 0\), 1 commit/);
  assert.match(res.out, /1 changed region: 1 unanimous/);
  const dry = await run(dir, 'clean');
  assert.match(dry.out, /has 1 unmerged commit\)/);
  await run(dir, 'clean', '--yes');
  assertClean(dir, out);
});

test('clean removes what fanout made, and only that', async (t) => {
  const { dir, root, out } = repo(t);

  // An agent that moves to a branch of its own, one that detaches, one that behaves.
  const res = await run(dir, 'fanout', '--dir', out, '--agent', 'a=git checkout -q -b other && echo 1 >> a.txt', '--agent', 'b=git checkout -q --detach', '--agent', `c=${WRITER}`, '--no-compare', 't');
  assert.equal(res.code, 0, res.err);
  const cleaned = await run(dir, 'clean', '--yes');
  assert.equal(cleaned.code, 0, cleaned.err);
  assert.match(cleaned.out, /kept branch other/);
  assert.deepEqual(branches(dir), ['other']);
  sh(dir, 'branch', '-D', 'other');
  assertClean(dir, out);

  // The attempts folder deleted by hand: clean still removes the branches.
  assert.equal((await run(dir, 'fanout', '--dir', out, '--agent', 'a=true', '--agent', `b=${WRITER}`, '--no-compare', 't')).code, 0);
  fs.rmSync(out, { recursive: true, force: true });
  assert.match((await run(dir, 'fanout', '--dir', out, '--agent', 'a=true', '--agent', `b=${WRITER}`, '--no-compare', 't')).err, /already exists/);
  assert.match((await run(dir, 'clean')).out, /folder already gone/);
  assert.equal((await run(dir, 'clean', '--yes')).code, 0);
  assertClean(dir, out);

  // A worktree someone made by hand next to their own notes: the notes stay.
  const mine = path.join(root, 'mine');
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, 'TASK.md'), 'my notes\n');
  fs.writeFileSync(path.join(mine, 'spike.log'), 'my log\n');
  sh(dir, 'worktree', 'add', '-q', '-b', 'attempt/spike', path.join(mine, 'spike'));
  assert.match((await run(dir, 'clean', '--yes')).out, /removed attempt\/spike/);
  assert.deepEqual(fs.readdirSync(mine).sort(), ['TASK.md', 'spike.log']);
  assertClean(dir);

  // Files that were already in the attempts folder are neither overwritten nor removed.
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'TASK.md'), 'keep me\n');
  fs.writeFileSync(path.join(out, 'a.log'), 'keep me too\n');
  assert.equal((await run(dir, 'fanout', '--dir', out, '--agent', 'a=true', '--agent', `b=${WRITER}`, '--no-compare', 'the task')).code, 0);
  assert.equal((await run(dir, 'clean', '--yes')).code, 0);
  assert.deepEqual(fs.readdirSync(out).sort(), ['TASK.md', 'a.log']);
  assert.equal(fs.readFileSync(path.join(out, 'TASK.md'), 'utf8'), 'keep me\n');
  assert.equal(fs.readFileSync(path.join(out, 'a.log'), 'utf8'), 'keep me too\n');
  assertClean(dir);

  // Branches that only share the prefix, with no worktree, are not ours to delete.
  sh(dir, 'branch', 'attempt/keep-me');
  assert.match((await run(dir, 'clean', '--yes')).out, /nothing to clean/);
  assert.deepEqual(branches(dir), ['attempt/keep-me']);
  assert.equal((await run(dir, 'clean', '--prefix', '')).code, 2);
  assert.match((await run(dir, 'clean', 'fix')).err, /quorum-diff compare clean/);
});
