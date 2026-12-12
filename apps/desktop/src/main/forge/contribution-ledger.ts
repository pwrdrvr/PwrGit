import {
  contributionCoverageUnion,
  type ContributionAccountScope,
  type ContributionBlockedOrganization,
  type ContributionCoverage,
  type ContributionIdentity,
  type ContributionLedger,
  type ContributionProgress,
  type ContributionRecord,
  type ContributionRepo,
  type ContributionSnapshot,
  type ContributionSyncMode
} from "@pwrgit/shared";
import type { DB } from "../persistence/db";

export const CONTRIBUTION_RETENTION_MS = 400 * 86_400_000;
export const CONTRIBUTION_REPO_CAP = 10_000;
export const CONTRIBUTION_RECORD_CAP = 20_000;

type StoredRecord = Omit<ContributionRecord, "repo">;
type Metadata = Omit<ContributionLedger, "identity" | "records">;
export type ContributionRetryTargets = {
  repositories: string[];
  organizations: ContributionBlockedOrganization[];
};
type Checkpoint = {
  mode: ContributionSyncMode;
  recentFirst: boolean;
  retryTargets?: ContributionRetryTargets;
  snapshot: ContributionSnapshot;
};
type StoredCheckpoint = {
  mode: ContributionSyncMode;
  recentFirst: boolean;
  retryTargets?: ContributionRetryTargets;
  snapshot: ReturnType<typeof encodeSnapshot>;
};
type MetaRow = {
  viewer_id: string;
  login: string;
  metadata: string;
  checkpoint: string | null;
};
type LegacySnapshot = Omit<ContributionSnapshot, "records"> & {
  records: (StoredRecord & { repoId: string })[];
};

const accountArgs = ({ profileId, host, viewerId }: ContributionAccountScope) =>
  [profileId, host, viewerId] as const;

export function decodeLegacyContributionSnapshot(
  value: string
): ContributionSnapshot {
  const stored = JSON.parse(value) as LegacySnapshot;
  const repos = new Map(stored.repos.map((repo) => [repo.id, repo]));
  return {
    ...stored,
    inventorySeen:
      stored.inventorySeen ??
      stored.repos
        .filter((repo) => repo.source !== "authored_inventory")
        .map((repo) => repo.id),
    records: stored.records.map(({ repoId, ...record }) => {
      const repo = repos.get(repoId);
      if (!repo)
        throw new Error("Saved contribution repository identity is invalid.");
      return { ...record, repo };
    })
  };
}

// Collection checkpoints carry UTC bounds. Civil dates belong to the view.
function encodeSnapshot({
  window,
  records,
  ...snapshot
}: ContributionSnapshot) {
  return {
    ...snapshot,
    window: { start: window.start, end: window.end },
    records: records.map(({ repo, ...record }) => ({
      ...record,
      repoId: repo.id
    }))
  };
}
function decodeCheckpoint(value: string): Checkpoint {
  const { mode, snapshot, recentFirst, retryTargets } = JSON.parse(value) as StoredCheckpoint;
  const { start, end } = snapshot.window;
  const window = {
    start,
    end,
    timezone: "UTC",
    startDate: start.slice(0, 10),
    endDate: end.slice(0, 10)
  };
  return {
    mode,
    recentFirst,
    ...(retryTargets ? { retryTargets } : {}),
    snapshot: decodeLegacyContributionSnapshot(
      JSON.stringify({ ...snapshot, window })
    )
  };
}

export function emptyContributionLedger(
  identity: ContributionIdentity
): ContributionLedger {
  return {
    identity,
    records: [],
    coverage: [],
    coveredFrom: null,
    syncedThrough: null,
    settledAt: null,
    partialFrom: null,
    status: "partial",
    blockedOrganizations: [],
    blockedRepoIds: [],
    issues: [],
    retryAt: null,
    repoIndex: 0,
    repoCount: null,
    progress: null,
    accessibleComplete: false,
    authoredComplete: false,
    lostRepoCount: 0
  };
}

function setCoverage(
  ledger: ContributionLedger,
  coverage: ContributionCoverage[]
) {
  ledger.coverage = contributionCoverageUnion(coverage);
  ledger.coveredFrom = ledger.coverage.at(-1)?.start ?? null;
  ledger.syncedThrough = ledger.coverage.at(-1)?.end ?? null;
}

