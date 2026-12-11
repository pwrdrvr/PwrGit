import type { ForgeKind } from "./types";

export const CONTRIBUTION_CAPABILITIES: Readonly<Record<ForgeKind, boolean>> = {
  github: true,
  gitlab: false,
  gitcafe: false
};
/** Local, read-only metadata. No PR titles, bodies, credentials or review data. */
export type ContributionIdentity = { id: string; login: string; host: string };
export type ContributionRepo = {
  id: string;
  path: string;
  owner: string;
  ownerId: string;
  ownerKind: "organization" | "user";
  visibility: string;
  archived: boolean;
  fork: boolean;
  pushedAt?: string | null;
  source?: "affiliated" | "authored_inventory";
};
export type ContributionEvent = {
  id: string;
  kind: "closed" | "reopened" | "merged";
  at: string;
};
export type ContributionLifecycle = {
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  state: "OPEN" | "CLOSED" | "MERGED";
  events: ContributionEvent[];
  complete: boolean;
  cursor: string | null;
  expected?: number;
  frozenState?: "OPEN" | "CLOSED";
};
export type ContributionRecord = {
  id: string;
  repo: ContributionRepo;
  number: number;
  mergedAt: string | null;
  mergedBy: string | null;
  author: string | null;
  lifecycle?: ContributionLifecycle;
  /** Absent means a pull request. A direct commit is a non-merge commit on
   *  the default branch that no merged pull request brought in: `id` is its
   *  oid, `number` is 0, `mergedAt` is its committed date, and `author` and
   *  `mergedBy` are both the viewer. */
  kind?: "pr" | "commit";
  /** Line counts. `undefined` means not asked yet, `null` means the forge
   *  gave none. Unknown is never 0. */
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
  baseRef?: string;
  headRef?: string;
};
export type ContributionWindow = {
  startDate: string;
  endDate: string;
  timezone: string;
  /** Frozen UTC interval, start inclusive and end exclusive. */
  start: string;
  end: string;
  partialDay?: boolean;
};
export type ContributionBlockedOrganization = {
  id: string | null;
  login: string | null;
};
export type ContributionSnapshot = {
  version: 1;
  profileId: string;
  identity: ContributionIdentity;
  window: ContributionWindow;
  status: "collecting" | "complete" | "partial" | "canceled";
  startedAt: string;
  refreshedAt: string | null;
  repos: ContributionRepo[];
  records: ContributionRecord[];
  organizations: string[];
  inventoryComplete: boolean;
  inventoryExpected: number | null;
  inventoryReceived: number;
  /** IDs confirmed by repository inventory, independent of authored discoveries. */
  inventorySeen?: string[];
  /** This pass listed only repositories pushed since its start, not the whole
   *  inventory, so it says nothing about repositories it did not list. */
  recentOnly?: boolean;
  repoCursor: string | null;
  orgCursor: string | null;
  organizationsComplete: boolean;
  repoIndex: number;
  prCursor: string | null;
  pages: number;
  retryAt: string | null;
  accessibleComplete?: boolean;
  blockedOrganizations?: ContributionBlockedOrganization[];
  blockedRepoIds?: string[];
  blockedLifecycleIds?: string[];
  repoRetry?: { index: number; cursor: string | null };
  authoredInventory: {
    cursor: string | null;
    expected: number | null;
    received: number;
    seen: string[];
    complete: boolean;
    skipped?: number;
    exhausted?: boolean;
    retry?: { cursor: string | null; seenCount: number };
  };
  issues: { repoId: string | null; message: string }[];
};
export type ContributionMetric = "merged" | "authored" | "overlap" | "created";
export type ContributionUnit = "prs" | "lines";
export type ContributionVia = "pr" | "commit";
export type ContributionOptions = {
  metric?: ContributionMetric;
  /** "prs" (default) counts pull requests only; "lines" also counts direct
   *  commits, which land lines but are not pull requests. */
  unit?: ContributionUnit;
  via?: ContributionVia;
  group?: "org" | "repo";
  interval?: "hour" | "day" | "week" | "month";
  topN?: number;
  ownerId?: string;
  repoId?: string;
};

