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
import { hoverIntentHandlers, useHoverIntent } from "../../lib/hoverIntent";
import { currentPlatform, displayPath, pathTail } from "../../lib/platform";
import { dispatch } from "../../lib/pwrgit";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { CopyIcon } from "../graph/CommitContextCard";
import { revealLabel, revealPath } from "../shell/reveal";
import { ForgeMark } from "./ForgeMark";
import {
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
  onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => void;
  onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => void;
  /** A press is for the trigger's own action (select, expand, drag), never
   *  for the card: it drops a pending card and closes an open one, so the
   *  card can't land over the next thing the pointer goes for. */
  onPointerDown: () => void;
};

/** Pointer handlers for one repository's trigger: its name in the index
 *  rail, or its name in the tree. `beforeShow` closes the trigger's own quick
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
 * A pointer affordance only, like PwrAgnt's: its buttons skip the Tab order
 * and every verb on it is also on the repository's ⋮ menu. It opens through
 * the shared hover-intent gate, never on focus, because a keyboard walk down
 * the index would otherwise open a card per name.
 *
 * The remotes and other checkouts are read on open (`repo:projectCard`),
 * never per row: the card shows what the row already knows at once and fills
 * in when main answers.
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
  const tip = useViewportTooltip("pr-status-card project-card", {
    interactive: true,
    label: "Project"
  });
  const intent = useHoverIntent();
  const latest = useRef({ repos, onJump, onConsolidate });
  latest.current = { repos, onJump, onConsolidate };
  const shown = useRef<{ repoId: string; trigger: HTMLElement } | null>(null);
  const answers = useRef(new Map<string, ProjectCardInfo>());

  useEffect(() => {
    if (tip.visible) return undefined;
    const closed = shown.current;
    shown.current = null;
    if (closed !== null) intent.cardClosed(closed.trigger);
    return undefined;
  }, [tip.visible, intent]);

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

  const open = (repoId: string, target: HTMLElement): void => {
    const repo = latest.current.repos.find((candidate) => candidate.id === repoId);
    if (repo === undefined) return;
    // Beside the trigger, never over it: anchored at its right edge, the card
    // opens to the right (over the tree from the index, over the main pane
    // from a tree row), so it never hides the rows the pointer travels.
    const rect = target.getBoundingClientRect();
    if (!cardFitsBeside(rect.right, window.innerWidth)) return;
    const anchor = { x: rect.right, y: rect.top };
    if (!tip.show(target, body(repo, answers.current.get(repoId) ?? null), anchor)) return;
    shown.current = { repoId, trigger: target };
    void dispatch("repo:projectCard", { repoId }).then((result) => {
      if (!result.ok) return;
      answers.current.set(repoId, result.value);
      if (shown.current?.repoId !== repoId) return;
      const now = latest.current.repos.find((candidate) => candidate.id === repoId);
      if (now !== undefined) tip.update(body(now, result.value));
    });
  };

  // Rows hold on to `trigger` across renders (the tree's rows are memoized),
  // so it is stable and reads everything it needs at event time.
  const live = useRef({ tip, intent, open });
  live.current = { tip, intent, open };
  const trigger = useCallback(
    (repoId: string, beforeShow?: () => void): ProjectCardTriggers => {
      const handlers = () => {
        const { tip: card, intent: gate } = live.current;
        return hoverIntentHandlers({
          intent: gate,
          show: (target) => {
            beforeShow?.();
            live.current.open(repoId, target);
          },
          hide: card.hide,
          card: { hideFrom: card.hideFrom, blurFrom: card.blurFrom }
        });
      };
      return {
        onMouseEnter: (event) => {
          const target = event.currentTarget;
          // Back onto the trigger whose card is waiting out its grace: keep it.
          if (live.current.tip.visible && shown.current?.trigger === target) {
            handlers().showNow(target);
          } else {
            handlers().onMouseEnter(target);
          }
        },
        onMouseLeave: (event) => handlers().onMouseLeave(event),
        onPointerDown: () => handlers().leave()
      };
    },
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
                    <MergeGlyph />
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

/** Lucide `git-merge`: two checkouts becoming one. */
export function MergeGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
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
  );
}
