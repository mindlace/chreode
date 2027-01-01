# The test queue

## What it does

chreode runs a scheduler for the whole machine. Every chreode repo, worktree and agent on the machine asks it before starting heavy work, and it lets work run side by side only when the machine can carry it: it admits one unit at a time, waits for the machine to settle, and holds work back while memory, swap or kernel CPU show pressure (or the load average, where whole-machine CPU use cannot be measured), or while there is not enough memory or CPU left for the unit. It never kills or slows work that is running. Units that hold the same named resource, such as a fixed port, never run together. What an agent sees is a command that waits its turn: it prints why it is waiting, then its output as it arrives, and its exit status is the result.

**The CPU budget.** chreode units and outside work together aim to use at most 80% of the machine's cores. Each unit is taken to need the cores its earlier runs used, or 4 with no history, and never more than the whole budget. A running unit counts as that need or as what it is using now, whichever is more. Another unit starts beside it only when both memory and cores have room.

A unit that fills its allowance (see [Setting up a repo](#setting-up-a-repo)) comes to need the whole budget, because the next estimate is what it used, and from then on it runs alone. To let heavy steps share the machine, give them a lower `workers(max)`.

**How much memory a unit needs.** A command that has run before is taken to need the most any of its last ten runs used. A command line not seen before is sized from every run under its label, at the 90th percentile, so that one huge run does not make each new focused test look huge.

**Passing a blocked unit.** When the first unit in the queue does not fit, a later one that fits may start if it should end before the first running unit does. One that should take no more than 30 seconds (`shortUnitMs`) may start whatever the running units' ends, as long as longer work is what holds the first unit back. Once only such short units do, no more pass, so they cannot starve it.

**Outside work** is the CPU used by everything that is not a chreode unit: what the whole machine uses, less what the units use, averaged over the last few samples. It comes out of the budget like a unit does. With no unit running, only samples taken since the last unit ended count, and the newest must be at most 5 seconds old, so CPU that a finished unit used does not hold back the next one. That costs the next step about half a second, and about a second after an idle gap.

**An empty machine.** When nothing is running, the first unit in the queue starts as soon as the free part of the budget covers what it needs, or half the budget, whichever is less. Until then it waits, and `status` shows `waiting for CPU`. The units of one request, such as all the steps of a signoff, wait like this for at most 5 minutes in all; time spent behind other units does not count. After that each starts whatever the machine shows, so load from outside chreode can delay the queue but not stall it. A unit that starts this way may use the cores it waited for, not only the few that are free. A rerun alone does not wait for CPU, and the pressure brakes do not apply to an empty machine. The queue is in the order the requests arrived, except that on an empty machine units that were already waiting when the last one ended go before units asked for since, so two signoffs take turns.

The budget decides only when a unit starts. Nothing throttles a unit, so work that uses more cores than expected, or that starts outside the queue afterwards, can pass the budget for a time.

## Commands

A command that does work (`signoff`, `check`, `run`) submits a job and watches it. The others read or change jobs.

Run the steps your changes need for a sign-off:

```sh
npx chreode signoff
```

Run the steps your changes need without pushing; on success it writes a note on HEAD and never merges, pushes or calls GitHub:

```sh
npx chreode check --base main
```

Run any heavy command as one queued unit, with its own exit code. The command has no stdin:

```sh
npx chreode run --label typecheck -- tsc -p tsconfig.json
```

Watch a job that already exists, any number of times, and read its stored result:

```sh
npx chreode wait 1a2b3c4d
```

Cancel a job:

```sh
npx chreode cancel 1a2b3c4d
```

List the active jobs of the current worktree (`--all` lists every job on the machine, finished ones included):

```sh
npx chreode jobs
```

Show what is running, what is waiting in arrival order and why, the latest machine sample, and any raised brake. It prints `[chreode] no scheduler is running` and exits 0 when there is none:

```sh
npx chreode status
```

`signoff`, `check` and `run` also take `--json`, `--wait <duration>` and `--no-detach`. A duration is a whole number followed by `s`, `m`, `h` or `d`.

## Jobs

A job is work that outlives the command that started it. `signoff`, `check` and `run` submit the job to a detached runner and then watch it. Killing the watcher does not touch the job, and the job keeps its place in the queue.

Running the same `signoff` or `check` again in the same worktree at the same commit and with the same arguments joins the job already there instead of starting another. A `run` job is never joined. A `signoff` or `check` is refused, with the job named, while a different one is active in the same worktree.

`--wait <duration>` limits how long a watcher stays. When the limit passes first, the command prints the job id, its state, what it is waiting for and the command to continue, then exits with code 75:

```text
[chreode] job 1a2b3c4d (check) is still running: waiting for memory: needs 6.0 GB, 3.1 GB free
[chreode] to keep waiting: npx chreode wait 1a2b3c4d
```

Without `--wait` the watcher stays until the job finishes, and its exit code is the job's. A watcher at a terminal cancels the job on Ctrl-C (exit 130); any other end of a watcher leaves the job running. A job runs with no terminal and no stdin, so nothing in it can prompt.

## Setting up a repo

Put the gate on the first lines of each vitest and Playwright config, so a runner started directly still waits its turn:

```ts
import { gate } from '@mindlace/chreode/gate';

gate({ label: 'unit' });
```

In `playwright.config.ts`, name the fixed ports the suite uses so that two runs never share one:

```ts
gate({ label: 'e2e', holds: ['port:4173'] });
```

Then let the runner start as many workers as the unit may use. `workers(max)` gives that number. Call it after `gate()`, in vitest's `maxWorkers`:

```ts
import { gate, workers } from '@mindlace/chreode/gate';

gate({ label: 'unit' });

export default defineConfig({
  test: { maxWorkers: workers(8) }
});
```

and in Playwright's `workers`:

```ts
import { gate, workers } from '@mindlace/chreode/gate';

gate({ label: 'e2e', holds: ['port:4173'] });

export default defineConfig({
  workers: workers(4)
});
```

`workers(max)` is the smaller of `max` and the unit's allowance, and never below 1. With no allowance it takes 80% of the machine's cores as the allowance.

The allowance is in `CHREODE_CORES`. When the scheduler admits a unit, it sets the variable to the free part of the CPU budget at that moment, rounded down and at least 1. A unit that starts on an empty machine gets no less than what it needs or half the budget, whichever is less. When chreode runs units one at a time without a scheduler, it sets 80% of the machine's cores. A unit that was forced, and a rerun alone, get no allowance, and the variable is removed. The allowance is advice: nothing enforces it. With no grant, as when a runner is started directly with no scheduler, a value you set by hand is kept.

In `chreode.config.ts`, a step that uses a fixed port says so with `holds`, and `mediate` lists the commands agents must not run directly, with the command to use instead:

```ts
steps: [
  { label: 'test:e2e', run: 'npm run test:e2e', when: ['e2e'], holds: ['port:4173'] }
],
mediate: [
  { match: 'tsc', use: 'npm run typecheck' },
  { match: 'vitest', use: 'npm run test:unit -- <files>' },
  { match: 'npm run build', use: 'npx chreode run -- npm run build' }
]
```

Each `holds` entry is a non-empty string with no whitespace. A `match` is a program name or `npm run <script>`, and no two entries share one.

Then set the repo up in one command:

```sh
npx chreode install
```

`install` reports, without changing them, each vitest or Playwright config in the repo root that has no gate, and an empty `mediate` list.

## What install does

`install` runs four parts in order, and a part that fails does not stop the later ones. `--dry-run` goes to all four; `--no-protect` skips the last. None of them commits or stages a file, and none contacts the scheduler.

**`wrap-scripts`** rewrites the scripts of `package.json` so that a script running a mediated program goes through the queue. A wrapped script is `chreode run --label <script name> --` followed by the script's body, unchanged. Only a `match` of one word is wrapped; an entry such as `npm run build` is left to the hook. For a repo whose `mediate` lists only `tsc`:

```json
{
  "scripts": {
    "typecheck": "chreode run --label typecheck -- tsc -p tsconfig.json",
    "test": "vitest run",
    "lint": "prettier --check . && eslint ."
  }
}
```

It leaves a script alone, and prints why, in three cases:

- a longer command: the script runs the program as part of `&&`, a pipe or an assignment, which `chreode run` cannot carry, since it starts its command without a shell;
- a script npm runs by itself during install or publish, where chreode may not be installed;
- a command that could not be analysed.

To split a compound script, give the mediated program a script of its own, and call that script with `npm run` from the longer one. The script that only calls other scripts is clear, and each script it calls is wrapped on its own. Running `wrap-scripts` twice changes nothing the second time. `--dry-run` prints the same and writes nothing, and `--check` writes nothing and exits 1 when a script would change, so a repo can make it a signoff step.

**`hook install`** adds the chreode hooks to `.claude/settings.json`: one entry for each of `PreToolUse` (on `Bash`), `SessionStart` and `SubagentStart`. An event that already has a chreode hook is left as it is, except that the command an earlier version wrote, `npx --no-install chreode hook`, is replaced. Everything else in the file is kept, and a missing file is created.

The command is a short shell script that runs the nearest installed `chreode hook`. Claude Code keeps running a session's hooks after the session moves to another repo or worktree, so the script also covers the trees where the hook cannot run. In none of them is the Bash command blocked:

- The tree does not use chreode: the hook does nothing and prints nothing.
- `package.json` depends on chreode, but it is not installed: the hook says so. Run `npm install` in the directory it names.
- The installed chreode is too old to have `chreode hook`, as in a worktree on a branch from before the update: the hook says so. Run `npm install -D @mindlace/chreode@latest` there, or merge a branch that has the update and run `npm install`.

**`record`** creates `chreode.deps.json`, which turns on [recording the packages each step uses](../README.md#recorded-packages), and lists it in `.prettierignore` if the repo uses prettier. In a repo without an npm lockfile it can use, it writes nothing and reports `skipped`.

**`protect`** is the existing `chreode protect` command, which changes settings on GitHub. `install` runs it last.

## How an agent learns the commands

An agent learns them three ways, in this order.

1. The session text. When a session or a subagent starts, the hook adds text that names each mediated command and what to use instead, then `chreode run`, `chreode check` and `chreode wait`. The same text is given again after a compaction.
2. The wrapped scripts. The scripts of `package.json` already go through the queue, so `npm run typecheck` is queued without the agent knowing. A wrapped script also covers a person at a terminal and any tool that is not Claude Code.
3. The refusal. When an agent types a mediated program anyway, the hook refuses the command and names the replacement:

```text
[chreode] `vitest` runs through the test queue here. Use: npm run test:unit
```

A command the hook cannot analyse is refused too, as is `eval`, or `bash -c` with an argument that is not a plain literal. The hook allows everything when `mediate` is empty, when `chreode.config.ts` cannot be loaded (so an agent can repair it), and when `CHREODE_GRANT` is set.

## CI

With `CI` set to anything but an empty string, `false` or `0`, and `CHREODE_SCHEDULER_DIR` not set, a wrapped script runs its command directly, in its own process: no scheduler is started or contacted and no job is left behind. chreode must be installed wherever a wrapped script runs, because the wrapped script starts with `chreode run`.

## What is not mediated

The hook breaks a habit; it does not defeat an adversary. Stated plainly:

- Routes the hook cannot see stay open, such as a script file that runs a test runner. They are caught by the gate where a gate exists.
- A compound script is not wrapped, and neither is a lifecycle script (`preinstall`, `postinstall`, `prepare`, `prepublishOnly` and the rest that npm runs by itself). Their mediated programs run unqueued, unless the program is a test runner whose config has the gate.
- A wrapped script that a person or an agent runs is a job, with no stdin and no terminal, so a program used interactively or in watch mode should not be listed in `mediate`. Run as a signoff step, a wrapped script runs in place inside the step.
- The hook is for Claude Code's Bash tool. Other tools get the wrapped scripts and the gate, and nothing else.
- Without `node_modules` the hook command fails, which Claude Code treats as a non-blocking error: nothing is refused until dependencies are installed.

## The load flake

A step that fails while other work was running, and passes when rerun alone, is a load flake. The scheduler tells the runner when a step ran in company. When such a step fails or times out on its first attempt, chreode will rerun once alone, waiting at most ten minutes for the machine to empty:

```text
[chreode] <label> failed while other work was running; rerunning it alone
[chreode] <label> passed alone: recorded as a flake
```

A pass on the rerun makes the step's outcome `passed-on-rerun`, and the run continues. When the repo has a `flakes` block in `chreode.config.ts`, the flake goes to the flake log (a load flake needs no retry setting in the runner): one event for each failure the reporters recorded in the first attempt, or, when there was none, one event of kind `load` titled "failed under load, passed alone". If the machine does not empty in time, the step keeps its failure. A step that fails alone, fails on stderr, or is interrupted is never rerun. The ledger, the issues and the escalation are described in [flakes.md](flakes.md).

## Tuning

Tuning belongs to the machine, not the repo, so it lives in `policy.json` in the scheduler directory, not in `chreode.config.ts`. The scheduler reads the file once, when it starts. A missing file means the `fit-fifo` policy with its defaults; a file that does not parse is reported in `daemon.log` and ignored.

```json
{ "policy": "fit-fifo", "params": { "memFraction": 0.5 } }
```

| Parameter                 | Default                                  | Meaning                                                                                                     |
| ------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `settleMs`                | 8000                                     | Minimum gap between admissions.                                                                             |
| `memFraction`             | 0.6                                      | Share of physical memory chreode units may be estimated to use.                                             |
| `unknownBytes`            | 6e9                                      | Assumed peak of a unit with no history.                                                                     |
| `maxRunning`              | 0 (the larger of 2 and a third of cores) | Ceiling on concurrent units.                                                                                |
| `brakePressureLevel`      | 2                                        | Brake at this memory pressure level or above.                                                               |
| `brakeSwapOutPagesPerSec` | 500                                      | Brake when swap-out between two samples exceeds this rate.                                                  |
| `brakeKernelCpuCores`     | 1.5                                      | Brake when kernel_task used more than this many cores between two readings.                                 |
| `brakeLoadPerCore`        | 1.5                                      | Brake when the one-minute load average per core exceeds this, and whole-machine CPU use cannot be measured. |
| `cpuFraction`             | 0.8                                      | Share of the cores that units and outside work together may use.                                            |
| `unknownCores`            | 4                                        | Assumed cores of a unit with no history.                                                                    |
| `busyWaitMs`              | 300000                                   | Longest wait for free CPU on an empty machine, over all the units of a request.                             |
| `shortUnitMs`             | 30000                                    | A unit expected to take no longer may pass a blocked one while longer work holds that one back.             |

These defaults are starting guesses for a 24 GB machine. Change them from evidence:

```sh
npx chreode scheduler report --since 7d
npx chreode scheduler replay --policy fit-fifo --params ./candidate.json --since 7d
```

`scheduler report` prints, for the period (default 7 days), units and test files completed per busy hour, median wait, median slowdown of co-run units against their solo duration, reruns and how many passed, forced admissions, and time spent braked by each signal. It also prints the cores the whole machine used (median, 95th percentile, and the share of samples above 80% of its cores) and, for each label, the median of the cores its runs stayed within for nine tenths of their samples:

```text
machine cores median 5.2, p95 11.8, over 80% in 3% of samples
  repo label: 4 runs, median 12 s, peak 300 MiB, 6.1 cores
```

A figure with nothing measured, as from a log written by chreode 0.4.x, prints as `n/a`. The 80% here is fixed and does not follow `cpuFraction`. The report takes the machine's core count from the latest record before a sample that names it (a scheduler start or a decision), or else from the first one after it; when no record in the period names it, the share prints as `n/a`.

`scheduler replay` runs the named policy over every recorded decision and prints how often it would have decided differently. It does not predict outcomes. Without `--params` it uses the machine's own `policy.json`.

## Where things live

Everything is under `~/.chreode/scheduler`, or, for test isolation only, the directory in `CHREODE_SCHEDULER_DIR`:

| Path          | Holds                                                 |
| ------------- | ----------------------------------------------------- |
| `sock`        | The scheduler's socket.                               |
| `log/`        | The decision log, one `YYYY-MM-DD.jsonl` per UTC day. |
| `telemetry/`  | Telemetry the reporters append during a grant.        |
| `jobs/<id>/`  | A job's `job.json`, `output.log` and `runner.pid`.    |
| `policy.json` | The tuning file.                                      |
| `daemon.log`  | The scheduler's own output and errors.                |

The leadership lock is `$TMPDIR/chreode-signoff.lock`, or `leader.lock` in the scheduler directory when `CHREODE_SCHEDULER_DIR` is set.

Only the scheduler writes the log, one file per UTC day. While any unit is running or waiting, the log gains a sample record every two seconds, or every 500 ms while a unit waits on an empty machine for a first reading, with an entry for each running unit's process tree; one more follows half a second after the last unit ends, and an idle machine adds nothing. It also gains a record for each request, grant, release and changed decision. A decision record holds the whole queue as the policy saw it, so it is the largest record. chreode never deletes or rewrites a log file. The scheduler's estimates read the last 30 days, so you may delete older day files without changing how work is scheduled; `scheduler report` and `scheduler replay` can then look back only as far as the days that remain. Finished jobs older than seven days are deleted when a job is next submitted. The scheduler starts when a command first needs it and exits after a minute with no connection, request or grant.

## When it goes wrong

- **No scheduler.** When the scheduler cannot be reached or started, a command prints one line saying so and runs its units one at a time under the machine lock, waiting up to an hour for it. The gate warns once and returns, so a direct run is never blocked by a broken scheduler.
- **Bypass it.** `CHREODE_NO_SCHEDULER=1` sends every session straight to serial running and makes the gate return at once.
- **Restart it.** `npx chreode scheduler stop` sends SIGTERM to a running scheduler, or prints `[chreode] no scheduler is running`. Running units are not touched; their sessions carry on without it. The next command starts a fresh one, which reads `policy.json` again.
- **A lost job.** When a job's runner is gone and left no final state, watching it prints `[chreode] job <id> was lost: its runner is gone. Its output so far is above.` and exits 1. Submit the work again.
- **A stuck queue.** When nothing has been running and work has waited 30 seconds without an admission, the scheduler admits the first waiting unit itself and logs it as forced. A unit waiting for CPU on an empty machine is not stuck: it waits until its request has waited `busyWaitMs` (5 minutes) in all and then starts, and the 30 seconds do not count during that wait.
