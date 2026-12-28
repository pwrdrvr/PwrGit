import { BranchGlyph } from "../../lib/BranchGlyph";
import { useStackNavigation, useStackSnapshot } from "../stacks/stack-navigation";
import { stackBranchActions } from "../stacks/StackToolbar";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  changeRequestMatch,
  changeRequestNoun,
  changeRequestNumberQuery,
  changeRequestSigil,
  remoteForgeIdentitiesOf,
  routedRemotes,
  type DiscoveredRemoteBranch,
  type ForgeKind,
  type LocalBranchSummary,
  type PrSummary,
  type RemoteBranchDiscoveryResult,
  type RemoteBranchSummary,
  type RemoteSummary,
  type RemoteTagMode,
  type Repo,
  type RepoRefs,
  type RoutedRemote,
  type TagStatusFilter,
  type TagStatusRow,
  type TagSummary,
  type Worktree
} from "@pwrgit/shared";
import { shortWhen } from "../graph/graph-view";
import { switchWorktreeToBranch } from "../shell/branchSwitch";
import { confirmDialog } from "../shell/dialogs";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { useModalLayer } from "../../lib/modalLayer";
import { useFocusTrap } from "../../lib/useFocusTrap";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import { useTagStatus } from "../../lib/useTagStatus";
import {
  useRemoteBranchSearch,
  type RemoteBranchSearch
} from "../../lib/useRemoteBranchSearch";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { CopyTarget } from "../shell/CopyTarget";
import { changeRequestWords } from "./change-request-groups";
import { lastSegment } from "./repo-view";
import { BranchRenameDialog } from "./BranchRenameDialog";
import { PushRefsDialog } from "./PushRefsDialog";
import { CreateTagDialog } from "./CreateTagDialog";
import { RemoteEditorDialog } from "./RemoteEditorDialog";
import { ForkParentRemoteDialog } from "./ForkParentRemoteDialog";
import { ForkRemoteStatus } from "./ForkRemoteStatus";
import { forkParentOffer } from "./fork-parent-offer";
import { useForgeHostMap } from "../../lib/useForgeHostMap";
import { TagRemoteDialog } from "./TagRemoteDialog";
import { TagDetailsDialog } from "./TagDetailsDialog";
import { TagHiddenOffer, TagSourceStrip, TagStatusFilters } from "./TagSourceStrip";
import { RemoteTagsSetting } from "./RemoteTagsSetting";
import { readHiddenTagOffers, writeHiddenTagOffer } from "./hidden-tag-offer";
import { TagStatusTableRow } from "./TagStatusTableRow";
import { takePublishedTag } from "./take-published-tag";
import { PrChip } from "./PrChip";
import { RefRowActions, RefRowMenu } from "./RefRowMenu";
import { PinIcon } from "./WorktreeRow";
import {
  focusFirstRefsRow,
  handleRefsRowDoubleClick,
  handleRefsRowKey
} from "../../lib/refsRowKeys";
import { holderWorktreeId } from "./branch-focus";
import { ShowWorktreeButton, WorktreeHolderChip } from "./WorktreeHolderChip";
import { copyText } from "../../lib/copyText";
import {
  BRANCH_STATUS_FILTERS,
  branchMatchesStatus,
  branchStatusCounts,
  goneWithMergedPr,
  type BranchStatusFilter
} from "./branch-status";
import {
  ChangeRequestTable,
  filterChangeRequests,
  useChangeRequestList,
  useChangeRequestLookup,
  type CreateWorktreeFromRef
} from "./RepoChangeRequests";
import {
  browserWorktrees,
  filterWorktrees,
  RepoWorktreeTable,
  WORKTREE_STATUS_FILTERS,
  worktreeStatusCounts,
  type WorktreeStatusFilter
} from "./RepoWorktreeTable";
import { forkMenuLabel } from "../shell/worktree-menu-items";
import { CloseGlyph } from "../../lib/CloseGlyph";
import { EyeGlyph } from "../../lib/EyeGlyph";
import { RefreshGlyph } from "../../lib/RefreshGlyph";
import { SearchGlyph } from "../../lib/SearchGlyph";
import type { TooltipHandle } from "../../lib/useViewportTooltip";
import {
  indexWatchedLocals,
  localBranchWatch,
  remoteBranchWatch,
  watchedMatches,
  watchedRefName,
  WATCH_COPY,
  type WatchedBranch
} from "./watched-branches";
import { useWatchedBranches } from "./useWatchedBranches";

export function trackingLabel(branch: LocalBranchSummary): string {
  switch (branch.tracking) {
    case "up_to_date":
      return "Up to date";
    case "ahead":
      return `↑${branch.ahead}`;
    case "behind":
      return `↓${branch.behind}`;
    case "diverged":
      return `↑${branch.ahead} ↓${branch.behind}`;
    case "unpublished":
      return "No upstream";
    case "upstream_missing":
      // Git's word — `git branch -vv` prints `[origin/x: gone]`. "Missing"
      // reads as breakage; this state means the branch landed and its remote
      // was deleted. The sidebar's compact column says just "Gone".
      return "Upstream gone";
  }
}

/**
 * The Upstream cell's text. When a branch tracks its own name on a remote —
 * nearly always — the cell repeated the name beside it and was clipped hard
 * at the 940px window, so it says only what differs: `origin/…`. The full
 * ref stays in the cell's card and is what a click copies (Post-ship 3b).
 */
export function upstreamShorthand(
  upstream: string,
  name: string,
  remotes: readonly string[]
): string {
  const suffix = `/${name}`;
  if (!upstream.endsWith(suffix)) return upstream;
  // What is left must be a remote, or the name only matched a tail:
  // `origin/feature/x` is not `x`'s own name, and `origin/feature/…` would
  // read as though it were.
  const remote = upstream.slice(0, -suffix.length);
  return remotes.includes(remote) ? `${remote}/…` : upstream;
}

/** What an empty filtered Branches tab says, per status. */
const EMPTY_STATUS: Record<Exclude<BranchStatusFilter, "all">, string> = {
  ahead: "No branches have commits to push.",
  behind: "No branches are behind the branch they track.",
  gone: "No branches have a deleted upstream.",
  unpublished: "No branches are local only."
};

/** What a local branch row's own filter reads. */
function localBranchText(branch: LocalBranchSummary): string {
  return `${branch.name} ${branch.upstream ?? ""} ${branch.subject ?? ""}`;
}

export function localBranchForRemote(
  refs: RepoRefs,
  branch: RemoteBranchSummary
): LocalBranchSummary | undefined {
  return refs.branches.find((candidate) => candidate.name === branch.name);
}

type BrowserBranch =
  | { kind: "local"; branch: LocalBranchSummary }
  | { kind: "remote"; branch: RemoteBranchSummary };

export type RefsTab =
  | "worktrees"
  | "branches"
  | "tags"
  | "remotes"
  | "watched"
  | "changeRequests";

/**
 * Whether a branch row is on screen because of its change request rather than
 * its own text — the row then says so, with the PR's title where the commit
 * subject would be, so the reader can see why `106` found `codex/console-…`.
 */
export function matchedViaChangeRequest(
  text: string,
  pr: PrSummary | undefined,
  query: string
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "" || pr === undefined) return false;
  if (changeRequestMatch(pr, query) === null) return false;
  // A number query names the PR even when the digits also appear in the
  // branch name: `106` is asking for #106, not for `issue-1060`.
  return (
    changeRequestNumberQuery(query) !== null ||
    !text.toLowerCase().includes(needle)
  );
}

/** The footer's "why these rows": `matched on pull request #106`. */
function viaPrNote(forge: ForgeKind, query: string): string {
  const number = changeRequestNumberQuery(query);
  const noun = changeRequestNoun(forge);
  return number === null
    ? `some matched on their ${noun}`
    : `matched on ${noun} ${changeRequestSigil(forge)}${number}`;
}

/** Branch-row identity: name, its PR's chip, and the line under it. */
function BranchIdentity({
  name,
  hint,
  subject,
  pr,
  matchedText,
  query,
  pin,
  watch
}: {
  name: string;
  hint: string;
  subject: string | undefined;
  pr: PrSummary | undefined;
  /** The text the row's own filter matches, to tell a PR match apart. */
  matchedText: string;
  query: string;
  /** The star. Local branches only: a remote-tracking ref has no name of its
   *  own to pin, and its row keeps the empty slot so names stay aligned. */
  pin?: { pinned: boolean; onToggle: () => void };
  /** The eye, in the same slot: a remote-tracking row has no pin, but it can
   *  be watched. It carries no `data-refs-pin`, so Space stays pin-only. */
  watch?: { watched: boolean; refName: string; onToggle: () => void } | undefined;
}) {
  const tip = useViewportTooltip();
  const viaPr = matchedViaChangeRequest(matchedText, pr, query);
  const second = viaPr && pr !== undefined ? pr.title : subject;
  return (
    <div className="refs-table__identity">
      <span className="refs-pin-slot">
        {pin !== undefined && (
          <button
            type="button"
            data-refs-pin=""
            className={`pin refs-pin${pin.pinned ? " is-pinned" : ""}`}
            aria-label={`${pin.pinned ? "Unpin" : "Pin"} branch ${name}`}
            aria-pressed={pin.pinned}
            {...hoverTooltip(tip, pin.pinned ? "Unpin branch" : "Pin branch")}
            onClick={pin.onToggle}
          >
            <PinIcon filled={pin.pinned} size={11} />
          </button>
        )}
        {pin === undefined && watch !== undefined && (
          <WatchToggle
            watched={watch.watched}
            refName={watch.refName}
            tip={tip}
            onToggle={watch.onToggle}
          />
        )}
      </span>
      <span className="refs-branch-icon">
        <BranchGlyph />
      </span>
      <div>
        <span className="refs-branch-name-line">
          <CopyTarget
            value={name}
            label={`Copy branch name ${name}`}
            hint={hint}
            className="refs-copyable-name copyable"
            // The row runs its primary action on double-click; without the
            // deferral that would also replace the clipboard.
            deferForDoubleClick
          >
            <strong>{name}</strong>
          </CopyTarget>
          {pr !== undefined && <PrChip pr={pr} />}
        </span>
        {second !== undefined && (
          <small className={viaPr ? "refs-branch-via-pr" : undefined}>
            {second}
          </small>
        )}
      </div>
      {tip.tooltipNode}
    </div>
  );
}

/**
 * The Watch eye. Its name stays "Watch origin/x" and `aria-pressed` carries
 * the state, so a screen reader hears one toggle rather than a label that
 * swaps under it; the hover card spells out what watching does.
 */
function WatchToggle({
  watched,
  refName,
  tip,
  onToggle
}: {
  watched: boolean;
  refName: string;
  tip: TooltipHandle;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`refs-watch${watched ? " is-watched" : ""}`}
      aria-label={WATCH_COPY.watchLabel(refName)}
      aria-pressed={watched}
      {...hoverTooltip(
        tip,
        watched ? WATCH_COPY.unwatchTooltip(refName) : WATCH_COPY.watchTooltip
      )}
      onClick={onToggle}
    >
      <EyeGlyph filled={watched} size={12} />
    </button>
  );
}

/** What a row needs to draw and flip its eye. */
type WatchControl = {
  isWatched: (remote: string, branch: string) => boolean;
  toggle: (watched: WatchedBranch) => void;
};

/** Why Rename and Delete are greyed on a branch a worktree holds. */
const RENAME_DELETE_HOLD =
  "Switch every worktree away from this branch first";

/**
 * "Move the working target onto this branch" — the verb this browser was
 * missing entirely.
 *
 * It is the PRIMARY action on every branch row and the leftmost, because it is
 * the cheap, reversible, overwhelmingly common answer to "put me on that
 * branch". Creating a worktree — which writes a directory the user then has to
 * remember to remove — used to be the only one offered, and every row's buttons
 * were painted at the same weight; the rest are `--quiet` now so this one reads
 * as the default and `Delete` stops looking like a primary action.
 *
 * "Here" is the working target, the checkout every other git verb in the window
 * aims at. With none in this repository there is nothing to move, so the button
 * is genuinely `disabled` — and carries its reason in the accessible NAME,
 * since a disabled control still announces its name and AT reads that over a
 * `title`.
 */
