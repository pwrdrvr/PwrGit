import { BranchGlyph } from "../../lib/BranchGlyph";
import { CheckoutGlyph } from "../../lib/CheckoutGlyph";
import { LocateGlyph } from "../../lib/LocateGlyph";
import { PlusGlyph } from "../../lib/PlusGlyph";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from "react";
import type {
  TagStatusFilter,
  TagSummary,
  LocalBranchSummary,
  Repo,
  RemoteTagValue,
  RepoRefs,
  SshRemoteRecovery,
  Worktree
} from "@pwrgit/shared";
import { SshRemoteRecoveryDialog } from "../graph/SshRemoteRecoveryDialog";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { samePayload } from "../../lib/samePayload";
import { RefreshGlyph } from "../../lib/RefreshGlyph";
import { SwitchGlyph } from "../../lib/SwitchGlyph";
import {
  showErrorToast,
  showInfoToast,
  type ToastSubject
} from "../../lib/toast";
import { hoverTooltip, useViewportTooltip } from "../../lib/useViewportTooltip";
import { useForgeNaming } from "../../state/useForgeNaming";
import { CopyTarget } from "../shell/CopyTarget";
import { GitForkIcon, NoPushMark } from "./RepoIdentityMarks";
import { originForkOffer } from "./fork-checkout-dialog";
import { switchWorktreeToBranch } from "../shell/branchSwitch";
import {
  branchActivation,
  branchFocusState,
  branchSectionSummary,
  holderWorktreeId,
  visibleBranches as byRelevance
} from "./branch-focus";
import { branchStatusCounts, type BranchStatusFilter } from "./branch-status";
import { remoteForgeChip } from "./forge-chip";
import { ForgeChip } from "./ForgeChip";
import { remoteUrlLines, remoteWebUrl, remoteWhere } from "./remote-info";
import { SectionChevron } from "./SectionChevron";
import {
  foldChips,
  SectionGlyph,
  SectionHeading,
  steppedTooltip,
  type FoldableChip
} from "./section-fit";
import {
  RepoChangeRequestSection,
  type CreateWorktreeFromRef
} from "./RepoChangeRequestSection";
import { settleSidebarReveal, useSidebarReveal } from "./sidebar-reveal";
import { lastSegment } from "./repo-view";
import { WorktreeHolderChip } from "./WorktreeHolderChip";
import {
  localBranchForRemote,
  RepoRefsModal,
  trackingLabel,
  type RefsTab
} from "./RepoRefsModal";
import type { WorktreeStatusFilter } from "./RepoWorktreeTable";
import { TagGlyph } from "../../lib/TagGlyph";
import { takePublishedTag } from "./take-published-tag";

type RefSection = "branches" | "tags" | "remotes" | "changeRequests";

/** What the repo row asks the refs browser to open on: "Manage remotes…",
 *  and the worktree disclosure's Finished and View all. */
export type RefsBrowserRequest = {
  tab: RefsTab;
  worktreeStatus?: WorktreeStatusFilter;
};

/** What the browser lists before `repo:refs` answers. */
const NO_REFS: RepoRefs = {
  branches: [],
  previewTags: [],
  tagCount: 0,
  remotes: []
};

/** How many branches the collapsed slice shows before "View all …". */
const BRANCH_SLICE = 6;

/** Which Branches count folds into the +N chip first (`section-fit.tsx`). */
const FOLD_RANK = { ahead: 1, behind: 2, gone: 3 } as const;

/**
 * The 82px-wide sidebar spelling of a branch's tracking state.
 *
 * Keyed on the STATE, not on `trackingLabel`'s prose. It used to switch on that
 * function's return value, which is typed `string` — so the case literals were
 * unchecked, and renaming one label ("Upstream missing" → "Upstream gone")
 * silently dropped the row through to the long form until the literal here was
 * chased by hand. `BranchTrackingStatus` is a union, so the compiler now
 * exhaustive-checks this and a new state cannot be forgotten.
 *
 * "Gone" is git's own word (`git branch -vv` prints `[origin/x: gone]`), and
 * the reason the row needs one: "Missing" reads as breakage while the state
 * means the upstream branch was deleted — the work landed and this branch is
 * finished.
 */
function compactTrackingLabel(branch: LocalBranchSummary): string {
  switch (branch.tracking) {
    case "up_to_date":
      return "Synced";
    case "unpublished":
      return "Local only";
    case "upstream_missing":
      return "Gone";
    case "ahead":
    case "behind":
    case "diverged":
      // The counts are the whole point of these three; `trackingLabel` already
      // renders them as ↑n / ↓n, which is compact enough as it stands.
      return trackingLabel(branch);
  }
}

