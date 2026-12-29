import type { PrMergeQueue } from "./merge-queue";
import type { ShallowHistory } from "./shallow-history";
import type { ProfileAvatar } from "./profile-avatar";
import type { CheckoutRelation } from "./duplicate-checkouts";
// Domain types shared across processes. Modeled on the design prototype's
// data shapes (design/PwrGit.dc.html): profiles own repos, repos own
// worktrees, worktrees carry dirty/ahead/behind counts.

export type ProfileId = string;
export type RepoId = string;
export type WorktreeId = string;

/** A fixed palette for one profile window; absence inherits the app setting. */
export type ProfileThemeOverride = "dark" | "light";

/**
 * The git identity a commit would actually carry, as `git config` reports it.
 *
 * Read from the user's home directory, so it is the *global* answer: a
 * conditional include (`includeIf "gitdir:~/work/"`) re-points identity only
 * inside the directories it names, and those are listed separately rather than
 * folded in — the wizard says "this is the default, and these directories
 * differ" instead of promising one identity everywhere.
 */
export type GitIdentityRead = {
  name: string | null;
  email: string | null;
  /** `gitdir:`-style prefixes a conditional include re-points identity for. */
  conditionalDirs: string[];
};

export type Profile = {
  id: ProfileId;
  name: string;
  /** Default commit email for this profile (one shared GitHub identity). */
  email: string;
  /**
   * Optional git author name override for commits made under this profile.
   * When absent, the repo/global `user.name` is used.
   */
  authorName?: string;
  /** Avatar monogram derived from the current profile name. */
  mono: string;
  /** What the avatar tile draws; absent is automatic (domain icon, else `mono`). */
  avatar?: ProfileAvatar;
  /** Free-form label, e.g. "Work", "Personal org", "Side". */
  kind?: string;
  /** Default GitHub org/owner for new repos under this profile, e.g. "pwrdrvr". */
  org?: string;
  /** Fixed palette for this profile's window; absent means use the app setting. */
  theme?: ProfileThemeOverride;
  /** Root folders scanned to discover this profile's repos. */
  roots: string[];
  /**
   * Canonical forge hostnames shown and searched in this profile.
   * Absent means "all globally enabled forge hosts"; an array (including `[]`)
   * restricts clone/fork discovery and search to only those hosts.
   */
  forgeHosts?: string[];
  /** ISO-8601 timestamp of the last time this profile was active. */
  lastUsedAt?: string;
  /**
   * Whether this profile has been through first-run setup.
   *
   * Set by the onboarding wizard on Finish *and* on Skip — a wizard that
   * re-fires because you closed it is a wizard you close harder. The Help-menu
   * replay deliberately does not clear it: replay is a transient re-entry
   * path, not a reset.
   */
  onboardingCompleted: boolean;
  /**
   * Whether this profile is listed in the Profiles menu. A hidden profile
   * keeps its data and still opens from Settings → Profiles; it just takes no
   * menu row and no ⌘1–⌘9 slot, so a pile of test profiles does not push the
   * everyday ones off the shortcuts.
   */
  showInMenu: boolean;
};

export type Worktree = {
  id: WorktreeId;
  repoId: RepoId;
  branch: string;
  path: string;
  /** Count of changed files in the working tree (staged + unstaged). */
  dirty: number;
  /** Commits ahead of upstream. */
  ahead: number;
  /** Commits behind upstream. */
  behind: number;
  /** Cached local-branch tracking state. Absent until Git state is computed. */
  tracking?: BranchTrackingStatus;
  /** Commits the repo's default branch is ahead of this worktree (staleness).
   *  0 when the branch shares no history with the default (see divergedFromDefault). */
  behindDefault: number;
  /** Resolved default branch used for behindDefault, e.g. "main". */
  defaultBranch: string;
  /** This worktree's branch is fully merged into the default branch. */
  mergedIntoDefault: boolean;
  /** No common ancestor with the default branch (rewritten/orphaned history). */
  divergedFromDefault: boolean;
  /** This worktree is on the repo's default branch (never flagged stale). */
  isDefaultBranch: boolean;
  /** ISO-8601 time of the worktree branch's last commit (staleness signal). */
  lastActivityAt?: string;
  /** ISO-8601 author time of the newest commit on HEAD by you (the repo's
   *  user.email) within `RECENT_DAYS`; absent when there is none. What makes
   *  a repo "recent": `lastActivityAt` moves with every pull. */
  lastAuthoredAt?: string;
  /** Full object name of HEAD when state was last computed. Absent until then.
   *  Compared with a merged change request's `headOid`: after a squash merge
   *  that equality is the only proof the checkout holds nothing the merge did
   *  not take. */
  head?: string;
  pinned: boolean;
  /** Persisted drag-order index within the repo (U14); absent until reordered. */
  order?: number;
  /** True for the repo's primary checkout (not a linked worktree). */
  isPrimary: boolean;
  /** Most-recent GitHub PR for this branch, if any (populated when fetched). */
  pr?: PrSummary;
  /** The checkout is gone — its directory (or its `.git` link) no longer
   *  exists — but git still registers it and the row is kept so the user can
   *  see what happened and remove it. Counts are zeroed while set; every
   *  per-worktree git action refuses with `worktree_missing`. */
  missing?: boolean;
  /** `git worktree lock`ed (removable media); removal needs `--force`. */
  locked?: boolean;
  /** On a fork, the branch against its counterpart on the fork's source —
   *  what Pull's default would bring in. See `WorktreeForkSource`. */
  source?: WorktreeForkSource;
};

/**
 * The checked-out branch against its counterpart on the repository a fork
 * came from (`upstream/main` for a `main` tracking `origin/main`). Stored with
 * the rest of the worktree snapshot so the sidebar, the header chip and the
 * Pull accent read one number, and so a change to it alone — an agent fetching
 * `upstream` — is a change the refresher announces. Absent when the repository
 * has no fork source or the source does not carry the branch.
 */
export type WorktreeForkSource = {
  /** The source's remote, e.g. `upstream`. */
  remote: string;
  /** Display-qualified ref, e.g. `upstream/main`. */
  label: string;
  /** The forge's `owner/name` for the source, when identity confirmed it. */
  parent?: string;
  /** Commits on the branch the source lacks. */
  ahead: number;
  /** Commits on the source the branch lacks — what a sync brings in. */
  behind: number;
};

/** A branch a worktree can switch to (a local head or a remote-tracking ref). */
export type BranchRef = {
  /** Short name — "main"/"feature/x" for locals, "origin/main" for remotes. */
  name: string;
  isRemote: boolean;
  /** The branch currently checked out in this worktree (detached ⇒ none). */
  isCurrent: boolean;
  /** Configured upstream (local branches only), e.g. "origin/main". */
  upstream?: string;
  /** ISO-8601 time of the ref's tip commit (recency sort). */
  lastCommitAt?: string;
  subject?: string;
  /** Remote-tracking refs only: the configured remote it belongs to, and the
   *  branch name on that remote. Resolved against `git remote`, longest name
   *  first, because a remote name can contain a slash and `name` alone cannot
   *  say where the remote ends. Absent for a ref no configured remote owns. */
  remote?: string;
  remoteBranch?: string;
};

/**
 * One remote-tracking branch a local branch could track instead: the same
 * name on another remote, or the one it tracks now. What the switcher's
 * tracking chip lists.
 */
export type TrackingOption = {
  remote: string;
  /** The branch's name on that remote. */
  remoteBranch: string;
  /** `remote/branch`, as Git prints it. */
  ref: string;
  head: string;
  /** `owner/name` when the remote's fetch URL is a known forge. */
  nameWithOwner?: string;
  /** Known only for `origin`, from the forge identity. Absent is not known. */
  canPush?: boolean;
  /** Commits on the local branch this ref lacks. */
  ahead: number;
  /** Commits on this ref the local branch lacks. */
  behind: number;
  /** The branch tracks this ref now. */
  tracked: boolean;
};

export type TrackingChoices = {
  branch: string;
  head: string;
  /** `remote/branch` the branch tracks now, when it tracks a remote ref. */
  upstream?: string;
  /** The tracked ref first, then the others by remote name. */
  options: TrackingOption[];
};

/** Where a branch is checked out, as far as moving its tip is concerned. */
export type RetrackCheckout =
  /** In the worktree that asked. `dirty` counts uncommitted entries. */
  | { kind: "here"; dirty: number }
  /** In another worktree: Git refuses to move a branch tip there. */
  | { kind: "elsewhere"; path: string }
  | { kind: "free" };

/** Everything the switcher's review step draws before a tracking change. */
export type RetrackReview = {
  branch: string;
  /** Full object name the review was drawn against. */
  head: string;
  /** Full upstream refname now (`refs/remotes/origin/main`), or null. */
  upstreamRef: string | null;
  /** The option the branch tracks now, when it is a remote-tracking ref. */
  from: TrackingOption | null;
  target: TrackingOption;
  /** Of the commits only the branch has (`target.ahead`), how many no
   *  remote-tracking ref has either. Moving the tip would lose those. */
  unpushed: number;
  /** When every leaving commit is on the branch's current upstream, its
   *  `remote/branch`. Null when there is nothing leaving, or the commits are
   *  spread over other refs. */
  leavingOn: string | null;
  /** Newest first, at most three, of the `target.behind` commits. */
  arriving: { hash: string; subject: string }[];
  checkout: RetrackCheckout;
  /** A `branch.<name>.pushRemote` or `remote.pushDefault` that keeps sending
   *  pushes somewhere else after the change. */
  pushOverride: { key: string; remote: string } | null;
  /** An unused branch name for keeping the old tip, e.g. `main-before-pwrdisk`. */
  copyName: string;
};

/** How a tracking change moves the branch tip, if at all. */
export type RetrackMove =
  /** Tracking only. */
  | "none"
  /** Fast-forward to the target; refused unless the target contains the tip. */
  | "forward"
  /** Move the tip to the target. Refused while any commit would be lost,
   *  unless `copy` keeps it on a new branch. */
  | "reset";

export type BranchTrackingStatus =
  | "up_to_date"
  | "ahead"
  | "behind"
  | "diverged"
  | "unpublished"
  | "upstream_missing";

/** A local `refs/heads/*` branch in the repository-wide branch browser. */
export type LocalBranchSummary = {
  /** Configured source head. Null when no unique fetch mapping exists. */
  watchSource?: { remote: string; branch: string } | null;
  name: string;
  fullName: string;
  head: string;
  upstream?: string;
  ahead: number;
  behind: number;
  tracking: BranchTrackingStatus;
  /** Worktrees currently holding this branch. Empty means it can be switched to. */
  checkedOutWorktreeIds: WorktreeId[];
  /** Pinned, by its own pin or through a pinned worktree holding it. Absent
   *  means not pinned. */
  pinned?: boolean;
  lastCommitAt?: string;
  subject?: string;
  /** The branch's change request when one is known: `branch_pr`, else the
   *  open list (which alone knows a fork's numbered `pr/121` branch). */
  pr?: PrSummary;
};

/** A fetched snapshot of one branch on a named remote. */
export type RemoteBranchSummary = {
  /** Configured source head. Null when no unique fetch mapping exists. */
  watchSource?: { remote: string; branch: string } | null;
  /** Branch name relative to its remote, e.g. `main`, not `origin/main`. */
  name: string;
  /** Display-qualified name, e.g. `origin/main`. */
  qualifiedName: string;
  fullName: string;
  head: string;
  lastCommitAt?: string;
  subject?: string;
  /**
   * The open change request whose head this is, from origin's open list.
   * Only origin's branches carry one: the list is origin's, and a same-named
   * branch on another remote is a different branch.
   */
  pr?: PrSummary;
};

export type RemoteResetMode = "soft" | "hard";

/** Exact local checkout and fetched remote-tracking ref reviewed before reset. */
export type RemoteResetSnapshot = {
  branch: string;
  /** Full object name of the checked-out local tip shown to the user. */
  head: string;
  /** Fully qualified fetched ref, e.g. `refs/remotes/origin/main`. */
  remoteRef: string;
  /** Full object name of the fetched remote-tracking tip shown to the user. */
  remoteHead: string;
};

/** One ranked reset target the dialog names before the full branch list. */
export type ResetTargetSuggestion = {
  /** Fully qualified fetched ref, e.g. `refs/remotes/origin/main`. */
  ref: string;
  /** Display-qualified name, e.g. `origin/main`. */
  label: string;
  /** The remote the ref was fetched from — what Fetch has to ask to refresh it. */
  remote: string;
  head: string;
  lastCommitAt?: string;
  subject?: string;
  /** Commits on the checkout that this tip does not contain. */
  ahead: number;
  /** Commits on this tip that the checkout does not contain. */
  behind: number;
};

/**
 * What pushing the reset result to the branch the checkout tracks would do —
 * on a fork, bringing `origin/main` along after `main` moves to the source.
 */
export type ForkPushBack = {
  /** The tracked remote and the branch on it, e.g. `origin` and `main`. */
  remote: string;
  branch: string;
  /** Its fetched remote-tracking ref, e.g. `refs/remotes/origin/main`. */
  ref: string;
  /** That ref's tip: what the push's lease expects to find on the remote. */
  head: string;
  /** Commits on the tracked tip the source lacks. Above 0, the push forces
   *  and removes them from the remote. */
  overwrites: number;
  /** Commits on the source the tracked tip lacks. */
  adds: number;
};

/**
 * One writable fork remote that fork sync can push the source's tip to:
 * the branch's tracked remote (`tracked: true`) and any sibling fork of the
 * same upstream the forge confirms the signed-in account can push to.
 */
export type ForkSyncTarget = {
  /** Local remote nickname, e.g. `origin` or `huntharo`. */
  remote: string;
  /** Target branch name on that remote, e.g. `main`. */
  branch: string;
  /** Forge instance that confirmed this destination, when known. */
  hostname?: string;
  /** Confirmed forge `owner/name` for this remote, when known. */
  nameWithOwner?: string;
  /** True for the checked-out branch's tracked remote; false for sibling forks. */
  tracked: boolean;
  /** Whether fork sync pushes to this remote (true by default; user can opt out). */
  enabled: boolean;
  /** Non-null when this remote's fetched tip differs from the source. */
  pushBack: ForkPushBack | null;
  /** True when the remote has no fetched refs locally yet. */
  unfetched?: boolean;
  /** A declared mirror (`mirror-remotes.ts`) rather than a forge-confirmed
   *  fork. It follows only the source's default branch. */
  mirror?: true;
};

