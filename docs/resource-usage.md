# Investigating long-running CPU and energy use

Resource recording is **off by default**. Enable **Settings → Troubleshooting
→ Resource usage → Record resource usage for 24 hours** for a
representative session. It starts live, independently of heap/CPU profiling,
and turns itself off 24 hours after it was turned on. The stop time is stored
with the setting, so a restart continues the same recording instead of
starting a new day; Settings shows when it stops. Turning it off early stops
it immediately. A setting saved by an older build (on, with no stop time) is
given 24 hours from the first launch that reads it.
When off, it does not sample processes, retain Git counters, create a timer,
or write resource files. Nothing is uploaded automatically.

When enabled, PwrGit writes one sample per minute to `resources` under the
diagnostics folder shown at the top of Troubleshooting (`~/Library/Application
Support/PwrGit/diagnostics/resources` on macOS). UTC hourly NDJSON files retain
the last 24 hours plus the current hour. Existing `main.log` still records
individual operations. When recording stops, by expiry or by hand, existing
files remain available for inspection; older files are pruned only when a
later recording writes.

After leaving the build running through the workload of interest, summarize
the last 12 hours from the repository root:

```sh
node apps/desktop/scripts/resource-usage-report.mjs "$HOME/Library/Application Support/PwrGit/diagnostics/resources"
```

The optional second argument changes the hours. The report separates app
sessions by main-process PID and start time and groups Git processes by origin
and subcommand.
The samples also record window focus, visible-window count and battery power,
so their timelines can be compared with automatic pulls and Activity Monitor.
Only fixed labels and numeric counters are recorded: no command arguments,
repository paths, refs, remote URLs, environment or command output.

- Electron CPU seconds are differences between cumulative process counters,
  independently of other callers of `getAppMetrics`. New helpers contribute
  their lifetime CPU since creation. Helpers that start and exit between
  samples are not included, and unsupported counters are `null`, not zero.
- Git counts observe actual subprocess spawns from the text, binary and
  record-stream adapters. Their labels identify bulk fetch/pull (including
  post-sync indexing and state refresh), active/visible refresh, remote-tip
  checks, authored sweeps and root discovery. Other paths are `other`. These
  counts do not include Git's own descendants or forge CLI subprocesses.
- Git `wallMs` is the sum of completed subprocess lifetimes, charged to the
  interval in which each process closes. It includes network waits, overlapping
  processes and child-pipe drain time. It is **not CPU time**. `active` and
  `peak` include subprocesses that span intervals; `nonzero` includes normal
  negative probes, such as an absent upstream or a false ancestor test.
- A delayed timer (including system sleep) records its actual wall-clock
  interval. Nothing wakes the computer to collect samples. The last partial
  minute and writes still pending on exit can be absent.

This measures workload, not watts or macOS's Energy Impact score. Compare
similar workloads before and after a change; use Activity Monitor or an OS
energy trace to validate power savings. The existing hot-CPU profiler remains
useful for sustained JavaScript load, whereas these counters capture short,
repeated subprocess bursts over a day.

## Scheduled sync CPU protection

Scheduled bulk fetch and pull also have a local CPU budget for each repository.
PwrGit samples live Git processes and their observed helpers every two seconds,
using one shared process snapshot when scheduled Git is active. It counts user
and system CPU together across the Git commands used by synchronization and its
awaited refreshes. It records a pause at 15 seconds of observed CPU, even if the
operation is still running. That run can finish safely. The next interval skips
the repository, as do ambient remote-tip checks that could fetch its refs.
Manual fetches, pulls, and deliberate remote-tip checks remain available.

The pause survives restart until resumed. The reason includes the CPU time,
the scheduled operation, the subcommand with the most observed CPU, and the
time the pause was recorded. One core running for 15 seconds and five cores
running for three seconds both spend 15 CPU-seconds. Network waits count only
for CPU actually consumed. Sampling can miss commands and helpers that exit between
observations, so the reported CPU time is a lower bound. The guard runs
independently of Troubleshooting’s optional resource recording.

### Reading the sync log

In Help → Logs, search for the checkout path. A manual Fetch or Pull logs
its start and outcome. Bulk results say whether the run was manual or
scheduled. A skipped repository with `paused=cpu` or `paused=manual` spent
that turn paused. A manual action does not resume the schedule.