// Reuse ICU formatters on the aggregation hot path; bound user-entered zones.
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
export function localContributionDate(instant: Date, timezone: string): string {
  let formatter = dateFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    if (dateFormatters.size >= 16)
      dateFormatters.delete(dateFormatters.keys().next().value!);
    dateFormatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(instant);
  const value = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}
export function shiftContributionDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}
export function defaultContributionDates(
  timezone: string,
  now = new Date()
): { startDate: string; endDate: string } {
  return contributionRangeDates("30", timezone, now);
}

function previousContributionMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(year, month - 1 - months, 1));
  const lastDay = new Date(
    Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)
  ).getUTCDate();
  first.setUTCDate(Math.min(day, lastDay));
  return first.toISOString().slice(0, 10);
}
const dayBoundaries = new Map<string, string>();

/** Binary search the first instant of a civil date; DST days need not be 24h. */
export function dayStart(date: string, timezone: string): string {
  const key = `${timezone}/${date}`;
  const cached = dayBoundaries.get(key);
  if (cached) return cached;
  let low = Date.parse(`${date}T00:00:00Z`) - 36 * 3_600_000;
  let high = low + 72 * 3_600_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (localContributionDate(new Date(mid), timezone) < date) low = mid + 1;
    else high = mid;
  }
  const instant = new Date(low).toISOString();
  if (dayBoundaries.size >= 8192) dayBoundaries.delete(dayBoundaries.keys().next().value!);
  dayBoundaries.set(key, instant);
  return instant;
}
/**
 * The civil date of an instant inside a window, by binary search over the
 * window's (cached) midnights, so aggregating N rows costs N comparisons, not
 * N ICU formats. Agrees with `localContributionDate` for every instant in
 * `[window.start of startDate, midnight after endDate)` and is null outside.
 */
export function contributionDayLookup(
  window: Pick<ContributionWindow, "startDate" | "endDate" | "timezone">
): (instant: number) => string | null {
  const dates: string[] = [];
  const starts: number[] = [];
  for (let day = window.startDate; day <= window.endDate; day = shiftContributionDate(day, 1)) {
    dates.push(day);
    starts.push(Date.parse(dayStart(day, window.timezone)));
  }
  const end = Date.parse(dayStart(shiftContributionDate(window.endDate, 1), window.timezone));
  return (instant) => {
    if (!(instant >= starts[0]!) || instant >= end) return null;
    let low = 0,
      high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= instant) low = mid;
      else high = mid - 1;
    }
    return dates[low]!;
  };
}
export function contributionWindow(
  startDate: string,
  endDate: string,
  timezone: string,
  now = new Date(),
  maxDays = 366
): ContributionWindow {
  for (const date of [startDate, endDate]) {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      throw new Error("Choose valid calendar dates.");
  }
  const count = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1;
  if (count < 1 || count > maxDays)
    throw new Error(`Choose a range of 1 to ${maxDays} calendar days.`);
  const today = localContributionDate(now, timezone);
  if (endDate > today) throw new Error("The range cannot end in the future.");
  return {
    startDate,
    endDate,
    timezone,
    start: dayStart(startDate, timezone),
    end:
      endDate === today
        ? now.toISOString()
        : dayStart(shiftContributionDate(endDate, 1), timezone),
    ...(endDate === today ? { partialDay: true } : {})
  };
}

// Repository and PR node IDs never contain a newline, so this is as unique as
// JSON.stringify([repo, id]) at a fraction of the cost per row.
const rowKey = (row: ContributionRecord) => `${row.repo.id}\n${row.id}`;
export function contributionRows(
  records: ContributionRecord[],
  viewerId: string,
  window: ContributionWindow,
  options: ContributionOptions = {}
): ContributionRecord[] {
  const seen = new Set<string>();
  return records.filter((row) => {
    const key = rowKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    const date =
      options.metric === "created" ? row.lifecycle?.createdAt : row.mergedAt;
    const at = date ? Date.parse(date) : NaN;
    if (!(at >= Date.parse(window.start) && at < Date.parse(window.end)))
      return false;
    if (options.ownerId && row.repo.ownerId !== options.ownerId) return false;
    if (options.repoId && row.repo.id !== options.repoId) return false;
    const via = row.kind ?? "pr";
    if (via === "commit" && (options.unit !== "lines" || options.metric === "created"))
      return false;
    if (options.via && via !== options.via) return false;
    switch (options.metric ?? "merged") {
      case "merged":
        return row.mergedBy === viewerId;
      case "authored":
        return row.author === viewerId;
      case "overlap":
        return row.mergedBy === viewerId && row.author === viewerId;
      case "created":
        return row.author === viewerId;
    }
  });
}