/**
 * The checked-out branch's counterpart on the repository this fork came from:
 * `upstream/main` for a `main` that tracks `origin/main`.
 */
export type ForkSourceTarget = ResetTargetSuggestion & {
  /** `owner/name` of the fork's parent when forge identity matched the
   *  remote's URL to it. Absent means the remote was chosen only because it
   *  is named `upstream`, and the dialog must not claim a fork relationship. */
  parent?: string;
  /** Null when the branch tracks nothing, or its tracked tip already equals
   *  this one. */
  pushBack: ForkPushBack | null;
  /** All writable fork remotes eligible for fork sync push (tracked first,
   *  then confirmed writable sibling forks in remote order). */
  syncTargets?: ForkSyncTarget[];
  /** The source is the branch's own tracked remote, read as a source only
   *  because declared mirrors follow it. There is no fork: Pull reads the
   *  tracked branch either way, and a sync pushes only to the mirrors. */
  mirror?: true;
};

/**
 * How far the fork source's default branch has moved on without a branch it
 * does not carry — the drift chip on a fork's feature branch, which counts
 * against `upstream/main` because that is where its pull request lands.
 */
export type ForkDrift = {
  /** Display-qualified name, e.g. `upstream/main`. */
  label: string;
  /** Commits there that the branch lacks. 0 when there is nothing to say:
   *  the branch's work is already in it, or the two share no history. */
  behind: number;
};

/**
 * Where the checked-out branch stands against the fork's source. On a branch
 * the source also carries, the header's status chip reads against it and Pull
 * gains its menu; the tracked branch reads 0/0 on a fork whose source has
 * moved on, so nothing else in the header can say it.
 */
export type ForkTrackingRepair = {
  branch: string;
  /** What the branch tracks now, e.g. `upstream/main`. */
  upstream: string;
  /** The remote holding it — `upstream`. Named by main, because splitting
   *  `upstream` on its first slash misreads a remote whose name has one. */
  upstreamRemote: string;
  /** The default fix: `origin/<branch>`, your fork. */
  target: string;
};

/** One fork a branch could pull from and push to instead of the original. */
export type ForkTrackingTarget = {
  /** The remote's local nickname — `origin`, `lumen`. */
  remote: string;
  /** The forge repository it points at, `owner/name`. */
  nameWithOwner: string;
  /** `<remote>/<branch>`: what the branch would track. */
  ref: string;
};

/**
 * What the fork-tracking dialog draws: the repair, the original it moves
 * away from, and every fork it could move to.
 */
export type ForkTrackingOffer = ForkTrackingRepair & {
  /** The original — the fork's parent, `owner/name`. */
  parent: string;
  /** `origin` first and always present; any more are other forks of the same
   *  parent the forge says you can push to. Two or more draws a chooser. */
  targets: ForkTrackingTarget[];
};

export type ForkStatus = {
  branch: string;
  head: string;
  /** The branch's counterpart on the source; null for a branch the source
   *  does not carry, like a feature branch. `ahead` is the branch's own
   *  commits the source lacks; `behind` is what a sync would bring in.
   *  `pushBack` is the tracked branch after it. */
  source: ForkSourceTarget | null;
  /** The branch the checkout tracks, e.g. `origin/main`; null when none. */
  tracked: ResetTargetSuggestion | null;
  /** The source's default branch against a branch that is not it; null on
   *  the counterpart of that default, or when it is not fetched. */
  drift: ForkDrift | null;
  /** Known fork whose branch still tracks its parent after a remote rename.
   *  Keep Pull's dropdown available to offer a tracking-only repair. */
  trackingRepair?: ForkTrackingRepair;
};

/** How a fork sync ended for the branch the checkout tracks. */
export type ForkSyncPush =
  /** The tracked branch now matches the source. */
  | { outcome: "pushed"; remote: string; branch: string }
  /** It already did; there was nothing to push. */
  | { outcome: "up_to_date"; remote: string; branch: string }
  /** It has commits the source lacks, so only a forced push could match it.
   *  The sync never forces; the reset dialog's leased push is the way. */
  | { outcome: "diverged"; remote: string; branch: string; overwrites: number }
  /** The sibling could not be fetched and its tracking refs were not used. */
  | { outcome: "fetch_failed"; remote: string; branch: string; message: string; code?: string }
  /** The user stopped this step. Completed work stands. */
  | { outcome: "stopped"; remote: string; branch: string }
  /** The push itself failed; the local fast-forward stands. */
  | { outcome: "failed"; remote: string; branch: string; message: string; code?: string }
  /** Pull's "only" choice: the tracked branch was left where it is. */
  | { outcome: "skipped"; remote: string; branch: string }
  /** The branch tracks nothing to push to. */
  | { outcome: "no_tracking" };

export type ForkSyncOutcome = {
  /** The fork source's ref the branch moved to, e.g. `upstream/main`. */
  source: string;
  /** Commits that arrived on the branch. */
  arrived: number;
  /** Local work was stashed to let the fast-forward through. */
  stashed: boolean;
  /** Reapplying the stashed work after the fast-forward hit conflicts. */
  reappliedWithConflicts: boolean;
  /** Verified recovery commit retained in Stashes after restoring local work. */
  recoveryStash?: string;
  push: ForkSyncPush;
  /** Push outcomes across every enabled fork sync target in order. */
  pushes?: ForkSyncPush[];
};

/**
 * What the reset dialog knows before the user picks anything.
 *
 * The ranking is computed in main because only Git knows which ref a branch
 * tracks. The picker's own list is sorted by committer date, which on an
 * active repository puts the trunk first no matter which branch is checked
 * out — the wrong default for the one action that discards history.
 */
export type ResetTargets = {
  branch: string;
  head: string;
  /** The checked-out branch's configured upstream, when it is fetched. */
  upstream: ResetTargetSuggestion | null;
  /** The remote's default branch. Null when it is already `upstream`. */
  defaultBranch: ResetTargetSuggestion | null;
  /** The same branch on the fork's source remote, when one is fetched. */
  forkSource: ForkSourceTarget | null;
  /** Fetched remote-tracking branches across every remote. */
  branchCount: number;
  /** ISO-8601 time this checkout last fetched; null if it never has. */
  lastFetchedAt: string | null;
  /**
   * The remotes that last fetch actually asked, from `FETCH_HEAD`'s own
   * lines. A bare `git fetch` asks only the branch's remote, so on a checkout
   * with two remotes `lastFetchedAt` can be minutes old for one of them and
   * hours old for the other.
   */
  lastFetchedRemotes: string[];
};

/**
 * The reviewed reset, carrying the two facts prose cannot: which commits
 * actually leave the branch, and which of those are the same work under a new
 * object name. An upstream that was rebased and force-pushed strands nothing
 * even though every commit on both sides has a different hash — a count alone
 * would report that as total loss.
 */
export type RemoteResetPreview = {
  snapshot: RemoteResetSnapshot;
  /** Commits on the checkout that the target does not contain. */
  leaving: DivergenceCommit[];
  /** Commits on the target that the checkout does not contain. */
  arriving: DivergenceCommit[];
  /** Patch-aware correspondence between the two ranges, newest first. */
  alignedCommits: DivergenceCommitAlignment[];
  /**
   * Tracked working-tree entries a hard reset overwrites. Untracked and
   * ignored files are excluded because `reset --hard` leaves them in place.
   */
  dirty: number;
};

/**
 * Where a branch with no upstream is published to.
 *
 * The remote only, never a different name for the branch there. Git's default
 * `push.default=simple` refuses a plain push whose upstream is named
 * differently from the local branch, so publishing under another name would
 * create a branch the Push button could never push to again — measured, not
 * assumed, in `remote.test.ts`.
 */
export type PushPublishTarget = {
  remote: string;
};

/** A remote as one `git remote -v` names it: its name, the URL a push to it
 *  goes to, and the URL it fetches from. The publish question reads the push
 *  side; the fork seed reads the fetch side, because that is the one the
 *  identity service reads — a push URL pointed elsewhere is a mirror, and
 *  seeding a fork from the mirror would fork the wrong project. */
export type RemoteEndpoint = Pick<RemoteSummary, "name" | "fetchUrl" | "pushUrl" | "pushUrls">;

export type RemoteSummary = {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  /** Additional push destinations when Git reports multiple URLs, including the first. */
  pushUrls?: string[];
  /** Branch name relative to the remote, when its symbolic HEAD is known. */
  defaultBranch?: string;
  skipFetchAll: boolean;
  /**
   * `REMOTE_BRANCH_PREVIEW` branches for the sidebar disclosure — deliberately
   * NOT the whole set. A fetched fork network runs to thousands of
   * remote-tracking refs (openclaw: 4,466), which is megabytes of IPC to hand a
   * surface that renders six rows. Page the rest through `repo:remoteBranches`.
   *
   * A ranked sample, not the newest six: branches with no local counterpart
   * come first, because the Branches section above already lists the others
   * with more on them (ahead/behind, which a remote row cannot say). Committer
   * date, newest first, orders within each group. `branchCount` is still the
   * whole remote.
   */
  previewBranches: RemoteBranchSummary[];
  /** Total branches on this remote, of which `previewBranches` is a prefix. */
  branchCount: number;
  /** Confirmed forge write access for this remote, when known. */
  viewerCanPush?: boolean;
  /** Confirmed forge parent slug (`owner/name`) for this remote, when it is a fork. */
  forkParent?: string;
  /** Confirmed forge root slug (`owner/name`) when distinct from `forkParent`. */
  forkRoot?: string;
  /** True when this remote is eligible for multi-remote fork sync push. */
  forkSyncEligible?: boolean;
  /** Whether fork sync pushes to this remote (default true when eligible). */
  forkSyncEnabled?: boolean;
  /** Declared a mirror of the repository's source (`mirror-remotes.ts`). */
  mirror?: boolean;
  /** This remote's tag setting; absent means Show. */
  tagVisibility?: RemoteTagVisibility;
  /** `remote.<name>.tagOpt` as configured, whoever set it. */
  tagOpt?: "no-tags" | "all";
};

/**
 * What PwrGit does with the tags a remote brings in. Git keeps one
 * `refs/tags/*` for every remote, so "this remote's tags" are the local tags
 * the published remote's last listing lacks and this remote lists at the same
 * object (`hiddenRemoteTags`).
 * - `show`: every tag, as Git has them.
 * - `hide`: this remote's tags leave the sidebar, the lineage and the Tags
 *   tab's All; the Tags tab lists them under their own filter.
 * - `skip`: as `hide`, and `remote.<name>.tagOpt --no-tags`, so a fetch of
 *   this remote brings no tags, in PwrGit or a terminal.
 * Design: `design/Upstream Tags After Moving On - UX Review.dc.html`.
 */
export type RemoteTagMode = "show" | "hide" | "skip";

export type RemoteTagVisibility = {
  mode: RemoteTagMode;
  /** Set by the fork's moved-on answer rather than picked on the remote; it
   *  ends when that answer does. */
  auto: boolean;
  /** PwrGit wrote `tagOpt --no-tags` for `skip`, so leaving `skip` unsets it.
   *  A `tagOpt` that was already there is never touched. */
  tagOptSetByPwrGit: boolean;
};

/** One page of `repo:remoteBranches`, newest commit first. */
export type RemoteBranchPage = {
  rows: RemoteBranchSummary[];
  /** Matches for the query across the whole remote, not just this page. */
  total: number;
};

/**
 * One branch advertised by a remote (`git ls-remote --heads --refs`) that does
 * not yet have a local remote-tracking ref. Discovered without transferring
 * Git objects so newly pushed remote branches can be found and fetched
 * individually without a full remote fetch.
 */
export type DiscoveredRemoteBranch = {
  /** Configured remote name, e.g. `origin`. */
  remote: string;
  /** Short branch name on that remote, e.g. `codex/m5-navigation-traffic`. */
  name: string;
  /** Display name (`<remote>/<name>`). */
  qualifiedName: string;
  /** Exact remote ref (`refs/heads/<name>`). */
  sourceRef: string;
  /** Advertised commit object id. */
  head: string;
  /** Local remote-tracking ref written by `remote.<name>.fetch`, when unambiguous. */
  trackingRef?: string;
};

export type RemoteBranchDiscoveryFailure = {
  remote: string;
  message: string;
  authenticationRequired?: boolean;
};

export type RemoteBranchDiscoveryResult = {
  /** Unfetched advertised branches matching the query, capped to `limit`. */
  rows: DiscoveredRemoteBranch[];
  /** Total unfetched advertised branches matching the query before capping. */
  total: number;
  /** Total unfetched advertised branches across checked remotes (ignoring query). */
  unfetchedTotal: number;
  /** Remotes that answered `ls-remote` cleanly. */
  remotesChecked: string[];
  /** Remotes that could not be queried (for example, offline or missing auth). */
  failures: RemoteBranchDiscoveryFailure[];
  /** True when answered from the in-memory name-only cache without running `ls-remote`. */
  fromCache?: boolean;
};

export type FetchBranchResult = {
  remote: string;
  branch: string;
  /** Exact local remote-tracking ref written, e.g. `refs/remotes/origin/foo`. */
  trackingRef: string;
  /** Whether the branch is now in PwrGit's watched branches list. */
  watched: boolean;
};

export type GitObjectType = "commit" | "tree" | "blob" | "tag" | "unknown";

export type TagAnnotation = {
  /** First paragraph of the annotated tag message. */
  subject: string;
  /** Remaining paragraphs, without the subject. */
  body?: string;
  taggerName?: string;
  taggerEmail?: string;
  taggedAt?: string;
};

/** A local `refs/tags/*` ref. Tags are never switchable branch refs. */
export type TagSummary = {
  name: string;
  fullName: string;
  kind: "lightweight" | "annotated";
  /** Object stored directly in refs/tags/name (a tag object when annotated). */
  objectId: string;
  objectType: GitObjectType;
  /** Fully peeled target object. Equal to objectId for a lightweight tag. */
  targetId: string;
  targetType: GitObjectType;
  annotation?: TagAnnotation;
};

/**
 * One commit a tag could be created at, resolved from whatever the user typed.
 * `resolvedFrom` is present only when the input was a name rather than an
 * object id, so the dialog can show what it turned into.
 */
