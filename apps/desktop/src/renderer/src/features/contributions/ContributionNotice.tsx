import type { ReactElement, ReactNode } from "react";
import type { ContributionProgress } from "@pwrgit/shared";
import { formatProgressBanner } from "./contribution-view";

/**
 * The one bar for everything the page has to say about its data. It sticks to
 * the bottom edge and comes last in the page, so a sync that starts, fails or
 * finishes covers a strip instead of pushing the figures down. Only the most
 * pressing message shows; Backfill stays beside it whenever there is a gap.
 */
export function ContributionNotice(props: {
  error: string | undefined;
  collecting: boolean;
  progress: ContributionProgress | null;
  /** When the rate limit resets, formatted. */
  resetsAt: string | null;
  problem: string | undefined;
  disconnected: boolean;
  /** The missing range, formatted; null when the saved history has no gap. */
  gap: string | null;
  canBackfill: boolean;
  onBackfill: () => void;
}): ReactElement | null {
  const { progress } = props;
  const working =
    !props.error &&
    (props.collecting ||
      progress?.stage === "lines" ||
      progress?.stage === "commits");
  const text: ReactNode = props.error ? (
    <>
      <strong>Couldn’t load accounts.</strong> {props.error}
    </>
  ) : props.collecting ? (
    <>
      <strong>Collecting the last 90 days.</strong>
      {progress && ` ${formatProgressBanner(progress)}`}
    </>
  ) : working ? (
    formatProgressBanner(progress!)
  ) : props.resetsAt ? (
    <>
      <strong>Rate limited.</strong> Updates resume at {props.resetsAt}.
    </>
  ) : props.problem ? (
    <>
      <strong>Sync failed.</strong> {props.problem}
    </>
  ) : props.disconnected ? (
    <>
      <strong>Account not connected.</strong> Showing saved activity.
    </>
  ) : props.gap ? (
    <>
      <strong>Saved history is incomplete.</strong> Missing {props.gap}.
    </>
  ) : null;
  if (text === null) return null;
  const total = progress?.total ?? 0;
  return (
    <div
      className={`activity-banner${working ? " activity-banner--collecting" : ""}`}
      role="status"
    >
      <div>{text}</div>
      {working && (
        <progress
          {...(progress && total > 0
            ? { value: progress.completed, max: total }
            : {})}
          aria-label={
            progress ? formatProgressBanner(progress) : "Collecting contributions"
          }
        />
      )}
      {props.gap !== null && (
        <button
          type="button"
          className="activity-control activity-control--primary"
          aria-disabled={!props.canBackfill}
          onClick={() => {
            // During a top-up the backfill queues behind it.
            if (props.canBackfill) props.onBackfill();
          }}
        >
          Backfill
        </button>
      )}
    </div>
  );
}