For a paused checkout, `sync paused: git fetch started` records an actual
Git process. Match its PID to the exit record. The trigger distinguishes
a command such as `remote:pull`, a tip check such as `tip-check:selected`,
and a bulk run such as `manual:bulk-soft-pull:recent`. A successful fetch
can leave every ref unchanged. Check the Pull result or the branch reflog
for movement. Git started outside PwrGit is not covered.

### Winget status investigation, December 2026

A live five-minute soft-pull run for `winget-pkgs` spent at least 121 CPU-seconds
across two full status probes, a fast-forward merge, and a post-pull status
refresh. The hottest sampled `status` reached 1,101% of one core. The checkout
had about 805,000 tracked paths and a 121 MB Git index.

Instruments File Activity recorded about 1.76 million filesystem calls in a
clean full status, including 1,036,455 `lstat64` calls and 230,964 `fstatfs64`
calls on both stock and patched Git. Both runs recorded zero clone calls.
Trace2 attributed the work to the index preload and untracked directory walk.

On a disposable full checkout, setting `core.fsmonitor=true`,
`core.untrackedCache=true`, and `status.showUntrackedFiles=all` locally and
priming with a writable status brought subsequent `--untracked-files=all`
status from 36.35 to 0.15–0.18 CPU-seconds. A tracked edit and a new untracked
file were both reported after priming. This result was measured on macOS with
a working built-in file system monitor. Sparse checkout with a sparse index
also reduced status cost when the work involved only a subset of manifests.

## Bulk sync change detection

Bulk Try Pull (`soft-pull`), manual **Fetch recent** (`remote:bulkSync` with
`repoIds`), scheduled bulk sync (`automatic: true`, both `fetch` and
`soft-pull`), and the worktree header's primary **Fetch** button read effective
configuration and local refs in batches and default to targeted active-ref
fetches. Each targeted transfer passes `--no-tags --refmap= --stdin` with only
watched branches, active worktree upstreams, cached open PR/MR branches
authored by the signed-in user (bounded at 20 per repository, skipping
confirmed-absent refs, and structured to accept additional tracked user/bot
logins), and fork targets (plus primary default branches on non-selection
callers), avoiding unrelated remote branches, unreferenced remotes, and
tag-advertisement overhead. Explicit all-worktree callers retain Git's ordinary
fetch behavior on custom `remote.<name>.fetch` mappings, while bounded
selections honor configured mappings per head.

Manual bulk **Fetch all** (`remote:bulkSync` without `repoIds`) and explicit
per-repository / per-remote full fetches (`remote:fetchRepo`, reachable from
the header Fetch menu's **Fetch all branches**, the repository context menu's
**Fetch all remotes**, the Remotes section/tab, and the Branches browser)
remain full remote refreshes (all configured branches, tag auto-following, and
pruning). To discover newly pushed remote branches without a full pack
transfer, on-demand **Check remotes** (`remote:discoverBranches`) runs
`git ls-remote --heads --refs` with zero object transfer and caches only
advertised branch names and OIDs in memory for 5 minutes per repository
(bounded LRU). Cmd+K (`RepoSwitcherOverlay`) queries only that in-memory
name-only cache for the focused repository while typing (zero network/Git
spawns and zero cross-repo remote fanout) and offers an explicit **Check
remotes** action scoped strictly to the focused repository. Fetching one
discovered branch (`remote:fetchBranch`) transfers only that branch's refspec
and refreshes only matching checkouts (avoiding full-repo worktree scans when
no checkout tracks the newly fetched branch).

Scheduled bulk Fetch compares local refs before and after transfers (`for-each-ref`
over `refs/heads`, `refs/remotes`, and `refs/tags` for standard targeted
remotes, or full visible `refs/` plus up to eight direct symbolic target probes
when any remote uses a custom refspec). Equality skips branch indexing and
worktree state recomputation; any changed ref or unavailable comparison keeps
the family refresh. Manual Fetch continues to refresh the family after a fetch.
Published-tag checks follow their own hourly cadence and setting.

Scheduled bulk Pull settles a checkout with nothing to apply using its live
HEAD and upstream, Git operation paths, and `git ls-files --unmerged`. The
probe resolves tracking in each checkout, so worktree-specific config applies.
An idle fork-aware pull also verifies the live source tip. A possible
fast-forward still runs the full status and safety checks twice before
merging. If the cheaper probe cannot settle the checkout, the full
inspection decides the outcome. Manual bulk Pull still uses the status-based
preflight.

