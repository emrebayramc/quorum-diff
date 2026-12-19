# quorum-diff

**N-way diff for parallel coding-agent attempts.**

You gave the same task to three agents, each in its own branch or worktree. Now you have three diffs, and `git diff` only compares two things at a time.

`quorum-diff` lines all the attempts up against their common base and sorts every changed region by how much the attempts agree on it:

| kind | meaning | what to do |
|---|---|---|
| **unanimous** | every attempt made the same change | skim |
| **majority** | more than half made the same change | skim, and note who didn't |
| **minority** | a few made the same change, the rest left it alone | decide if it's needed |
| **solo** | one attempt changed it | needed, or scope creep? |
| **contested** | attempts changed it differently, no majority | this is the real decision |

You review the disagreement once instead of reading N diffs.

It is deterministic: no model calls, no API keys, no dependencies. Just Node and git.

## Example

Three agents were asked to add retries to `fetchJson`. `gemini` hasn't even committed yet.

```console
$ quorum-diff --worktrees --run 'node --test'

quorum-diff  3 attempts against fork point 5a5b29a

     attempt   files  lines   check                agrees  vs majority  solo
  A  claude    4      +41 -6  pass 215ms           47%     0            0
  B  codex     2      +28 -8  fail (exit 1) 147ms  30%     2            2
  C  gemini *  5      +44 -6  pass 215ms           40%     1            1
  * includes uncommitted work

  Suggested starting point: A claude — passes the check, closest to the other
  attempts (47% agreement), never goes against the majority

  9 changed regions: 1 contested · 3 solo · 3 majority · 2 unanimous

  files
                     A  B  C
  README.md          M  ·  M  1 majority
  docs/retries.md    ·  ·  A  1 solo
  src/http.js        M  M  M  2 solo · 1 majority · 1 unanimous
  src/retry.js       A  A  A  1 contested · 1 unanimous
  test/http.test.js  M  ·  M  1 majority

CONTESTED (1) the attempts disagree here: this is a decision to make

  src/retry.js (new file, near line 11)  A vs B vs C
  ┌ A claude
  │ +      await sleep(baseDelayMs * 2 ** attempt);
  ├ B codex
  │ +      await sleep(baseDelayMs * (attempt + 1));
  ├ C gemini
  │ +      await sleep(Math.min(baseDelayMs * 2 ** attempt, 2000) + Math.random() * 10);
  └

SOLO (3) only one attempt did this: needed, or scope creep?

  src/http.js:3  B  (untouched: A C)
  ┌ B codex
  │ -const DEFAULT_TIMEOUT_MS = 5000;
  │ +const DEFAULT_TIMEOUT_MS = 10000;
  └

  src/http.js:16  B  (untouched: A C)
  ┌ B codex
  │ -  return url.toString();
  │ +  return url;
  └
  …

MAJORITY (3) most attempts made the same change

  src/http.js:5-10  A B vs C
  ┌ A B claude, codex
  │ …
  ├ C gemini  · shown against A B
  │        const err = new Error(`GET ${url} failed with ${res.status}`);
  │ -      err.retryable = res.status >= 500 || res.status === 429;
  │ +      err.retryable = res.status >= 500;
  │        throw err;
  └
  …
```

In about twenty lines you learn that the three attempts built the same thing, that the only open design question is the backoff formula and whether to retry on 429, and that `codex` slipped in two changes nobody asked for, one of which breaks a test.

Reproduce it with `npm run demo`, which builds that repository in a temp folder.

`--html report.html` writes the same comparison as a single self-contained page, with the versions side by side and the files that need a decision first:

![The HTML report: one card per attempt, the agreement matrix, the files table, and the contested region with three versions side by side](docs/report.png)

## Install

Requires Node 18.3+ and git. There is nothing to build.

```bash
npx github:emrebayramc/quorum-diff --help
```

Or clone it and link the command:

```bash
git clone https://github.com/emrebayramc/quorum-diff && cd quorum-diff && npm link
```

It is not published to the npm registry yet.

## Usage

```
quorum-diff [options] <attempt> <attempt> [<attempt>...] [-- <path>...]
quorum-diff --worktrees [options]
quorum-diff fanout --agents <list> [options] <task>
quorum-diff clean [--prefix <p>] [--yes]
```

An attempt is any of:

- a branch or commit: `attempt/claude`, `a1b2c3d`
- a branch glob: `'attempt/*'`
- the folder of a git worktree: `../wt/codex`. A folder is read **as it is right now**, including staged, unstaged and untracked files, so agents don't have to commit first. The folder's index and files are not touched.
- `--worktrees`: every linked worktree of the repository