function SwitchHereButton({
  branch,
  worktree,
  rowKey,
  inFlight,
  onSwitch
}: {
  branch: string;
  /** The working target, or null when this repository holds none. */
  worktree: Worktree | null;
  /** Identifies THIS row's switch. The bare branch name is not enough: two
   *  remotes can both carry `feature/x`, and keying on the name lit up
   *  "Switching…" on a row that was not acting. */
  rowKey: string;
  /** The `rowKey` of the switch currently running, or null. */
  inFlight: string | null;
  onSwitch: () => void;
}) {
  const tip = useViewportTooltip();
  const busy = inFlight === rowKey;
  // Only one switch runs at a time — `switchHere` refuses a second outright.
  // Without saying so, every other row stayed enabled and swallowed its click
  // silently: no toast, no spinner, nothing. `aria-disabled` rather than
  // `disabled`, per styles/AGENTS.md, so a keyboard user is not blurred
  // mid-operation; the handler does the refusing.
  const blocked = inFlight !== null && !busy;
  const label =
    worktree === null
      ? `Switch to ${branch} — unavailable, nothing in this repository is the working target`
      : `Switch ${lastSegment(worktree.path)} to ${branch}`;
  return (
    <button
      className="refs-row-action"
      aria-label={label}
      {...hoverTooltip(
        tip,
        worktree === null
          ? "Select a worktree in this repository first"
          : label
      )}
      disabled={worktree === null}
      aria-disabled={busy || blocked}
      onClick={() => {
        if (busy || blocked) return;
        onSwitch();
      }}
    >
      {busy ? "Switching…" : "Switch here"}
      {tip.tooltipNode}
    </button>
  );
}

/**
 * "Showing X of Y" plus the control that extends the page.
 *
 * Silent truncation is the failure mode worth designing against here: a list
 * that stops at 50 of 4,466 with no marker reads as the whole remote.
 */