export type ResolvedCommit = {
  /** Full commit object id. This, not the typed revision, is what gets tagged. */
  commitId: string;
  shortId: string;
  subject: string;
  authorName: string;
  committedAt: string;
  resolvedFrom?: string;
};

/** One bounded page of local tags. */
export type TagPage = {
  rows: TagSummary[];
  /** Matches across the whole repository, not just this page. */
  total: number;
};

/**
 * One remote's value for a tag name, from PwrGit's stored snapshot of that
 * remote's `ls-remote --tags`. It is a record of what the remote published,
 * not a ref: the objects may be absent here, and nothing in `refs/tags` moves
 * until the user adopts it.
 */
export type RemoteTagValue = {
  remote: string;
  /** Object the remote's refs/tags/<name> names (a tag object if annotated). */
  objectId: string;
  /** Fully peeled target. Equal to objectId for a lightweight tag. */
  targetId: string;
  kind: "lightweight" | "annotated";
  /** Whether the peeled target exists in this repository. Present only where
   *  the reader asked (a page's attention rows, a details view). */
  available?: boolean;
};

/** A local tag whose published remote has another value for the same name. */
export type MovedTag = {
  name: string;
  /** The local tag: its own object (the Take lease) and its peeled commit. */
  local: { objectId: string; targetId: string; kind: "lightweight" | "annotated" };
  published: RemoteTagValue;
};

/**
 * A tag name compared against the repository's published remote.
 *
 * - `same`: the local ref names the same object the published remote does.
 * - `differs`: both have the name, with different objects (moved, re-cut,
 *   lightweight <-> annotated).
 * - `kept_local`: differs, and the user chose to keep the local value for
 *   exactly this pair of objects. Either side moving makes it `differs` again.
 * - `local_only` / `remote_only`: one side lacks the name.
 * - `unchecked`: no snapshot of the published remote exists yet.
 */
export type TagSyncStatus =
  | "same"
  | "differs"
  | "kept_local"
  | "local_only"
  | "remote_only"
  | "unchecked";

export type TagStatusFilter = "all" | "differs" | "remoteOnly" | "localOnly" | "hidden";

export type TagStatusRow = {
  name: string;
  status: TagSyncStatus;
  /** Null only for `remote_only`. */
  local: TagSummary | null;
  /** The published remote's value; null when it lacks the name or was never checked. */
  published: RemoteTagValue | null;
  /** The remote whose hidden tag this is. Hidden rows appear only under the
   *  `hidden` filter. */
  hiddenBy?: string;
};

export type TagStatusCounts = {
  /** Local tags plus published-only tags. */
  all: number;
  differs: number;
  keptLocal: number;
  remoteOnly: number;
  localOnly: number;
  /** Local tags hidden because their remote's tags are hidden; counted in no
   *  other bucket, `all` included. */
  hidden?: number;
};

/** The repository's published tag source and how fresh PwrGit's view of it is. */
export type TagSourceState = {
  /** Configured remotes, for the chooser. */
  remotes: string[];
  /** The remote whose tags count as published, or null when none is chosen
   *  (no origin and no explicit choice). */
  primary: string | null;
  /** True when the user picked it; false when it defaulted to origin. */
  chosen: boolean;
  /** The primary's `remote.<name>.tagOpt`: `--no-tags` means PwrGit never
   *  lists its tags on its own. */
  tagOpt: "no-tags" | "all" | null;
  /** Last successful listing of the primary, ISO. Null when never checked. */
  checkedAt: string | null;
  /** Tags the primary published at that listing. */
  publishedCount: number;
  /** The last attempt's failure, when it failed after `checkedAt`. */
  error: string | null;
  /** Old enough (or the URL changed) that opening the tab should re-check. */
  stale: boolean;
  /** Remotes whose tags are hidden, with their setting. */
  hidden?: { remote: string; mode: "hide" | "skip"; auto: boolean }[];
};

/** One page of the Tags tab: local and published tags, compared. */
export type TagStatusPage = {
  rows: TagStatusRow[];
  /** Matches for this filter and query across the repository. */
  total: number;
  counts: TagStatusCounts;
  source: TagSourceState;
};

/** A previous local value kept under refs/pwrgit/replaced-tags/ before it was overwritten. */
export type ReplacedTag = {
  /** The full ref that keeps the object alive for gc. */
  ref: string;
  objectId: string;
  targetId: string;
  kind: "lightweight" | "annotated";
  replacedAt: string;
};

/** Every source's own value for one tag name: the expert view. */
export type TagDetails = {
  name: string;
  local: TagSummary | null;
  remotes: {
    remote: string;
    published: boolean;
    /** Null when this remote was never listed. */
    checkedAt: string | null;
    /** Null when the remote lacked the name at that listing, or was never listed. */
    value: RemoteTagValue | null;
  }[];
  replaced: ReplacedTag[];
};

/** What adopting one published tag changed. */
export type TagAdoptResult = {
  name: string;
  objectId: string;
  targetId: string;
  /** The ref now keeping the previous local value, when there was one. */
  replacedRef: string | null;
};

/** Reviewed migration from a GitHub HTTPS fetch URL to its SSH equivalent. */
export type SshRemoteRecovery = {
  remote: string;
  httpsUrl: string;
  sshUrl: string;
  /** With no explicit pushurl, changing the fetch URL changes push too. */
  pushUrlWillAlsoChange: boolean;
};

/** Where Settings found a Git. `custom` is a path somebody chose that
 *  discovery would not have found on its own; `managed` is a build of
 *  PwrGit's Git downloaded and verified in Settings › Git. */
export type GitRuntimeSource = "bundled" | "managed" | "path" | "homebrew" | "user" | "xcode" | "custom";

/** Why a Git cannot be chosen, or why the chosen one cannot run. */
export type GitRuntimeProblem =
  /** Nothing executable at that path. */
  | "not_found"
  /** It ran, but did not answer `git --version`. */
  | "no_version"
  /** Git runs, `git lfs` does not: LFS repositories would check out pointers. */
  | "lfs_missing"
  /** A downloaded build of PwrGit's Git that failed its check on disk. */
  | "failed_check";

/**
 * What a Git can do with copy-on-write clones, read from `git worktree -h`.
 * Only PwrGit's own Git (the huntharo/git runtime) answers either today.
 */
export type GitReflinkSupport = {
  /** `checkout.reflink`: checkout, reset and `worktree add` clone files the
   *  main checkout holds unchanged. Runtime `2.56.0-dev-pwrgit.1` and newer. */
  checkout: boolean;
  /** `git worktree reflink`: re-share an existing worktree's files.
   *  Runtime `.2` and newer. */
  reshare: boolean;
};

export type GitRuntimeCandidate = {
  /** The executable, absolute. */
  path: string;
  source: GitRuntimeSource;
  /** Absent when it was not asked (a Git that did not run). */
  reflink?: GitReflinkSupport;
  /** What `git --version` and `git lfs version` printed; null when it did
   *  not answer. The renderer parses the version out (`describeVersion`). */
  git: string | null;
  lfs: string | null;
  /** Null when this Git can be chosen. */
  problem: GitRuntimeProblem | null;
  /** `managed` only: the build's id, which `git:selectRuntime` takes. */
  managedId?: string;
  /** What PwrGit itself verified about this Git: a signed PwrDrvr build
   *  (macOS) or one matching its release's checksums (Linux). Absent for a
   *  Git PwrGit did not check. */
  trust?: "signed" | "checksum";
};

/** The Git in use, as copy-on-write cloning sees it. */
export type GitReflinkStatus = {
  /** The executable every repository command runs. */
  path: string;
  /** What `git --version` printed, or null before the probe answered. */
  version: string | null;
  support: GitReflinkSupport;
  /** Settings › Git › In use › Copy-on-write checkout. */
  enabled: boolean;
  /** True when PwrGit turns `checkout.reflink` on right now: the switch is
   *  on and this Git supports it. */
  active: boolean;
};

/** Which Git PwrGit runs, and every one it could run instead. */
export type GitRuntimeStatus = {
  /** `installed` once a Git other than the bundle was chosen in Settings;
   *  `managed` while a downloaded build of PwrGit's Git runs. */
  active: "bundled" | "managed" | "installed";
  /** The executable every repository command runs. Always one candidate's
   *  `path`, even when that Git is broken — PwrGit never silently falls back. */
  path: string;
  /**
   * macOS: the installed `git-credential-osxkeychain` the bundled Git signs
   * in to HTTPS remotes with. Null elsewhere, and when no installed Git ships
   * one — HTTPS remotes then need a helper of the user's own, or SSH.
   */
  keychainHelper: string | null;
  /** The bundle first, then what was found on this machine. */
  candidates: GitRuntimeCandidate[];
};

/** Repository-wide refs and configured remote endpoints. */
export type RepoRefs = {
  branches: LocalBranchSummary[];
  /** Small newest-first slice for the sidebar; browse the rest via repo:tags. */
  previewTags: TagSummary[];
  tagCount: number;
  /** Tags that differ from the published remote as of PwrGit's last comparison,
   *  read from the database (no Git, no network). Absent when there are none or
   *  nothing was checked. */
  tagAttention?: { remote: string; differs: number };
  /** The remote whose tags count as published (chosen, else origin); its
   *  tags are never hidden. Absent when there is none. */
  tagPublisher?: string;
  /** Local tags left out of `previewTags` and `tagCount` because a remote's
   *  tags are hidden (Hide or Don't fetch). Absent when none are. */
  hiddenTags?: { count: number; remotes: string[] };
  /** Preview tags whose published value differs from the local one, by name:
   *  the published remote's value. From the same stored comparison as
   *  `tagAttention` (no Git, no network); "Keep local" tags are left out. */
  tagMoves?: Record<string, RemoteTagValue>;
  remotes: RemoteSummary[];
};

/** How an initialized submodule checkout relates to the commit pinned by its
 *  parent repository. The parent gitlink is authoritative; `.gitmodules`
 *  branch configuration is only an update hint. */
export type SubmoduleRelation =
  | "at_pin"
  | "ahead_of_pin"
  | "behind_pin"
  | "diverged_from_pin"
  | "unknown";

/** Whether the submodule path can currently be inspected as a Git checkout. */
export type SubmoduleCheckoutState =
  | "checked_out"
  | "uninitialized"
  | "deinitialized"
  | "missing"
  | "not_repository";

/** A localized problem that does not invalidate the rest of the parent scan. */
export type SubmoduleIssue = {
  code:
    | "checkout_missing"
    | "checkout_uninitialized"
    | "checkout_deinitialized"
    | "checkout_not_repository"
    | "gitlink_missing"
    | "gitmodules_entry_missing"
    | "url_missing"
    | "url_changed"
    | "index_conflict"
    | "commit_unavailable"
    | "inspect_failed"
    | "scan_truncated";
  severity: "warning" | "error";
  message: string;
  /** Conservative next step phrased as guidance, never an auto-run mutation. */
  remedy?: string;
};

/** One gitlink/config/check-out record in a selected parent worktree. */
export type SubmoduleStatus = {
  /** `.gitmodules` section name, or the path when the section is absent. */
  name: string;
  /** Forward-slash path relative to the selected top-level worktree. */
  path: string;
  /** Zero for direct children, increasing for initialized nested children. */
  depth: number;
  /** Commit recorded by the parent repository's HEAD tree. */
  pinnedCommit?: string;
  /** Gitlink currently in the parent index (the next commit's pin). */
  indexCommit?: string;
  checkedOutCommit?: string;
  checkoutState: SubmoduleCheckoutState;
  relation: SubmoduleRelation;
  /** null when no checkout was available to inspect. */
  dirty: boolean | null;
  /** null when no checkout was available; true is normal after submodule update. */
  detached: boolean | null;
  checkedOutBranch?: string;
  /** Tags in the child repository that point at HEAD's pin (or a new index pin). */
  pinnedTags: string[];
  /** Values declared by `.gitmodules`; these do not replace the gitlink pin. */
  configuredUrl?: string;
  configuredBranch?: string;
  /** URL copied into the parent's local config when the submodule was initialized. */
  initializedUrl?: string;
  issues: SubmoduleIssue[];
};

/** Bounded, failure-isolated submodule inspection for one selected worktree. */
export type SubmoduleSnapshot = {
  submodules: SubmoduleStatus[];
  truncated: boolean;
  /** Parent-level parse/bounds problems not attributable to one child path. */
  issues: SubmoduleIssue[];
};

export type RemoteTagAction = "push" | "delete";

/**
 * Exact local/remote tag objects reviewed immediately before a guarded action.
 * Remote tags have no tracking refs, so this snapshot is deliberately separate
 * from RemoteSummary and branch push plans.
 */
export type RemoteTagPlan = {
  action: RemoteTagAction;
  remote: string;
  /** Exact effective push endpoint inspected during review. */
  pushUrl: string;
  tagName: string;
  fullName: string;
  /** Present for push. The tag ref must still equal this object at apply time. */
  localObjectId?: string;
  localTargetId?: string;
  /** Absent only when a push reviewed creation of a new remote tag. */
  remoteObjectId?: string;
  remoteTargetId?: string;
  status: "create" | "equal" | "delete";
};

export type RemoteTagResult = {
  action: RemoteTagAction;
  remote: string;
  tagName: string;
  outcome: "pushed" | "up_to_date" | "deleted";
};

export type PushRefRelation =
  | "create"
  | "equal"
  | "fast_forward"
  | "destination_ahead"
  | "diverged";

/** Reviewed source/destination snapshot used by the guarded multi-remote push. */
export type PushRefPlan = {
  sourceRef: string;
  sourceLabel: string;
  sourceHead: string;
  destinationRemote: string;
  destinationBranch: string;
  destinationHead?: string;
  relation: PushRefRelation;
};

export type PushRefResult = {
  destinationRemote: string;
  destinationBranch: string;
  outcome: "pushed" | "up_to_date" | "failed";
  message?: string;
};

/** Coarse, user-facing milestones during a pull. Git does not expose a stable
 * percentage for checkout or filter work, so phases stay honest without
 * guessing at completion. */
export type PullProgressPhase =
  | "fetch"
  | "prepare"
  | "fast_forward"
  | "reapply"
  | "refresh";

