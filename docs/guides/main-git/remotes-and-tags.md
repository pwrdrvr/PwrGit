# Remotes, fetch, push and tags

This guide covers remote commands: tag fetching, activity tracking, change events, publishing, credentials and SSH host trust. It was moved from
[apps/desktop/src/main/git/AGENTS.md](../../../apps/desktop/src/main/git/AGENTS.md).

Code paths in backticks are relative to [apps/desktop/src/main/git](../../../apps/desktop/src/main/git/).

## Fetch never rewrites a tag; the published remote is compared, not trusted

Git keeps one `refs/tags/*` for every remote, and an ordinary fetch only adds
missing names. A tag re-cut on origin therefore stays at its old object here.
`tag-sources.ts` handles that beside Git's namespace, not inside it. Design:
`design/Published Tags - UX Review.dc.html`.

- **No fetch helper passes `--tags`, `--force` or `--prune-tags`.** They
  override `remote.<name>.tagOpt=--no-tags`, download every tag-only history,
  and let the last remote fetched rewrite a shared name. Never edit the
  user's config to add tag refspecs either.
- **A remote's tags live in SQLite** (`remote_tags`, 0047), keyed by remote,
  from one `ls-remote --tags`. A Git ref cannot point at objects that are not
  here. The publisher is the chosen remote, else origin, else nobody; never
  the last one fetched.
- **Listing is a full scan (protocol v2 has no "changed since").** So it never
  rides on every Fetch: explicit Refresh is a tracked activity. The automatic
  checks live in `tag-auto-check.ts` (own timeout, no lock, yield to tracked
  work, never `--no-tags`): the Tags tab's (stale after 10 min) and the one
  after Fetch, explicit fork sync or bulk sync (stale after 1 h, else a
  name + id recount). The second obeys the sync menu's "Check tags after
  sync" (`general.tagCheckAfterSync`, on by default), runs at most
  `TAG_CHECK_CONCURRENCY` at once, and shares one check per repository. An
  unchanged re-listing writes one SQLite row. No cap: a moved old tag is
  found by the next listing.
- **Adopting is one tag:** `fetch --no-tags <remote> +refs/tags/<n>:<staging>`,
  check the staged object is the reviewed one, then one `update-ref --stdin`
  that pins the previous value under `refs/pwrgit/replaced-tags/<ms>/<n>`,
  swaps `refs/tags/<n>` with its old value as the lease, and drops the staging
  ref. An OID kept only in SQLite would not survive `gc`.
- **A moved tag is marked wherever it is drawn by name, not only counted.**
  The sidebar's preview rows (`repo:refs` `tagMoves`) and the lineage
  (`graph:lanes` `movedTags`, computed per request, never cached with the
  lanes) both read `TagSourceStore.moves`, the same comparison as the count.
  Their chips take the value through the Tags tab's one flow
  (`take-published-tag.ts`). PwrAgent's re-cut v1.4.1 was counted in
  "10 tags differ" while its row and chip looked current. A re-count returns
  true when the differing *set* moves, even at the same count; that is what
  emits `graph:changed`. Design: `design/Moved Tags Where You Look - UX Review.dc.html`.
- **Read local tags as name + id only** for comparisons. `objecttype`,
  `*objectname` or `creatordate` read every object (27 ms -> ~400 ms on 20,000
  tags). The tab's creator-date order is cached until that listing changes.
- `tag-sources.test.ts` pins first-run conflicts, primary vs other remotes,
  tag-only history, `--no-tags`, kind changes, stale reviews and the
  20,000-tag cost. Its cost line prints with `--reporter=verbose`.
- The rules themselves are property and model tests, with git as the oracle:
  `fetch-tags.property.test.ts` (no sync rewrites a tag, follows tag-only
  history or ignores `--no-tags`), `tag-sources.git.property.test.ts`
  (statuses, the stored count, Take and Keep through the handlers),
  `tag-sources.property.test.ts` (parsing, classification, the sidebar and
  Tags tab naming one publisher, concurrent and stopped listings) and
  `tag-auto-check.property.test.ts` (the ceiling, the switch, `--no-tags`
  and the failure back-off under any interleaving). Run them after any
  change here.

## What the worktree Pull button fetches