export type ContributionLines = { added: number; deleted: number };

const merged = (row: ContributionRecord) =>
  (row.kind ?? "pr") === "pr" && row.mergedAt !== null;
const knownLines = (row: ContributionRecord): ContributionLines | null =>
  typeof row.additions === "number" && typeof row.deletions === "number"
    ? { added: row.additions, deleted: row.deletions }
    : null;

/**
 * Lines each record landed, keyed like `contributionRows` dedupes (repo id,
 * newline, record id); a missing key means unknown, never 0.
 *
 * A pull request whose head branch is the base of other merged pull requests
 * (develop → main, or the bottom of a stack) re-lands their lines. It counts
 * only what it adds beyond the pull requests merged into its head since that
 * head last landed, clamped at 0, so a promotion counts 0 and a feature is
 * never counted twice. If one of those pull requests is uncounted, so is the
 * promotion.
 */
export function contributionLineCounts(
  records: readonly ContributionRecord[]
): Map<string, ContributionLines> {
  const unique = new Map<string, ContributionRecord>();
  for (const row of records) if (!unique.has(rowKey(row))) unique.set(rowKey(row), row);
  // repo id → base ref → merged pull requests, in merge order.
  const intoBranch = new Map<string, Map<string, ContributionRecord[]>>();
  const fromBranch = new Map<string, Map<string, ContributionRecord[]>>();
  const index = (
    map: Map<string, Map<string, ContributionRecord[]>>,
    row: ContributionRecord,
    ref: string | undefined
  ) => {
    if (!ref) return;
    const repo = map.get(row.repo.id) ?? new Map<string, ContributionRecord[]>();
    map.set(row.repo.id, repo);
    repo.set(ref, [...(repo.get(ref) ?? []), row]);
  };
  for (const row of unique.values())
    if (merged(row)) {
      index(intoBranch, row, row.baseRef);
      index(fromBranch, row, row.headRef);
    }
  const at = (row: ContributionRecord) => Date.parse(row.mergedAt!);
  const counts = new Map<string, ContributionLines>();
  for (const [key, row] of unique) {
    const own = knownLines(row);
    if (!own) continue;
    // A pull request into its own branch name (a fork's `main` into `main`)
    // promotes nothing.
    if (!merged(row) || !row.headRef || row.headRef === row.baseRef) {
      counts.set(key, own);
      continue;
    }
    const landed = intoBranch.get(row.repo.id)?.get(row.headRef) ?? [];
    if (!landed.length) {
      counts.set(key, own);
      continue;
    }
    const end = at(row);
    const previous = (fromBranch.get(row.repo.id)?.get(row.headRef) ?? [])
      .map(at)
      .filter((time) => time < end)
      .reduce((latest, time) => Math.max(latest, time), -Infinity);
    let added = own.added,
      deleted = own.deleted,
      unknown = false;
    for (const feature of landed) {
      const time = at(feature);
      if (feature === row || !(time > previous && time <= end)) continue;
      const lines = knownLines(feature);
      if (!lines) unknown = true;
      else {
        added -= lines.added;
        deleted -= lines.deleted;
      }
    }
    if (!unknown)
      counts.set(key, { added: Math.max(0, added), deleted: Math.max(0, deleted) });
  }
  return counts;
}