export function contributionRecordKey(record: ContributionRecord): string {
  return JSON.stringify([record.repo.id, record.id]);
}

/** A resumed pass or overlapping snapshot may contain older lifecycle state. */
export function combineContributionRecord(
  previous: ContributionRecord | undefined,
  next: ContributionRecord
): ContributionRecord {
  if (!previous) return next;
  const incoming = next.lifecycle;
  const saved = previous.lifecycle;
  const takeIncoming =
    incoming &&
    (!saved ||
      Date.parse(incoming.updatedAt) > Date.parse(saved.updatedAt) ||
      (Date.parse(incoming.updatedAt) === Date.parse(saved.updatedAt) &&
        incoming.complete &&
        (!saved.complete ||
          Boolean(saved.frozenState && !incoming.frozenState))));
  const lifecycle = takeIncoming ? incoming : saved;
  return {
    ...next,
    mergedAt: next.mergedAt ?? previous.mergedAt,
    mergedBy: next.mergedBy ?? previous.mergedBy,
    author: next.author ?? previous.author,
    ...(lifecycle ? { lifecycle } : {}),
    ...lineFields(previous, next)
  };
}

const LINE_FIELDS = [
  "additions",
  "deletions",
  "changedFiles",
  "baseRef",
  "headRef"
] as const;
/** A page read without line fields never erases counts saved earlier. */
function lineFields(previous: ContributionRecord, next: ContributionRecord) {
  const fields: Partial<ContributionRecord> = {};
  for (const field of LINE_FIELDS) {
    const value = next[field] !== undefined ? next[field] : previous[field];
    if (value !== undefined) Object.assign(fields, { [field]: value });
  }
  return fields;
}

export type ContributionLineUpdate = {
  repoId: string;
  id: string;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  baseRef?: string;
  headRef?: string;
};

const REPO_PUSHED_AT_SKEW_MS = 60_000;

export function isRepoDormantForWindow(
  repo: ContributionRepo,
  windowStart: string
): boolean {
  if (repo.pushedAt === undefined) return false;
  if (repo.pushedAt === null) return true;
  const pushedMs = Date.parse(repo.pushedAt);
  const startMs = Date.parse(windowStart);
  return (
    Number.isFinite(pushedMs) &&
    Number.isFinite(startMs) &&
    pushedMs < startMs - REPO_PUSHED_AT_SKEW_MS
  );
}

function scannableRepoCounts(snapshot: ContributionSnapshot): {
  done: number;
  total: number;
} {
  let total = 0;
  let done = 0;
  for (let index = 0; index < snapshot.repos.length; index++) {
    const repo = snapshot.repos[index]!;
    if (
      repo.source === "authored_inventory" ||
      isRepoDormantForWindow(repo, snapshot.window.start)
    )
      continue;
    total++;
    if (index < snapshot.repoIndex) done++;
  }
  return { done, total };
}

