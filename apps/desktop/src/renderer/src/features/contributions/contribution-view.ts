import {
  aggregateAuthorFlow,
  aggregateContributions,
  contributionChurn,
  contributionCoverageGap,
  contributionDayLookup,
  contributionLineCounts,
  contributionRows,
  dayStart,
  shiftContributionDate,
  type ContributionCoverage,
  type ContributionCollectionStage,
  type ContributionShareIdentity,
  type ContributionLedger,
  type ContributionLines,
  type ContributionOptions,
  type ContributionProgress,
  type ContributionRecord,
  type ContributionWindow
} from "@pwrgit/shared";

export type OrgFilter = "include" | "exclude";
export type OwnerFilters = ReadonlyMap<string, OrgFilter>;

function combineAccounts(accounts: readonly ContributionLedger[]): {
  identity: ContributionShareIdentity;
  records: ContributionRecord[];
} {
  const first = accounts[0];
  if (!first) return { identity: { id: "", host: "", login: "" }, records: [] };
  if (accounts.length === 1)
    return { identity: first.identity, records: first.records };
  const id = "selected-viewers";
  const scope = accounts
    .map((account) => [account.identity.host, account.identity.id])
    .sort();
  const viewerOwnerIds = new Set<string>();
  const records = accounts.flatMap((account) => {
    const host = account.identity.host;
    const viewerId = account.identity.id;
    const repos = new Map<string, ContributionRecord["repo"]>();
    return account.records.map((record) => {
      let repo = repos.get(record.repo.id);
      if (!repo) {
        repo = {
          ...record.repo,
          id: JSON.stringify([host, record.repo.id]),
          ownerId: JSON.stringify([host, record.repo.ownerId])
        };
        repos.set(record.repo.id, repo);
        if (
          repo.ownerKind === "user" &&
          repo.owner.toLowerCase() === account.identity.login.toLowerCase()
        )
          viewerOwnerIds.add(repo.ownerId);
      }
      return {
        ...record,
        repo,
        mergedBy: record.mergedBy === viewerId ? id : null,
        author: record.author === viewerId ? id : null
      };
    });
  });
  return {
    identity: {
      id,
      host: JSON.stringify(scope),
      login: "",
      viewerOwnerIds: [...viewerOwnerIds]
    },
    records
  };
}

function passesOrgFilter(
  ownerId: string,
  filters: OwnerFilters,
  hasIncludes: boolean
) {
  const filter = filters.get(ownerId);
  return hasIncludes ? filter === "include" : filter !== "exclude";
}

export function completeDayStatistics<
  Day extends { date: string; total: number; added?: number; deleted?: number }
>(days: Day[], today: string, isCovered: (date: string) => boolean) {
  let count = 0,
    total = 0,
    added = 0,
    deleted = 0,
    active = 0,
    current = 0,
    longest = 0;
  let streakEnd: string | null = null;
  let busiest: Day | null = null;
  for (const day of days) {
    if (day.date >= today || !isCovered(day.date)) {
      current = 0;
      continue;
    }
    count++;
    total += day.total;
    added += day.added ?? 0;
    deleted += day.deleted ?? 0;
    if (day.total) {
      active++;
      current++;
      if (current > longest) {
        longest = current;
        streakEnd = day.date;
      }
      if (!busiest || day.total > busiest.total) busiest = day;
    } else current = 0;
  }
  return {
    completeDays: count,
    active,
    longest,
    streakEnd,
    busiest,
    average: count ? total / count : null,
    averageAdded: count ? added / count : null,
    averageDeleted: count ? deleted / count : null
  };
}

export type PreparedContributionAccounts = {
  identity: ContributionShareIdentity;
  records: ContributionRecord[];
  /** Line counts computed over the whole ledger so promotion subtractions stay exact across any view window. */
  lines: Map<string, ContributionLines>;
};

export function prepareContributionAccounts(
  accounts: readonly ContributionLedger[]
): PreparedContributionAccounts {
  const { identity, records } = combineAccounts(accounts);
  return {
    identity,
    records,
    lines: contributionLineCounts(records)
  };
}