With no saved choice, `WorktreeHeader` dispatches `remote:pull` even on a
fork. The handler runs `pullFastForward` under the repository and checkout
locks. Its required target is the checkout's configured remote and single
`branch.<name>.merge` head. With no other active or watched branches this
is the entire fetch. The source and the remote-tracking destination
can both differ from the local branch name. A local upstream (`remote = .`)
requires no transfer of its own. An absent or ambiguous mapping stops
integration. Independently watched tips can still be fetched.

The command uses an explicit refspec and an empty command-line refmap. It
leaves fetch configuration, unrelated refs, tags and `FETCH_HEAD` alone.
Pull checks the checkout and Git's resolved upstream again before stashing
or fast-forwarding. Updating the local branch index and worktree still costs
time. Tracked Pull skips the automatic tag listing, whose publisher could
be a different remote.

The Pull menu remembers source-only and sync-and-push choices. Those go to
`remote:syncFork`, which refreshes both tracked and source remotes before
integrating the source. This path produced the reported
`git fetch --prune --progress --multiple origin upstream` under a Pull
activity. Older versions removed the preference for the then-default Sync.
The separate “Keep syncing” answer survives, but an absent preference alone
cannot distinguish a past Sync pick from an untouched default.

Header Fetch (`remote:fetch` with `activeBranches`) and ordinary Pull use
the branch selection below (including explicit watches and cached open PR/MR
branches authored by the signed-in user, capped at 20 per repository). Fetch
only updates remote-tracking refs. Pull integrates the focused checkout as
above. It can also fast-forward clean attached worktrees following a watched
branch, after rechecking each route under its own worktree lock. An unoccupied
local branch stays where it was. Its watched remote tip and reachable objects
are available offline after a successful fetch. An explicit remote selection,
Reset to Remote and repository Fetch all (`remote:fetchRepo`) retain their
separate scopes. Header Fetch also offers **Fetch all branches**
(`remote:fetchRepo`) in its split menu, and on-demand branch discovery
(`remote:discoverBranches` via `ls-remote --heads --refs` with zero object
transfer and a 5-minute per-repo name-only cache, paired with single-branch
`remote:fetchBranch`) lets Cmd+K (focused repository only), Branches, Remotes,
and the Branch Switcher find and fetch newly pushed remote branches without
widening scheduled sync budgets.
Sidebar Pull recent uses `remote:bulkSync` in `soft-pull` mode for the
selected repositories. It keeps the separate “Sync forks with upstream”
setting and per-repository choices. Its scope is described below.

### A deleted upstream is not a failed fetch

Pull returns `upstream_branch_gone` when the remote answered and the tracked
branch is not there. Report it only for an absence Git confirmed: `ls-remote`
without the branch, or "couldn't find remote ref" for the one ref asked for.
Never infer it from a missing local tracking ref, which an offline remote also
leaves behind. A confirmed absence stands even when fetching the batch's
other branches then fails. The message must not say to retry. On a primary checkout the
renderer offers a switch to the default branch (`checkout-notice.ts`).

### Local fetch comparison

Three runs per command, rotating order, each started from a fresh copy of
the same checkout with two local remotes, one incoming main commit, a
stale tracking ref and an unrelated branch containing 8 MiB of random data.
Each remote also advertised the indicated number of additional branch
names. Git 2.56.1-dev-pwrgit.2 used local upload-pack with tracing enabled
and `fetch.unpackLimit=1` to make new pack bytes measurable.

| Extra branches per remote | Two remotes with prune | Tracking remote with prune | Tracked head only |
| ---: | ---: | ---: | ---: |
| 64 | 277 ms | 220 ms | 45 ms |
| 128 | 406 ms | 267 ms | 47 ms |
| 256 | 504 ms | 337 ms | 52 ms |

At 256, the medians on immediate repeat were 98, 42 and 37 ms respectively.
The initial commands started two, one and one upload-pack processes and
installed 8,391,851, 8,391,582 and 261 pack bytes. Wildcards select matching
refs, while Git transfers missing objects. These medians cover fetch alone.
They do not measure full application latency or explain how much of the
reported 30 seconds without output came from fetch scope.

## Bulk sync fetch scope and case-folding ref stores