The first successful scheduled transfer and the first one due an hour later
give Git its usual auto-maintenance opportunity. The intervening scheduled
bulk transfers pass `--no-auto-maintenance`. Git continues to decide whether
configured tasks are due. The cadence is in memory and starts again after an
app restart. Only a successful transfer advances the maintenance window.
Manual commands, the on-demand fetch performed by a
remote-tip check, and the checkout-local refetch after a fork push use their
ordinary Git maintenance behavior.

### Scheduled sync measurements

The comparison used the registered sync handler, branch indexer, and worktree
refresher on macOS arm64 with Git 2.56.0, using PR #726's `f27fd010` as the
baseline. Each disposable
repository used a local bare remote, a clean checkout, and filesystem monitor
and untracked cache disabled. Samples are medians of three warm no-op cycles.
Process counts include app-launched Git and Trace2 child starts. CPU is user
plus system time for those Git invocations and their waited-for descendants.
The separately scheduled published-tag check was disabled for the comparison.

| Tracked paths per worktree | Worktrees | Fetch processes | Fetch CPU seconds | Pull processes | Pull CPU seconds |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 16,000 | 1 | 13 → 9 | 0.257 → 0.045 | 8 → 9 | 0.234 → 0.049 |
| 32,000 | 1 | 13 → 9 | 0.489 → 0.053 | 8 → 9 | 0.426 → 0.052 |
| 64,000 | 1 | 13 → 9 | 0.900 → 0.070 | 8 → 9 | 0.823 → 0.052 |
| 16,000 | 2 | 20 → 9 | 0.679 → 0.060 | 9 → 12 | 0.624 → 0.065 |
| 16,000 | 4 | 32 → 9 | 1.793 → 0.045 | 11 → 18 | 1.697 → 0.101 |

Every idle cycle in the table went from one status scan per checkout to zero.
Pull exchanged each scan for three plumbing invocations. In a separate
direct-fetch probe, the flag removed one maintenance child per transfer and
reduced median CPU time from 31.7 to 21.9 ms. A targeted tip-check fetch and
the fork push refetch each started one maintenance child with auto-maintenance
enabled. Advertisement-only checks and fetches with `maintenance.auto=false`
started none. The real-Git regression tests in
`bulk-sync-preflight.property.test.ts` also cover tag following during
maintenance-free intervals and the return of an auto-maintenance run when due.

## Initial investigation, November 15, 2026

The reported screenshot showed instantaneous Energy Impact 0.2 and 12-hour
Power 828.07 for PwrGit. The installed app was version 0.59.3. Its retained
logs showed profile-wide soft pulls roughly every five minutes across 27
repositories. Twelve fully logged runs between 16:52 and 17:57 lasted
25.336–45.229 seconds, median 32.9815 seconds. These are elapsed durations,
not CPU or energy measurements. The indexed inventory contained 181
repositories and 520 worktrees across profiles; PwrAgnt alone had 80 worktrees.

Every successful bulk fetch currently refreshes the repository's full worktree
state, even when its refs did not change. A state computation reads status,
recent authored history, identity, default-branch relationships and possibly
fork-source relationships. The old/current logs contained over 13,000
nonzero Git debug records across their retained portions; successful probes
were not logged there. This identifies repeated work but does not establish
its share of the 12-hour energy total.

Production code does not explicitly disable App Nap, disable Chromium
background throttling, or request a power-save blocker. Activity Monitor's
App Nap value alone does not establish why the OS has not napped an app.
The installed app's Info.plist and preferences had no `NSAppSleepDisabled`
override, and `pmset -g assertions` showed no assertion owned by PwrGit at
the time of inspection.
Electron documents background throttling as enabled by default:
<https://www.electronjs.org/docs/latest/api/browser-window>.

The next optimization candidates are avoiding full post-fetch recomputation
when Git state is unchanged, sharing repeated history queries across sibling
worktrees, and reducing offscreen/background work. Those require validating
freshness, external Git operations, configuration changes and pull safety;
this instrumentation establishes a comparable baseline first.

## Automatic CPU profiles

Settings → Troubleshooting → Hot CPU profiling → Capture high CPU arms one recorder for the main
process and one for each profile window. The shared recorder follows PwrAgent's
hot-CPU capture behavior: sample process CPU every two seconds, evaluate the
selected trigger, and save recent history plus 15 seconds after the trigger.
Spike needs one sample at 50%, Sustained needs two, and Slow burn needs two at
15%. Percentages describe one CPU core, using cumulative CPU deltas when
Electron supplies them.