The base defaults to the fork point the attempts share (`git merge-base --octopus`). Override it with `--base`.

| option | |
|---|---|
| `-b, --base <ref>` | compare against this commit |
| `--worktrees` | use every linked worktree as an attempt |
| `-r, --run <cmd>` | run a check (tests, build, lint) in each attempt and show pass/fail |
| `--parallel` | run the checks at the same time |
| `--timeout <seconds>` | per-attempt limit for `--run` (default 600) |
| `-f, --format <fmt>` | `text` (default), `md` or `json` |
| `--stat` | print only the summary and the files table, without the regions (`text` and `md`) |
| `--html <file>` | also write a self-contained HTML report with the versions side by side |
| `--only <kinds>` | show only these kinds, e.g. `--only contested,solo` |
| `--all` | print unanimous regions in full |
| `--max-lines <n>` | lines shown per version (default 30, `0` for no limit) |
| `-w, --ignore-whitespace` | ignore whitespace when comparing lines |
| `--strict` | compare exactly: don't group versions that differ only in blank lines or in where the same lines were inserted |
| `--consensus-branch <name>` | create a branch that holds only the agreed changes |
| `--threshold <level>` | `majority` (default) or `unanimous`, for the consensus branch |
| `--force` | let `--consensus-branch` replace an existing branch |
| `--exit-code` | exit 1 when any region is contested |

### fanout: run the agents too

```bash
quorum-diff fanout --agents claude,codex,agy --run 'npm test' --html report.html \
  "Add retries with backoff to fetchJson. Run the tests."
```

`fanout` creates one worktree and one branch per agent from `HEAD`, starts the agents at the same time on the same task, waits, and prints the comparison. Every option in the table above also works here and applies to that comparison.

| option | |
|---|---|
| `--agents <list>` | comma list of agents to run. `claude:3` runs that agent three times |
| `--agent <name=cmd>` | define an agent, or replace a built-in command (repeatable) |
| `--task-file <file>` | read the task from a file instead of the argument |
| `--dir <folder>` | where the worktrees go (default `../<repo>-attempts`) |
| `--prefix <p>` | branch prefix (default `attempt/`) |
| `-b, --base <ref>` | start the agents from this commit instead of `HEAD` |
| `--agent-timeout <min>` | per-agent limit in minutes (default 30). The agent and everything it started are stopped |
| `--no-compare` | stop after the agents finish |

Three agents have a built-in command:

| name | command |
|---|---|
| `claude` | `claude -p "$QUORUM_TASK" --permission-mode acceptEdits` |
| `codex` | `codex exec --sandbox workspace-write "$QUORUM_TASK"` |
| `agy` | `agy -p "$QUORUM_TASK" --mode auto --sandbox` |

Anything else that can run without a terminal works through `--agent`. The command runs in the attempt's worktree with the task in `$QUORUM_TASK` and, as a file, in `$QUORUM_TASK_FILE`. The task is never pasted into the command line, so quotes and `$` in it are safe:

```bash
quorum-diff fanout --agent mine='my-agent --prompt-file "$QUORUM_TASK_FILE"' --agents mine:2,claude "…"
```

Each agent's output goes to `<dir>/<name>.log`. Agents don't need to commit: the comparison reads the worktrees as they are.

**The agents edit files and run commands on your machine**, with whatever permissions their own command line gives them. The built-in commands allow edits inside the worktree and nothing broader. Read a command before you pass it to `--agent`.

When you are done, `quorum-diff clean` lists the worktrees whose branch starts with the prefix, and `quorum-diff clean --yes` removes them and their branches. Uncommitted work in them is lost, so merge or cherry-pick what you want first.

## Recipes

**Same agent, several runs.** Disagreement between runs of one model is a good signal for where the task was underspecified:

```bash
quorum-diff fanout --agents claude:3 --run 'npm test' "Add retries with backoff to fetchJson."
```

**Compare attempts you already have.** Other tools, or you, may have created the branches or worktrees:

```bash
quorum-diff 'attempt/*' --run 'npm test' --html report.html
quorum-diff --worktrees
```

**Let an agent be the judge, with evidence.** The Markdown report is compact and names every disagreement, so a judge doesn't have to read N full diffs:

```bash
quorum-diff --worktrees --run 'npm test' --format md \
  | claude -p "These are parallel attempts at one task. Pick one to merge, and list which solo and contested regions from the others are worth porting over."
```