function RefsPageFooter({
  shown,
  total,
  search,
  noun = "branches",
  note
}: {
  shown: number;
  total: number;
  search: Pick<
    RemoteBranchSearch,
    "error" | "loading" | "hasMore" | "loadMore"
  >;
  noun?: string;
  /** Why some rows matched, when it is not the obvious reason. */
  note?: string | undefined;
}) {
  if (search.error !== null) {
    return <div className="refs-page-footer is-error">{search.error}</div>;
  }
  if (search.loading && shown === 0) {
    return <div className="refs-page-footer">Loading {noun}…</div>;
  }
  if (total === 0) return null;
  return (
    <div className="refs-page-footer">
      <span>
        Showing {shown} of {total}
        {note === undefined ? "" : ` · ${note}`}
      </span>
      {search.hasMore && (
        <button
          className="refs-row-action"
          disabled={search.loading}
          onClick={() => search.loadMore()}
        >
          {search.loading ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}

/**
 * The Gone view's lead: what the state means, and the way out of it.
 *
 * The count is a lead, not a verdict — a merged PR proves a branch finished
 * only when its tip is the PR's head, which the clean-up review checks row by
 * row before it offers anything.
 */
function GoneBanner({
  merged,
  noun,
  onCleanUp
}: {
  merged: number;
  noun: string;
  onCleanUp: (() => void) | undefined;
}) {
  return (
    <div className="refs-gone-banner">
      <div>
        <strong>
          {merged > 0
            ? `${merged} of these ${merged === 1 ? "has a" : "have a"} merged ${noun}.`
            : "Their remote branches were deleted."}
        </strong>
        <small>
          {merged > 0
            ? "Their remote branches were deleted after merging. "
            : ""}
          Clean-up checks each branch and shows its evidence before anything
          is deleted. Nothing on a remote is touched.
        </small>
      </div>
      {onCleanUp !== undefined && (
        <button className="refs-action" onClick={onCleanUp}>
          Clean up finished branches…
        </button>
      )}
    </div>
  );
}

/**
 * A remote branch's `⋮`, the same on the Branches tab and on its remote's
 * card, so the one branch never offers two different sets of verbs.
 */
function RemoteBranchMenu({
  branch,
  watch
}: {
  branch: RemoteBranchSummary;
  watch?: WatchControl | undefined;
}) {
  const target = remoteBranchWatch(branch);
  const watched =
    target !== null && watch !== undefined
      ? watch.isWatched(target.remote, target.branch)
      : false;
  return (
    <RefRowMenu
      label={`Actions for ${branch.qualifiedName}`}
      items={[
        ...(target !== null && watch !== undefined
          ? [
              {
                type: "item" as const,
                label: watched ? WATCH_COPY.menuUnwatch : WATCH_COPY.menuWatch,
                onSelect: () => watch.toggle(target)
              },
              { type: "sep" as const }
            ]
          : []),
        // The short name, as a click on the name copies; the full ref is its
        // own entry (Post-ship 3c).
        {
          type: "item",
          label: "Copy branch name",
          onSelect: () => void copyText(branch.name)
        },
        {
          type: "item",
          label: `Copy ${branch.qualifiedName}`,
          onSelect: () => void copyText(branch.qualifiedName)
        }
      ]}
    />
  );
}

/** One remote's branches, paged rather than listed whole. */
function RemoteBranchList({
  repoId,
  repoName,
  remote,
  query,
  now,
  refs,
  focusedWorktree,
  switching,
  holderOf,
  onSwitch,
  onPick,
  onReveal,
  watch,
  refreshKey = 0,
  fetchingRemote = false,
  onFetchRemote,
  discovered = [],
  discovering = false,
  discoveryError = null,
  discoveryResult = null,
  onCheckRemote,
  fetchingBranch = null,
  onFetchDiscovered
}: {
  repoId: string;
  repoName: string;
  remote: string;
  query: string;
  now: number;
  refs: RepoRefs;
  focusedWorktree: Worktree | null;
  /** The `fullName` of the row whose switch is running, or null. */
  switching: string | null;
  /** The worktree holding a local branch, as the sidebar picks it. */
  holderOf: (branch: LocalBranchSummary) => Worktree | undefined;
  onSwitch: (rowKey: string, branch: string) => void;
  onPick: (branch: RemoteBranchSummary) => void;
  onReveal: (worktreeId: string) => void;
  watch: WatchControl;
  refreshKey?: number;
  fetchingRemote?: boolean;
  onFetchRemote?: () => void;
  discovered?: readonly DiscoveredRemoteBranch[];
  discovering?: boolean;
  discoveryError?: string | null;
  discoveryResult?: RemoteBranchDiscoveryResult | null;
  onCheckRemote?: () => void;
  fetchingBranch?: string | null;
  onFetchDiscovered?: (
    branch: DiscoveredRemoteBranch,
    action: "fetch" | "watch" | "switch" | "worktree"
  ) => void;
}) {
  const search = useRemoteBranchSearch({ repoId, remote, query, refreshKey });
  const tip = useViewportTooltip();
  return (
    <div className="refs-remote-branches">
      {search.rows.map((branch) => {
        const local = localBranchForRemote(refs, branch);
        const checkedOut = (local?.checkedOutWorktreeIds.length ?? 0) > 0;
        const holder = local === undefined ? undefined : holderOf(local);
        const target = remoteBranchWatch(branch);
        return (
          <div
            className="refs-remote-branch"
            key={branch.fullName}
            data-refs-row=""
            tabIndex={-1}
          >
            <span className="refs-pin-slot">
              {target !== null && (
                <WatchToggle
                  watched={watch.isWatched(target.remote, target.branch)}
                  refName={watchedRefName(target)}
                  tip={tip}
                  onToggle={() => watch.toggle(target)}
                />
              )}
            </span>
            <span className="refs-branch-icon">
              <BranchGlyph />
            </span>
            <div>
              <span className="refs-branch-name-line">
                <CopyTarget
                  value={branch.name}
                  label={`Copy branch name ${branch.name}`}
                  hint={`${branch.qualifiedName}\nClick to copy branch name`}
                  className="refs-copyable-name copyable"
                  deferForDoubleClick
                >
                  <strong>{branch.name}</strong>
                </CopyTarget>
                {branch.pr !== undefined && <PrChip pr={branch.pr} />}
                {holder !== undefined && (
                  <WorktreeHolderChip
                    holder={holder}
                    here={holder.id === focusedWorktree?.id}
                    subject={branch.name}
                    repoName={repoName}
                    tip={tip}
                    onReveal={onReveal}
                  />
                )}
              </span>
              {branch.subject !== undefined && <small>{branch.subject}</small>}
            </div>
            <span className="refs-table__muted">
              {branch.lastCommitAt === undefined
                ? "—"
                : shortWhen(branch.lastCommitAt, now)}
            </span>
            {/* The Branches tab's three fixed slots, so each verb holds the same
                place on every row and the age column lines up down the card.
                A branch a worktree already holds is a navigation problem, not a
                checkout one — git refuses the second checkout anyway, so the
                row leads with the worktree instead of a switch that cannot
                succeed, and its secondary slot stays empty: the chip naming
                that worktree is already on the name line. The primary slot is
                what Enter and double-click press (lib/refsRowKeys.ts). */}
            <RefRowActions
              primary={
                checkedOut ? (
                  <ShowWorktreeButton
                    holder={holder}
                    tip={tip}
                    onClick={() => onPick(branch)}
                  />
                ) : (
                  <SwitchHereButton
                    branch={branch.name}
                    worktree={focusedWorktree}
                    rowKey={branch.fullName}
                    inFlight={switching}
                    onSwitch={() => onSwitch(branch.fullName, branch.name)}
                  />
                )
              }
              secondary={
                checkedOut ? undefined : (
                  <button
                    className="refs-row-action refs-row-action--quiet"
                    onClick={() => onPick(branch)}
                  >
                    New worktree
                  </button>
                )
              }
              menu={<RemoteBranchMenu branch={branch} watch={watch} />}
            />
          </div>
        );
      })}
      {discovered.map((branch) => {
        const busyThis = fetchingBranch === branch.qualifiedName;
        const blocked = fetchingBranch !== null && !busyThis;
        return (
          <div
            className="refs-remote-branch refs-remote-branch--unfetched"
            key={`unfetched:${branch.qualifiedName}`}
            data-refs-row=""
            tabIndex={-1}
          >
            <span className="refs-pin-slot">
              <button
                type="button"
                className="refs-watch"
                aria-label={`Fetch and watch ${branch.qualifiedName}`}
                aria-disabled={busyThis || blocked}
                {...hoverTooltip(
                  tip,
                  `Fetch ${branch.qualifiedName} and watch it for future syncs`
                )}
                onClick={() => {
                  if (busyThis || blocked) return;
                  onFetchDiscovered?.(branch, "watch");
                }}
              >
                <EyeGlyph filled={false} size={12} />
              </button>
            </span>
            <span className="refs-branch-icon">
              <BranchGlyph />
            </span>
            <div>
              <span className="refs-branch-name-line">
                <CopyTarget
                  value={branch.name}
                  label={`Copy branch name ${branch.name}`}
                  hint={`${branch.qualifiedName}\nClick to copy branch name`}
                  className="refs-copyable-name copyable"
                  deferForDoubleClick
                >
                  <strong>{branch.name}</strong>
                </CopyTarget>
                <span className="refs-status refs-status--remote">Not fetched</span>
              </span>
              <small>{branch.head.slice(0, 12)}</small>
            </div>
            <span className="refs-table__muted">—</span>
            <RefRowActions
              primary={
                <button
                  type="button"
                  className="refs-row-action"
                  aria-busy={busyThis}
                  aria-disabled={busyThis || blocked}
                  onClick={() => {
                    if (busyThis || blocked) return;
                    onFetchDiscovered?.(branch, "fetch");
                  }}
                >
                  {busyThis ? "Fetching…" : "Fetch"}
                </button>
              }
              secondary={
                <button
                  type="button"
                  className="refs-row-action refs-row-action--quiet"
                  aria-disabled={busyThis || blocked}
                  onClick={() => {
                    if (busyThis || blocked) return;
                    onFetchDiscovered?.(branch, "worktree");
                  }}
                >
                  New worktree
                </button>
              }
              menu={
                <RefRowMenu
                  label={`Actions for ${branch.qualifiedName}`}
                  items={[
                    {
                      type: "item",
                      label: "Fetch and watch branch",
                      disabled: busyThis || blocked,
                      onSelect: () => onFetchDiscovered?.(branch, "watch")
                    },
                    ...(focusedWorktree === null ||
                    refs.branches.some((candidate) => candidate.name === branch.name)
                      ? []
                      : [
                          {
                            type: "item" as const,
                            label: "Fetch and switch here",
                            disabled: busyThis || blocked,
                            onSelect: () => onFetchDiscovered?.(branch, "switch")
                          }
                        ]),
                    { type: "sep" },
                    {
                      type: "item",
                      label: "Copy branch name",
                      onSelect: () => void copyText(branch.name)
                    },
                    {
                      type: "item",
                      label: `Copy ${branch.qualifiedName}`,
                      onSelect: () => void copyText(branch.qualifiedName)
                    }
                  ]}
                />
              }
            />
          </div>
        );
      })}
      {search.total === 0 && !search.loading && discovered.length === 0 && (
        <div className="refs-browser__empty">
          {discoveryError !== null ? (
            <span role="alert">{discoveryError}</span>
          ) : discoveryResult !== null && discoveryResult.total === 0 ? (
            <>
              Checked {remote} · no unfetched branches
              {query.trim() === "" ? "" : ` matching "${query.trim()}"`}.
            </>
          ) : (
            "No fetched branches match this filter."
          )}
          {(onCheckRemote !== undefined || onFetchRemote !== undefined) && (
            <span className="refs-empty-actions">
              {onCheckRemote !== undefined && (
                <button
                  type="button"
                  className="refs-empty-link"
                  aria-busy={discovering}
                  aria-disabled={discovering || fetchingRemote}
                  onClick={() => {
                    if (discovering || fetchingRemote) return;
                    onCheckRemote();
                  }}
                >
                  {discovering ? `Checking ${remote}…` : `Check ${remote}`}
                </button>
              )}
              {onFetchRemote !== undefined && (
                <button
                  type="button"
                  className="refs-empty-link"
                  aria-busy={fetchingRemote}
                  aria-disabled={fetchingRemote || discovering}
                  onClick={() => {
                    if (fetchingRemote || discovering) return;
                    onFetchRemote();
                  }}
                >
                  {fetchingRemote ? `Fetching ${remote}…` : `Fetch ${remote}`}
                </button>
              )}
            </span>
          )}
        </div>
      )}
      {search.total > 0 &&
        (discoveryError !== null ||
          (discoveryResult !== null && discoveryResult.total === 0)) && (
          <div className="refs-discovery-bar">
            <span
              className="refs-discovery-bar__text"
              {...(discoveryError !== null ? { role: "alert" as const } : {})}
            >
              {discoveryError !== null
                ? discoveryError
                : `Checked ${remote} · no unfetched branches${query.trim() === "" ? "" : ` matching "${query.trim()}"`}.`}
            </span>
          </div>
        )}
      <RefsPageFooter
        shown={search.rows.length}
        total={search.total}
        search={search}
      />
      {tip.tooltipNode}
    </div>
  );
}

/**
 * The Watched tab: PwrGit's own list of remote branches it keeps fetched,
 * including ones nothing here has checked out. Each row says where the branch
 * lands locally (a worktree, a local branch, or nowhere) and offers the same
 * verbs the Branches tab does for that state.
 */
function WatchedTable({
  rows,
  total,
  loaded,
  error,
  refs,
  remoteNames,
  repoName,
  focusedWorktree,
  switching,
  holderOf,
  watch,
  onSwitch,
  onReveal,
  onCreateWorktree,
  onBrowse
}: {
  /** The rows the filter leaves. */
  rows: WatchedBranch[];
  /** Every watched branch, filter or not. */
  total: number;
  loaded: boolean;
  error: string | null;
  refs: RepoRefs;
  remoteNames: readonly string[];
  repoName: string;
  focusedWorktree: Worktree | null;
  switching: string | null;
  holderOf: (branch: LocalBranchSummary) => Worktree | undefined;
  watch: WatchControl;
  onSwitch: (rowKey: string, branch: string) => void;
  onReveal: (worktreeId: string) => void;
  onCreateWorktree: (name: string, fromRemote: boolean, ref?: string) => void;
  onBrowse: () => void;
}) {
  const tip = useViewportTooltip();
  const lookup = useMemo(() => indexWatchedLocals(refs.branches, remoteNames), [refs.branches, remoteNames]);
  if (error !== null && total === 0) {
    return (
      <div className="refs-page-footer is-error" role="alert">
        {WATCH_COPY.loadFailed}: {error}
      </div>
    );
  }
  if (!loaded) {
    return <div className="refs-page-footer">Loading watched branches…</div>;
  }
  if (total === 0) {
    return (
      <div className="refs-browser__empty refs-watch-empty">
        <strong>{WATCH_COPY.emptyTitle}</strong>
        <span>{WATCH_COPY.emptyLead}</span>
        <span>{WATCH_COPY.emptyBody}</span>
        <button className="refs-action" onClick={onBrowse}>
          {WATCH_COPY.emptyAction}
        </button>
      </div>
    );
  }
  return (
    <div className="refs-table refs-watched-table">
      <div className="refs-table__header refs-watched-table__row">
        <span>Remote branch</span>
        <span>Here</span>
        <span>Remote</span>
        <span />
      </div>
      {rows.map((watched) => {
        const refName = watchedRefName(watched);
        const rowKey = `watched:${refName}`;
        const { local, clash } = lookup(watched);
        const heldIds = local?.checkedOutWorktreeIds ?? [];
        const holder = local === undefined ? undefined : holderOf(local);
        const holderId = holder?.id ?? heldIds[0];
        // A name-only switch could land on a different remote's branch.
        const defaultRef = `refs/remotes/${watched.remote}/${watched.branch}`;
        const fullRef = watched.trackingRef === undefined ? defaultRef : watched.trackingRef;
        const canSwitch = !clash && (local !== undefined ||
          (fullRef === defaultRef && remoteNames.length === 1 && remoteNames[0] === watched.remote));
        return (
          <div
            className="refs-table__row refs-watched-table__row"
            key={rowKey}
            data-refs-row=""
            tabIndex={-1}
          >
            <div className="refs-table__identity">
              <span className="refs-pin-slot">
                <WatchToggle
                  watched
                  refName={refName}
                  tip={tip}
                  onToggle={() => watch.toggle(watched)}
                />
              </span>
              <span className="refs-branch-icon">
                <BranchGlyph />
              </span>
              <div>
                <span className="refs-branch-name-line">
                  <CopyTarget
                    value={watched.branch}
                    label={`Copy branch name ${watched.branch}`}
                    hint={`${refName}\nClick to copy branch name`}
                    className="refs-copyable-name copyable"
                    deferForDoubleClick
                  >
                    <strong>{watched.branch}</strong>
                  </CopyTarget>
                </span>
                <small>{refName}</small>
              </div>
            </div>
            <span className="refs-watched-here">
              {holder !== undefined ? (
                <WorktreeHolderChip
                  holder={holder}
                  here={holder.id === focusedWorktree?.id}
                  subject={local?.name ?? watched.branch}
                  repoName={repoName}
                  alwaysNameFolder
                  tip={tip}
                  onReveal={onReveal}
                />
              ) : (
                <span className="refs-table__muted">
                  {local !== undefined
                    ? WATCH_COPY.localNoWorktree(
                        local.name === watched.branch ? null : local.name
                      )
                    : WATCH_COPY.notCheckedOut}
                </span>
              )}
            </span>
            <span className="refs-table__muted">{watched.remote}</span>
            <RefRowActions
              primary={
                holderId !== undefined ? (
                  <ShowWorktreeButton
                    holder={holder}
                    tip={tip}
                    onClick={() => onReveal(holderId)}
                  />
                ) : !canSwitch ? undefined : (
                  <SwitchHereButton
                    branch={local?.name ?? watched.branch}
                    worktree={focusedWorktree}
                    rowKey={rowKey}
                    inFlight={switching}
                    onSwitch={() =>
                      onSwitch(rowKey, local?.name ?? watched.branch)
                    }
                  />
                )
              }
              secondary={
                holderId !== undefined || clash || (!local && !fullRef) ? undefined : (
                  <button
                    className="refs-row-action refs-row-action--quiet"
                    onClick={() =>
                      local !== undefined
                        ? onCreateWorktree(local.name, false)
                        : onCreateWorktree(watched.branch, true, fullRef!)
                    }
                  >
                    New worktree
                  </button>
                )
              }
              menu={
                <RefRowMenu
                  label={`Actions for ${refName}`}
                  items={[
                    {
                      type: "item",
                      label: WATCH_COPY.menuUnwatch,
                      onSelect: () => watch.toggle(watched)
                    },
                    { type: "sep" },
                    {
                      type: "item",
                      label: "Copy branch name",
                      onSelect: () => void copyText(watched.branch)
                    },
                    {
                      type: "item",
                      label: `Copy ${refName}`,
                      onSelect: () => void copyText(refName)
                    }
                  ]}
                />
              }
            />
          </div>
        );
      })}
      {rows.length === 0 && (
        <div className="refs-browser__empty">{WATCH_COPY.noMatches}</div>
      )}
      <div className="refs-page-footer">
        <span>{WATCH_COPY.footer(rows.length, total)}</span>
      </div>
      {tip.tooltipNode}
    </div>
  );
}

export function RepoRefsModal({
  repo,
  refs,
  focusedWorktree,
  now,
  initialTab,
  initialStatus = "all",
  initialWorktreeStatus = "all",
  initialTagFilter = "all",
  onCleanUpBranches,
  onPruneWorktrees,
  onFork,
  onRemoveWorktree,
  onRefresh,
  onLocateTag,
  onRevealWorktree,
  onCreateWorktree,
  onClose
}: {
  repo: Repo;
  refs: RepoRefs;
  /** The working target, but only when it belongs to THIS repo — the checkout
   *  "Switch here" moves. Null leaves every switch control disabled with its
   *  reason in the label, rather than silently absent. */
  focusedWorktree: Worktree | null;
  now: number;
  initialTab: RefsTab;
  /** Which local branches the Branches tab starts on — the sidebar header's
   *  counts open it already filtered. */
  initialStatus?: BranchStatusFilter;
  /** Which worktrees the Worktrees tab starts on — the sidebar's Finished row
   *  opens it on Finished. */
  initialWorktreeStatus?: WorktreeStatusFilter;
  /** Which tags the Tags tab starts on — the sidebar's "N tags differ" opens
   *  it on Differ. */
  initialTagFilter?: TagStatusFilter;
  /** Where the Worktrees tab's Finished view sends its one verb. */
  onPruneWorktrees?: (() => void) | undefined;
  /** Fork the repository, from the Worktrees tab's row menu. */
  onFork?: (() => void) | undefined;
  /** The sidebar row's Remove worktree, for the Worktrees tab's rows. */
  onRemoveWorktree?: ((worktreeId: string) => void) | undefined;
  /** Where the Gone view's "Clean up finished branches…" goes. Absent, the
   *  banner still explains the state but offers nothing to press. */
  onCleanUpBranches?: (() => void) | undefined;
  onRefresh: () => void | Promise<void>;
  onLocateTag?: ((repoId: string, tag: TagSummary) => void) | undefined;
  onRevealWorktree: (worktreeId: string) => void;
  /** The PR rides along from the Pull requests tab, as it does from the
   *  sidebar's +, so `NewWorktreeModal` names it. */
  onCreateWorktree: CreateWorktreeFromRef;
  onClose: () => void;
}) {
  const stackNavigation = useStackNavigation();
  const { snapshot: stackSnapshot } = useStackSnapshot(stackNavigation ? repo.id : undefined, repo.profileId);
  const trackedStacks = stackSnapshot?.readOnly === false && !stackSnapshot.busy
    ? stackSnapshot.stacks.filter(stack => !stack.closed && stack.source === "tracked") : [];
  const tip = useViewportTooltip();
  const [tab, setTab] = useState<RefsTab>(initialTab);
  const [status, setStatus] = useState<BranchStatusFilter>(initialStatus);
  const [worktreeStatus, setWorktreeStatus] =
    useState<WorktreeStatusFilter>(initialWorktreeStatus);
  const [query, setQuery] = useState("");
  const [pushOpen, setPushOpen] = useState(false);
  const [createTagOpen, setCreateTagOpen] = useState(false);
  const [remoteTag, setRemoteTag] = useState<TagSummary | null>(null);
  const [tagEpoch, setTagEpoch] = useState(0);
  const [remoteEpoch, setRemoteEpoch] = useState(0);
  const [fetchingRemote, setFetchingRemote] = useState<string | null>(null);
  const [fetchingBranch, setFetchingBranch] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<{
    scope: string;
    query: string;
    loading: boolean;
    error: string | null;
    result: RemoteBranchDiscoveryResult | null;
  }>({
    scope: "*",
    query: "",
    loading: false,
    error: null,
    result: null
  });
  const [tagFilter, setTagFilter] = useState<TagStatusFilter>(initialTagFilter);
  const [tagChecking, setTagChecking] = useState(false);
  const [detailsTag, setDetailsTag] = useState<string | null>(null);
  const [adoptingTag, setAdoptingTag] = useState<string | null>(null);
  const [remoteEditor, setRemoteEditor] = useState<RemoteSummary | "new" | null>(
    null
  );
  const [parentDialogOpen, setParentDialogOpen] = useState(false);
  const [addingParent, setAddingParent] = useState(false);
  const addingParentRef = useRef(false);
  const [togglingSyncRemote, setTogglingSyncRemote] = useState<string | null>(null);
  const forgeHosts = useForgeHostMap();
  const parentOffer = forkParentOffer(repo.identity, refs.remotes, forgeHosts);
  // What each remote is, from the fork the forge confirmed — not its name.
  const { remoteRoles, forkKnown } = useMemo(() => {
    const rows = routedRemotes(
      repo.identity,
      refs.remotes,
      forgeHosts,
      remoteForgeIdentitiesOf(refs.remotes, forgeHosts)
    );
    return {
      remoteRoles: new Map(rows.map((row) => [row.name, row])),
      forkKnown: rows.some((row) => row.role === "fork")
    };
  }, [repo.identity, refs.remotes, forgeHosts]);
  const toggleForkSync = async (remoteName: string, enabled: boolean): Promise<void> => {
    if (togglingSyncRemote !== null) return;
    setTogglingSyncRemote(remoteName);
    try {
      const result = await dispatch("remote:setForkSyncRemote", {
        repoId: repo.id,
        remote: remoteName,
        enabled
      });
      if (!result.ok) {
        showErrorToast({
          title: "Could not update fork sync remote",
          message: result.error.message,
          subject: { repoId: repo.id }
        });
        return;
      }
      await onRefresh();
    } finally {
      setTogglingSyncRemote(null);
    }
  };
  /** A mirror follows origin's default branch: PwrGit fast-forwards it when
   *  origin's moves, through fork sync's own push (design turn 2). Declared,
   *  never inferred; main refuses origin itself and an alias of it. */
  const toggleMirror = async (remoteName: string, mirror: boolean): Promise<void> => {
    if (togglingSyncRemote !== null) return;
    setTogglingSyncRemote(remoteName);
    try {
      const result = await dispatch("remote:setMirror", {
        repoId: repo.id,
        remote: remoteName,
        mirror
      });
      if (!result.ok) {
        showErrorToast({
          title: `Couldn't make ${remoteName} a mirror`,
          message: result.error.message,
          subject: { repoId: repo.id }
        });
        return;
      }
      await onRefresh();
    } finally {
      setTogglingSyncRemote(null);
    }
  };
  /** The remote whose Tags setting is being written. */
  const [pickingTags, setPickingTags] = useState<string | null>(null);
  const pickRemoteTags = async (remoteName: string, mode: RemoteTagMode): Promise<void> => {
    if (pickingTags !== null) return;
    setPickingTags(remoteName);
    try {
      const result = await dispatch("remote:setTagVisibility", { repoId: repo.id, remote: remoteName, mode });
      if (!result.ok) {
        showErrorToast({
          title: `Couldn't change the tags setting for ${remoteName}`,
          message: result.error.message.split("\n")[0],
          detail: result.error.message,
          subject: { repoId: repo.id }
        });
        return;
      }
      await onRefresh();
    } finally {
      setPickingTags(null);
    }
  };
  const remoteNames = useMemo(
    () => refs.remotes.map((remote) => remote.name),
    [refs.remotes]
  );
  const [renaming, setRenaming] = useState<LocalBranchSummary | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deletingTag, setDeletingTag] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  // Locals arrive whole on `repo:refs` and are bounded in practice, so they
  // still filter here. Remote branches are not: they page in from main.
  // A branch also answers to its change request's number and title.
  const localMatches = useMemo<BrowserBranch[]>(() => {
    const matched = refs.branches.filter(
      (branch) =>
        branchMatchesStatus(branch, status) &&
        (q === "" ||
          localBranchText(branch).toLowerCase().includes(q) ||
          (branch.pr !== undefined && changeRequestMatch(branch.pr, q) !== null))
    );
    return matched.map((branch) => ({ kind: "local" as const, branch }));
  }, [q, refs.branches, status]);
  const statusCounts = useMemo(
    () => branchStatusCounts(refs.branches),
    [refs.branches]
  );
  // Every status but All is a tracking state, and a remote-tracking branch has
  // none — so a filtered view is local branches only, and says so by count.
  const statusFiltered = status !== "all";
  const localNames = useMemo(
    () => new Set(refs.branches.map((branch) => branch.name)),
    [refs.branches]
  );
  // With a query typed, every tab reports its own match count, so these run
  // for the tab counts even while another tab is showing.
  const counting = q !== "";
  const remoteSearch = useRemoteBranchSearch({
    repoId: repo.id,
    query,
    // The Remotes tab is not here: it renders its own per-remote list, and its
    // count is the remote count until a query makes `counting` true.
    enabled: tab === "branches" || counting,
    refreshKey: remoteEpoch
  });
  useEffect(() => {
    return subscribe("repo:changed", (event) => {
      if (
        event.profileId === repo.profileId &&
        (event.repoIds === undefined || event.repoIds.includes(repo.id))
      ) {
        setRemoteEpoch((value) => value + 1);
      }
    });
  }, [repo.id, repo.profileId]);
  useEffect(() => {
    discoverSeqRef.current += 1;
    setDiscovery((current) =>
      current.result === null && current.error === null && !current.loading
        ? current
        : { scope: "*", query, loading: false, error: null, result: null }
    );
  }, [repo.id, tab, query]);
  const tagSearch = useTagStatus({
    repoId: repo.id,
    query,
    filter: tagFilter,
    enabled: tab === "tags" || counting,
    refreshKey: tagEpoch
  });
  useEffect(() => {
    if (tab !== "tags" && !counting) return;
    return subscribe("tag:changed", (event) => {
      if (!event.previewOnly && event.profileId === repo.profileId && event.repoId === repo.id) {
        setTagEpoch((value) => value + 1);
      }
    });
  }, [counting, repo.id, repo.profileId, tab]);
  // Read once per open: it answers the Watched tab and every row's eye.
  const watchedBranches = useWatchedBranches({
    repoId: repo.id,
    profileId: repo.profileId
  });
  const watch: WatchControl = {
    isWatched: watchedBranches.isWatched,
    toggle: (target) =>
      void watchedBranches.setWatched(
        target,
        !watchedBranches.isWatched(target.remote, target.branch)
      )
  };
  const watchedRows = useMemo(
    () => watchedBranches.rows.filter((row) => watchedMatches(row, query)),
    [query, watchedBranches.rows]
  );
  const allWorktrees = useMemo(() => browserWorktrees(repo), [repo]);
  const worktreeCounts = useMemo(
    () => worktreeStatusCounts(allWorktrees, now),
    [allWorktrees, now]
  );
  const worktreeMatches = useMemo(
    () => filterWorktrees(allWorktrees, worktreeStatus, query, now),
    [allWorktrees, worktreeStatus, query, now]
  );
  const changeRequests = useChangeRequestList(repo.id);
  const forge = changeRequests.list?.forge ?? null;
  const words =
    forge === null ? null : changeRequestWords(changeRequests.list, forge);
  const lookup = useChangeRequestLookup({
    repoId: repo.id,
    query,
    list: changeRequests.list,
    enabled: forge !== null
  });
  const changeRequestMatches = useMemo(
    () =>
      changeRequests.list === null
        ? []
        : filterChangeRequests(changeRequests.list.entries, query),
    [changeRequests.list, query]
  );
  // A tab whose forge went away (origin re-pointed) has nothing to show.
  const shownTab: RefsTab =
    tab === "changeRequests" && forge === null ? "branches" : tab;
  // A remote branch that shadows a local one is still one branch to the user,
  // so it is dropped — per page, since that is the scope we have.
  const remoteMatches = useMemo<BrowserBranch[]>(
    () =>
      statusFiltered
        ? []
        : remoteSearch.rows
            .filter((branch) => !localNames.has(branch.name))
            .map((branch) => ({ kind: "remote" as const, branch })),
    [localNames, remoteSearch.rows, statusFiltered]
  );
  // Locals list above remotes, except that the branch whose change request
  // the query names by number leads — `106` is asking for #106's branch, not
  // for `issue-10604`, wherever each of them lives.
  const branches = useMemo(() => {
    const all = [...localMatches, ...remoteMatches];
    const number = changeRequestNumberQuery(q);
    if (number === null) return all;
    const named = (item: BrowserBranch): number =>
      item.branch.pr?.number === number ? 0 : 1;
    return all.sort((a, b) => named(a) - named(b));
  }, [localMatches, q, remoteMatches]);
  const branchTabCount =
    refs.branches.length +
    refs.remotes.reduce((total, remote) => total + remote.branchCount, 0);
  const lookupHit =
    lookup.state === "done" && lookup.entry !== null ? 1 : 0;
  const tabCounts: Record<RefsTab, number> = counting
    ? {
        // The footer's total, not the rows fetched so far — the two sit one
        // above the other, and a tab reading 47 over "Showing 47 of 140" is
        // the same search disagreeing with itself.
        worktrees: worktreeMatches.length,
        branches:
          localMatches.length + (statusFiltered ? 0 : remoteSearch.total),
        tags: tagSearch.total,
        remotes: remoteSearch.total,
        watched: watchedRows.length,
        changeRequests: changeRequestMatches.length + lookupHit
      }
    : {
        worktrees: worktreeMatches.length,
        branches: statusFiltered ? localMatches.length : branchTabCount,
        tags: refs.tagCount,
        remotes: refs.remotes.length,
        watched: watchedBranches.rows.length,
        changeRequests: changeRequests.list?.entries.length ?? 0
      };
  // Under a query the counts are hit counts: a tab with hits takes the
  // accent and an empty one dims, so nobody has to guess where to look.
  // Nothing is claimed while a count is still loading.
  const tabCountLoading: Record<RefsTab, boolean> = {
    worktrees: false,
    branches: !statusFiltered && remoteSearch.loading,
    tags: tagSearch.loading,
    remotes: remoteSearch.loading,
    watched: !watchedBranches.loaded,
    changeRequests: changeRequests.list === null || lookup.state === "loading"
  };
  const tabClass = (value: RefsTab): string =>
    [
      shownTab === value ? "is-active" : "",
      counting && !tabCountLoading[value]
        ? tabCounts[value] > 0
          ? "has-hits"
          : "is-empty"
        : ""
    ]
      .filter(Boolean)
      .join(" ");
  const branchesMatchedViaPr =
    counting &&
    branches.some((item) =>
      matchedViaChangeRequest(
        item.kind === "local"
          ? localBranchText(item.branch)
          : `${item.branch.qualifiedName} ${item.branch.subject ?? ""}`,
        item.branch.pr,
        query
      )
    );

  /**
   * Move the working target onto `branchName`, through the one helper every
   * branch surface shares — so the dirty confirm, and the recovery when another
   * worktree grabbed the branch after this snapshot was read, behave here
   * exactly as they do in the sidebar and the lineage graph.
   *
   * The dialog stays open on success. The reader came here to browse branches
   * and frequently has more to do; the row's own state (and the refreshed
   * snapshot behind it) is what confirms the switch landed. Revealing a
   * worktree is a navigation, so that one closes.
   */
  const switchHere = async (
    rowKey: string,
    branchName: string,
    trackingRef?: string
  ): Promise<void> => {
    if (switching !== null || focusedWorktree === null) return;
    setSwitching(rowKey);
    const outcome = await switchWorktreeToBranch({
      repoId: repo.id,
      worktreeId: focusedWorktree.id,
      worktreeLabel: lastSegment(focusedWorktree.path),
      fromBranch: focusedWorktree.branch,
      branch: branchName,
      ...(trackingRef === undefined ? {} : { trackingRef }),
      onRevealWorktree
    });
    setSwitching(null);
    if (outcome === "revealed") {
      onClose();
      return;
    }
    if (outcome === "switched") await onRefresh();
  };

  /** The worktree holding a branch, picked as the sidebar picks it: another
   *  checkout before the working target, since that is the one to go to. */
  const holderIdOf = (branch: LocalBranchSummary): string | null =>
    holderWorktreeId(branch, focusedWorktree?.id ?? null);
  const worktreesById = useMemo(
    () => new Map(repo.worktrees.map((worktree) => [worktree.id, worktree])),
    [repo.worktrees]
  );
  const holderOf = (branch: LocalBranchSummary): Worktree | undefined => {
    const id = holderIdOf(branch);
    return id === null ? undefined : worktreesById.get(id);
  };
  /** Going to a worktree is a navigation, so the browser closes. */
  const reveal = (worktreeId: string): void => {
    onRevealWorktree(worktreeId);
    onClose();
  };

  const createRemoteWorktree = (branch: RemoteBranchSummary): void => {
    const local = localBranchForRemote(refs, branch);
    const checkedOutId = local === undefined ? null : holderIdOf(local);
    if (checkedOutId !== null) onRevealWorktree(checkedOutId);
    else if (local !== undefined) onCreateWorktree(local.name, false);
    else onCreateWorktree(branch.name, true, branch.fullName);
    onClose();
  };

  const tagsChanged = (): void => {
    setTagEpoch((value) => value + 1);
    onRefresh();
  };

  // Opening the tab re-lists the published remote only when PwrGit's view of
  // it is stale; main applies the same rule and skips a --no-tags remote.
  // Once per publisher per open, so a failing remote is not asked per page.
  const tagSource = tagSearch.source;
  const autoCheckedFor = useRef<string | null>(null);
  const discoverSeqRef = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (tab !== "tags" || tagSource === null || tagSource.primary === null) return;
    if (autoCheckedFor.current === tagSource.primary) return;
    autoCheckedFor.current = tagSource.primary;
    if (!tagSource.stale || tagSource.tagOpt === "no-tags") return;
    setTagChecking(true);
    void dispatch("tag:refreshRemote", { repoId: repo.id, mode: "auto" }).then((result) => {
      if (!mounted.current) return;
      setTagChecking(false);
      // A failed or timed-out check changed nothing but the source's error:
      // re-read so the strip says so and offers Retry.
      if (result.ok && (result.value.checked || result.value.source.error !== tagSource.error)) {
        setTagEpoch((value) => value + 1);
      }
    });
  }, [repo.id, tab, tagSource]);

  const refreshTagSource = async (): Promise<void> => {
    const primary = tagSource?.primary ?? null;
    if (primary === null || tagChecking) return;
    setTagChecking(true);
    const result = await dispatch("tag:refreshRemote", { repoId: repo.id, mode: "explicit" });
    if (!mounted.current) return;
    setTagChecking(false);
    setTagEpoch((value) => value + 1);
    if (!result.ok && result.error.code !== "canceled") {
      showErrorToast({
        title: `Couldn't check ${primary}'s tags`,
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject: { repoId: repo.id, remote: { name: primary } }
      });
    }
  };

  /** Remotes whose "stop fetching its tags" offer was answered here. */
  const [hiddenOfferDone, setHiddenOfferDone] = useState<ReadonlySet<string>>(() => readHiddenTagOffers(repo.id));
  const [stoppingTags, setStoppingTags] = useState<string | null>(null);
  /** The offer's yes: the remote's Tags setting becomes Don't fetch. */
  const stopFetchingTags = async (remote: string): Promise<void> => {
    if (stoppingTags !== null) return;
    setStoppingTags(remote);
    const result = await dispatch("remote:setTagVisibility", { repoId: repo.id, remote, mode: "skip" });
    setStoppingTags(null);
    if (!result.ok) {
      showErrorToast({
        title: `Couldn't stop fetching ${remote}'s tags`,
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject: { repoId: repo.id }
      });
      return;
    }
    setTagEpoch((value) => value + 1);
  };
  const dismissHiddenOffer = (remote: string): void => {
    setHiddenOfferDone(writeHiddenTagOffer(repo.id, remote));
  };

  const choosePublisher = async (remote: string): Promise<void> => {
    const result = await dispatch("tag:setPrimaryRemote", { repoId: repo.id, remote });
    if (!result.ok) {
      showErrorToast({
        title: "Couldn't change the published remote",
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject: { repoId: repo.id }
      });
      return;
    }
    setTagFilter("all");
    setTagEpoch((value) => value + 1);
  };

  /** Take the published value (a differing tag) or download it (published only). */
  const adoptTag = async (row: TagStatusRow): Promise<void> => {
    const published = row.published;
    if (published === null || adoptingTag !== null) return;
    const outcome = await takePublishedTag({
      repoId: repo.id,
      name: row.name,
      local: row.local,
      published,
      onConfirmed: () => setAdoptingTag(row.name)
    });
    if (outcome === "cancelled" || !mounted.current) return;
    setAdoptingTag(null);
    tagsChanged();
  };

  const keepLocalTag = async (row: TagStatusRow, keep: boolean): Promise<void> => {
    if (row.local === null || row.published === null) return;
    const result = await dispatch("tag:keepLocal", {
      repoId: repo.id,
      name: row.name,
      remote: row.published.remote,
      localObjectId: row.local.objectId,
      remoteObjectId: row.published.objectId,
      keep
    });
    if (!result.ok) {
      showErrorToast({
        title: "Couldn't record the choice",
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject: { repoId: repo.id }
      });
      return;
    }
    setTagEpoch((value) => value + 1);
    onRefresh();
  };

  const deleteLocalTag = async (tag: TagSummary): Promise<void> => {
    if (deletingTag !== null) return;
    const confirmed = await confirmDialog({
      title: `Delete local tag ${tag.name}?`,
      message: `This deletes only local ${tag.fullName} at ${tag.objectId.slice(0, 12)}. Tags on remotes are unchanged.`,
      confirmLabel: "Delete local tag",
      danger: true
    });
    if (!confirmed) return;
    setDeletingTag(tag.name);
    const result = await dispatch("tag:deleteLocal", {
      repoId: repo.id,
      name: tag.name,
      expectedObjectId: tag.objectId
    });
    setDeletingTag(null);
    if (!result.ok) {
      showErrorToast({
        title: "Delete tag failed",
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject: { repoId: repo.id }
      });
      return;
    }
    tagsChanged();
  };

  const fetchRepoRemotes = async (remote?: string): Promise<void> => {
    if (fetchingRemote !== null) return;
    setFetchingRemote(remote ?? "*");
    const fetchUrl =
      remote === undefined
        ? undefined
        : refs.remotes.find((entry) => entry.name === remote)?.fetchUrl;
    const subject = {
      repoId: repo.id,
      ...(remote === undefined
        ? {}
        : {
            remote: {
              name: remote,
              ...(fetchUrl === undefined ? {} : { url: fetchUrl })
            }
          })
    };
    const result = await dispatch("remote:fetchRepo", {
      repoId: repo.id,
      ...(remote === undefined ? {} : { remote })
    });
    if (!mounted.current) return;
    setFetchingRemote(null);
    if (!result.ok) {
      showErrorToast({
        title: "Fetch failed",
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject
      });
      return;
    }
    discoverSeqRef.current += 1;
    setDiscovery({ scope: "*", query, loading: false, error: null, result: null });
    setRemoteEpoch((value) => value + 1);
    await onRefresh();
    if (!mounted.current) return;
    showInfoToast({
      title: remote === undefined ? "Fetched all remotes" : `Fetched ${remote}`,
      message: "Remote-tracking branches are up to date.",
      subject
    });
  };

  const checkRemotes = async (remote?: string): Promise<void> => {
    if (discovery.loading) return;
    const seq = ++discoverSeqRef.current;
    const scope = remote ?? "*";
    const activeQuery = query;
    setDiscovery({
      scope,
      query: activeQuery,
      loading: true,
      error: null,
      result: null
    });
    const result = await dispatch("remote:discoverBranches", {
      repoId: repo.id,
      ...(remote === undefined ? {} : { remote }),
      ...(activeQuery.trim() === "" ? {} : { query: activeQuery.trim() }),
      force: true
    });
    if (!mounted.current || discoverSeqRef.current !== seq) return;
    if (!result.ok) {
      setDiscovery({
        scope,
        query: activeQuery,
        loading: false,
        error: result.error.message.split("\n")[0] ?? "Could not check remotes",
        result: null
      });
      return;
    }
    setDiscovery({
      scope,
      query: activeQuery,
      loading: false,
      error:
        result.value.failures.length > 0 && result.value.rows.length === 0
          ? result.value.failures[0]!.message
          : null,
      result: result.value
    });
  };

  const fetchDiscoveredBranch = async (
    branch: DiscoveredRemoteBranch,
    action: "fetch" | "watch" | "switch" | "worktree"
  ): Promise<void> => {
    if (fetchingBranch !== null) return;
    setFetchingBranch(branch.qualifiedName);
    const result = await dispatch("remote:fetchBranch", {
      repoId: repo.id,
      remote: branch.remote,
      branch: branch.name,
      ...(action === "watch" ? { watch: true } : {})
    });
    if (!mounted.current) return;
    setFetchingBranch(null);
    if (!result.ok) {
      showErrorToast({
        title: `Couldn't fetch ${branch.qualifiedName}`,
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject: { repoId: repo.id, remote: { name: branch.remote } }
      });
      return;
    }
    setDiscovery((current) => {
      if (current.result === null) return current;
      const rows = current.result.rows.filter(
        (entry) => entry.qualifiedName !== branch.qualifiedName
      );
      return {
        ...current,
        result: {
          ...current.result,
          rows,
          total: Math.max(0, current.result.total - 1),
          unfetchedTotal: Math.max(0, current.result.unfetchedTotal - 1)
        }
      };
    });
    setRemoteEpoch((value) => value + 1);
    await onRefresh();
    if (!mounted.current) return;
    if (action === "switch") {
      await switchHere(
        result.value.trackingRef,
        branch.name,
        result.value.trackingRef
      );
      return;
    }
    if (action === "worktree") {
      onCreateWorktree(branch.name, true, result.value.trackingRef);
      onClose();
      return;
    }
    showInfoToast({
      title:
        action === "watch"
          ? `Fetched and watching ${branch.qualifiedName}`
          : `Fetched ${branch.qualifiedName}`,
      message:
        action === "watch"
          ? "This branch will stay updated on future syncs."
          : "Only this branch was fetched.",
      subject: { repoId: repo.id, remote: { name: branch.remote } }
    });
  };

  const removeRemote = async (remote: RemoteSummary): Promise<void> => {
    const confirmed = await confirmDialog({
      title: `Remove remote ${remote.name}?`,
      message:
        "This removes the remote configuration and its fetched remote-tracking branches. The remote repository itself is not deleted.",
      confirmLabel: "Remove remote",
      danger: true
    });
    if (!confirmed) return;
    const result = await dispatch("remote:remove", {
      repoId: repo.id,
      remote: remote.name
    });
    if (!result.ok) {
      showErrorToast({
        title: "Remove remote failed",
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        // Still there — the removal is what failed — so it can be gone to.
        subject: {
          repoId: repo.id,
          remote: { name: remote.name, url: remote.fetchUrl }
        }
      });
      return;
    }
    onRefresh();
  };

  const addForkParent = async (choice: {
    name: string;
    renameExistingTo?: string;
  }): Promise<boolean> => {
    if (addingParentRef.current) return false;
    addingParentRef.current = true;
    setAddingParent(true);
    try {
      const added = await dispatch("remote:addForkParent", {
        repoId: repo.id,
        ...choice
      });
      if (!added.ok) {
        showErrorToast({
          title: "Add fork parent failed",
          message: added.error.message,
          subject: { repoId: repo.id }
        });
        await onRefresh();
        return false;
      }
      const fetched = await dispatch("remote:fetchRepo", {
        origin: "add-fork-parent",
        repoId: repo.id,
        remote: added.value.name
      });
      setRemoteEpoch((value) => value + 1);
      await onRefresh();
      if (!fetched.ok) {
        showErrorToast({
          title: "Fork parent added; fetch failed",
          message: fetched.error.message,
          subject: {
            repoId: repo.id,
            remote: {
              name: added.value.name,
              url: repo.identity?.parent?.url ?? ""
            }
          }
        });
      }
      return true;
    } finally {
      addingParentRef.current = false;
      setAddingParent(false);
    }
  };

  const reportDeleteFailure = async (message: string): Promise<void> => {
    showErrorToast({
      title: "Delete branch failed",
      message: message.split("\n")[0] ?? message,
      detail: message,
      subject: { repoId: repo.id }
    });
    // Occupancy and expected-tip failures mean the browser snapshot is stale.
    // Refresh on every failure: it is cheap for locals and avoids special-case
    // drift between the action labels and main's live Git view.
    await onRefresh();
  };

  const deleteBranch = async (branch: LocalBranchSummary): Promise<void> => {
    if (deleting !== null) return;
    const confirmed = await confirmDialog({
      title: `Delete local branch ${branch.name}?`,
      message:
        "Git will delete this local branch only if its commits are merged into its upstream (or the current history when it has no upstream). No remote branch is changed." +
        // The ref listing prunes pins on branches Git no longer has, so the
        // sidebar row goes too; say so before it happens (Post-ship 3c).
        (isPinned(branch) ? "\n\nIt's also removed from Pinned in the sidebar." : ""),
      confirmLabel: "Delete branch",
      danger: true
    });
    if (!confirmed) return;

    setDeleting(branch.name);
    const result = await dispatch("branch:delete", {
      repoId: repo.id,
      branch: branch.name,
      expectedHead: branch.head
    });
    setDeleting(null);
    if (result.ok) {
      showInfoToast({
        title: "Branch deleted",
        message: `${branch.name} was deleted locally. No remote branch was changed.`,
        subject: { repoId: repo.id }
      });
      await onRefresh();
      return;
    }
    if (result.error.code !== "unmerged") {
      await reportDeleteFailure(result.error.message);
      return;
    }

    const forced = await confirmDialog({
      title: `Force delete ${branch.name}?`,
      message:
        "Git cannot confirm that this branch's commits are merged. Force deletion can make commits unique to this local branch difficult to recover.\n\nOnly the local branch is deleted. No remote branch is changed.",
      confirmLabel: "Force delete branch",
      danger: true
    });
    if (!forced) return;

    setDeleting(branch.name);
    const forcedResult = await dispatch("branch:delete", {
      repoId: repo.id,
      branch: branch.name,
      expectedHead: branch.head,
      force: true
    });
    setDeleting(null);
    if (!forcedResult.ok) {
      await reportDeleteFailure(forcedResult.error.message);
      return;
    }
    showInfoToast({
      title: "Branch force-deleted",
      message: `${branch.name} was deleted locally. No remote branch was changed.`,
      subject: { repoId: repo.id }
    });
    await onRefresh();
  };

  // A pin shows at once and settles when the refreshed snapshot arrives; the
  // override is dropped then, so a pin changed elsewhere is not shadowed.
  const [pinOverride, setPinOverride] = useState<Record<string, boolean>>({});
  const isPinned = (branch: LocalBranchSummary): boolean =>
    pinOverride[branch.name] ?? branch.pinned === true;
  const toggleBranchPin = async (branch: LocalBranchSummary): Promise<void> => {
    const next = !isPinned(branch);
    setPinOverride((current) => ({ ...current, [branch.name]: next }));
    const result = await dispatch("branch:setPin", {
      repoId: repo.id,
      branch: branch.name,
      pinned: next
    });
    if (!result.ok) {
      showErrorToast({
        title: next ? "Pin failed" : "Unpin failed",
        message: result.error.message,
        subject: { repoId: repo.id }
      });
    } else {
      await onRefresh();
    }
    setPinOverride((current) => {
      const { [branch.name]: _settled, ...rest } = current;
      return rest;
    });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (renaming !== null) setRenaming(null);
      else if (detailsTag !== null) setDetailsTag(null);
      else if (remoteTag !== null) setRemoteTag(null);
      else if (createTagOpen) setCreateTagOpen(false);
      else if (remoteEditor !== null) setRemoteEditor(null);
      else if (parentDialogOpen) setParentDialogOpen(false);
      else if (pushOpen) setPushOpen(false);
      else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createTagOpen, detailsTag, onClose, parentDialogOpen, pushOpen, remoteEditor, remoteTag, renaming]);

  // Escape stays with the handler above, which closes a nested dialog's state
  // before the browser itself. The trap is what makes this a modal: without
  // it, Tab walked off the last row into the sidebar behind the backdrop. The
  // nested dialogs render inside, and their own traps win while they hold
  // focus.
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useModalLayer(dialogRef);
  useFocusTrap({ open: true, containerRef: dialogRef, initialFocusRef: searchRef });

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="refs-browser"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={`${repo.name} branches, tags, and remotes`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="refs-browser__head">
          <div>
            <div className="refs-browser__eyebrow">Repository refs</div>
            <div className="refs-browser__title">{repo.name}</div>
          </div>
          <span
            className="refs-browser__path"
            {...hoverTooltip(tip, repo.path)}
          >
            {repo.path}
          </span>
          <button className="refs-icon-btn" aria-label="Close" onClick={onClose}>
            <CloseGlyph />
          </button>
        </div>
        <div className="refs-browser__toolbar">
          <div className="refs-tabs">
            {/* First, as the sidebar lists them: the disclosure's Finished
                and View all land here. */}
            <button
              className={tabClass("worktrees")}
              onClick={() => setTab("worktrees")}
            >
              Worktrees <span>{tabCounts.worktrees}</span>
            </button>
            <button
              className={tabClass("branches")}
              onClick={() => setTab("branches")}
            >
              Branches <span>{tabCounts.branches}</span>
            </button>
            <button
              className={tabClass("tags")}
              onClick={() => setTab("tags")}
            >
              Tags <span>{tabCounts.tags}</span>
            </button>
            <button
              className={tabClass("remotes")}
              onClick={() => setTab("remotes")}
            >
              Remotes <span>{tabCounts.remotes}</span>
            </button>
            <button
              className={tabClass("watched")}
              onClick={() => setTab("watched")}
            >
              {WATCH_COPY.tab} <span>{tabCounts.watched}</span>
            </button>
            {/* The forge's own noun, and no tab at all where origin has no
                forge: there is no list to show. */}
            {forge !== null && (
              <button
                className={tabClass("changeRequests")}
                onClick={() => setTab("changeRequests")}
              >
                {words?.plural}{" "}
                <span>{tabCounts.changeRequests}</span>
              </button>
            )}
          </div>
          <label className="refs-search">
            <SearchGlyph size={13} />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown") return;
                if (focusFirstRefsRow(bodyRef.current)) event.preventDefault();
              }}
              placeholder={
                shownTab === "changeRequests" && forge !== null
                  ? "Filter by number, title, branch, author…"
                  : shownTab === "worktrees"
                    ? "Filter by branch, folder, PR…"
                    : shownTab === "watched"
                      ? WATCH_COPY.searchPlaceholder
                      : `Filter ${shownTab}…`
              }
            />
          </label>
          {shownTab === "branches" && refs.remotes.length > 0 && (
            <button
              type="button"
              className="refs-row-action refs-row-action--quiet refs-row-action--icon"
              aria-label="Fetch all remotes"
              aria-busy={fetchingRemote === "*"}
              aria-disabled={fetchingRemote !== null}
              {...hoverTooltip(
                tip,
                "Fetch all remotes and prune deleted branches"
              )}
              onClick={() => {
                if (fetchingRemote !== null) return;
                void fetchRepoRemotes();
              }}
            >
              <RefreshGlyph size={12} />
              <span>{fetchingRemote === "*" ? "Fetching…" : "Fetch remotes"}</span>
            </button>
          )}
          {shownTab !== "tags" &&
            shownTab !== "worktrees" &&
            shownTab !== "watched" && (
            <button className="refs-action" onClick={() => setPushOpen(true)}>
              Push to remotes…
            </button>
          )}
          {shownTab === "tags" && (
            <button className="refs-action" onClick={() => setCreateTagOpen(true)}>
              Create tag…
            </button>
          )}
          {shownTab === "remotes" && (
            <button className="refs-action" onClick={() => setRemoteEditor("new")}>
              Add remote…
            </button>
          )}
        </div>

        {shownTab === "branches" && (
          <div
            className="refs-status-bar"
            role="group"
            aria-label="Filter local branches by status"
          >
            <span className="refs-status-bar__label" aria-hidden="true">
              Status
            </span>
            {BRANCH_STATUS_FILTERS.map((filter) => (
              <button
                key={filter.value}
                className={`refs-status-chip${status === filter.value ? " is-active" : ""}`}
                aria-pressed={status === filter.value}
                onClick={() => setStatus(filter.value)}
              >
                {filter.label} <span>{statusCounts[filter.value]}</span>
              </button>
            ))}
          </div>
        )}
        {shownTab === "worktrees" && (
          <div
            className="refs-status-bar"
            role="group"
            aria-label="Filter worktrees by status"
          >
            <span className="refs-status-bar__label" aria-hidden="true">
              Status
            </span>
            {WORKTREE_STATUS_FILTERS.map((filter) => (
              <button
                key={filter.value}
                className={`refs-status-chip${worktreeStatus === filter.value ? " is-active" : ""}`}
                aria-pressed={worktreeStatus === filter.value}
                onClick={() => setWorktreeStatus(filter.value)}
              >
                {filter.label} <span>{worktreeCounts[filter.value]}</span>
              </button>
            ))}
          </div>
        )}
        {shownTab === "branches" && status === "gone" && statusCounts.gone > 0 && (
          <GoneBanner
            merged={goneWithMergedPr(refs.branches)}
            noun={words?.noun ?? "pull request"}
            onCleanUp={onCleanUpBranches}
          />
        )}

        {shownTab === "watched" && watchedBranches.rows.length > 0 && (
          <div className="refs-gone-banner refs-watch-banner">
            <div>
              <strong>{WATCH_COPY.bannerTitle}</strong>
              <small>{WATCH_COPY.bannerBody}</small>
            </div>
          </div>
        )}

        <div
          className="refs-browser__body"
          ref={bodyRef}
          onKeyDown={(event) => {
            if (bodyRef.current === null) return;
            handleRefsRowKey(event, bodyRef.current, () =>
              searchRef.current?.focus()
            );
          }}
          onDoubleClick={(event) => {
            if (bodyRef.current === null) return;
            handleRefsRowDoubleClick(event, bodyRef.current);
          }}
        >
          {shownTab === "branches" && (
            <div className="refs-table">
              <div className="refs-table__header">
                <span>Branch</span>
                <span>Upstream</span>
                <span>Status</span>
                <span>Last commit</span>
                <span />
              </div>
              {branches.map((item) => {
                if (item.kind === "remote") {
                  const branch = item.branch;
                  return (
                    <div
                      className="refs-table__row"
                      key={branch.fullName}
                      data-refs-row=""
                      tabIndex={-1}
                    >
                      <BranchIdentity
                        name={branch.name}
                        hint={`${branch.qualifiedName}\nClick to copy branch name`}
                        subject={branch.subject}
                        pr={branch.pr}
                        matchedText={`${branch.qualifiedName} ${branch.subject ?? ""}`}
                        query={query}
                        watch={(() => {
                          const target = remoteBranchWatch(branch);
                          return target === null
                            ? undefined
                            : {
                                watched: watch.isWatched(target.remote, target.branch),
                                refName: watchedRefName(target),
                                onToggle: () => watch.toggle(target)
                              };
                        })()}
                      />
                      <CopyTarget
                        value={branch.qualifiedName}
                        label={`Copy remote branch ${branch.qualifiedName}`}
                        hint={`${branch.qualifiedName}\nClick to copy remote branch`}
                        className="refs-table__muted refs-copyable-upstream copyable"
                        deferForDoubleClick
                      >
                        <span className="refs-copyable-upstream__text">
                          {upstreamShorthand(branch.qualifiedName, branch.name, remoteNames)}
                        </span>
                      </CopyTarget>
                      <span className="refs-status refs-status--remote">Remote</span>
                      <span className="refs-table__muted">
                        {branch.lastCommitAt === undefined
                          ? "—"
                          : shortWhen(branch.lastCommitAt, now)}
                      </span>
                      <RefRowActions
                        primary={
                          <SwitchHereButton
                            branch={branch.name}
                            worktree={focusedWorktree}
                            rowKey={branch.fullName}
                            inFlight={switching}
                            onSwitch={() =>
                              void switchHere(branch.fullName, branch.name)
                            }
                          />
                        }
                        secondary={
                          <button
                            className="refs-row-action refs-row-action--quiet"
                            onClick={() => createRemoteWorktree(branch)}
                          >
                            New worktree
                          </button>
                        }
                        menu={<RemoteBranchMenu branch={branch} watch={watch} />}
                      />
                    </div>
                  );
                }
                const branch = item.branch;
                const stack = trackedStacks.find(candidate => candidate.layers.some(layer => layer.branch === branch.name));
                const holderId = holderIdOf(branch);
                const checkedOut = holderId !== null;
                const holder =
                  holderId === null ? undefined : worktreesById.get(holderId);
                const upstreamTarget = localBranchWatch(branch, remoteNames);
                const upstreamWatched =
                  upstreamTarget !== null &&
                  watch.isWatched(upstreamTarget.remote, upstreamTarget.branch);
                return (
                  <div
                    className={`refs-table__row${isPinned(branch) ? " is-pinned" : ""}`}
                    key={branch.fullName}
                    data-refs-row=""
                    tabIndex={-1}
                  >
                    <BranchIdentity
                      name={branch.name}
                      hint={`${branch.name}\nClick to copy branch name`}
                      subject={branch.subject}
                      pr={branch.pr}
                      matchedText={localBranchText(branch)}
                      query={query}
                      pin={{
                        pinned: isPinned(branch),
                        onToggle: () => void toggleBranchPin(branch)
                      }}
                    />
                    {branch.upstream === undefined ? (
                      <span className="refs-table__muted">—</span>
                    ) : (
                      <CopyTarget
                        value={branch.upstream}
                        label={`Copy upstream branch ${branch.upstream}${
                          upstreamWatched ? ", watched" : ""
                        }`}
                        hint={`${branch.upstream}${
                          upstreamWatched
                            ? `\n${WATCH_COPY.upstreamMarker(branch.upstream)}`
                            : ""
                        }\nClick to copy upstream branch`}
                        className="refs-table__muted refs-copyable-upstream copyable"
                        deferForDoubleClick
                      >
                        {/* Its own box: the cell is inline-flex, and a bare
                            text node there could not draw an ellipsis. */}
                        <span className="refs-copyable-upstream__text">
                          {upstreamShorthand(branch.upstream, branch.name, remoteNames)}
                        </span>
                        {upstreamWatched && (
                          <span className="refs-upstream-watch" aria-hidden="true">
                            <EyeGlyph filled size={10} />
                          </span>
                        )}
                      </CopyTarget>
                    )}
                    <span className={`refs-status refs-status--${branch.tracking}`}>
                      {trackingLabel(branch)}
                    </span>
                    <span className="refs-table__muted">
                      {branch.lastCommitAt === undefined
                        ? "—"
                        : shortWhen(branch.lastCommitAt, now)}
                    </span>
                    <RefRowActions
                      primary={
                        holderId !== null ? (
                          <ShowWorktreeButton
                            holder={holder}
                            tip={tip}
                            onClick={() => reveal(holderId)}
                          />
                        ) : (
                          <SwitchHereButton
                            branch={branch.name}
                            worktree={focusedWorktree}
                            rowKey={branch.fullName}
                            inFlight={switching}
                            onSwitch={() =>
                              void switchHere(branch.fullName, branch.name)
                            }
                          />
                        )
                      }
                      // Where the sidebar row draws its chip — in place of +,
                      // which a held branch cannot offer — and it says which
                      // worktree "Show worktree" goes to.
                      secondary={
                        checkedOut ? (
                          holder !== undefined && (
                            <WorktreeHolderChip
                              holder={holder}
                              here={holder.id === focusedWorktree?.id}
                              subject={branch.name}
                              repoName={repo.name}
                              alwaysNameFolder
                              tip={tip}
                              onReveal={reveal}
                            />
                          )
                        ) : (
                          <button
                            className="refs-row-action refs-row-action--quiet"
                            onClick={() => {
                              onCreateWorktree(branch.name, false);
                              onClose();
                            }}
                          >
                            New worktree
                          </button>
                        )
                      }
                      menu={
                        <RefRowMenu
                          label={`Actions for ${branch.name}`}
                          items={[
                            // A checked-out branch's pin lands on the worktree
                            // holding it (RepoIndexer), so the entry is named
                            // for what it pins (Post-ship 3c).
                            {
                              type: "item",
                              label: `${isPinned(branch) ? "Unpin" : "Pin"} ${
                                checkedOut ? "worktree" : "branch"
                              }`,
                              ...(checkedOut && !isPinned(branch)
                                ? {
                                    hint: "This branch is checked out, so its worktree is what gets pinned."
                                  }
                                : {}),
                              onSelect: () => void toggleBranchPin(branch)
                            },
                            // What a local branch watches is its upstream, so
                            // the entry names it; a branch without one has
                            // nothing to watch and offers nothing.
                            ...(upstreamTarget !== null
                              ? [
                                  {
                                    type: "item" as const,
                                    label: upstreamWatched
                                      ? WATCH_COPY.unwatchLabel(watchedRefName(upstreamTarget))
                                      : WATCH_COPY.watchLabel(watchedRefName(upstreamTarget)),
                                    hint: WATCH_COPY.localMenuHint,
                                    onSelect: () => watch.toggle(upstreamTarget)
                                  }
                                ]
                              : []),
                            {
                              type: "item",
                              label: "Copy branch name",
                              onSelect: () => void copyText(branch.name)
                            },
                            ...(stack && stackNavigation ? stackBranchActions(branch.name).map(([label, action]) => ({
                              type: "item" as const, label,
                              onSelect: () => {
                                onClose();
                                stackNavigation.select({ repoId: repo.id, stack, action });
                              },
                            })) : []),
                            { type: "sep" },
                            {
                              type: "item",
                              label: "Rename…",
                              disabled: checkedOut,
                              ...(checkedOut
                                ? { hint: RENAME_DELETE_HOLD }
                                : {}),
                              onSelect: () => setRenaming(branch)
                            },
                            {
                              type: "item",
                              label:
                                deleting === branch.name ? "Deleting…" : "Delete…",
                              danger: true,
                              disabled: checkedOut || deleting !== null,
                              ...(checkedOut
                                ? { hint: RENAME_DELETE_HOLD }
                                : {}),
                              onSelect: () => void deleteBranch(branch)
                            }
                          ]}
                        />
                      }
                    />
                  </div>
                );
              })}
              {!statusFiltered &&
                discovery.scope === "*" &&
                (discovery.result?.rows ?? []).map((branch) => {
                  const busyThis = fetchingBranch === branch.qualifiedName;
                  const blocked = fetchingBranch !== null && !busyThis;
                  return (
                    <div
                      className="refs-table__row refs-table__row--unfetched"
                      key={`unfetched:${branch.qualifiedName}`}
                      data-refs-row=""
                      tabIndex={-1}
                    >
                      <div className="refs-table__identity">
                        <span className="refs-pin-slot">
                          <button
                            type="button"
                            className="refs-watch"
                            aria-label={`Fetch and watch ${branch.qualifiedName}`}
                            aria-disabled={busyThis || blocked}
                            {...hoverTooltip(
                              tip,
                              `Fetch ${branch.qualifiedName} and watch it for future syncs`
                            )}
                            onClick={() => {
                              if (busyThis || blocked) return;
                              void fetchDiscoveredBranch(branch, "watch");
                            }}
                          >
                            <EyeGlyph filled={false} size={12} />
                          </button>
                        </span>
                        <span className="refs-branch-icon">
                          <BranchGlyph />
                        </span>
                        <div>
                          <span className="refs-branch-name-line">
                            <CopyTarget
                              value={branch.name}
                              label={`Copy branch name ${branch.name}`}
                              hint={`${branch.qualifiedName}\nClick to copy branch name`}
                              className="refs-copyable-name copyable"
                              deferForDoubleClick
                            >
                              <strong>{branch.name}</strong>
                            </CopyTarget>
                          </span>
                          <small>{branch.head.slice(0, 12)}</small>
                        </div>
                      </div>
                      <CopyTarget
                        value={branch.qualifiedName}
                        label={`Copy remote branch ${branch.qualifiedName}`}
                        hint={`${branch.qualifiedName}\nClick to copy remote branch`}
                        className="refs-table__muted refs-copyable-upstream copyable"
                        deferForDoubleClick
                      >
                        <span className="refs-copyable-upstream__text">
                          {upstreamShorthand(branch.qualifiedName, branch.name, remoteNames)}
                        </span>
                      </CopyTarget>
                      <span className="refs-status refs-status--remote">Not fetched</span>
                      <span className="refs-table__muted">—</span>
                      <RefRowActions
                        primary={
                          <button
                            type="button"
                            className="refs-row-action"
                            aria-busy={busyThis}
                            aria-disabled={busyThis || blocked}
                            onClick={() => {
                              if (busyThis || blocked) return;
                              void fetchDiscoveredBranch(branch, "fetch");
                            }}
                          >
                            {busyThis ? "Fetching…" : "Fetch"}
                          </button>
                        }
                        secondary={
                          <button
                            type="button"
                            className="refs-row-action refs-row-action--quiet"
                            aria-disabled={busyThis || blocked}
                            onClick={() => {
                              if (busyThis || blocked) return;
                              void fetchDiscoveredBranch(branch, "worktree");
                            }}
                          >
                            New worktree
                          </button>
                        }
                        menu={
                          <RefRowMenu
                            label={`Actions for ${branch.qualifiedName}`}
                            items={[
                              {
                                type: "item",
                                label: "Fetch and watch branch",
                                disabled: busyThis || blocked,
                                onSelect: () => void fetchDiscoveredBranch(branch, "watch")
                              },
                              ...(focusedWorktree === null ||
                              refs.branches.some((candidate) => candidate.name === branch.name)
                                ? []
                                : [
                                    {
                                      type: "item" as const,
                                      label: "Fetch and switch here",
                                      disabled: busyThis || blocked,
                                      onSelect: () => void fetchDiscoveredBranch(branch, "switch")
                                    }
                                  ]),
                              { type: "sep" },
                              {
                                type: "item",
                                label: "Copy branch name",
                                onSelect: () => void copyText(branch.name)
                              },
                              {
                                type: "item",
                                label: `Copy ${branch.qualifiedName}`,
                                onSelect: () => void copyText(branch.qualifiedName)
                              }
                            ]}
                          />
                        }
                      />
                    </div>
                  );
                })}
              {branches.length === 0 && statusFiltered && q === "" && (
                <div className="refs-browser__empty">
                  {EMPTY_STATUS[status as Exclude<BranchStatusFilter, "all">]}
                </div>
              )}
              {branches.length === 0 &&
                !(statusFiltered && q === "") &&
                (statusFiltered || !remoteSearch.loading) &&
                (statusFiltered ||
                  discovery.scope !== "*" ||
                  (discovery.result?.rows.length ?? 0) === 0) && (
                <div className="refs-browser__empty">
                  No matching branches.
                  {/* A fork's PR, or one never fetched, has no branch here to
                      match — but the other tab can reach it. */}
                  {forge !== null && tabCounts.changeRequests > 0 && (
                    <>
                      {" "}
                      <button
                        className="refs-empty-link"
                        onClick={() => setTab("changeRequests")}
                      >
                        Show it in {words?.plural} →
                      </button>
                    </>
                  )}
                </div>
              )}
              {/* Count fetched rows, not rendered ones: a remote branch that
                  shadows a local one is still represented on screen — by the
                  local row it was folded into. Counting rendered rows instead
                  would leave the footer permanently short of its total with no
                  "Load more" to close the gap. */}
              {/* A status filter lists local branches only, all of them, so
                  there is no remote page to extend. */}
              {!statusFiltered && (
                <RefsPageFooter
                  shown={localMatches.length + remoteSearch.rows.length}
                  total={localMatches.length + remoteSearch.total}
                  search={remoteSearch}
                  note={
                    branchesMatchedViaPr && forge !== null
                      ? viaPrNote(forge, query)
                      : undefined
                  }
                />
              )}
              {!statusFiltered && refs.remotes.length > 0 && (
                <div className="refs-discovery-bar">
                  <span className="refs-discovery-bar__text">
                    {discovery.loading && discovery.scope === "*"
                      ? "Checking remotes for unfetched branches…"
                      : discovery.error !== null && discovery.scope === "*"
                        ? discovery.error
                        : discovery.result !== null && discovery.scope === "*"
                          ? discovery.result.total === 0
                            ? `Checked ${discovery.result.remotesChecked.join(", ") || "remotes"} · no unfetched branches${q === "" ? "" : ` matching "${query.trim()}"`}.`
                            : `Found ${discovery.result.total} unfetched ${discovery.result.total === 1 ? "branch" : "branches"} on ${discovery.result.remotesChecked.join(", ")}${discovery.result.rows.length < discovery.result.total ? ` (showing ${discovery.result.rows.length})` : ""}.`
                          : "Newly pushed remote branches are not fetched automatically."}
                  </span>
                  <button
                    type="button"
                    className="refs-row-action refs-row-action--quiet"
                    aria-busy={discovery.loading && discovery.scope === "*"}
                    aria-disabled={discovery.loading || fetchingRemote !== null}
                    onClick={() => {
                      if (discovery.loading || fetchingRemote !== null) return;
                      void checkRemotes();
                    }}
                  >
                    {discovery.loading && discovery.scope === "*"
                      ? "Checking remotes…"
                      : "Check remotes"}
                  </button>
                </div>
              )}
            </div>
          )}

          {shownTab === "watched" && (
            <WatchedTable
              rows={watchedRows}
              total={watchedBranches.rows.length}
              loaded={watchedBranches.loaded}
              error={watchedBranches.error}
              refs={refs}
              remoteNames={remoteNames}
              repoName={repo.name}
              focusedWorktree={focusedWorktree}
              switching={switching}
              holderOf={holderOf}
              watch={watch}
              onSwitch={(rowKey, name) => void switchHere(rowKey, name)}
              onReveal={reveal}
              onCreateWorktree={(name, fromRemote, ref) => {
                if (fromRemote) onCreateWorktree(name, true, ref);
                else onCreateWorktree(name, false);
                onClose();
              }}
              onBrowse={() => setTab("branches")}
            />
          )}

          {shownTab === "worktrees" && (
            <RepoWorktreeTable
              worktrees={worktreeMatches}
              status={worktreeStatus}
              query={query}
              now={now}
              onRevealWorktree={onRevealWorktree}
              onPruneWorktrees={onPruneWorktrees}
              onRemoveWorktree={onRemoveWorktree}
              forkLabel={forkMenuLabel(repo)}
              onFork={onFork}
              onClose={onClose}
            />
          )}

          {shownTab === "changeRequests" &&
            forge !== null &&
            changeRequests.list !== null && (
              <ChangeRequestTable
                repoId={repo.id}
                repoName={repo.name}
                worktrees={repo.worktrees}
                forge={forge}
                list={changeRequests.list}
                matches={changeRequestMatches}
                error={changeRequests.error}
                query={query}
                lookup={lookup}
                now={now}
                focusedWorktree={focusedWorktree}
                switching={switching}
                onSwitch={switchHere}
                onRevealWorktree={onRevealWorktree}
                onCreateWorktree={onCreateWorktree}
                onClose={onClose}
              />
            )}

          {shownTab === "tags" && (
            <div className="refs-table refs-tag-table">
              {tagSearch.source !== null && (
                <TagSourceStrip
                  source={tagSearch.source}
                  checking={tagChecking}
                  now={now}
                  onRefresh={() => void refreshTagSource()}
                  onChoose={(remote) => void choosePublisher(remote)}
                />
              )}
              {tagSearch.source?.primary != null &&
                tagSearch.source.checkedAt !== null &&
                tagSearch.counts !== null && (
                  <TagStatusFilters
                    counts={tagSearch.counts}
                    primary={tagSearch.source.primary}
                    filter={tagFilter}
                    hiddenRemotes={(tagSearch.source.hidden ?? []).map((entry) => entry.remote)}
                    onFilter={setTagFilter}
                  />
                )}
              {(tagSearch.source?.hidden ?? [])
                .filter((entry) => entry.mode === "hide" && !hiddenOfferDone.has(entry.remote))
                .slice(0, 1)
                .map((entry) => (
                  <TagHiddenOffer
                    key={entry.remote}
                    remote={entry.remote}
                    movedOn={entry.auto}
                    busy={stoppingTags === entry.remote}
                    onStop={() => void stopFetchingTags(entry.remote)}
                    onDismiss={() => dismissHiddenOffer(entry.remote)}
                  />
                ))}
              {/* Object and Target were separate columns, and for a
                  lightweight tag they are the same object with the same type —
                  the overwhelming majority of rows repeated one id twice and
                  spent a quarter of the table doing it. One "points at" column
                  carries the peeled commit, which is what the tag marks; the
                  intermediate tag object an annotated tag adds appears only on
                  the rows that actually have one. A tag that differs from the
                  published remote spends a second line on that remote's
                  value, and only then. */}
              <div className="refs-table__header refs-tag-table__row">
                <span>Tag</span>
                <span>Points at</span>
                <span>Annotation</span>
                <span>Actions</span>
              </div>
              {tagSearch.rows.map((row) => (
                <TagStatusTableRow
                  key={row.name}
                  row={row}
                  now={now}
                  tip={tip}
                  canLocate={onLocateTag !== undefined}
                  hasRemotes={refs.remotes.length > 0}
                  adopting={adoptingTag}
                  deleting={deletingTag}
                  onLocate={(tag) => {
                    onLocateTag?.(repo.id, tag);
                    onClose();
                  }}
                  onRemote={setRemoteTag}
                  onAdopt={(target) => void adoptTag(target)}
                  onKeep={(target, keep) => void keepLocalTag(target, keep)}
                  onDetails={setDetailsTag}
                  onDelete={(tag) => void deleteLocalTag(tag)}
                />
              ))}
              {/* "No matching" is only true when something was filtered out.
                  A repo with no tags at all is the common case here, and it
                  wants the answer plus the way forward, not a filter report. */}
              {tagSearch.rows.length === 0 && !tagSearch.loading && (
                <div className="refs-browser__empty">
                  {tagFilter === "hidden" && q === ""
                    ? "No tags are hidden. A remote's Tags setting is on the Remotes tab."
                    : tagFilter === "differs" && q === ""
                    ? `Every local tag matches ${tagSearch.source?.primary ?? "the published remote"}, or was kept on purpose.`
                    : tagFilter === "remoteOnly" && q === ""
                      ? `${tagSearch.source?.primary ?? "The published remote"} has no tags missing here.`
                      : tagFilter === "localOnly" && q === ""
                        ? `Every local tag is also on ${tagSearch.source?.primary ?? "the published remote"}.`
                        : q === ""
                          ? "No local tags yet. Create one here, or right-click a commit in the graph."
                          : "No tags match this filter."}
                </div>
              )}
              <RefsPageFooter
                shown={tagSearch.rows.length}
                total={tagSearch.total}
                search={tagSearch}
                noun="tags"
              />
            </div>
          )}

          {shownTab === "remotes" && (
            <div className="refs-remotes">
              <ForkRemoteStatus repo={repo} refs={refs} focusedWorktree={focusedWorktree} onRefresh={onRefresh} />
              {parentOffer !== null && (
                <section className="refs-remote-card refs-fork-parent-offer">
                  <div>
                    <strong>Fork parent: {parentOffer.parent}</strong>
                    <p>
                      This fork has no remote for its parent. Add one to check
                      its commits now and on future fetches.
                    </p>
                  </div>
                  <button
                    aria-disabled={addingParent}
                    aria-busy={addingParent}
                    onClick={() => {
                      if (addingParent) return;
                      if (parentOffer.upstreamOccupied) setParentDialogOpen(true);
                      else void addForkParent({ name: "upstream" });
                    }}
                  >
                    {addingParent
                      ? "Adding…"
                      : parentOffer.upstreamOccupied
                        ? "Set up parent remote…"
                        : "Add upstream"}
                  </button>
                </section>
              )}
              {refs.remotes.map((remote) => (
                <section className="refs-remote-card" key={remote.name}>
                  <div className="refs-remote-card__head">
                    <div>
                      <strong>{remote.name}</strong>
                      <RemoteRoleTag role={remoteRoles.get(remote.name)} name={remote.name}
                        forkKnown={forkKnown} />
                      {remote.mirror === true && (
                        <span className="refs-remote-card__mirror">mirror</span>
                      )}
                    </div>
                    <div className="refs-remote-card__actions">
                      <span>{remote.branchCount} branches</span>
                      <button
                        type="button"
                        aria-label={`Fetch ${remote.name}`}
                        aria-busy={fetchingRemote === remote.name}
                        aria-disabled={fetchingRemote !== null}
                        {...hoverTooltip(
                          tip,
                          `Fetch ${remote.name} and prune deleted branches`
                        )}
                        onClick={() => {
                          if (fetchingRemote !== null) return;
                          void fetchRepoRemotes(remote.name);
                        }}
                      >
                        {fetchingRemote === remote.name ? "Fetching…" : "Fetch"}
                      </button>
                      <button onClick={() => setRemoteEditor(remote)}>Edit</button>
                      <button
                        className="is-danger"
                        onClick={() => void removeRemote(remote)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  <div className="refs-remote-card__urls">
                    <span>Fetch</span>
                    <code>{remote.fetchUrl}</code>
                    <span>Push</span>
                    <code>{remote.pushUrl}</code>
                    <span>Default</span>
                    <code>{remote.defaultBranch ?? "Unknown"}</code>
                  </div>
                  <RemoteTagsSetting
                    remote={remote}
                    publisher={refs.tagPublisher}
                    busy={pickingTags === remote.name}
                    onPick={(mode) => void pickRemoteTags(remote.name, mode)}
                  />
                  {remote.forkSyncEligible === true && (
                    <label className="refs-remote-card__sync">
                      <input
                        type="checkbox"
                        checked={remote.forkSyncEnabled !== false}
                        disabled={togglingSyncRemote === remote.name}
                        onChange={() =>
                          void toggleForkSync(
                            remote.name,
                            remote.forkSyncEnabled === false
                          )
                        }
                      />
                      <span>
                        <strong>Keep updated on fork sync</strong>
                        <span>
                          Sync in the Pull menu also fast-forwards{" "}
                          <code>{remote.name}</code> to the original&apos;s new commits.
                        </span>
                      </span>
                    </label>
                  )}
                  {/* A mirror is a copy elsewhere that you push to: never origin,
                      a fork (fork sync's ground) or the original, and never a
                      remote the forge says you can't push to. One already set
                      always shows, so it can be turned off. */}
                  {(remote.mirror === true ||
                    (remote.name !== "origin" &&
                      remote.forkSyncEligible !== true &&
                      remote.viewerCanPush !== false &&
                      (remoteRoles.get(remote.name)?.role ?? "other") === "other")) && (
                    <label className="refs-remote-card__sync">
                      <input
                        type="checkbox"
                        checked={remote.mirror === true}
                        disabled={togglingSyncRemote === remote.name}
                        onChange={() => void toggleMirror(remote.name, remote.mirror !== true)}
                      />
                      <span>
                        <strong>Mirror origin to {remote.name}</strong>
                        <span>
                          Sync in the Pull menu also pushes origin&apos;s default branch to{" "}
                          <code>{remote.name}</code>. Fast-forward only: a mirror with
                          commits origin lacks is left alone.
                        </span>
                      </span>
                    </label>
                  )}
                  <RemoteBranchList
                    repoId={repo.id}
                    repoName={repo.name}
                    remote={remote.name}
                    query={query}
                    now={now}
                    refs={refs}
                    focusedWorktree={focusedWorktree}
                    switching={switching}
                    holderOf={holderOf}
                    onSwitch={(rowKey, branch) => void switchHere(rowKey, branch)}
                    onPick={createRemoteWorktree}
                    onReveal={reveal}
                    watch={watch}
                    refreshKey={remoteEpoch}
                    fetchingRemote={fetchingRemote === remote.name || fetchingRemote === "*"}
                    onFetchRemote={() => void fetchRepoRemotes(remote.name)}
                    discovered={
                      discovery.scope === remote.name
                        ? (discovery.result?.rows ?? [])
                        : []
                    }
                    discovering={discovery.loading && discovery.scope === remote.name}
                    discoveryError={discovery.scope === remote.name ? discovery.error : null}
                    discoveryResult={discovery.scope === remote.name ? discovery.result : null}
                    onCheckRemote={() => void checkRemotes(remote.name)}
                    fetchingBranch={fetchingBranch}
                    onFetchDiscovered={(branch, action) =>
                      void fetchDiscoveredBranch(branch, action)
                    }
                  />
                </section>
              ))}
              {refs.remotes.length === 0 && (
                <div className="refs-browser__empty">No remotes configured.</div>
              )}
            </div>
          )}
        </div>

        {pushOpen && (
          <PushRefsDialog
            repo={repo}
            refs={refs}
            onCompleted={onRefresh}
            onClose={() => setPushOpen(false)}
          />
        )}
        {remoteEditor !== null && (
          <RemoteEditorDialog
            repo={repo}
            {...(remoteEditor === "new" ? {} : { remote: remoteEditor })}
            onSaved={onRefresh}
            onClose={() => setRemoteEditor(null)}
          />
        )}
        {parentDialogOpen && parentOffer !== null && (
          <ForkParentRemoteDialog
            parent={parentOffer.parent}
            suggestedName={parentOffer.suggestedName}
            remotes={refs.remotes}
            onAdd={addForkParent}
            onClose={() => setParentDialogOpen(false)}
          />
        )}
        {renaming !== null && (
          <BranchRenameDialog
            repoId={repo.id}
            branch={renaming}
            existingBranches={refs.branches.map((branch) => branch.name)}
            onRenamed={onRefresh}
            onClose={() => setRenaming(null)}
          />
        )}
        {createTagOpen && (
          <CreateTagDialog
            repoId={repo.id}
            repoName={repo.name}
            onCreated={tagsChanged}
            onClose={() => setCreateTagOpen(false)}
          />
        )}
        {detailsTag !== null && (
          <TagDetailsDialog
            repo={repo}
            name={detailsTag}
            now={now}
            onClose={() => setDetailsTag(null)}
          />
        )}
        {remoteTag !== null && (
          <TagRemoteDialog
            repo={repo}
            tag={remoteTag}
            remotes={refs.remotes}
            // Nothing to refresh: pushing or deleting a remote tag leaves
            // every local ref, and so every row of this table, untouched.
            onCompleted={() => undefined}
            onClose={() => setRemoteTag(null)}
          />
        )}
      </div>
      {tip.tooltipNode}
    </div>
  );
}

/**
 * A remote card's role. Once the forge has named the fork and its parent,
 * those two say so by repository — and a remote merely called `upstream`
 * stops claiming to be the original. Without that answer the names are all
 * there is, and the old reading stands.
 */
function RemoteRoleTag({ role, name, forkKnown }: {
  role: RoutedRemote | undefined;
  name: string;
  /** The forge confirmed `origin` is a fork, so roles come from it. */
  forkKnown: boolean;
}) {
  if (role?.role === "fork" || role?.role === "original") {
    const label =
      role.role === "original"
        ? "The original"
        : role.canPush === false
          ? "Fork"
          : "Your fork";
    return <>
      <span className="refs-remote-role">{label}</span>
      {role.nameWithOwner !== null && <span className="refs-remote-slug">{role.nameWithOwner}</span>}
    </>;
  }
  return <span className="refs-remote-role">
    {name === "origin" ? "Default" : name === "upstream" && !forkKnown ? "Upstream" : "Remote"}
  </span>;
}
