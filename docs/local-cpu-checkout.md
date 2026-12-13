# Local CPU checkout & parallelism

Full test suites, builds, lint, typechecks, and Rust native helper compiles
(`crates/pwrgit-mcp`) can saturate every core on a shared workstation and burn
several GiB of RAM across parallel Vitest workers, Rolldown/Oxlint/Rayon/Tokio
thread pools, Go `tsgo` workers, and Cargo/rustc jobs. When several agents share
one host, uncapped parallelism slows every thread down and risks memory pressure.

PwrAgent Resources (`resource_checkout_*`) provides advisory CPU reservations
so substantial workloads coordinate instead of overcommitting the host.

**If `resource_checkout_*` tools are unavailable** (outside PwrAgent), skip the
reservation steps and still apply the local parallelism caps below (default
`4` CPUs on a shared machine).

## Automatic enforcement in `scripts/resource-run.mjs`

Every root `package.json` command (`build`, `build:native`, `lint`,
`lint:syntax`, `typecheck`, `test`, `test:watch`, `test:e2e`, `licenses:check`,
`check:renderer-bytecode`) runs through `scripts/resource-run.mjs`.

Outside CI (`CI` unset, `"0"`, or `"false"`, and `GITHUB_ACTIONS !== "true"`),
`scripts/resource-run.mjs` (via `scripts/local-cpu-budget.mjs`) resolves your
local CPU budget in order:

1. Explicit `PWRAGENT_CPU_BUDGET=<N>` in the environment.
2. Active PwrAgent machine-CPU grant in
   `<pwragentRoot>/runtime/machine-cpu-budgets/*.json` (where `<pwragentRoot>`
   is `$PWRAGENT_HOME` or `~/.pwragent`), matched by `PWRAGENT_THREAD_ID` (and
   optional `PWRAGENT_BACKEND`), or—when no thread ID is set—by the deepest
   matching workspace directory in `directories` (rejecting sibling prefix
   matches). An identified thread without its own grant falls back to the local
   default rather than borrowing another thread's directory grant.
3. Local fallback of **`4` CPUs** (clamped to host logical CPUs).

With a resolved budget `N`:

- Unset thread-pool environment variables are populated to `N`:
  `CARGO_BUILD_JOBS`, `RUST_TEST_THREADS`, `RAYON_NUM_THREADS`,
  `TOKIO_WORKER_THREADS`, `ROLLDOWN_WORKER_THREADS`, `GOMAXPROCS`, and
  `OXLINT_THREADS`, plus `UV_THREADPOOL_SIZE=min(4, N)`.
- `vitest` receives `--maxWorkers=N` (unless low-memory `< 16 GiB` forces
  single-worker mode, or the caller passed `--maxWorkers`, `--max-workers`,
  `--minWorkers`, `--min-workers`, `--no-file-parallelism`, or
  `--fileParallelism=false`; `VITEST_MAX_WORKERS` is also honored).
- `oxlint` receives `--threads=N` (unless the caller passed `--threads`,
  honoring an explicit `OXLINT_THREADS` override).
- On machines with `< 16 GiB` effective memory, existing low-memory protection
  (2048 MiB Node heap cap, single-worker Vitest/Playwright/pnpm, and the shared
  serial lock) still applies on top of the CPU budget.
- In CI, automatic capping and the low-memory lock are disabled so CI runners
  keep their full allocation.

Direct invocations outside `scripts/resource-run.mjs` (such as direct `cargo`,
`pnpm exec vitest`, or `oxlint`) do **not** read the grant file — pass explicit
flags and environment variables on those commands.

## When to check out

Reserve CPUs before substantial local workloads—builds, `pnpm build:native`,
full or focused test suites, lint, typecheck, packaging, or benchmarks—and
whenever the operator asks you to reserve.

Routine Dev launches from an installed environment, short debugger/profiler
sessions, and lightweight inspection (`git`, `gh`, `rg`, reading files, editing
docs) need no checkout.

Run `resource_checkout_discover` on the host running the work:

- On a **counted** resource, cap each budget below at `sharing.capacity` and
  match command parallelism to your granted `units`.
- On an **exclusive** resource, request a checkout above 33% of logical CPUs,
  and always for benchmarks.

## Budgets

- **Focused work: `4` CPUs** (`min(4, capacity)`).
  Covers single-package or single-file Vitest runs (`pnpm test <file>
  --maxWorkers=4`), focused Oxlint (`OXLINT_THREADS=4 pnpm lint:syntax`),
  focused typecheck (`GOMAXPROCS=4 pnpm typecheck`), and single-crate Rust
  checks/tests in `crates/pwrgit-mcp` on a warm `target/`. Keep a sequence of
  focused commands at `4` CPUs and run them sequentially instead of inflating
  the reservation into a heavy checkout.
