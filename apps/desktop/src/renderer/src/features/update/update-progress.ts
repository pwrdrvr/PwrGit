// What the in-flight half of the update toast says, as pure functions.
//
// Split out of the component for the reason `remote-activity.ts` is: the
// interesting part of a progress card is the wording and the arithmetic, and
// neither needs a DOM to be checked.

import { releaseNotesUrl, type AppUpdateStatus } from "@pwrgit/shared";

/** The statuses a user-initiated check passes through before it has an answer.
 *  While the status is one of these the toast shows a live card instead of a
 *  countdown — a bar draining toward a dismissal that has nothing to do with
 *  the work is the bug this file exists to fix. */
export type AppUpdateProgressStatus = Extract<
  AppUpdateStatus,
  { status: "checking" | "available" | "downloading" }
>;

export function isUpdateCheckInProgress(
  status: AppUpdateStatus
): status is AppUpdateProgressStatus {
  return (
    status.status === "checking" ||
    status.status === "available" ||
    status.status === "downloading"
  );
}

export type UpdateProgressCopy = {
  /** The phase, in the eyebrow. */
  title: string;
  /** The version being fetched, beside the eyebrow once the check names one.
   *  It lives here rather than in the status line so every status line is
   *  known before any version is, and can be reserved up front. */
  tag: string | undefined;
  /** The status line, or `undefined` while the byte meter holds it. */
  message: string | undefined;
  /** 0–100 for a determinate bar, `undefined` for the indeterminate sweep. */
  percent: number | undefined;
  /** Byte counts and rate, or `undefined` when the feed reports neither. */
  meter: string | undefined;
  /** A download is running, so there is something for Cancel to stop. */
  cancelable: boolean;
  /** The release page for the version being fetched, when it names one.
   *  `undefined` while `checking`, which has no version yet. */
  notesUrl: string | undefined;
};

const CHECKING_LINE = "Asking GitHub for the latest release…";
const STARTING_LINE = "Starting the download…";
const DOWNLOADING_LINE = "Downloading…";
/** The Restart offer's status line — the last phase of the same card. */
export const UPDATE_READY_LINE = "Downloaded. Restart PwrGit to install it.";

/**
 * Every status line the update card can show, from `checking` to the Restart
 * offer. The card stacks them all, invisibly, in one grid cell, so the line
 * is the longest one's height from the first frame at whatever width the card
 * is — a phase change swaps text in place and never resizes the card. In the
 * bottom-anchored stack every pixel the card gained lifted its top, and every
 * card above it. `100% downloaded` stands for the widest percent line.
 */
export const UPDATE_STATUS_LINES: readonly string[] = [
  CHECKING_LINE,
  STARTING_LINE,
  DOWNLOADING_LINE,
  "100% downloaded",
  UPDATE_READY_LINE
];

/** The widest meter `downloadMeter` prints, reserved the same way. */
export const DOWNLOAD_METER_RESERVE =
  "000.0 MB of 000.0 MB · 00.0 MB/s · about 00 min left";

export function updateProgressCopy(
  status: AppUpdateProgressStatus
): UpdateProgressCopy {
  if (status.status === "checking") {
    return {
      title: "Checking for updates",
      tag: undefined,
      message: CHECKING_LINE,
      percent: undefined,
      meter: undefined,
      cancelable: false,
      notesUrl: undefined
    };
  }
  if (status.status === "available") {
    return {
      title: "Update available",
      tag: `v${status.version}`,
      message: STARTING_LINE,
      percent: undefined,
      meter: undefined,
      cancelable: true,
      notesUrl: releaseNotesUrl(status.version)
    };
  }
  // A provider that sends no content length gives electron-updater nothing
  // to compute a percent from. Fall back to the sweep rather than pinning
  // the bar at 0% for the length of the download. The line reads the clamped
  // value too, so an overshooting feed cannot print "104%" beside a full bar.
  const percent = clampPercent(status.percent);
  const meter = downloadMeter(status);
  return {
    title: "Downloading update",
    tag: `v${status.version}`,
    message:
      meter !== undefined
        ? undefined
        : percent === undefined
          ? DOWNLOADING_LINE
          : // Floored: "100% downloaded" only once it is.
            `${Math.floor(percent)}% downloaded`,
    percent,
    meter,
    cancelable: true,
    notesUrl: releaseNotesUrl(status.version)
  };
}

function clampPercent(percent: number | undefined): number | undefined {
  if (percent === undefined || !Number.isFinite(percent)) return undefined;
  return Math.min(100, Math.max(0, percent));
}

/** `24.1 MB of 118.0 MB · 3.2 MB/s · about 30 s left`, dropping whatever is
 *  unknown. One line that never wraps: its length changes on every report. */
export function downloadMeter(status: {
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}): string | undefined {
  const parts: string[] = [];
  if (isPositive(status.total) && isCount(status.transferred)) {
    parts.push(
      `${formatBytes(status.transferred)} of ${formatBytes(status.total)}`
    );
  } else if (isCount(status.transferred)) {
    parts.push(`${formatBytes(status.transferred)} transferred`);
  }
  if (isPositive(status.bytesPerSecond)) {
    parts.push(`${formatBytes(status.bytesPerSecond)}/s`);
    if (
      isPositive(status.total) &&
      isCount(status.transferred) &&
      status.total > status.transferred
    ) {
      parts.push(
        `about ${formatEta((status.total - status.transferred) / status.bytesPerSecond)} left`
      );
    }
  }
  return parts.length === 0 ? undefined : parts.join(" · ");
}

function formatEta(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  return `${Math.round(seconds / 60)} min`;
}

function isCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function isPositive(value: number | undefined): value is number {
  return isCount(value) && value > 0;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
