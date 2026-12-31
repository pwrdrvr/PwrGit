# GitHub Actions

## Workflows

`package-distribution.yml` compares authoritative Winget/Homebrew sources
against promoted Stable Latest. Opt-in validation plans manifests from GitHub
asset metadata, then validates macOS signatures/architectures plus native Winget
installation on separate runners. It audits every release publication/edit, including prereleases,
daily and by manual dispatch. Routine audits, including PRs, read metadata and
never download release installers. Preparation/install checks require manual
dispatch with `-f validate_assets=true` (default false); these deliberate checks
can add release downloads on cache misses. Successful native validation is
reused only for identical release bytes, manifests, validator inputs and runner
platform; restored installer bytes are always hashed and size-checked. Use
`-f validate_assets=true -f force_validation=true` to repeat native checks while
retaining installer caches. `force_validation` alone never enables downloads.
The metadata-only `package-manager-plan` artifact becomes
`package-manager-submissions` only after both native jobs pass or reuse exact
success records. Cache keys have no prefix fallback; PR success records cannot
bless main. Use `-f audit_only=true` to skip Homebrew synchronization
as well as downloads/installations. The
daily comparison fails on version drift after Homebrew synchronization. The
`homebrew` job dispatches the tap publisher after the source audit and verifies tap
`main` reached Stable Latest, with a direct tap run link on failure. The tap
commits validated cask updates automatically; routine releases have no bump PR.
An already-current cask needs only metadata reads. A changed cask's tap validation
uses verified installer caches and downloads on cache misses, independently of
the product's audit-only checks.
Immediate dispatch needs `HOMEBREW_TAP_DISPATCH_TOKEN` (fine-grained PAT for
`pwrdrvr/homebrew-tap` only, Actions write). The public-read token below cannot
dispatch; the tap also reconciles every 15 minutes. Winget submission and client
publication verification follow [the distribution runbook](../../docs/package-manager-distribution.md); generated workflow artifacts alone do not establish
publication. `release.yml` reuses the same workflow in read-only mode before
preparation and after publication, with stage-specific artifacts. Preflight
blockers stop preparation; follow-up blockers require an owned retry without
repeating GitHub publication.

Distribution public reads prefer the organization Actions secret
`DISTRIBUTION_READ_TOKEN`, an expiring fine-grained PAT with public-repository
access only and no additional permissions, shared with PwrGit, PwrSnap and PwrAgent
under selected repository visibility. Without it (including fork PRs), they
use `GITHUB_TOKEN`. It is used only for read-only comparisons/generation, not
submission or signing; do not reuse `RELEASES_PAT` or an administrator token.
The workflow logs the selected credential's name/availability, retains sanitized
complete/blocked JSON comparisons and cancels superseded runs for
the same ref. A dedicated token does not bypass GitHub's search/secondary limits.
The helper bounds header-aware retries and requires complete code/issue pagination.
`huntharo` / organization maintainers own the expiry inventory and same-name,
same-policy rotation; verify metadata/sharing and runtime reads in all three
repositories after rotation. See the distribution runbook for exact checks.

| Workflow | Trigger | What it does |
|---|---|---|
| `ci.yml` | push to `main`, PRs | Typecheck, build, unit tests, Linux + macOS + Windows desktop E2E. Unit-test jobs run `rebuild:electron-native` first — a no-op after a fresh install, which repairs a restored `node_modules` cache whose better-sqlite3 build predates the two-ABI layout. Docs/Dependabot-only PRs skip those jobs after Classify Changes (see below). |
| `preview-build.yml` | `build-preview` PR label | Unsigned macOS universal + arm64 DMGs and updater ZIPs (macOS 26/Xcode 26) + Windows NSIS installer, uploaded as workflow artifacts. |
| `release.yml` | `v*` tag push, manual dispatch with a tag, or `ci:linux-packages` / `ci:windows-signing` PR label | Tests and stages via `apps/desktop/scripts/release.mjs`. Tagged runs gate GitHub Pre-release creation on native Linux package/runtime validation, signed/notarized macOS (macOS 26/Xcode 26), and Azure-signed Windows. On same-repo PRs every job skips unless a label opts in: `ci:linux-packages` validates Linux packages on both CPUs and `ci:windows-signing` runs the real Windows signing path; both upload artifacts only. |

## CI jobs