export function contributionView(
  accounts: readonly ContributionLedger[],
  window: ContributionWindow,
  todayWindow: ContributionWindow,
  filters: OwnerFilters,
  options: ContributionOptions,
  prepared: PreparedContributionAccounts = prepareContributionAccounts(accounts)
) {
  const { timezone } = window;
  const { identity, records, lines } = prepared;
  const hasIncludes = [...filters.values()].includes("include");
  const filtered = filters.size
    ? records.filter((record) =>
        passesOrgFilter(record.repo.ownerId, filters, hasIncludes)
      )
    : records;
  // Every pass below except the authored flow reads only rows on or after the
  // earliest instant this view shows (the range, or the 30 pace days before
  // today). Narrow once, so a 30-day view of a year-long ledger scans a
  // month of rows, not the year, on each of its passes.
  const earliest = Math.min(
    Date.parse(window.start),
    Date.parse(dayStart(shiftContributionDate(todayWindow.startDate, -30), timezone))
  );
  const inView = (record: ContributionRecord) =>
    !record.mergedAt ||
    Date.parse(record.mergedAt) >= earliest ||
    (record.lifecycle !== undefined && Date.parse(record.lifecycle.createdAt) >= earliest);
  const recent = filtered.filter(inView);
  const recentAll = filters.size ? records.filter(inView) : recent;
  const windowAggregate = aggregateContributions(
    recent,
    identity.id,
    window,
    options,
    lines
  );
  const linesOf = (record: ContributionRecord): ContributionLines | undefined =>
    lines.get(`${record.repo.id}\n${record.id}`);
  const lineUnit = options.unit === "lines";
  const ranked = new Map<
    string,
    {
      id: string;
      name: string;
      kind: string;
      total: number;
      added: number;
      deleted: number;
      counted: number;
    }
  >();
  for (const record of contributionRows(recentAll, identity.id, window, options)) {
    const { repo } = record;
    const entry = ranked.get(repo.ownerId) ?? {
      id: repo.ownerId,
      name: repo.owner,
      kind: repo.ownerKind === "user" ? "personal" : "",
      total: 0,
      added: 0,
      deleted: 0,
      counted: 0
    };
    entry.total++;
    const counts = linesOf(record);
    if (counts) {
      entry.counted++;
      entry.added += counts.added;
      entry.deleted += counts.deleted;
    }
    ranked.set(repo.ownerId, entry);
  }
  const orgs = [...ranked.values()].sort(
    (a, b) =>
      (lineUnit ? contributionChurn(b) - contributionChurn(a) : 0) ||
      b.total - a.total ||
      a.name.localeCompare(b.name)
  );
  const todayRecords = contributionRows(
    recent,
    identity.id,
    todayWindow,
    options
  );
  const paceStart = shiftContributionDate(todayWindow.startDate, -30);
  const paceWindow = {
    ...todayWindow,
    startDate: paceStart,
    start: dayStart(paceStart, timezone),
    endDate: shiftContributionDate(todayWindow.startDate, -1),
    end: todayWindow.start,
    partialDay: false
  };
  const coverageByDate = new Map<string, boolean>();
  const isCovered = (date: string) => {
    const cached = coverageByDate.get(date);
    if (cached !== undefined) return cached;
    const bounds: ContributionCoverage = {
      start: dayStart(date, timezone),
      end: dayStart(shiftContributionDate(date, 1), timezone)
    };
    const covered =
      accounts.length > 0 &&
      accounts.every(
        (account) => !contributionCoverageGap(account.coverage, bounds)
      );
    coverageByDate.set(date, covered);
    return covered;
  };
  const statsDays =
    options.interval === "hour"
      ? aggregateContributions(recent, identity.id, paceWindow, {
          ...options,
          interval: "day"
        }, lines).days
      : windowAggregate.days;
  // Active days and streaks stay about landings (PRs and direct commits); in
  // Lines the busiest day is the one with the most lines changed.
  const counts = completeDayStatistics(statsDays, todayWindow.startDate, isCovered);
  const stats = lineUnit
    ? {
        ...counts,
        busiest: completeDayStatistics(
          statsDays.map((day) => ({ ...day, total: contributionChurn(day) })),
          todayWindow.startDate,
          isCovered
        ).busiest
      }
    : counts;
  const paceDays = new Map<string, { startMs: number; isStandard24h: boolean }>();
  for (
    let day = paceStart;
    day < todayWindow.startDate;
    day = shiftContributionDate(day, 1)
  ) {
    if (!isCovered(day)) continue;
    const startMs = Date.parse(dayStart(day, timezone));
    const endMs = Date.parse(dayStart(shiftContributionDate(day, 1), timezone));
    paceDays.set(day, { startMs, isStandard24h: endMs - startMs === 86_400_000 });
  }
  const todayStartMs = Date.parse(todayWindow.start);
  const todayEndMs = Date.parse(todayWindow.end);
  const todayNextStartMs = Date.parse(
    dayStart(shiftContributionDate(todayWindow.startDate, 1), timezone)
  );
  const todayIsStandard24h =
    todayNextStartMs - todayStartMs === 86_400_000 &&
    todayEndMs >= todayStartMs &&
    todayEndMs < todayNextStartMs;
  const todayCutoffSec = Math.floor((todayEndMs - todayStartMs) / 1000);
  let clock: Intl.DateTimeFormat | null = null;
  let cutoffClock: string | null = null;
  const isAtOrBeforeCutoff = (at: number, dayInfo: { startMs: number; isStandard24h: boolean }) => {
    if (todayIsStandard24h && dayInfo.isStandard24h) {
      return Math.floor((at - dayInfo.startMs) / 1000) <= todayCutoffSec;
    }
    if (clock === null) {
      clock = new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
      });
      cutoffClock = clock.format(new Date(todayWindow.end));
    }
    return clock.format(new Date(at)) <= cutoffClock!;
  };
  const paceDayOf = contributionDayLookup(paceWindow);
  let priorAtThisTime = 0,
    priorAdded = 0;
  for (const record of contributionRows(
    recent,
    identity.id,
    paceWindow,
    options
  )) {
    const at = Date.parse(record.mergedAt!);
    const day = paceDayOf(at);
    const dayInfo = day === null ? undefined : paceDays.get(day);
    if (dayInfo && isAtOrBeforeCutoff(at, dayInfo)) {
      priorAtThisTime++;
      priorAdded += linesOf(record)?.added ?? 0;
    }
  }
  const todayLines = { added: 0, deleted: 0, counted: 0 };
  for (const record of todayRecords) {
    const counts = linesOf(record);
    if (!counts) continue;
    todayLines.counted++;
    todayLines.added += counts.added;
    todayLines.deleted += counts.deleted;
  }
  // How each repository and owner landed work in the window, for the Via
  // column: pull requests, direct commits, or both.
  const via = new Map<string, { prs: number; commits: number }>();
  const { via: _via, ...unfiltered } = options;
  for (const record of contributionRows(recent, identity.id, window, unfiltered))
    for (const key of [record.repo.id, record.repo.ownerId]) {
      const entry = via.get(key) ?? { prs: 0, commits: 0 };
      if (record.kind === "commit") entry.commits++;
      else entry.prs++;
      via.set(key, entry);
    }
  const flow = aggregateAuthorFlow(filtered, identity.id, window);
  return {
    identity,
    filtered,
    orgs,
    data: windowAggregate,
    stats,
    todayRecords,
    flow,
    created: contributionRows(recent, identity.id, window, {
      metric: "created"
    }).length,
    authoredMerges: windowAggregate.authored,
    typical: paceDays.size ? priorAtThisTime / paceDays.size : null,
    typicalAdded: paceDays.size ? priorAdded / paceDays.size : null,
    todayLines,
    lines,
    linesOf,
    via,
    flowComplete:
      accounts.length > 0 &&
      accounts.every((account) => account.authoredComplete) &&
      flow.complete
  };
}