**Start from what they agree on.** `--consensus-branch` builds a commit on top of the base containing only the unanimous and majority regions. Contested and one-off changes are left as they were in the base:

```bash
quorum-diff 'attempt/*' --consensus-branch agreed
git diff main agreed
```

Treat that branch as a starting point. It can be incomplete in exactly the places where the attempts disagreed, so it may not build. Renames, file modes and a file's final newline follow the same rule as content: they change on the branch when enough attempts changed them the same way.

**Gate a script on disagreement.**

```bash
quorum-diff 'attempt/*' --exit-code --only contested || echo "needs a human"
```

**Use it from code.** `--format json` gives every region with its base text, each version, and who produced it.

## How it works

1. Every attempt is resolved to a git tree. For a worktree folder that means a snapshot of the working directory made through a throwaway index file, so nothing in the folder changes.
2. Each attempt is diffed against the base with a built-in Myers line diff.
3. Edits from all attempts that overlap or touch in the base file are clustered into one **region**, the same way a merge decides what conflicts.
4. For each region, every attempt's resulting text is compared. Attempts that end up with identical text form a group, and the group sizes give the kind. Two attempts that reach the same text through differently shaped edits still count as agreeing.
5. Files that several attempts created with different content have no base to align on, so the lines they all share are used as a stand-in base and the differences are aligned against that.
6. Two kinds of difference are not treated as disagreement, because a reviewer wouldn't either (`--strict` turns both off):
   - versions that differ only in blank lines are one version;
   - the same lines inserted a few lines apart (a new entry two lines further down a list, an early return before or after a blank line) are one change. The report says who placed it where. This applies only within three lines, and never to very short lines such as `}`: the same line added to two different blocks of a file is two changes.
7. A file's name, its mode and whether it ends with a newline are compared the same way. Each one that some attempt changed is a region of its own (`path (file name)`, `path (file mode)`, `path (end of file)`), so three attempts that rename a file to three different names show up as contested.

When a version is mostly the same as the most supported one, it is shown as a diff against that version instead of against the base, so the actual disagreement stands out.

**Agreement** between two attempts is the share of regions where both made the same change, out of the regions either of them touched. Every region counts the same, so one long free-form addition (each attempt's own new test, say) doesn't drown out everything else. The **suggested starting point** is the attempt the others agree with most, among those that pass `--run` if you gave one.

## What it does not do

- **It compares text, not meaning.** Two attempts that do the same thing with different variable names are contested. That's usually still worth a look, but it is not a semantic judgment.
- **Nearby is not the same.** If one attempt adds its README row one line above where the others add theirs, with different wording, that shows as a solo change next to a contested one, not as a single three-way disagreement.
- **Agreement is not correctness.** Agents can share a mistake, and the lone dissenter can be the one that read the spec. The suggestion is a heuristic for where to start reading.
- Attempts must be branches or worktrees of one repository. Separate clones are not supported.
- Binary files, symlinks, submodules and files over 1 MB are compared as a whole.
- Files in a legacy encoding (Latin-1, Windows-1252) are compared and written back byte for byte, and shown as Latin-1.
- Two branches that point at the same commit are two attempts. The same branch named twice is one.
- A check started with `--run` for a branch that is not checked out anywhere, or whose checkout has uncommitted edits, runs in a temporary checkout of the commit, which has no installed dependencies. Pass worktree folders to run checks in place, uncommitted work included.
- Not tested on Windows.

## Field test

The first real run used three agent CLIs on their default models (Claude Code, Codex and Antigravity's `agy`), each given the same task on this repository in its own worktree: add a `--stat` flag. All three finished without committing and all three passed the test suite, so `--run` could not separate them. The report came back as:

```
10 changed regions: 3 contested · 2 solo · 5 unanimous
```

The five unanimous regions were the implementation: all three wrote the same early return in both renderers and the same option declaration. The contested and solo regions were the help text, the README row, and three differently written tests, which is where the attempts actually differ.

That run is also why blank-line and placement differences are folded by default. Before that change the same three attempts scored 5% agreement, because two of them put the identical line one position apart.

## Development

```bash
npm test        # node --test, no dependencies
npm run demo    # builds a sample repository and runs quorum-diff on it
```

The suite includes a randomized test that builds git repositories with random edits and checks that the analysis rebuilds every attempt's files exactly and that a majority always wins the consensus branch. Run more of it with `QD_FUZZ_ROUNDS=200 QD_FUZZ_SEED=7 node --test test/fuzz.test.js`.

## License

MIT
