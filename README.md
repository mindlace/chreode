# chreode

## Why this exists

A _chreode_ (Waddington) is the canalized valley a developing system rolls
down: perturb it and it returns to the path, because the landscape is shaped
to select for it. Carcinization is the same idea seen from the outside —
independent lineages converging on the same form because the selective
pressure is consistent.

Agent-written software needs both. An agent will produce _something_ for any
prompt; whether the codebase drifts toward the shape you want depends on
whether the feedback it receives is **deterministic, selective, and
unavoidable**:

- **Deterministic** — the same change gets the same verdict, every time, on
  any machine. No "it passed when I re-ran it". One exception: a step that
  failed alongside other work is rerun once alone, and a pass is recorded as a
  flake.
- **Selective** — the feedback discriminates: a change that weakens the
  codebase fails, and says why, in terms the agent can act on.
- **Unavoidable** — the agent cannot route around it: no wrapping the gate in
  `| tail`, no running a hand-picked subset and calling it green, no merging
  without the gate's status.

chreode packages a working implementation of that landscape, extracted from a
production codebase where agents write most of the code. It is a set of
layers; the **gate** (`chreode signoff`) is the terminal one, and it is only as
good as the layers feeding it (lint rules, e2e coverage, visual checks, the
guardrail hooks). This spec covers the core — the gate and its plumbing — and
names the later layers so the structure has room for them.

## Install

```bash
npm install --save-dev @mindlace/chreode
```