Manual bulk **Fetch all** runs a full refresh over eligible configured
remotes, including pruning, tag auto-following and remote HEAD updates.

**Watched branches** are stored in SQLite by repository, remote and short
remote branch name. The eye in Branches or Remotes and the Watched tab
manage this set independently of pins and Git upstreams. App MCP exposes
`pwrgit_app_tracking_list`, `pwrgit_app_tracking_search` (substring within the
watched set), `pwrgit_app_tracking_add` and `pwrgit_app_tracking_remove`.
All require repository metadata read access. Changes also require an explicit
`repository.tracking.write` grant. No role gains it automatically.

The worktree buttons, Fetch/Pull recent and scheduled runs share a selection
per repository. A watch keeps the repository in Recent even after visits expire.

- Include watched branches even without a checkout. Add up to 20 distinct
  other worktree upstreams. The button's focused checkout comes first, then
  the most recent visit or user-authored commit in the last seven days.
  The currently selected worktree counts as active. Background fetches
  cannot extend recency by moving HEAD.
- Skip idle worktrees and cached merged PRs whose head still matches the
  checkout, including squash merges. Reused branch names with different
  tips remain eligible. Explicit watches and the button's focused checkout
  take precedence. Manual Try pull all includes all attached worktrees.
- Scheduled and recent pulls apply clean-only fast-forward checks to the
  selected worktrees. The separate fork sync option can add source and
  writable sibling refs. An unrelated default branch is not included just
  because it is the default.
- Git receives the deduplicated branch list in one fetch per targeted remote.
  For example, 20 linked worktrees following 20 branches on origin normally
  use one transfer. Each checkout still needs its own local safety check.
  Only the first configured fetch URL identifies a remote for reuse. Copying
  a fetched tip to a mirror uses the previous tracking OID as a lease. A
  lost lease makes the mirror fetch its own current tip.
