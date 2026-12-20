import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode
} from "react";
import type { ProjectCardInfo, Repo } from "@pwrgit/shared";
import { copyText } from "../../lib/copyText";
import { FolderGlyph } from "../../lib/FolderGlyph";
import {
  type BridgedHoverCard,
  createHoverCardBridge
} from "../../lib/hoverCardBridge";
import { syncSharedHoverCard } from "../../lib/hoverIntent";
import { currentPlatform, displayPath, pathTail } from "../../lib/platform";
import { dispatch } from "../../lib/pwrgit";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { CopyIcon } from "../graph/CommitContextCard";
import { revealLabel, revealPath } from "../shell/reveal";
import { ForgeMark } from "./ForgeMark";
import {
  PROJECT_CARD_HOVER_DELAY_MS,
  cardFitsBeside,
  checkoutStateLabel,
  consolidateOffer,
  remoteStateLabel,
  splitCardPath
} from "./project-card";

/** What a consolidate row asks the sidebar to open. */
export type ConsolidateRequest = {
  repoId: string;
  /** The other checkouts of the project; the dialog asks which when several. */
  others: readonly string[];
  /** The checkout that stays, when the card already knows. */
  keptId: string | null;
};

export type ProjectCardTriggers = {
  /** Returns true when the project card handles hover for this trigger (so a
   *  plain truncated-name tooltip should stand down). */
  onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => boolean;
  onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => void;
  /** A press is for the trigger's own action (select, expand, drag), never
   *  for the card: it drops a pending card and closes an open one, so the
   *  card can't land over the next thing the pointer goes for. */
  onPointerDown: () => void;
};

/** Pointer handlers for one repository's trigger: its name in the index
 *  rail, or its row in the tree. `beforeShow` closes the trigger's own quick
 *  tooltip, which the card replaces. Stable across renders. */
export type ProjectCardTrigger = (
  repoId: string,
  beforeShow?: () => void
) => ProjectCardTriggers;

export type ProjectCardHost = {
  trigger: ProjectCardTrigger;
  tooltipNode: ReactNode;
};

/**
 * The project card: PwrAgnt's `ProjectHeaderCard` recipe in PwrGit's PR-card
 * frame. One card for the index rail and the tree's repository rows, so a
 * sweep down either swaps cards instead of stacking them.
 *
 * Mirrors PwrAgnt's `ProjectHeaderCardHost` + `HoverCardBridge`:
 * - Opens beside its sidebar region (`.repo-index` for index names,
 *   `.pane--sidebar` for tree rows), vertically level with the trigger, with a
 *   horizontal hover bridge across the gap. Never clamps back over the rows.
 * - Waits `PROJECT_CARD_HOVER_DELAY_MS` (600ms) on cold hover, with no
 *   post-close warm window; swaps between triggers after a 150ms rest when a
 *   card is already open unless the pointer is heading toward the open card
 *   (safe triangle).
 * - Dismisses both pending and open cards on clicks/right-clicks outside the
 *   card, drags, window resize/blur, Escape, and (for pending opens) scroll.
 * - Pointer-only, never on focus, and reads remotes/checkouts on open only.
 * Design: `design/Project Card, Mirrors and Consolidation - UX Review.dc.html`,
 * turns 1 and 4.
 */