Classify Changes compares a PR merge tree to its verified base parent. On
main it verifies that the push's before and after SHAs match the first parent
and checkout. Git reports moves as a deletion and an addition. The job summary
lists the selected files and shards.

| Change | Unit tests | Desktop E2E |
|---|---|---|
| Added or edited unit suites only | Edited suites and the reporter contract on Linux and Windows. Only explicitly listed browser-only suites run exclusively on Linux. Windows uses two lanes above 25 suites. | Skip |
| Up to four edited desktop specs only | Full Linux | Edited specs plus platform affordances on each OS |
| Portable renderer features such as diff and file tree | Full Linux plus edited Windows suites unless explicitly browser-only | Full Linux |
| Other renderer TypeScript, CSS or entry HTML, or renderer changes including an edited spec | Full Linux plus edited Windows suites unless explicitly browser-only | Full Linux plus one window, keyboard and platform smoke lane per native OS, including edited specs |
| Git or forge source, optionally with renderer or edited specs | Full Linux and Windows | Full Linux plus one native lane per OS for window/input, Git runtime, discovery, destructive workflows, edited specs and (for forge changes) forge settings |
| Harnesses, shared runtime, persistence, other product, CI, dependencies, deletions or uncertain scope | Full Linux and Windows | Two Linux and four lanes per native OS |
| Docs, agent skills or Dependabot configuration only | Skip | Skip |

Every code plan includes Linux build and lint. Windows builds, typechecks and
checks licenses whenever it has unit or E2E work. Full matrices run on a
manual CI dispatch, a PR carrying `ci:full`, and any unverified push or merge
diff. On main pushes, changelog edits and desktop manifest changes limited
to the version do not schedule product builds or tests. Other changed files
still determine the plan. Tag-triggered release builds run the release
workflow independently. The standalone
three-OS Rust transport workflow still runs for every main and release branch
push as exact-source release evidence. PRs run transport on Rust or selection
changes and with `ci:full`. The release checkpoint uses the successful normal
CI on its exact source parent, including scoped CI. Tag after verifying the
landed version/changelog-only checkpoint, as described in the
[desktop release runbook](../../docs/desktop-release-runbook.md).

Linux lint restores dependency-cruiser's content cache and the renderer bytecode
measurements from main. Only successful main lint jobs publish them. Use
`PWRGIT_DEPCRUISE_CACHE=.local/ci/depcruise pnpm lint:boundaries` for repeated
local checks in one checkout. The cache reuses extraction and analyzes the
changed dependency graph with the complete rule set.

Each selected platform builds the MCP server, desktop bundles and host helper
once. Its shards restore a tar artifact from the same workflow run, preserving
the helper's executable bit. Windows unit lanes distribute the 100 most expensive
suites first using mean timings from runs 46578982097 and 46582244867 and the
remaining-suite mean for other files. Vitest controls ordering inside each lane.

The ruleset requires `Typecheck`, `Build`, `Test` and `Desktop E2E`. The
aggregate checks compare platform results with the classifier's plan. A failed
install or skipped selected matrix fails the corresponding aggregate.

## Dependency caches