- Transfers pass `--atomic --no-prune --no-prune-tags --no-write-fetch-head
  --no-tags --refmap= --stdin --progress` so Git protocol v2 advertises only
  the requested branches and skips tag following (published tags stay on
  `tag-auto-check.ts`'s hourly cadence and manual Fetch).
- Standard remotes with no active targets are skipped (`reason: "not_targeted"`)
  without network I/O. Honor exact, wildcard and negative fetch mappings
  and worktree-specific upstream overrides. Skip unsafe or ambiguous
  destinations without falling back to a wildcard fetch.
- If a requested branch was deleted on the remote (`couldn't find remote ref`),
  that remote falls back to `ls-remote --heads --refs` with the requested
  names. For a list too long for the Windows command line, it lists all
  heads once. It fetches changed survivors by OID. Bounded branch selections
  leave stale refs intact. Use Fetch all to prune them.
- Planning uses direct lookups for present upstreams. Only the absent-branch
  shortcut needs an index of local spellings, built once from ref prefixes.
  On case-sensitive stores, targeted transfers check the exact destinations.
  Git omits dangling symbolic refs from ordinary listings, so only missing
  destinations need an extra local `symbolic-ref` check.
- Targeted fetches do not write `FETCH_HEAD` or record full-fetch freshness for
  Reset to Remote.

A files ref store on case-insensitive storage can alias two different
remote-tracking names. An atomic fetch can abort while locking the second
name, and a non-atomic fetch can update one spelling with the other's tip.
Git 2.51 moved ordinary fetch to batched updates, which could also abort.
Newer Git reports some collisions and applies other refs. An explicit fetch
of one spelling can still overwrite an already present loose alias.
Reftable and the files backend on case-sensitive storage can store both
names.

Both full and targeted bulk fetches check the shared ref store for the standard
branch mapping on a case-folding files store. Full fetches list remote branches
then read live tracking refs and loose names (including dangling symbolic refs),
pinning each reviewed OID to its unambiguous tracking destination. Targeted
fetches review the requested target destinations (and parent directories)
against live local tracking refs and loose/dangling names before fetching,
resorting to `ls-remote` only when two requested targets collide with each
other or a target was deleted on the remote.

When a full review is clear, a second local transaction prunes stale direct
tracking refs using each reviewed object ID as a lease. A concurrent change
to one of those refs aborts the prune and leaves the fetched branches
available. A collision suspends pruning and lists the held-back branches in
the result. Pull and fork sync use the reviewed ref set. On full fetches, Git
creates or retargets a symbolic remote HEAD according to its follow mode when
the advertised target was safely fetched, and a completed full reviewed fetch
records freshness for Reset to Remote while preserving `FETCH_HEAD`.

### Worktree batching checks

A second probe followed Fetch recent through the actual indexer and worktree
state refresh in a packed disposable repository. There were 5, 10 and 20
checkouts following one watched branch on a local bare remote. A warm fetch
with no changes took 31, 41 and 73 Git processes before ref comparison and
6 at each size afterward, including one fetch. The post-fetch comparison
replaced 5, 10 and 20 status calls with one repository ref read. When the
publisher advanced the watched tip, all affected checkouts still refreshed.
That pass took 31, 41 and 72 processes before and 38, 47 and 82 afterward
with less cached state from the preceding unchanged runs. The comparison
saves work on unchanged runs. These are call counts with tag checks off
and IPC recorded at the main-process boundary, excluding rendering.

A disposable packed-ref repository with 10, 20 and 40 active checkouts,
one watched remote-only branch and one unreachable unrelated remote took
one fetch of 11, 21 and 21 tips respectively on each of the two buttons,
scheduled pull and Pull recent. The old unrestricted worktree planner used
10, 20 and 40 tips and omitted the watch. For unchanged checkouts the old
manual pull used 16, 26 and 46 Git invocations. Pull recent used 16, 26
and 26. This measures Git calls in the handlers with real Git and SQLite,
stubbed refresh services and tag checks off. It excludes rendering, tag
checks, network latency and subsequent background work.

In disposable repositories with 5, 10 and 20 checked-out branches tracking
one remote, manual `remote:bulkSync` in `soft-pull` mode issued one fetch
with 5, 10 and 20 refspecs respectively. With packed refs and no changes,
the handler ran one local status check per checkout. Moving one upstream
kept the single fetch and triggered one branch-index refresh and one
repository worktree refresh. The probe used real Git and SQLite with
counters standing in for the refresh services.

In a separate synthetic planner probe with 20 remotes and 21,620 tracking
refs, reading each ref name once per remote plus twice for indexing cost
475,640 reads. With the on-demand index, the planner read zero unrelated
names for present upstreams and made one pass for missing upstreams. This
excludes Git's initial snapshot, live case-collision checks and rendering.

## Every long-running remote command registers an activity

**Wrap every command that reaches a remote in `tracked()` in
`remote-handlers.ts`, not only toolbar commands. Do not call `execGit`
directly.**

`remote-activity.ts` holds one record per live fetch / pull / push. The
toolbar popover, the elsewhere-toast and the cancel button read it. Three
fields carry what a spinner cannot show:

- **`queued`.** An operation waits for `WorktreeOperationQueue`'s repository
  lock before it runs Git. The watchdog starts only when the lock is held. So
  register BEFORE you take the lock.
- **`silent` / `lastOutputAt`.** `--progress` is forced on fetch and push
  (`forceProgress`), so silence there is evidence. Local phases promise no
  output, so the renderer warns about silence only in network phases.
- **`command` + `tail`.** Git's own words: which command, and what it printed
  last. These diagnose a wedged transfer.

Rules:

- **Cancel and the watchdog must both reach Git.** Pull combines them with
  `AbortSignal.any([watchdog.signal, activity.signal])`. Passing one silently
  disables the other. Rollback/recovery is deliberately NOT cancellable,
  because a stopped rollback leaves a broken checkout.
- **A cancel is an outcome, not a failure.** `safePullError` returns it
  unchanged and the pull logs at `info`. The renderer shows a neutral flash, no
  error toast. Do not route `code: "canceled"` into the failure path.
- Output lines go through `sanitizeGitLogDetail` on the way in, so a
  credential in a remote URL never reaches the record, the event or the
  clipboard.
- `remote:planPushRefs` and `remote:pushRefs` (a sidebar dialog, not the
  header) are tracked and repo-scoped (`worktreeId: null`), because no checkout
  owns a push to named remotes. The review fetches EVERY destination remote.
  Every network command they run forces `--progress`, or the silence warning
  would be false.
- `collapseProgress` (git-service.ts) is the other half. Git writes the
  progress meter with CR. Without it, a rejection's stderr reaches the review
  table behind every repaint of "Writing objects".

Why: a present but unanswering SSH agent (1Password's, with 1Password stopped
or locked) blocks Git forever with no output. Timeouts are in *minutes*,
because a large clone looks the same. So `silent` is per command, and Cancel
exists.

**The exceptions are `remote:checkSelected`, the automatic check behind the
header's "up to date", and the automatic published-tag check
(`TagAutoChecks`, `tag-auto-check.ts`).** The registry drives the header's buttons. Registered,
this check showed "Preparing local changes…" on Fetch and locked Pull and Push
whenever it ran. It stays out because it cannot wedge: it has its own 12s
timeout, holds the repository lock only for ref writes (`ls-remote` runs
unlocked), and `tracked()` aborts it so a user's fetch never queues behind it.
`RemoteTipChecker` also bounds ambient checks tightly so idle or untouched
repositories never churn SSH: hovering sidebar rows does not trigger SSH,
direct selection skips SSH within 60s of a confirmed check or sync, ambient
checks are restricted to the 5 most recently user-interacted repositories,
unchanged repositories back off exponentially (`2m → 5m → 15m → 30m → pause`),
a global token bucket (`capacity 3`, `1 token / 2m`) caps bursts, and ambient
checks yield while `AutoFetchCoordinator` has an in-flight sync for the same
canonical `git-common-dir`.
The tag check meets the same three (20s timeout, no lock, `yield`), and also
skips a repository whose tracked operation is live.
A background check without all three belongs in the registry.

## `repo:changed` names its repositories when it can

Pass `repoIds` when known repositories changed in place (a fetch, a branch,
a tag, a worktree, a state re-read). The sidebar then re-reads only those
rows (`repo:list` with `repoIds`), and every other repository keeps its
object. Without it, each window re-reads the whole profile and every
expanded repository re-runs `repo:refs`. Over a bulk fetch that was one git
call per expanded repository per repository fetched.

Leave `repoIds` off only when the list or its order may move: a scan, clone,
fork, removal, hide, pin or reorder.

A change that only moves refs (a new branch on a remote) changes no
checkout's state, so the worktree refresher says nothing. That is why
`refreshRemoteBranches` in `remote-handlers.ts` names its repository: it is
the only signal that reloads that repository's Branches and Remotes.

## Publishing a branch asks for a remote, never a name

`remote:push` with `publish` runs `git push --set-upstream -- <remote> HEAD`.

- The `--` is needed because `git remote add -- -x` is accepted, and Git would
  read that name as an option.
- The branch keeps its own name. `push.default=simple` (Git's default) refuses
  a plain push to a differently named upstream. Publish under another name and
  the next Push fails, with only a terminal to fix it. `remote.test.ts`
  verifies this.

A failed push's `message` is the **reason** (`pushFailureHeadline`). Git's
stderr goes in `PwrGitError.detail`.

- The renderer's headline is the first line of `message`. Git's first line is
  `To <url>`, which the user already knows.
- The headline is Git's first line that says *why*, not the first `fatal:`.
  That line usually wraps the cause printed before it ("Could not read from
  remote repository" after "Permission denied (publickey)").
- The card's Git-output block, Copy and the command log read `detail`. Never
  show a PwrGit sentence there as Git output.

## A missing credential reads the same from fetch, pull and push

`classifyAuthFailure` (`remote-handlers.ts`) maps "Git had no credential it
may prompt for" to `authentication_required` for all three toolbar
operations. The worktree header answers with `SshRemoteRecoveryDialog`. Pull
still rewrites the message through `safePullError`.

- **It reads `detail` as well as `message`**, because a push's message is the
  `pushFailureHeadline` sentence. It never overrides `canceled`,
  `push_denied` (the forge accepted the credential, and an SSH key signs in as
  the same account) or the pull watchdog's codes.
- **Offer a push the change only if the push uses the URL being changed.**
  `inspectSshPushRecovery` returns null for a separate `pushurl` and for a
  `pushRemote` / `pushDefault` that names another remote. Otherwise PwrGit
  tests and rewrites a URL the push never used.
- **`testSshRemoteRecovery` honors the user's configured Git SSH transport.**
  `resolveSshRecoveryEnv` follows Git's precedence (`GIT_SSH_COMMAND` →
  `core.sshCommand` → `GIT_SSH` → `ssh`) and case-sensitive variant rules
  (`GIT_SSH_VARIANT` → `ssh.variant` → `auto`) instead of forcing bare `ssh`.
  It always sets `SSH_ASKPASS_REQUIRE=never` and appends OpenSSH
  non-interactive/timeout options (`BatchMode=yes`, `NumberOfPasswordPrompts=0`,
  `ConnectTimeout=10`, `ConnectionAttempts=1`) only when the effective client is
  OpenSSH-compatible and the command syntax can safely accept trailing flags.
  Non-OpenSSH clients (`plink`, `putty`, `tortoiseplink`, `simple`), custom
  wrappers without an explicit OpenSSH variant, and malformed valueless config
  keys run untouched (still bounded by `SSH_ASKPASS_REQUIRE=never`, closed
  stdin, a detached POSIX session, and the probe timeout).

## SSH host approval

`ssh-host-trust.ts` keeps scanned keys in expiring, window-bound proposals.
Design: `design/SSH First Connection - UX Review.dc.html`.

- The renderer approves an opaque proposal ID. It never submits key bytes or
  a known_hosts path.
- Inspection sends no account credentials. Its key-exchange probe connects
  with an empty known_hosts and strict checking, so SSH stops before
  authentication.
- `classifyHostKey` decides every verdict, and
  `ssh-host-trust.model.test.ts` holds it to an oracle. A published list that
  lacks the offered key is `mismatch`, whatever else is true. Revoked, CA or
  unreadable entries, or a saved key the server still offers, are
  `existing-key`. Both refuse.
- **A saved key is replaced only when the server no longer offers it.** The
  verdict is `changed-published` when the forge publishes the new key (one
  click), else `changed-unverified` (the user ticks that they confirmed the
  change). Only plain lines of `~/.ssh/known_hosts` at the lines
  `ssh-keygen -F` reported are removed, each re-checked for the stale key.
  The rest of the file keeps its bytes and order, the old file is kept as
  `known_hosts.old`, and the new one lands by rename. An entry in any other
  file goes to the terminal.
- Approval refuses configuration or trust changes since inspection.
- Published key lists cover only `publishesSshHostKeys` (`@pwrgit/shared`):
  github.com and gitlab.com on port 22. Green is for those alone; trusting
  still needs a click, and nothing trusts on its own.
- **Post-quantum means the key exchange, never the host key.** The card
  reports the method SSH negotiated (`SshKeyExchange`); no host key algorithm
  (Ed25519, ECDSA P-256/P-384/P-521, RSA) is post-quantum.
- Keep the terminal fallback for custom SSH commands, proxy routing, aliases
  and trust files. Do not bypass those settings to make a clone succeed.

## A mirror is declared, follows the default branch, and never forces

A mirror is a remote that PwrGit keeps level with `origin`'s default branch:
a copy of the project on another forge, which neither forge calls a fork.
Rules (`mirror-remotes.ts` in `@pwrgit/shared`, `resolveForkStatus`):

- **Declared, never inferred.** `remote:setMirror` sets
  `fork_sync_remote_prefs.mirror`; nothing guesses one from a URL or a
  history. It refuses `origin` itself, a remote whose push URL differs from
  its fetch URL, one that is not on a forge, and an alias of the source repo
  (`mirrorRefusal`).
- **It rides fork sync.** A mirror is one more `syncTarget` of the existing
  `remote:syncFork` executor, tagged `mirror: true`: the same leased push and
  the same `verifiedForkPushUrl` binding. With no fork source, the tracked
  remote becomes the source (`source.mirror: true`) when its default branch
  is the branch's upstream.
- **Default branch only, no tags, no deletions.** A mirror target is added
  only on the default branch. Never `git push --mirror`: that deletes what
  only the mirror has.
- **Never force.** A mirror with commits origin lacks is reported diverged
  and skipped. Held by `mirror-sync.test.ts` against real Git.
- Bulk sync syncs a repository with mirrors (`repoMaySyncFork`).