/**
 * One line of Git's transfer meter — `Receiving objects:  43% (860/2000)`.
 *
 * The label is carried as text rather than a union because every network
 * command prints its own set (`Writing objects` on push, `Receiving objects`
 * on fetch) and Git adds more between versions. A meter PwrGit cannot name is
 * still a meter worth drawing, and the UI only ever prints the label.
 */
export type GitTransferProgress = {
  label: string;
  percent: number;
  completed: number;
  total: number;
  /** Git's human-readable transferred byte count, such as `12.4 MiB`. */
  bytes?: string;
  /** Git's human-readable transfer rate, such as `3.1 MiB/s`. */
  rate?: string;
};

/** The long-running remote operations PwrGit reports live status for. */
export type RemoteActivityKind = "fetch" | "pull" | "push";

/**
 * Where a remote operation has got to. `queued` is the wait for another
 * operation's repository lock — time that is not a Git stall and must not be
 * reported as one. The pull phases are `PullProgressPhase`; `push` and
 * `recovery` have no sub-steps worth naming.
 */
export type RemoteActivityPhase =
  | PullProgressPhase
  | "queued"
  | "push"
  | "recovery";

/**
 * One live remote operation, as the UI needs to describe, follow, and stop it.
 *
 * Everything here is a *fact observed in main*, not a guess: `silent` says Git
 * has written nothing at all, and `lastOutputAt` dates the last byte it did
 * write. Those two are what distinguish "a big transfer is underway" from
 * "this has been wedged for five minutes", which a spinner cannot express.
 */
export type RemoteActivity = {
  id: string;
  kind: RemoteActivityKind;
  phase: RemoteActivityPhase;
  profileId: ProfileId;
  repoId: string;
  repoName: string;
  /** Absent on a repo-wide fetch, which no single checkout owns. */
  worktreeId: string | null;
  branch: string | null;
  /** Epoch ms. The renderer derives elapsed from its own clock. */
  startedAt: number;
  /** Epoch ms the current phase began. */
  phaseSince: number;
  /**
   * Epoch ms of the last byte the running Git command wrote, or of when that
   * command started if it has written none. Scoped to the command rather than
   * the operation: a pull's `rev-parse` writing one line says nothing about
   * whether the fetch after it is alive.
   */
  lastOutputAt: number;
  /** The Git command now running has produced no output at all. */
  silent: boolean;
  progress: GitTransferProgress | null;
  /** The sanitized Git command line running right now. */
  command: string | null;
  /** Most recent sanitized Git output lines, oldest first. */
  tail: string[];
  /** A cancel was requested and Git has been signalled. */
  canceling: boolean;
};

/**
 * Hosting products PwrGit can read change-request status from.
 *
 * The array is the source and `ForgeKind` is derived from it, so the members
 * are enumerable at runtime as well as checkable at compile time. Every
 * `Object.keys(someTable) as ForgeKind[]` cast this replaced was a place where
 * a table could quietly lose a product: the cast asserts the table is complete
 * instead of asking the type system to prove it.
 *
 * Per-product *data* lives in `FORGE_PRODUCTS` (`forge-product.ts`), keyed by
 * these members, so adding a product is this line plus that entry.
 *
 * The ORDER is presentation, not an implementation detail: Settings → Forges
 * stacks one section per member in this sequence, so a product is placed here
 * deliberately rather than wherever a sort happens to put it.
 */
export const FORGE_KINDS = ["github", "gitlab", "gitcafe"] as const;

export type ForgeKind = (typeof FORGE_KINDS)[number];

/**
 * Narrow an unknown to a forge kind.
 *
 * One spelling, because there were four: a settings-patch guard, a cached PR
 * row's guard and two row wideners each spelled out the same two-way string
 * comparison by hand, and each would have rejected a third product in silence.
 */
export function isForgeKind(value: unknown): value is ForgeKind {
  return (FORGE_KINDS as readonly unknown[]).includes(value);
}

/**
 * Widen a persisted host string back to `ForgeHost`.
 *
 * A row written by a newer build — or edited by hand — degrades to `other`
 * rather than producing a value whose type is a lie. Two copies of this lived
 * in `repo-indexer.ts` and `identity-service.ts`, reading the same column.
 */
export function toForgeHost(value: unknown): ForgeHost {
  return isForgeKind(value) ? value : "other";
}

/**
 * What a forge can actually answer, so the UI states facts rather than guesses.
 *
 * These are properties of the *provider*, not of a login: they say what the
 * integration is able to report at all, which is why a capability being false
 * means "never ask" rather than "ask and handle the failure".
 */
export type ForgeCapabilities = {
  /** Resolves many branches per request rather than one at a time. */
  batchedBranchLookup: boolean;
  /**
   * Resolves many commit associations per request. GitLab has no batch
   * endpoint for this, so its association lookups are one request per commit
   * and callers must keep the visible set small.
   */
  batchedCommitAssociation: boolean;
  /** Reports diff size, commit count, and lifecycle timestamps. */
  changeSizeAndTimeline: boolean;
  /** Can prove the forge account behind an exact commit's Git author. */
  commitAuthorIdentity: boolean;
  /**
   * Reports who signed an exact commit, so PwrGit can call its author
   * verified. Such a forge is asked about each commit a person card rests on,
   * not only the first commit that linked the author's email.
   */
  commitSignatures: boolean;
  /** Forking can copy only the default branch. GitLab's fork API has no
   *  equivalent, so the fork dialog hides the switch rather than accepting a
   *  control it would silently ignore. */
  forkDefaultBranchOnly: boolean;
  /** PwrGit can add a change request to a required merge queue (GitHub) or
   *  merge train (GitLab). It never merges directly in its place. */
  addToMergeQueue: boolean;
};

/**
 * One host's contribution to a forge's status.
 *
 * A forge is not a single endpoint: `gh` can be signed in to github.com and an
 * Enterprise instance at once, and `glab` to gitlab.com and any number of
 * self-managed ones. Reporting a forge without naming its hosts is what let the
 * settings pane say "GitLab: Signed out" while the Hosts list above it showed a
 * self-managed GitLab the user was signed in to.
 */
export type ForgeHostStatus = {
  /** Canonical lowercase hostname, as `canonicalForgeHostname` produces it. */
  host: string;
  /** The user's per-host switch. A disabled host is never probed. */
  enabled: boolean;
  /**
   * A usable credential was found here. Always false when `enabled` is false —
   * that host was not asked, so this is "not known" and `enabled` is what says
   * why. Collapsing the two would make "off" read as "signed out" and send the
   * user to a terminal to fix a switch.
   */
  loggedIn: boolean;
};

/** Whether one forge is usable right now, and what it can do when it is. */
export type ForgeStatus = {
  kind: ForgeKind;
  /** The CLI PwrGit shells out to, e.g. `gh` or `glab`. */
  cli: string;
  installed: boolean;
  /**
   * At least one ENABLED host holds a usable credential.
   *
   * Derived from `hosts`, never from one hardcoded endpoint, so this cannot
   * contradict the per-host list the settings pane renders beside it. A host the
   * user switched off never makes this true: "off" means PwrGit spawns nothing
   * for that host, and a summary that still read "Connected" would be claiming
   * an ability the transport has given up.
   */
  loggedIn: boolean;
  capabilities: ForgeCapabilities;
  /**
   * Every host of this kind that the settings pane has a row for, with the switch
   * and the probe result for each.
   *
   * Deliberately not every host probed: the probe also asks about a forge's SaaS
   * host when nothing names it, and reporting a host the user can neither see nor
   * switch would be the settings sections disagreeing again — and would keep the
   * pane's "Off" state unreachable. That credential still reaches `loggedIn`. So
   * this is empty whenever the CLI is missing, and also on a machine where no CLI
   * reports a host and nothing was added by hand; `loggedIn` may be true anyway,
   * which reads as "connected, through the CLI's own default host".
   */
  hosts: ForgeHostStatus[];
  /**
   * The SaaS host the probe asked about although no row names it (the
   * `assumed` target in main's `status.ts`). Kept out of `hosts` for the
   * reasons above, but not dropped: without it `forgeBlockAt` could not find
   * the host it was asked about and fell back to the forge-wide summary. An
   * env allowlist that switched github.com off then let a clone through on a
   * GHE sign-in, and a signed-out github.com read as signed in for the same
   * reason. Absent when the CLI is missing or nothing was assumed.
   */
  assumedHost?: ForgeHostStatus;
};

/** Lifecycle of a change request, in the vocabulary both forges collapse into. */
export type PrLifecycle = "open" | "merged" | "closed";

/**
 * One change request — a GitHub pull request or a GitLab merge request.
 *
 * "PR" is this app's neutral term for both; `forge` is what decides the wording
 * the UI shows. Everything below `isDraft` is OPTIONAL and must stay that way:
 * a row cached before those fields existed will never gain them, because a
 * change request that has already reached a terminal state stops being
 * refreshed. Readers MUST treat absence as "not known" and render nothing —
 * never as zero, which is a different and much stronger claim.
 */
export type PrSummary = {
  number: number;
  url: string;
  title: string;
  state: PrLifecycle;
  isDraft: boolean;
  checkState?: "passing" | "failing" | "pending" | "unknown";
  checksStillRunning?: boolean;
  mergeState?: "mergeable" | "conflicting" | "unknown";
  /** Which forge issued this number; decides PR vs MR wording. */
  forge?: ForgeKind;
  /** Forge host — a number is only unique within one instance. */
  host?: string;
  /** Namespace path, e.g. `pwrdrvr/PwrGit` or `group/sub/project`. */
  repoPath?: string;
  /** Branch holding the changes. */
  headRefName?: string;
  /** Branch the changes are proposed into. */
  baseRefName?: string;
  /**
   * Full SHA of the change request's current head commit — for a merged one,
   * the last commit it merged, which is what lets a local branch tip be proven
   * to BE that change request after a squash merge left no ancestry behind.
   * Absent when the forge did not report it, or the cached row predates it.
   */
  headOid?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commitCount?: number;
  /** Epoch milliseconds. Immutable, so age stays exact without re-polling. */
  createdAt?: number;
  /** Epoch milliseconds; set only on the matching terminal state. */
  mergedAt?: number;
  closedAt?: number;
  /**
   * The merge queue (GitHub) or merge train (GitLab) as the forge last
   * reported it. Read it only through `mergeQueueStatus`. Absent: the forge
   * did not say (an older instance, a row cached before this existed).
   */
  mergeQueue?: PrMergeQueue;
};

/**
 * One entry of a repository's open change-request list.
 *
 * The list is the one forge read keyed by nothing local — every other read asks
 * about a branch or a commit this checkout already has — so it is the only one
 * that can name a change request whose head was never fetched, which is every
 * pull request from a fork.
 */
export type OpenChangeRequest = PrSummary & {
  /** The author's login, when the forge reports one. */
  author?: string;
  /**
   * Forge path of the repository holding the head branch, set only when that
   * is NOT the base repository — a fork. Absent means the base repository, or
   * a forge that did not say.
   */
  headRepoPath?: string;
  /** Epoch milliseconds of the last update; the forge sorts by it. */
  updatedAt?: number;
};

/**
 * Where a change request's head lives relative to this checkout — which is
 * what decides the verbs its row can offer.
 */
export type ChangeRequestLocation =
  /** Checked out in a worktree: the only verb is to go there. */
  | { kind: "worktree"; branch: string; worktreeId: WorktreeId }
  /** A local branch nothing has checked out. */
  | { kind: "local"; branch: string }
  /** Fetched from a remote (`fullName` is the remote-tracking ref), never checked out. */
  | { kind: "remote"; branch: string; fullName: string }
  /** On `remote` but not fetched yet; one fetch away from `remote`. */
  | { kind: "unfetched"; branch: string; remote: string }
  /**
   * In a repository this checkout has no remote on. `localBranch` is what
   * checking it out creates, fetched through `remote` (the one the list came
   * from), and `fetchable` is false when the forge publishes no
   * change-request ref PwrGit has verified — the row then has nothing to
   * switch to.
   */
  | {
      kind: "fork";
      branch: string;
      headRepoPath: string;
      localBranch: string;
      remote: string;
      fetchable: boolean;
    }
  /** A merged or closed change request whose branch is gone everywhere. */
  | { kind: "missing"; branch: string | null };

export type ChangeRequestEntry = {
  pr: OpenChangeRequest;
  location: ChangeRequestLocation;
  /** The git remote whose forge repository listed it. */
  remote: string;
  /** That forge repository, `host/path` lowercased — the cache's key, and
   *  what `pr:fetchHead` takes to say which #N is meant. */
  forgeRepo: string;
};

/** One end of a change request's diff, and the ref this checkout holds it in. */
export type ChangeRequestViewHead = {
  oid: string;
  holder:
    /** The branch a worktree has checked out. */
    | { kind: "worktree"; branch: string; worktreeId: WorktreeId }
    /** A local branch nothing has checked out. */
    | { kind: "local"; branch: string }
    /** A remote-tracking branch, by its short name (`upstream/feat-x`). */
    | { kind: "remote"; name: string }
    /**
     * Fetched only to be looked at, under `refs/pwrgit/cr/` — never a branch.
     * `source` is what the forge publishes it as (`refs/pull/405/head`), and
     * `remote` is where it came from.
     */
    | { kind: "fetched"; source: string; remote: string };
};

/** A commit between a change request's merge base and its head. */
export type ChangeRequestViewCommit = {
  hash: string;
  subject: string;
  author: string;
  /** Epoch ms, author date. */
  at: number;
};

/**
 * A change request's changes, read from git with no worktree involved: the
 * PR view. Never asks the forge — the facts come from the open list's cache,
 * the diff from the object store.
 *
 * - `needsFetch`: its head (or the base it is measured against) is not in
 *   this checkout, and the request did not allow a fetch. `what` names the
 *   ref one fetch would bring.
 * - `unavailable`: nothing to show, for a reason a person can read — the
 *   forge publishes no ref for a fork, a fetch failed, or the two ends share
 *   no history.
 * - `ready`: the diff.
 */