export type ContributionLargest = {
  path: string;
  number: number;
  kind: "pr" | "commit";
  added: number;
  deleted: number;
};
export type ContributionBucket = {
  date: string;
  total: number;
  values: Record<string, number>;
  added: number;
  deleted: number;
  addedValues: Record<string, number>;
  deletedValues: Record<string, number>;
  /** Records whose lines are known; `total - counted` are not. */
  counted: number;
  /** Direct commits among `total` (Lines unit only). */
  commits: number;
  largest: ContributionLargest | null;
};
export type ContributionSeriesTotal = {
  key: string;
  label: string;
  total: number;
  added: number;
  deleted: number;
  counted: number;
};
const emptyBucket = (date: string): ContributionBucket => ({
  date,
  total: 0,
  values: {},
  added: 0,
  deleted: 0,
  addedValues: {},
  deletedValues: {},
  counted: 0,
  commits: 0,
  largest: null
});
function addToBucket(
  bucket: ContributionBucket,
  key: string,
  row: ContributionRecord,
  lines: ContributionLines | undefined
) {
  bucket.total++;
  if (row.kind === "commit") bucket.commits++;
  bucket.values[key] = (bucket.values[key] ?? 0) + 1;
  if (!lines) return;
  bucket.counted++;
  bucket.added += lines.added;
  bucket.deleted += lines.deleted;
  bucket.addedValues[key] = (bucket.addedValues[key] ?? 0) + lines.added;
  bucket.deletedValues[key] = (bucket.deletedValues[key] ?? 0) + lines.deleted;
  const churn = lines.added + lines.deleted;
  if (!bucket.largest || churn > bucket.largest.added + bucket.largest.deleted)
    bucket.largest = {
      path: row.repo.path,
      number: row.number,
      kind: row.kind ?? "pr",
      ...lines
    };
}
function mergeBucket(into: ContributionBucket, from: ContributionBucket) {
  into.total += from.total;
  into.added += from.added;
  into.deleted += from.deleted;
  into.counted += from.counted;
  into.commits += from.commits;
  for (const [target, source] of [
    [into.values, from.values],
    [into.addedValues, from.addedValues],
    [into.deletedValues, from.deletedValues]
  ] as const)
    for (const [key, value] of Object.entries(source))
      target[key] = (target[key] ?? 0) + value;
  if (
    from.largest &&
    (!into.largest ||
      from.largest.added + from.largest.deleted >
        into.largest.added + into.largest.deleted)
  )
    into.largest = from.largest;
}
export const contributionChurn = (value: { added: number; deleted: number }) =>
  value.added + value.deleted;

