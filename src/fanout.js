// fanout: give one task to several agents, each in its own worktree.
// clean:  remove the worktrees and branches a fanout left behind.

import crypto from 'node:crypto';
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
// Marks a worktree and a branch as made by a fanout, and by which one.
const MARK = 'quorum-diff';
const ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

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

const quiet = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};
const rmdirIfEmpty = (dir) => quiet(() => fs.rmdirSync(dir));
const readText = (file) => quiet(() => fs.readFileSync(file, 'utf8').trim());

// A fanout records what it creates in the repository's git directory, and
// marks each worktree and branch it makes. clean removes only what is both
// recorded and still marked: a folder or branch that a person removed and
// made again under the same name carries no mark, and is left alone.
const manifestDir = (home) => path.join(commonDir(home), 'quorum-diff');

/** The paths of a run all follow from its folder, its id and the agent names. */
function layout(m, dir) {
  const metaDir = path.join(dir, META, m.id);
  return {
    ...m,
    dir,
    metaDir,
    taskFile: path.join(metaDir, 'TASK.md'),
    attempts: m.attempts.map((a) => ({ ...a, path: path.join(dir, a.name), log: path.join(metaDir, `${a.name}.log`) })),
  };
}

function readManifests(home) {
  const dir = manifestDir(home);
  const out = [];
  for (const f of (quiet(() => fs.readdirSync(dir)) || []).sort()) {
    const m = quiet(() => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    // Anything that is not a record of ours, or is damaged, is left alone.
    const ok =
      m &&
      f === `${m.id}.json` &&
      ID.test(m.id) &&
      typeof m.prefix === 'string' &&
      typeof m.dir === 'string' &&
      path.isAbsolute(m.dir) &&
      Array.isArray(m.attempts) &&
      m.attempts.every((a) => a && typeof a.name === 'string' && NAME.test(a.name) && typeof a.branch === 'string');
    if (!ok) continue;
    // The repository and its attempts may have been moved together since.
    const moved = typeof m.relDir === 'string' ? path.resolve(home, m.relDir) : m.dir;
    out.push({ ...layout(m, !fs.existsSync(m.dir) && fs.existsSync(moved) ? moved : m.dir), file: path.join(dir, f) });
  }
  return out;
}

/**
 * What of an attempt is still provably the fanout's own.
 * admin:  git's record of the worktree, if it carries our mark
 * linked: the folder is there and is that worktree
 * branch: the branch exists and carries our mark
 */
function proof(home, m, a) {
  const base = path.join(commonDir(home), 'worktrees');
  let admin = null;
  for (const d of quiet(() => fs.readdirSync(base)) || []) {
    if (readText(path.join(base, d, MARK)) === `${m.id}/${a.name}`) admin = path.join(base, d);
  }
  const dotGit = path.join(a.path, '.git');
  const link = admin && quiet(() => fs.lstatSync(dotGit).isFile()) ? /^gitdir: (.+)$/m.exec(readText(dotGit) || '') : null;
  // The link is compared by name, so that a repository that was moved still matches.
  const linked = Boolean(link && path.basename(link[1]) === path.basename(admin));
  const branch =
    gitTry(['config', '--get', `branch.${a.branch}.${MARK}`], { cwd: home }) === m.id &&
    gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${a.branch}`], { cwd: home }) !== null;
  return { admin, linked, branch, stale: linked && real(link[1]) !== real(admin) };
}

/**
 * Undo one fanout: its worktrees, its branches, its logs.
 * @returns {{ removed: { branch: string, path: string }[], failed: { branch: string, why: string }[], kept: string[], left: string[] }}
 */
function removeRun(home, m) {
  const res = { removed: [], failed: [], kept: [], left: [] };
  const ours = new Set(m.attempts.map((a) => a.branch));
  for (const a of m.attempts) {
    try {
      const p = proof(home, m, a);
      if (p.linked) {
        if (p.stale) {
          // The repository was moved: point the worktree and git at each other again.
          fs.writeFileSync(path.join(a.path, '.git'), `gitdir: ${p.admin}\n`);
          fs.writeFileSync(path.join(p.admin, 'gitdir'), path.join(a.path, '.git') + '\n');
        }
        // An agent may have left the worktree on a branch of its own making.
        const on = gitTry(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: a.path });
        if (on && !ours.has(on)) res.kept.push(on);
        git(['worktree', 'remove', '--force', a.path], { cwd: home });
      } else if (p.admin) {
        // The folder is gone, or is no longer this worktree: forget the
        // worktree, and leave whatever is at that path now.
        fs.rmSync(p.admin, { recursive: true, force: true });
        if (fs.existsSync(a.path)) res.left.push(a.path);
      }
      if (p.branch) git(['branch', '-D', a.branch], { cwd: home });
      quiet(() => fs.rmSync(a.log, { force: true }));
      if (p.admin || p.branch) res.removed.push({ branch: a.branch, path: a.path });
    } catch (e) {
      if (!(e instanceof GitError) && !e.code) throw e;
      res.failed.push({ branch: a.branch, why: e.message });
    }
  }
  if (!res.failed.length) {
    quiet(() => fs.rmSync(m.taskFile, { force: true }));
    rmdirIfEmpty(m.metaDir);
    // The folders the first fanout into this place had to create go with the last one.
    const meta = path.dirname(m.metaDir);
    const made = path.join(meta, 'made');
    let levels = 0;
    if ((quiet(() => fs.readdirSync(meta)) || []).join() === 'made') {
      levels = Number(readText(made)) || 0;
      quiet(() => fs.rmSync(made, { force: true }));
    }
    rmdirIfEmpty(meta);
    for (let d = m.dir; levels > 0 && !fs.existsSync(meta); levels--, d = path.dirname(d)) rmdirIfEmpty(d);
    quiet(() => fs.rmSync(m.file, { force: true }));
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
  // Two fanouts started in the same second must not share a record.
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const manifest = {
    ...layout(
      {
        id: `${stamp}-${crypto.randomBytes(3).toString('hex')}`,
        prefix,
        base: commit,
        relDir: path.relative(home, dir),
        attempts: o.agents.map((a) => ({ name: a.name, branch: `${prefix}${a.name}` })),
      },
      dir,
    ),
  };
  manifest.file = path.join(manifestDir(home), `${manifest.id}.json`);
  const plan = manifest.attempts.map((a, i) => ({ ...a, cmd: o.agents[i].cmd }));

  // Refuse before creating anything.
  if (fs.existsSync(dir) && !quiet(() => fs.statSync(dir).isDirectory())) throw new UsageError(`--dir: ${dir} is not a folder`);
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

  try {
    // The record goes first, so even an interrupted start can be cleaned up.
    fs.mkdirSync(path.dirname(manifest.file), { recursive: true });
    const { file, metaDir, taskFile, ...record } = manifest;
    fs.writeFileSync(file, JSON.stringify({ ...record, attempts: record.attempts.map((a) => ({ name: a.name, branch: a.branch })) }, null, 2), { flag: 'wx' });
    // Remember which folders did not exist, so that clean can remove them again.
    let levels = 0;
    for (let d = dir; !fs.existsSync(d) && path.dirname(d) !== d; d = path.dirname(d)) levels++;
    fs.mkdirSync(path.join(dir, META), { recursive: true });
    if (levels) fs.writeFileSync(path.join(dir, META, 'made'), `${levels}\n`);
    fs.mkdirSync(metaDir);
    fs.writeFileSync(taskFile, o.task.endsWith('\n') ? o.task : o.task + '\n');
    for (const p of plan) {
      git(['worktree', 'add', '--quiet', '-b', p.branch, p.path, commit], { cwd: home });
      git(['config', `branch.${p.branch}.${MARK}`, manifest.id], { cwd: home });
      fs.writeFileSync(path.join(git(['rev-parse', '--absolute-git-dir'], { cwd: p.path }), MARK), `${manifest.id}/${p.name}\n`);
    }
  } catch (e) {
    if (!(e instanceof GitError) && !e.code) throw e;
    const undo = removeRun(home, manifest);
    const state = undo.failed.length ? 'run "quorum-diff clean --yes" to remove what was started' : 'nothing was left behind';
    throw new UsageError(`could not create the attempts, ${state}: ${e.message}`);
  }

  log(`started ${plan.length} agent${plan.length > 1 ? 's' : ''} from ${commit.slice(0, 7)} in ${dir}`);
  const attempts = await Promise.all(
    plan.map(async (p) => {
      fs.writeFileSync(p.log, `$ ${p.cmd}\n\n`);
      const res = await exec(
        p.cmd,
        p.path,
        { QUORUM_TASK: o.task, QUORUM_TASK_FILE: manifest.taskFile, QUORUM_ATTEMPT: p.name },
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
  return { dir, base: commit, logs: manifest.metaDir, attempts };
}

/**
 * What clean would remove for a prefix: what is left of every recorded fanout
 * with that prefix, plus worktrees someone made by hand on a branch that
 * starts with it.
 */
export function findAttempts(cwd, prefix = 'attempt/') {
  if (!prefix) throw new UsageError('--prefix: must not be empty');
  const home = homeOf(cwd);
  const mainHead = gitTry(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: home });
  const describe = (branch, dir, there) => {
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
  const list = [];
  const covered = new Set();
  let records = 0; // fanouts of which only the record and logs are left
  for (const m of runs) {
    const before = list.length;
    for (const a of m.attempts) {
      const p = proof(home, m, a);
      if (p.linked) covered.add(real(a.path));
      if (p.admin || p.branch) list.push(describe(a.branch, a.path, p.linked));
    }
    if (list.length === before) records++;
  }
  const loose = listWorktrees(home).filter((w) => !w.main && w.branch && w.branch.startsWith(prefix) && !covered.has(real(w.path)));
  return { home, runs, loose, records, list: [...list, ...loose.map((w) => describe(w.branch, w.path, true))] };
}

/** Remove what findAttempts found. Uncommitted work and unmerged commits in them are lost. */
export function clean(found) {
  const res = { removed: [], failed: [], kept: [], left: [] };
  for (const m of found.runs) {
    const r = removeRun(found.home, m);
    for (const k of Object.keys(res)) res[k].push(...r[k]);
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
  return res;
}