While armed, V8 sampling runs continuously. History stays in memory: a live
30-second window and the previous complete window, rotated after evaluating
the CPU sample. A burst spanning a rotation is retained. A triggered profile
can therefore include up to about 60 seconds of history before the 15-second
follow-up. Untriggered history is discarded, and each recorder saves at most
five profiles per session with a 60-second trigger cooldown. This is opt-in
instrumentation with sampling overhead, not a passive power meter.

Each recorder writes a `hot-cpu-*` directory beneath the diagnostics output
folder. `session.json` identifies `main` or `renderer`, the app/runtime versions,
and saved artifacts. `samples.ndjson` records CPU readings, and `events.ndjson`
records triggers, failures, pre-trigger duration, and shutdown. Open
`main-hot-*.cpuprofile` or `renderer-hot-*.cpuprofile` in Chrome DevTools to
inspect JavaScript stacks. Settings changes and app shutdown flush triggered
profiles; untriggered recordings do not produce a `.cpuprofile`.

You can remove the diagnostics folder or an individual session while recording.
The next write recreates the folder and its `session.json`. Deleted captures
stay deleted. The recorder keeps its original session ID and capture limits.
If storage remains unavailable, the CPU recorder drops its in-memory history,
releases the debugger, and retries sampling on its normal schedule. Recording
resumes with a fresh baseline once samples can be written again.
If a write stalls, a separate timer releases the recorder 30 seconds after
its planned rotation or the end of its triggered capture. Sampling waits
for the outstanding operation to settle before starting another one.
Changing trigger rules preserves the next scheduled poll.

For long-running CPU and heap monitors, each sample or event log rolls at
8 MiB and keeps one previous file (`samples.previous.ndjson` or
`events.previous.ndjson`). Saved profiles, heap snapshots and Chromium
traces are separate and can be much larger. Log rotation leaves them intact.

**Chromium performance trace** adds a rolling 32 MiB browser trace to
renderer captures when enabled. Chromium stops tracing when the CPU sampler
detects a trigger, preserving the available lead-in and activity at detection.
The JavaScript profiler continues through its configured follow-up. The
`.trace.json` beside the CPU profile contains timing events for layout, paint
and compositing. The export omits event arguments and free-form labels,
retaining timing fields and known event and track names. After the CPU
profile is saved, a worker filters up to
288 MiB of decoded JSON from Chromium's rolling buffer. The session log
records the raw byte count and limit when the export size is known. One
unfiltered capture can wait in a private temporary directory at a time. It is
removed after export or discarded if tracing is disabled, its CPU profile
fails to finish within the configured follow-up plus 15 seconds, or the trace
reaches its shutdown deadline. If Chromium tracing fails to start or export,
hot CPU profiling can still run and publish CPU profiles.

Lineage request and publish marks identify the reload source, the repository
whose lineage was visible, and the repository being loaded. The view and
target numbers are assigned within each renderer. A view of zero means the
lineage was covered or absent. Trace marks contain no repository names, paths,
refs, or persistent IDs.

Completed captures produce a standing CPU notice using PwrAgnt's compact
header, copy/close icons, and arrow navigation. Copy includes the source host,
app identity, capture time and trigger, session/profile names and full paths,
and heap artifacts. Where supported, the clipboard also carries a formatted
code block. Notices remain until explicitly dismissed in that
window; they are not persisted across window closure or app restart. Previous
and Next arrows page through the captures, and Dismiss all clears
only that group. Later captures produce new notices. Renderer captures notify
their producing profile; main captures are app-wide. Saved profile files remain
available in the diagnostics folder after a notice is dismissed.

Main-process recording is shared across windows. Startup profiling owns the
main V8 profiler until it finishes; automatic recording waits for that owner
to release it. Heap monitoring or an attached debugger can prevent renderer
recording. Main-process hot-CPU recording continues with cheap heap counters
and never takes automatic blocking heap snapshots through this capture path.
The optional heap snapshots attached to hot profiles apply only to renderers.

These profiles do not sample spawned Git processes or explain GPU/native
stacks. Correlate them with the resource recorder's Git activity counters;
use an OS profiler when the expensive work is outside JavaScript. A recording
from the installed app reflects that build, even when a worktree contains newer
profiler code.
