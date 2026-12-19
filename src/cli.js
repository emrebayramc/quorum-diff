import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { GitError, gitTry } from './git.js';
import { UsageError, resolveAttempts, resolveBase, collect } from './collect.js';
import { KINDS } from './analyze.js';
import { score, suggest } from './score.js';
import { runChecks } from './run.js';
import { writeConsensusBranch } from './consensus.js';
import { renderText } from './render/text.js';
import { renderMarkdown } from './render/markdown.js';
import { renderHtml } from './render/html.js';
import { checkText } from './render/common.js';
import { AGENTS, parseAgents, fanout, findAttempts, clean } from './fanout.js';

const HELP = `quorum-diff — N-way diff for parallel agent attempts

You gave the same task to several agents. Each one left a branch or a worktree.
quorum-diff lines the attempts up against their common base and tells you where
they agree, where only one of them did something, and where they disagree.

Usage
  quorum-diff [options] <attempt> <attempt> [<attempt>...] [-- <path>...]
  quorum-diff --worktrees [options]
  quorum-diff fanout --agents <list> [options] <task>    run the agents, then compare
  quorum-diff clean [--prefix <p>] [--yes]               remove fanout worktrees

An attempt is a branch, a commit, a branch glob ('attempt/*'), or the folder of
a git worktree. A folder is read as it is right now, uncommitted work included.

Options
  -b, --base <ref>           compare against this commit (default: the fork
                             point the attempts share)
      --worktrees            use every linked worktree of this repository
  -r, --run <cmd>            run a check (tests, build…) in each attempt
      --parallel             run the checks at the same time
      --timeout <seconds>    per-attempt limit for --run (default 600)
  -f, --format <fmt>         text (default), md or json
      --stat                 print only the summary and the files table, without
                             the regions (text and md)
      --html <file>          also write a self-contained HTML report
      --only <kinds>         comma list: ${KINDS.join(', ')}
      --all                  print unanimous regions in full
      --max-lines <n>        lines shown per version (default 30, 0 = no limit)
  -w, --ignore-whitespace    ignore whitespace when comparing lines
      --strict               compare exactly: by default, versions that differ
                             only in blank lines, or that insert the same lines
                             at different places, count as the same change
      --consensus-branch <name>
                             create a branch with only the agreed changes
      --threshold <level>    majority (default) or unanimous, for the branch
      --force                let --consensus-branch replace an existing branch
      --exit-code            exit 1 when any region is contested
      --no-color             plain output
  -h, --help
  -v, --version

Fanout
  quorum-diff fanout --agents claude,codex "Add retries to fetchJson"

  Creates one worktree and branch per agent from HEAD, runs the agents at the
  same time on the same task, then prints the comparison. Every option above
  also works here and applies to that comparison.

      --agents <list>        comma list; name:3 runs that agent three times.
                             Built in: ${Object.keys(AGENTS).join(', ')}
      --agent <name=cmd>     define or replace an agent command (repeatable).
                             The task is in $QUORUM_TASK and, as a file, in
                             $QUORUM_TASK_FILE
      --task-file <file>     read the task from a file instead of the argument
      --dir <folder>         where the worktrees go (default ../<repo>-attempts)
      --prefix <p>           branch prefix (default attempt/)
      --agent-timeout <min>  per-agent limit in minutes (default 30)
      --no-compare           stop after the agents finish

  quorum-diff clean lists the worktrees whose branch starts with the prefix;
  with --yes it removes them and their branches, uncommitted work included.

Region kinds
  unanimous   every attempt made the same change
  majority    more than half made the same change
  minority    a few made the same change, the rest left it alone
  solo        one attempt changed it
  contested   attempts changed it differently, with no majority

Examples
  quorum-diff attempt/claude attempt/codex attempt/gemini
  quorum-diff 'attempt/*' --run 'npm test' --html report.html
  quorum-diff --worktrees --format md | claude -p 'Pick the best attempt and say why'
`;