export function snapshotProgress(
  snapshot: ContributionSnapshot,
  recentFirst = false
): ContributionProgress | null {
  if (snapshot.accessibleComplete || snapshot.status === "complete") return null;
  const { done: reposDone, total: reposTotal } = scannableRepoCounts(snapshot);
  const discoveryIssue = snapshot.issues.some(
    (issue) =>
      issue.message.startsWith("Repository discovery:") ||
      issue.message.startsWith("Recently pushed repositories:") ||
      issue.message.startsWith("Organization discovery:")
  );
  const discoveryDone =
    (snapshot.inventoryComplete && snapshot.organizationsComplete) ||
    snapshot.authoredInventory.received > 0 ||
    snapshot.authoredInventory.complete ||
    Boolean(snapshot.authoredInventory.exhausted) ||
    snapshot.repoIndex > 0 ||
    discoveryIssue;
  if (!discoveryDone) {
    const total = snapshot.inventoryExpected;
    const raw = snapshot.recentOnly
      ? snapshot.repos.length
      : snapshot.inventoryReceived;
    return {
      stage: "discovering",
      completed: total !== null ? Math.min(raw, total) : raw,
      total
    };
  }
  const authoredIssue = snapshot.issues.some((issue) =>
    issue.message.startsWith("Authored PR inventory:")
  );
  const authoredDone =
    snapshot.authoredInventory.complete ||
    Boolean(snapshot.authoredInventory.exhausted) ||
    (!recentFirst && snapshot.repoIndex > 0) ||
    authoredIssue;
  const authoredProgress = (): ContributionProgress => {
    const total = recentFirst ? null : snapshot.authoredInventory.expected;
    const raw =
      snapshot.authoredInventory.received +
      (snapshot.authoredInventory.skipped ?? 0);
    return {
      stage: "authored",
      completed: total !== null ? Math.min(raw, total) : raw,
      total
    };
  };
  const reposPending =
    snapshot.repoIndex < snapshot.repos.length && reposDone < reposTotal;
  const reposProgress = (): ContributionProgress => ({
    stage: "repositories",
    completed: reposDone,
    total: reposTotal
  });
  if (recentFirst) {
    if (reposPending) return reposProgress();
    if (!authoredDone) return authoredProgress();
  } else {
    if (!authoredDone) return authoredProgress();
    if (reposPending) return reposProgress();
  }
  const blockedOrgs = new Set(
    (snapshot.blockedOrganizations ?? [])
      .map((org) => org.login?.toLowerCase())
      .filter((login): login is string => Boolean(login))
  );
  const blockedLifecycles = new Set(snapshot.blockedLifecycleIds ?? []);
  let timelinesTotal = 0;
  let timelinesDone = 0;
  for (const record of snapshot.records) {
    if (!record.lifecycle) continue;
    const orgBlocked =
      record.repo.ownerKind === "organization" &&
      blockedOrgs.has(record.repo.owner.toLowerCase());
    if (orgBlocked || blockedLifecycles.has(record.id)) continue;
    timelinesTotal++;
    if (record.lifecycle.complete) timelinesDone++;
  }
  if (timelinesTotal > 0)
    return {
      stage: "timelines",
      completed: timelinesDone,
      total: timelinesTotal
    };
  return {
    stage: "repositories",
    completed: reposDone,
    total: reposTotal > 0 ? reposTotal : null
  };
}

function checkpointProgress(
  ledger: ContributionLedger,
  snapshot: ContributionSnapshot,
  recentFirst = false
) {
  const { done: reposDone, total: reposTotal } = scannableRepoCounts(snapshot);
  return {
    ...ledger,
    status: snapshot.status,
    issues: snapshot.issues,
    retryAt: snapshot.retryAt,
    repoIndex: reposDone,
    repoCount: snapshot.inventoryComplete
      ? reposTotal
      : snapshot.inventoryExpected,
    progress: snapshotProgress(snapshot, recentFirst),
    blockedOrganizations:
      snapshot.blockedOrganizations ??
      (snapshot.status === "collecting" ? ledger.blockedOrganizations : []),
    blockedRepoIds:
      snapshot.blockedRepoIds ??
      (snapshot.status === "collecting" ? ledger.blockedRepoIds : []),
    accessibleComplete:
      snapshot.accessibleComplete ?? snapshot.status === "complete"
  };
}

export class ContributionLedgerStore {
  constructor(private readonly db: DB) {}