- **Heavy workspace work: `min(8, max(1, capacity - 2))` CPUs** (**`8` CPUs**
  on an 18-core host; never grab `capacity - 2` = 16 of 18 on a shared host).
  Covers `pnpm build`, `pnpm build:native`, full-workspace `pnpm test`, full
  `pnpm lint`, cold Rust builds in `crates/pwrgit-mcp` (fresh worktree or after
  a `Cargo.lock`/toolchain change), and local packaging (`package:dryrun`).
  - *Why 8 instead of 12–16 on an 18-core host:* measured uncontested runs show
    cold Rust compiles average only ~7 busy cores even at 18 jobs, and Rayon
    tools regress in wall time past 12 threads while spiking RSS. Capping heavy
    work at `8` lets two heavy threads (or one heavy + two focused threads) run
    concurrently ~36% faster than serialized 16-CPU runs while leaving spare
    cores for linkers and the OS.
- **Headed E2E VM: `4` CPUs** on the host running the PwrSuiteLab E2E VM
  (matching its vCPUs; see [headed-e2e-pwrsuitelab.md](headed-e2e-pwrsuitelab.md)).
- **Timed benchmarks: full `sharing.capacity`** (exclusive/uncontested). Never
  run a benchmark alongside another build, test suite, or benchmark, and never
  cap the measured benchmark process itself.
- **Local fallback when checkout is unavailable or no grant is active:** `4`
  CPUs (clamped to host CPUs).

## Explicit parallelism flags & env vars

Pass the granted CPU count `N` explicitly whenever invoking tools directly (or
to override the automatic budget):

```bash
# Focused JS/TS work (N = 4):
pnpm test scripts/local-cpu-budget.property.test.mjs --maxWorkers=4
OXLINT_THREADS=4 pnpm lint:syntax
GOMAXPROCS=4 pnpm typecheck

# Heavy workspace work (N = 8 on an 18-core host):
pnpm test --maxWorkers=8
GOMAXPROCS=8 OXLINT_THREADS=8 pnpm lint
ROLLDOWN_WORKER_THREADS=8 pnpm build

# Rust native MCP helper (crates/pwrgit-mcp, N = 4 focused or N = 8 cold/heavy):
N=8
RUSTC_WRAPPER=$(command -v sccache || true) \
CARGO_BUILD_JOBS=$N RUST_TEST_THREADS=$N RAYON_NUM_THREADS=$N TOKIO_WORKER_THREADS=$N \
  pnpm build:native

# Direct cargo check/test in crates/pwrgit-mcp (N = 4 on warm target/):
N=4
RUSTC_WRAPPER=$(command -v sccache || true) \
CARGO_BUILD_JOBS=$N RUST_TEST_THREADS=$N RAYON_NUM_THREADS=$N TOKIO_WORKER_THREADS=$N \
  cargo test --locked --manifest-path crates/pwrgit-mcp/Cargo.toml
```

- **`--maxWorkers=$N`** (or `VITEST_MAX_WORKERS=$N`) caps Vitest worker processes.
- **`OXLINT_THREADS=$N`** (or `--threads=$N`) caps Oxlint threads.
- **`GOMAXPROCS=$N`** caps the TypeScript 7 native compiler (`typescript-native`).
- **`ROLLDOWN_WORKER_THREADS=$N`** caps Vite/Rolldown bundling threads;
  **`UV_THREADPOOL_SIZE=min(4, N)`** caps libuv worker threads.
- **`CARGO_BUILD_JOBS=$N`** sets Cargo's jobserver token count (bounding `rustc`
  codegen, ThinLTO, and C/ObjC compiles).
- **`RUST_TEST_THREADS=$N`** caps concurrent tests per Rust test binary.
- **`RAYON_NUM_THREADS=$N`** and **`TOKIO_WORKER_THREADS=$N`** cap Rayon and
  Tokio pools in Rust builds, tests, and auxiliary tools.
- **`RUSTC_WRAPPER=sccache`** (when `sccache` is on `PATH`) shares compiled
  Rust dependencies across worktrees without sharing a mutable `CARGO_TARGET_DIR`.
  Leave `codegen-units` and `RUSTFLAGS` untouched so Cargo fingerprints stay warm.

## Reserving capacity

1. **Discover & request.** Call `resource_checkout_discover`, then request via
   `resource_checkout_action` (`kind: "request"`, `resourceId`, short `purpose`,
   honest `expectedDurationMs`, explicit `units: N`, unique `idempotencyKey`).
   On `backfill` pools, honest short estimates start sooner than inflated ones.
   In Code Mode, prefer `resource_checkout_acquire` and pass its `releaseAction`
   to `resource_checkout_action` in `finally`.
2. **One checkout per resource at a time.** Release an active grant before
   requesting a larger one; holding partial slots while waiting for more can
   stall the queue.
3. **Wait without polling.** If queued, call `resource_checkout_wait` with the
   same `resourceId`, `idempotencyKey`, and a concrete `continuation`, then end
   the turn. Never sleep, loop, or poll `resource_checkout_status`.
4. **Watch the deadline.** Check `deadlineAt` via `resource_checkout_status` on
   long runs and extend with `kind: "extend"` (new `idempotencyKey`) before
   expiry if needed; if extension is refused, stop the workload before `deadlineAt`.
5. **Always release — even on failure.** Immediately after the command exits,
   send `kind: "release"` with `resourceId`, `allocationId`, `generation`, and
   a separate `idempotencyKey`, and confirm `ended`. Inspect `endedCheckouts`
   and request fewer slots or release sooner next time if machine load stayed
   well below your grant.
