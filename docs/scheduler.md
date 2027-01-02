# The test queue

## What it does

chreode runs a scheduler for the whole machine. Every chreode repo, worktree and agent on the machine asks it before starting heavy work, and it lets work run side by side only when the machine can carry it: beside running work, it holds a unit back while memory is thrashing, while there is not enough memory left for it, or while chreode's own units leave too few cores for it. It leaves running work alone, except that it may stop a signoff or check step and run it again [when memory runs out](#when-memory-runs-out). What an agent sees is a command that waits its turn: it prints why it is waiting, then its output as it arrives, and its exit status is the result.

**An empty machine never waits.** When chreode is running nothing, the first unit in the queue starts at once, whatever the machine shows.

**Who goes first.** Worktrees share the machine. The next unit comes from the worktree whose running units hold the least of it, counting whichever they use more of, memory or cores; a tie goes to the one that has waited longest. A worktree that is alone gets everything that fits. Within a worktree, a single command (`chreode run`, or a test runner started directly) goes before the steps of a signoff or check, because someone is waiting for it. Among steps, the one expected to take longest goes first, and one that has never run goes before those. Past durations decide this order and nothing else. A worktree is the nearest directory above the command's that holds `.git`.

**Beside other work**, a unit starts as soon as its memory fits, the running units use fewer than all but one of the cores, and the cores its earlier runs used are free. A unit not seen before is taken to need 1, and none is taken to need more than all but one. There is no pause between starts and no limit on how many units run. A running unit counts as the cores it uses now; for its first 30 seconds, while it gets up to speed, it counts as at least what its earlier runs used, or 1 with no history. CPU used by other programs is not counted, so it never holds a unit back. Nothing throttles a unit, so together the running units can use more than the machine has for a time.

**When memory thrashes**, nothing new starts beside running work. That is when, for ten seconds without a break, macOS reports critical memory pressure, or reports a warning while pages are read back from swap faster than 8 MB a second. The first calm sample ends it. Swap in use, pages written to swap, kernel CPU and the load average play no part. Where memory pressure is not measured, as on Linux, this never holds a unit back.

