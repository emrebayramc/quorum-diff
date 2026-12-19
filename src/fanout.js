// fanout: give one task to several agents, each in its own worktree.
// clean:  remove the worktrees and branches a fanout left behind.

import fs from 'node:fs';
import path from 'node:path';
import { git, gitTry, GitError, commonDir, listWorktrees } from './git.js';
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
// An environment variable has to fit in the space the OS gives a new process.
const MAX_TASK_BYTES = 64 * 1024;
const META = '.quorum-diff';

/**
 * "claude,codex:2" plus ["mine=cmd"] → [{ name, cmd }], names made unique.
 * @param {string | undefined} list
 * @param {string[]} defs
 */
export function parseAgents(list, defs = []) {
  const commands = new Map(Object.entries(AGENTS));
  const defined = [];
  for (const def of defs) {
    const eq = def.indexOf('=');
    if (eq < 1) throw new UsageError(`--agent: expected name=command, got ${def}`);
    const name = def.slice(0, eq).trim();
    const cmd = def.slice(eq + 1).trim();
    if (!NAME.test(name)) throw new UsageError(`--agent: ${name} is not a usable name (letters, digits, . _ -)`);
    if (!cmd) throw new UsageError(`--agent: ${name} has an empty command`);
    commands.set(name, cmd);
    defined.push(name);
  }

  // With no --agents list, run exactly the agents that were defined.
  const wanted = list ? list.split(',').map((s) => s.trim()).filter(Boolean) : defined;
  if (!wanted.length) {
    throw new UsageError(`fanout: name the agents to run, e.g. --agents ${Object.keys(AGENTS).slice(0, 2).join(',')}`);
  }

  const picked = [];
  for (const item of wanted) {
    const parts = item.split(':');
    const [name, times = '1'] = parts;
    const count = Number(times);
    if (parts.length > 2 || !Number.isInteger(count) || count < 1 || count > 20) {
      throw new UsageError(`--agents: expected name or name:count (1 to 20), got ${item}`);
    }
    if (!commands.has(name)) {
      throw new UsageError(
        `--agents: no command known for ${name}. Built in: ${Object.keys(AGENTS).join(', ')}. Define it with --agent ${name}='…'`,
      );
    }
    for (let i = 0; i < count; i++) picked.push({ base: name, cmd: commands.get(name) });
  }

  const total = new Map();
  for (const p of picked) total.set(p.base, (total.get(p.base) || 0) + 1);
  const seen = new Map();
  const out = picked.map((p) => {
    if (total.get(p.base) === 1) return { name: p.base, cmd: p.cmd };
    const k = (seen.get(p.base) || 0) + 1;
    seen.set(p.base, k);
    return { name: `${p.base}-${k}`, cmd: p.cmd };
  });
  // Names become folders and branches; some file systems fold case.
  const taken = new Set();
  for (const a of out) {
    const k = a.name.toLowerCase();
    if (taken.has(k)) throw new UsageError(`--agents: two agents would be named ${a.name}. Rename one with --agent.`);
    taken.add(k);
  }
  return out;
}

const fmtDuration = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Where git commands that outlive a worktree must run: the main checkout. */
function homeOf(cwd) {
  const out = gitTry(['worktree', 'list', '--porcelain'], { cwd });
  if (out === null) throw new UsageError('not inside a git repository');
  return out.split('\n')[0].slice('worktree '.length);
}

/** Every registered worktree, including ones whose folder is gone. */
function registered(home) {
  const out = git(['worktree', 'list', '--porcelain'], { cwd: home });
  return out.split(/\n\n+/).map((block, index) => {
    const wt = { path: '', branch: null, main: index === 0 };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
    }
    return wt;
  });
}

// A fanout records what it creates in the repository's git directory, so that
// clean removes exactly that: nothing a person made, and nothing left behind
// when an agent switched branches or a folder was deleted by hand.
const manifestDir = (home) => path.join(commonDir(home), 'quorum-diff');