const STAGE_ORDER: readonly ContributionCollectionStage[] = [
  "discovering",
  "authored",
  "repositories",
  "timelines",
  "lines",
  "commits"
];

export function summarizeCollectionProgress(
  ledgers: readonly ContributionLedger[],
  /** Progress polled during a short pass, whose ledger reads carry none. */
  polled: readonly ContributionProgress[] = []
): ContributionProgress | null {
  const active: ContributionProgress[] = [...polled];
  for (const ledger of ledgers) {
    if (ledger.progress) {
      active.push(ledger.progress);
    } else if (
      ledger.progress === undefined &&
      !ledger.accessibleComplete &&
      ledger.repoCount !== null &&
      ledger.repoCount > 0
    ) {
      active.push({
        stage: "repositories",
        completed: Math.min(ledger.repoIndex, ledger.repoCount),
        total: ledger.repoCount
      });
    }
  }
  if (!active.length) return null;
  const stage =
    STAGE_ORDER.find((candidate) =>
      active.some((item) => item.stage === candidate)
    ) ?? active[0]!.stage;
  const matching = active.filter((item) => item.stage === stage);
  const completed = matching.reduce((sum, item) => sum + item.completed, 0);
  const total = matching.every((item) => item.total !== null)
    ? matching.reduce((sum, item) => sum + item.total!, 0)
    : null;
  return {
    stage,
    completed: total !== null ? Math.min(completed, total) : completed,
    total
  };
}