**When memory stays critical** for ten seconds, a running step is stopped and run again: see [below](#when-memory-runs-out).

**How much memory a unit needs.** A command that has run before is taken to need the most any of its last ten runs used. A command line not seen before is sized from every run under its label, at the 90th percentile, so that one huge run does not make each new focused test look huge.

**Passing a blocked unit.** When a unit does not fit in the free memory or cores, others that fit may start before it, for five minutes (`passLimitMs`). After that nothing else starts until it does, so the running units end and make room. One unit at a time can claim the machine this way, the one held longest. A unit that needs more than the whole memory budget counts as all of it, so it runs by itself.

## When memory runs out

Holding new work back does not help when the work already running grows too large. When macOS reports critical memory pressure for ten seconds without a break, chreode stops the newest running step of a `signoff` or `check`, and the run that owns it asks for that step again:

```text
[chreode] <label>: stopped to free memory; it will run again
```

- Only the steps of a `signoff` or `check` are stopped, since those are already safe to repeat. `chreode run`, `afterMerge`, a test runner started directly, a step of an older chreode and programs chreode did not start are never stopped.
- At least one other unit is always left running, and an attempt at a step is stopped at most once.
- The step's process group gets SIGTERM, then SIGKILL after three seconds, and its turn is given up once the group is gone. The next step is stopped no sooner than ten seconds after this one was asked to stop.
- The step waits like any other, and is then expected to need at least the memory it had reached.
- Being stopped is not a failure or a flake. Output kept for the stopped attempt is dropped, no pass is recorded for it, and its duration is left out of the history. A step that had already ended when it was asked to stop keeps its result.

Where memory pressure is not measured, as on Linux, and in a run without the scheduler, nothing is stopped.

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

A job is work that outlives the command that started it. `signoff`, `check` and `run` submit the job to a detached runner and then watch it. Killing the watcher does not by itself end the job, and the job keeps its place in the queue.

Running the same `signoff` or `check` again in the same worktree at the same commit and with the same arguments joins the job already there instead of starting another. A `run` job is never joined. A different `signoff` or `check` in the same worktree replaces the one active there: the old job is cancelled, and the new one is submitted once it has ended. It is refused, with the old job named, when the old job has not ended after ten seconds, when an older chreode made it, or when the new request is a `signoff --dry-run`.

A job nobody wants any more is cancelled, its running step included, and its output says why:

- `HEAD moved to <sha>`: a `signoff` or `check` whose worktree is no longer at the commit it tests. Signoff's own merge of the base branch does not count.
- `nobody is watching and files have changed`: a `signoff` or `check` with no watcher whose worktree has changes to tracked files. On unchanged code it carries on unwatched, and `chreode wait` still finds it.
- `nobody is waiting for it`: a `run` job still waiting for its turn five minutes after its last watcher left. Once started it runs to its end.
- `replaced by a new <kind> in this worktree`: see above.

A watcher is any command following the job: the one that submitted it, one that joined it, or `chreode wait`. It writes the time to the job's `watched` file once a second, and the job counts as unwatched when that time is over ten seconds old in three looks in a row, two seconds apart. When git fails or there is no `watched` file, nothing is cancelled.

`--wait <duration>` limits how long a watcher stays. When the limit passes first, the command prints the job id, its state, what it is waiting for and the command to continue, then exits with code 75:

```text
[chreode] job 1a2b3c4d (check) is still running: waiting for memory: needs 6.0 GB, 3.1 GB free
[chreode] to keep waiting: npx chreode wait 1a2b3c4d
```

Without `--wait` the watcher stays until the job finishes, and its exit code is the job's. A watcher at a terminal cancels the job on Ctrl-C (exit 130); any other end of a watcher leaves the job running, unless one of the reasons above ends it. A job runs with no terminal and no stdin, so nothing in it can prompt.

## Setting up a repo

Put the gate on the first lines of each vitest and Playwright config, so a runner started directly still waits its turn:

```ts
import { gate } from '@mindlace/chreode/gate';

gate({ label: 'unit' });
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

gate({ label: 'e2e' });

export default defineConfig({
  workers: workers(4)
});
```

`workers(max)` is the smaller of `max` and the unit's allowance, and never below 1. With no allowance it takes 80% of the machine's cores as the allowance.

The allowance is in `CHREODE_CORES`. When the scheduler admits a unit, it sets the variable to the cores the running units leave free at that moment, or half the machine's cores, whichever is more, rounded down and at least 1. A unit that starts on an empty machine gets every core. When chreode runs units one at a time without a scheduler, it sets 80% of the machine's cores. A unit that was forced gets no allowance, and the variable is removed. The allowance is advice: nothing enforces it. With no grant, as when a runner is started directly with no scheduler, a value you set by hand is kept.

In `chreode.config.ts`, `mediate` lists the commands agents must not run directly, with the command to use instead:

```ts
steps: [
  { label: 'test:e2e', run: 'npm run test:e2e', when: ['e2e'] }
],
mediate: [
  { match: 'tsc', use: 'npm run typecheck' },
  { match: 'vitest', use: 'npm run test:unit -- <files>' },
  { match: 'npm run build', use: 'npx chreode run -- npm run build' }
]
```

The steps of a `signoff` or `check` are asked for at once, each as a request of its own, so they run side by side when the machine can carry them. `after` keeps apart steps that write the same files. See [Steps that must take turns](../README.md#steps-that-must-take-turns).

A `match` is a program name or `npm run <script>`, and no two entries share one.

Then set the repo up in one command:

```sh
npx chreode install
```

`install` reports, without changing them, each vitest or Playwright config in the repo root that has no gate, and an empty `mediate` list.

## What install does

`install` runs three parts in order, and a part that fails does not stop the later ones. `--dry-run` goes to all three; `--no-protect` skips the last. None of them commits or stages a file, and none contacts the scheduler.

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

A step that fails while other work was running, and passes when rerun, is a load flake. The scheduler tells the runner when a step ran in company. When such a step fails or times out on its first attempt, chreode reruns it once, after the run's other steps. The rerun waits for a grant like any other unit, and other work carries on beside it:

```text
[chreode] <label> failed while other work was running; rerunning it after the other steps
[chreode] <label> passed on the rerun: recorded as a flake
```

A pass on the rerun makes the step's outcome `passed-on-rerun`, which counts as a pass. When the repo has a `flakes` block in `chreode.config.ts`, the flake goes to the flake log (a load flake needs no retry setting in the runner): one event for each failure the reporters recorded in the first attempt, or, when there was none, one event of kind `load` titled "failed under load, passed alone". If the rerun gets no grant, the step keeps its failure. A step that fails alone, fails on stderr, is interrupted, or says `rerun: false` is never rerun. The ledger, the issues and the escalation are described in [flakes.md](flakes.md).

## Tuning

Tuning belongs to the machine, not the repo, so it lives in `policy.json` in the scheduler directory, not in `chreode.config.ts`. The scheduler reads the file once, when it starts, so run `npx chreode scheduler stop` after changing it. A missing file means the `throughput` policy with its defaults; a file that does not parse is reported in `daemon.log` and ignored.

```json
{ "policy": "throughput", "params": { "memFraction": 0.5 } }
```

| Parameter                | Default | Meaning                                                                                                     |
| ------------------------ | ------- | ----------------------------------------------------------------------------------------------------------- |
| `memFraction`            | 0.75    | Share of physical memory chreode units may be estimated to use.                                             |
| `unknownBytes`           | 6e9     | Assumed peak of a unit with no history.                                                                     |
| `brakeSwapInPagesPerSec` | 500     | At a memory pressure warning, pages read back from swap each second above which memory counts as thrashing. |
| `brakeAfterMs`           | 10000   | How long memory must thrash before nothing new starts.                                                      |
| `passLimitMs`            | 300000  | How long others may pass a unit that does not fit, before it goes next.                                     |

A name that is not in this table is ignored, so a file that still sets a parameter of an older version keeps working.

`"policy": "fit-fifo"` selects the earlier policy. It starts units in arrival order, whatever their worktree, and takes the same parameters except `passLimitMs`. When the first unit does not fit, a later one may start if it should end before the first running unit does, or if it should take no more than `shortUnitMs` (default 30000) while longer work is what holds the first one back.

These defaults are starting guesses for a 24 GB machine. Change them from evidence:

```sh
npx chreode scheduler report --since 7d
npx chreode scheduler replay --policy throughput --params ./candidate.json --since 7d
```

`scheduler report` prints, for the period (default 7 days), units and test files completed per busy hour, median wait, median slowdown of co-run units against their solo duration, reruns and how many passed, forced admissions, steps stopped to free memory (`requeued 3 of 410 steps`), and time spent braked by each signal. It also prints the cores the whole machine used (median, 95th percentile, and the share of samples above 80% of its cores) and, for each label, the median of the cores its runs stayed within for nine tenths of their samples:

```text
machine cores median 5.2, p95 11.8, over 80% in 3% of samples
  repo label: 4 runs, median 12 s, peak 300 MiB, 6.1 cores
```

A figure with nothing measured, as from a log written by chreode 0.4.x, prints as `n/a`. The 80% here is fixed. The report takes the machine's core count from the latest record before a sample that names it (a scheduler start or a decision), or else from the first one after it; when no record in the period names it, the share prints as `n/a`.

Three more figures show what the queue costs:

```text
cores in use while work waits, median 3.9 of 15
runs 12, median 610 s, longest step 310 s
waited no-room 950 s
waited ahead 400 s
```

- **Cores in use while work waits** is the median, over the samples taken while any unit waited, of the running units' cores added together. A sample in which a running unit has no measure yet is left out.
- **Runs** are the `signoff` and `check` jobs in which two steps or more ran: how many, the median time from a job's first request to its last release, and the median of each job's longest step. A rerun belongs to the same run, and the longest step is the longest single attempt, not counting one stopped to free memory. A job with a step that the log does not show ending is left out.
- **Waited** adds up the time units waited, by the reason each was given, so two units waiting ten seconds count twenty. The log gains a decision only when the admitted unit, the brakes or the set of waiting units change, so a unit's reason is taken to hold until the next decision. The time a scheduler was not running does not count, nor does a unit held back by an exclusive unit before the policy is asked: no decision names it.

`scheduler replay` runs the named policy over every recorded decision and prints how often it would have decided differently. It does not predict outcomes. Without `--params` it uses the machine's own `policy.json`.

## Where things live

Everything is under `~/.chreode/scheduler`, or, for test isolation only, the directory in `CHREODE_SCHEDULER_DIR`:

| Path          | Holds                                                         |
| ------------- | ------------------------------------------------------------- |
| `sock`        | The scheduler's socket.                                       |
| `log/`        | The decision log, one `YYYY-MM-DD.jsonl` per UTC day.         |
| `telemetry/`  | Telemetry the reporters append during a grant.                |
| `jobs/<id>/`  | A job's `job.json`, `output.log`, `runner.pid` and `watched`. |
| `policy.json` | The tuning file.                                              |
| `daemon.log`  | The scheduler's own output and errors.                        |

The leadership lock is `$TMPDIR/chreode-signoff.lock`, or `leader.lock` in the scheduler directory when `CHREODE_SCHEDULER_DIR` is set.

Only the scheduler writes the log, one file per UTC day. While any unit is running or waiting, the log gains a sample record every two seconds (the first after half a second), with an entry for each running unit's process tree; an idle machine adds nothing. It also gains a record for each request, grant, release, step asked to stop and changed decision. A decision record holds the whole queue as the policy saw it, so it is the largest record. chreode never deletes or rewrites a log file. The scheduler's estimates read the last 30 days, so you may delete older day files without changing how work is scheduled; `scheduler report` and `scheduler replay` can then look back only as far as the days that remain. Finished jobs older than seven days are deleted when a job is next submitted. The scheduler starts when a command first needs it and then stays up. One in a `CHREODE_SCHEDULER_DIR` exits after a minute with no connection, request or grant.

**The newest version runs the scheduler.** Worktrees on different versions of chreode share one scheduler, and it is that of the newest version used. When a command finds an older scheduler, it has that one finish the work already queued and running, prints `[chreode] waiting for an older scheduler to finish its work`, and then starts its own. An older command uses a newer scheduler as it is. After a restart of the machine or `scheduler stop`, an older command that comes first starts its own version, which serves until a newer command connects.

## When it goes wrong

- **No scheduler.** When the scheduler cannot be reached or started, a command prints one line saying so for each of its steps and runs them one at a time under the machine lock, waiting up to an hour for it. The lock is given up between steps. The gate warns once and returns, so a direct run is never blocked by a broken scheduler.
- **Bypass it.** `CHREODE_NO_SCHEDULER=1` sends every session straight to serial running and makes the gate return at once.
- **Restart it.** `npx chreode scheduler stop` sends SIGTERM to a running scheduler, or prints `[chreode] no scheduler is running`. Running units are not touched; their sessions carry on without it. The next command starts a fresh one, which reads `policy.json` again.
- **A lost job.** When a job's runner is gone and left no final state, watching it prints `[chreode] job <id> was lost: its runner is gone. Its output so far is above.` and exits 1. Submit the work again.
- **A stuck queue.** When nothing has been running and work has waited 30 seconds without an admission, the scheduler admits the first waiting unit itself and logs it as forced.