All dependency jobs pin configure-nodejs v1.7.1 to
`d416c1c78119b25fe03ee3ef78b75af0d69b10a7` and use the integrity-pinned pnpm
release in `package.json`. pnpm 12.13.0 includes the macOS pnpmfile worker
pipe-inheritance fix ([pnpm #16871](https://github.com/pnpm/pnpm/pull/16871)).

| Jobs | Mode | Installation behavior |
| --- | --- | --- |
| Linux/Windows/macOS CI install gates | Completed tree, `populate` | A miss frozen-installs and saves inline. After a probe-only hit, the producer restores the tree before compiling. |
| Linux/Windows/macOS CI lint, build, test and E2E | Completed tree, `restore` | Exact restore and Node ABI validation; missing/incompatible trees fail without installing. |
| Release, preview, docs screenshots and opt-in check benchmark | Default download store | Frozen-installs with lifecycle scripts on every run; caches Electron downloads too. |

Completed trees use the same action SHA, Node version, policy suffix and explicit
`cache-inputs` in every producer/consumer pair. The action also hashes lockfile
bytes, workspace manifests/config and `.pnpmfile.cjs`. Extra inputs cover
`.nvmrc`, the preinstall guard, Electron downloader, SQLite staging scripts and
the Linux sandbox warning's imported helper. OS, architecture, stable image
family, Node major/ABI and exact pnpm pin remain compatibility boundaries.
`packageImportMethod: auto` keeps materialized files portable. No prefix fallback
or shared `node_modules` links are used.

The action revision excludes nested `node_modules` matches from the archive
manifest before tar runs. Each workspace dependency root is archived recursively
once, preserving its relative package links and native files. This avoids tar
directory/hard-link failures when the cache glob visits pnpm symlink aliases.
The Windows restore codec also preserves producer-recorded directory-link types
when GNU tar restores a directory alias with a file-link flag. It validates
existing sources and internal targets after key/ABI checks; missing or changed
links fail. No tar overrides or dependency installs are required.

Consumers disable pnpm's implicit dependency verification/install before
`pnpm run`. They restore the MCP server output alongside the desktop build.
The existing SQLite native guards remain in unit-test jobs. A producer still
runs the full install lifecycle on a miss; no install uses `--ignore-scripts`.

Every workflow runs on GitHub-hosted runners, which are free for this public
repository. The self-hosted Tart pool shared with PwrAgnt is no longer used.

## macOS desktop E2E

Selected macOS shards run on hosted `macos-26` (ARM64) with a logged-in
desktop session and software rendering. Each shard uses one Playwright worker.
Keep the required `Desktop E2E` context on the aggregate so its name remains
stable as the number of selected shards changes.

## macOS Icon Composer runner

The macOS release and preview packaging jobs use `macos-26`. Although the
`macos-15` image contains Xcode 26, its host frameworks are too old for
Xcode 26's `AssetCatalogAgent`; Icon Composer compilation fails after Xcode
selection with missing CoreMedia/MediaToolbox symbols. The shared
`select-xcode-for-actool` action requires both a macOS 26 host and actool 26+
so release validation remains mandatory and fails early if a workflow is moved
to an incompatible runner.

## Docs/Dependabot-only PRs

The classifier checks agent instructions on every PR. Paths under `docs/`
or `.agents/skills/`, files ending in `.md` (case-insensitive), and
`.github/dependabot.yml` qualify for the documentation plan.

Do not add `paths` or `paths-ignore` to the `pull_request` trigger. Required
status checks (`Typecheck`, `Build`, `Test`, `Desktop E2E`) must still exist
on every PR; skipped jobs satisfy those checks, missing jobs leave them pending.

## Required checks stuck on "Expected"

GitHub occasionally delivers one push twice; the repository activity log
(`gh api "repos/pwrdrvr/PwrGit/activity?ref=refs/heads/<branch>"`) then shows two
identical `push` entries, and every `pull_request` workflow runs twice for the
head SHA. `ci.yml`'s concurrency group cancels one CI run before it creates any
jobs. When the cancelled run is the newer check suite, the PR page and merge
gate read that empty suite: the four required checks show "Expected" and the PR
stays `BLOCKED`, although `statusCheckRollup` reports them successful from the
other suite. Re-run the cancelled CI run (`gh run rerun <id>`) or push again.
Do not loosen the concurrency group for this; superseding stale PR runs is the
common case.

## PR labels

Keep label names namespaced when they start, skip, or narrow CI work.

| Label | Workflow | Effect |
|---|---|---|
| `ci:full` | `ci.yml` | Runs full unit, E2E and Rust transport matrices on the next PR push or reopen. |
| `build-preview` | `preview-build.yml` | Builds the unsigned macOS DMG and Windows installer for the PR. Applied label triggers a run; later pushes to a labeled PR re-run it. |
| `ci:windows-signing` | `release.yml` | For same-repo PRs, runs the release Windows prepare/build/Azure-sign/Authenticode-verification path and uploads the signed installer to the workflow run. It never creates a GitHub Release. |
| `ci:linux-packages` | `release.yml` | For same-repo PRs, runs `linux-build` on x64 and arm64: native DEB/RPM/pacman/tar.gz packaging, manifest checks and the installed-DEB smoke test, uploading the packages to the workflow run. Use it on PRs that touch Linux packaging. It never creates a GitHub Release. |

`ci:benchmark-checks` opts same-repo PRs into `check-performance.yml`: three
paired TS6/TS7 samples of identical typecheck and full-lint commands on one
hosted `macos-26` runner. Artifacts record revisions, source inventories, injected defect
rejection, versions, load and RSS. Do not compare runners or
interpret process RSS as LSP memory. Fork PRs cannot run this workflow.

If you add another label-influenced workflow path, document it here in the same
change as the workflow update.

## Release setup (secrets & variables)

`release.yml` expects two protected GitHub Environments (add required
reviewers + a `v*` tag deployment policy):

- **apple-signing** — `CSC_LINK` (Developer ID .p12, base64),
  `CSC_KEY_PASSWORD`, `APPLE_API_KEY_BASE64` (App Store Connect .p8, base64),
  `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`.
- **windows-signing** — environment variables
  `WIN_AZURE_SIGN_PUBLISHER_NAME`, `WIN_AZURE_SIGN_ENDPOINT`,
  `WIN_AZURE_SIGN_ACCOUNT`, `WIN_AZURE_SIGN_PROFILE`; environment secrets
  `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`. The protected
  job passes `--require-signing`, so missing or partial configuration fails
  instead of producing an unsigned release.

The credentialed Windows job receives a verified, self-contained stage and
does not check out the repository or install project dependencies. For PR
events, GitHub evaluates environment deployment branch rules against the merge
ref (`refs/pull/<number>/merge`), not the PR head branch. Add only the exact
merge ref being validated; if it is not allowed, GitHub blocks the deployment
before the credentialed job starts. Do not switch this workflow to
`pull_request_target`.

Optional repo secret `RELEASES_PAT` overrides `github.token` for publishing
release assets.

To cut a release, bump the version in `apps/desktop/package.json` and add its
`## vX.Y.Z` section to `CHANGELOG.md`. Follow the [pre-tag CI and metadata
gates](../../docs/desktop-release-runbook.md) before pushing `vX.Y.Z`.
Publication requires successful Linux, macOS and Windows jobs. Releases are born as GitHub Pre-releases; promote to Latest
manually after validation.

Publication first creates a draft with changelog notes. It uploads the signed
assets one at a time and compares each GitHub asset's SHA-256 digest and size
with the downloaded workflow artifact. A lost upload response can report a 422
after GitHub accepted the bytes; the publication job reconciles that asset and
continues. A rerun resumes a matching draft, and only a complete 34-asset
inventory becomes a visible Pre-release. A conflicting asset or partial
published release fails without replacing assets. Recovery from a failed run
can use its signed workflow artifacts with the updated publisher, while they
remain available; see the runbook.

`main` owns the active `N.N` train through alpha, beta, first stable, and
follow-up `N.N.P` releases. Do not create `releases/N.N` merely to promote a
beta to stable. Cut that maintenance branch only after the product owner
explicitly decides to begin the next major or minor train on `main`; choose the
current appropriate `main` commit as the branch point, even when it includes
post-release fixes or enhancements, then bump `main` to the next alpha train.
After the cut, release `N.N.P-prerelease.M` maintenance candidates and patches
from `releases/N.N` and keep the next train on `main` with its `-alpha` and
`-beta` tags before its own suffix-free stable release. Both branches may
publish suffix-free stable releases: for example, `v1.0.1` from `releases/1.0`
and `v2.0.0` from `main`.

Settings → Updates maps tag suffixes onto two axes (Stable|Beta ×
Latest|Prerelease):

| Settings slot | Tag | GitHub flag |
|---|---|---|
| Stable · Latest | `v1.0.5` | Latest |
| Stable · Prerelease | `v1.0.6-prerelease.1` | Pre-release |
| Beta · Latest | `v1.1.0-beta.3` | Pre-release |
| Beta · Prerelease | `v1.1.0-alpha.7` | Pre-release |

A suffix-free stable tag may come from either the active `main` train or a
maintenance branch. GitHub's `Latest` flag and `/releases/latest` URL name one
repository-wide release, not one per train. The current updater likewise
selects a single highest stable release globally; until train pinning exists,
users who need a maintenance-line update install it manually.

Use `-prerelease.N` for Stable candidates. It may be tagged on `main` while the
current `N.N` train is active there; after the cut, use it for that train only
on `releases/N.N`. Reserve `-alpha.N` / `-beta.N` for the active `main` train:
the Beta feed is shared and its higher SemVer next-train candidate would hide a
maintenance `-alpha` or `-beta`. Every prerelease tag must stay a GitHub
Pre-release so it cannot steal `/releases/latest` from the Stable train. The
updater pins electron-updater to the selected tag via the generic GitHub
download feed.

## macOS architectures

Release builds universal and arm64 on separate protected runners from the same
verified deploy stage. Preview builds both sequentially in one stage. `PwrGit.dmg` remains universal; `PwrGit-arm64.dmg` is the
Apple Silicon alias. Both versioned DMGs, ZIPs and ZIP blockmaps ship together.
`release.mjs` verifies each app. The publisher downloads the signed targets once, hashes both
ZIPs for `latest-mac.yml`, and copies the verified DMGs to their stable names.
It retains the complete directory for 90 days and publishes from that directory.
The manifest includes both ZIP descriptors and a universal legacy fallback. The pinned updater chooses
arm64 on Apple Silicon (including Rosetta) and universal on Intel.

Use the guarded release workflow to publish macOS. Direct macOS publication
through `pnpm release` is rejected so electron-builder cannot publish an
unvalidated intermediate manifest. `package` and `package:dryrun` still build
both architectures locally without publication.

## Windows installer name

The release publishes two installer assets that are the same bytes:
`PwrGit-<version>-windows-x64-setup.exe`, which `latest.yml` names and
electron-updater downloads, and `PwrGit.Setup.exe`, a stable alias so
`releases/latest/download/PwrGit.Setup.exe` keeps working across versions. The
versioned asset is never renamed away.

`windows-sign` cuts the alias with
`apps/desktop/scripts/windows-release-artifacts.mjs`, after the Authenticode
verification step and never before it: the alias is a byte-for-byte copy and
would otherwise inherit an unsigned intermediate. The script checks each
installer against its `SHA256SUMS` entry before copying and the copy against the
original after, and refuses an architecture it has no agreed alias for rather
than pointing a stable URL at the wrong installer. The aliases stay out of
`SHA256SUMS`; the runbook says why.

The name has no space on purpose. GitHub Releases replaces spaces in an
uploaded asset's filename with periods — on `gh`, the REST API and the web UI
alike — and a later rename cannot restore one, so `PwrGit Setup.exe` would
publish as `PwrGit.Setup.exe` regardless. Naming the build output that way
keeps it spelled the same as the published asset. A future Windows ARM build
takes `PwrGit.Setup.Arm.exe`. This does not match the macOS aliases
(`PwrGit.dmg`, `PwrGit-arm64.dmg`), which are already published URLs that must
keep working; each platform keeps its own spelling deliberately.

### macOS main executable UUID

Electron's stock launcher has the same `LC_UUID` in unrelated apps that use the
same Electron build. Apple [TN3178](https://developer.apple.com/documentation/technotes/tn3178-checking-for-and-resolving-build-uuid-problems)
explains that some network subsystems use this UUID to identify the app and may
cross-apply restrictions when it collides; see also
[TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy).

PwrGit's `afterPack` hook replaces only the staged
`PwrGit.app/Contents/MacOS/PwrGit` UUID. It derives one UUID per CPU type/subtype
from the bundle ID, app version and Electron version. Thin arm64/x86_64 and
universal binaries use the same derivation, so the hook can run before and after
merging without changing a slice a second time. A repeat build with those inputs
is reproducible; a new app or Electron version receives new UUIDs. Custom
Electron builds with different launcher code must have distinct Electron
versions rather than reuse the same identity tuple.

This deliberately leaves `com.pwrdrvr.pwrgit`, helper bundle IDs, the Developer
ID signing identity, entitlements, and Electron Framework UUIDs unchanged.
Changing `LC_UUID` invalidates the old signature; electron-builder signs after
the hook. Never apply this hook to installed or already distributed apps.
The hook and helper travel in both signing-input archives and the deploy stage.
Windows and Linux return without touching their executable.

For a packaged app, inspect `dwarfdump --uuid PwrGit.app/Contents/MacOS/PwrGit`
and verify with `codesign --verify --deep --strict --all-architectures PwrGit.app`.
The universal app should have distinct arm64 and x86_64 UUIDs; its arm64 UUID
should match the standalone arm64 app built with the same versions. Compare
against sibling products to confirm separation. The test suite also uses real
Mach-O executables, `lipo`, `dwarfdump`, and ad-hoc signing on macOS.

**Symbols:** the upstream Electron launcher dSYM no longer matches the
personalized main executable. If collecting native launcher crash symbols,
copy the corresponding upstream launcher dSYM and align its UUID for each
architecture with the shipped executable before indexing/uploading it. Align
any generated Breakpad/Crashpad module identifiers too, and retain the original
and personalized UUID mapping with the release symbols. This hook intentionally
accepts executables only; do not run it against a dSYM (`MH_DSYM`). Electron
Framework UUIDs and its upstream symbols remain unchanged. This repository does
not currently stage or upload launcher dSYMs.

Binary and signing tests establish UUID separation and correct ordering; they
do not establish how existing macOS permission decisions migrate. A signed
upgrade and local-network permission test alongside sibling apps remains a
manual release validation task. No installed-app mutation is part of this fix.

## Native Linux release packages

`linux-build` runs unprivileged packaging on `ubuntu-24.04` (x64) and
`ubuntu-24.04-arm` (arm64) for tags and dispatches, and for same-repo PRs
labeled `ci:linux-packages`. It uses the worktree's
pinned dependencies and separate per-format packaging passes for DEB, RPM,
pacman and tar.gz. All native packages embed the corresponding updater marker;
portable archives carry none. Both manifests and SHA-256 manifests are generated
from verified final bytes. Installed DEB runtime checks use disposable Xvfb
sessions, isolated app data, the shipped sandbox, SQLite and bundled Git/LFS.
No release job publishes until both Linux runners and both signing jobs pass.
The complete inventory has 34 assets. Linux package files are not signed;
updates verify manifest SHA-512, and downloadable SHA-256 sums include aliases.
See the [runbook](../../docs/desktop-release-runbook.md) for filenames, update
behavior, distro smoke checks and the first-publication boundary.

## Unit and desktop E2E retry reports

Each CI test slice runs its original selection once. One targeted retry in
the same job can select at most 20 initially failed tests. Unit retry
selection requires a complete inventory and normal process shutdown.
Identifiable assertions and Vitest timeouts with a confirmed test-body
marker are eligible in unit tests. Call `markRetryableTestBody(task)` at the
start of the callback after fixture setup. Both E2E attempts have Playwright
in-process retries disabled. E2E accepts identifiable assertions and the
specific `git worktree list` race where Git reports missing linked-worktree
metadata. Unclassified failures, runner errors, and ambiguous selections
block the required checks.

On Windows, a fresh runner is scheduled only when a test with a confirmed
body timeout times out again on its targeted retry. Every remaining failure
in the lane must qualify, and the fresh runner executes at most 20 tests
across all lanes. The required `Test` job checks the lane results, the
collector, and the exact replay result. Assertions that still fail and
incomplete retry reports block the gate. The Linux unit and Desktop E2E
jobs have no fresh-runner fallback.

On macOS release runs (`release.yml`), each full shard runs its original
discovery with the CI completion reporter, retries only positively
identified failed test IDs in-shard, and transfers eligible persistent
assertions (including generated `fast-check` assertions whose seed matches
the test's run-bound `propertySeed`) or confirmed body timeouts to one
bounded fresh `macos-26` replay (`macos-unit-replay`) when every remaining
failure in the shard qualifies. Non-reproducible generated failures, unsafe
failures, incomplete inventories, missing normal-shutdown receipts,
unexpected skips, and over-budget selections stay red. `macos-unit-results`
validates every shard's attempt-bound receipt (run ID, commit SHA, release
ref, and shard plan digest) on `ubuntu-latest`; `macos-unit-replay` is
skipped entirely on all-green or in-shard-recovered runs, and a GitHub rerun
of a failed replay job repeats only the saved unresolved tests. Both macOS
signing (`sign`) and release publication (`publish-release-assets`) gate on
all shard results, the collector, and exact replay completion when required.

Lane results carry the run ID, attempt, commit, ref, and test plan digest.
For a partial workflow rerun the collector uses the latest matching result
from each lane. A failed replay can be rerun explicitly through GitHub
Actions using those same selections. Test cases using `markRetryablePropertyBody`
retain their generated cases across attempts within a workflow run while
preserving random variation across independent runs and batches.

The `ci-flake-report-<attempt>` artifact includes the original failure,
the targeted retry disposition, and any fresh Windows replay verdict.
Missing slice reports are listed explicitly, including on partial reruns.
Unit diagnostics include periodic progress snapshots, the exact failure
kind and reason, and the shutdown receipt. Raw unit and replay diagnostics
are named by attempt so an earlier failure stays available. Git tripwires
are uploaded when present. The initial unit command is bounded to 17
minutes, and the unit retry and Windows replay commands to five minutes
each. Cancellation of the entire workflow can prevent artifact upload.