function version() {
  const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  return JSON.parse(fs.readFileSync(pkg, 'utf8')).version;
}

const FANOUT_OPTIONS = {
  agents: { type: 'string' },
  agent: { type: 'string', multiple: true },
  'task-file': { type: 'string' },
  dir: { type: 'string' },
  prefix: { type: 'string' },
  'agent-timeout': { type: 'string' },
  'no-compare': { type: 'boolean' },
  yes: { type: 'boolean' },
};

function parse(argv, extra = {}) {
  const split = argv.indexOf('--');
  const head = split < 0 ? argv : argv.slice(0, split);
  const pathspecs = split < 0 ? [] : argv.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: head,
    allowPositionals: true,
    options: {
      ...extra,
      base: { type: 'string', short: 'b' },
      worktrees: { type: 'boolean' },
      run: { type: 'string', short: 'r' },
      parallel: { type: 'boolean' },
      timeout: { type: 'string' },
      format: { type: 'string', short: 'f' },
      stat: { type: 'boolean' },
      html: { type: 'string' },
      only: { type: 'string' },
      all: { type: 'boolean' },
      'max-lines': { type: 'string' },
      'ignore-whitespace': { type: 'boolean', short: 'w' },
      strict: { type: 'boolean' },
      'consensus-branch': { type: 'string' },
      threshold: { type: 'string' },
      force: { type: 'boolean' },
      'exit-code': { type: 'boolean' },
      'no-color': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  return { values, positionals, pathspecs };
}

const number = (v, name, fallback) => {
  if (v === undefined) return fallback;
  const x = Number(v);
  if (!Number.isFinite(x) || x < 0) throw new UsageError(`${name}: expected a number, got ${v}`);
  return x;
};

/** Build the model shared by every output format. */
export async function build(cwd, specs, o = {}) {
  const key = o.ignoreWhitespace ? (s) => s.replace(/\s+/g, '') : (s) => s;
  const attempts = resolveAttempts(cwd, specs, { worktrees: o.worktrees });
  const base = resolveBase(cwd, attempts, o.base);
  const files = collect(cwd, base, attempts, { pathspecs: o.pathspecs, key, strict: o.strict });
  const scores = score(files, attempts.length);
  const model = { base, attempts, files, scores, checks: null, suggestion: null, key };
  if (o.run) {
    model.checks = await runChecks(cwd, attempts, o.run, {
      parallel: o.parallel,
      timeoutMs: o.timeoutMs,
      onStart: o.onCheckStart,
      onDone: o.onCheckDone,
    });
    model.command = o.run;
  }
  model.suggestion = suggest(scores, model.checks);
  return model;
}

/** Plain-data view of the model, safe to serialize. */
export function toJSON(model) {
  return {
    base: model.base,
    command: model.command,
    attempts: model.attempts.map((a, i) => ({
      id: a.id,
      name: a.name,
      spec: a.spec,
      kind: a.kind,
      commit: a.commit,
      dirty: a.dirty,
      ...model.scores.attempts[i],
      check: model.checks ? model.checks[i] : undefined,
    })),
    totals: model.scores.totals,
    agreement: model.scores.matrix,
    suggestion: model.suggestion && {
      pick: model.suggestion.pick === null ? null : model.attempts[model.suggestion.pick].id,
      why: model.suggestion.why,
    },
    files: model.files.map((f) => ({
      path: f.path,
      isNew: f.isNew,
      attempts: f.stats,
      regions: f.regions.map((r) => ({
        kind: r.kind,
        start: r.opaque || r.meta ? null : r.start + 1,
        end: r.opaque || r.meta ? null : r.end,
        aspect: r.meta, // 'name', 'mode' or 'eol' when the region is about the file itself, not its lines
        base: r.base,
        variants: r.variants.map((v) => ({
          attempts: v.attempts.map((i) => model.attempts[i].id),
          lines: v.lines,
          deleted: v.deleted,
          blob: v.blob,
          blankLinesDiffer: v.cosmetic,
          elsewhere: v.elsewhere && v.elsewhere.map((e) => ({ attempts: e.attempts.map((i) => model.attempts[i].id), line: e.line })),
        })),
        untouched: r.untouched.map((i) => model.attempts[i].id),
        skeleton: r.skeleton,
        opaque: r.opaque,
      })),
    })),
  };
}

/** Checks shared by every command that prints a comparison. */
function viewOptions(values) {
  const format = values.format || 'text';
  if (!['text', 'md', 'json'].includes(format)) throw new UsageError(`--format: expected text, md or json, got ${format}`);
  const threshold = values.threshold || 'majority';
  if (!['majority', 'unanimous'].includes(threshold)) throw new UsageError(`--threshold: expected majority or unanimous, got ${threshold}`);
  let only = null;
  if (values.only) {
    only = new Set(values.only.split(',').map((s) => s.trim()).filter(Boolean));
    for (const k of only) if (!KINDS.includes(k)) throw new UsageError(`--only: unknown kind ${k}. Kinds: ${KINDS.join(', ')}`);
  }
  return { format, threshold, only, maxLines: number(values['max-lines'], '--max-lines', undefined) };
}

/** Compare the given attempts and write every requested output. Returns the exit code. */
async function compare(cwd, specs, values, pathspecs, io) {
  const { stdout, stderr } = io;
  const { format, threshold, only, maxLines } = viewOptions(values);
  const model = await build(cwd, specs, {
    base: values.base,
    worktrees: values.worktrees,
    pathspecs,
    ignoreWhitespace: values['ignore-whitespace'],
    strict: values.strict,
    run: values.run,
    parallel: values.parallel,
    timeoutMs: number(values.timeout, '--timeout', 600) * 1000,
    onCheckStart: (a) => stderr.write(`running check in ${a.id} ${a.name}…\n`),
    onCheckDone: (a, c) => stderr.write(`  ${a.id} ${a.name}: ${checkText(c)}${c.temp ? ' (temporary checkout)' : ''}\n`),
  });

  const baseTree = gitTry(['rev-parse', `${model.base.commit}^{tree}`], { cwd });
  for (const a of model.attempts) {
    if (a.kind === 'ref' && a.dir && gitTry(['status', '--porcelain'], { cwd: a.dir })) {
      stderr.write(`note: ${a.name} has uncommitted changes in ${a.dir}; pass that folder instead of the branch to include them\n`);
    }
    if (a.tree === baseTree) stderr.write(`note: ${a.name} is identical to the base\n`);
  }
  if (model.checks && model.checks.some((c) => c.temp)) {
    stderr.write('note: some checks ran in a temporary checkout without installed dependencies; pass worktree folders to run in place\n');
  }

  const view = { only, all: values.all, stat: values.stat, key: model.key, maxLines };
  if (format === 'json') stdout.write(JSON.stringify(toJSON(model), null, 2) + '\n');
  else if (format === 'md') stdout.write(renderMarkdown(model, view) + '\n');
  else {
    const color = !values['no-color'] && !process.env.NO_COLOR && Boolean(stdout.isTTY);
    stdout.write(renderText(model, { ...view, color }) + '\n');
  }

  if (values.html) {
    fs.writeFileSync(path.resolve(cwd, values.html), renderHtml(model, { key: model.key }));
    stderr.write(`wrote ${values.html}\n`);
  }
  if (values['consensus-branch']) {
    const res = writeConsensusBranch(cwd, model, values['consensus-branch'], { threshold, force: values.force });
    stderr.write(`created branch ${values['consensus-branch']} at ${res.commit.slice(0, 7)} (${res.files} file${res.files === 1 ? '' : 's'} with agreed changes)\n`);
  }
  return values['exit-code'] && model.scores.totals.contested > 0 ? 1 : 0;
}

async function fanoutCommand(argv, cwd, io) {
  const { values, positionals, pathspecs } = parse(argv, FANOUT_OPTIONS);
  if (values.help) {
    io.stdout.write(HELP);
    return 0;
  }
  viewOptions(values); // fail on a bad option before any agent is started
  let task = positionals.join(' ');
  if (values['task-file']) {
    if (task) throw new UsageError('fanout: give the task as an argument or with --task-file, not both');
    try {
      task = fs.readFileSync(path.resolve(cwd, values['task-file']), 'utf8');
    } catch (e) {
      throw new UsageError(`--task-file: ${e.message}`);
    }
  }
  if (!task.trim()) throw new UsageError('fanout: no task given. Usage: quorum-diff fanout --agents <list> "<task>"');

  const agents = parseAgents(values.agents, values.agent);
  if (agents.length < 2 && !values['no-compare']) {
    throw new UsageError('fanout: one agent leaves nothing to compare. Name two or more, repeat one with name:3, or pass --no-compare.');
  }
  const res = await fanout(cwd, {
    task,
    agents,
    dir: values.dir,
    prefix: values.prefix,
    base: values.base,
    timeoutMs: number(values['agent-timeout'], '--agent-timeout', 30) * 60_000,
    log: (line) => io.stderr.write(line + '\n'),
  });
  const idle = res.attempts.filter((a) => !a.changed);
  for (const a of idle) io.stderr.write(`note: ${a.name} changed nothing; see ${a.log}\n`);
  io.stderr.write(`logs and worktrees are in ${res.dir}; remove them with: quorum-diff clean${values.prefix ? ` --prefix ${values.prefix}` : ''}\n`);
  if (values['no-compare']) return 0;
  io.stderr.write('\n');
  // The base is where the agents started, which is the fork point they share.
  return compare(cwd, res.attempts.map((a) => a.path), { ...values, base: undefined, worktrees: false }, pathspecs, io);
}

function cleanCommand(argv, cwd, io) {
  const { values, positionals } = parse(argv, FANOUT_OPTIONS);
  if (values.help) {
    io.stdout.write(HELP);
    return 0;
  }
  if (positionals.length) throw new UsageError('clean takes no arguments; use --prefix to choose which attempts');
  const prefix = values.prefix ?? 'attempt/';
  const found = findAttempts(cwd, prefix);
  if (!found.length) {
    io.stdout.write(`no worktrees on a branch starting with ${prefix}\n`);
    return 0;
  }
  if (!values.yes) {
    io.stdout.write(`would remove ${found.length} worktree${found.length > 1 ? 's' : ''} and their branches:\n`);
    for (const a of found) io.stdout.write(`  ${a.branch}  ${a.path}${a.dirty ? '  (has uncommitted work)' : ''}\n`);
    io.stdout.write('run again with --yes to remove them. Uncommitted work in them is lost.\n');
    return 0;
  }
  for (const a of clean(cwd, found)) io.stdout.write(`removed ${a.branch}  ${a.path}\n`);
  return 0;
}

export async function main(argv, io = {}) {
  const out = { stdout: io.stdout || process.stdout, stderr: io.stderr || process.stderr };
  const cwd = io.cwd || process.cwd();
  try {
    if (argv[0] === 'fanout') return await fanoutCommand(argv.slice(1), cwd, out);
    if (argv[0] === 'clean') return cleanCommand(argv.slice(1), cwd, out);
    const { values, positionals, pathspecs } = parse(argv[0] === 'compare' ? argv.slice(1) : argv);
    if (values.help) {
      out.stdout.write(HELP);
      return 0;
    }
    if (values.version) {
      out.stdout.write(version() + '\n');
      return 0;
    }
    if (!positionals.length && !values.worktrees) {
      out.stderr.write(HELP);
      return 2;
    }
    return await compare(cwd, positionals, values, pathspecs, out);
  } catch (e) {
    if (e instanceof UsageError || e instanceof GitError || e.code?.startsWith?.('ERR_PARSE_ARGS')) {
      out.stderr.write(`quorum-diff: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}