export type ChangeRequestView =
  | { state: "needsFetch"; entry: ChangeRequestEntry; what: string }
  | { state: "unavailable"; entry: ChangeRequestEntry; message: string }
  | {
      state: "ready";
      entry: ChangeRequestEntry;
      /** What this checkout holds as the head: its worktree or local branch,
       *  or the remote-tracking branch. Null for a head only fetched to look. */
      local: ChangeRequestViewHead | null;
      /** The forge's head (`pr.headOid`) when its commit is here. */
      forge: ChangeRequestViewHead | null;
      /** How `local` relates to the forge's head. `unknown` when either is
       *  missing, or the forge's commit is not in this checkout. */
      relation:
        | { kind: "same" }
        | { kind: "ahead"; count: number }
        | { kind: "behind"; count: number }
        | { kind: "diverged"; ahead: number; behind: number }
        | { kind: "unknown" };
      /** The end the diff and commits are drawn to. */
      head: ChangeRequestViewHead;
      shown: "local" | "forge";
      base: {
        /** The base branch's tracking ref, short (`upstream/main`). */
        name: string;
        oid: string;
        mergeBase: string;
      };
      /** `mergeBase..head`, newest first, capped. */
      commits: ChangeRequestViewCommit[];
      commitsTruncated: boolean;
      /** `git diff mergeBase head`; null when it is too large to draw. */
      patch: string | null;
    };

/** The last refresh of an open list that could not finish. */
export type ChangeRequestListFailure = {
  /** Epoch ms it failed. */
  at: number;
  /** One line a person can act on: a forge refusal, or a missing sign-in. */
  message: string;
};

/**
 * One forge repository a checkout's open list is drawn from. Remotes that
 * point at the same repository are one of these, named after the first
 * (`origin` before the rest).
 */
export type ChangeRequestRemote = {
  name: string;
  forge: ForgeKind;
  /** `host/path`, lowercased: `ChangeRequestEntry.forgeRepo`. */
  forgeRepo: string;
  /** The forge's own path, `owner/name`, as the remote spells it. */
  path: string;
  /** Epoch ms its last complete list landed, or null before the first. */
  fetchedAt: number | null;
  truncated: boolean;
  /** Present while its latest refresh failed; see `ChangeRequestList.failure`. */
  failure?: ChangeRequestListFailure;
};

/** `pr:openList` — a repository's open change requests, from main's cache. */
export type ChangeRequestList = {
  /**
   * The forge `origin` resolves to, else the first forge remote's; null means
   * no remote is on a forge, and so no list at all.
   */
  forge: ForgeKind | null;
  /** Epoch ms the oldest of the remotes' lists landed, or null before any. */
  fetchedAt: number | null;
  /** Some forge had more open than one refresh walks; these are the newest. */
  truncated: boolean;
  entries: ChangeRequestEntry[];
  /**
   * Every forge repository asked, `origin`'s first. A remote on a host with
   * no sign-in is never asked and is not here; the first one (`origin` when
   * there is one) is the exception, so its missing sign-in can be reported.
   */
  remotes: ChangeRequestRemote[];
  /**
   * Present while a remote's latest refresh failed: its entries are the last
   * good list, and this says why it is not newer — the most recent failure,
   * its message led by the remote's name when there is more than one.
   * Cleared by the next refresh of that remote that lands.
   */
  failure?: ChangeRequestListFailure;
};

/** What `repo:clone` answers: the indexed checkout, plus why the fork's
 *  original could not be kept as a remote when that one step failed. The
 *  clone itself succeeded either way, so this is never an error. */
export type ClonedRepo = Repo & { upstreamFailure?: string };

export type Repo = {
  id: RepoId;
  name: string;
  path: string;
  profileId: ProfileId;
  pinned: boolean;
  /**
   * Persisted drag-order index within the profile; absent until the user
   * arranges the list by hand. Only the Pinned lens honors it — the computed
   * lenses (Focused/Behind/Stale) answer a question, so a manual order there
   * would fight the answer.
   */
  order?: number;
  worktrees: Worktree[];
  /** Branches the user pinned that no worktree holds, so the Pinned group can
   *  list them. A pinned branch a worktree holds is that worktree, pinned.
   *  Absent means none. */
  pinnedBranches?: string[];
  /** Include in recent sync even without a recent checkout visit. */
  hasTrackedBranches?: boolean;
  /** Forge identity for the repo's `origin`, when one has been read. Absent
   *  means "not looked up yet", which the marks render distinctly from
   *  `visibility: "unknown"` ("looked up, forge would not say"). */
  identity?: RepoIdentity;
  /** The root commit the checkout's first-parent history reaches, once main
   *  has read it. Two repositories with the same root are two checkouts of one
   *  project (`duplicate-checkouts.ts`). Absent until read; empty history has
   *  none. */
  rootCommit?: string;
};

/** One remote as the project card lists it. */
export type ProjectCardRemote = {
  configuration?: {
    pushUrls: string[];
    fork: boolean;
    forkSyncEligible: boolean;
    forkSyncEnabled: boolean;
    tagMode: RemoteTagMode;
  };
  name: string;
  fetchUrl: string;
  /** The forge repository it names, with its page, when it names one. */
  forge?: { host: ForgeKind; hostname: string; nameWithOwner: string; url: string };
  /** `origin` and `upstream` by role; `mirror` for a declared mirror. */
  role: "origin" | "upstream" | "mirror" | "other";
  /** A mirror's default branch against its source's, from tracking refs. */
  mirrorState?:
    | { kind: "in_sync" }
    | { kind: "behind"; behind: number }
    | { kind: "diverged"; ahead: number; behind: number }
    | { kind: "unfetched" };
};

/** Another checkout of the same project (same root commit). */
export type ProjectCardCheckout = {
  repoId: string;
  name: string;
  path: string;
  worktrees: number;
  /** This card's checkout against that one: `contains` means this one's
   *  default branch already has everything the other's has. */
  relation: CheckoutRelation;
  /** Commits only this side has, and only the other side has, on the
   *  default branch; absent when a side could not be read. */
  counts?: { here: number; there: number };
};

/** What the project card shows beyond the repository row. Read on open. */
export type ProjectCardInfo = {
  remotes: ProjectCardRemote[];
  checkouts: ProjectCardCheckout[];
};

/** Effective Git LFS readiness for one checked-out worktree. Repositories that
 * do not declare tracked `filter=lfs` attributes skip the more expensive
 * executable/configuration probes. */
export type GitLfsStatus =
  | {
      required: false;
    }
  | {
      required: true;
      /** PwrGit's Git runtime can invoke `git lfs`. */
      installed: boolean;
      /** Effective repo/global Git config contains the standard LFS filters. */
      configured: boolean;
      /** Full `git lfs version` output when the executable was available. */
      version?: string;
    };

/** Whether a checkout that asks for LFS can actually apply it. The single
 *  definition of "ready" for both processes — main records it, the renderer
 *  paints it — so the two can never disagree on what counts as working. */
export function isGitLfsReady(status: GitLfsStatus): boolean {
  return status.required && status.installed && status.configured;
}

/** What an LFS check answers. A broken setup nags on every check; a working
 *  one is announced once per transition into working — the main process keeps
 *  that record per repo, so every worktree of a repo shares one announcement
 *  and it survives restarts. */
export type GitLfsReport = {
  status: GitLfsStatus;
  /** True exactly when this check should celebrate a working setup: the
   *  repo's first LFS-ready check, or the first ready check after a broken
   *  one. Steady-state ready checks answer false and stay quiet. */
  announceReady: boolean;
};

/** A remote's forge, or `other` when no provider claims its host — which is a
 *  fact the identity marks render, not a failure. `ForgeKind` is the set of
 *  forges PwrGit can actually talk to; this is that set plus "cannot say". */
export type ForgeHost = ForgeKind | "other";

/** Who can see a repository. GitHub only has `internal` on Enterprise; GitLab
 *  has it on every tier. `unknown` is load-bearing rather than a null stand-in:
 *  it is what an unauthenticated, unreachable, or unsupported forge answers,
 *  and rendering it as "public" would be a lie about where code can go. */
export type RepoVisibility = "public" | "private" | "internal" | "unknown";

/** Cached forge facts for one remote repository beyond `origin`'s `RepoIdentity`. */
export type RemoteForgeIdentity = {
  hostname: string;
  nameWithOwner: string;
  viewerCanPush?: boolean;
  parent?: string;
  root?: string;
  fetchedAt?: string;
};

/** One end of a fork relationship. */
export type ForgeRepoRef = {
  nameWithOwner: string;
  /** Browser URL — what "open on GitHub/GitLab" navigates to. */
  url: string;
};

/** What the repo identity marks render from. Stored per repo so the sidebar
 *  paints on launch without waiting for the network; refreshed best-effort. */
export type RepoIdentity = {
  host: ForgeHost;
  /** The remote's hostname — `github.com`, `gitlab.example.com`. Rendered for
   *  self-hosted instances, where a bare "GITLAB" would misstate where the
   *  code actually lives. */
  hostname: string;
  owner: string;
  name: string;
  nameWithOwner: string;
  visibility: RepoVisibility;
  /** Whether the signed-in account may push to `origin`. Same three states as
   *  `CloneRepository.viewerCanPush`, and stored the same way: absent is "not
   *  known", which draws nothing, while `false` is what the read-only mark and
   *  the offer to fork are drawn from. */
  viewerCanPush?: boolean;
  /** Present only when this repo is a fork — its immediate parent. */
  parent?: ForgeRepoRef;
  /** Root of the fork network, when that is not the immediate parent. A fork
   *  of a fork is the case that makes `upstream` ambiguous. */
  root?: ForgeRepoRef;
  /** ISO timestamp of the last successful read from the forge. */
  fetchedAt?: string;
  /**
   * Every forge hostname this repository has a remote on, `origin` included,
   * sorted and deduplicated.
   *
   * A checkout can push to GitHub and mirror to GitLab, so "which forge is
   * this repo on" has more than one answer and `hostname` — which is
   * `origin`'s, and only ever `origin`'s — is not it. Remotes no product
   * claims are absent: a NAS or a box on a home network is not a forge, the
   * same rule host enumeration follows.
   *
   * Optional, and absent is NOT "no other remotes": rows written before this
   * existed will never gain it until their next refresh, so a reader must
   * treat absence as "not known" and say nothing, never as a single-forge
   * repository.
   */
  remoteHostnames?: string[];
};

/** Result of an attempted identity lookup, independent of whether stored facts changed.
 *  A signed-out/unavailable/host_disabled result may carry an older cached identity.
 *
 *  `host_disabled` is separate from `unavailable` because it is the only one of
 *  the four that is a CHOICE the user made rather than something that failed.
 *  Collapsing it into `unavailable` is what made the refresh button report
 *  "visibility is still unknown" next to a lock glyph rendering a known
 *  `private`. `unavailable` keeps its old meaning: we could not ask. */
export type RepoIdentityRefreshOutcome = {
  repoId: RepoId;
  status: "resolved" | "unknown" | "signed_out" | "unavailable" | "host_disabled";
  identity?: RepoIdentity;
  /** The host the decision was made against, on `host_disabled`. Carried
   *  rather than re-derived: `identity` is the LAST host that answered, and a
   *  re-pointed `origin` makes those two different hosts — naming the stored
   *  one sends the user to a switch that is already on. */
  hostname?: string;
};

/** Ways the clone dialog can hand a repository to the local machine. `cli`
 *  defers to the forge's own CLI (and its credential helper) — it was
 *  `gh_cli` when GitHub was the only forge, and is host-labelled now. */
export type CloneProtocol = "ssh" | "https" | "cli";

/** Live progress reported by Git while a repository is being cloned. */
export type CloneProgress = {
  phase:
    | "starting"
    | "counting"
    | "compressing"
    | "receiving"
    | "resolving"
    | "checking_out"
    /** Cloning a fork: its original is being kept as a remote. */
    | "adding_upstream"
    | "indexing";
  /** Phase-local completion reported by Git; null for unmetered work. */
  percent: number | null;
  completedObjects?: number;
  totalObjects?: number;
  /** Git's human-readable transferred byte count, such as `12.4 MiB`. */
  bytesReceived?: string;
  /** Git's human-readable transfer rate, such as `3.1 MiB/s`. */
  transferRate?: string;
};

/** Forge repository metadata used by the clone and fork autocompletes. */
export type CloneRepository = {
  name: string;
  owner: string;
  nameWithOwner: string;
  description?: string;
  /** Replaced the original `isPrivate` boolean: a boolean cannot express
   *  GitLab's third tier, nor "we could not find out". */
  visibility: RepoVisibility;
  host: ForgeHost;
  hostname: string;
  /** Whether the signed-in account may push to this repository.
   *
   *  Three states, like `visibility`: absent is *we could not tell* — a forge
   *  that does not report it, a search row that carries no permissions, an
   *  unauthenticated read — and is NOT `false`. Only a forge that answered
   *  writes the boolean, because "you cannot push here" is the sentence an
   *  offer to fork is built on and guessing it would offer to fork a
   *  repository the user can already push to. */
  viewerCanPush?: boolean;
  /** Immediate parent when this repository is a fork; absent on a source. */
  parent?: ForgeRepoRef;
  /** Whether the forge says this repository is a fork, on a row that cannot
   *  name its `parent` — a GitHub search row. It tells the Clone dialog what
   *  shape the pick will have before the lineage arrives. Absent is "not
   *  asked", never `false`. */
  isFork?: boolean;
  /** Fork-network root, when it differs from `parent`. */
  root?: ForgeRepoRef;
  /** The signed-in account's forks of this repository: in the user's own
   *  account or an organization they belong to. Three states, like
   *  `viewerCanPush`: absent is "not asked" (a forge that cannot say, a lookup
   *  that failed or ran out of time), `[]` is "asked, none", and a list is
   *  where they are. Only a list may draw anything. */
  viewerForks?: ForgeRepoRef[];
  sshUrl: string;
  httpsUrl: string;
  updatedAt?: string;
  /** Canonical filesystem source for a plain local `git clone`. Absent for
   * forge repositories. */
  localPath?: string;
  /** Existing indexed checkouts, if this repository is already on the machine. */
  localPaths: string[];
};

/** A registered root or a nested prefix directory inferred from local repos. */
export type CloneDestination = {
  /** Absolute directory that will contain the new repository folder. */
  path: string;
  /** Registered profile root this suggestion belongs to. */
  root: string;
  /** Root-relative path. Empty means the registered root itself. */
  relativePath: string;
  /** Repositories currently nested beneath this directory. */
  repoCount: number;
  /** Explicit use by the clone flow, newest first when present. */
  lastUsedAt?: string;
};