Requires Node ≥ 22.24 (not 24.1 or 24.2, whose module hooks crash npm), `git`, and an authenticated [`gh`](https://cli.github.com/).

## Usage

Add `chreode.config.ts` at the repo root (see below), then:

```bash
npx chreode signoff            # merge origin/main, run what changed, push, post the status
npx chreode signoff --dry-run  # merge, then print the plan and stop
npx chreode check              # run the steps your changes need, without merging or pushing
npx chreode run -- <command>   # run one heavy command through the test queue
npx chreode wait <job>         # watch a job again; its stored output is printed from the start
npx chreode cancel <job>       # cancel a job
npx chreode jobs               # this worktree's active jobs; --all lists every job
npx chreode status             # what is running and what is waiting, with each wait reason
npx chreode protect            # require the status on main (idempotent); --dry-run previews
npx chreode flake-report       # report logged flakes to GitHub issues (signoff does this itself)
npx chreode burn-in --base <sha> --head <sha>  # run changed test files N times, retries off
npx chreode timing-check        # fail on timing crutches the branch adds to tests
npx chreode install             # set a repo up: wrap-scripts, hook install, then protect
npx chreode wrap-scripts        # send package.json scripts that run a mediated program through the queue
npx chreode hook install        # add the chreode hooks to .claude/settings.json
npx chreode hook                # the hook itself; Claude Code runs it
npx chreode scheduler report    # throughput, waits and reruns, from the scheduler's log
npx chreode scheduler replay --policy <name>  # compare a policy with the recorded decisions
npx chreode scheduler stop      # stop the scheduler
```

Wire them into `package.json` as `"signoff": "chreode signoff"` and
`"branch-protection": "chreode protect"`. Run signoff instead of pushing: it pushes for you.
Signoff is a job: the command submits it and watches it, and the work carries on if the
command is killed.

### `chreode signoff`

1. **Preconditions**: clean tree, a branch (not detached, not the base branch), not behind its
   upstream, `gh auth status` ok, `git config user.email` set.
2. **Merge** `origin/<baseBranch>` (unless `--no-merge`). A conflict exits 1 and leaves the
   merge in progress. When the merge changed the branch, `afterMerge` runs and the config is
   reloaded, so a merged-in `chreode.config.ts` governs the rest of the run.
3. **Base**: `--base`, else the nearest commit on the branch carrying a `refs/notes/chreode`
   note (the last successful signoff), else the merge-base with `origin/<baseBranch>`.
4. **Plan**: changed paths (both sides of renames, deletions included) → triggers (first
   matching rule; a path no rule matches fires every trigger, unless it is a version-only
   `package.json` / `package-lock.json` bump, which fires `versionBumpTriggers`, or a dependency
   change, which runs the steps that [use what changed](#recorded-packages)) → steps (`when`,
   `if`, `--skip`, `supersededBy`). The plan and every skipped step's reason are printed.
5. **Run** the steps in order. Each step waits for a grant from the machine's scheduler,
   which runs work from every chreode repo side by side when the machine can carry it. A
   step that fails alongside other work is rerun once alone. Each step runs in its own
   process group with a hard timeout; policed steps fail on unexpected stderr. Children see
   `CHREODE_SIGNOFF=1`.
6. **Tail**: refuse if the steps changed the checkout; push; post `<statusContext>` = success
   naming the signer and disclosing any `--skip`'d steps, stderr waived by `--allow-stderr`,
   and `base=<ref>` for `--base`; write the note. A partial run (any of those three) writes
   no note, so it never becomes the incremental base: the next signoff diffs from the last
   full one and re-plans what was skipped.

| Flag                | Env                      | Effect                                                                                                                       |
| ------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `--full`            | `CHREODE_FULL=1`         | Ignore the incremental base; run every step                                                                                  |
| `--dry-run`         |                          | Merge and run `afterMerge`, then print the plan and stop without running steps; add `--no-merge` for a side-effect-free look |
| `--no-merge`        | `CHREODE_NO_MERGE=1`     | Do not merge `origin/<baseBranch>` first                                                                                     |
| `--no-push`         | `CHREODE_NO_PUSH=1`      | Do not push (the commit must already be on origin)                                                                           |
| `--allow-stderr`    | `CHREODE_ALLOW_STDERR=1` | Downgrade policed stderr to a warning (named in the status; no note)                                                         |
| `--base <ref>`      |                          | Diff from this ref (named in the status; no note)                                                                            |
| `--skip <label>`    |                          | Skip a planned step (repeatable; named in the status; no note)                                                               |
| `--config <path>`   |                          | Config file (default `<repo root>/chreode.config.ts`)                                                                        |
| `--json`            |                          | Print the run report as JSON: the exit code and one result per step                                                          |
| `--wait <duration>` |                          | Stop watching after this long (`30s`, `5m`, `2h`, `1d`) and exit `75`; the job carries on                                    |
| `--no-detach`       |                          | Do the work in this process instead of submitting a job                                                                      |

Exit codes: `0` signed off, already signed off, or dry run; `75` still pending when `--wait`
ran out; `130` cancelled; `1` anything else, a lost job included.

The scheduler holds the lock at `$TMPDIR/chreode-signoff.lock` while it lives. A run that
cannot reach a scheduler takes the same lock and runs its steps one at a time, waiting up to
an hour. `CHREODE_LOCK_PATH` moves the lock and, set by itself, also turns the scheduler off;
it is for test isolation only. `CHREODE_NO_SCHEDULER=1` and a set `CI` turn the scheduler off
as well. The rest is in [docs/scheduler.md](docs/scheduler.md).

### `chreode protect`

`PUT`s branch protection on `<baseBranch>` requiring `<statusContext>` (strict), with admins
enforced, linear history, PRs required (0 approvals, stale reviews dismissed), and `PATCH`es
the repo to squash-only merges that delete head branches. Override either payload under
`protection` in the config. `--repo owner/name` targets another repo; `--dry-run` prints the
payloads.

## Test queue

Every chreode repo on the machine shares one scheduler. `signoff`, `check` and `run` each run
as a job, and the steps of a job ask the scheduler for a turn. The scheduler runs work side by
side when the machine can carry it. Setting a repo up, the commands, tuning, and what to do
when it goes wrong are in [docs/scheduler.md](docs/scheduler.md).

## Flakes

A test that fails and then passes on retry is a flake, and a flake is a bug. So is a step
that fails alongside other work and passes when rerun alone. chreode records each one, files
it as a GitHub issue, and fails signoff when the same flake keeps coming back. The doctrine
and the fix playbook are in [docs/flakes.md](docs/flakes.md).

**1. Record.** Give your runners at least one retry locally and register the reporters. They record a
test that passes on a retry, so with retries off no retry flake is recorded.
A load flake needs no retry setting. Both take
`{ kind?, projects? }`: `kind` (a string, or `(project) => string`) is the issue-title bucket
(default `'e2e'` for Playwright, the project name or `'unit'` for vitest); `projects` limits
recording to those runner projects.

```ts
// playwright.config.ts
export default defineConfig({
  retries: 1,
  use: { trace: 'retain-on-failure' }, // 'on-first-retry' records no trace of the failed attempt
  reporter: [['list'], ['@mindlace/chreode/reporters/playwright']]
});
```

```ts
// vitest.config.ts (reporters are root-level only; keep 'default' explicit, see below)
import VitestFlakeReporter from '@mindlace/chreode/reporters/vitest';

export default defineConfig({
  test: { retry: 1, reporters: ['default', new VitestFlakeReporter()] }
});
```

Events go to `.chreode/flakes.jsonl` (signoff tells each step the absolute path in
`CHREODE_FLAKE_LOG`, and the sha under test in `CHREODE_HEAD`). Add `.chreode/` to
`.gitignore`; when `flakes` is configured, signoff refuses to run otherwise. Registering the
reporters without a `flakes` block just accumulates events in `.chreode/flakes.jsonl`, unreported.
Filed issues carry the Playwright trace's local path, valid until the next Playwright run wipes
`test-results/`, not the trace itself. `playwright` and `vitest` are optional peer
dependencies: the reporters import only their types.

**2. Ledger.** Add `flakes: {}` to the config. After the steps, pass or fail, signoff gives
each flaking test one open issue labelled `flake` (the label is created if missing) and adds an
occurrence comment each time it recurs. At `threshold` occurrences (default 3) signoff fails,
any run that sees that flake again fails, listing the issue URLs in its failure output (no
commit status is posted), until the flake is fixed or its issue is labelled `snoozeLabel`
(default `flake-snoozed`). A run that sees no flake events is silent. A GitHub error is a
warning: the events not yet recorded stay in the log for the next run.
`chreode flake-report` runs the same report outside signoff and exits 1 on escalation.

**3. Burn-in.** `burnInStep({ when, timeoutMs? })` adds a step that runs every test file changed since the base
`repeats` times with retries off, so a new flake fails before it lands rather than after three
victims. Pass your test steps' triggers as `when`, and place it after them. Its stderr is policed like a
test step's, so it needs the same `stderrAllowlist` entries:

```ts
import { burnInStep, defineConfig } from '@mindlace/chreode';

export default defineConfig({
  steps: [
    { label: 'test:unit', run: 'npm run test:unit', when: ['unit'], policeStderr: true },
    { label: 'test:e2e', run: 'npm run test:e2e', when: ['e2e'], policeStderr: true },
    burnInStep({ when: ['unit', 'e2e'] }) // timeoutMs defaults to 10 minutes
  ],
  flakes: {}, // threshold: 3, snoozeLabel: 'flake-snoozed', playbookUrl: chreode's docs/flakes.md on GitHub
  burnIn: {
    repeats: 5, // default
    maxFiles: 12, // default; the overflow is listed, never silently dropped
    runners: [
      {
        name: 'e2e',
        match: 'e2e/**/*.spec.ts',
        ignore: 'e2e/helpers/**',
        // Pin a project: --repeat-each multiplies across every project otherwise.
        command: (files, n) =>
          `npx playwright test --project chromium --repeat-each=${n} --retries=0 ${files.join(' ')}`
      },
      {
        name: 'unit',
        match: 'src/**/*.spec.ts',
        // vitest has no --repeat-each: return one invocation per repeat.
        command: (files, n) =>
          Array.from({ length: n }, () => `npx vitest --run --retry=0 ${files.join(' ')}`)
      }
    ]
  }
});
```

A changed file goes to the first runner that matches it and does not `ignore` it; files no
runner takes are not burned in, and deleted files never are. Commands run from the repo root
with inherited output; the first failure fails the step and names the files and the command.

**4. Timing check.** `timingStep({ when, timeoutMs? })` adds a step (label `timing`, stderr policed)
that fails when a branch adds a timing crutch to a test. Place it with the test steps; it runs only
when there is a range to check. It reads the lines added in `origin/<baseBranch>...HEAD`, so legacy
code never blocks a merge and an edit that only reformats a line is quiet. It runs no tests. Four
rules, each with a stable id:

- `fixed-wait`: a new `waitForTimeout(`, a `setTimeout` promise (including an awaited
  `node:timers/promises` `setTimeout(<ms>)`), or a `sleep(`/`delay(`/`wait(<n>)` helper call.
  Calls under fake timers are not flagged.
- `timeout-raise`: a test or config timeout set higher than the value it replaces, or set where
  none was removed. A type annotation (`timeout: number`) sets nothing and is not flagged.
- `retries-raise`: `retries`/`retry` raised above both the old value and 1. Retries up to 1 are
  never flagged, so turning on flake telemetry (`retries: 1`) needs no exemption; raising retries
  above 1 is flagged. `retry: false` counts as 0; `retry: true` (unlimited) is flagged.
- `skip`: a new unconditional `test.skip(`, `it.skip(`, `describe.skip(`, `test.fixme(`, `xit(` or
  `xdescribe(` (a literal `true` condition counts as unconditional). A conditional platform gate
  such as `test.skip(browserName === 'webkit', '…')` is not.

Lines are compared per hunk, so moved code counts as new: a renamed or moved file is read as added
in full, and a block moved far within a file reads as removed in one place and added in another.
Legacy crutches in moved code are checked again. Defining a `sleep`/`delay` helper in test code is
itself flagged, at the definition as well as at each call.

```ts
import { defineConfig, timingStep } from '@mindlace/chreode';

export default defineConfig({
  steps: [
    { label: 'test', run: 'npm test', when: ['test'], policeStderr: true },
    timingStep({ when: ['test'] }) // timeoutMs defaults to 10 minutes
  ],
  timing: {
    // match: test files and test configs; the default covers *.spec.*, *.test.*, e2e/, tests/, test/
    perf: ['**/*.perf.*', '**/perf/**', '**/*.bench.*', '**/bench/**'], // default; never checked
    disable: [], // rule ids to turn off: 'fixed-wait' | 'timeout-raise' | 'retries-raise' | 'skip'
    allow: [
      {
        path: 'e2e/legacy/**',
        rule: 'fixed-wait',
        pattern: /waitForTimeout\(250\)/, // optional: narrows the entry to matching lines
        reason: 'animation has no observable end state' // required
      }
    ]
  }
});
```

Performance tests are exempt by path (`timing.perf`); everything else needs a reviewed
`timing.allow` entry with a `reason`. `timing.disable` turns a rule off for the whole repo, so it
is an exemption too; like `perf`, it is visible in the review of `chreode.config.ts`, not in the
step's output. There are no inline comments to opt out: editing `chreode.config.ts` is the
reviewed change. Every `allow` entry used is printed with its reason, pass or fail.

## Recorded packages

Signoff can record which npm packages each step uses, so that a lockfile change runs only the steps
it affects.

`chreode install` turns this on by creating `chreode.deps.json`, and adds that file to
`.prettierignore` if the repo uses prettier. It needs an npm `package-lock.json` at the repo root
(lockfileVersion 2 or later) and no workspaces; other repos are left alone. Delete the file to turn
recording off.

While the file exists, signoff loads a small recorder into every Node process a step starts, through
`NODE_OPTIONS`. It notes each package under `node_modules` that is loaded, read from, or started as
a program. When every step has passed and something new was seen, signoff commits the file, pushes,
and posts the status on that commit. The status names the commit that was tested, and signoff
refuses to go on if the two differ in anything but this file. With `--no-push` nothing is committed.
On Node 24.1 and 24.2 signoff works but does not record.

```json
{ "version": 1, "steps": { "format": ["prettier"], "lint:workflows": [] } }
```

- A step lists the direct dependencies it opened, plus any other package those do not depend on.
  `[]` means it uses none. A step that is absent has not been recorded.
- `"*"` means the step may use packages that cannot be seen: it started a Node process without the
  recorder, or named `bun` or `deno`. Signoff prints which.
- A compiled program from npm, such as `esbuild`, counts as its own package. What it reads is not
  seen, and neither is one started from a shell script file. List a step's packages by hand with
  `packages` when that matters; it is then not recorded.
- Signoff only adds names, and a change that only adds them runs nothing. Removing one is an
  ordinary change, which runs everything. A merge conflict in this file alone is settled by keeping
  both sides.

### Choosing steps

A change to `package.json` or `package-lock.json` that no rule matches, and that touches nothing but
dependencies, runs:

- each step with a package that changed, or that depends on one that changed, however deep;
- each step marked `"*"` or not recorded yet;
- the steps that `versionBumpTriggers` fires, since they check the files themselves;
- the steps other changed paths fire, as always.

The plan prints the packages that changed and why each step runs. When a direct dependency is added,
removed or moved between sections, or a package changed that no step is known to use, every step
runs except those that use no packages. Any other change to these files (a script, an override, a
version along with dependencies) fires every trigger, and so does a repo or branch point without
`chreode.deps.json`. What the base commit recorded decides which steps may be skipped, so a branch
cannot excuse itself by editing the file. `--full` runs everything.

### When a skip was wrong

Recording can miss a package. When a step fails, signoff looks for dependency changes it was skipped
for since it last ran. If there are any, it reruns the step on the base branch in a temporary
worktree with its own `npm ci`, and if it fails there too, once more with the packages from before
those changes. If it then passes, the skip was wrong: the packages are added to the step's list and
named in the output. For changes already signed off on the same branch, only the older packages are
tried, on the branch's own code.

The signoff still fails, because the code is still broken. The correction is kept in the git
directory, applies to signoffs in every worktree at once, and is committed by the next one that
passes. For a step that declares `packages`, signoff prints what to add instead. A step that needs
something `npm ci` does not make, such as a build made before signoff, cannot be checked this way
and its list is left alone.

So a bad update can land, and stay unnoticed until the step next runs.

No step's result should depend on this file: a check that reads every file in the repo needs to skip
it.

## Config reference

```ts
import { defineConfig } from '@mindlace/chreode';

export default defineConfig({
  baseBranch: 'main', // default
  statusContext: 'chreode/signoff', // default
  rules: [
    { match: ['docs/**', '**/*.md'], triggers: ['format'] },
    { match: 'src/**', triggers: ['lint', 'check', 'unit', 'e2e'] },
    { match: 'generated/**', triggers: [] } // matched, nothing to run
  ],
  versionBumpTriggers: ['format'], // default []: see below
  steps: [
    { label: 'format', run: 'npx prettier --check .', when: ['format'], supersededBy: ['lint'] },
    { label: 'lint', run: 'npm run lint', when: ['lint'] },
    { label: 'check', run: 'npm run check', when: ['check'] },
    { label: 'test:unit', run: 'npm run test:unit', when: ['unit'], policeStderr: true },
    {
      label: 'test:e2e',
      run: 'npm run test:e2e',
      when: ['e2e'],
      holds: ['port:4173'],
      policeStderr: true,
      timeoutMs: 15 * 60_000
    }
  ],
  afterMerge: 'npm ci', // not `npm install`: see below
  mediate: [
    { match: 'tsc', use: 'npm run typecheck' },
    { match: 'vitest', use: 'npm run test:unit -- <files>' }
  ],
  stderrAllowlist: [{ pattern: /^\[WebServer\] /, reason: 'Playwright echoes the preview server' }]
});
```

**Rules** are tried in order; the first whose `match` (a [picomatch](https://github.com/micromatch/picomatch)
glob, dotfiles included, or a RegExp, or an array of them) matches a changed path decides its
triggers. A path no rule matches fires every trigger: rules can only make runs smaller, so a
forgotten rule costs time, never coverage. Triggers are free-form strings.

**Version bumps** are one exception, and dependency changes (see
[Recorded packages](#recorded-packages)) the other. A `package.json` or `package-lock.json` (at any depth)
that matches no rule, exists on both sides, and whose only change is its version (for the
lockfile, the top-level `version` and `packages[""].version`; key order and formatting are
ignored) fires `versionBumpTriggers` instead of every trigger. The default is `[]`, so a
release commit that only bumps the version runs nothing. The plan prints such paths as
`version-only: package.json`. A rule that matches the file still wins, any other change to
it but a dependency change (or an added, deleted or unparseable file) fires everything, and `--full`
ignores the distinction.

**Steps** run in config order.

| Field          | Type                        | Meaning                                                                                        |
| -------------- | --------------------------- | ---------------------------------------------------------------------------------------------- |
| `label`        | string                      | Unique, no whitespace. Used by `--skip`, the note and the status.                              |
| `run`          | `string \| (ctx) => string` | Shell command. `ctx` is `{ base, head, paths, triggers, isWorktree }`.                         |
| `when`         | string[]                    | Planned if any listed trigger fired.                                                           |
| `if`           | `(ctx) => boolean`          | Extra predicate, e.g. only in a worktree.                                                      |
| `supersededBy` | string[]                    | Dropped when any listed step will also run.                                                    |
| `policeStderr` | boolean                     | Fail a clean exit that wrote non-allowlisted stderr.                                           |
| `timeoutMs`    | number                      | Hard ceiling; default 10 minutes.                                                              |
| `packages`     | string[]                    | npm packages the step uses, in place of recording them; `[]` for none.                         |
| `holds`        | string[]                    | Machine-wide resources, such as `port:4173`. Steps that hold the same name never run together. |

**`packages`** and what recording is for are described under [Recorded packages](#recorded-packages).

**`afterMerge`** runs only when merging `origin/<baseBranch>` changed the branch. It must
leave the checkout clean (signoff refuses to run otherwise), so use `npm ci`, which installs
exactly the lockfile, rather than `npm install`, which can rewrite it.
**`stderrAllowlist`** entries need a `reason`: allowlisting noise is a reviewed decision.

**`mediate`** lists the heavy programs an agent must not start directly. Each entry is
`{ match, use }`: `match` is a program name or `npm run <script>`, and `use` is the command
the refusal names. `chreode install` wraps the `package.json` scripts that run a listed
program and installs the hook that refuses the rest; see
[docs/scheduler.md](docs/scheduler.md). A duplicate `match` is a load error.

**Pin vitest's `reporters`** in any project whose test steps police stderr. With no
`reporters` set, vitest picks its `agent` reporter whenever it detects an AI agent (`AI_AGENT`,
`CLAUDECODE`, `CODEX_*` and others, via std-env), and that reporter hides console output from
passing tests. Signoff would then pass under an agent and fail for a human on the same commit.
An explicit `reporters: ['default']` (plus `VitestFlakeReporter` when flakes is on) makes every
run show that output, so a stray `console.error` fails signoff whoever runs it. Assert expected
logs in the test (`vi.spyOn(console, 'error')`) rather than allowlisting them.

Unknown keys, duplicate labels, and `supersededBy` naming a missing step are load errors.

**`flakes`** (presence turns flake tracking on), **`burnIn`** and **`timing`** are described under
[Flakes](#flakes). `threshold`, `repeats` and `maxFiles` must be positive integers, and
`burnIn.runners` must be non-empty. Unknown rule ids in `timing.disable` or `timing.allow`, and a
`timing.allow` entry without a `reason`, are load errors.

## License

MIT