export function RepoRefsSections({
  repo,
  now,
  focusedWorktree,
  onLocateTag,
  onRevealWorktree,
  onCreateWorktree,
  onFork,
  browserRequest = null,
  onBrowserRequestHandled,
  onCleanUpBranches,
  onPruneWorktrees,
  onRemoveWorktree,
  onBranches
}: {
  repo: Repo;
  now: number;
  /** The working target, but only when it belongs to THIS repo — passing null
   *  otherwise is what keeps the current-branch marker unique across the
   *  window while "occupied" stays per-repo. */
  focusedWorktree: Worktree | null;
  onLocateTag?: ((repoId: string, tag: TagSummary) => void) | undefined;
  onRevealWorktree: (worktreeId: string) => void;
  /** `changeRequest` rides along when the ref is an open PR's head, so the
   *  dialog can say which one it is checking out. */
  onCreateWorktree: CreateWorktreeFromRef;
  /** Fork what `origin` points at and re-point this checkout at the fork. */
  onFork: () => void;
  /** A tab the repo row asked to open the refs browser on ("Manage
   *  remotes…", Finished, View all). The browser needs `refs`, which only this
   *  component loads, so the row asks and this honours it once they are in,
   *  then says so through `onBrowserRequestHandled` so a later remount does
   *  not open it again. */
  browserRequest?: RefsBrowserRequest | null;
  onBrowserRequestHandled?: () => void;
  /** Open Maintenance › Local branches on this repository, already reviewing
   *  — the refs browser's Gone view offers it. */
  onCleanUpBranches?: (() => void) | undefined;
  /** Open Maintenance › Prune worktrees — the Worktrees tab's Finished view
   *  offers it. */
  onPruneWorktrees?: (() => void) | undefined;
  /** Remove a worktree, as its sidebar row does — the Worktrees tab's rows
   *  offer it. */
  onRemoveWorktree?: ((worktreeId: string) => void) | undefined;
  /** The local branches, each time the listing loads. The repo row's pinned
   *  branch rows read their tracking count and age from it rather than ask
   *  Git a second time. */
  onBranches?: ((branches: LocalBranchSummary[]) => void) | undefined;
}) {
  const forgeNaming = useForgeNaming();
  /** One card for every hover surface in this tree. Native `title` is what the
   *  marks beside these rows moved off (`lib/AGENTS.md`), and two tooltip
   *  styles in one 320px column is the part a user actually notices. */
  const tip = useViewportTooltip();
  /**
   * Show known forges even when their integration is switched off.
   *
   * Both URLs, because a remote is two URLs and `remote.pushUrl` is exactly
   * how a checkout keeps a mirror on a second forge. The repo row's `+n`
   * counts every forge host on any remote, fetch or push (`readRemotes`), so
   * chipping only the fetch side left that count pointing at a host this list
   * never showed — the one place the abbreviation is supposed to be cashed in.
   * Identical URLs draw one chip, which is the ordinary case.
   */
  const forgeChipsFor = (remote: { fetchUrl: string; pushUrl: string }) => {
    const urls =
      remote.pushUrl === "" || remote.pushUrl === remote.fetchUrl
        ? [remote.fetchUrl]
        : [remote.fetchUrl, remote.pushUrl];
    const chips = urls
      .map((url) => {
        const chip = remoteForgeChip(url, forgeNaming.overrides, forgeNaming.displays);
        return chip === null ? null : { ...chip, url: remoteWebUrl(url, forgeNaming.overrides) };
      })
      .filter((chip) => chip !== null);
    // Keep distinct repository destinations even when they share a forge.
    const unique = chips.filter(
      (chip, index) => chips.findIndex((other) => other.title === chip.title && other.url === chip.url) === index
    );
    return unique.map((chip) => <ForgeChip key={`${chip.title}:${chip.url}`} chip={chip} url={chip.url} />);
  };
  const [refs, setRefs] = useState<RepoRefs | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openSections, setOpenSections] = useState<Set<RefSection>>(new Set());
  const [openRemotes, setOpenRemotes] = useState<Set<string>>(new Set());
  const [browser, setBrowserState] = useState<{
    tab: RefsTab;
    status: BranchStatusFilter;
    worktreeStatus: WorktreeStatusFilter;
    tagFilter?: TagStatusFilter;
  } | null>(null);
  /** Open the refs browser, optionally already filtered — the header's ↑n,
   *  ↓n and gone counts each open it on their own status. */
  const setBrowser = useCallback(
    (
      tab: RefsTab,
      status: BranchStatusFilter = "all",
      worktreeStatus: WorktreeStatusFilter = "all",
      tagFilter: TagStatusFilter = "all"
    ) => setBrowserState({ tab, status, worktreeStatus, tagFilter }),
    []
  );
  useEffect(() => {
    if (browserRequest === null) return;
    // The Worktrees tab reads the repo, not refs, so it opens at once and
    // the other tabs fill in when the listing lands — or stay empty beside
    // the section's own error if it never does.
    if (refs === null && browserRequest.tab !== "worktrees") return;
    setBrowser(browserRequest.tab, "all", browserRequest.worktreeStatus);
    onBrowserRequestHandled?.();
  }, [browserRequest, refs, onBrowserRequestHandled, setBrowser]);
  const [fetching, setFetching] = useState<string | null>(null);
  const [sshRecovery, setSshRecovery] = useState<{
    worktreeId: string;
    recovery: SshRemoteRecovery;
  } | null>(null);
  const activeRepoIdRef = useRef<string | null>(repo.id);
  useEffect(() => {
    activeRepoIdRef.current = repo.id;
    setSshRecovery(null);
    return () => {
      activeRepoIdRef.current = null;
    };
  }, [repo.id]);
  /** The moved tag a Take is writing, so its chip shows busy. */
  const [takingTag, setTakingTag] = useState<string | null>(null);
  const takeMovedTag = async (tag: TagSummary, published: RemoteTagValue): Promise<void> => {
    if (takingTag !== null) return;
    await takePublishedTag({
      repoId: repo.id,
      name: tag.name,
      local: tag,
      published,
      onConfirmed: () => setTakingTag(tag.name)
    });
    // tag:adoptRemote announces tag:changed, which reloads these rows.
    setTakingTag(null);
  };
  // Which branch row holds the group's single tab stop. A cursor, not a
  // selection: it carries no git meaning and no accent.
  const [branchCursor, setBranchCursor] = useState(0);
  // One activation at a time. Enter auto-repeats while held, and each repeat
  // would otherwise queue its own dirty confirm — `dialogs.ts` queues rather
  // than coalesces, so the user would be left dismissing a stack of identical
  // prompts, each accepted one dispatching another switch.
  const activating = useRef(false);

  // A ref, so a caller's inline callback does not re-run the load.
  const onBranchesRef = useRef(onBranches);
  onBranchesRef.current = onBranches;
  const refsRef = useRef(refs);
  refsRef.current = refs;
  const loadRef = useRef(0);
  const load = useCallback(async () => {
    const request = ++loadRef.current;
    if (refsRef.current === null) setLoading(true);
    setError(null);
    const result = await dispatch("repo:refs", { repoId: repo.id });
    // Reloads can overlap (a burst of changes to this repository); only the
    // newest answer may land.
    if (request !== loadRef.current) return;
    setLoading(false);
    if (result.ok) {
      const previous = refsRef.current;
      if (!samePayload(previous, result.value)) {
        refsRef.current = result.value;
        setRefs(result.value);
      }
      if (!samePayload(previous?.branches, result.value.branches)) {
        onBranchesRef.current?.(result.value.branches);
      }
    } else setError(result.error.message.split("\n")[0]);
  }, [repo.id]);

  useEffect(() => {
    void load();
  }, [load, repo]);

  useEffect(() => {
    return subscribe("tag:changed", (event) => {
      if (event.profileId === repo.profileId && event.repoId === repo.id && event.refreshPreview) {
        void load();
      }
    });
  }, [load, repo.id, repo.profileId]);

  /**
   * A toast's remote chip, landing here: open Remotes, open that remote, and
   * bring its row into view (`sidebar-reveal.ts`).
   *
   * Waits for two things. The remote rows exist only once `repo:refs` has
   * answered. And the selection must already be in this repo — App moves it
   * when it was elsewhere, and the sidebar answers that move by scrolling to
   * the newly selected worktree. Going first would have that scroll carry the
   * remote row straight back out of view.
   */
  const reveal = useSidebarReveal();
  const remotesRef = useRef<HTMLDivElement>(null);
  const [remoteScroll, setRemoteScroll] = useState<{
    name: string;
    seq: number;
  } | null>(null);
  const selectionHere = focusedWorktree !== null;
  useEffect(() => {
    if (reveal === null || reveal.repoId !== repo.id) return;
    const name = reveal.remote;
    if (name === null || !selectionHere) return;
    if (refs === null) {
      // Nothing is coming to scroll to; don't leave a reveal armed for a
      // later load to act on out of the blue.
      if (error !== null) settleSidebarReveal(reveal.seq);
      return;
    }
    setOpenSections((previous) =>
      previous.has("remotes") ? previous : new Set(previous).add("remotes")
    );
    // A remote removed since the toast was raised still lands on the section
    // it would have been in.
    if (refs.remotes.some((remote) => remote.name === name)) {
      setOpenRemotes((previous) =>
        previous.has(name) ? previous : new Set(previous).add(name)
      );
    }
    setRemoteScroll({ name, seq: reveal.seq });
  }, [reveal, repo.id, selectionHere, refs, error]);
  useEffect(() => {
    if (remoteScroll === null) return;
    setRemoteScroll(null);
    settleSidebarReveal(remoteScroll.seq);
    const section = remotesRef.current;
    if (section === null) return;
    const row = [...section.querySelectorAll<HTMLElement>(".ref-remote")].find(
      (element) => element.dataset.remote === remoteScroll.name
    );
    const head = (row ?? section).querySelector<HTMLElement>(
      ".ref-remote__main, .ref-section__head"
    );
    // The whole remote first — what was opened is its URL and its refs, not
    // just its name — then its name, which wins when the two cannot both fit.
    row?.scrollIntoView({ block: "nearest" });
    head?.scrollIntoView({ block: "nearest" });
    // Focus follows the jump — see the repo half in `Sidebar`.
    head?.focus({ preventScroll: true });
  }, [remoteScroll]);

  const toggleSection = (section: RefSection): void => {
    setOpenSections((previous) => {
      const next = new Set(previous);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  };

  const fetchRemote = async (remote?: string): Promise<void> => {
    setFetching(remote ?? "*");
    // Read at the click, not after the fetch: the toast names what was asked
    // for, and a remote list reloaded in between is not what was fetched.
    const fetchUrl = refs?.remotes.find((r) => r.name === remote)?.fetchUrl;
    const subject: ToastSubject = {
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
    const targetRepoId = repo.id;
    const result = await dispatch("remote:fetchRepo", {
      repoId: targetRepoId,
      ...(remote === undefined ? {} : { remote })
    });
    if (activeRepoIdRef.current === targetRepoId) setFetching(null);
    if (!result.ok) {
      const recoveryWorktreeId = focusedWorktree?.id ?? repo.worktrees[0]?.id;
      if (
        activeRepoIdRef.current === targetRepoId &&
        recoveryWorktreeId !== undefined &&
        result.error.kind === "remote" &&
        result.error.code === "authentication_required"
      ) {
        const candidateRemotes =
          remote !== undefined ? [remote] : (refs?.remotes.map((r) => r.name) ?? []);
        const inspected = await dispatch("remote:inspectSshRecovery", {
          worktreeId: recoveryWorktreeId,
          operation: "fetch",
          ...(candidateRemotes.length === 1
            ? { remote: candidateRemotes[0]! }
            : candidateRemotes.length > 1
              ? { remotes: candidateRemotes }
              : {})
        });
        if (activeRepoIdRef.current !== targetRepoId) return;
        if (inspected.ok && inspected.value !== null) {
          setSshRecovery({ worktreeId: recoveryWorktreeId, recovery: inspected.value });
          return;
        }
      }
      showErrorToast({
        title: "Fetch failed",
        message: result.error.message.split("\n")[0],
        detail: result.error.message,
        subject
      });
      return;
    }
    showInfoToast({
      title: remote === undefined ? "Fetched all remotes" : `Fetched ${remote}`,
      message: "Remote-tracking branches are up to date.",
      subject
    });
    await load();
  };

  // "…" only until the first answer. A reload (a new Repo object for this
  // repository) keeps the last counts on screen; blanking them flashed every
  // expanded repository during a bulk fetch.
  const pending = loading && refs === null;
  const branchCount = refs?.branches.length;
  const tagCount = refs?.tagCount;
  const remoteCount = refs?.remotes.length;
  const worktreesById = useMemo(
    () => new Map(repo.worktrees.map((w) => [w.id, w])),
    [repo.worktrees]
  );
  // Ranked, not sliced off the top: `repo:refs` arrives by committer date,
  // which spends a six-row budget on whatever moved last rather than on what
  // the user is working in. `branchRelevance` puts the working target's branch
  // first (the pairing is invisible otherwise), then held branches, and drops
  // branches whose upstream is gone to the bottom.
  //
  // Memoized because this component re-renders on every arrow key: the roving
  // cursor is state, and an unmemoized copy-and-sort of a 161-branch list per
  // keystroke is work whose inputs did not move.
  const shownBranches = useMemo(
    () => byRelevance(refs?.branches ?? [], focusedWorktree, BRANCH_SLICE),
    [refs?.branches, focusedWorktree]
  );
  const summary = branchSectionSummary(focusedWorktree);
  /**
   * The collapsed section's counts, in ONE pass — the same pass the refs
   * browser's status filter counts with, so a chip and the filter it opens
   * cannot disagree about how many branches there are.
   */
  const counts = useMemo(
    () => branchStatusCounts(refs?.branches ?? []),
    [refs?.branches]
  );
  /**
   * One header count, as a button that opens the refs browser filtered to it.
   *
   * These used to be spans inside the disclosure button, so a click on "↑2"
   * only folded the section, and nothing in the app could list the two. A
   * button cannot nest in a button, so they are the disclosure's siblings.
   */
  const countChip = (
    status: "ahead" | "behind" | "gone",
    text: string,
    description: string
  ): ReactElement => (
    <button
      className={`ref-section__chip is-${status}`}
      // Fold order when the block runs out of room: gone first (finished
      // work), then behind, and ahead last, the one that says push.
      data-rank={FOLD_RANK[status]}
      aria-label={`Show ${description}`}
      {...hoverTooltip(tip, `${description} — show them`)}
      onClick={(event) => {
        event.stopPropagation();
        setBrowser("branches", status);
      }}
    >
      {text}
    </button>
  );
  const plural = (n: number, noun: string): string =>
    `${n} ${noun}${n === 1 ? "" : "es"}`;
  /**
   * What the +N chip can hold: the counts on screen, in their order. Each
   * fold step draws its own chip (`foldChips`), and the block's step decides
   * which one shows. A click opens the refs browser on Branches, unfiltered,
   * since one chip can hold more than one status.
   */
  const foldable: FoldableChip[] = [
    ...(counts.ahead > 0
      ? [{ rank: FOLD_RANK.ahead, text: `${counts.ahead} ahead` }]
      : []),
    ...(counts.behind > 0
      ? [{ rank: FOLD_RANK.behind, text: `${counts.behind} behind` }]
      : []),
    ...(counts.gone > 0
      ? [{ rank: FOLD_RANK.gone, text: `${counts.gone} gone` }]
      : [])
  ];
  const moreChip = (step: 1 | 2 | 3, folded: string[]): ReactElement => (
    <button
      key={step}
      className="ref-section__chip is-more"
      data-fold={step}
      // Contains the visible "+2" (SC 2.5.3), then what it stands for.
      aria-label={`+${folded.length} more: ${folded.join(", ")}. Show branches`}
      {...hoverTooltip(tip, `${folded.join(" · ")} — show branches`)}
      onClick={(event) => {
        event.stopPropagation();
        tip.hide();
        setBrowser("branches");
      }}
    >
      +{folded.length}
    </button>
  );

  /**
   * "Make this branch the one I am working on", by the cheapest safe route: a
   * branch some worktree already holds is a focus move with no git at all, and
   * only a free branch costs a checkout.
   */
  const activate = async (branch: LocalBranchSummary): Promise<void> => {
    if (activating.current) return;
    const action = branchActivation(branch, focusedWorktree);
    if (action.kind === "none") return;
    if (action.kind === "reveal") {
      onRevealWorktree(action.worktreeId);
      return;
    }
    if (focusedWorktree === null) {
      // Nothing in this repo is the working target, so there is no checkout to
      // move. Offer the branch a worktree of its own instead of silently
      // retargeting some other repo's selection.
      onCreateWorktree(branch.name, false);
      return;
    }
    activating.current = true;
    try {
      await switchTo(focusedWorktree, action.branch);
    } finally {
      activating.current = false;
    }
  };

  /** The checkout half of `activate`, split out so the in-flight flag has one
   *  obvious scope. Every branch list in the app calls the same helper, so the
   *  dirty confirm and the "held elsewhere" recovery cannot drift apart. */
  const switchTo = async (
    target: Worktree,
    branchName: string
  ): Promise<void> => {
    const outcome = await switchWorktreeToBranch({
      repoId: repo.id,
      worktreeId: target.id,
      worktreeLabel: lastSegment(target.path),
      fromBranch: target.branch,
      branch: branchName,
      onRevealWorktree,
      onRefs: setRefs
    });
    if (outcome === "switched") await load();
  };

  /**
   * The row control for "switch the working target onto this branch".
   *
   * Rendered even with nothing to move, rather than hidden: the column these
   * mini actions share stays a column, and a control whose absence is the only
   * explanation teaches nothing. A disabled button still announces its name, so
   * the reason lives in the name — a hover card is pointer-and-focus only, and
   * AT reads the label over it.
   *
   * The card says it too. Chromium does still fire hover events on a disabled
   * form control (only the click-shaped ones are suppressed), so a pointer
   * resting on the greyed-out control gets the same sentence.
   */
  const switchAction = (
    branchName: string,
    onSwitch: () => void
  ): ReactElement => (
    <button
      className="ref-mini-action ref-mini-action--switch"
      aria-label={
        focusedWorktree === null
          ? `Switch to ${branchName} — unavailable, nothing in this repository is the working target`
          : `Switch ${lastSegment(focusedWorktree.path)} to ${branchName}`
      }
      {...hoverTooltip(
        tip,
        focusedWorktree === null
          ? "Select a worktree in this repository first"
          : `Switch ${lastSegment(focusedWorktree.path)} to ${branchName}`
      )}
      disabled={focusedWorktree === null}
      onClick={(event) => {
        event.stopPropagation();
        onSwitch();
      }}
    >
      <SwitchGlyph />
    </button>
  );

  /** A remote row's switch. It shares `activate`'s in-flight flag: Enter
   *  auto-repeats, and `dialogs.ts` queues confirms rather than coalescing
   *  them, so without it a held key stacks identical prompts. */
  const switchToRemote = async (branchName: string): Promise<void> => {
    if (activating.current || focusedWorktree === null) return;
    activating.current = true;
    try {
      await switchTo(focusedWorktree, branchName);
    } finally {
      activating.current = false;
    }
  };

  /** Roving tabindex across the branch rows: one tab stop for the group, arrows
   *  to move inside it, Enter to activate — the keyboard half of double-click,
   *  without which the row would be pointer-only (SC 2.1.1). */
  const onBranchKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    index: number,
    branch: LocalBranchSummary
  ): void => {
    const move = (next: number): void => {
      event.preventDefault();
      event.stopPropagation();
      const clamped = Math.max(0, Math.min(next, shownBranches.length - 1));
      setBranchCursor(clamped);
      const rows = event.currentTarget.parentElement?.children;
      const row = rows?.[clamped];
      if (row instanceof HTMLElement) row.focus();
    };
    if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(shownBranches.length - 1);
    else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void activate(branch);
    }
  };

  return (
    <>
      <RepoChangeRequestSection
        repo={repo}
        now={now}
        focusedWorktree={focusedWorktree}
        onRevealWorktree={onRevealWorktree}
        onCreateWorktree={onCreateWorktree}
        onOpenBrowser={() => setBrowser("changeRequests")}
      />
      <div className="ref-section">
        {/* These are disclosures — they were rendering a rotating caret and no
            `aria-expanded`, so open and closed were indistinguishable to
            anything not looking at the pixels (SC 4.1.2). The Worktrees toggle
            in RepoRow already did this correctly; these two did not. */}
        <SectionHeading
          className={`ref-section__head-wrap${
            summary === null ? "" : " ref-section__head-wrap--on"
          }`}
        >
          <button
            className="ref-section__head"
            aria-expanded={openSections.has("branches")}
            {...steppedTooltip(
              tip,
              `Branches · ${pending ? "…" : (branchCount ?? 0)}`
            )}
            onClick={(event) => {
              event.stopPropagation();
              tip.hide();
              toggleSection("branches");
            }}
          >
            <SectionChevron open={openSections.has("branches")} />
            <SectionGlyph kind="branches" />
            <span className="ref-section__label">Branches</span>
            <span className="ref-section__count">
              {pending ? "…" : (branchCount ?? 0)}
            </span>
            {/* Still part of the disclosure's name; the visible copy sits at
                the far end of the heading, after the counts (below). */}
            {summary !== null && (
              <span className="a11y-sr-only">, {summary}</span>
            )}
          </button>
          {refs !== null &&
            (counts.ahead > 0 || counts.behind > 0 || counts.gone > 0) && (
              <span className="ref-section__chips">
                {/* Words, not arrows: these count BRANCHES, and "on main ↓7"
                    read as "main is 7 commits behind" — the arrows are the
                    commit counts everywhere else (Fork Sync, 3e). */}
                {counts.ahead > 0 &&
                  countChip(
                    "ahead",
                    `${counts.ahead} ahead`,
                    `${plural(counts.ahead, "branch")} with commits to push`
                  )}
                {counts.behind > 0 &&
                  countChip(
                    "behind",
                    `${counts.behind} behind`,
                    `${plural(counts.behind, "branch")} behind the branch they track`
                  )}
                {/* Branches whose upstream was deleted. They rank last in the
                    slice, so without this a repository full of finished work
                    would say nothing about it at the one moment the reader
                    could act — while the section is still collapsed. Not the
                    warning tier ↑/↓ use: gone means the work LANDED, and
                    finished is not a warning. */}
                {counts.gone > 0 &&
                  countChip(
                    "gone",
                    `${counts.gone} gone`,
                    `${plural(counts.gone, "branch")} whose remote branch was deleted`
                  )}
                {foldChips(foldable).map(({ step, folded }) =>
                  moreChip(step, folded)
                )}
              </span>
            )}
          {/* The pair, readable without expanding hundreds of rows — and the
              thing that makes the sidebar agree with the title bar at rest.
              After the counts, at the heading's far end: beside the count it
              read as one phrase with them ("on main 7 behind"), and "93 · 7
              behind" is a share of the 93 (Post-ship 2b). A click here folds
              the section like the rest of the heading; the words reach a
              screen reader through the disclosure's own name. */}
          {summary !== null && (
            <span
              className="ref-section__on"
              aria-hidden="true"
              onClick={(event) => {
                event.stopPropagation();
                toggleSection("branches");
              }}
            >
              <span className="ref-section__on-text">{summary}</span>
            </span>
          )}
        </SectionHeading>
        {openSections.has("branches") && (
          <div className="ref-section__body">
            {/* A nested group, not bare rows: RepoRow opens ONE `role="group"`
                for the repo whose treeitems are level 2, and only treeitems and
                nested groups are valid content inside it. Without this group,
                level-3 branch rows would be a depth jump with no parent and
                would break the level-2 rows' hand-rolled posinset accounting. */}
            <div
              role="group"
              aria-label={`${repo.name} branches`}
              className="ref-branch-list"
            >
              {shownBranches.map((branch, index) => {
                const state = branchFocusState(branch, focusedWorktree);
                const holderId = holderWorktreeId(
                  branch,
                  focusedWorktree?.id ?? null
                );
                // Fall back to the working target when refs names a holder
                // the tree has not listed yet: the two are refreshed
                // independently, and without this the row briefly offers
                // "Create worktree" for a branch that IS checked out.
                const holder =
                  (holderId === null
                    ? undefined
                    : worktreesById.get(holderId)) ??
                  (state === "current" && focusedWorktree !== null
                    ? focusedWorktree
                    : undefined);
                return (
                  <div
                    className={`ref-branch-row is-${state}`}
                    key={branch.fullName}
                    data-nav-anchor={`branch:${repo.id}:${branch.fullName}`}
                    role="treeitem"
                    aria-level={3}
                    aria-posinset={index + 1}
                    aria-setsize={shownBranches.length}
                    // The accessible half of the pairing: it survives without
                    // color, which the accent bar alone does not.
                    {...(state === "current" ? { "aria-current": true } : {})}
                    tabIndex={index === Math.min(branchCursor, shownBranches.length - 1) ? 0 : -1}
                    onFocus={() => setBranchCursor(index)}
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      void activate(branch);
                    }}
                    onKeyDown={(event) => onBranchKeyDown(event, index, branch)}
                  >
                    <span className="refs-branch-icon">
                      <BranchGlyph />
                    </span>
                    <CopyTarget
                      value={branch.name}
                      label={`Copy branch name ${branch.name}`}
                      hint={`${branch.name}\nClick to copy branch name${
                        state === "current"
                          ? ""
                          : "\nDouble-click to work on this branch"
                      }`}
                      className="ref-branch-row__name refs-copyable-name copyable"
                      // The row activates on double-click, and `dblclick`
                      // bubbles past this handler's stopPropagation — without
                      // the deferral, switching branches would also silently
                      // replace the clipboard.
                      deferForDoubleClick
                    >
                      {/* Wrapped, not bare: the wrapper is a flex box, so the name
                          needs to BE a flex item for `text-overflow` to reach it. */}
                      <span className="refs-copyable-name__text">{branch.name}</span>
                    </CopyTarget>
                    <span
                      className={`ref-branch-row__status is-${branch.tracking}`}
                      {...hoverTooltip(tip, trackingLabel(branch))}
                    >
                      {compactTrackingLabel(branch)}
                    </span>
                    {/* The verb the row already performs on double-click, given
                        a control. It was reachable only through a `title`
                        tooltip, so the one visible action on a branch row was
                        the expensive one — build a whole worktree.

                        Free rows only, matching what `branchActivation` can
                        actually do: on the current row a switch is a no-op, and
                        on an occupied one git refuses the second checkout — the
                        chip beside it already offers the answer the reader
                        wanted, which is that worktree. Rendering it anyway also
                        broke the row's own gesture: the sidebar is narrow
                        enough that a fifth control lands under the row's centre
                        point, so the first click of a DOUBLE-click activated it
                        on its own, re-ranked the list, and left the `dblclick`
                        to fire on whichever row had moved underneath. */}
                    {state === "free" &&
                      switchAction(branch.name, () => void activate(branch))}
                    {/* Where on disk is the new fact; the chip says it. */}
                    {holder !== undefined ? (
                      <WorktreeHolderChip
                        holder={holder}
                        here={state === "current"}
                        subject={branch.name}
                        repoName={repo.name}
                        tip={tip}
                        onReveal={onRevealWorktree}
                      />
                    ) : (
                      // The glyph is aria-hidden, so this button has no
                      // content to name it — the label is its only name, and
                      // it has to carry the branch (SC 4.1.2). It announced as
                      // "plus, button" back when the mark was a `+` text node.
                      <button
                        className="ref-mini-action"
                        aria-label={`Create worktree for ${branch.name}`}
                        {...hoverTooltip(tip, "Create worktree")}
                        onClick={(event) => {
                          event.stopPropagation();
                          onCreateWorktree(branch.name, false);
                        }}
                      >
                        <PlusGlyph />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            {error !== null && <div className="ref-section__error">{error}</div>}
            {refs !== null && refs.branches.length === 0 && (
              <div className="ref-section__empty">No local branches.</div>
            )}
            {refs !== null && refs.branches.length > 0 && (
              <button
                className="ref-view-all"
                onClick={(event) => {
                  event.stopPropagation();
                  setBrowser("branches");
                }}
              >
                View all {refs.branches.length} branches…
              </button>
            )}
          </div>
        )}
      </div>

      <div className="ref-section">
        {/* A heading row like the others, so the block's fit test and the
            row's own clip reach it too. */}
        <SectionHeading>
          <button
            className="ref-section__head"
            aria-expanded={openSections.has("tags")}
            {...steppedTooltip(tip, `Tags · ${pending ? "…" : (tagCount ?? 0)}`)}
            onClick={(event) => {
              event.stopPropagation();
              tip.hide();
              toggleSection("tags");
            }}
          >
            <SectionChevron open={openSections.has("tags")} />
            <SectionGlyph kind="tags" />
            <span className="ref-section__label">Tags</span>
            <span className="ref-section__count">
              {pending ? "…" : (tagCount ?? 0)}
            </span>
          </button>
        </SectionHeading>
        {openSections.has("tags") && (
          <div className="ref-section__body">
            {refs?.previewTags.map((tag) => {
              // The publisher has another value for this name (2a): say so
              // on the row, and offer the Tags tab's Take from it.
              const moved = refs.tagMoves?.[tag.name];
              return (
              <div
                className={moved === undefined ? "ref-tag-row" : "ref-tag-row is-moved"}
                key={tag.fullName}
              >
                <span className="refs-tag-icon" aria-hidden="true">
                  <TagGlyph size={11} />
                </span>
                <CopyTarget
                  value={tag.name}
                  label={`Copy tag name ${tag.name}`}
                  hint={`${tag.fullName}\nClick to copy tag name`}
                  className="refs-copyable-name copyable"
                >
                  <span className="refs-copyable-name__text">{tag.name}</span>
                </CopyTarget>
                <small
                  {...hoverTooltip(
                    tip,
                    tag.kind === "annotated"
                      ? `Annotated tag ${tag.objectId.slice(0, 12)} → ${tag.targetType} ${tag.targetId.slice(0, 12)}`
                      : `Lightweight tag → ${tag.targetType} ${tag.targetId.slice(0, 12)}`
                  )}
                >
                  {tag.targetId.slice(0, 7)}
                </small>
                {moved !== undefined && (
                  <button
                    className="ref-tag-moved"
                    aria-label={`${tag.name} moved on ${moved.remote} to ${moved.targetId.slice(0, 7)}. Take ${moved.remote}'s…`}
                    aria-busy={takingTag === tag.name}
                    aria-disabled={takingTag !== null}
                    {...hoverTooltip(
                      tip,
                      `${moved.remote} moved ${tag.name}\n` +
                        `Local: ${tag.targetId.slice(0, 12)}\n` +
                        `${moved.remote}: ${moved.targetId.slice(0, 12)}\n` +
                        `Click to take ${moved.remote}'s. Keep local is in Review.`
                    )}
                    onClick={(event) => {
                      event.stopPropagation();
                      tip.hide();
                      if (takingTag !== null) return;
                      void takeMovedTag(tag, moved);
                    }}
                  >
                    {moved.remote} {moved.targetId.slice(0, 7)}
                  </button>
                )}
                {/* Last in the row, like the branch and remote-branch rows'
                    mini actions: the three lists stack in one panel, so an
                    action parked mid-row breaks the column they share.
                    Rendered only when the handler exists — a button that can
                    never do anything is worse than no button, because its
                    disabled state has no cause the reader can see. */}
                {onLocateTag !== undefined && (
                  <button
                    className="ref-mini-action"
                    /* A disabled control still announces its name, so the
                       name has to carry the reason — a card is pointer-only
                       and AT reads the label over it. The card repeats it for
                       the pointer, which a disabled control still receives. */
                    aria-label={
                      tag.targetType === "commit"
                        ? `Locate tag ${tag.name} in lineage`
                        : `Locate tag ${tag.name} in lineage — unavailable, this tag points at a ${tag.targetType}, not a commit`
                    }
                    {...hoverTooltip(
                      tip,
                      tag.targetType === "commit"
                        ? "Locate tag in lineage"
                        : `This tag points at a ${tag.targetType}, not a commit`
                    )}
                    disabled={tag.targetType !== "commit"}
                    onClick={(event) => {
                      event.stopPropagation();
                      onLocateTag(repo.id, tag);
                    }}
                  >
                    <LocateGlyph />
                  </button>
                )}
              </div>
              );
            })}
            {/* From the stored comparison: no Git ran for this line. Only a
                tag that differs asks for a decision; published-only tags are
                common and wait in the browser. */}
            {refs?.tagAttention !== undefined && (
              <button
                className="ref-tag-attention"
                onClick={(event) => {
                  event.stopPropagation();
                  setBrowser("tags", "all", "all", "differs");
                }}
              >
                <span className="ref-tag-attention__dot" aria-hidden="true" />
                <span className="ref-tag-attention__text">
                  {refs.tagAttention.differs === 1
                    ? `1 tag differs from ${refs.tagAttention.remote}`
                    : `${refs.tagAttention.differs} tags differ from ${refs.tagAttention.remote}`}
                </span>
                <span className="ref-tag-attention__go">Review…</span>
              </button>
            )}
            {error !== null && <div className="ref-section__error">{error}</div>}
            {refs !== null && refs.tagCount === 0 && (
              <div className="ref-section__empty">
                {refs.hiddenTags === undefined ? "No local tags." : "Every local tag is hidden."}
              </div>
            )}
            {refs !== null && refs.tagCount > 0 && (
              <button
                className="ref-view-all"
                onClick={(event) => {
                  event.stopPropagation();
                  setBrowser("tags");
                }}
              >
                View all {refs.tagCount} tags…
              </button>
            )}
            {/* The count above leaves these out, so say where they went: a
                remote's tags hidden by its Tags setting (Remotes tab). */}
            {refs?.hiddenTags !== undefined && (
              <button
                className="ref-view-all ref-view-all--hidden-tags"
                onClick={(event) => {
                  event.stopPropagation();
                  setBrowser("tags", "all", "all", "hidden");
                }}
              >
                {refs.hiddenTags.count} from {refs.hiddenTags.remotes.join(", ")} hidden
              </button>
            )}
            {/* With no tags at all there is nothing to browse, but there is
                still something to do — the browser is where Create tag lives. */}
            {refs !== null && refs.tagCount === 0 && (
              <button
                className="ref-view-all"
                onClick={(event) => {
                  event.stopPropagation();
                  setBrowser("tags");
                }}
              >
                Create a tag…
              </button>
            )}
          </div>
        )}
      </div>

      <div className="ref-section" ref={remotesRef}>
        <SectionHeading>
          <button
            className="ref-section__head"
            aria-expanded={openSections.has("remotes")}
            {...steppedTooltip(
              tip,
              `Remotes · ${pending ? "…" : (remoteCount ?? 0)}`
            )}
            onClick={(event) => {
              event.stopPropagation();
              tip.hide();
              toggleSection("remotes");
            }}
          >
            <SectionChevron open={openSections.has("remotes")} />
            <SectionGlyph kind="remotes" />
            <span className="ref-section__label">Remotes</span>
            <span className="ref-section__count">
              {pending ? "…" : (remoteCount ?? 0)}
            </span>
          </button>
          <button
            className="ref-fetch-all"
            aria-label={`Fetch all remotes for ${repo.name}`}
            aria-busy={fetching === "*"}
            {...hoverTooltip(tip, "Fetch all remotes and prune deleted branches")}
            /* `disabled` stays for the static case (there is nothing to fetch),
               but NOT for the in-flight one: Chromium blurs an element the
               moment it becomes disabled, so a fetch started from the keyboard
               threw focus to <body> until it returned (SC 2.4.3). Busy is
               aria-disabled, which says the same thing and keeps the button
               focusable — same fix as .wt-refresh in RepoRow. */
            disabled={(refs?.remotes.length ?? 0) === 0}
            aria-disabled={fetching !== null || (refs?.remotes.length ?? 0) === 0}
            onClick={(event) => {
              event.stopPropagation();
              if (fetching !== null) return;
              void fetchRemote();
            }}
          >
            <RefreshGlyph />
          </button>
        </SectionHeading>
        {openSections.has("remotes") && (
          <div className="ref-section__body">
            {refs?.remotes.map((remote) => {
              const open = openRemotes.has(remote.name);
              // Where it lives, said in words rather than left for the user to
              // read out of a URL. The `title` this replaces was the raw fetch
              // URL and rendered as the OS tooltip, two styles away from every
              // other card in this column.
              const where = remoteWhere(remote.fetchUrl);
              const webUrl = remoteWebUrl(remote.fetchUrl, forgeNaming.overrides);
              const urlLines = remoteUrlLines(remote);
              const forkOffer =
                remote.name === "origin"
                  ? originForkOffer(
                      remote.fetchUrl,
                      repo.identity,
                      forgeNaming.overrides
                    )
                  : null;
              return (
                <div
                  className="ref-remote"
                  key={remote.name}
                  data-remote={remote.name}
                >
                  <div className="ref-remote__row">
                    <button
                      className="ref-remote__main"
                      aria-expanded={open}
                      {...hoverTooltip(
                        tip,
                        <span className="ref-remote__tip">
                          <strong>{where}</strong>
                          {urlLines.map((line) => (
                            <span key={line.label}>
                              {urlLines.length > 1 && `${line.label}: `}
                              {line.url}
                            </span>
                          ))}
                        </span>
                      )}
                      onClick={(event) => {
                        event.stopPropagation();
                        setOpenRemotes((previous) => {
                          const next = new Set(previous);
                          if (next.has(remote.name)) next.delete(remote.name);
                          else next.add(remote.name);
                          return next;
                        });
                      }}
                    >
                      <SectionChevron open={open} />
                      <span>{remote.name}</span>
                      {/* Declared in the refs browser: PwrGit pushes origin's
                          default branch here when it moves. */}
                      {remote.mirror === true && (
                        <span className="ref-remote__mirror">mirror</span>
                      )}
                      {/* The read-only fact belongs to a REMOTE, and this is
                          the remote it is about — `origin` is what `git push`
                          uses and what the repo row's mark is really saying.
                          Only here: `upstream` being unwritable is the normal
                          shape of a fork, not news. */}
                      {remote.name === "origin" &&
                        repo.identity !== undefined && (
                          <NoPushMark
                            identity={repo.identity}
                            size={11}
                            // Inside this button, so its words would be spliced
                            // into the button's own name. The fork control
                            // beside it is where they are said out loud.
                            decorative
                          />
                        )}
                      <small>
                        {remote.name === "origin"
                          ? "default"
                          : remote.name === "upstream"
                            ? "upstream"
                            : `${remote.branchCount} refs`}
                      </small>
                    </button>
                    {/* Per remote, because the repo row above can only
                        carry a count: this is where a checkout that pushes
                        to one forge and mirrors to another says which is
                        which. Silent for a remote no product claims. */}
                    {forgeChipsFor(remote)}
                    {/* A direct action rather than a menu holding one item.
                        Offered whenever `origin` is on a forge, without first
                        asking the forge whether a fork already exists: that
                        answer costs a round trip per row, and the dialog
                        resolves it anyway — it says "Switch origin to my fork"
                        instead of "Fork" when the fork is already there. The
                        forge's push answer only sets how loud it is; see
                        `originForkOffer`. */}
                    {forkOffer !== null && (
                      <button
                        type="button"
                        className={`ref-mini-action${
                          forkOffer.urgent ? " ref-mini-action--fork" : ""
                        }`}
                        // The constraint and the verb in one name: the mark
                        // beside it is `aria-hidden` inside the disclosure
                        // button, so this is where the fact is said out loud.
                        aria-label={
                          forkOffer.urgent
                            ? `You can't push to ${forkOffer.nameWithOwner}. Fork it and point origin at your fork`
                            : `Fork ${forkOffer.nameWithOwner} and point origin at your fork`
                        }
                        {...hoverTooltip(
                          tip,
                          `Fork ${forkOffer.nameWithOwner} — origin moves to your copy, the original is kept as upstream`
                        )}
                        onClick={(event) => {
                          event.stopPropagation();
                          tip.hide();
                          onFork();
                        }}
                      >
                        <GitForkIcon size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="ref-mini-action"
                      aria-label={`Fetch ${remote.name}`}
                      aria-busy={fetching === remote.name}
                      {...hoverTooltip(tip, `Fetch ${remote.name} and prune deleted branches`)}
                      /* Busy, not unavailable — see .ref-fetch-all above. */
                      aria-disabled={fetching !== null}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (fetching !== null) return;
                        void fetchRemote(remote.name);
                      }}
                    >
                      <RefreshGlyph />
                    </button>
                  </div>
                  {open && (
                    <div className="ref-remote__branches">
                      {/* What the remote actually IS, before the refs it
                          carries. Expanding a remote used to jump straight to
                          branch names, so the two things a person opens a
                          remote to check — how git reaches it, and the URL
                          that is configured — were nowhere on screen: the URL
                          lived only in a `title` on the row above, which is
                          the OS tooltip rather than one of ours. */}
                      <div className="ref-remote__info">
                        {/* Wire and web link share the line: both are one
                            short phrase, and the link repeated on its own row
                            per remote reads louder than the refs below it. */}
                        <div className="ref-remote__info-head">
                          <span className="ref-remote__wire">{where}</span>
                          {webUrl !== null && (
                            <button
                              type="button"
                              className="ref-remote__open"
                              {...hoverTooltip(tip, `Open ${webUrl}`)}
                              onClick={(event) => {
                                event.stopPropagation();
                                tip.hide();
                                void dispatch("shell:openExternal", {
                                  url: webUrl
                                });
                              }}
                            >
                              Open on the web
                            </button>
                          )}
                        </div>
                        {urlLines.map((line) => (
                          <span className="ref-remote__url" key={line.label}>
                            {urlLines.length > 1 && (
                              <span className="ref-remote__url-label">
                                {line.label}
                              </span>
                            )}
                            {/* Copyable rather than selectable: this is the
                                string people paste into a terminal, and a
                                sidebar row is a bad place to drag-select. */}
                            <CopyTarget
                              value={line.url}
                              label={`${remote.name} ${line.label.toLowerCase()} URL`}
                            >
                              <span className="ref-remote__url-text">
                                {line.url}
                              </span>
                            </CopyTarget>
                          </span>
                        ))}
                      </div>
                      {remote.previewBranches.map((branch) => {
                        const local = localBranchForRemote(refs, branch);
                        const checkedOutId = local?.checkedOutWorktreeIds[0];
                        return (
                          <div
                            className="ref-remote-branch-row"
                            key={branch.fullName}
                          >
                            <span className="refs-branch-icon">
                              <BranchGlyph />
                            </span>
                            <CopyTarget
                              value={branch.name}
                              label={`Copy branch name ${branch.name}`}
                              hint={`${branch.qualifiedName}\nClick to copy branch name`}
                              className="refs-copyable-name copyable"
                            >
                              <span className="refs-copyable-name__text">
                                {branch.name}
                              </span>
                            </CopyTarget>
                            {branch.name === remote.defaultBranch && (
                              <small>default</small>
                            )}
                            {/* A fetched branch with no local counterpart is
                                exactly the case "switch me to it" is for, and
                                it was the one row in the app with no switch at
                                all. `git switch <short name>` DWIMs the local
                                tracking branch into existence, so this costs a
                                checkout and no directory. A branch some
                                worktree already holds resolves to that
                                worktree instead — see `switchWorktreeToBranch`. */}
                            {checkedOutId === undefined &&
                              switchAction(branch.name, () =>
                                void switchToRemote(branch.name)
                              )}
                            <button
                              className="ref-mini-action"
                              aria-label={
                                checkedOutId !== undefined
                                  ? `Show worktree checked out at ${branch.name}`
                                  : local !== undefined
                                    ? `Create worktree from local branch ${local.name}`
                                    : `Create a local branch and worktree from ${branch.qualifiedName}`
                              }
                              {...hoverTooltip(
                                tip,
                                checkedOutId !== undefined
                                  ? "Show checked-out worktree"
                                  : local !== undefined
                                    ? "Create worktree from local branch"
                                    : "Create a local branch in a new worktree"
                              )}
                              onClick={(event) => {
                                event.stopPropagation();
                                if (checkedOutId !== undefined) {
                                  onRevealWorktree(checkedOutId);
                                } else if (local !== undefined) {
                                  onCreateWorktree(local.name, false);
                                } else {
                                  onCreateWorktree(
                                    branch.name,
                                    true,
                                    branch.fullName
                                  );
                                }
                              }}
                            >
                              {checkedOutId === undefined ? (
                                <PlusGlyph />
                              ) : (
                                /* The graph's ref chips draw this same house
                                   for "checked out in a worktree", and this
                                   button opens that worktree. */
                                <CheckoutGlyph />
                              )}
                            </button>
                          </div>
                        );
                      })}
                      {remote.branchCount === 0 && (
                        <div className="ref-section__empty">No fetched branches.</div>
                      )}
                      {/* The preview is the newest handful, not the whole
                          remote — say so, rather than letting six rows read as
                          "this remote has six branches". */}
                      {remote.branchCount > remote.previewBranches.length && (
                        <button
                          className="ref-view-all"
                          onClick={(event) => {
                            event.stopPropagation();
                            setBrowser("remotes");
                          }}
                        >
                          View all {remote.branchCount} branches on {remote.name}…
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {error !== null && <div className="ref-section__error">{error}</div>}
            {refs !== null && refs.remotes.length === 0 && (
              <div className="ref-section__empty">No remotes configured.</div>
            )}
            {refs !== null && (
              <button
                className="ref-view-all"
                onClick={(event) => {
                  event.stopPropagation();
                  setBrowser("remotes");
                }}
              >
                Manage remotes and remote branches…
              </button>
            )}
          </div>
        )}
      </div>

      {browser !== null && (refs !== null || browser.tab === "worktrees") && (
        <RepoRefsModal
          onLocateTag={onLocateTag}
          repo={repo}
          refs={refs ?? NO_REFS}
          focusedWorktree={focusedWorktree}
          now={now}
          initialTab={browser.tab}
          initialStatus={browser.status}
          initialWorktreeStatus={browser.worktreeStatus}
          initialTagFilter={browser.tagFilter ?? "all"}
          onRemoveWorktree={onRemoveWorktree}
          onFork={onFork}
          onPruneWorktrees={
            onPruneWorktrees === undefined
              ? undefined
              : () => {
                  setBrowserState(null);
                  onPruneWorktrees();
                }
          }
          onCleanUpBranches={
            onCleanUpBranches === undefined
              ? undefined
              : () => {
                  // The browser is a modal too; the dialog replaces it.
                  setBrowserState(null);
                  onCleanUpBranches();
                }
          }
          onRefresh={load}
          onRevealWorktree={onRevealWorktree}
          onCreateWorktree={onCreateWorktree}
          onClose={() => setBrowserState(null)}
        />
      )}
      {sshRecovery !== null && (
        <SshRemoteRecoveryDialog
          worktreeId={sshRecovery.worktreeId}
          operation="fetch"
          recovery={sshRecovery.recovery}
          onClose={() => setSshRecovery(null)}
          onChanged={() => {
            setSshRecovery(null);
            void load();
          }}
        />
      )}
      {tip.tooltipNode}
    </>
  );
}