/** An account a fork can be created in. */
export type ForgeOwner = {
  login: string;
  kind: "user" | "organization";
  /** Which forge the account lives on. Always a real forge — an account on
   *  `other` is not something a fork can be created in. */
  host: ForgeKind;
};

/** One instance an All search asked that did not answer. */
export type CloneSearchSkip = {
  host: ForgeHost;
  hostname: string;
  /** `forge_login_required` when its sign-in has lapsed; the dialog then
   *  names the CLI command that fixes it. */
  code: string;
  message: string;
};

/**
 * What `repo:searchCloneSources` answers: the rows, and every instance asked
 * that failed. An All search used to drop a failing instance whenever another
 * one returned rows, so an expired Enterprise sign-in looked like "that
 * repository does not exist".
 */
export type CloneSearchResult = {
  repositories: CloneRepository[];
  skipped: CloneSearchSkip[];
};

/**
 * What the clone and fork dialogs need to *open*, and nothing more.
 *
 * Deliberately carries no repositories. It once did — the catalog listed every
 * owner's repositories up front, which cost one forge round trip per account
 * before the user had typed anything (~13s on a profile with sixteen owners).
 * Repositories now arrive from `repo:searchCloneSources`, on debounced input.
 */
export type CloneCatalog = {
  /** Accounts the search is scoped to, across every forge in use. Read from
   *  what is already indexed locally, so opening the dialog costs no network. */
  owners: (ForgeOwner & { hostname: string })[];
  /** One entry per forge PwrGit knows how to talk to, so a dialog can say
   *  which CLI is missing rather than assuming GitHub. */
  forges: ForgeStatus[];
};

/** Live progress for one fork. The clone phases are shared verbatim with
 *  `CloneProgress`; the three forge-side phases are new and unmetered, which
 *  is why they are named steps rather than a stalled percentage. */
export type ForkProgress = {
  phase:
    | "starting"
    | "creating"
    | "awaiting_fork"
    | CloneProgress["phase"]
    /** Forking an existing checkout only: `origin` is being re-pointed at the
     *  fork. Its own step rather than part of `adding_upstream`, because it is
     *  the one that changes where this checkout pushes. */
    | "repointing_origin";
  percent: number | null;
  completedObjects?: number;
  totalObjects?: number;
  bytesReceived?: string;
  transferRate?: string;
};

/** What `repo:checkForkSource` answers: the source, plus everything the dialog
 *  needs to decide what the button should say before anything is created. */
export type ForkPreflight = {
  source: CloneRepository;
  /** The fork that would be created, or the one that already exists. */
  target: { owner: string; name: string; nameWithOwner: string };
  /** An existing fork of this source already owned by the target account. */
  existing?: CloneRepository;
  /** Candidate `upstream` remotes, best answer first. More than one entry
   *  means the source is itself a fork and the choice is genuinely open. */
  upstreamChoices: ForgeRepoRef[];
  /** Set when forking cannot proceed — the reason, already phrased for a
   *  human. The dialog renders it instead of enabling the button. */
  blocked?: {
    code:
      | "self_owned"
      | "forking_disabled"
      | "cli_missing"
      | "login_required"
      | "unsupported_host";
    message: string;
  };
};

/**
 * What forking an **already-cloned** repository would do, answered before
 * anything is created.
 *
 * The fork half is `ForkPreflight` verbatim — the same two forge reads answer
 * the same questions whether the checkout exists yet or not. Everything else
 * here is about this checkout: which remote is being re-pointed, in which
 * protocol, and where the original ends up. The dialog prints them so the user
 * confirms the remote layout rather than discovering it afterwards.
 */
export type ForkCheckoutPreflight = {
  fork: ForkPreflight;
  /** `origin` as this checkout has it now: the repository being forked, and
   *  the remote that will point at the fork afterwards. */
  origin: { url: string; nameWithOwner: string };
  /** The protocol `origin` already speaks, and the one the fork's URL is
   *  written in. Not asked: a checkout that authenticates over SSH must not
   *  quietly start asking for a password, and `cli` is not a remote URL. */
  protocol: "ssh" | "https";
  /** Where the repository named in `upstreamFor` is kept once `origin` is the
   *  fork.
   *
   *  `existing` means a remote already points there, so the rewire adds
   *  nothing — its name is used as-is. Otherwise `upstream`, or a suffixed
   *  variant when that name is taken by some other URL; nothing is clobbered. */
  upstreamRemote: { name: string; existing: boolean };
  /** Which repository `upstreamRemote` was answered about — the one the
   *  request asked about, or `origin`'s own when it asked about none. It
   *  matters only where `fork.upstreamChoices` has more than one entry, and
   *  there a name answered about the wrong repository would describe a remote
   *  the rewire is not going to make. */
  upstreamFor: string;
};

/**
 * Everything the Fork… dialog draws in its first frame, asked for before the
 * dialog opens (`repo:forkDialogPrepare`).
 *
 * The dialog used to open empty and fill in over two seconds: accounts at
 * ~1.5s, the fork name and the in-place plan at ~2.2s, each one moving every
 * row beneath it. Answered together and in parallel, then drawn once.
 */
export type ForkDialogPrepared = {
  /** As `repo:cloneCatalog`. */
  catalog: CloneCatalog;
  /** As `repo:forkTargets`, on the source's instance — or, with no source, on
   *  the default instance of the first forge whose CLI can answer. */
  owners: ForgeOwner[];
  /** The account `preflight` was answered for: the dialog's own default
   *  (`defaultForkTarget(forkTargets(owners, source))` — the personal account
   *  first, never the source's owner). Null when there is none to fork into. */
  targetOwner: string | null;
  /** `repo:forkPreflight` for the source and `targetOwner`; null with no
   *  source, or when it failed (`preflightError`). In place this is
   *  `checkoutPreflight.fork`. */
  preflight: ForkPreflight | null;
  /** `repo:forkCheckoutPreflight` for `repoId` and `targetOwner`; null when
   *  the request named no checkout, or when it failed. */
  checkoutPreflight: ForkCheckoutPreflight | null;
  /** Why preflight failed, phrased for a human; the dialog shows it. */
  preflightError: string | null;
};

/** Result of reconciling one indexed repo with `git worktree list`. Both
 *  outcomes are successes: a repo row whose path turns out to be a linked
 *  worktree of another repo is dropped on purpose, and that is a completed
 *  refresh, not a failed one. */
export type RepoWorktreeRefresh =
  | {
      outcome: "reconciled";
      repo: Repo;
      added: number;
      removed: number;
      /** Existing paths whose branch or primary-checkout identity changed. */
      updated: number;
    }
  | {
      /** The row pointed at a linked worktree rather than a repo, so it was
       *  removed from the index. */
      outcome: "deindexed";
      profileId: ProfileId;
      /** The repo that actually owns that worktree, straight from
       *  `git worktree list`. It is NOT necessarily indexed itself — say where
       *  the worktree belongs rather than claiming it is already on screen. */
      ownerPath: string;
    };

/** Porcelain XY status letters, collapsed to a single display code. */
export type FileStatus = "M" | "A" | "D" | "R" | "C" | "U" | "?";

export type FileChange = {
  path: string;
  status: FileStatus;
  staged: boolean;
};

/**
 * How many entries per section survive into the renderer. Reading them costs
 * git almost nothing (`-uall` over 20k untracked files measured ~40ms against
 * ~25ms collapsed), but the rail paints a row apiece and that is superlinear:
 * ~25ms of raw DOM for 1k rows, ~540ms for 20k — on every refresh, so every
 * stage click. Past this many files the answer is a .gitignore rule, not a
 * longer list, so the list is capped and says so.
 */
export const CHANGE_LIST_LIMIT = 1000;

export type ChangeSet = {
  staged: FileChange[];
  unstaged: FileChange[];
  /**
   * Set only when `CHANGE_LIST_LIMIT` bit. The totals are the real counts, so
   * the UI can say what it is not showing; `largestUntrackedFolder` names the
   * directory that contributed the most rows — the one worth ignoring.
   */
  truncated?: {
    staged: number;
    unstaged: number;
    largestUntrackedFolder: { dir: string; count: number } | null;
  };
};

/**
 * A Git operation whose sequencer/merge markers are still present in a
 * worktree. These are exactly the states that need `--continue`/`--abort` to
 * leave; PwrGit reports them, it does not resolve the conflicts inside them.
 */
export type GitOperationKind =
  | "merge"
  | "rebase"
  | "am"
  | "cherry-pick"
  | "revert";

export type GitOperation = {
  kind: GitOperationKind;
  /** Human label for the operation, e.g. "Rebase". */
  label: string;
  /** Sequencer step progress, only when Git exposes both counters. */
  progress?: { current: number; total: number };
};

/**
 * What Git is in the middle of for one worktree. An operation with zero
 * conflicts is normal and common: a rebase paused on an `edit` step, or a
 * `merge --no-commit`, both sit here.
 */
export type OperationState = {
  operation: GitOperation | null;
  /** Paths with at least one unmerged index stage. */
  conflictCount: number;
};

export type PullStashReview = {
  head: string;
  stash: string;
  /** A commit reachable from HEAD with the exact saved worktree tree. */
  includedCommit: string;
  paths: string[];
};

/**
 * The result of `--continue`. Git exits non-zero both when an operation truly
 * fails and when it advances and stops on the *next* conflict, so the outcome
 * is classified against observed state rather than the exit code alone.
 */
export type OperationContinueOutcome =
  /** The operation finished; no markers remain. */
  | { kind: "completed" }
  /** The operation moved forward and stopped again. This is progress. */
  | { kind: "stopped"; state: OperationState; detail: string };

/** Why a working-tree diff cannot safely be applied a hunk at a time. Whole
 * file stage/unstage remains available for every one of these cases. */
export type PartialDiffUnavailableReason =
  | "binary"
  | "conflicted"
  | "gitlink"
  | "non_utf8"
  | "new_file"
  | "deleted_file"
  | "renamed_file"
  | "mode_only"
  | "no_changes"
  | "unsupported_patch";

export type PartialDiffCapability =
  | { available: true }
  | {
      available: false;
      reason: PartialDiffUnavailableReason;
      message: string;
    };

/** A selectable changed line in Git's zero-context view of one file. IDs are
 * stable for the exact `fingerprint` returned with the diff; applying an ID
 * against any later version is rejected as stale. */
