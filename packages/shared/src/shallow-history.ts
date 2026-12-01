/**
 * Limited-history ("shallow") clones, shared by main and the renderer.
 *
 * A shallow repository has only the newest commits of each branch it fetched.
 * Git lists the commits whose parents it does not have in `.git/shallow` and
 * pretends they are roots. Nothing here changes which branches or files a
 * checkout has: that is single-branch, partial clone and sparse checkout, which
 * PwrGit does not offer.
 */

/** The largest commit count PwrGit sends as `--depth` or `--deepen`. A depth
 *  past this saves nothing a full clone would not, and a typo of extra digits
 *  should read as a mistake rather than as an enormous fetch. */
export const MAX_HISTORY_DEPTH = 100_000;

/** The largest number of days PwrGit sends as a `--shallow-since` period. */
export const MAX_HISTORY_DAYS = 10_000;

/** How much history a limited clone keeps: the commits of the last N days
 *  (`--shallow-since`), or the latest N commits (`--depth`), of every branch
 *  and tag. */
export type CloneHistoryLimit =
  | { kind: "days"; days: number }
  | { kind: "commits"; commits: number };

/** The Clone dialog's choices. Most people think in time ("can I see last
 *  year?"), some in commits; few want anything else, so Custom stays a chip
 *  until it is picked. */
export const HISTORY_PRESETS = [
  { id: "90d", label: "90 days", limit: { kind: "days", days: 90 } },
  { id: "180d", label: "180 days", limit: { kind: "days", days: 180 } },
  { id: "1y", label: "1 year", limit: { kind: "days", days: 365 } },
  { id: "100c", label: "100 commits", limit: { kind: "commits", commits: 100 } },
  { id: "1000c", label: "1,000 commits", limit: { kind: "commits", commits: 1_000 } },
  { id: "5000c", label: "5,000 commits", limit: { kind: "commits", commits: 5_000 } }
] as const satisfies readonly { id: string; label: string; limit: CloneHistoryLimit }[];

export type HistoryPresetId = (typeof HISTORY_PRESETS)[number]["id"];

/** What turning "Recent history only" on selects. */
export const DEFAULT_HISTORY_PRESET: HistoryPresetId = "1y";

/** How many older commits "Fetch older commits" asks for, per boundary. */
export const DEEPEN_STEP = 100;

/**
 * A commit count the user typed or a caller sent, or null when it is not one.
 *
 * Only a whole number from 1 to `MAX_HISTORY_DEPTH`, written as plain digits
 * when it is a string. `Number("1e3")`, `"0x10"`, `" 5 "` and `5.0` are all
 * numbers to JavaScript, and each would put a value the user did not write on
 * Git's command line.
 */
export function parseHistoryDepth(value: unknown): number | null {
  return parseWholeNumber(value, MAX_HISTORY_DEPTH);
}

/** As `parseHistoryDepth`, for a number of days. */
export function parseHistoryDays(value: unknown): number | null {
  return parseWholeNumber(value, MAX_HISTORY_DAYS);
}

function parseWholeNumber(value: unknown, max: number): number | null {
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string" && /^[0-9]{1,6}$/.test(value)) {
    parsed = Number(value);
  } else {
    return null;
  }
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

export const HISTORY_DEPTH_HINT = `Enter a whole number of commits from 1 to ${MAX_HISTORY_DEPTH.toLocaleString("en-US")}.`;
export const HISTORY_DAYS_HINT = `Enter a whole number of days from 1 to ${MAX_HISTORY_DAYS.toLocaleString("en-US")}.`;

/**
 * A limit exactly as a caller sent it, or null. Strict on purpose: numbers
 * only (a renderer's string is refused, not parsed), whole and in range, and
 * nothing but the two kinds.
 */
export function validateHistoryLimit(value: unknown): CloneHistoryLimit | null {
  if (typeof value !== "object" || value === null) return null;
  const limit = value as { kind?: unknown; days?: unknown; commits?: unknown };
  if (limit.kind === "days" && typeof limit.days === "number") {
    const days = parseHistoryDays(limit.days);
    return days === null ? null : { kind: "days", days };
  }
  if (limit.kind === "commits" && typeof limit.commits === "number") {
    const commits = parseHistoryDepth(limit.commits);
    return commits === null ? null : { kind: "commits", commits };
  }
  return null;
}

/** The hint for a limit main refused, matched to the kind it was sent as. */
export function historyLimitHint(value: unknown): string {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "days"
    ? HISTORY_DAYS_HINT
    : HISTORY_DEPTH_HINT;
}

/** "the last year", "the last 90 days", "the latest 1,000 commits". */
export function describeHistoryLimit(limit: CloneHistoryLimit): string {
  if (limit.kind === "commits") {
    return `the latest ${limit.commits.toLocaleString("en-US")} commit${limit.commits === 1 ? "" : "s"}`;
  }
  if (limit.days === 365) return "the last year";
  return limit.days === 1 ? "the last day" : `the last ${limit.days.toLocaleString("en-US")} days`;
}

/** What a shallow repository's History draws. Absent from a complete one. */
export type ShallowHistory = {
  /** Drawn commits whose parents were never downloaded (`.git/shallow`). */
  boundaries: string[];
  /** The remote "Fetch older commits" asks, or null when there is none. */
  remote: string | null;
  /** Branches the remote's fetch refspec names, when it does not fetch every
   *  branch (a single-branch clone). Null when it fetches all of them. */
  fetchesOnly: string[] | null;
};

/** What `remote:deepenHistory` does: N more commits behind each boundary, or
 *  everything the remote has. */
export type DeepenHistoryMode =
  | { kind: "deepen"; commits: number }
  | { kind: "unshallow" };

export type DeepenHistoryResult = {
  remote: string;
  /** Still shallow afterwards: more history exists behind a boundary. */
  shallow: boolean;
  /** False when the repository was already complete and nothing was asked. */
  fetched: boolean;
};

/** True when a date limit selected no commits at all: Git refuses rather
 *  than clone nothing ("no commits selected for shallow requests"). */
export function isNoCommitsInPeriodError(stderr: string): boolean {
  return /no commits selected for shallow requests/i.test(stderr);
}

/**
 * True when Git's stderr says the server cannot serve a shallow request.
 *
 * These are Git's own messages: the dumb HTTP transport has no shallow
 * support at all, and an old or restricted smart server may not advertise
 * the `shallow` capability or one of the deepen variants.
 */
export function isShallowUnsupportedError(stderr: string): boolean {
  return /dumb http transport does not support shallow|Server does not support shallow|Server does not support --(?:deepen|shallow-since|shallow-exclude)|does not support shallow (?:clients|capabilities|requests)/i.test(
    stderr
  );
}