  private ensure(
    scope: ContributionAccountScope,
    identity: ContributionIdentity
  ) {
    const {
      records: _records,
      identity: _identity,
      ...metadata
    } = emptyContributionLedger(identity);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO contribution_ledger(profile_id,host,viewer_id,login,updated_at,metadata)
       VALUES (?,?,?,?,?,?)`
      )
      .run(
        ...accountArgs(scope),
        identity.login,
        new Date().toISOString(),
        JSON.stringify(metadata)
      );
  }

  private row(scope: ContributionAccountScope): MetaRow | undefined {
    return this.db
      .prepare(
        "SELECT viewer_id,login,metadata,checkpoint FROM contribution_ledger WHERE profile_id=? AND host=? AND viewer_id=?"
      )
      .get(...accountArgs(scope)) as MetaRow | undefined;
  }

  savedHosts(profileId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT host FROM contribution_ledger WHERE profile_id=?
       UNION SELECT host FROM contribution_snapshots WHERE profile_id=? ORDER BY host`
      )
      .all(profileId, profileId) as { host: string }[];
    return rows.map((row) => row.host);
  }

  latestViewer(profileId: string, host: string, login?: string): string | null {
    const row = this.db
      .prepare(
        `SELECT viewer_id FROM contribution_ledger WHERE profile_id=? AND host=?
       AND (? IS NULL OR login=? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 1`
      )
      .get(profileId, host, login ?? null, login ?? null) as
      | { viewer_id: string }
      | undefined;
    return row?.viewer_id ?? null;
  }

  latestLegacyIdentity(
    profileId: string,
    host: string,
    login?: string
  ): ContributionIdentity | null {
    const row = this.db
      .prepare(
        `SELECT viewer_id, json_extract(snapshot, '$.identity.login') AS login
       FROM contribution_snapshots WHERE profile_id=? AND host=?
         AND (? IS NULL OR json_extract(snapshot, '$.identity.login') = ? COLLATE NOCASE)
       ORDER BY updated_at_ms DESC LIMIT 1`
      )
      .get(profileId, host, login ?? null, login ?? null) as
      | { viewer_id: string; login: string }
      | undefined;
    return row ? { id: row.viewer_id, login: row.login, host } : null;
  }

  private readSaved(
    scope: ContributionAccountScope,
    row: MetaRow
  ): ContributionLedger {
    const repos = new Map(
      (
        this.db
          .prepare(
            "SELECT metadata FROM contribution_ledger_repos WHERE profile_id=? AND host=? AND viewer_id=?"
          )
          .all(...accountArgs(scope)) as { metadata: string }[]
      ).map(({ metadata }) => {
        const repo = JSON.parse(metadata) as ContributionRepo;
        return [repo.id, repo] as const;
      })
    );
    const records = (
      this.db
        .prepare(
          "SELECT repo_id,metadata FROM contribution_ledger_prs WHERE profile_id=? AND host=? AND viewer_id=?"
        )
        .all(...accountArgs(scope)) as { repo_id: string; metadata: string }[]
    ).map(({ repo_id, metadata }) => ({
      ...(JSON.parse(metadata) as StoredRecord),
      repo: repos.get(repo_id)!
    }));
    return {
      ...(JSON.parse(row.metadata) as Metadata),
      identity: { id: scope.viewerId, host: scope.host, login: row.login },
      records
    };
  }

  read(
    scope: ContributionAccountScope,
    running = false
  ): ContributionLedger | null {
    const row = this.row(scope);
    if (!row) return null;
    const ledger = this.readSaved(scope, row);
    const commits = this.commits(scope);
    if (!row.checkpoint)
      return commits.length
        ? { ...ledger, records: [...ledger.records, ...commits] }
        : ledger;
    const { snapshot, recentFirst } = decodeCheckpoint(row.checkpoint);
    const records = new Map(
      ledger.records.map((record) => [contributionRecordKey(record), record])
    );
    for (const record of snapshot.records) {
      const key = contributionRecordKey(record);
      if (records.has(key) || records.size < CONTRIBUTION_RECORD_CAP)
        records.set(key, combineContributionRecord(records.get(key), record));
    }
    return {
      ...checkpointProgress(ledger, snapshot, recentFirst),
      status:
        snapshot.status === "collecting" && !running
          ? "partial"
          : snapshot.status,
      records: [...records.values(), ...commits]
    };
  }

  /** Saved pull requests whose line counts were never asked for. */
  missingLines(scope: ContributionAccountScope): { repoId: string; id: string }[] {
    return (
      this.db
        .prepare(
          `SELECT repo_id, pr_id FROM contribution_ledger_prs
           WHERE profile_id=? AND host=? AND viewer_id=?
             AND json_type(metadata, '$.additions') IS NULL`
        )
        .all(...accountArgs(scope)) as { repo_id: string; pr_id: string }[]
    ).map((row) => ({ repoId: row.repo_id, id: row.pr_id }));
  }

  /** Line counts for saved pull requests; idempotent, and never touches
   *  anything else in a record. */
  updateLines(scope: ContributionAccountScope, updates: readonly ContributionLineUpdate[]) {
    const counts = `'$.additions', json(?), '$.deletions', json(?), '$.changedFiles', json(?)`;
    const where = "WHERE profile_id=? AND host=? AND viewer_id=? AND repo_id=? AND pr_id=?";
    const withRefs = this.db.prepare(
      `UPDATE contribution_ledger_prs SET metadata=json_set(metadata, ${counts},
         '$.baseRef', ?, '$.headRef', ?) ${where}`
    );
    const countsOnly = this.db.prepare(
      `UPDATE contribution_ledger_prs SET metadata=json_set(metadata, ${counts}) ${where}`
    );
    const args = accountArgs(scope);
    this.db.transaction(() => {
      for (const row of updates) {
        const values = [
          JSON.stringify(row.additions),
          JSON.stringify(row.deletions),
          JSON.stringify(row.changedFiles)
        ];
        if (row.baseRef !== undefined && row.headRef !== undefined)
          withRefs.run(...values, row.baseRef, row.headRef, ...args, row.repoId, row.id);
        else countsOnly.run(...values, ...args, row.repoId, row.id);
      }
    })();
  }

  commits(scope: ContributionAccountScope): ContributionRecord[] {
    return (
      this.db
        .prepare(
          "SELECT metadata FROM contribution_ledger_commits WHERE profile_id=? AND host=? AND viewer_id=?"
        )
        .all(...accountArgs(scope)) as { metadata: string }[]
    ).map(({ metadata }) => JSON.parse(metadata) as ContributionRecord);
  }

  commitScan(scope: ContributionAccountScope): { from: string; through: string } | null {
    const row = this.db
      .prepare(
        "SELECT scanned_from, scanned_through FROM contribution_ledger_commit_scans WHERE profile_id=? AND host=? AND viewer_id=?"
      )
      .get(...accountArgs(scope)) as
      | { scanned_from: string; scanned_through: string }
      | undefined;
    return row ? { from: row.scanned_from, through: row.scanned_through } : null;
  }

  /**
   * Upsert direct commits read over `[from, through)` and advance the scan.
   * Keyed by oid, so an overlapping rescan replaces, never duplicates. A
   * commit inside the scanned range that the rescan no longer returns (now
   * brought in by a merged pull request, or rewritten away) is dropped.
   */
  saveCommits(
    scope: ContributionAccountScope,
    scanned: { from: string; through: string; repoIds: readonly string[] },
    commits: readonly ContributionRecord[]
  ) {
    const args = accountArgs(scope);
    const floor = new Date(Date.now() - CONTRIBUTION_RETENTION_MS).toISOString();
    this.db.transaction(() => {
      const previous = this.commitScan(scope);
      const remove = this.db.prepare(
        `DELETE FROM contribution_ledger_commits WHERE profile_id=? AND host=? AND viewer_id=?
           AND repo_id=? AND committed_at>=? AND committed_at<?`
      );
      for (const repoId of scanned.repoIds)
        remove.run(...args, repoId, scanned.from, scanned.through);
      const upsert = this.db.prepare(
        `INSERT INTO contribution_ledger_commits VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(profile_id,host,viewer_id,repo_id,oid) DO UPDATE SET
           committed_at=excluded.committed_at, metadata=excluded.metadata`
      );
      for (const commit of commits)
        upsert.run(...args, commit.repo.id, commit.id, commit.mergedAt!, JSON.stringify(commit));
      this.db
        .prepare(
          "DELETE FROM contribution_ledger_commits WHERE profile_id=? AND host=? AND viewer_id=? AND committed_at<?"
        )
        .run(...args, floor);
      const from =
        previous && previous.from < scanned.from && previous.through >= scanned.from
          ? previous.from
          : scanned.from;
      this.db
        .prepare(
          `INSERT INTO contribution_ledger_commit_scans VALUES (?,?,?,?,?)
           ON CONFLICT(profile_id,host,viewer_id) DO UPDATE SET
             scanned_from=excluded.scanned_from, scanned_through=excluded.scanned_through`
        )
        .run(...args, from, scanned.through);
    })();
  }

  checkpoint(scope: ContributionAccountScope): Checkpoint | null {
    const row = this.row(scope);
    return row?.checkpoint ? decodeCheckpoint(row.checkpoint) : null;
  }

  clearCheckpoint(scope: ContributionAccountScope) {
    this.db
      .prepare(
        "UPDATE contribution_ledger SET checkpoint=NULL WHERE profile_id=? AND host=? AND viewer_id=?"
      )
      .run(...accountArgs(scope));
  }

  saveCheckpoint(scope: ContributionAccountScope, checkpoint: Checkpoint) {
    this.ensure(scope, checkpoint.snapshot.identity);
    this.db
      .prepare(
        "UPDATE contribution_ledger SET checkpoint=? WHERE profile_id=? AND host=? AND viewer_id=?"
      )
      .run(
        JSON.stringify({
          ...checkpoint,
          snapshot: encodeSnapshot(checkpoint.snapshot)
        }),
        ...accountArgs(scope)
      );
  }

  migrate(scope: ContributionAccountScope, identity: ContributionIdentity) {
    if (this.row(scope)) return;
    this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT snapshot FROM contribution_snapshots WHERE profile_id=? AND host=? AND viewer_id=?
         ORDER BY updated_at_ms ASC`
        )
        .all(...accountArgs(scope)) as { snapshot: string }[];
      if (!rows.length) return;
      this.ensure(scope, identity);
      for (const { snapshot } of rows) {
        const decoded = decodeLegacyContributionSnapshot(snapshot);
        if (
          decoded.version !== 1 ||
          decoded.profileId !== scope.profileId ||
          decoded.identity.id !== scope.viewerId ||
          decoded.identity.host !== scope.host
        )
          throw new Error(
            "Saved contributions account identity did not match."
          );
        this.commit(scope, { ...decoded, identity }, "backfill", false);
      }
      this.db
        .prepare(
          "UPDATE contribution_ledger SET checkpoint=NULL WHERE profile_id=? AND host=? AND viewer_id=?"
        )
        .run(...accountArgs(scope));
      this.db
        .prepare(
          "DELETE FROM contribution_snapshots WHERE profile_id=? AND host=? AND viewer_id=?"
        )
        .run(...accountArgs(scope));
    })();
  }

  commit(
    scope: ContributionAccountScope,
    snapshot: ContributionSnapshot,
    mode: ContributionSyncMode,
    settled: boolean,
    recentFirst = false,
    retryTargets?: ContributionRetryTargets
  ) {
    this.db.transaction(() => {
      this.ensure(scope, snapshot.identity);
      const saved = this.readSaved(scope, this.row(scope)!);
      const replace = mode === "rebuild" && snapshot.status === "complete";
      const ledger = checkpointProgress(
        replace ? emptyContributionLedger(snapshot.identity) : saved,
        snapshot,
        recentFirst
      );
      const floor = new Date(
        Date.now() - CONTRIBUTION_RETENTION_MS
      ).toISOString();
      const coverage = [...ledger.coverage];
      if (ledger.accessibleComplete && mode !== "retry-sso") coverage.push(snapshot.window);
      setCoverage(
        ledger,
        coverage.map(({ start, end }) => ({
          start: start < floor ? floor : start,
          end
        }))
      );
      if (snapshot.status !== "complete" && ledger.accessibleComplete)
        ledger.partialFrom =
          !saved.partialFrom || snapshot.window.start < saved.partialFrom
            ? snapshot.window.start
            : saved.partialFrom;
      else if (
        snapshot.status === "complete" &&
        saved.partialFrom &&
        snapshot.window.start <= saved.partialFrom &&
        snapshot.window.end >= (saved.syncedThrough ?? "")
      )
        ledger.partialFrom = null;
      if (ledger.partialFrom) {
        ledger.status = "partial";
        const blocked = new Map(
          [...saved.blockedOrganizations, ...ledger.blockedOrganizations].map(
            (org) => [org.id ?? org.login?.toLowerCase() ?? "", org]
          )
        );
        ledger.blockedOrganizations = [...blocked.values()];
        ledger.blockedRepoIds = [
          ...new Set([...saved.blockedRepoIds, ...ledger.blockedRepoIds])
        ];
      }
      ledger.settledAt =
        settled && ledger.accessibleComplete
          ? snapshot.window.end
          : saved.settledAt;
      if (ledger.accessibleComplete) {
        if (!recentFirst || !snapshot.authoredInventory.complete)
          ledger.authoredComplete = snapshot.authoredInventory.complete;
        // A recent-only pass listed a few repositories, not the inventory.
        if (snapshot.inventoryComplete && !snapshot.recentOnly) {
          const inventory = new Set(snapshot.inventorySeen);
          const missing = new Set(
            saved.records
              .filter(
                (record) =>
                  record.repo.source === "affiliated" &&
                  !inventory.has(record.repo.id)
              )
              .map((record) => record.repo.id)
          );
          ledger.lostRepoCount = replace ? 0 : missing.size;
        }
      }
      if (ledger.lostRepoCount) ledger.status = "partial";

      const records = new Map(
        ledger.records.map((record) => [contributionRecordKey(record), record])
      );
      const persistableRecords = ledger.accessibleComplete
        ? snapshot.records
        : snapshot.records.filter(
            (record) => !record.lifecycle || record.lifecycle.complete
          );
      for (const record of persistableRecords) {
        const key = contributionRecordKey(record);
        records.set(key, combineContributionRecord(records.get(key), record));
      }
      const retained = [...records.values()].filter((record) =>
        record.mergedAt
          ? Date.parse(record.mergedAt) >= Date.parse(floor)
          : Boolean(record.lifecycle)
      );
      const repos = new Map(
        retained.map((record) => [record.repo.id, record.repo])
      );
      for (const repo of snapshot.repos)
        if (repos.has(repo.id)) repos.set(repo.id, repo);
      if (
        retained.length > CONTRIBUTION_RECORD_CAP ||
        repos.size > CONTRIBUTION_REPO_CAP
      )
        throw new Error(
          "The saved account exceeds its repository or PR metadata limit."
        );
      const events = retained.reduce(
        (total, record) => total + (record.lifecycle?.events.length ?? 0),
        0
      );
      if (events > 50_000)
        throw new Error("The saved account exceeds its lifecycle event limit.");

      const args = accountArgs(scope);
      const upsertRepo = this.db.prepare(
        `INSERT INTO contribution_ledger_repos VALUES (?,?,?,?,?)
         ON CONFLICT(profile_id,host,viewer_id,repo_id) DO UPDATE SET metadata=excluded.metadata
         WHERE metadata != excluded.metadata`
      );
      const upsertRecord = this.db.prepare(
        `INSERT INTO contribution_ledger_prs VALUES (?,?,?,?,?,?)
         ON CONFLICT(profile_id,host,viewer_id,repo_id,pr_id) DO UPDATE SET metadata=excluded.metadata
         WHERE metadata != excluded.metadata`
      );
      const deleteRecord = this.db.prepare(
        "DELETE FROM contribution_ledger_prs WHERE profile_id=? AND host=? AND viewer_id=? AND repo_id=? AND pr_id=?"
      );
      if (replace)
        this.db
          .prepare(
            "DELETE FROM contribution_ledger_repos WHERE profile_id=? AND host=? AND viewer_id=?"
          )
          .run(...args);
      const retainedKeys = new Set(retained.map(contributionRecordKey));
      for (const record of saved.records) {
        if (!retainedKeys.has(contributionRecordKey(record)))
          deleteRecord.run(...args, record.repo.id, record.id);
      }
      const incomingKeys = new Set(persistableRecords.map(contributionRecordKey));
      for (const repo of repos.values())
        upsertRepo.run(...args, repo.id, JSON.stringify(repo));
      for (const record of retained) {
        if (!replace && !incomingKeys.has(contributionRecordKey(record)))
          continue;
        const { repo, ...metadata } = record;
        upsertRecord.run(...args, repo.id, record.id, JSON.stringify(metadata));
      }
      this.db
        .prepare(
          `DELETE FROM contribution_ledger_repos AS r WHERE profile_id=? AND host=? AND viewer_id=?
         AND NOT EXISTS(SELECT 1 FROM contribution_ledger_prs p
           WHERE p.profile_id=r.profile_id AND p.host=r.host AND p.viewer_id=r.viewer_id AND p.repo_id=r.repo_id)`
        )
        .run(...args);
      const { records: _records, identity: _identity, ...metadata } = ledger;
      this.db
        .prepare(
          `UPDATE contribution_ledger SET login=?,updated_at=?,metadata=?,checkpoint=?
         WHERE profile_id=? AND host=? AND viewer_id=?`
        )
        .run(
          snapshot.identity.login,
          new Date().toISOString(),
          JSON.stringify(metadata),
          snapshot.status !== "complete" && !ledger.accessibleComplete
            ? JSON.stringify({
                mode,
                recentFirst,
                ...(retryTargets ? { retryTargets } : {}),
                snapshot: encodeSnapshot(snapshot)
              })
            : null,
          ...args
        );
    })();
  }

  clear(scope: ContributionAccountScope) {
    this.db.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM contribution_ledger WHERE profile_id=? AND host=? AND viewer_id=?"
        )
        .run(...accountArgs(scope));
      this.db
        .prepare(
          "DELETE FROM contribution_snapshots WHERE profile_id=? AND host=? AND viewer_id=?"
        )
        .run(...accountArgs(scope));
    })();
  }
}