function readManifests(home) {
  const dir = manifestDir(home);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of names.sort()) {
    try {
      out.push({ ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), file: path.join(dir, f) });
    } catch {
      /* not ours, or damaged: leave it alone */
    }
  }
  return out;
}

const rmdirIfEmpty = (dir) => {
  try {
    fs.rmdirSync(dir);
  } catch {
    /* not empty, or not there */
  }
};

/**
 * Undo one fanout: its worktrees, its branches, its logs.
 * @returns {{ removed: { branch: string, path: string }[], failed: { branch: string, why: string }[], kept: string[] }}
 */
function removeRun(home, m) {
  const res = { removed: [], failed: [], kept: [] };
  const ours = new Set(m.attempts.map((a) => a.branch));
  for (const a of m.attempts) {
    try {
      const wt = registered(home).find((w) => !w.main && real(w.path) === real(a.path));
      if (wt) {
        // An agent may have left the worktree on a branch of its own making.
        if (wt.branch && !ours.has(wt.branch)) res.kept.push(wt.branch);
        if (fs.existsSync(a.path)) git(['worktree', 'remove', '--force', a.path], { cwd: home });
      }
      git(['worktree', 'prune'], { cwd: home });
      if (gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${a.branch}`], { cwd: home })) {
        git(['branch', '-D', a.branch], { cwd: home });
      }
      fs.rmSync(a.log, { force: true });
      res.removed.push({ branch: a.branch, path: a.path });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      res.failed.push({ branch: a.branch, why: e.message });
    }
  }
  if (!res.failed.length) {
    fs.rmSync(m.taskFile, { force: true });
    rmdirIfEmpty(m.metaDir);
    rmdirIfEmpty(path.dirname(m.metaDir));
    if (m.madeDir) rmdirIfEmpty(m.dir);
    fs.rmSync(m.file, { force: true });
    rmdirIfEmpty(path.dirname(m.file));
  }
  return res;
}

/**
 * @param {string} cwd
 * @param {{ task: string, agents: { name: string, cmd: string }[], dir?: string, prefix?: string, base?: string,
 *           timeoutMs?: number, log?: (line: string) => void }} o
 * @returns {Promise<{ dir: string, base: string, logs: string, attempts: { name: string, path: string, branch: string, log: string, ok: boolean, code: number | null, ms: number, timedOut: boolean, changed: number }[] }>}
 */
export async function fanout(cwd, o) {
  const log = o.log || (() => {});
  const root = gitTry(['rev-parse', '--show-toplevel'], { cwd });
  if (!root) throw new UsageError('fanout needs a checkout of the repository to start from');
  const home = homeOf(cwd);
  const prefix = o.prefix ?? 'attempt/';
  if (!prefix) throw new UsageError('--prefix: must not be empty, so that clean can tell attempts from your own branches');
  const base = o.base || 'HEAD';
  const commit = gitTry(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd });
  if (!commit) throw new UsageError(`--base: not a commit: ${base}`);
  if (!o.task.trim()) throw new UsageError('fanout: the task is empty');
  if (Buffer.byteLength(o.task) > MAX_TASK_BYTES) {
    throw new UsageError(`fanout: the task is larger than ${MAX_TASK_BYTES / 1024} KB. Put the detail in a file in the repository and point the task at it.`);
  }

  const dir = o.dir ? path.resolve(cwd, o.dir) : path.join(path.dirname(root), `${path.basename(root)}-attempts`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  let id = stamp;
  for (let k = 2; fs.existsSync(path.join(dir, META, id)) || fs.existsSync(path.join(manifestDir(home), `${id}.json`)); k++) id = `${stamp}-${k}`;
  const metaDir = path.join(dir, META, id);
  const taskFile = path.join(metaDir, 'TASK.md');
  const plan = o.agents.map((a) => ({ ...a, branch: `${prefix}${a.name}`, path: path.join(dir, a.name), log: path.join(metaDir, `${a.name}.log`) }));

  // Refuse before creating anything.
  for (const p of plan) {
    if (gitTry(['check-ref-format', '--branch', p.branch], { cwd: home }) === null) {
      throw new UsageError(`${p.branch} is not a valid branch name. Change the agent's name or --prefix.`);
    }
    if (gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${p.branch}`], { cwd: home })) {
      throw new UsageError(`branch ${p.branch} already exists. Remove old attempts with "quorum-diff clean", or pick another --prefix.`);
    }
    if (fs.existsSync(p.path)) throw new UsageError(`${p.path} already exists. Remove it, or pick another --dir.`);
  }
  if (gitTry(['status', '--porcelain'], { cwd }) && base === 'HEAD') {
    log('note: uncommitted changes in this checkout are not part of the base the agents start from');
  }

  const manifest = {
    file: path.join(manifestDir(home), `${id}.json`),
    prefix,
    base: commit,
    dir,
    madeDir: !fs.existsSync(dir),
    metaDir,
    taskFile,
    attempts: plan.map((p) => ({ name: p.name, branch: p.branch, path: p.path, log: p.log })),
  };
  try {
    // The record goes first, so even an interrupted start can be cleaned up.
    fs.mkdirSync(path.dirname(manifest.file), { recursive: true });
    fs.writeFileSync(manifest.file, JSON.stringify({ ...manifest, file: undefined }, null, 2));
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(taskFile, o.task.endsWith('\n') ? o.task : o.task + '\n');
    for (const p of plan) git(['worktree', 'add', '--quiet', '-b', p.branch, p.path, commit], { cwd: home });
  } catch (e) {
    removeRun(home, manifest);
    if (e instanceof GitError) throw new UsageError(`could not create the attempts, nothing was left behind: ${e.message}`);
    throw e;
  }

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
  return { dir, base: commit, logs: metaDir, attempts };
}

/**
 * What clean would remove for a prefix: the attempts of every recorded fanout
 * with that prefix, plus worktrees someone made by hand on a branch that
 * starts with it.
 */
export function findAttempts(cwd, prefix = 'attempt/') {
  if (!prefix) throw new UsageError('--prefix: must not be empty');
  const home = homeOf(cwd);
  const mainHead = gitTry(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: home });
  const describe = (branch, dir) => {
    const there = fs.existsSync(dir);
    const tip =
      (there && gitTry(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir })) ||
      gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: home });
    return {
      branch,
      path: dir,
      missing: !there,
      dirty: there && Boolean(gitTry(['status', '--porcelain'], { cwd: dir })),
      commits: tip && mainHead ? Number(gitTry(['rev-list', '--count', `${mainHead}..${tip}`], { cwd: home }) || 0) : 0,
    };
  };
  const runs = readManifests(home).filter((m) => m.prefix === prefix);
  const covered = new Set(runs.flatMap((m) => m.attempts.map((a) => real(a.path))));
  const loose = listWorktrees(home).filter((w) => !w.main && w.branch && w.branch.startsWith(prefix) && !covered.has(real(w.path)));
  return {
    home,
    runs,
    loose,
    list: [...runs.flatMap((m) => m.attempts.map((a) => describe(a.branch, a.path))), ...loose.map((w) => describe(w.branch, w.path))],
  };
}

/** Remove what findAttempts found. Uncommitted work and unmerged commits in them are lost. */
export function clean(found) {
  const res = { removed: [], failed: [], kept: [] };
  for (const m of found.runs) {
    const r = removeRun(found.home, m);
    res.removed.push(...r.removed);
    res.failed.push(...r.failed);
    res.kept.push(...r.kept);
  }
  // Made by hand: the worktree and its branch go, the folder around it stays.
  for (const w of found.loose) {
    try {
      git(['worktree', 'remove', '--force', w.path], { cwd: found.home });
      gitTry(['branch', '-D', w.branch], { cwd: found.home });
      res.removed.push({ branch: w.branch, path: w.path });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      res.failed.push({ branch: w.branch, why: e.message });
    }
  }
  gitTry(['worktree', 'prune'], { cwd: found.home });
  return res;
}
