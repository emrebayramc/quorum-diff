// fanout: give one task to several agents, each in its own worktree.
// clean:  remove the worktrees and branches a fanout left behind.

import fs from 'node:fs';
import path from 'node:path';
import { git, gitTry, listWorktrees } from './git.js';
import { exec } from './run.js';
import { UsageError } from './collect.js';

/**
 * Commands for agents with a known non-interactive mode. The task text is
 * passed in the environment, never spliced into the command line, so it
 * cannot be misread by the shell. Override or add your own with
 * `--agent name='command'`.
 */
export const AGENTS = {
  claude: 'claude -p "$QUORUM_TASK" --permission-mode acceptEdits',
  codex: 'codex exec --sandbox workspace-write "$QUORUM_TASK"',
  agy: 'agy -p "$QUORUM_TASK" --mode auto --sandbox',
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * "claude,codex:2" plus ["mine=cmd"] → [{ name, cmd }], names made unique.
 * @param {string | undefined} list
 * @param {string[]} defs
 */
export function parseAgents(list, defs = []) {
  const commands = { ...AGENTS };
  const defined = [];
  for (const def of defs) {
    const eq = def.indexOf('=');
    if (eq < 1) throw new UsageError(`--agent: expected name=command, got ${def}`);
    const name = def.slice(0, eq).trim();
    const cmd = def.slice(eq + 1).trim();
    if (!NAME.test(name)) throw new UsageError(`--agent: ${name} is not a usable name (letters, digits, . _ -)`);
    if (!cmd) throw new UsageError(`--agent: ${name} has an empty command`);
    commands[name] = cmd;
    defined.push(name);
  }

  // With no --agents list, run exactly the agents that were defined.
  const wanted = list ? list.split(',').map((s) => s.trim()).filter(Boolean) : defined;
  if (!wanted.length) {
    throw new UsageError(`fanout: name the agents to run, e.g. --agents ${Object.keys(AGENTS).slice(0, 2).join(',')}`);
  }

  const picked = [];
  for (const item of wanted) {
    const [name, times = '1'] = item.split(':');
    const count = Number(times);
    if (!Number.isInteger(count) || count < 1 || count > 20) throw new UsageError(`--agents: bad count in ${item}`);
    if (!commands[name]) {
      throw new UsageError(
        `--agents: no command known for ${name}. Built in: ${Object.keys(AGENTS).join(', ')}. Define it with --agent ${name}='…'`,
      );
    }
    for (let i = 0; i < count; i++) picked.push({ base: name, cmd: commands[name] });
  }

  const total = new Map();
  for (const p of picked) total.set(p.base, (total.get(p.base) || 0) + 1);
  const seen = new Map();
  return picked.map((p) => {
    if (total.get(p.base) === 1) return { name: p.base, cmd: p.cmd };
    const k = (seen.get(p.base) || 0) + 1;
    seen.set(p.base, k);
    return { name: `${p.base}-${k}`, cmd: p.cmd };
  });
}

const fmtDuration = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

/**
 * @param {string} cwd
 * @param {{ task: string, agents: { name: string, cmd: string }[], dir?: string, prefix?: string, base?: string,
 *           timeoutMs?: number, log?: (line: string) => void }} o
 * @returns {Promise<{ dir: string, attempts: { name: string, path: string, branch: string, log: string, ok: boolean, code: number | null, ms: number, timedOut: boolean, changed: number }[] }>}
 */
export async function fanout(cwd, o) {
  const log = o.log || (() => {});
  const root = gitTry(['rev-parse', '--show-toplevel'], { cwd });
  if (!root) throw new UsageError('not inside a git repository');
  const prefix = o.prefix ?? 'attempt/';
  const base = o.base || 'HEAD';
  const commit = gitTry(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd });
  if (!commit) throw new UsageError(`--base: not a commit: ${base}`);
  if (!o.task.trim()) throw new UsageError('fanout: the task is empty');

  const dir = o.dir ? path.resolve(cwd, o.dir) : path.join(path.dirname(root), `${path.basename(root)}-attempts`);
  const plan = o.agents.map((a) => ({ ...a, branch: `${prefix}${a.name}`, path: path.join(dir, a.name), log: path.join(dir, `${a.name}.log`) }));

  // Refuse before creating anything, so a failed start leaves nothing behind.
  for (const p of plan) {
    if (gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${p.branch}`], { cwd })) {
      throw new UsageError(`branch ${p.branch} already exists. Remove old attempts with "quorum-diff clean", or pick another --prefix.`);
    }
    if (fs.existsSync(p.path)) throw new UsageError(`${p.path} already exists. Remove it, or pick another --dir.`);
  }
  if (gitTry(['status', '--porcelain'], { cwd }) && base === 'HEAD') {
    log('note: uncommitted changes in this checkout are not part of the base the agents start from');
  }

  fs.mkdirSync(dir, { recursive: true });
  const taskFile = path.join(dir, 'TASK.md');
  fs.writeFileSync(taskFile, o.task.endsWith('\n') ? o.task : o.task + '\n');
  for (const p of plan) git(['worktree', 'add', '--quiet', '-b', p.branch, p.path, commit], { cwd });

  log(`started ${plan.length} agent${plan.length > 1 ? 's' : ''} from ${commit.slice(0, 7)} in ${dir}`);
  const attempts = await Promise.all(
    plan.map(async (p) => {
      fs.writeFileSync(p.log, `$ ${p.cmd}\n\n`);
      const res = await exec(
        p.cmd,
        p.path,
        { QUORUM_TASK: o.task, QUORUM_TASK_FILE: taskFile, QUORUM_ATTEMPT: p.name },
        o.timeoutMs ?? 30 * 60_000,
        { logFile: p.log },
      );
      const dirty = gitTry(['status', '--porcelain'], { cwd: p.path }) || '';
      const ahead = Number(gitTry(['rev-list', '--count', `${commit}..HEAD`], { cwd: p.path }) || 0);
      const changed = dirty ? dirty.split('\n').length : 0;
      const what = res.timedOut ? `timed out after ${fmtDuration(res.ms)}` : `finished in ${fmtDuration(res.ms)} (exit ${res.code ?? '?'})`;
      const left = [changed ? `${changed} uncommitted file${changed > 1 ? 's' : ''}` : '', ahead ? `${ahead} commit${ahead > 1 ? 's' : ''}` : '']
        .filter(Boolean)
        .join(', ');
      log(`  ${p.name}: ${what}, ${left || 'no changes'}`);
      return { name: p.name, path: p.path, branch: p.branch, log: p.log, ok: res.ok, code: res.code, ms: res.ms, timedOut: res.timedOut, changed: changed + ahead };
    }),
  );
  return { dir, attempts };
}

/**
 * Worktrees whose branch starts with the prefix.
 * @returns {{ path: string, branch: string, dirty: boolean }[]}
 */
export function findAttempts(cwd, prefix = 'attempt/') {
  if (!gitTry(['rev-parse', '--show-toplevel'], { cwd })) throw new UsageError('not inside a git repository');
  return listWorktrees(cwd)
    .filter((w) => !w.main && w.branch && w.branch.startsWith(prefix))
    .map((w) => ({ path: w.path, branch: w.branch, dirty: Boolean(gitTry(['status', '--porcelain'], { cwd: w.path })) }));
}

/** Remove attempt worktrees and their branches. Uncommitted work in them is lost. */
export function clean(cwd, found) {
  const removed = [];
  for (const a of found) {
    git(['worktree', 'remove', '--force', a.path], { cwd });
    gitTry(['branch', '-D', a.branch], { cwd });
    removed.push(a);
    // Drop the log next to it and the shared folder once it is empty.
    const parent = path.dirname(a.path);
    for (const f of [`${a.path}.log`]) fs.rmSync(f, { force: true });
    try {
      const rest = fs.readdirSync(parent).filter((f) => f !== 'TASK.md');
      if (!rest.length) {
        fs.rmSync(path.join(parent, 'TASK.md'), { force: true });
        fs.rmdirSync(parent);
      }
    } catch {
      /* not ours to tidy */
    }
  }
  git(['worktree', 'prune'], { cwd });
  return removed;
}