export function useProjectCard({
  repos,
  platform = currentPlatform(),
  onJump,
  onConsolidate
}: {
  repos: readonly Repo[];
  platform?: string;
  onJump: (repoId: string) => void;
  onConsolidate: (request: ConsolidateRequest) => void;
}): ProjectCardHost {
  const [bridge] = useState(() => createHoverCardBridge());
  const latest = useRef({ repos, onJump, onConsolidate });
  latest.current = { repos, onJump, onConsolidate };
  const shown = useRef<{ repoId: string; trigger: HTMLElement } | null>(null);
  const pending = useRef<number | undefined>(undefined);
  const dragging = useRef(false);
  const activeListeners = useRef<(() => void) | null>(null);
  const pointerListeners = useRef<(() => void) | null>(null);
  const answers = useRef(new Map<string, ProjectCardInfo>());
  const reqSeq = useRef(0);
  const latestAppliedSeq = useRef(new Map<string, number>());

  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: () => undefined });

  const sidebarRegionRect = (target: HTMLElement) => {
    const region =
      target.closest(".repo-index") ??
      target.closest(".pane--sidebar") ??
      target;
    const rect = region.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom
    };
  };

  const tip = useViewportTooltip("pr-status-card project-card", {
    interactive: true,
    trackVisibility: false,
    label: "Project",
    placement: "beside",
    getAnchorRect: sidebarRegionRect,
    manualLeave: true,
    onPointerWithin: (within) => {
      if (within) bridge.enterCard(bridgeCardRef.current);
      else if (shown.current !== null) bridge.leaveCard(bridgeCardRef.current);
    },
    onHide: () => {
      const closed = shown.current;
      shown.current = null;
      bridge.hidden(bridgeCardRef.current);
      if (closed !== null) syncSharedHoverCard(bridgeCardRef.current, null);
      syncActiveListeners();
    }
  });

  const cancelPending = (): boolean => {
    if (pending.current === undefined) return false;
    window.clearTimeout(pending.current);
    pending.current = undefined;
    return true;
  };

  const dismiss = (): void => {
    cancelPending();
    if (shown.current !== null || tip.visible) {
      tip.hide();
    } else {
      bridge.hidden(bridgeCardRef.current);
    }
    syncActiveListeners();
  };

  const syncActiveListeners = (): void => {
    const isVisible = shown.current !== null;
    if (isVisible) {
      if (pointerListeners.current === null) {
        const track = (event: MouseEvent): void => {
          bridge.pointerMoved(
            { x: event.clientX, y: event.clientY },
            performance.now()
          );
        };
        document.addEventListener("mousemove", track, { capture: true, passive: true });
        document.addEventListener("mouseover", track, { capture: true, passive: true });
        pointerListeners.current = () => {
          document.removeEventListener("mousemove", track, { capture: true });
          document.removeEventListener("mouseover", track, { capture: true });
        };
      }
    } else if (pointerListeners.current !== null) {
      pointerListeners.current();
      pointerListeners.current = null;
    }

    const active = pending.current !== undefined || isVisible;
    if (!active) {
      activeListeners.current?.();
      activeListeners.current = null;
      return;
    }
    if (activeListeners.current !== null) return;
    const onPointerOrContext = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && tip.getElement()?.contains(target) === true) {
        return;
      }
      dismiss();
    };
    const cancelPendingAndResumeGrace = (): void => {
      if (cancelPending() && shown.current !== null) {
        bridge.leaveTrigger(bridgeCardRef.current);
      }
      syncActiveListeners();
    };
    const onScroll = (): void => {
      cancelPendingAndResumeGrace();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      cancelPendingAndResumeGrace();
    };
    const onDismissEvent = (): void => {
      cancelPendingAndResumeGrace();
    };
    const onWindowExit = (): void => {
      dismiss();
    };
    document.addEventListener("pointerdown", onPointerOrContext, { capture: true });
    document.addEventListener("contextmenu", onPointerOrContext, { capture: true });
    window.addEventListener("scroll", onScroll, { capture: true });
    window.addEventListener("resize", onWindowExit);
    window.addEventListener("blur", onWindowExit);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pwrgit:dismiss-hover-tooltips", onDismissEvent);
    activeListeners.current = () => {
      document.removeEventListener("pointerdown", onPointerOrContext, { capture: true });
      document.removeEventListener("contextmenu", onPointerOrContext, { capture: true });
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onWindowExit);
      window.removeEventListener("blur", onWindowExit);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pwrgit:dismiss-hover-tooltips", onDismissEvent);
    };
  };

  bridgeCardRef.current.hide = () => {
    cancelPending();
    tip.hide();
    syncActiveListeners();
  };
  bridgeCardRef.current.getRect = () => {
    const el = tip.getElement();
    if (el === null) return undefined;
    const rect = el.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom
    };
  };
  bridgeCardRef.current.showsFor = (candidate) => shown.current?.trigger === candidate;

  // Suppress opens during native drags and tear down on unmount.
  useEffect(() => {
    const onDragStart = (): void => {
      dragging.current = true;
      live.current.dismiss();
    };
    const onDragEnd = (): void => {
      dragging.current = false;
    };
    document.addEventListener("dragstart", onDragStart, { capture: true });
    document.addEventListener("dragend", onDragEnd, { capture: true });
    document.addEventListener("drop", onDragEnd, { capture: true });
    window.addEventListener("blur", onDragEnd);
    return () => {
      document.removeEventListener("dragstart", onDragStart, { capture: true });
      document.removeEventListener("dragend", onDragEnd, { capture: true });
      document.removeEventListener("drop", onDragEnd, { capture: true });
      window.removeEventListener("blur", onDragEnd);
      live.current.dismiss();
      bridge.reset();
    };
  }, [bridge]);

  const body = (repo: Repo, info: ProjectCardInfo | null): ReactNode => (
    <ProjectCardBody
      repo={repo}
      info={info}
      platform={platform}
      onDone={tip.hide}
      onJump={(id) => {
        tip.hide();
        latest.current.onJump(id);
      }}
      onConsolidate={(request) => {
        tip.hide();
        latest.current.onConsolidate(request);
      }}
    />
  );

  const open = (
    repoId: string,
    target: HTMLElement,
    beforeShow?: () => void
  ): void => {
    const dismissStale = (): void => {
      if (shown.current !== null && shown.current.trigger !== target) {
        dismiss();
      }
    };
    if (!target.isConnected || dragging.current) {
      dismissStale();
      return;
    }
    const repo = latest.current.repos.find((candidate) => candidate.id === repoId);
    if (repo === undefined) {
      dismissStale();
      return;
    }
    // Beside the trigger's sidebar region, never over it: `.repo-index` for
    // index names, `.pane--sidebar` for tree rows. If there is no room to the
    // right, stay shut so placement never clamps back over the rows — and
    // dismiss any previous card whose grace was cancelled on enter.
    const region = sidebarRegionRect(target);
    if (!cardFitsBeside(region.right, window.innerWidth)) {
      dismissStale();
      return;
    }
    beforeShow?.();
    if (!tip.show(target, body(repo, answers.current.get(repoId) ?? null))) {
      dismissStale();
      return;
    }
    shown.current = { repoId, trigger: target };
    bridge.shown(bridgeCardRef.current);
    bridge.keep(bridgeCardRef.current);
    syncSharedHoverCard(bridgeCardRef.current, () => live.current.dismiss());
    syncActiveListeners();
    const seq = ++reqSeq.current;
    void dispatch("repo:projectCard", { repoId }).then((result) => {
      if (!result.ok) return;
      // Fence out-of-order IPC replies so an older request never overwrites a
      // newer one in cache or on screen.
      if ((latestAppliedSeq.current.get(repoId) ?? 0) > seq) return;
      latestAppliedSeq.current.set(repoId, seq);
      const prev = answers.current.get(repoId);
      answers.current.set(repoId, result.value);
      if (shown.current?.repoId !== repoId) return;
      if (
        prev === undefined &&
        result.value.checkouts.length === 0 &&
        !result.value.remotes.some((remote) => remote.forge !== undefined)
      ) {
        return;
      }
      const now = latest.current.repos.find((candidate) => candidate.id === repoId);
      if (now !== undefined) tip.update(body(now, result.value));
    });
  };

  // Rows hold on to `trigger` across renders (the tree's rows are memoized),
  // so it is stable and reads everything it needs at event time.
  const live = useRef({
    tip,
    bridge,
    open,
    dismiss,
    cancelPending,
    syncActiveListeners
  });
  live.current = {
    tip,
    bridge,
    open,
    dismiss,
    cancelPending,
    syncActiveListeners
  };

  const trigger = useCallback(
    (repoId: string, beforeShow?: () => void): ProjectCardTriggers => ({
      onMouseEnter: (event) => {
        if (dragging.current) return true;
        const target = event.currentTarget;
        const canOpen =
          latest.current.repos.some((candidate) => candidate.id === repoId) &&
          cardFitsBeside(sidebarRegionRect(target).right, window.innerWidth);
        live.current.cancelPending();
        const wait = live.current.bridge.enterTrigger(
          bridgeCardRef.current,
          target,
          PROJECT_CARD_HOVER_DELAY_MS
        );
        if (wait === 0) return canOpen;
        pending.current = window.setTimeout(() => {
          pending.current = undefined;
          // If the pointer is still actively aiming at another open project
          // card, don't let a crossed trigger steal it.
          if (
            shown.current !== null &&
            shown.current.trigger !== target &&
            live.current.bridge.isAimingAtVisible(bridgeCardRef.current)
          ) {
            // Resume leave grace so the open card closes if the pointer stops
            // here rather than reaching it.
            live.current.bridge.leaveTrigger(bridgeCardRef.current);
            live.current.syncActiveListeners();
            return;
          }
          live.current.open(repoId, target, beforeShow);
          live.current.syncActiveListeners();
        }, wait);
        live.current.syncActiveListeners();
        return canOpen;
      },
      onMouseLeave: (event) => {
        live.current.cancelPending();
        if (shown.current === null) {
          live.current.syncActiveListeners();
          return;
        }
        const to = event.relatedTarget;
        const cardEl = live.current.tip.getElement();
        if (to instanceof Node && cardEl?.contains(to) === true) {
          return;
        }
        const box = cardEl?.getBoundingClientRect();
        const edges = sidebarRegionRect(shown.current.trigger);
        if (
          box !== undefined &&
          box.width > 0 &&
          edges.right > edges.left &&
          box.left < edges.right &&
          box.right > edges.left
        ) {
          live.current.dismiss();
          return;
        }
        live.current.bridge.leaveTrigger(bridgeCardRef.current);
      },
      onPointerDown: () => {
        live.current.dismiss();
      }
    }),
    []
  );

  return { trigger, tooltipNode: tip.tooltipNode };
}