export type PartialDiffLine = {
  id: string;
  kind: "add" | "delete";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type PartialDiffHunk = {
  id: string;
  header: string;
  /** False when Git's no-newline marker binds the file boundary to the whole
   * hunk; splitting those lines would create a patch with impossible EOF
   * semantics. */
  lineSelection: boolean;
  lines: PartialDiffLine[];
};

/** A display patch plus the exact Git-native selection snapshot behind it.
 * `patch` carries normal context for reading; `hunks` come from `-U0` so a
 * command can name changes without trusting renderer-generated patch text. */
export type PartialFileDiff = {
  path: string;
  staged: boolean;
  patch: string;
  fingerprint: string;
  capability: PartialDiffCapability;
  hunks: PartialDiffHunk[];
  /** Whether this same path also has changes on the other side of the index.
   * A partially staged file is two rows in the rail; this is what lets the
   * open diff offer the round trip between them instead of making the reader
   * close the pane and hunt for its twin. Read from the status Git already
   * had to produce for the snapshot, so it costs nothing extra. */
  counterpartChanges: boolean;
};

/** Pull's recovery stash name prefix. New entries append ` [<UUID>]` to prove
 *  transaction ownership; the stash list also recognizes the exact legacy name. */
export const PWRGIT_PULL_STASH_MESSAGE = "pwrgit: auto-stash before pull";

/**
 * The name a branch switch gives the stash it makes when the reader chose to
 * leave their uncommitted changes on the branch they were leaving. Coming back
 * to that branch looks for this exact text to offer the changes back, so main
 * (which writes it) and the renderer (which looks for it) share one spelling.
 * Git records "On <branch>:" itself; this says why the entry exists.
 */
export function pwrgitLeftOnStashMessage(branch: string): string {
  return `pwrgit: left on ${branch}`;
}

/** One entry in Git's repository-wide `refs/stash` reflog, newest first. */
export type StashEntry = {
  /** Current reflog selector. This can move when another entry is added/dropped. */
  selector: string;
  /** Stable object identity; one reflog can contain this commit more than once. */
  hash: string;
  /** Number of reflog entries currently pointing at this same stash commit. */
  occurrenceCount: number;
  shortHash: string;
  /** First parent: HEAD at the time the stash was created. */
  baseHash: string;
  /** Branch recorded by Git in the stash subject, or null when unrecognised. */
  branch: string | null;
  /** Full subject written by Git, including its `On` / `WIP on` prefix. */
  subject: string;
  /** User-supplied `git stash push -m` text; absent for Git's default WIP subject. */
  name?: string;
  /** PwrGit pull recovery stashes are ordinary entries with a recognizable name. */
  kind: "ordinary" | "pwrgit-pull-recovery";
  /** ISO-8601 stash commit time. */
  createdAt: string;
};

/** Per-file diffstat from `git stash show --include-untracked --numstat`. */
export type StashFileSummary = {
  path: string;
  /** Null for binary files, matching Git's `-` numstat marker. */
  additions: number | null;
  deletions: number | null;
};

/** Lazily loaded contents summary for one current stash entry. */
export type StashDetails = {
  entry: StashEntry;
  files: StashFileSummary[];
  /** Text-file totals; binary files are listed but do not contribute. */
  additions: number;
  deletions: number;
};

/** One file touched by a commit (rail's commit-scoped file list). */
export type CommitFileChange = {
  path: string;
  status: FileStatus;
};

/** Summed insertions and deletions introduced by one commit. */
export type CommitStats = {
  additions: number;
  deletions: number;
};

export type Commit = {
  hash: string;
  shortHash: string;
  parents: string[];
  subject: string;
  authorName: string;
  authorEmail: string;
  /** ISO-8601 commit time. */
  committedAt: string;
  isMerge: boolean;
};

/** The file contents a history/blame view is anchored to. Working-tree
 *  history walks through HEAD while blame includes uncommitted lines.
 *  A stash is its own kind, not a commit: its merge commit's other parents are
 *  Git bookkeeping (the index, the untracked files), so history walks from the
 *  commit it was made on and its changes blame as uncommitted. */
export type FileInsightContext =
  | { kind: "workingTree" }
  | { kind: "commit"; hash: string }
  | { kind: "stash"; hash: string };

/** One rename-aware commit in a file's lineage. */
export type FileHistoryEntry = Commit & {
  /** Path as it existed immediately after this commit. */
  path: string;
  status: FileStatus;
  /** Older path crossed by this rename/copy commit. */
  previousPath?: string;
};

/** A bounded page from `git log --follow`. The cursor is opaque to renderers. */
export type FileHistoryPage = {
  entries: FileHistoryEntry[];
  nextCursor: string | null;
};

/** Contiguous lines attributed to one commit by porcelain blame output. */
export type FileBlameHunk = {
  hash: string | null;
  shortHash: string | null;
  authorName: string;
  authorEmail: string;
  committedAt: string | null;
  subject: string;
  /** Path reported by Git for the source lines (may predate a rename). */
  sourcePath: string;
  originalStartLine: number;
  startLine: number;
  endLine: number;
  lines: string[];
  uncommitted: boolean;
};

export type FileBlameUnavailableReason =
  | "binary"
  | "too_large"
  | "missing";

/** One bounded line page. Deleted files may resolve to the parent revision;
 *  `notice` makes that fallback explicit rather than silently changing scope.
 *  The page says WHERE it landed (`startLine`) and how to reach the page above
 *  (`previousCursor`), so the renderer never does page arithmetic of its own —
 *  a request may aim at a line, and the server clamps to the file's end. */
export type FileBlamePage = {
  path: string;
  effectiveContext: FileInsightContext;
  /** 1-based number of the first line this page holds (after any clamp). */
  startLine: number;
  hunks: FileBlameHunk[];
  /** Cursor for the page ABOVE this one, or null when this page starts at 1. */
  previousCursor: string | null;
  nextCursor: string | null;
  bytes: number | null;
  unavailableReason?: FileBlameUnavailableReason;
  notice?: string;
};

/** One tracked file matched by the command palette's file search. */
export type FileSearchHit = {
  /** Repository-relative, forward-slashed, exactly as Git records it. */
  path: string;
  name: string;
  /** Directory part, or "" for a file at the repository root. */
  dir: string;
};

/** A file's contents at a revision (or the working tree), complete. Shares
 *  blame's caps and unavailable states — same content resolution, same 1 MB
 *  ceiling, same binary refusal — and that cap is why this is ONE answer, not
 *  a paged read: the underlying git read is O(file) whatever the cursor, so
 *  server-side paging multiplied I/O by the page count and saved nothing. */
export type FileContents = {
  path: string;
  effectiveContext: FileInsightContext;
  lines: string[];
  bytes: number | null;
  unavailableReason?: FileBlameUnavailableReason;
  notice?: string;
};

/** GitHub account presentation fields proven for an exact Git commit author. */
export type GitHubCommitAuthorIdentity = {
  login: string;
  /**
   * Renderer-safe, versioned `pwrgit-avatar://thumbnail/...` URL backed by
   * PwrGit's on-disk thumbnail cache. The GitHub source URL and filesystem
   * path deliberately never cross IPC; Chromium may retain this local image.
   */
  avatarUrl?: string;
};

/** A linked identity whose local thumbnail is missing or past its TTL. */
export type GitHubCommitAuthorAvatarCacheStatus = {
  cacheState: "stale" | "miss";
  /** `idle`: nothing is stopping a refresh; `backing-off`: a download failed. */
  refreshState: "idle" | "backing-off";
  /** Epoch milliseconds of the thumbnail's last successful disk/network refresh. */
  refreshedAt?: number;
  /** Epoch milliseconds before a failed thumbnail download may be retried. */
  nextRetryAt?: number;
};

/** Presentation-neutral result of a commit-author identity lookup. */
export type GitHubCommitAuthorIdentityLookup = {
  /** Present only after an exact commit's forge answer matched the author. */
  identity?: GitHubCommitAuthorIdentity;
  cacheState: "fresh" | "stale" | "miss";
  refreshState: "idle" | "in-flight" | "backing-off" | "not-eligible";
  /** Epoch milliseconds of the last successful exact-commit proof, when known. */
  refreshedAt?: number;
  /** Epoch milliseconds before which a failed proof may not be retried. */
  nextRetryAt?: number;
  /** Present only while a linked avatar's local thumbnail is missing or stale. */
  avatarCache?: GitHubCommitAuthorAvatarCacheStatus;
  /**
   * The forge found a valid signature on this exact commit, made by the
   * account the commit is linked to and not by the forge itself (see
   * `signedByAuthor`). Never set from the reusable email→account
   * association: a signature belongs to one commit.
   */
  signatureVerified?: true;
  /**
   * `identity` came from the reusable email→account association, on a forge
   * that reports signatures, and this exact commit was never asked about (one
   * the forge could not see was asked, and carries no mark). So its
   * signature is unknown, and a network lookup has work to do.
   */
  signatureUnchecked?: true;
};

/**
 * One Git author as main's people store knows them, keyed by
 * `commitAuthorPersonKey(email)`. Built only from the proof-backed identity
 * cache; main alone decides when that cache is refreshed from the forge, so a
 * renderer holding one of these never asks for a newer copy — it receives
 * `people:changed`.
 */
export type CommitAuthorPerson = {
  /**
   * - `linked`: this author's commits are matched to `identity`, by the
   *   forge's commit-email link or the pull-request-author fallback. A match
   *   says whose email it is, not who wrote the commit; only
   *   `signatureVerified` says more.
   * - `none`: the forge answered, and links them to no account.
   * - `pending`: not known yet. Main has not asked, or is backing off.
   * - `unsupported`: this worktree's origin is not a forge that can link
   *   commit authors, or the author has no usable email.
   */
  state: "linked" | "none" | "pending" | "unsupported";
  identity?: GitHubCommitAuthorIdentity;
  /**
   * Only with `linked`: at least one checked commit by this author, linked to
   * `identity`, carries a signature the forge verified, committed by its
   * author. The one thing the card may call verified.
   */
  signatureVerified?: true;
  /** The account's https page on `forge`, built by main from the linked login. */
  profileUrl?: string;
  /** The forge that answered, or will be asked. Absent when not known. */
  forge?: ForgeKind;
  /** Epoch milliseconds of the forge answer behind `linked` or `none`. */
  checkedAt?: number;
};

/** Cached, watcher-invalidated per-worktree sync/dirty snapshot (U8). */
export type WorktreeState = {
  worktreeId: WorktreeId;
  branch: string;
  head: string;
  hasUpstream: boolean;
  /** Ahead of the configured upstream, or (without one) commits absent from
   *  all fetched remote branches. Detached/unborn checkouts read zero. */
  ahead: number;
  behind: number;
  dirty: number;
  behindDefault: number;
  /** Resolved default branch used for behindDefault, e.g. "main". */
  defaultBranch: string;
  mergedIntoDefault: boolean;
  divergedFromDefault: boolean;
  isDefaultBranch: boolean;
  /** ISO-8601 time of the branch's last commit. */
  lastActivityAt?: string;
  /** See `Worktree.lastAuthoredAt`. */
  lastAuthoredAt?: string;
  /** ISO-8601 time the snapshot was computed. */
  updatedAt: string;
  /** The checkout's directory is gone (see `Worktree.missing`); the counts
   *  above read as zero while it is set. */
  missing?: boolean;
  /** The branch names an upstream that no longer exists (a pruned remote
   *  branch). Git then reports no ahead/behind at all, so `ahead`/`behind`
   *  read 0 without meaning "up to date". */
  upstreamGone?: boolean;
  /** See `Worktree.source`. */
  source?: WorktreeForkSource;
};

/** Profile-wide repository synchronization without destructive recovery. */
export type BulkSyncMode = "fetch" | "soft-pull";

/** Per-repository fork handling during bulk soft-pull, matching the Pull menu. */
export type BulkSyncForkMode = "sync" | "source" | "tracked";

export type BulkSyncRemoteResult = {
  remote: string;
  outcome: "fetched" | "skipped" | "failed" | "cancelled";
  reason?:
    | "skip_fetch_all"
    | "unchanged"
    | "not_targeted"
    | "authentication"
    | "fetch_failed"
    | "prune_failed"
    | "cancelled";
  message?: string;
  /** Advertised branch names omitted because their local destinations collide. */
  heldBackBranches?: string[];
};

export type BulkSyncWorktreeResult = {
  worktreeId: WorktreeId;
  branch: string;
  path: string;
  outcome: "updated" | "up_to_date" | "skipped" | "failed" | "cancelled";
  reason?:
    | "dirty"
    | "conflicts"
    | "detached_head"
    | "no_head"
    | "no_upstream"
    | "in_progress"
    | "diverged"
    | "ahead"
    | "authentication"
    | "fetch_failed"
    | "upstream_not_fetched"
    | "ref_case_collision"
    | "unsafe_state"
    | "merge_failed"
    | "fork_push_failed"
    | "cancelled";
  message?: string;
  /** Exact commit ids before and after a successful fast-forward. */
  beforeHead?: string;
  afterHead?: string;
  /** Fork source ref label (e.g. `upstream/main`) when synced against the fork's source. */
  forkSource?: string;
  /** Per-fork push outcomes when bulk pull synced a fork branch and pushed to enabled forks. */
  forkPushes?: ForkSyncPush[];
};

export type AutomaticSyncPauseSource = "cpu" | "manual";

export type AutomaticSyncPause = {
  repoId: RepoId;
  repoName: string;
  pausedAtMs: number;
  /** Why scheduled sync is paused: `"cpu"` after Git exceeded the automatic
   *  CPU budget, or `"manual"` when paused from the repository menu. */
  source?: AutomaticSyncPauseSource;
  mode: BulkSyncMode;
  /** Observed user and system CPU time in the scheduled run's Git processes. */
  cpuMs: number;
  /** Git subcommand with the most observed CPU, without arguments. */
  command: string;
};

export type BulkSyncRepoResult = {
  repoId: RepoId;
  name: string;
  path: string;
  outcome: "success" | "partial" | "skipped" | "failed" | "cancelled";
  remotes: BulkSyncRemoteResult[];
  worktrees: BulkSyncWorktreeResult[];
  /** A successful before/after ref comparison; absent when unavailable. */
  refsChanged?: boolean;
  automaticSyncPause?: AutomaticSyncPause;
  message?: string;
};

export type BulkSyncCounts = {
  repos: {
    success: number;
    partial: number;
    skipped: number;
    failed: number;
    cancelled: number;
  };
  remotes: {
    fetched: number;
    skipped: number;
    failed: number;
    cancelled: number;
  };
  worktrees: {
    updated: number;
    upToDate: number;
    /** Skipped with nothing to pull (detached, no upstream, ahead): not
     *  in `skipped`, which counts only worktrees held back from commits. */
    nothingToPull: number;
    skipped: number;
    failed: number;
    cancelled: number;
  };
};

export type BulkSyncSummary = {
  operationId: string;
  mode: BulkSyncMode;
  cancelled: boolean;
  startedAt: string;
  finishedAt: string;
  counts: BulkSyncCounts;
  results: BulkSyncRepoResult[];
};

/** Incremental progress for a long-running profile-wide sync command. */
export type BulkSyncProgress = {
  operationId: string;
  mode: BulkSyncMode;
  phase: "starting" | "repo_started" | "repo_progress" | "repo_completed";
  totalRepos: number;
  completedRepos: number;
  repoId?: RepoId;
  repoName?: string;
  result?: BulkSyncRepoResult;
  /** Current step and incremental results; repository counts remain terminal-only. */
  detail?: string;
  worktreePath?: string;
  totalWorktrees?: number;
  remoteResult?: BulkSyncRemoteResult;
  worktreeResult?: BulkSyncWorktreeResult;
};

/**
 * Why a worktree counts as prunable. The rule that produces it is
 * `prunableReason` in prunable.ts — one definition, read from both processes.
 */
export type PrunableReason =
  | { kind: "merged_pr"; prNumber: number }
  | { kind: "merged_into_default"; defaultBranch: string }
  | { kind: "diverged"; defaultBranch: string };

/**
 * One worktree the pruner proposes to act on, with the evidence behind it.
 *
 * The reason travels with the row because "safe to remove" is a conclusion,
 * and a confirm that only shows the conclusion gives the user nothing to
 * check it against. `PrunableReason` (shared/prunable.ts) is the rule.
 */
export type PruneCandidate = {
  worktreeId: WorktreeId;
  repoId: RepoId;
  repoName: string;
  branch: string;
  path: string;
  reason: PrunableReason;
  /** ISO-8601 time of the branch's last commit, when git could report one. */
  lastActivityAt?: string;
  /** Latest observed filesystem change in this checkout (not access time). */
  lastTouchedAt?: string;
  /** True only when the filesystem activity walk completed without unreadable entries. */
  activityComplete?: boolean;
  /** Bytes on disk, or null when sizing was cancelled or never ran. */
  sizeBytes: number | null;
  /** The size walk hit its entry ceiling: `sizeBytes` is a lower bound. */
  sizePartial?: boolean;
};

export type PruneScanRepoOutcome =
  /** State was computed for this repo's worktrees in this pass. */
  | "scanned"
  /** Every worktree already had a state snapshot fresh enough to trust. */
  | "cached"
  /** Nothing to compute — no linked worktrees to judge. */
  | "skipped"
  | "failed"
  | "cancelled";

export type PruneScanRepoResult = {
  repoId: RepoId;
  name: string;
  path: string;
  outcome: PruneScanRepoOutcome;
  /** Worktrees whose git state this pass computed (0 for a cached repo). */
  computed: number;
  /** Candidates found in this repo. */
  candidates: PruneCandidate[];
  message?: string;
};

/**
 * A finished (or cancelled) sweep.
 *
 * `cancelled` does not mean "no answer": every repo the sweep reached keeps
 * its candidates, and the states it computed stay cached — which is what makes
 * a re-run resume rather than restart.
 */
export type PruneScanSummary = {
  operationId: string;
  cancelled: boolean;
  startedAt: string;
  finishedAt: string;
  counts: {
    repos: Record<PruneScanRepoOutcome, number>;
    /** Worktrees considered — i.e. judged against the staleness rule. */
    worktreesConsidered: number;
    candidates: number;
    /** Summed `sizeBytes` of candidates that were sized. */
    sizeBytes: number;
  };
  results: PruneScanRepoResult[];
};

/** Incremental progress for the pruner's profile-wide sweep. */
export type PruneScanProgress = {
  operationId: string;
  phase:
    | "starting"
    | "repo_started"
    | "repo_completed"
    /** Candidates are known; their directories are being measured. */
    | "sizing";
  totalRepos: number;
  completedRepos: number;
  repoId?: RepoId;
  repoName?: string;
  result?: PruneScanRepoResult;
  /** During "sizing": candidates measured / to measure. */
  sizedCandidates?: number;
  totalCandidates?: number;
};

/** One path `git clean -Xdn` says it would delete, with its weight. */
export type ReclaimEntry = {
  /** Repository-relative, forward-slash, `/`-suffixed for a directory. */
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
  /** The size walk hit its entry ceiling: `sizeBytes` is a lower bound. */
  sizePartial?: boolean;
};

/**
 * What reclaiming one worktree would delete — git's own dry-run answer.
 *
 * Deletion re-runs `git clean` with the same excludes rather than feeding
 * these paths back to it, so this list is evidence for the user, never an
 * instruction to git. See src/main/git/AGENTS.md.
 */
export type ReclaimPlan = {
  worktreeId: WorktreeId;
  repoName: string;
  branch: string;
  path: string;
  /** The `-e` patterns this preview was taken with. */
  excludes: string[];
  entries: ReclaimEntry[];
  /** Summed `sizeBytes` across `entries`. */
  totalBytes: number;
  /** Paths git reported, which may exceed `entries.length` (display ceiling). */
  pathCount: number;
  /** `entries` is a prefix of `pathCount` — the preview is showing fewer. */
  truncated: boolean;
  /** Sizing was cut short, so `totalBytes` is a floor and rows may read 0. */
  sizesPartial?: boolean;
};

export type ReclaimWorktreeOutcome =
  | "reclaimed"
  | "nothing_to_reclaim"
  | "skipped"
  | "failed"
  | "cancelled";

export type ReclaimWorktreeResult = {
  worktreeId: WorktreeId;
  repoName: string;
  branch: string;
  path: string;
  outcome: ReclaimWorktreeOutcome;
  reason?: "worktree_missing" | "clean_failed" | "cancelled";
  /** Bytes the preview expected to free (a lower bound where partial). */
  plannedBytes: number;
  /** Paths git reported it would remove. */
  plannedPaths: number;
  message?: string;
};

export type ReclaimSummary = {
  operationId: string;
  cancelled: boolean;
  startedAt: string;
  finishedAt: string;
  counts: {
    worktrees: Record<ReclaimWorktreeOutcome, number>;
    /**
     * Summed `plannedBytes` of the worktrees actually reclaimed — the apparent
     * size of what was deleted, NOT bytes returned to the volume. Shared
     * clones and hard links mean those differ, sometimes by a lot; see
     * `diskSpaceNote` in the renderer's prune-view.ts.
     */
    deletedBytes: number;
  };
  results: ReclaimWorktreeResult[];
};

export type ReclaimProgress = {
  operationId: string;
  phase: "starting" | "worktree_started" | "worktree_completed";
  totalWorktrees: number;
  completedWorktrees: number;
  worktreeId?: WorktreeId;
  branch?: string;
  repoName?: string;
  result?: ReclaimWorktreeResult;
};

/** A commit that exists on only one side of a diverged tracked branch. */
export type DivergenceCommit = {
  /** Full object name, used to correlate range-diff output. */
  hash: string;
  shortHash: string;
  subject: string;
  additions: number;
  deletions: number;
};

export type DivergenceCommitRelation =
  | "equivalent"
  | "changed"
  | "local-only"
  | "upstream-only";

/** One range-diff row, ordered newest-first for direct display. */
export type DivergenceCommitAlignment = {
  local: DivergenceCommit | null;
  upstream: DivergenceCommit | null;
  relation: DivergenceCommitRelation;
};

/**
 * Fresh comparison of a checked-out branch and its configured upstream after
 * a fast-forward-only pull cannot proceed. This deliberately reports facts,
 * rather than prescribing one recovery path.
 */
export type RemoteDivergence = {
  branch: string;
  /** Full object name of the checked-out local tip shown to the user. */
  head: string;
  upstream: string;
  /** Full object name of the upstream tip shown to the user. */
  upstreamHead: string;
  workingTreeClean: boolean;
  localCommits: DivergenceCommit[];
  upstreamCommits: DivergenceCommit[];
  /** Patch-aware correspondence between the two unique commit ranges. */
  alignedCommits: DivergenceCommitAlignment[];
  /**
   * Both sides have the same number of unique commits and their subject lines
   * match in history order. This is consistent with a remote rebase/force-push,
   * but is intentionally not a recommendation to discard local history.
   */
  matchingCommitSubjects: boolean;
};

/** A page of commit history plus the branch's divergence point. */
export type GraphLog = {
  commits: Commit[];
  /** merge-base of HEAD and the default branch (the branch root). */
  branchRoot: string | null;
  defaultBranch: string;
};

/** Per-branch adornments for graph tip labels. */
export type LaneBranchInfo = {
  /** The branch's PR, when known. */
  pr?: PrSummary;
  /** The worktree this branch is checked out in, when any. */
  worktreeId?: WorktreeId;
  /** That worktree's path on disk, for menus that offer to copy it. */
  worktreePath?: string;
};

/** Multi-branch lineage: a topo-ordered union log across the drawn branches. */
export type LaneGraph = {
  /** Topological order (newest first); each carries its parent hashes. */
  commits: Commit[];
  /** One prominent local tag per displayed commit. */
  tags?: Record<string, { name: string; kind: "annotated" | "lightweight" }>;
  /** commit hash → local branch names tipped there (for ref labels). */
  tips: Record<string, string[]>;
  /** commit hash → remote-tracking refs tipped there (e.g. "origin/main"). */
  remoteTips: Record<string, string[]>;
  /** branch name → PR / worktree adornments for the tip chips. */
  branches: Record<string, LaneBranchInfo>;
  /** Local tags that differ from the published remote, limited to tags whose
   *  local or published commit is drawn. From the stored comparison; computed
   *  per request, never cached with the lanes. */
  movedTags?: MovedTag[];
  /** Current HEAD commit, to highlight where you are. */
  head: string;
  /** Commits reachable from this worktree's HEAD but not its default ref.
   *  This is per-worktree (unlike the cached lane graph) and lets consumers
   *  distinguish a branch's own commits from shared/base history. */
  headOnlyCommits: string[];
  /** Commits reachable from this worktree's HEAD that no remote-tracking ref
   *  reaches: rewriting them needs no force push. Newest first and capped
   *  (500), so a commit older than the cap reads as pushed, the safe side.
   *  Absent when the walk could not run. */
  headUnpushedCommits?: string[];
  /** Actual tracking ref of the focused branch when it has unapplied work. */
  headUpstream?: string;
  defaultBranch: string;
  /** The concrete ref used as the default-branch comparison point, usually
   *  `origin/main` when a remote default is configured. */
  defaultRef: string;
  /** Tips of each remote's copy of the default branch (origin/main,
   *  upstream/main, …) — the trunk is drawn through them so remote-ahead
   *  history renders as a dashed spine ending at the remote ref's chip. */
  defaultRefTips: string[];
  /** Branches drawn besides the default spine. This is the branch *selection*
   *  — the toolbar's "N of M" counts it, so supplementary refs stay out. */
  shownBranches: string[];
  /** Remote-tracking refs drawn on top of `shownBranches` because a drawn
   *  branch (or this worktree's own) is behind them. Their commits are fetched
   *  but unapplied, so the graph dashes them, the way the trunk's
   *  `defaultRefTips` are drawn above local main. */
  upstreamRefs: string[];
  /** Branches that qualified for this scope before the draw cap. */
  matchedBranches: number;
  /** Branches the "active" filter hid (merged/inactive) — for the reveal hint. */
  hiddenBranches: number;
  /** Present only when the repository is shallow: where downloaded history
   *  ends. Read per request from `.git/shallow`, never cached with the lanes. */
  shallow?: ShallowHistory;
};

export type RebaseStep = {
  action: "pick" | "squash";
  shortHash: string;
  subject: string;
};

export type RebaseOperation = "squash" | "reorder";

export type RebasePlan = {
  op: RebaseOperation;
  steps: RebaseStep[];
  summary: string;
  /** False when the selection can't be rebased (e.g. not the most-recent run). */
  valid: boolean;
  reason?: string;
};

export type RebaseCommitRef = { hash: string; subject: string };

/**
 * One commit of a history rewrite, in the order it is created (oldest first).
 * `members` are full hashes of selected commits, applied in order; the first
 * is the pick. `message: null` keeps the pick's own message and author, and is
 * only valid for a single-member commit.
 */
export type HistoryEditCommit = {
  members: string[];
  message: string | null;
};

/**
 * The executable form of every history edit. Squash and Reorder both
 * compile to one of these, and the isolated check proves it before Apply:
 * every selected commit used exactly once, a clean replay, and a final tree
 * identical to the current tip.
 */
export type HistoryEditProgram = {
  commits: HistoryEditCommit[];
};

/** What the isolated check proved about a program. */
export type RebaseProof = {
  /** Selected commits, each used exactly once. */
  commitCount: number;
  /** Commits the rewrite produces. */
  resultCount: number;
  /** Cherry-pick steps replayed. */
  steps: number;
  /** The tree both the current tip and the rewrite end on. */
  tree: string;
  durationMs: number;
};

export type RebaseTreeChange = { path: string; added: number; removed: number };

/** Why a check failed, when there is more to say than a message. */
export type RebaseSnagDetail =
  | {
      kind: "conflict";
      /** 1-based replay step that stopped, of `total`. */
      step: number;
      total: number;
      hash: string;
      subject: string;
      files: string[];
    }
  | { kind: "tree_changed"; files: RebaseTreeChange[] };

export type RebaseCheckResult =
  | {
      status: "clean";
      approvalToken: string;
      sourceHead: string;
      message: string;
      proof: RebaseProof;
    }
  | {
      status: "snag";
      code: string;
      message: string;
      detail?: RebaseSnagDetail;
    };

export type Lens = "Focused" | "Pinned" | "Behind" | "Stale" | "All";
export type WorktreeSort = "recent" | "pinned" | "az" | "active" | "custom";

/** Lazily-filled status for a ⌘F search hit (nulls = unknown/uncached). */
export type SearchHitStatus = {
  /** ISO-8601 time of the tip commit — "how stale is this branch". */
  lastActivityAt: string | null;
  dirty: number | null;
  ahead: number | null;
  behind: number | null;
};

/**
 * Worktree-less branch action carried between profile-bound windows: a fetched
 * remote-only ref becomes a new tracking branch (hence its start point), while
 * a local branch already exists and is simply checked out.
 */
export type BranchReveal =
  | { kind: "remote"; name: string; fullName: string }
  | { kind: "local"; name: string };

export type RepoSearchHit = {
  /** Repo itself, checked-out worktree, or a branch with no worktree —
   *  fetched remote-only, or local with nothing checked out on it. A
   *  `change_request` is an open PR whose head is none of those: a fork's, or
   *  one not fetched yet. A PR whose branch IS one of them comes back as that
   *  branch's hit, carrying `pr`. */
  kind: "repo" | "worktree" | "remote_branch" | "local_branch" | "change_request";
  repoId: RepoId;
  /** Repo name, checked-out branch, or worktree-less branch name. */
  name: string;
  path: string;
  profileId: ProfileId;
  profileName: string;
  worktreeCount: number;
  /** Pin state of the repo — or of the worktree for worktree hits. */
  pinned: boolean;
  /** The matched worktree (worktree hits only). */
  worktreeId?: WorktreeId;
  /** Fully-qualified fetched ref (remote-branch hits only). */
  remoteRef?: string;
  /** Configured remote that owns the fetched ref (remote-branch hits only). */
  remoteName?: string;
  /** Owning repo's name, shown as context on branch hits. */
  repoName?: string;
  /** The branch's change request, when known. Always set on `change_request`
   *  hits, whose `name` is the PR's title. */
  pr?: OpenChangeRequest;
};

/**
 * How much PwrGit established about a server key on its own.
 *
 * Named, because the UI has to *look* different per state. A key that matches
 * the forge's published list and a key that contradicts it are opposite
 * answers to the only question the user is being asked, and painting both in
 * the same error red leaves the reader to find the difference in a paragraph.
 */
export type SshHostVerification =
  | "published-match"
  | "unpublished"
  | "lookup-failed"
  | "mismatch"
  | "existing-key"
  /** A different key is saved for this endpoint, and the forge publishes the
   *  one the server sends now: a rotation (GitHub's RSA key in 2023, a move to
   *  a new algorithm). Replacing the saved key is offered on one click. */
  | "changed-published"
  /** A different key is saved, and nothing can vouch for the new one (no
   *  published list, or it could not be reached). Replacing it waits for the
   *  user to confirm the change with whoever runs the server. */
  | "changed-unverified";

/** A key SSH already holds for this endpoint, shown so the user can see what
 *  a replacement removes. */
export type SshSavedHostKey = { algorithm: string; fingerprint: string };

/**
 * The key exchange this computer's SSH negotiated with the server, read from a
 * connection that stops before authentication.
 *
 * Post-quantum protection in SSH comes from the key exchange (ML-KEM or
 * sntrup761, each in a hybrid with a classical curve), which keeps recorded
 * traffic safe from a future quantum computer. Host keys (Ed25519, ECDSA,
 * RSA) are all classical signatures; no host key algorithm is post-quantum.
 */
export type SshKeyExchange = {
  /** `null` when the probe connected but SSH did not report a choice. */
  algorithm: string | null;
  postQuantum: boolean;
  /** Whether this computer's SSH offers any post-quantum method at all, so
   *  a classical answer can say whose side is missing it. */
  clientSupportsPostQuantum: boolean;
};

/** A main-owned, expiring SSH trust proposal; never accepts key bytes from UI. */
export type SshHostTrustProposal = {
  id: string;
  hostname: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  verification: SshHostVerification;
  sourceUrl: string | null;
  message: string;
  canTrust: boolean;
  /** Saved keys that trusting this proposal removes. Empty on a first
   *  connection, where trusting only adds. */
  previous: SshSavedHostKey[];
  /** `null` when the probe could not run (it is never a reason to refuse). */
  keyExchange: SshKeyExchange | null;
};
