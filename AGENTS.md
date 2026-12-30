# AGENTS.md

Guidance for coding agents (and humans) in PwrGit, a cross-platform Electron
git client in the Pwr family (siblings: PwrSnap, PwrAgnt). Nested `AGENTS.md`
files beside the code carry the detail; read the ones on the path to what you
change.

## Rules that always apply

1. **Use the `.nvmrc` Node for `pnpm i`, tests and builds.** PwrAgent's project
   environment already puts the pinned Node on `PATH`. Compare `node --version`
   with `.nvmrc` once at thread start, ignoring the leading `v`. Repeat the
   check only if `.nvmrc` changes. If the versions match, run `node`, `pnpm`,
   and `vitest` directly without sourcing nvm or running `nvm use`. If they
   differ, use the PATH fallback in
   [Set up a checkout or worktree](#set-up-a-checkout-or-worktree).
2. **Run `pnpm lint` before pushing code changes.** It is exactly what CI's
   Typecheck job runs. For release-only version/changelog checkpoints, follow
   the release skill's exact-source CI gate instead of repeating local checks.
   New repo-wide checks go in its chain in the root `package.json`, not in a
   new CI step.
3. **Read [docs/guides/ui/ground-rules.md](docs/guides/ui/ground-rules.md)
   before adding or changing visible UI**: terse copy, one close button,
   nothing that moves on its own. `pnpm lint:ui-copy` checks part of it.
   **A PR that changes visible UI has before/after screenshots** with
   contrived data. You don't need the live app:
   [docs/pr-screenshots.md](docs/pr-screenshots.md) covers harness renders,
   `design-shots.spec.ts`, and `gh --attach`. "Not launched" is not a reason to
   skip. If nothing can show the change, say why and ask the operator.
4. **Never make CI green by adding a `minimumReleaseAgeExclude` entry or a
   license id.** Both are supply-chain or legal decisions; read
   [scripts/AGENTS.md](scripts/AGENTS.md) first.
5. **Never launch Electron directly or target the generic `Electron` app.**
   See [Launch the dev app](#launch-the-dev-app).
6. **Every new `AGENTS.md` gets a sibling `CLAUDE.md` symlink**
   (`ln -s AGENTS.md CLAUDE.md`).
7. **A bug fix states the rule it broke as a property, model or oracle
   test, and confirms that test fails on the pre-fix code.** Do the same for
   new rule-heavy logic, state machines, concurrency, and code that re-derives
   git state. Example tests alone check only what their author expected. Here
   they have asserted the bug as correct.
   [docs/property-model-oracle-testing.md](docs/property-model-oracle-testing.md)
   says what each kind is and how to write one.
   Use the [model-based bug hunt skill](.agents/skills/model-based-bug-hunt/SKILL.md)
   to reproduce bugs, widen the search, and verify pinned cases.
8. **Run visible Electron E2E through PwrSuiteLab Control MCP on its dedicated
   E2E VM.** Ordinary Playwright Electron tests open desktop windows even
   without `--headed`. Read [docs/headed-e2e-pwrsuitelab.md](docs/headed-e2e-pwrsuitelab.md)
   before running them. `lab_e2e_run` starts the VM when needed. Report missing
   access, capacity or ownership; never silently fall back to the physical
   desktop. Existing GitHub Actions jobs and genuinely hidden harnesses keep
   their own execution paths.
9. **Reserve CPUs and cap parallelism for substantial local work.** Follow
   [PwrAgent CPU checkout](docs/local-cpu-checkout.md) for direct tool flags
   and budgets. Use `min(4, capacity)` for focused checks,
   `min(8, max(1, capacity - 2))` for heavy runs and 4 CPUs as fallback.
   Discover capacity, wait without polling and always release. In Code Mode
   use `resource_checkout_acquire` with `finally`. Run routine Dev launches
   and lightweight checks directly.

## Branch workflow

The operator can override these defaults, including model and delegation.
Use `manage_thread_reactions` on the work thread when available.

- 🔭 For UX or workflow changes, use the **Claude provider, Opus 5.6, 1M
  context, high effort** when available. Design before coding and review
  the implementation afterward. If the primary thread uses that configuration,
  do both there. Otherwise use one Claude child in the **same worktree** for
  both. If unavailable, do both in the primary thread and report the fallback.
  Add 🔭 after review and fixes.
- 👀 Add when starting all three audits on the committed branch before PR.
  Use [model-based bug hunting](.agents/skills/model-based-bug-hunt/SKILL.md),
  [scaling](.agents/skills/pwrgit-scaling-audit/SKILL.md) and the external
  `ge-deterministic-simulation-testing` skill. If that skill is unavailable,
  replay relevant races and faults with controlled time and completion order.
- 🚀 Add after running branch review with auto-fix.

After major changes, clear only affected milestones and restore them on
rerun. Keep 🔭 for unrelated edits. CI fixes and conflict rebases alone
require no reruns.

## Set up a checkout or worktree

Each checkout or worktree needs its own `pnpm i` from the repo root.

**Only if the Node version check failed**, prepend the pinned Node's `bin`
directory to `PATH` for the command you need. If the pinned binary is missing,
first follow the `nvm install` step in
[Development setup](CONTRIBUTING.md#development-setup).

```bash
PATH="$HOME/.nvm/versions/node/v$(cat .nvmrc)/bin:$PATH" pnpm i
```

Under Homebrew Node 26, renderer tests that access `localStorage` can fail
with `window.localStorage` undefined. A Node version mismatch can also cause
native-module ABI errors. Both can look like regressions in your change.

A `preinstall` guard ([scripts/check-node-version.mjs](scripts/check-node-version.mjs))
refuses a Node that doesn't match `.nvmrc`. One `pnpm i` stages
`better-sqlite3` for both this Node (vitest) and Electron (the app), so
`pnpm test` and `pnpm dev` need no rebuild between them
([apps/desktop/AGENTS.md](apps/desktop/AGENTS.md) has the layout). If you see
*"better_sqlite3.node was compiled against a different Node.js version"*, run:

```bash
pnpm --filter @pwrgit/desktop run rebuild:electron-native
```

Never `pnpm rebuild better-sqlite3` from the repo root. It silently no-ops
(the package is a desktop dependency), and only `new Database()` fails
afterwards.

Don't share `node_modules` between worktrees: workspace imports resolve into
the donor checkout, and installs mutate its dependencies.

**Linux:** if Electron reports the fatal SUID sandbox error, run
`pnpm fix:linux-sandbox` (sudo for chown/chmod only). Don't run the app as
root or disable its sandbox. The install-time warning alone is advisory.
Re-run the fix after Electron is replaced.

## Common commands

```bash
pnpm dev        # run the app (electron-vite dev)
pnpm build      # production build
pnpm build:native # explicit host Rust MCP helper build
pnpm test       # vitest across the workspace
pnpm typecheck  # TypeScript 7 native compiler across packages
pnpm lint       # every check CI runs, cheapest-first
```

Rust compilation is explicit: run `pnpm build:native` when you need native MCP
or after changing `crates/pwrgit-mcp`. Install, Dev, JavaScript builds and tests
do not compile Rust automatically. Native transport tests need this build first;
without a helper the app can run with native MCP unavailable. CI requests the
host build before those tests; release staging alone requests `--universal`.

`pnpm lint` chains `lint:agent-instructions` → `lint:syntax` →
`lint:forge-kinds` → `lint:ui-copy` → `lint:colors` → `deps:maturity` → `licenses:check` →
`lint:boundaries` → `typecheck` → `check:renderer-bytecode`.

- `deps:maturity` enforces the seven-day dependency cooldown;
  `licenses:check` gates every shipped license.
  [scripts/AGENTS.md](scripts/AGENTS.md) explains both, and which of the three
  license scripts actually judges a dependency.
- `lint:boundaries` (dependency-cruiser, `.dependency-cruiser.cjs`) keeps main,
  preload and renderer separate bundles sharing only `@pwrgit/shared`.
  Violations type-check and bundle, then fail at launch.
- `typecheck` is the unused-code gate (`noUnusedLocals` /
  `noUnusedParameters`). Two blind spots: a leading `_` exempts parameters
  *and imports* (don't use it to hide a dead import), and an export nobody
  imports is never flagged (grep for a symbol after deleting its last import).
  An unused binding in a test is often a missing assertion. Compiler selection
  (TS7 vs TS6) is in [scripts/AGENTS.md](scripts/AGENTS.md).

Full-app E2E builds and runs in the lab VM through MCP; its own guide is
[apps/desktop/e2e/AGENTS.md](apps/desktop/e2e/AGENTS.md). Read
[docs/headed-e2e-pwrsuitelab.md](docs/headed-e2e-pwrsuitelab.md) first, including
for a single spec, screenshot spec, or direct Playwright command.

## Launch the dev app

Several Pwr Electron apps and checkouts run on this machine at once, so it is
easy to drive the wrong one.

- Reuse an existing `PwrGit` window when suitable. Otherwise launch with the
  **Dev** action in `.codex/environments/environment.toml` or use the shell
  commands below. Don't start a second isolated instance just to look at
  something.
- For Computer Use, never target the generic `Electron` name or
  `com.github.Electron`. Resolve the PwrGit window's exact Electron app path
  and confirm it belongs to this checkout. If you can't tell, stop.
- Shells hosted by another Pwr app can inherit `ELECTRON_EXEC_PATH`,
  `ELECTRON_CLI_ARGS` or `ELECTRON_MAJOR_VER`, which silently launch PwrGit
  through a sibling's Electron. Use the pinned Node and clear those variables
  when launching from a shell.

  ```bash
  corepack enable
  env -u ELECTRON_EXEC_PATH -u ELECTRON_CLI_ARGS -u ELECTRON_MAJOR_VER pnpm dev
  ```

  If the Electron binary isn't from this worktree's `node_modules`, or the
  user-data directory isn't PwrGit's, stop that process and relaunch.

## Packaging & releases

Packaging goes through `apps/desktop/scripts/release.mjs`
(`pnpm --filter @pwrgit/desktop package:dryrun` builds a local unsigned DMG).
A release is a pushed `vX.Y.Z` tag matching `apps/desktop/package.json` and a
`CHANGELOG.md` section (`pnpm release:check`). Tag suffixes: none = Stable
Latest, `-prerelease` = Stable Prerelease, `-beta` = Beta Latest, `-alpha` =
Beta Prerelease. CI, preview builds and signing:
`.github/workflows/README.md`. The macOS icon needs Xcode 26's actool; see
"macOS app icon" in [apps/desktop/AGENTS.md](apps/desktop/AGENTS.md).

## Docs & conventions

- Agent guidance lives in `AGENTS.md`, not in READMEs or code comments.
- Put it in the smallest scope that needs it: a nested `AGENTS.md` beside the
  code it governs. Long operator procedures go in `docs/`, with a one-line
  pointer that says when to read them. Keep every `AGENTS.md` brief.
- Codex silently drops AGENTS.md text past 32 KiB, counting every file from
  the root down to its working directory. `pnpm lint:agent-instructions`
  (CI runs it on every PR) keeps this file under 24 KiB, each root-to-folder
  chain under 28 KiB, and every link resolving. Move detail into
  `docs/guides/<area>/` and leave a rule plus when-to-read line here.
- Symlink `CLAUDE.md → AGENTS.md` beside every `AGENTS.md`.
- Use the [PwrGit scaling audit skill](.agents/skills/pwrgit-scaling-audit/SKILL.md)
  when changing work that scales with repositories, worktrees, remotes, refs,
  history, or renderer refreshes and event bursts.