export function ProjectCardBody({
  repo,
  info,
  platform,
  onDone,
  onJump,
  onConsolidate
}: {
  repo: Repo;
  /** Null until main answers `repo:projectCard`. */
  info: ProjectCardInfo | null;
  platform: string;
  onDone: () => void;
  onJump: (repoId: string) => void;
  onConsolidate: (request: ConsolidateRequest) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const path = displayPath(repo.path, platform);
  const parts = splitCardPath(path);
  const primary = repo.worktrees.find((worktree) => worktree.isPrimary);
  const worktrees = repo.worktrees.length;
  const forgeRemotes = (info?.remotes ?? []).filter((remote) => remote.forge !== undefined);
  const checkouts = info?.checkouts ?? [];
  const here = { id: repo.id, worktrees };
  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">Project</span>
      </div>
      <div className="pr-status-card__title">{repo.name}</div>
      <div className="project-card__path">
        <span className="project-card__path-head" aria-hidden="true">
          {parts.head}
        </span>
        <span className="project-card__path-tail" aria-hidden="true">
          {parts.tail}
        </span>
        <span className="a11y-sr-only">{path}</span>
      </div>
      {primary !== undefined && primary.branch !== "" && (
        <div className="project-card__branch">
          <span className="project-card__branch-name">{primary.branch}</span>
          <span className="project-card__branch-count">
            {` · ${worktrees} ${worktrees === 1 ? "worktree" : "worktrees"}`}
          </span>
        </div>
      )}
      {/* Pointer shortcuts, out of the Tab order like PwrAgnt's: the
          keyboard reaches the same verbs from the repository's ⋮ menu. */}
      <div className="project-card__actions" aria-hidden="true">
        <button
          type="button"
          tabIndex={-1}
          className="project-card__action"
          onClick={() => {
            onDone();
            revealPath(repo.path);
          }}
        >
          <FolderGlyph size={13} />
          {revealLabel(platform)}
        </button>
        <button
          type="button"
          tabIndex={-1}
          className="project-card__action"
          onClick={() => {
            void copyText(repo.path).then(() => {
              setCopied(true);
              window.clearTimeout(copiedTimer.current);
              copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          <CopyIcon />
          {copied ? "Copied" : "Copy Path"}
        </button>
      </div>
      {forgeRemotes.length > 0 && (
        <div className="project-card__section" aria-hidden="true">
          <span className="pr-status-card__section-title project-card__section-title">
            Remotes
          </span>
          {forgeRemotes.map((remote) => {
            const forge = remote.forge;
            if (forge === undefined) return null;
            const state = remoteStateLabel(remote);
            const tone =
              remote.mirrorState?.kind === "diverged"
                ? " project-card__target-state--warn"
                : remote.mirrorState?.kind === "in_sync"
                  ? " project-card__target-state--ok"
                  : "";
            return (
              <button
                key={remote.name}
                type="button"
                tabIndex={-1}
                className="project-card__target"
                onClick={() => {
                  onDone();
                  void dispatch("shell:openExternal", { url: forge.url });
                }}
              >
                <ForgeMark kind={forge.host} size={14} />
                <span className="project-card__target-name">{forge.nameWithOwner}</span>
                <span className={`project-card__target-state${tone}`}>{state}</span>
              </button>
            );
          })}
        </div>
      )}
      {checkouts.length > 0 && (
        <div className="project-card__section" aria-hidden="true">
          <span className="pr-status-card__section-title project-card__section-title">
            Also checked out at
          </span>
          {checkouts.map((checkout) => {
            const offer = consolidateOffer(here, checkout, platform);
            return (
              <div key={checkout.repoId} className="project-card__checkout">
                <button
                  type="button"
                  tabIndex={-1}
                  className="project-card__target"
                  onClick={() => onJump(checkout.repoId)}
                >
                  <FolderGlyph size={14} />
                  <span className="project-card__target-name">
                    {pathTail(checkout.path, 2, platform)}
                  </span>
                  <span
                    className={`project-card__target-state${
                      checkout.relation === "diverged"
                        ? " project-card__target-state--warn"
                        : ""
                    }`}
                  >
                    {checkoutStateLabel(checkout)}
                  </span>
                </button>
                {offer !== null && (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="project-card__target project-card__target--consolidate"
                    onClick={() =>
                      onConsolidate({
                        repoId: repo.id,
                        others: [checkout.repoId],
                        keptId: offer.keptId
                      })
                    }
                  >
                    <svg
                      width={14}
                      height={14}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <circle cx="18" cy="18" r="3" />
                      <circle cx="6" cy="6" r="3" />
                      <path d="M6 21V9a9 9 0 0 0 9 9" />
                    </svg>
                    <span className="project-card__target-name">{offer.label}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