export function formatProgressStamp(progress: ContributionProgress): string {
  const { stage, completed, total } = progress;
  const count = completed.toLocaleString();
  const limit = total !== null && total > 0 ? total.toLocaleString() : null;
  if (stage === "discovering")
    return limit ? `${count} of ${limit} repos` : "Finding repos…";
  if (stage === "authored")
    return limit
      ? `${count} of ${limit} PRs`
      : completed > 0
        ? `${count} PRs read`
        : "Reading PRs…";
  if (stage === "timelines")
    return limit ? `${count} of ${limit} histories` : "Reading histories…";
  if (stage === "lines")
    return limit ? `${count} of ${limit} line counts` : "Adding line counts…";
  if (stage === "commits")
    return limit ? `Direct commits · ${count} of ${limit} repos` : "Finding direct commits…";
  return limit ? `${count} of ${limit} repos` : "Scanning repos…";
}

export function formatProgressBanner(progress: ContributionProgress): string {
  const { stage, completed, total } = progress;
  const count = completed.toLocaleString();
  const limit = total !== null && total > 0 ? total.toLocaleString() : null;
  if (stage === "discovering")
    return limit
      ? `Finding repositories (${count} of ${limit})…`
      : "Finding repositories…";
  if (stage === "authored")
    return limit
      ? `Reading authored PRs (${count} of ${limit})…`
      : "Reading authored PRs…";
  if (stage === "timelines")
    return limit
      ? `Reading PR histories (${count} of ${limit})…`
      : "Reading PR histories…";
  if (stage === "lines")
    return limit
      ? `Adding line counts to saved PRs (${count} of ${limit}). PR totals are already up to date.`
      : "Adding line counts to saved PRs. PR totals are already up to date.";
  if (stage === "commits")
    return limit
      ? `Reading commits pushed straight to default branches (${count} of ${limit} repositories). PR totals are already up to date.`
      : "Finding repositories with commits pushed straight to default branches. PR totals are already up to date.";
  return limit
    ? `Scanning repositories (${count} of ${limit})…`
    : "Scanning repositories…";
}

/** Saved pull requests (never direct commits) and how many have line counts. */
export function lineCoverage(ledgers: readonly ContributionLedger[]) {
  let total = 0,
    counted = 0,
    commits = 0;
  for (const ledger of ledgers)
    for (const record of ledger.records) {
      if (record.kind === "commit") {
        commits++;
        continue;
      }
      total++;
      if (typeof record.additions === "number" && typeof record.deletions === "number")
        counted++;
    }
  return { total, counted, commits };
}
