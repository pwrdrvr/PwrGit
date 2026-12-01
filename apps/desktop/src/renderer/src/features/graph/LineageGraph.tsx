import type { StackLaneColors } from "../stacks/stack-navigation";
import { LocateGlyph } from "../../lib/LocateGlyph";
import {
  memo,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { flushSync } from "react-dom";
import {
  commitAuthorInterest,
  commitAuthorPersonKey,
  err,
  mergeCommitAuthorPeople,
  type Commit,
  type CommitAuthorPerson,
  type CommitStats,
  type LaneGraph,
  type LaneBranchInfo,
  type MovedTag,
  type PrSummary,
  type RepositoryStack,
  type StackPosition,
  type RebaseOperation
} from "@pwrgit/shared";
import { announce } from "../../lib/announce";
import { prefersReducedMotion } from "../../lib/reducedMotion";
import { useDismissable } from "../../lib/useDismissable";
import { useFitLadder } from "../../lib/useFitLadder";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useHoverIntent } from "../../lib/hoverIntent";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { samePayload } from "../../lib/samePayload";
import { takePublishedTag } from "../sidebar/take-published-tag";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import { useRelativeClock } from "../../lib/useRelativeClock";
import {
  type TooltipAnchor,
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { BranchChipMenu, type BranchChipTarget } from "./BranchChipMenu";
import { BranchFromCommitDialog } from "./BranchFromCommitDialog";
import { CreateTagDialog } from "../sidebar/CreateTagDialog";
import type { CommitSwitchTarget } from "./commit-context-menu";
import { switchFailureMessage } from "./commit-context-menu";
import { guardedSwitchBranch } from "../shell/branchSwitch";
import { lastSegment } from "../sidebar/repo-view";
import { requestSidebarWorktreeReveal } from "../sidebar/sidebar-reveal";
import { CommitContextCard } from "./CommitContextCard";
import { CommitContextMenu } from "./CommitContextMenu";
import { historyRangeFrom } from "./history-range";
import { PersonCard, type PersonGraphStats } from "./PersonCard";
import {
  GraphRow,
  type GraphRowVM,
  gutterWidth,
  LANE_W,
  laneColor,
  MAX_GUTTER_LANES
} from "./GraphRow";
import { shortWhen } from "./graph-view";
import { markLineageRefresh, type LineageRefreshSource } from "./lineage-refresh-trace";
import { layoutLanes } from "./lane-layout";
import { findPrLandingLinks, layoutPrLandingLinks } from "./pr-landings";
import { ShallowHistoryNote } from "./ShallowHistoryNote";

type Scope = "active" | "all";
type LaneInvalidation = { source: Exclude<LineageRefreshSource, "view"> };
const VISIBLE_COMMIT_PR_IDLE_MS = 500;

/**
 * What the lineage toolbar gives up as its pane narrows, in order (Fork Sync,
 * turn 3d). It never wraps: "You are here" goes to its crosshair, the count to
 * "32 in flight", "All branches" to "All", the count to "32", and last the
 * section label. `useFitLadder` measures; the CSS says what each step does.
 */
const TOOLBAR_FIT_STEPS = [
  "fit-locate-icon",
  "fit-count-mid",
  "fit-scope-short",
  "fit-count-short",
  "fit-no-label"
] as const;

/**
 * The authors a loaded graph shows, for `people:replaceInterest`: most recent
 * author first, each with their newest commits first. Main decides whether and
 * when to ask a forge about any of them; this only says who is on screen.
 */
export function authorInterest(
  commits: readonly Commit[]
): Array<{ name: string; email: string; commitHashes: string[] }> {
  return commitAuthorInterest(newestFirst(commits));
}

/**
 * Which person card a commit belongs to. The email, as main keys people; an
 * author with no email is only their name, so two blank-email authors are
 * not counted as one.
 */
export function personStatsKey(commit: Commit): string {
  const key = commitAuthorPersonKey(commit.authorEmail);
  return key === "" ? `name:${commit.authorName.trim()}` : key;
}

/** Each author's footprint in the loaded graph, keyed by person key. */
export function personGraphStats(
  commits: readonly Commit[],
  tips: Readonly<Record<string, readonly string[]>>
): Map<string, PersonGraphStats> {
  const stats = new Map<string, PersonGraphStats>();
  for (const commit of newestFirst(commits)) {
    const key = personStatsKey(commit);
    const current = stats.get(key);
    if (current === undefined) {
      stats.set(key, {
        count: 1,
        total: commits.length,
        latest: commit,
        tips: [...(tips[commit.hash] ?? [])]
      });
    } else {
      current.count += 1;
      current.tips.push(...(tips[commit.hash] ?? []));
    }
  }
  return stats;
}

/** Loaded order is topological; an author's "latest" is by commit time. */
function newestFirst(commits: readonly Commit[]): Commit[] {
  const time = (commit: Commit): number => {
    const parsed = Date.parse(commit.committedAt);
    return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
  };
  return commits
    .map((commit, index) => ({ commit, index, at: time(commit) }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map(({ commit }) => commit);
}

// A linked person resolves to an opaque local thumbnail. Graph load waits for
// decode before rows become interactive and retains the decoded image for the
// graph session. Keeping the element alive matters for custom protocols:
// Chromium may otherwise discard its decoded surface before a card creates
// its own image element, causing one initials frame.
const MAX_RETAINED_COMMIT_AUTHOR_AVATARS = 256;
const warmedCommitAuthorAvatars = new Map<string, HTMLImageElement>();
const warmingCommitAuthorAvatarUrls = new Map<string, Promise<void>>();
function warmCommitAuthorAvatar(avatarUrl: string | undefined): Promise<void> {
  if (
    avatarUrl === undefined ||
    !avatarUrl.startsWith("pwrgit-avatar://thumbnail/") ||
    warmedCommitAuthorAvatars.has(avatarUrl) ||
    typeof Image === "undefined"
  ) {
    return Promise.resolve();
  }

  const existing = warmingCommitAuthorAvatarUrls.get(avatarUrl);
  if (existing !== undefined) return existing;

  const image = new Image();
  image.decoding = "sync";
  image.src = avatarUrl;
  const completion = image.decode()
    .then(() => {
      if (warmedCommitAuthorAvatars.size >= MAX_RETAINED_COMMIT_AUTHOR_AVATARS) {
        const oldest = warmedCommitAuthorAvatars.keys().next().value;
        if (oldest !== undefined) warmedCommitAuthorAvatars.delete(oldest);
      }
      warmedCommitAuthorAvatars.set(avatarUrl, image);
    })
    .catch(() => {
      // A missing/damaged local file still leaves the linked login usable.
    })
    .finally(() => {
      warmingCommitAuthorAvatarUrls.delete(avatarUrl);
    });
  warmingCommitAuthorAvatarUrls.set(avatarUrl, completion);
  return completion;
}

async function warmPeopleAvatars(
  people: Record<string, CommitAuthorPerson>
): Promise<void> {
  await Promise.all(
    Object.values(people).map((person) => warmCommitAuthorAvatar(person.identity?.avatarUrl))
  );
}

/** Only a linked identity is ever shown; the rest are initials. */
function linkedIdentity(person: CommitAuthorPerson | undefined) {
  return person?.state === "linked" ? person.identity : undefined;
}

type CommitMenuState = { hash: string; x: number; y: number };

// Experimental setting: open new graph views in the "all branches" scope.
// Cached per window but kept fresh via settings:changed, so toggling the
// setting applies to the next opened view without a reload. The in-graph
// toggle still overrides per view.
let defaultScopePromise: Promise<Scope> | null = null;
let defaultScopeSubscribed = false;
function defaultLineageScope(): Promise<Scope> {
  if (!defaultScopeSubscribed) {
    defaultScopeSubscribed = true;
    subscribe("settings:changed", (snapshot) => {
      defaultScopePromise = Promise.resolve(
        snapshot.experimental.lineageAllBranches ? "all" : "active"
      );
    });
  }
  defaultScopePromise ??= dispatch("settings:read", undefined).then((r) =>
    r.ok && r.value.experimental.lineageAllBranches ? "all" : "active"
  );
  return defaultScopePromise;
}

const scrollBehavior = (): ScrollBehavior =>
  prefersReducedMotion() ? "auto" : "smooth";

type RowProps = ComponentProps<typeof GraphRow>;
type RowActions = Required<Pick<RowProps,
  "onHideContext" | "onFocusContext" | "onHidePerson" | "onFocusPerson" |
  "onOpenBranchMenu" | "onRevealWorktree" | "onTakeTag"
>> & {
  open: (vm: GraphRowVM) => void;
  showContext: (target: HTMLElement, anchor: TooltipAnchor, vm: GraphRowVM) => void;
  showPerson: (target: HTMLElement, vm: GraphRowVM) => void;
  openCommitMenu: (vm: GraphRowVM, position: { x: number; y: number }) => void;
};

const EMPTY_LANDING = { top: [], bottom: [] };
const EMPTY_BRANCHES = {};

// The graph owns the shared cards and menus. Their state can change without
// changing any row except the one that opened or closed a card.
const LineageRow = memo(function LineageRow({
  actions,
  ...props
}: Omit<RowProps, keyof RowActions | "onOpen" | "onShowContext" | "onShowPerson" | "onOpenContextMenu"> & {
  actions: RefObject<RowActions>;
}) {
  return (
    <GraphRow
      {...props}
      onOpen={() => actions.current.open(props.vm)}
      onShowContext={(target, anchor) => actions.current.showContext(target, anchor, props.vm)}
      onShowPerson={(target) => actions.current.showPerson(target, props.vm)}
      onOpenContextMenu={(position) => actions.current.openCommitMenu(props.vm, position)}
      onHideContext={() => actions.current.onHideContext()}
      onFocusContext={() => actions.current.onFocusContext()}
      onHidePerson={() => actions.current.onHidePerson()}
      onFocusPerson={() => actions.current.onFocusPerson()}
      onOpenBranchMenu={(target) => actions.current.onOpenBranchMenu(target)}
      onRevealWorktree={(worktreeId) => actions.current.onRevealWorktree(worktreeId)}
      onTakeTag={(moved) => actions.current.onTakeTag(moved)}
    />
  );
});

export function LineageGraph({
  repoId,
  repoName,
  worktreeId,
  worktreePath,
  viewingBranch,
  activeEmail,
  selectedCommits,
  focusedCommit,
  revealCommit,
  onEditHistory,
  onCommitsChange,
  onOpenCommit,
  onRevealWorktree,
  onRevealCreatedWorktree,
  stacks,
  onStackLaneColors,
  stackWritable = false
}: {
  repoId: string;
  stacks?: RepositoryStack[];
  stackWritable?: boolean;
  onStackLaneColors?: (colors: StackLaneColors) => void;
  /** Repository name, shown when a dialog needs to name what it acts on. */
  repoName: string;
  worktreeId: string;
  /** That worktree's path — a switch confirm names the checkout it would move
   *  by its folder, since the destination branch already names the branch. */
  worktreePath: string;
  /** Branch checked out in the worktree whose lineage is being viewed. */
  viewingBranch: string;
  activeEmail: string;
  selectedCommits: Set<string>;
  /** Commit whose files are open in the rail — highlighted even off-branch. */
  focusedCommit: string | null;
  /** An explicit request to center and flash a commit. */
  revealCommit: { hash: string; requestId: number; tagName?: string; tagKind?: "annotated" | "lightweight" } | null;
  /** Select the run from HEAD down to a commit and open the rebase tool on
   *  one operation (the commit menu's "Edit history from here"). */
  onEditHistory: (hashes: string[], op: RebaseOperation) => void;
  /** Publishes the currently loaded timeline for command-palette search. */
  onCommitsChange: (commits: Commit[]) => void;
  onOpenCommit: (hash: string, subject: string) => void;
  /** Jump to a worktree from a tip chip's worktree button. */
  onRevealWorktree: (worktreeId: string) => void;
  /** Select a worktree just created here, once the repo tree lists it. */
  onRevealCreatedWorktree: (worktreeId: string) => void;
}) {
  const stackAnnotations = useMemo(() => {
    if (!stacks?.length) return undefined;
    const positions = new Map<string, StackPosition>();
    const oldBases = new Map<string, StackPosition>();
    for (const stack of stacks) {
      if (stack.closed) continue;
      stack.layers.forEach((layer, index) => {
        const position = { stack, layer, index: index + 1 };
        if (!positions.has(layer.branch)) positions.set(layer.branch, position);
        if (stack.source === "tracked" && layer.base && layer.health.needsRestack && !oldBases.has(layer.base)) oldBases.set(layer.base, position);
      });
    }
    return { positions, oldBases };
  }, [stacks]);
  const [data, setData] = useState<LaneGraph | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const [scope, setScope] = useState<Scope>("active");
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadErrorRef = useRef(loadError);
  loadErrorRef.current = loadError;
  const [flash, setFlash] = useState<string | null>(null);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const branchesBtnRef = useRef<HTMLButtonElement>(null);
  const branchesPopRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarFitEndRef = useRef<HTMLSpanElement>(null);
  useFitLadder(toolbarRef, toolbarRef, toolbarFitEndRef, TOOLBAR_FIT_STEPS);
  const closeBranches = useCallback(() => setBranchesOpen(false), []);
  const [hoveredCommit, setHoveredCommit] = useState<string | null>(null);
  const [commitMenu, setCommitMenu] = useState<CommitMenuState | null>(null);
  const [branchMenu, setBranchMenu] = useState<BranchChipTarget | null>(null);
  // The commit itself, not its hash: the dialog outlives graph reloads (its own
  // branch:create emits worktree:changed before it returns), and a reload whose
  // window no longer covers that commit would otherwise unmount the dialog
  // mid-submit — dropping the success toast, the reveal, and anything typed.
  const [branchFromCommit, setBranchFromCommit] = useState<Commit | null>(null);
  const [tagFromCommit, setTagFromCommit] = useState<Commit | null>(null);

  // ⌘F reaches past the dialog's backdrop, so the selected worktree can change
  // under an open dialog. Its commit, dirty check and branch list all belong to
  // the worktree it was opened from — close it rather than let it act on
  // another one.
  useEffect(() => {
    setBranchFromCommit(null);
    setTagFromCommit(null);
  }, [worktreeId]);
  const [commitStats, setCommitStats] = useState<
    Record<string, CommitStats | null>
  >({});
  const [commitPullRequests, setCommitPullRequests] = useState<
    Record<string, PrSummary | null>
  >({});
  /** Commit authors by person key, as main's people store knows them. */
  const [people, setPeople] = useState<Record<string, CommitAuthorPerson>>({});
  const peopleRef = useRef(people);
  peopleRef.current = people;
  /** The byline whose person card is open: its row, and the name its label reads. */
  const [openPerson, setOpenPerson] = useState<{
    hash: string;
    name: string;
  } | null>(null);
  const now = useRelativeClock();
  const commitContext = useViewportTooltip("commit-context-card", {
    interactive: true,
    trackVisibility: true
  });
  const personCard = useViewportTooltip("person-card", {
    interactive: true,
    trackVisibility: true,
    label: openPerson === null ? "Author" : `Author: ${openPerson.name}`
  });
  /** The graph chrome's own card — the branch menu, the locate button, the
   *  scope toggle, the lane scrollbar. Separate from `commitContext` above,
   *  which is an interactive card with its own class and dwell rules. */
  const tip = useViewportTooltip();
  // One gate for every row: only one trigger is hovered at a time, and this
  // keeps hundreds of rows from each mounting their own listener bookkeeping.
  const hoverIntent = useHoverIntent();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const laneBarRef = useRef<HTMLDivElement>(null);
  const scopeTouchedRef = useRef(false);
  const commitStatsRequestsRef = useRef(new Map<string, number>());
  const commitStatsEpochRef = useRef(0);
  const commitPrMonitorIdRef = useRef(crypto.randomUUID());
  const peopleMonitorIdRef = useRef(crypto.randomUUID());
  const publishedCommitsRef = useRef<Commit[] | null>(null);
  const publishedRepoRef = useRef<string | null>(null);
  // Main caches by repo and scope. Keep changes observed by an old view
  // pending until a successful read covers them, including tag-only changes
  // that a plain view request's branch/remote stamp would miss.
  const laneInvalidationsRef = useRef(new Map<string, Partial<Record<Scope, LaneInvalidation>>>());

  const acceptCommitPullRequests = useCallback(
    (prs: Record<string, PrSummary | null>): void => {
      setCommitPullRequests((current) => {
        let next: typeof current | undefined;
        for (const [hash, pr] of Object.entries(prs)) {
          // Both a missing entry and a cached miss draw no PR chip or link.
          if (samePayload(current[hash] ?? null, pr)) continue;
          next ??= { ...current };
          next[hash] = pr;
        }
        return next ?? current;
      });
    },
    []
  );

  const acceptPeople = useCallback(
    (incoming: Record<string, CommitAuthorPerson>): void => {
      if (Object.keys(incoming).length === 0) return;
      const merged = mergeCommitAuthorPeople(peopleRef.current, incoming);
      if (samePayload(peopleRef.current, merged)) return;
      peopleRef.current = merged;
      setPeople(merged);
    },
    []
  );

  useEffect(() => {
    let active = true;
    void defaultLineageScope().then((s) => {
      if (active && !scopeTouchedRef.current && s === "all") setScope("all");
    });
    return () => {
      active = false;
    };
  }, []);

  // A reveal is a one-shot navigation request, but its history target must
  // survive consumption and ordinary command-palette navigation.
  const revealHash = revealCommit?.hash;
  const completedReveal = useRef<{ worktreeId: string; requestId: number } | null>(null);
  const revealPending = revealCommit !== null && (
    completedReveal.current?.worktreeId !== worktreeId ||
    completedReveal.current.requestId !== revealCommit.requestId
  );
  useEffect(() => {
    completedReveal.current = null;
  }, [worktreeId]);

  // Active membership needs PR state for every local branch, including refs
  // that are not checked out in a worktree. The service coalesces this with the
  // sidebar's repo refresh when both surfaces open together.
  useEffect(() => {
    void dispatch("pr:refresh", { repoId });
  }, [repoId]);

  useEffect(() => {
    let active = true;
    let loadSequence = 0;
    let reading = false;
    let publishing = false;
    const invalidations = laneInvalidationsRef.current;
    const dirty = invalidations.get(repoId) ?? {};
    const invalidate = (source: LaneInvalidation["source"]): void => {
      const change = { source };
      dirty.active = change;
      dirty.all = change;
    };
    invalidations.set(repoId, dirty);
    const load = (): void => {
      if (reading) return;
      reading = true;
      publishing = true;
      const change = dirty[scope];
      const source = change?.source ?? "view";
      const sequence = ++loadSequence;
      if (dataRef.current === null && !loadingRef.current) {
        loadingRef.current = true;
        setLoading(true);
      }
      if (loadErrorRef.current !== null) {
        loadErrorRef.current = null;
        setLoadError(null);
      }
      markLineageRefresh(repoId, source, "request");
      const reply = dispatch("graph:lanes", {
        worktreeId,
        scope,
        force: change !== undefined,
        ...(revealHash === undefined ? {} : { revealHash })
      }).catch((error: unknown) => err({
        kind: "repo",
        code: "graph_failed",
        message: error instanceof Error ? error.message : String(error)
      }));
      void reply.then((r) => {
        if (!active) return;
        // Avatar decoding does not hold the lane read slot. A subsequent
        // request can start at once and supersede these rows while they warm.
        reading = false;
        // A read that was already underway may have missed the change. Reconcile
        // immediately, even during steady input, and skip obsolete results.
        if (change !== dirty[scope]) {
          load();
          return;
        }
        if (!r.ok) {
          publishing = false;
          const message = r.error.message.split("\n")[0];
          loadErrorRef.current = message;
          setLoadError(message);
          if (loadingRef.current) {
            loadingRef.current = false;
            setLoading(false);
          }
          // Keyed so repeated reads of a missing worktree share one toast.
          showErrorToast({
            key: `history:${worktreeId}`,
            title: "History unavailable",
            message,
            detail: r.error.message,
            subject: { worktreeId }
          });
          return;
        }

        delete dirty[scope];
        const publishedCommits = publishedCommitsRef.current;
        const sameCommits = samePayload(publishedCommits, r.value.commits);
        const graph = sameCommits && publishedCommits !== null
          ? { ...r.value, commits: publishedCommits }
          : r.value;
        // Search can use the lane reply while the rows wait for avatar decode.
        if (!sameCommits) {
          publishedCommitsRef.current = graph.commits;
          onCommitsChange(graph.commits);
        }
        const publish = (): void => {
          publishing = false;
          publishedRepoRef.current = repoId;
          markLineageRefresh(repoId, source, "publish");
          if (!samePayload(dataRef.current, graph)) {
            dataRef.current = graph;
            setData(graph);
          }
          if (loadingRef.current) {
            loadingRef.current = false;
            setLoading(false);
          }
        };
        // Registering who is on screen is all the graph does about people:
        // main answers from its store at once, and decides on its own clock
        // whether to ask a forge about anyone (`people:changed` follows).
        void dispatch("people:replaceInterest", {
          worktreeId,
          monitorId: peopleMonitorIdRef.current,
          authors: authorInterest(graph.commits)
        }).then(async (known) => {
          if (!active || sequence !== loadSequence) return;
          if (known.ok) {
            await warmPeopleAvatars(known.value);
            if (!active || sequence !== loadSequence) return;
          }
          // Publish graph rows only after every available local avatar is
          // decoded. Flush people and rows together so a cached face
          // is the row's first and final rendered identity even if React's
          // ambient async batching behavior changes.
          flushSync(() => {
            if (known.ok) acceptPeople(known.value);
            publish();
          });
        }).catch(() => {
          if (!active || sequence !== loadSequence) return;
          publish();
        });
      });
    };
    const offGraph = subscribe("graph:changed", (event) => {
      if (event.repoId !== repoId) return;
      // The lanes include other worktrees' branches. Any repo event can
      // change this view, even if the selected worktree did not move.
      invalidate("repo-change");
      load();
    });

    // The sidebar and graph keep separate view models. Apply a targeted PR
    // delta immediately while Active reconciles its branch membership.
    const offPr = subscribe("pr:changed", (event) => {
      if (event.repoId !== repoId) return;
      const entries = Object.entries(event.prs);
      if (entries.length === 0) return;
      // Active membership depends on merged PR state for squash/rebase branches.
      // Re-run the branch query after a fresh association lands — or for a
      // branch not yet in `data.branches` — while skipping equivalent deltas
      // that match what the loaded graph already holds.
      const snapshot = publishedRepoRef.current === repoId ? dataRef.current : null;
      const affectsMembership =
        snapshot === null ||
        entries.some(([branch, pr]) => {
          const info = snapshot.branches[branch];
          return info === undefined || !samePayload(info.pr ?? null, pr);
        });
      if (!affectsMembership) return;
      invalidate("branch-pr");
      // All's membership is independent of PRs. Update its chips in place
      // and reconcile if a pending reply could overwrite the delta.
      if (scope === "active" || publishing) load();
      if (snapshot !== null) {
        const changed = new Map<string, LaneBranchInfo>();
        for (const [branch, pr] of entries) {
          const info = snapshot.branches[branch];
          if (samePayload(info?.pr ?? null, pr)) continue;
          const next = { ...info };
          if (pr === null) delete next.pr;
          else next.pr = pr;
          changed.set(branch, next);
        }
        if (changed.size > 0) {
          const updated = {
            ...snapshot,
            branches: { ...snapshot.branches, ...Object.fromEntries(changed) }
          };
          dataRef.current = updated;
          setData(updated);
        }
      }
    });
    load();
    return () => {
      active = false;
      offGraph();
      offPr();
    };
  }, [acceptPeople, onCommitsChange, repoId, worktreeId, scope, revealHash]);

  // Interest follows the window: a graph that goes away withdraws it, so main
  // stops looking after authors nobody is shown.
  useEffect(() => {
    const monitorId = peopleMonitorIdRef.current;
    return () => {
      publishedCommitsRef.current = null;
      void dispatch("people:replaceInterest", { worktreeId, monitorId, authors: [] });
    };
  }, [worktreeId]);

  useEffect(() => {
    return subscribe("pr:commitChanged", (event) => {
      if (event.repoId === repoId) acceptCommitPullRequests(event.prs);
    });
  }, [acceptCommitPullRequests, repoId]);

  const head = data?.head ?? "";

  useEffect(() => {
    if (flash === null) return;
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [flash]);

  const email = activeEmail.toLowerCase();
  const layout = useMemo(() => {
    if (data === null) return layoutLanes([]);
    // Layout tips = local + remote refs, so drawn remote-only branches
    // (origin/team-x in "all" scope) own their lines too.
    const tips: Record<string, string[]> = {};
    for (const [h, ns] of Object.entries(data.tips)) tips[h] = [...ns];
    for (const [h, ns] of Object.entries(data.remoteTips)) {
      (tips[h] ??= []).push(...ns);
    }
    const remoteNames = new Set(Object.values(data.remoteTips).flat());
    // Lanes are drawn for the branch selection PLUS the upstream refs a drawn
    // branch is behind — the latter carry the fetched-but-unapplied commits,
    // so they need lanes and dashes even though they are not "branches" the
    // toolbar counts.
    const drawnRefs = [...data.shownBranches, ...data.upstreamRefs];
    return layoutLanes(
      data.commits.map((c) => ({ hash: c.hash, parents: c.parents })),
      {
        tips,
        defaultBranch: data.defaultBranch,
        defaultRefTips: data.defaultRefTips,
        localRefTips: Object.keys(data.tips),
        headUpstream: data.headUpstream,
        remoteBranches: drawnRefs.filter((name) => remoteNames.has(name)),
        // This worktree's checked-out branch — pinned to lane 1.
        headBranch: Object.entries(data.branches).find(
          ([, info]) => info.worktreeId === worktreeId
        )?.[0],
        shownBranches: drawnRefs
      }
    );
  }, [data, worktreeId]);

  const prLandingLayout = useMemo(() => {
    const commits = data?.commits ?? [];
    const links = findPrLandingLinks(
      commits,
      data?.tips ?? {},
      data?.remoteTips ?? {},
      data?.defaultBranch ?? "",
      data?.defaultRefTips ?? [],
      commitPullRequests
    );
    return layoutPrLandingLinks(links, commits, layout);
  }, [commitPullRequests, data, layout]);

  const vms: GraphRowVM[] = useMemo(() => {
    const commits = data?.commits ?? [];
    const tips = data?.tips ?? {};
    const remoteTips = data?.remoteTips ?? {};
    const defaultBranch = data?.defaultBranch ?? "";
    const headOnlyCommits = new Set(data?.headOnlyCommits ?? []);
    // Drawn branches (and the default) win the capped chip slots on a commit
    // tipped by many branches; stale hangers-on collapse into the +N pill.
    const drawn = new Set([
      ...(data?.shownBranches ?? []),
      ...(data?.upstreamRefs ?? []),
      defaultBranch
    ]);
    const localTipByName = new Map<string, string>();
    for (const [h, ns] of Object.entries(tips)) {
      for (const n of ns) localTipByName.set(n, h);
    }
    // Tags whose published value differs: the local chip is marked where it
    // stands, and the published value is drawn where it points (3a).
    const movedAt = new Map<string, MovedTag[]>();
    const publishedAt = new Map<string, MovedTag[]>();
    for (const moved of data?.movedTags ?? []) {
      movedAt.set(moved.local.targetId, [...(movedAt.get(moved.local.targetId) ?? []), moved]);
      publishedAt.set(moved.published.targetId, [...(publishedAt.get(moved.published.targetId) ?? []), moved]);
    }
    // Main's answer, from `.git/shallow`: never inferred from a parentless
    // commit, which is also what a real root looks like.
    const shallowBoundaries = new Set(data?.shallow?.boundaries ?? []);
    return commits.map((commit, i) => {
      const pullRequest = commitPullRequests[commit.hash];
      const names = tips[commit.hash] ?? [];
      const refs =
        names.length > 1
          ? [...names].sort(
              (a, b) => (drawn.has(b) ? 1 : 0) - (drawn.has(a) ? 1 : 0)
            )
          : names;
      // Remote-tracking refs tipped here. Synced with their local branch:
      // the trunk's remotes show compactly ("origin"), the rest stay quiet.
      // Anywhere else (remote ahead/diverged, or no local counterpart) the
      // full name marks the end of that remote's train.
      const remoteRefs = (remoteTips[commit.hash] ?? []).flatMap((n) => {
        const slash = n.indexOf("/");
        if (slash === -1) return [];
        const branch = n.slice(slash + 1);
        if (localTipByName.get(branch) === commit.hash) {
          return branch === defaultBranch ? [n.slice(0, slash)] : [];
        }
        return [n];
      });
      const tag = revealCommit?.hash === commit.hash && revealCommit.tagName !== undefined
        ? { name: revealCommit.tagName, kind: revealCommit.tagKind ?? "lightweight" as const }
        : data?.tags?.[commit.hash];
      const tagMoved = tag === undefined
        ? undefined
        : movedAt.get(commit.hash)?.find((moved) => moved.name === tag.name);
      const publishedTags = publishedAt.get(commit.hash);
      return {
        commit,
        row: layout.rows[i] ?? { lane: 0, top: [], bottom: [] },
        refs,
        tag,
        ...(tagMoved === undefined ? {} : { tagMoved }),
        ...(publishedTags === undefined ? {} : { publishedTags }),
        remoteRefs,
        isHead: commit.hash === head,
        isHeadOnly: headOnlyCommits.has(commit.hash),
        ...(shallowBoundaries.has(commit.hash) ? { shallowBoundary: true } : {}),
        isMine: commit.authorEmail.toLowerCase() === email,
        defaultBranch,
        ...(pullRequest == null ? {} : { pullRequest })
      };
    });
  }, [commitPullRequests, data, layout, email, head, revealCommit]);

  useLayoutEffect(() => {
    if (!onStackLaneColors) return;
    const byBranch = new Map<string, string>();
    const remoteColors = new Map<string, string>();
    if (stackAnnotations) {
      for (const vm of vms) {
        for (const ref of vm.refs) {
          if (stackAnnotations.positions.has(ref)) byBranch.set(ref, laneColor(vm.row.lane));
        }
        for (const ref of vm.remoteRefs) {
          const slash = ref.indexOf("/");
          if (slash < 0) continue;
          const branch = ref.slice(slash + 1);
          if (stackAnnotations.positions.has(branch) && !remoteColors.has(branch)) remoteColors.set(branch, laneColor(vm.row.lane));
        }
      }
    }
    for (const [branch, color] of remoteColors) if (!byBranch.has(branch)) byBranch.set(branch, color);
    onStackLaneColors({ repoId, worktreeId, byBranch });
  }, [onStackLaneColors, repoId, worktreeId, stackAnnotations, vms]);

  const graphCommitKey = useMemo(
    () => (data?.commits ?? []).map((commit) => commit.hash).join("\n"),
    [data?.commits]
  );

  // name → tip hash (from the hash → names maps) for the branch navigator;
  // remote names too, so a drawn origin/x branch is jumpable.
  const tipByName = useMemo(() => {
    const m = new Map<string, string>();
    for (const [hash, names] of Object.entries(data?.tips ?? {})) {
      for (const n of names) m.set(n, hash);
    }
    for (const [hash, names] of Object.entries(data?.remoteTips ?? {})) {
      for (const n of names) if (!m.has(n)) m.set(n, hash);
    }
    return m;
  }, [data]);
  const vmByHash = useMemo(
    () => new Map(vms.map((vm) => [vm.commit.hash, vm])),
    [vms]
  );
  const hoveredVm =
    hoveredCommit === null ? undefined : vmByHash.get(hoveredCommit);
  const menuVm =
    commitMenu === null ? undefined : vmByHash.get(commitMenu.hash);
  // Walked once per opened menu, not on every re-render while it is open.
  const menuHash = menuVm?.commit.hash;
  const menuCommits = data?.commits;
  const unpushedList = data?.headUnpushedCommits;
  const menuHistoryRange = useMemo(
    () =>
      menuHash === undefined
        ? null
        : historyRangeFrom(
            menuCommits ?? [],
            head,
            menuHash,
            unpushedList === undefined ? undefined : new Set(unpushedList)
          ),
    [menuCommits, head, menuHash, unpushedList]
  );

  // The interactive card owns its delayed dismissal. Clear the associated
  // commit once it is actually gone, rather than as the pointer starts across
  // the gap from a row to the card.
  const contextWasVisible = useRef(false);
  useEffect(() => {
    if (commitContext.visible) {
      contextWasVisible.current = true;
      return;
    }
    setHoveredCommit(null);
    // Only a card that was actually on screen leaves the user mid-browse —
    // the initial hidden state must not start the warm window. An interactive
    // card outlives the hover that opened it, so warmth runs from its
    // dismissal rather than from the moment the pointer left the trigger.
    if (!contextWasVisible.current) return;
    contextWasVisible.current = false;
    hoverIntent.cardClosed();
  }, [commitContext.visible, hoverIntent]);

  // The person card shares the rows' intent gate, and closes the same way.
  const personWasVisible = useRef(false);
  useEffect(() => {
    if (personCard.visible) {
      personWasVisible.current = true;
      return;
    }
    setOpenPerson(null);
    if (!personWasVisible.current) return;
    personWasVisible.current = false;
    hoverIntent.cardClosed();
  }, [personCard.visible, hoverIntent]);

  const personStats = useMemo(
    () => personGraphStats(data?.commits ?? [], data?.tips ?? {}),
    [data]
  );
  const personCardFor = (vm: GraphRowVM): ReactNode => {
    const { commit } = vm;
    const stats = personStats.get(personStatsKey(commit));
    if (stats === undefined) return null;
    return (
      <PersonCard
        name={commit.authorName}
        email={commit.authorEmail}
        isMine={vm.isMine}
        person={people[commitAuthorPersonKey(commit.authorEmail)]}
        stats={stats}
        now={now}
      />
    );
  };
  const openPersonVm = openPerson === null ? undefined : vmByHash.get(openPerson.hash);
  const openPersonCard = openPersonVm === undefined ? null : personCardFor(openPersonVm);

  // An open person card follows what main pushes and the shared clock, like
  // the commit card does.
  useEffect(() => {
    if (!personCard.visible || openPersonCard === null) return;
    personCard.update(openPersonCard);
    // `openPersonCard` is a new element every render; these are what it is
    // built from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personCard.update, personCard.visible, openPersonVm, people, personStats, now]);

  const showPerson = (target: HTMLElement, vm: GraphRowVM): void => {
    const card = personCardFor(vm);
    if (card === null) return;
    commitContext.hide();
    setOpenPerson({
      hash: vm.commit.hash,
      name: vm.commit.authorName
    });
    personCard.show(target, card);
  };

  // What main's people store learns arrives here; nothing in this view asks
  // for it. A face is decoded before it is painted, as on load.
  useEffect(() => {
    let active = true;
    const off = subscribe("people:changed", (payload) => {
      if (payload.worktreeId !== worktreeId) return;
      void warmPeopleAvatars(payload.people).then(() => {
        // A switch while the face decoded: these people are another view's.
        if (active) acceptPeople(payload.people);
      });
    });
    return () => {
      active = false;
      off();
    };
  }, [acceptPeople, worktreeId]);

  // Diffstats are intentionally lazy: a graph can contain hundreds of commits,
  // but only the one under the pointer needs a numstat walk. Cache both success
  // and failure for this worktree so repeated hover is instant and quiet.
  useEffect(() => {
    commitStatsEpochRef.current += 1;
    commitStatsRequestsRef.current.clear();
    setCommitStats({});
    setPeople({});
  }, [worktreeId]);

  useEffect(() => {
    setCommitPullRequests({});
  }, [repoId, worktreeId]);

  useEffect(() => {
    if (hoveredVm === undefined) return;
    const hash = hoveredVm.commit.hash;
    if (commitStats[hash] !== undefined) return;
    const epoch = commitStatsEpochRef.current;
    if (commitStatsRequestsRef.current.get(hash) === epoch) return;
    commitStatsRequestsRef.current.set(hash, epoch);
    void dispatch("commit:stats", { worktreeId, hash })
      .then((result) => {
        if (commitStatsEpochRef.current !== epoch) return;
        setCommitStats((current) => ({
          ...current,
          [hash]: result.ok ? result.value : null
        }));
      })
      .finally(() => {
        if (commitStatsRequestsRef.current.get(hash) === epoch) {
          commitStatsRequestsRef.current.delete(hash);
        }
      });
  }, [commitStats, hoveredVm, worktreeId]);

  // The context window remains current while it is open: its age changes with
  // the shared clock, while ref/base information and lazy diffstats update
  // after graph refreshes and local Git responses.
  useEffect(() => {
    if (!commitContext.visible || hoveredVm === undefined) return;
    commitContext.update(
      <CommitContextCard
        commit={hoveredVm.commit}
        viewingBranch={hoveredVm.isHeadOnly ? viewingBranch : null}
        defaultBranch={hoveredVm.defaultBranch}
        defaultRef={data?.defaultRef ?? hoveredVm.defaultBranch}
        now={now}
        stats={commitStats[hoveredVm.commit.hash]}
        githubIdentity={linkedIdentity(
          people[commitAuthorPersonKey(hoveredVm.commit.authorEmail)]
        )}
        pullRequest={commitPullRequests[hoveredVm.commit.hash] ?? undefined}
      />
    );
  }, [
    commitContext.update,
    commitContext.visible,
    hoveredVm,
    now,
    commitStats,
    commitPullRequests,
    people,
    viewingBranch
  ]);

  const showCommitContext = (
    target: HTMLElement,
    anchor: TooltipAnchor,
    vm: GraphRowVM
  ): void => {
    setHoveredCommit(vm.commit.hash);
    personCard.hide();
    void dispatch("pr:refreshCommits", {
      repoId,
      commitHashes: [vm.commit.hash],
      trigger: "user"
    }).then((result) => {
      if (result.ok) acceptCommitPullRequests(result.value);
    });
    commitContext.show(
      target,
      <CommitContextCard
        commit={vm.commit}
        viewingBranch={vm.isHeadOnly ? viewingBranch : null}
        defaultBranch={vm.defaultBranch}
        defaultRef={data?.defaultRef ?? vm.defaultBranch}
        now={now}
        stats={commitStats[vm.commit.hash]}
        githubIdentity={linkedIdentity(
          people[commitAuthorPersonKey(vm.commit.authorEmail)]
        )}
        pullRequest={commitPullRequests[vm.commit.hash] ?? undefined}
      />,
      anchor
    );
  };

  const openCommitMenu = (
    vm: GraphRowVM,
    position: { x: number; y: number }
  ): void => {
    commitContext.hide();
    personCard.hide();
    setBranchMenu(null);
    setCommitMenu({ hash: vm.commit.hash, ...position });
  };

  /** A moved or published tag chip: the Tags tab's own Take, one at a time. */
  const takingTagRef = useRef(false);
  const takeTag = (moved: MovedTag): void => {
    if (takingTagRef.current) return;
    takingTagRef.current = true;
    void takePublishedTag({ repoId, name: moved.name, local: moved.local, published: moved.published })
      .finally(() => {
        takingTagRef.current = false;
      });
  };

  const openBranchMenu = (target: BranchChipTarget): void => {
    commitContext.hide();
    personCard.hide();
    setCommitMenu(null);
    setBranchMenu(target);
  };
  const rowActions: RowActions = {
    open: (vm) => onOpenCommit(vm.commit.hash, vm.commit.subject),
    showContext: showCommitContext,
    showPerson,
    openCommitMenu,
    onHideContext: commitContext.scheduleHide,
    onFocusContext: commitContext.focusFirst,
    onHidePerson: personCard.scheduleHide,
    onFocusPerson: personCard.focusFirst,
    onOpenBranchMenu: openBranchMenu,
    onRevealWorktree,
    onTakeTag: takeTag
  };
  const latestRowActions = useRef(rowActions);
  useLayoutEffect(() => {
    latestRowActions.current = rowActions;
  });

  /**
   * Move this worktree onto a branch drawn in the graph. The menu is already
   * gone by the time git answers, so the outcome arrives as a toast — a switch
   * of a large checkout takes seconds, and a refusal (dirty tree, branch held
   * by another worktree) has nowhere else to appear.
   */
  const switchToBranch = async (target: CommitSwitchTarget): Promise<void> => {
    const outcome = await guardedSwitchBranch({
      worktreeId,
      worktreeLabel: lastSegment(worktreePath),
      fromBranch: viewingBranch,
      branch: target.branch
    });
    if (outcome.kind === "cancelled") return;
    if (outcome.kind === "held") {
      // The chip believed this branch free, and something checked it out in
      // the meantime. Resolve it the way the sidebar does — go to whoever
      // holds it now — rather than reporting a refusal the user cannot act on.
      const fresh = await dispatch("repo:refs", { repoId });
      const holder = fresh.ok
        ? fresh.value.branches.find((b) => b.name === target.branch)
            ?.checkedOutWorktreeIds[0]
        : undefined;
      if (holder !== undefined) {
        onRevealWorktree(holder);
        return;
      }
      showErrorToast({
        title: "Switch failed",
        message: `${target.branch} is already checked out in another worktree.`,
        subject: { repoId }
      });
      return;
    }
    if (outcome.kind === "failed") {
      showErrorToast({
        title: "Switch failed",
        message: switchFailureMessage(
          { kind: "repo", code: outcome.code, message: outcome.message },
          target.branch
        ),
        detail: outcome.message,
        subject: { repoId }
      });
      return;
    }
    showInfoToast({
      title: "Branch switched",
      message: `${target.branch} is checked out here.`,
      subject: { repoId }
    });
  };

  const gutterW = gutterWidth(prLandingLayout.laneCount);
  const hasRows = vms.length > 0;
  const syncLaneScroll = useCallback((bar: HTMLDivElement): void => {
    const offset = bar.scrollLeft;
    // A queued scroll event can arrive while Lineage is behind a diff. The
    // hidden bar reports zero but keeps its scroll position for reopening.
    if (offset === 0 && bar.scrollWidth === 0) return;
    cardRef.current?.style.setProperty("--lane-scroll", `${-offset}px`);
  }, []);

  useEffect(() => {
    const bar = laneBarRef.current;
    if (!hasRows || bar === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      // Reopening after a resize can clamp the native offset silently.
      // Only read it after layout and when there is a pan to reconcile.
      const pan = cardRef.current?.style.getPropertyValue("--lane-scroll");
      if (entry && entry.contentRect.width > 0 && pan && pan !== "0px") syncLaneScroll(bar);
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [hasRows, syncLaneScroll]);

  // The scrollbar is laid out with the rows, so even the first reveal can pan.
  // The browser clamps the position to the available horizontal scroll range.
  const revealLane = (lane: number): void => {
    const bar = laneBarRef.current;
    if (bar === null) return;
    bar.scrollLeft = lane === 0 ? 0 : (lane + 0.5) * LANE_W - bar.clientWidth / 2;
    syncLaneScroll(bar);
  };

  const locateHash = (hash: string): void => {
    if (hash === "") return;
    const vm = vmByHash.get(hash);
    const el = scrollerRef.current?.querySelector(`[data-hash="${hash}"]`);
    el?.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: scrollBehavior()
    });
    if (vm !== undefined) revealLane(vm.row.lane);
    setFlash(hash);
  };

  useEffect(() => {
    if (!revealPending || revealCommit === null || !vmByHash.has(revealCommit.hash)) return;
    const raf = requestAnimationFrame(() => {
      completedReveal.current = { worktreeId, requestId: revealCommit.requestId };
      locateHash(revealCommit.hash);
      const commit = vmByHash.get(revealCommit.hash)?.commit;
      if (revealCommit.tagName !== undefined && commit !== undefined) {
        onOpenCommit(commit.hash, commit.subject);
        // Locating scrolls the graph and swaps the rail without moving focus
        // — and when the request came from the refs browser, the dialog the
        // reader was in has just closed underneath them. Everything that says
        // it worked is visual, so say it (SC 4.1.3).
        announce(
          `Tag ${revealCommit.tagName} located at commit ${commit.shortHash}, ${commit.subject}.`
        );
      }
    });
    return () => cancelAnimationFrame(raf);
    // locateHash intentionally tracks the rendered graph through graphCommitKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphCommitKey, revealCommit, worktreeId, revealPending]);

  // Selecting a worktree takes you to its HEAD: center it and flash it. Also
  // re-centers when HEAD itself moves (commit, pull, switch branch).
  useEffect(() => {
    // Capture pending state from this render: the reveal RAF may consume the
    // request before this RAF runs. Once consumed, future HEAD moves center normally.
    if (head === "" || revealPending) return;
    const raf = requestAnimationFrame(() => locateHash(head));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [head, worktreeId]);

  // Commit history can be enormous, so the main process must never infer its
  // monitor set from every rendered graph row. Observe only rows intersecting
  // the scroll viewport, then replace this view's complete reason set once the
  // user has been idle for 500 ms. The main-process replacement is atomic and
  // unions this reason with every other active monitoring reason.
  useEffect(() => {
    const root = scrollerRef.current;
    const card = cardRef.current;
    if (root === null || card === null || graphCommitKey === "") return;

    let active = true;
    let idleTimer: number | null = null;
    let publishedInitial = false;
    const visible = new Set<string>();
    const publish = (): void => {
      idleTimer = null;
      const commitHashes = [...visible];
      void dispatch("pr:replaceVisibleCommits", {
        repoId,
        worktreeId,
        monitorId: commitPrMonitorIdRef.current,
        commitHashes
      }).then((result) => {
        if (active && result.ok) acceptCommitPullRequests(result.value);
      });
    };
    const schedulePublish = (): void => {
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(publish, VISIBLE_COMMIT_PR_IDLE_MS);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const hash = (entry.target as HTMLElement).dataset.hash;
          if (hash === undefined) continue;
          if (entry.isIntersecting) visible.add(hash);
          else visible.delete(hash);
        }
        if (!publishedInitial) {
          publishedInitial = true;
          publish();
        } else {
          schedulePublish();
        }
      },
      { root, threshold: 0.01 }
    );
    for (const row of card.querySelectorAll<HTMLElement>(".graph-row[data-hash]")) {
      observer.observe(row);
    }

    return () => {
      active = false;
      observer.disconnect();
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      // Unmount/scope changes should release the reason immediately. A new
      // view publishes its initial visible set immediately from cache.
      void dispatch("pr:replaceVisibleCommits", {
        repoId,
        worktreeId,
        monitorId: commitPrMonitorIdRef.current,
        commitHashes: []
      });
    };
  }, [acceptCommitPullRequests, graphCommitKey, repoId, worktreeId]);

  // Horizontal trackpad/wheel over the LANE GUTTER pans the lanes (via the
  // shared scrollbar) without touching the commit list; vertical deltas pass
  // through to normal list scrolling. Native non-passive listener — React's
  // synthetic wheel can't preventDefault.
  useEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const onWheel = (e: WheelEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target === null || target.closest(".graph-lanes-clip") === null) return;
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      const bar = laneBarRef.current;
      if (bar === null || bar.scrollWidth <= bar.clientWidth) return;
      bar.scrollLeft += e.deltaX;
      syncLaneScroll(bar);
      e.preventDefault();
    };
    card.addEventListener("wheel", onWheel, { passive: false });
    return () => card.removeEventListener("wheel", onWheel);
  }, [hasRows, syncLaneScroll]);

  const shown = data?.shownBranches.length ?? 0;
  const matched = data?.matchedBranches ?? shown;
  const hidden = data?.hiddenBranches ?? 0;
  const countLabel =
    scope === "active"
      ? `${shown}${matched > shown ? ` of ${matched}` : ""} active branch${
          matched === 1 ? "" : "es"
        }`
      : `${shown}${matched > shown ? ` of ${matched}` : ""} branch${
          matched === 1 ? "" : "es"
        } in flight`;
  // The toolbar's narrower wordings (see TOOLBAR_FIT_STEPS). Each keeps the
  // number; the full sentence stays in the DOM and in the tooltip.
  const countMid =
    scope === "active"
      ? `${shown}${matched > shown ? ` of ${matched}` : ""} active`
      : `${shown}${matched > shown ? ` of ${matched}` : ""} in flight`;
  const countShort = `${shown}`;

  // The branch navigator could not be closed from the keyboard at all before
  // this — backdrop click was its only dismissal (WCAG 2.1 SC 2.1.1).
  useDismissable({
    open: branchesOpen,
    onDismiss: closeBranches,
    triggerRef: branchesBtnRef,
    surfaceRef: branchesPopRef
  });
  useMenuNavigation({
    open: branchesOpen,
    menuRef: branchesPopRef,
    onClose: closeBranches
  });

  return (
    <>
      <div className="graph-toolbar" ref={toolbarRef}>
        <span className="graph-toolbar__label">Lineage</span>
        <span style={{ flex: 1 }} />
        <span className="graph-branches-wrap">
          <button
            ref={branchesBtnRef}
            className="graph-branches"
            aria-haspopup="menu"
            aria-expanded={branchesOpen}
            {...hoverTooltip(tip, "Branches drawn in this graph — click one to jump to its tip")}
            onClick={() => setBranchesOpen((v) => !v)}
            data-mid={countMid}
            data-short={countShort}
          >
            <span className="fit-text">{countLabel}</span>
            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {branchesOpen && (
            <>
              <div
                className="branch-pop__backdrop"
                data-fit-overlay=""
                onClick={() => setBranchesOpen(false)}
              />
              <div ref={branchesPopRef} className="branch-pop" role="menu" data-fit-overlay="">
                {[
                  ...(data?.shownBranches ?? []),
                  ...(data?.upstreamRefs ?? [])
                ].map((name) => {
                  const tipHash = tipByName.get(name);
                  const vm =
                    tipHash !== undefined ? vmByHash.get(tipHash) : undefined;
                  return (
                    <button
                      key={name}
                      className="branch-pop__item"
                      role="menuitem"
                      disabled={vm === undefined}
                      /* A disabled menuitem announces its name, and AT reads
                         that over a card — so the reason is the name as well
                         as the card. */
                      aria-label={
                        vm === undefined
                          ? `${name} — unavailable, its tip is outside the loaded window`
                          : undefined
                      }
                      {...hoverTooltip(
                        tip,
                        vm === undefined
                          ? "Tip is outside the loaded window"
                          : `Jump to ${name}`
                      )}
                      onClick={() => {
                        if (tipHash !== undefined) {
                          locateHash(tipHash);
                          setBranchesOpen(false);
                        }
                      }}
                    >
                      <span
                        className="branch-pop__dot"
                        style={{
                          background:
                            vm !== undefined
                              ? laneColor(vm.row.lane)
                              : "var(--text-subtle)"
                        }}
                      />
                      <span className="branch-pop__name">{name}</span>
                      {vm !== undefined && (
                        <span className="branch-pop__meta">
                          {vm.isMine ? "you" : vm.commit.authorName} ·{" "}
                          {shortWhen(vm.commit.committedAt, now)}
                        </span>
                      )}
                    </button>
                  );
                })}
                {shown === 0 && (
                  <div className="branch-pop__empty">No branches drawn</div>
                )}
                {matched > shown && (
                  <div className="branch-pop__more">
                    +{matched - shown} more not drawn — showing the {shown} most
                    recent
                  </div>
                )}
              </div>
            </>
          )}
        </span>
        {head !== "" && (
          <button
            className="graph-locate"
            aria-label="You are here"
            onClick={() => {
              locateHash(head);
              requestSidebarWorktreeReveal(repoId, worktreeId);
            }}
            {...hoverTooltip(
              tip,
              "Scroll to this worktree's HEAD commit, and to its row in the sidebar"
            )}
          >
            <LocateGlyph />
            <span className="fit-text">You are here</span>
          </button>
        )}
        <button
          className={`only-me${scope === "active" ? " is-on" : ""}`}
          data-short={scope === "active" ? "Active" : "All"}
          {...hoverTooltip(
            tip,
            scope === "active"
              ? "Showing your active, unmerged branches. Click to show all branches."
              : "Showing all branches. Click to show only active ones."
          )}
          onClick={() => {
            scopeTouchedRef.current = true;
            setScope((s) => (s === "active" ? "all" : "active"));
          }}
        >
          <span className="only-me__dot" />
          <span className="fit-text">
            {scope === "active" ? "Active" : "All branches"}
          </span>
        </button>
        <span ref={toolbarFitEndRef} className="graph-toolbar__fit-end" aria-hidden="true" />
      </div>

      {hasRows && (
        <div
          className="lane-scrollbar"
          ref={laneBarRef}
          {...hoverTooltip(tip, "Scroll the lane gutter — commits stay put")}
          style={{
            width: gutterW,
            "--lane-track-width": `${prLandingLayout.laneCount * LANE_W}px`,
            "--lane-scrollable": prLandingLayout.laneCount > MAX_GUTTER_LANES ? 1 : undefined
          } as CSSProperties}
          onScroll={(e) => syncLaneScroll(e.currentTarget)}
        >
          <div />
        </div>
      )}
      <div className="graph-scroll" ref={scrollerRef}>
        {hasRows ? (
          <div
            ref={cardRef}
            className="graph-card"
          >
            {vms.map((vm, i) => (
              <LineageRow
                key={vm.commit.hash}
                vm={vm}
                laneCount={prLandingLayout.laneCount}
                prLanding={prLandingLayout.rows[i] ?? EMPTY_LANDING}
                now={now}
                selected={selectedCommits.has(vm.commit.hash)}
                focused={focusedCommit === vm.commit.hash}
                contextOpen={hoveredCommit === vm.commit.hash && commitContext.visible}
                flashing={flash === vm.commit.hash}
                branchInfo={data?.branches ?? EMPTY_BRANCHES}
                {...(stackAnnotations ? {
                  stackPositions: stackAnnotations.positions, oldStackBases: stackAnnotations.oldBases, stackRepoId: repoId, stackWritable
                } : {})}
                authorAvatarUrl={
                  linkedIdentity(people[commitAuthorPersonKey(vm.commit.authorEmail)])
                    ?.avatarUrl
                }
                personOpen={openPerson?.hash === vm.commit.hash && personCard.visible}
                hoverIntent={hoverIntent}
                actions={latestRowActions}
              />
            ))}
          </div>
        ) : (
          <div className="graph-empty">
            {loadError !== null
              ? `Couldn't load history: ${loadError}`
              : loading
              ? "Loading history…"
              : scope === "active"
                ? "No active branches — you're all caught up."
                : "No commits."}
          </div>
        )}

        {hasRows && data?.shallow !== undefined && (
          <ShallowHistoryNote
            // One note per repository: a fetch running for another repo must
            // not leave this one's buttons disabled.
            key={repoId}
            repoId={repoId}
            repoName={repoName}
            worktreeId={worktreeId}
            shallow={data.shallow}
          />
        )}

        {scope === "active" && hidden > 0 && (
          <div className="graph-hidden-note">
            {hidden} more branch{hidden === 1 ? "" : "es"} hidden (merged or
            inactive).{" "}
            <button onClick={() => setScope("all")}>Show all branches</button>
          </div>
        )}
      </div>
      {commitContext.tooltipNode}
      {personCard.tooltipNode}
      {commitMenu !== null && menuVm !== undefined && (
        <CommitContextMenu
          x={commitMenu.x}
          y={commitMenu.y}
          vm={menuVm}
          branchInfo={data?.branches ?? {}}
          viewingBranch={viewingBranch}
          worktreeId={worktreeId}
          onViewChanges={() =>
            onOpenCommit(menuVm.commit.hash, menuVm.commit.subject)
          }
          onBranchFrom={() => setBranchFromCommit(menuVm.commit)}
          onTagFrom={() => setTagFromCommit(menuVm.commit)}
          onSwitchBranch={(target) => void switchToBranch(target)}
          onRevealWorktree={onRevealWorktree}
          historyRange={menuHistoryRange}
          onEditHistory={onEditHistory}
          onClose={() => setCommitMenu(null)}
        />
      )}
      {branchMenu !== null && (
        <BranchChipMenu
          target={branchMenu}
          branchInfo={data?.branches ?? {}}
          viewingBranch={viewingBranch}
          repoId={repoId}
          worktreeId={worktreeId}
          onSwitchBranch={(target) => void switchToBranch(target)}
          onRevealWorktree={onRevealWorktree}
          onClose={() => setBranchMenu(null)}
        />
      )}
      {tagFromCommit !== null && (
        <CreateTagDialog
          repoId={repoId}
          repoName={repoName}
          initialTarget={tagFromCommit.hash}
          onCreated={() => undefined}
          onClose={() => setTagFromCommit(null)}
        />
      )}
      {branchFromCommit !== null && (
        <BranchFromCommitDialog
          repoId={repoId}
          repoName={repoName}
          worktreeId={worktreeId}
          viewingBranch={viewingBranch}
          commit={branchFromCommit}
          now={now}
          onCreated={(checkedOutWorktreeId) => {
            if (
              checkedOutWorktreeId !== null &&
              checkedOutWorktreeId !== worktreeId
            ) {
              onRevealCreatedWorktree(checkedOutWorktreeId);
            }
          }}
          onClose={() => setBranchFromCommit(null)}
        />
      )}
      {tip.tooltipNode}
    </>
  );
}