export function aggregateContributions(
  records: ContributionRecord[],
  viewerId: string,
  window: ContributionWindow,
  options: ContributionOptions = {}
) {
  const rows = contributionRows(records, viewerId, window, options);
  const lineCounts = contributionLineCounts(records);
  const linesOf = (row: ContributionRecord) => lineCounts.get(rowKey(row));
  const lineUnit = options.unit === "lines";
  const groupKey = (row: ContributionRecord) =>
    options.group === "repo" ? row.repo.id : row.repo.ownerId;
  const groupLabel = (row: ContributionRecord) =>
    options.group === "repo"
      ? row.repo.path
      : `${row.repo.ownerKind === "user" ? "Personal" : "Org"}: ${row.repo.owner}`;
  const totals = new Map<string, ContributionSeriesTotal>();
  for (const row of rows) {
    const key = groupKey(row);
    const value = totals.get(key) ?? {
      key,
      label: groupLabel(row),
      total: 0,
      added: 0,
      deleted: 0,
      counted: 0
    };
    value.total++;
    const lines = linesOf(row);
    if (lines) {
      value.counted++;
      value.added += lines.added;
      value.deleted += lines.deleted;
    }
    totals.set(key, value);
  }
  const ranked = [...totals.values()].sort(
    (a, b) =>
      (lineUnit ? contributionChurn(b) - contributionChurn(a) : 0) ||
      b.total - a.total ||
      a.label.localeCompare(b.label)
  );
  const top = ranked.slice(0, Math.max(1, Math.min(12, options.topN ?? 6)));
  const topKeys = new Set(top.map((s) => s.key));
  const rest = ranked.slice(top.length);
  const series: ContributionSeriesTotal[] = rest.length
    ? [
        ...top,
        rest.reduce(
          (sum, s) => ({
            ...sum,
            total: sum.total + s.total,
            added: sum.added + s.added,
            deleted: sum.deleted + s.deleted,
            counted: sum.counted + s.counted
          }),
          { key: "__other", label: "Other", total: 0, added: 0, deleted: 0, counted: 0 }
        )
      ]
    : top;
  const seriesKey = (row: ContributionRecord) =>
    topKeys.has(groupKey(row)) ? groupKey(row) : "__other";
  const daily = new Map<string, ContributionBucket>();
  for (
    let day = window.startDate;
    day <= window.endDate;
    day = shiftContributionDate(day, 1)
  )
    daily.set(day, emptyBucket(day));
  const dayOf = contributionDayLookup(window);
  const instant = (row: ContributionRecord) =>
    Date.parse(options.metric === "created" ? row.lifecycle!.createdAt : row.mergedAt!);
  for (const row of rows) {
    const local = dayOf(instant(row));
    const day = local === null ? undefined : daily.get(local);
    if (!day) continue;
    addToBucket(day, seriesKey(row), row, linesOf(row));
  }
  const days = [...daily.values()];
  const buckets = new Map<string, ContributionBucket>();
  for (const day of days) {
    const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();
    const date =
      options.interval === "month"
        ? day.date.slice(0, 7)
        : options.interval === "week"
          ? shiftContributionDate(day.date, -((weekday + 6) % 7))
          : day.date;
    const bucket = buckets.get(date) ?? emptyBucket(date);
    mergeBucket(bucket, day);
    buckets.set(date, bucket);
  }
  if (options.interval === "hour") {
    buckets.clear();
    const midnight = Date.parse(dayStart(window.startDate, window.timezone));
    const nextMidnight = Date.parse(dayStart(shiftContributionDate(window.endDate, 1), window.timezone));
    for (let time = midnight; time < nextMidnight; time += 3_600_000) {
      const date = new Date(time).toISOString();
      buckets.set(date, emptyBucket(date));
    }
    for (const row of rows) {
      const date = new Date(midnight + Math.floor((instant(row) - midnight) / 3_600_000) * 3_600_000).toISOString();
      const bucket = buckets.get(date);
      if (!bucket) continue;
      addToBucket(bucket, seriesKey(row), row, linesOf(row));
    }
  }
  const activeDays = days.filter((d) => d.total > 0).length;
  const completeDays = window.partialDay ? days.slice(0, -1) : days;
  const completeTotal = completeDays.reduce((sum, day) => sum + day.total, 0);
  const sum = (list: ContributionBucket[], field: "added" | "deleted" | "counted") =>
    list.reduce((total, day) => total + day[field], 0);
  const busiest = days.reduce(
    (best, day) =>
      (lineUnit ? contributionChurn(day) > contributionChurn(best) : day.total > best.total)
        ? day
        : best,
    days[0]!
  );
  return {
    total: rows.length,
    unit: options.unit ?? "prs",
    added: sum(days, "added"),
    deleted: sum(days, "deleted"),
    counted: sum(days, "counted"),
    commits: rows.filter((row) => row.kind === "commit").length,
    authored: contributionRows(records, viewerId, window, {
      ...options,
      metric: "authored"
    }).length,
    overlap: contributionRows(records, viewerId, window, {
      ...options,
      metric: "overlap"
    }).length,
    calendarDays: days.length,
    activeDays,
    perCalendarDay: rows.length / days.length,
    completeDays: completeDays.length,
    completeTotal,
    completeAdded: sum(completeDays, "added"),
    completeDeleted: sum(completeDays, "deleted"),
    completeCounted: sum(completeDays, "counted"),
    perCompleteDay: completeDays.length
      ? completeTotal / completeDays.length
      : 0,
    perActiveDay: activeDays ? rows.length / activeDays : 0,
    busiest,
    days,
    buckets: [...buckets.values()],
    series,
    totals: ranked
  };
}

/**
 * Where a diverging chart's axis breaks, judged for one side of zero. Sort the
 * bucket totals descending and take the first k ≤ min(3, max(1, ⌊n/10⌋))
 * where the k-th largest is at least 3× the next: the k giants get a short
 * upper band and everything else keeps a readable lower band. null when no
 * value towers over the rest.
 */
