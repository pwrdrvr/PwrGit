import { useRef } from "react";
import type { AutomaticSyncPause } from "@pwrgit/shared";
import {
  pinnableTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import {
  PAUSE_MANUAL_SYNC_NOTE,
  cpuSecondsLabel,
  pauseCommandLabel,
  pauseOperationLabel
} from "./automatic-sync-pauses";

/** Lucide `pause`, stroked like the row's other marks. */
export function PauseGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="14" y="4" width="4" height="16" rx="1" />
      <rect x="6" y="4" width="4" height="16" rx="1" />
    </svg>
  );
}

export function pausedAtLabel(pausedAtMs: number): string {
  return new Date(pausedAtMs).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

export function SyncPauseCard({
  pause,
  onResume
}: {
  pause: AutomaticSyncPause;
  onResume: () => void;
}) {
  const manual = pause.source === "manual";
  return (
    <div className="sync-pause-card">
      <strong>Scheduled sync paused</strong>
      <p>
        {manual
          ? "Timed fetch and pull skip this repository until you resume. "
          : "Git used significant CPU while PwrGit synced this repository on a schedule, so timed fetch and pull skip it until you resume. "}
        {PAUSE_MANUAL_SYNC_NOTE}
      </p>
      <dl>
        {!manual && (
          <>
            <dt>CPU time</dt>
            <dd>{cpuSecondsLabel(pause.cpuMs)} or more</dd>
            <dt>Busiest</dt>
            <dd>
              <code>{pauseCommandLabel(pause)}</code>
            </dd>
            <dt>During</dt>
            <dd>{pauseOperationLabel(pause)}</dd>
          </>
        )}
        <dt>Paused</dt>
        <dd>{pausedAtLabel(pause.pausedAtMs)}</dd>
      </dl>
      <div className="sync-pause-card__actions">
        <button type="button" onClick={onResume}>
          Resume scheduled sync
        </button>
      </div>
    </div>
  );
}

/**
 * The repository row's mark for a scheduled-sync pause: it stays until the
 * reader resumes, so the one-time alert is never the only place to learn
 * about it. Hover reads the card; a click (or Enter) pins it so its Resume
 * button can be reached. The same Resume is on the row's menu.
 */
export function SyncPauseBadge({
  pause,
  repoName,
  onResume
}: {
  pause: AutomaticSyncPause;
  repoName: string;
  onResume: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const card = useViewportTooltip("viewport-tooltip sync-pause-popover", {
    interactive: true,
    label: "Scheduled sync paused"
  });
  const content = (
    <SyncPauseCard
      pause={pause}
      onResume={() => {
        card.hide();
        trigger.current?.closest<HTMLElement>('[role="treeitem"]')?.focus({ preventScroll: true });
        onResume();
      }}
    />
  );
  const handlers = pinnableTooltip(card, content);
  return (
    // The card is portaled, but React bubbles its events through the tree
    // that owns it. A click on the badge or in its card must not expand or
    // collapse the row; a right-click on the badge still opens the row's
    // menu (which also offers Resume), but one inside the card does not.
    <span
      className="repo-row__sync-paused"
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) {
          event.stopPropagation();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="badge badge--warn"
        aria-label={`Scheduled sync paused for ${repoName}. Show details and resume`}
        aria-haspopup="dialog"
        {...handlers}
      >
        <PauseGlyph />
        <span className="repo-row__sync-paused-word">Paused</span>
      </button>
      {card.tooltipNode}
    </span>
  );
}
