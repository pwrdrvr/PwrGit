import {
  aggregateAuthorFlow,
  aggregateContributions,
  contributionCoverageGap,
  contributionRows,
  dayStart,
  localContributionDate,
  shiftContributionDate,
  type ContributionCoverage,
  type ContributionCollectionStage,
  type ContributionShareIdentity,
  type ContributionLedger,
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

export function completeDayStatistics(
  days: { date: string; total: number }[],
  today: string,
  isCovered: (date: string) => boolean
) {
  let count = 0,
    total = 0,
    active = 0,
    current = 0,
    longest = 0;
  let streakEnd: string | null = null;
  let busiest: { date: string; total: number } | null = null;
  for (const day of days) {
    if (day.date >= today || !isCovered(day.date)) {
      current = 0;
      continue;
    }
    count++;
    total += day.total;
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
    average: count ? total / count : null
  };
}

export function contributionView(
  accounts: readonly ContributionLedger[],
  window: ContributionWindow,
  todayWindow: ContributionWindow,
  filters: OwnerFilters,
  options: ContributionOptions
) {
  const { timezone } = window;
  const { identity, records } = combineAccounts(accounts);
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
    options
  );
  const ranked = new Map<
    string,
    { id: string; name: string; kind: string; total: number }
  >();
  for (const { repo } of contributionRows(
    recentAll,
    identity.id,
    window,
    options
  )) {
    const entry = ranked.get(repo.ownerId) ?? {
      id: repo.ownerId,
      name: repo.owner,
      kind: repo.ownerKind === "user" ? "personal" : "",
      total: 0
    };
    entry.total++;
    ranked.set(repo.ownerId, entry);
  }
  const orgs = [...ranked.values()].sort(
    (a, b) => b.total - a.total || a.name.localeCompare(b.name)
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
  const isCovered = (date: string) => {
    const bounds: ContributionCoverage = {
      start: dayStart(date, timezone),
      end: dayStart(shiftContributionDate(date, 1), timezone)
    };
    return (
      accounts.length > 0 &&
      accounts.every(
        (account) => !contributionCoverageGap(account.coverage, bounds)
      )
    );
  };
  const statsDays =
    options.interval === "hour"
      ? aggregateContributions(recent, identity.id, paceWindow, {
          ...options,
          interval: "day"
        }).days
      : windowAggregate.days;
  const stats = completeDayStatistics(
    statsDays,
    todayWindow.startDate,
    isCovered
  );
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const cutoffClock = clock.format(new Date(todayWindow.end));
  const paceDays = new Set<string>();
  for (
    let day = paceStart;
    day < todayWindow.startDate;
    day = shiftContributionDate(day, 1)
  ) {
    if (isCovered(day)) paceDays.add(day);
  }
  let priorAtThisTime = 0;
  for (const record of contributionRows(
    recent,
    identity.id,
    paceWindow,
    options
  )) {
    const date = new Date(record.mergedAt!);
    if (
      paceDays.has(localContributionDate(date, timezone)) &&
      clock.format(date) <= cutoffClock
    )
      priorAtThisTime++;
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
  "timelines"
];

export function summarizeCollectionProgress(
  ledgers: readonly ContributionLedger[]
): ContributionProgress | null {
  const active: ContributionProgress[] = [];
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
  return limit
    ? `Scanning repositories (${count} of ${limit})…`
    : "Scanning repositories…";
}