export type ContributionScaleCut = {
  /** How many buckets sit above the cut. */
  giants: number;
  /** The tallest value below the cut; the lower band runs 0 → this, rounded up to a tick. */
  lowerMax: number;
  /** The upper band runs from here to `upperMax`. */
  upperMin: number;
  upperMax: number;
};
export function contributionScaleCut(values: readonly number[]): ContributionScaleCut | null {
  const sorted = values.filter((value) => value > 0).sort((a, b) => b - a);
  const limit = Math.min(3, Math.max(1, Math.floor(sorted.length / 10)));
  for (let k = 1; k <= limit && k < sorted.length; k++) {
    if (sorted[k - 1]! >= 3 * sorted[k]!)
      return {
        giants: k,
        lowerMax: sorted[k]!,
        upperMin: Math.floor(0.9 * sorted[k - 1]!),
        upperMax: sorted[0]!
      };
  }
  return null;
}

/** A 1/2/2.5/5 × 10ⁿ step so `ticks` steps cover `max`. */
export function contributionTickStep(max: number, ticks = 3): number {
  const raw = Math.max(1, max) / ticks;
  const power = 10 ** Math.floor(Math.log10(raw));
  const factors = power >= 10 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10];
  return Math.max(1, factors.find((factor) => factor * power >= raw)! * power);
}

