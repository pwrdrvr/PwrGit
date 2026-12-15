# Clone and fork

This guide covers clone and fork against forge instances and how fork remotes are written. It was moved from
[apps/desktop/src/main/git/AGENTS.md](../../../apps/desktop/src/main/git/AGENTS.md).

Code paths in backticks are relative to [apps/desktop/src/main/git](../../../apps/desktop/src/main/git/).

## Clone and fork reach a forge INSTANCE, not a forge

**Every provider lookup passes the hostname from the request.**
`CloneService` and `ForkService` call `ForgeRepoRegistry.get(kind, hostname)`.
With only the kind it returns the **SaaS** provider, so github.com answers for
`ghe.acme.example`. A slug on both then confirms, clones or forks the wrong
repository, silently. Clone search passes the selected hostname or searches each enabled, signed-in
instance allowed by the profile (`Profile.forgeHosts`, narrowed through
`filterForgeStatusesForProfile`) when the user chooses All forges. Bare-term
searches on private/self-hosted instances (`!isSaasForgeHost`) search the full
instance so orgs the profile has not cloned yet stay discoverable; public SaaS
instances check the profile's known owners first and fall back to an unscoped
search when those owners yield no matches or a non-auth error.

- Resolving an instance is not permission to use it. Anything that spawns a
  CLI also calls `forgeBlockAt(status, provider.hostname)`, including
  `runClone`'s CLI branch and `fork`, which writes.
- SSH and HTTPS clones are plain git and are deliberately not gated. The
  per-host switch governs the forge, not `git clone`.
- The local-checkout index (`repoKey`) is keyed on the hostname, because two
  instances can host the same slug.

`apps/desktop/src/main/forge/AGENTS.md` has the whole rule, including why a
hostname is never evidence of which forge runs on it.

## A fresh clone of a fork keeps its original through `keepForkOriginal`

`repo:clone` (with `upstream`) and `repo:fork` add the fork's original after
the transfer, through one helper in `fork-remotes.ts`.

- **Read the remotes first.** `gh repo clone` of a fork writes `upstream`
  itself, so a bare `git remote add upstream` failed. A remote that already
  points at the original is kept. If another repository has the name, the
  original goes to `upstream-2`.
- **Main asks the forge again before the transfer.** `CloneService` refuses a
  slug that is not the source's `parent` or `root`, so a renderer cannot get a
  remote written for any slug. If only the remote fails, the clone succeeds
  (`ClonedRepo.upstreamFailure`). An error would offer a retry into the folder
  it just made.

## Forking a checkout in place: add `upstream` first, then re-point `origin`

`ForkService.forkCheckout` forks the checkout's source and points the checkout
at the fork. Nothing is cloned or moved. The remote rewire (`fork-remotes.ts`)
is the whole operation.

**Add the upstream remote, then change `origin`'s URL in place. Never rename
`origin`.** `git remote rename origin upstream` rewrites every
`branch.<name>.remote`. Every branch then tracks the ORIGINAL, and the next
push goes to the repository the user cannot push to. With the correct order,
branches track `origin`, which is now the fork.

- **A separate `pushurl` is re-pointed too.** The fetch URL does not decide
  where a push goes. `SshRemoteRecovery` deliberately *keeps* a custom push
  URL, because it changes how you reach the same repository. This changes
  which repository you push to.
- **An existing remote is never overwritten.** `planUpstreamRemote` reuses a
  remote that already points at the original, else takes `upstream` or a
  suffixed variant. The user may have configured a remote (a mirror, a second
  fork).
- **Copy only the default branch by default where the forge supports it.**
  For an in-place fork, check local branches tracking `origin` against its
  live symbolic HEAD before creating the fork. If a tracked branch would
  disappear on the next prune, stop and offer the full copy or a change of
  tracking. Never publish local branches to compensate. The post-fork
  fetches still omit `--prune`. Reusing an existing fork leaves its branches
  alone. MCP callers can request all branches with `defaultBranchOnly: false`.

Four entry points raise `ForkCheckoutDialog`: the sidebar repo row's
read-only mark, the fork action on REMOTES' `origin` row, the worktree
header's `read-only` chip, and a forge-refused push. A mark that states the
constraint must also offer the way past it.

- The sidebar's `Fork…` button is the OTHER operation (`repo:fork`: search,
  fork, clone elsewhere), seeded from the selected row by `forkSeedFromRepo`.
- The marks do not ask the forge if a fork exists (a round trip per row).
  After its preflight, `forkCheckoutAction` says "Switch origin to my fork"
  instead of "Fork & switch origin".
- `pushWasDenied` (git-service.ts) classifies the one push failure with a
  remedy in PwrGit. It excludes a protected branch, which reads almost the
  same on GitLab but means the opposite about access.

## Recent history only: a period or a count, always with `--no-single-branch`

The Clone dialog's "Recent history only" sends `repo:clone`'s `history`:
`{ kind: "days" }` (90 days, 180 days, 1 year, or Custom) or
`{ kind: "commits" }` (100, 1,000, 5,000, or Custom). `cloneHistoryArgs`
turns it into `--shallow-since=<UTC instant>` or `--depth N`, each with
`--no-single-branch`. Full history (no `history`) runs exactly the command it
always did.

- **The instant is computed in main** from the service's clock, never handed
  to Git's approxidate, so the period is the one the user picked and tests can
  pin it.
- **`--depth` alone implies `--single-branch`.** Git then fetches only the
  default branch *and* rewrites `remote.origin.fetch` to name it, so every
  other branch is missing from PwrGit on every later fetch too. With
  `--no-single-branch` every branch and tag arrives with its own recent
  history; one with nothing in the period still arrives with its tip commit.
- **A period with no commits fails in Git** ("no commits selected for shallow
  requests"): a quiet project. That is `shallow_no_commits`, with a message
  that suggests a longer period or a count.
- **A plain local path ignores both options** ("use file:// instead"): Git
  hard-links objects instead of running a transfer. A local source with a
  limit clones from `pathToFileURL(path)`.
- **Never fall back to a full clone.** A limit `validateHistoryLimit` rejects,
  a CLI whose product has `cliCloneTakesGitOptions: false` (GitCafe), or a
  server that refuses shallow requests (`isShallowUnsupportedError`: dumb
  HTTP, old servers) each fail with a reason. `gh` and `glab` get the options
  after `--`.
- Fork… and "Clone from: your fork" clone full history; `ForkService` passes
  no limit to `runClone`.

A shallow repository, cloned here or elsewhere, is read by
`shallow-history.ts`: `rev-parse --is-shallow-repository` plus the common
directory's `shallow` file (linked worktrees share it). `graph:lanes` attaches
`shallow` per request, never cached with the lanes, because deepening moves no
ref. `remote:deepenHistory` is the only thing that fetches older history: a
tracked fetch (`--deepen=N` or `--unshallow`, remote after `--`, configured
remotes only) that keeps the fetch refspec as it is. Design:
`design/Shallow Clones - UX Review.dc.html`.