/** Spreadsheet-safe cells, including user-controlled forge namespace strings. */
export function contributionCsv(
  headers: string[],
  rows: (string | number | null)[][]
): string {
  const cell = (value: string | number | null) => {
    const text = String(value ?? "");
    return `"${(/^[=+@\-\t\r]/.test(text) ? "'" + text : text).replaceAll('"', '""')}"`;
  };
  return [headers, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

/** Author inflow/outflow and actual historical OPEN stock, never a merger/author subtraction. */
export function aggregateAuthorFlow(
  records: ContributionRecord[],
  viewerId: string,
  window: ContributionWindow,
  filters: Pick<ContributionOptions, "ownerId" | "repoId"> = {}
) {
  const unique = new Map(
    records.map((row) => [rowKey(row), row])
  );
  const authored = [...unique.values()].filter(
    (row) =>
      (row.kind ?? "pr") === "pr" &&
      row.author === viewerId &&
      (!filters.ownerId || filters.ownerId === row.repo.ownerId) &&
      (!filters.repoId || filters.repoId === row.repo.id)
  );
  const complete = authored.every((row) => row.lifecycle?.complete);
  const start = Date.parse(window.start),
    end = Date.parse(window.end);
  const rows = authored.filter((row) => row.lifecycle?.complete);
  type State = "OPEN" | "CLOSED" | "MERGED";
  const mergeCloseIdsOf = (row: ContributionRecord): Set<string> => {
    const ids = new Set<string>();
    const list = row.lifecycle!.events;
    let mergeIndex = -1;
    let anyMergeAt: number | null = null;
    let floor = row.mergedAt !== null ? Date.parse(row.mergedAt) : Infinity;
    let lastReopenIdx = -1;
    let lastReopenAt = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const event = list[i]!;
      const at = Date.parse(event.at);
      if (event.kind === "merged") {
        if (mergeIndex === -1) {
          mergeIndex = i;
          anyMergeAt = at;
        }
        if (at < floor) floor = at;
      }
      if (
        event.kind === "reopened" &&
        (at > lastReopenAt || (at === lastReopenAt && i > lastReopenIdx))
      ) {
        lastReopenAt = at;
        lastReopenIdx = i;
      }
    }
    if (!Number.isFinite(floor)) return ids;
    let hasAfterMerge = false;
    let trailingBefore: ContributionEvent | null = null;
    for (let i = 0; i < list.length; i++) {
      const event = list[i]!;
      if (event.kind !== "closed") continue;
      const at = Date.parse(event.at);
      const isAfterMerge =
        anyMergeAt !== null
          ? at > anyMergeAt || (at === anyMergeAt && i > mergeIndex)
          : at >= floor;
      if (isAfterMerge) {
        hasAfterMerge = true;
        ids.add(event.id);
      } else {
        const isAfterLastReopen =
          at > lastReopenAt || (at === lastReopenAt && i > lastReopenIdx);
        if (isAfterLastReopen && floor - at <= 5_000) {
          trailingBefore = event;
        }
      }
    }
    if (!hasAfterMerge && trailingBefore) ids.add(trailingBefore.id);
    return ids;
  };
  const stateAt = (row: ContributionRecord, cutoff: number): State | null => {
    if (Date.parse(row.lifecycle!.createdAt) >= cutoff) return null;
    if (row.mergedAt && Date.parse(row.mergedAt) < cutoff) return "MERGED";
    if (row.lifecycle!.frozenState) return row.lifecycle!.frozenState;
    let state: State = "OPEN";
    const mergeCloseIds = mergeCloseIdsOf(row);
    for (const event of [...row.lifecycle!.events].sort(
      (a, b) => Date.parse(a.at) - Date.parse(b.at)
    )) {
      if (Date.parse(event.at) >= cutoff) break;
      if (event.kind === "merged" || mergeCloseIds.has(event.id)) continue;
      state = event.kind === "closed" ? "CLOSED" : "OPEN";
    }
    return state;
  };
  const states = new Map<string, State>();
  const stateKey = (row: ContributionRecord) =>
    rowKey(row);
  let open = 0;
  const events: {
    row: ContributionRecord;
    kind: "created" | ContributionEvent["kind"];
    at: string;
  }[] = [];
  for (const row of rows) {
    const state = stateAt(row, start);
    if (state) {
      states.set(stateKey(row), state);
      if (state === "OPEN") open++;
    }
    events.push({ row, kind: "created", at: row.lifecycle!.createdAt });
    const mergeCloseIds = mergeCloseIdsOf(row);
    for (const event of row.lifecycle!.events)
      if (event.kind !== "merged" && !mergeCloseIds.has(event.id))
        events.push({ row, kind: event.kind, at: event.at });
    if (row.mergedAt) events.push({ row, kind: "merged", at: row.mergedAt });
  }
  const baseline = open;
  const days = new Map<
    string,
    {
      date: string;
      created: number;
      merged: number;
      closedUnmerged: number;
      reopened: number;
      open: number;
      delta: number;
    }
  >();
  for (
    let day = window.startDate;
    day <= window.endDate;
    day = shiftContributionDate(day, 1)
  )
    days.set(day, {
      date: day,
      created: 0,
      merged: 0,
      closedUnmerged: 0,
      reopened: 0,
      open: 0,
      delta: 0
    });
  const dayOf = contributionDayLookup(window);
  const ordered = events
    .map((event) => ({ event, time: Date.parse(event.at) }))
    .filter(({ time }) => time >= start && time < end)
    .sort((a, b) => a.time - b.time);
  for (const { event, time } of ordered) {
    const day = days.get(dayOf(time)!)!;
    const id = stateKey(event.row),
      state = states.get(id);
    if (event.kind === "created") {
      day.created++;
      states.set(id, "OPEN");
      open++;
      day.delta++;
    }
    if (event.kind === "merged" && state !== "MERGED") {
      day.merged++;
      if (state === "OPEN") {
        open--;
        day.delta--;
      }
      states.set(id, "MERGED");
    }
    if (
      event.kind === "closed" &&
      state === "OPEN" &&
      event.row.mergedAt !== event.at
    ) {
      day.closedUnmerged++;
      open--;
      day.delta--;
      states.set(id, "CLOSED");
    }
    if (event.kind === "reopened" && state === "CLOSED") {
      day.reopened++;
      open++;
      day.delta++;
      states.set(id, "OPEN");
    }
    day.open = open;
  }
  // Fill stock forward through zero-event days using the daily net transitions.
  open = baseline;
  for (const day of days.values()) {
    open += day.delta;
    day.open = open;
  }
  const cohort = rows.filter(
    (row) =>
      Date.parse(row.lifecycle!.createdAt) >= start &&
      Date.parse(row.lifecycle!.createdAt) < end
  );
  const cohortMerged = cohort.filter(
    (row) => row.mergedAt && Date.parse(row.mergedAt) < end
  ).length;
  const cohortClosed = cohort.filter(
    (row) => stateAt(row, end) === "CLOSED"
  ).length;
  const unmergedAt = (cutoff: number) =>
    rows.filter((row) => {
      const state = stateAt(row, cutoff);
      return state === "OPEN" || state === "CLOSED";
    }).length;
  const closedAt = (cutoff: number) =>
    rows.filter((row) => stateAt(row, cutoff) === "CLOSED").length;
  const values = [...days.values()].map(({ delta: _delta, ...day }) => day);
  return {
    complete,
    baseline,
    ending: open,
    days: values,
    created: values.reduce((sum, day) => sum + day.created, 0),
    merged: values.reduce((sum, day) => sum + day.merged, 0),
    closedUnmerged: values.reduce((sum, day) => sum + day.closedUnmerged, 0),
    reopened: values.reduce((sum, day) => sum + day.reopened, 0),
    cohortCreated: cohort.length,
    cohortMerged,
    cohortClosed,
    cohortNotMerged: cohort.length - cohortMerged,
    unmergedBaseline: unmergedAt(start),
    unmergedEnding: unmergedAt(end),
    closedBaseline: closedAt(start),
    closedEnding: closedAt(end),
    cohortMergePercentage: cohort.length
      ? (cohortMerged / cohort.length) * 100
      : 0
  };
}

export type ContributionAccountScope = { profileId: string; host: string; viewerId: string };
export type ContributionCoverage = { start: string; end: string };
export type ContributionSyncMode = "automatic" | "refresh" | "recheck" | "retry-sso" | "backfill" | "rebuild";
export type ContributionCollectionStage =
  | "discovering"
  | "authored"
  | "repositories"
  | "timelines"
  /** Adding line counts to saved pull requests. */
  | "lines"
  /** Reading commits pushed straight to default branches; counts repositories. */
  | "commits";
export type ContributionProgress = {
  stage: ContributionCollectionStage;
  completed: number;
  total: number | null;
};
export type ContributionLedger = {
  identity: ContributionIdentity;
  records: ContributionRecord[];
  coverage: ContributionCoverage[];
  coveredFrom: string | null;
  syncedThrough: string | null;
  /** Instant of the last successful settle, interpreted in the selected zone. */
  settledAt: string | null;
  partialFrom: string | null;
  status: "collecting" | "complete" | "partial" | "canceled";
  blockedOrganizations: ContributionBlockedOrganization[];
  blockedRepoIds: string[];
  issues: ContributionSnapshot["issues"];
  retryAt: string | null;
  repoIndex: number;
  repoCount: number | null;
  progress?: ContributionProgress | null;
  accessibleComplete: boolean;
  authoredComplete: boolean;
  lostRepoCount: number;
};

export const CONTRIBUTION_RANGES = [
  { value: "today", label: "Today" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "6m", label: "6 months" },
  { value: "1y", label: "1 year" },
  { value: "custom", label: "Custom" }
] as const;
export type ContributionRange = (typeof CONTRIBUTION_RANGES)[number]["value"];
export function contributionRangeDates(
  range: Exclude<ContributionRange, "custom">,
  timezone: string,
  now = new Date()
): { startDate: string; endDate: string } {
  const today = localContributionDate(now, timezone);
  if (range === "6m" || range === "1y")
    return { startDate: previousContributionMonths(today, range === "6m" ? 6 : 12), endDate: today };
  return { startDate: shiftContributionDate(today, range === "today" ? 0 : -Number(range)), endDate: today };
}

export function contributionCoverageUnion(ranges: readonly ContributionCoverage[]): ContributionCoverage[] {
  const merged: ContributionCoverage[] = [];
  for (const range of [...ranges].sort((a, b) => a.start.localeCompare(b.start))) {
    if (range.start >= range.end) continue;
    const previous = merged.at(-1);
    if (!previous || previous.end < range.start) merged.push({ ...range });
    else if (range.end > previous.end) previous.end = range.end;
  }
  return merged;
}

export function contributionCoverageGap(
  coverage: readonly ContributionCoverage[],
  bounds: ContributionCoverage
): ContributionCoverage | null {
  let start = bounds.start;
  for (const range of coverage) {
    if (range.end <= start) continue;
    if (range.start > start) return { start, end: range.start < bounds.end ? range.start : bounds.end };
    start = range.end;
    if (start >= bounds.end) return null;
  }
  return start < bounds.end ? { start, end: bounds.end } : null;
}
