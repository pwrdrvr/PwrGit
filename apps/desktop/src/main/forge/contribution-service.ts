import {
  canonicalForgeHostname,
  contributionWindow,
  contributionCoverageGap,
  contributionRangeDates,
  dayStart,
  localContributionDate,
  shiftContributionDate,
  type ContributionAccountScope,
  type ContributionIdentity,
  type ContributionCoverage,
  type ContributionSyncMode,
  type ContributionLedger,
  type ContributionBlockedOrganization,
  type ContributionRepo,
  type ContributionRecord,
  type ContributionSnapshot,
  type ContributionWindow,
  type ForgeKind
} from "@pwrgit/shared";
import { CONTRIBUTION_RETENTION_MS, ContributionLedgerStore, decodeLegacyContributionSnapshot } from "./contribution-ledger";
import type { DB } from "../persistence/db";
import type { ForgeHosts } from "./hosts";
import {
  GitHubContributionProvider,
  ContributionRateLimitError,
  ContributionSsoError,
  type ContributionProvider
} from "./github/contribution-provider";
import { logMain } from "../logs";
import { delay } from "../util/timing";

export type ContributionScope = {
  profileId: string;
  host: string;
  viewerId: string;
  startDate: string;
  endDate: string;
  timezone: string;
};
type Job = { controller: AbortController; done: Promise<void> };
type StoredSnapshot = Omit<ContributionSnapshot, "records"> & {
  records: (Omit<ContributionRecord, "repo"> & { repoId: string })[];
};
const PROVIDERS: Record<
  ForgeKind,
  ((host: string) => ContributionProvider) | null
> = {
  github: (host) => new GitHubContributionProvider(host),
  gitlab: null,
  gitcafe: null
};
const RETENTION_MS = 30 * 86_400_000;
const REPO_CAP = 10_000,
  RECORD_CAP = 20_000,
  ACTIVATION_PAGE_CAP = 1_000;
function windowKey(window: ContributionWindow): string {
  return JSON.stringify([window.startDate, window.endDate, window.timezone]);
}
function key(scope: ContributionScope): string {
  return JSON.stringify([
    scope.profileId,
    scope.host,
    scope.viewerId,
    scope.startDate,
    scope.endDate,
    scope.timezone
  ]);
}

const accountKey = ({ profileId, host, viewerId }: ContributionAccountScope) =>
  JSON.stringify([profileId, host, viewerId]);

function newSnapshot(profileId: string, identity: ContributionIdentity, window: ContributionWindow): ContributionSnapshot {
  return {
      version: 1,
      profileId,
      identity,
      window,
      status: "collecting",
      startedAt: new Date().toISOString(),
      refreshedAt: null,
      repos: [],
      records: [],
      organizations: [],
      inventoryComplete: false,
      inventoryExpected: null,
      inventoryReceived: 0,
      inventorySeen: [],
      organizationsComplete: false,
      repoCursor: null,
      orgCursor: null,
      repoIndex: 0,
      prCursor: null,
      pages: 0,
      retryAt: null,
      issues: [],
      authoredInventory: {
        cursor: null,
        expected: null,
        received: 0,
        seen: [],
        complete: false
      }
    };
}

export class ContributionService {
  private jobs = new Map<string, Job>();
  private starting = false;
  private readonly ledger: ContributionLedgerStore;
  private readonly ledgerJobs = new Map<string, { controller: AbortController; done: Promise<ContributionLedger | null> }>();
  private ledgerTail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly db: DB,
    private readonly hosts: Pick<ForgeHosts, "kindFor" | "isEnabled">,
    private readonly providerFor: (
      kind: ForgeKind,
      host: string
    ) => ContributionProvider | null = (kind, host) =>
      PROVIDERS[kind]?.(host) ?? null,
    private readonly pause: (signal: AbortSignal) => Promise<void> = (signal) =>
      delay(150, { signal })
  ) {
    this.ledger = new ContributionLedgerStore(db);
  }
  private validateLocalScope(profileId: string, host: string): void {
    if (!this.db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(profileId))
      throw new Error("This analytics profile no longer exists.");
    if (canonicalForgeHostname(host) !== host)
      throw new Error("Analytics requires a canonical forge host.");
  }
  private provider(profileId: string, host: string): ContributionProvider {
    this.validateLocalScope(profileId, host);
    if (!this.hosts.isEnabled(host).enabled)
      throw new Error(
        "Enable this forge host in Settings before collecting analytics."
      );
    const kind = this.hosts.kindFor(host).kind;
    const provider = kind ? this.providerFor(kind, host) : null;
    if (!provider)
      throw new Error(
        "Contribution analytics is not available for this forge."
      );
    return provider;
  }
  private window(
    scope: Omit<ContributionScope, "viewerId">
  ): ContributionWindow {
    return contributionWindow(scope.startDate, scope.endDate, scope.timezone);
  }
  async verify(scope: Omit<ContributionScope, "viewerId">): Promise<{
    identity: ContributionIdentity;
    snapshot: ContributionSnapshot | null;
  }> {
    this.window(scope);
    const identity = await this.provider(scope.profileId, scope.host).verify(
      new AbortController().signal
    );
    if (identity.host !== scope.host)
      throw new Error("Forge identity did not match the requested host.");
    return {
      identity,
      snapshot: this.read({ ...scope, viewerId: identity.id })
    };
  }
  read(scope: ContributionScope): ContributionSnapshot | null {
    this.validateLocalScope(scope.profileId, scope.host);
    const window = this.window(scope);
    this.db
      .prepare("DELETE FROM contribution_snapshots WHERE updated_at_ms < ?")
      .run(Date.now() - RETENTION_MS);
    const row = this.db
      .prepare(
        `SELECT snapshot FROM contribution_snapshots
         WHERE profile_id=? AND host=? AND viewer_id=? AND window_key=?`
      )
      .get(scope.profileId, scope.host, scope.viewerId, windowKey(window)) as
      | { snapshot: string }
      | undefined;
    if (!row) return null;
    const snapshot = decodeLegacyContributionSnapshot(row.snapshot);
    if (
      snapshot.version !== 1 ||
      snapshot.profileId !== scope.profileId ||
      snapshot.identity.host !== scope.host ||
      snapshot.identity.id !== scope.viewerId
    )
      throw new Error(
        "Analytics cache identity is invalid. Clear the cache and refresh."
      );
    if (snapshot.status === "collecting" && !this.jobs.has(key(scope)))
      snapshot.status = "partial";
    return snapshot;
  }
  readLedger(scope: ContributionAccountScope): ContributionLedger | null {
    this.validateLocalScope(scope.profileId, scope.host);
    return this.ledger.read(scope, this.ledgerJobs.has(accountKey(scope)));
  }
  openLedger(scope: ContributionAccountScope, identity: ContributionIdentity): ContributionLedger | null {
    this.validateLocalScope(scope.profileId, scope.host);
    if (identity.id !== scope.viewerId || identity.host !== scope.host)
      throw new Error("Saved contributions account identity did not match.");
    this.ledger.migrate(scope, identity);
    return this.readLedger(scope);
  }
  findLedger(profileId: string, host: string, login?: string): ContributionLedger | null {
    this.validateLocalScope(profileId, host);
    const viewerId = this.ledger.latestViewer(profileId, host, login);
    return viewerId ? this.readLedger({ profileId, host, viewerId }) : null;
  }
  async verifyLedger(profileId: string, host: string) {
    const identity = await this.provider(profileId, host).verify(new AbortController().signal);
    if (identity.host !== host) throw new Error("Forge identity did not match the requested host.");
    const scope = { profileId, host, viewerId: identity.id };
    return { identity, ledger: this.openLedger(scope, identity) };
  }

  syncLedger(
    scope: ContributionAccountScope,
    mode: ContributionSyncMode,
    timezone: string,
    requested?: ContributionCoverage
  ): Promise<ContributionLedger | null> {
    const key = accountKey(scope);
    const existing = this.ledgerJobs.get(key);
    if (existing) return existing.done;
    const controller = new AbortController();
    const done = this.ledgerTail.then(() =>
      this.collectLedger(scope, mode, timezone, controller.signal, requested)
    ).finally(() => this.ledgerJobs.delete(key));
    this.ledgerJobs.set(key, { controller, done });
    this.ledgerTail = done.catch(() => undefined);
    return done;
  }

  private async collectLedger(
    scope: ContributionAccountScope,
    mode: ContributionSyncMode,
    timezone: string,
    signal: AbortSignal,
    requested?: ContributionCoverage
  ): Promise<ContributionLedger | null> {
    signal.throwIfAborted();
    this.validateLocalScope(scope.profileId, scope.host);
    const saved = this.ledger.read(scope);
    const now = new Date();
    const end = now.toISOString();
    const floor = new Date(+now - CONTRIBUTION_RETENTION_MS).toISOString();
    const today = localContributionDate(now, timezone);
    if (saved?.retryAt && Date.parse(saved.retryAt) > +now)
      throw new Error(`The rate limit resets at ${saved.retryAt}.`);
    const resume = this.ledger.checkpoint(scope);
    const resumePass = resume && (resume.mode === mode || mode === "automatic" || mode === "refresh");
    let bounds: ContributionCoverage = { start: dayStart(contributionRangeDates("90", timezone, now).startDate, timezone), end };
    // Keep the old cursor when the window has been shut across multiple days.
    const settle = !saved?.settledAt ||
      localContributionDate(new Date(saved.settledAt), timezone) !== today;
    const settleStart = dayStart(shiftContributionDate(today, -1), timezone);
    const isIncremental = Boolean(saved?.syncedThrough) && mode !== "backfill" && mode !== "rebuild";
    if (isIncremental && saved?.syncedThrough) {
      const overlap = new Date(Date.parse(saved.syncedThrough) - 10 * 60_000).toISOString();
      bounds.start = settle && settleStart < overlap ? settleStart : overlap;
      if (mode === "recheck") {
        const week = dayStart(shiftContributionDate(today, -7), timezone);
        if (week < bounds.start) bounds.start = week;
      }
      if ((settle || mode === "recheck") && saved.partialFrom && saved.partialFrom < bounds.start)
        bounds.start = saved.partialFrom;
    }
    if (mode === "rebuild") bounds.start = saved?.coverage[0]?.start ?? bounds.start;
    if (mode === "backfill" && !resumePass) {
      if (!requested || !saved?.syncedThrough ||
          !Number.isFinite(Date.parse(requested.start)) || !Number.isFinite(Date.parse(requested.end)))
        return saved;
      const from = new Date(requested.start).toISOString();
      const to = new Date(requested.end).toISOString();
      const gap = contributionCoverageGap(saved.coverage, {
        start: from < floor ? floor : from,
        end: to < saved.syncedThrough ? to : saved.syncedThrough
      });
      if (!gap) return saved;
      bounds = gap;
    }
    if (bounds.start < floor) bounds.start = floor;
    if (bounds.start >= bounds.end) return saved;
    const provider = this.provider(scope.profileId, scope.host);
    const identity = await provider.verify(signal);
    if (identity.id !== scope.viewerId || identity.host !== scope.host)
      throw new Error("The active account changed. Reconnect Contributions.");
    const window = {
      ...bounds, timezone: "UTC",
      startDate: bounds.start.slice(0, 10), endDate: bounds.end.slice(0, 10)
    };
    const snapshot = resumePass ? resume.snapshot : newSnapshot(scope.profileId, identity, window);
    const activeMode = resumePass ? resume.mode : mode;
    // A checkpoint keeps its original ordering, even if it already committed
    // partial records from the first pass. Persist that ordering with it.
    const recentFirst = resumePass ? resume.recentFirst : isIncremental;
    snapshot.identity = identity;
    snapshot.status = "collecting";
    snapshot.accessibleComplete = false;
    snapshot.issues = [];
    snapshot.retryAt = null;
    let nextCheckpoint = 0;
    const checkpoint = (snapshot: ContributionSnapshot) => {
      // Persist streamed progress without reserializing an unchanged account
      // after every repository in a burst of batched first pages.
      if (snapshot.status === "collecting" && Date.now() < nextCheckpoint) return;
      this.ledger.saveCheckpoint(scope, { mode: activeMode, snapshot, recentFirst });
      nextCheckpoint = Date.now() + 750;
    };
    checkpoint(snapshot);
    await this.collect(scope, snapshot, provider, signal, checkpoint, recentFirst);
    if (signal.aborted || !this.db.prepare("SELECT 1 FROM profiles WHERE id=?").get(scope.profileId)) return null;
    this.ledger.commit(scope, snapshot, activeMode,
      activeMode !== "backfill" && (snapshot.window.start <= settleStart || !saved?.syncedThrough), recentFirst);
    return this.ledger.read(scope);
  }

  async clearLedger(scope: ContributionAccountScope): Promise<void> {
    this.validateLocalScope(scope.profileId, scope.host);
    const job = this.ledgerJobs.get(accountKey(scope));
    job?.controller.abort();
    await job?.done.catch(() => undefined);
    this.ledger.clear(scope);
  }
  private save(snapshot: ContributionSnapshot): void {
    const stored: StoredSnapshot = {
      ...snapshot,
      records: snapshot.records.map(({ repo, ...record }) => ({
        ...record,
        repoId: repo.id
      }))
    };
    const json = JSON.stringify(stored);
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO contribution_snapshots VALUES(?,?,?,?,?,?)
           ON CONFLICT(profile_id,host,viewer_id,window_key) DO UPDATE SET
             updated_at_ms=excluded.updated_at_ms, snapshot=excluded.snapshot`
        )
        .run(
          snapshot.profileId,
          snapshot.identity.host,
          snapshot.identity.id,
          windowKey(snapshot.window),
          Date.now(),
          json
        );
      // Four recent windows/accounts per profile; reads/writes also expire at 30 days.
      this.db
        .prepare(
          `DELETE FROM contribution_snapshots
           WHERE profile_id=? AND rowid NOT IN (
             SELECT rowid FROM contribution_snapshots
             WHERE profile_id=? ORDER BY updated_at_ms DESC LIMIT 4)`
        )
        .run(snapshot.profileId, snapshot.profileId);
      this.db
        .prepare("DELETE FROM contribution_snapshots WHERE updated_at_ms < ?")
        .run(Date.now() - RETENTION_MS);
    })();
  }
  async start(
    scope: ContributionScope,
    refresh: boolean
  ): Promise<ContributionSnapshot> {
    if (this.starting)
      throw new Error(
        "An analytics account is being verified. Try again after it finishes."
      );
    this.starting = true;
    try {
      return await this.begin(scope, refresh);
    } finally {
      this.starting = false;
    }
  }
  private async begin(
    scope: ContributionScope,
    refresh: boolean
  ): Promise<ContributionSnapshot> {
    const provider = this.provider(scope.profileId, scope.host),
      window = this.window(scope);
    // One collector app-wide avoids duplicate account walks and shared CLI budget bursts.
    const existing = this.jobs.get(key(scope));
    if (existing) return this.read(scope)!;
    if (this.jobs.size)
      throw new Error(
        "Another contribution collection is running. Wait or cancel it first."
      );
    const controller = new AbortController();
    const identity = await provider.verify(controller.signal);
    if (identity.id !== scope.viewerId || identity.host !== scope.host)
      throw new Error("The active account changed. Reconnect analytics.");
    const cached = refresh ? null : this.read(scope);
    if (cached?.status === "complete") return cached;
    if (cached?.retryAt && Date.parse(cached.retryAt) > Date.now())
      throw new Error(`Resume after ${cached.retryAt}.`);
    const snapshot = cached ?? newSnapshot(scope.profileId, identity, window);
    // Retry skipped work only after the accessible pass finishes. Rewinding
    // every interrupted activation could starve repositories beyond its budget.
    if (cached?.accessibleComplete) {
      const retry = snapshot.authoredInventory.retry;
      if (retry) {
        const inventory = snapshot.authoredInventory;
        inventory.cursor = retry.cursor;
        inventory.seen = inventory.seen.slice(0, retry.seenCount);
        inventory.received = retry.seenCount;
        inventory.skipped = 0;
        inventory.exhausted = false;
        inventory.complete = false;
        delete inventory.retry;
      }
      if (snapshot.repoRetry) {
        snapshot.repoIndex = snapshot.repoRetry.index;
        snapshot.prCursor = snapshot.repoRetry.cursor;
        delete snapshot.repoRetry;
      }
      snapshot.blockedOrganizations = [];
      snapshot.blockedRepoIds = [];
      snapshot.blockedLifecycleIds = [];
    }
    snapshot.accessibleComplete = false;
    snapshot.status = "collecting";
    snapshot.issues = [];
    snapshot.retryAt = null;
    this.save(snapshot);
    // Counts and dates only: never names, logins or forge payloads.
    logMain(
      "info",
      "contributions",
      `collection ${cached ? "resumed" : "started"} ${window.startDate}..${window.endDate} ${window.timezone} on ${scope.host}`
    );
    const job: Job = { controller, done: Promise.resolve() };
    this.jobs.set(key(scope), job);
    job.done = this.collect(scope, snapshot, provider, controller.signal)
      .catch(() => {
        // Failed checkpoint writes leave the last stored page incomplete; no payload logging.
      })
      .finally(() => this.jobs.delete(key(scope)));
    return snapshot;
  }
  private async collect(
    scope: Pick<ContributionScope, "profileId" | "host">,
    snapshot: ContributionSnapshot,
    provider: ContributionProvider,
    signal: AbortSignal,
    save = (snapshot: ContributionSnapshot) => this.save(snapshot),
    recentFirst = false
  ): Promise<void> {
    let activationPages = 0;
    let stage = "Repository discovery";
    let issueRepoId: string | null = null;
    const startedAt = Date.now();
    const request = async () => {
      signal.throwIfAborted();
      if (++activationPages > ACTIVATION_PAGE_CAP)
        throw new Error(
          "This pass reached its 1,000-page budget. Resume to continue the same frozen range."
        );
      await this.pause(signal);
      signal.throwIfAborted();
      this.provider(scope.profileId, scope.host);
    };
    const addBlocked = (
      organizations: ContributionBlockedOrganization[],
      repo?: ContributionRepo
    ) => {
      const known = organizations.filter((org) => org.id || org.login);
      if (repo?.ownerKind === "organization")
        known.push({ id: repo.ownerId, login: repo.owner });
      const entries = known.length ? known : [{ id: null, login: null }];
      snapshot.blockedOrganizations ??= [];
      for (const org of entries) {
        const existing = snapshot.blockedOrganizations.find((item) =>
          org.login && item.login
            ? item.login.toLowerCase() === org.login.toLowerCase()
            : item.id === org.id && item.login === org.login
        );
        if (!existing) snapshot.blockedOrganizations.push(org);
      }
    };
    const blocked = (repo: ContributionRepo) =>
      repo.ownerKind === "organization" &&
      snapshot.blockedOrganizations?.some(
        (org) => org.login?.toLowerCase() === repo.owner.toLowerCase()
      );
    const skipRepo = () => {
      if (!snapshot.repoRetry || snapshot.repoIndex < snapshot.repoRetry.index)
        snapshot.repoRetry = {
          index: snapshot.repoIndex,
          cursor: snapshot.prCursor
        };
      snapshot.blockedRepoIds ??= [];
      const id = snapshot.repos[snapshot.repoIndex]!.id;
      if (!snapshot.blockedRepoIds.includes(id))
        snapshot.blockedRepoIds.push(id);
      snapshot.repoIndex++;
      snapshot.prCursor = null;
      save(snapshot);
    };
    const inventorySso = (cause: unknown) => {
      if (!(cause instanceof ContributionSsoError) || signal.aborted)
        throw cause;
      addBlocked(cause.organizations);
      snapshot.issues.push({
        repoId: null,
        message: `${stage}: ${cause.message}`
      });
      save(snapshot);
    };
    const nextCursor = (
      previous: string | null,
      next: string | null,
      more: boolean
    ) => {
      if (more && (!next || previous === next))
        throw new Error(
          "The forge repeated a pagination cursor; coverage is incomplete."
        );
      return more ? next : null;
    };
    try {
      try {
        while (!snapshot.inventoryComplete) {
          await request();
          const page = await provider.repositories(
            snapshot.identity,
            snapshot.repoCursor,
            signal
          );
          if (
            page.totalCount === undefined ||
            (snapshot.inventoryExpected !== null &&
              snapshot.inventoryExpected !== page.totalCount)
          )
            throw new Error(
              "Repository inventory count changed or was unavailable. Refresh to rediscover coverage."
            );
          const repos = new Map(snapshot.repos.map((repo) => [repo.id, repo]));
          const seen = new Set(snapshot.inventorySeen);
          const positions = new Map(
            snapshot.repos.map((repo, index) => [repo.id, index])
          );
          let nextRepoIndex = snapshot.repoIndex;
          for (const repo of page.nodes) {
            if (seen.has(repo.id))
              throw new Error(
                "Repository inventory repeated a node ID. Refresh to rediscover coverage."
              );
            seen.add(repo.id);
            if (repos.get(repo.id)?.source === "authored_inventory")
              nextRepoIndex = Math.min(nextRepoIndex, positions.get(repo.id)!);
            repos.set(repo.id, { ...repo, source: "affiliated" });
          }
          if (repos.size > REPO_CAP)
            throw new Error(
              "Repository inventory exceeds the 10,000-repository storage limit."
            );
          const cursor = nextCursor(
            snapshot.repoCursor,
            page.cursor,
            page.more
          );
          const received = snapshot.inventoryReceived + page.nodes.length;
          if (
            seen.size !== received ||
            received > page.totalCount ||
            (!page.more && received !== page.totalCount)
          )
            throw new Error(
              "Repository inventory count does not match received nodes. Coverage is incomplete."
            );
          snapshot.inventoryExpected = page.totalCount;
          snapshot.inventoryReceived = received;
          snapshot.inventorySeen = [...seen];
          snapshot.repos = [...repos.values()];
          snapshot.records = snapshot.records.map((record) => ({
            ...record,
            repo: repos.get(record.repo.id)!
          }));
          // Authored-only entries may already have been passed without a merger
          // scan. Promotion must revisit them, preserving repository order.
          if (nextRepoIndex < snapshot.repoIndex) {
            snapshot.repoIndex = nextRepoIndex;
            snapshot.prCursor = null;
            if (snapshot.blockedRepoIds)
              snapshot.blockedRepoIds = snapshot.blockedRepoIds.filter(
                (id) => positions.get(id)! < nextRepoIndex
              );
          }
          snapshot.repoCursor = cursor;
          snapshot.inventoryComplete = !page.more;
          snapshot.pages++;
          save(snapshot);
        }
      } catch (cause) {
        inventorySso(cause);
      }
      stage = "Organization discovery";
      try {
        while (!snapshot.organizationsComplete) {
          await request();
          const page = await provider.organizations(
            snapshot.identity,
            snapshot.orgCursor,
            signal
          );
          const cursor = nextCursor(snapshot.orgCursor, page.cursor, page.more);
          snapshot.organizations = [
            ...new Set([...snapshot.organizations, ...page.nodes])
          ];
          snapshot.orgCursor = cursor;
          snapshot.organizationsComplete = !page.more;
          snapshot.pages++;
          save(snapshot);
        }
      } catch (cause) {
        inventorySso(cause);
      }
      const records = new Map(
        snapshot.records.map((row) => [
          JSON.stringify([row.repo.id, row.id]),
          row
        ])
      );
      // Direct lifetime author inventory covers personal/external projects without search indexing.
      stage = "Authored PR inventory";
      try {
        while (
          !snapshot.authoredInventory.complete &&
          !snapshot.authoredInventory.exhausted
        ) {
          await request();
          const inventory = snapshot.authoredInventory;
          const page = await provider.authored(
            snapshot.identity,
            inventory.cursor,
            signal,
            recentFirst
          );
          if (
            page.totalCount === undefined ||
            (inventory.expected !== null &&
              inventory.expected !== page.totalCount)
          )
            throw new Error(
              "Authored inventory count changed or was unavailable. Restart discovery."
            );
          const seen = new Set(inventory.seen),
            repos = new Map(snapshot.repos.map((repo) => [repo.id, repo]));
          const additions = new Map(records);
          for (const row of page.nodes) {
            if (row.author !== snapshot.identity.id || !row.lifecycle)
              throw new Error(
                "An authored inventory node does not belong to the verified viewer."
              );
            if (seen.has(row.id))
              throw new Error(
                "Authored inventory repeated a PR node ID. Restart discovery."
              );
            seen.add(row.id);
            const repo = repos.get(row.repo.id) ?? {
              ...row.repo,
              source: "authored_inventory" as const
            };
            repos.set(repo.id, repo);
            row.repo = repo;
            const mergedAt = row.mergedAt ? Date.parse(row.mergedAt) : NaN;
            if (
              Date.parse(row.lifecycle.createdAt) <
                Date.parse(snapshot.window.end) &&
              (!row.mergedAt || mergedAt >= Date.parse(snapshot.window.start))
            ) {
              if (
                Date.parse(row.lifecycle.updatedAt) <
                  Date.parse(snapshot.window.start) &&
                row.lifecycle.state === "CLOSED"
              ) {
                row.lifecycle.frozenState = row.lifecycle.state;
                row.lifecycle.complete = true;
              }
              additions.set(JSON.stringify([row.repo.id, row.id]), row);
            }
          }
          const skipped = page.skipped ?? 0;
          if (!Number.isSafeInteger(skipped) || skipped < 0)
            throw new Error(
              "GitHub returned invalid skipped authored coverage."
            );
          const skippedTotal = (inventory.skipped ?? 0) + skipped;
          const received = inventory.received + page.nodes.length;
          if (
            received + skippedTotal > page.totalCount ||
            (!page.more &&
              (received + skippedTotal !== page.totalCount ||
                seen.size !== received))
          )
            throw new Error(
              "Authored inventory count does not match distinct received PRs."
            );
          if (
            seen.size + skippedTotal > RECORD_CAP ||
            additions.size > RECORD_CAP
          )
            throw new Error(
              "Authored inventory exceeds the 20,000-PR metadata limit."
            );
          if (repos.size > REPO_CAP)
            throw new Error(
              "Authored repositories exceed the 10,000-repository limit."
            );
          const cursor = nextCursor(inventory.cursor, page.cursor, page.more);
          snapshot.repos = [...repos.values()];
          if (skipped) {
            inventory.retry ??= {
              cursor: inventory.cursor,
              seenCount: inventory.seen.length
            };
            addBlocked(page.blockedOrganizations ?? []);
          }
          inventory.skipped = skippedTotal;
          // When scanning by updatedAt, validate the prefix and process the
          // whole boundary page before stopping. A skipped SSO entry can
          // conceal a newer PR and must keep accessible coverage partial.
          const boundaryReached = recentFirst && !skippedTotal && page.oldestUpdatedAt &&
            Date.parse(page.oldestUpdatedAt) < Date.parse(snapshot.window.start);
          inventory.exhausted = !page.more || Boolean(boundaryReached);
          inventory.cursor = cursor;
          inventory.expected = page.totalCount;
          inventory.received = received;
          inventory.seen = [...seen];
          inventory.complete = inventory.exhausted && skippedTotal === 0;
          records.clear();
          for (const [id, row] of additions) records.set(id, row);
          snapshot.records = [...records.values()];
          snapshot.pages++;
          save(snapshot);
        }
      } catch (cause) {
        inventorySso(cause);
      }
      stage = "Repository PR collection";
      let prefetched = new Map<string, Awaited<ReturnType<ContributionProvider["pulls"]>>>();
      let singlePageThrough = -1;
      while (snapshot.repoIndex < snapshot.repos.length) {
        const repo = snapshot.repos[snapshot.repoIndex]!;
        issueRepoId = repo.id;
        if (blocked(repo)) {
          skipRepo();
          continue;
        }
        // External authored activity is already complete from viewer.pullRequests.
        // Do not scan tens of thousands of unrelated PRs in contributed projects.
        if (repo.source === "authored_inventory") {
          snapshot.repoIndex++;
          save(snapshot);
          continue;
        }
        let page: Awaited<ReturnType<ContributionProvider["pulls"]>>;
        try {
          if (recentFirst && !snapshot.prCursor && !prefetched.has(repo.id) &&
              provider.firstMergedPages && snapshot.repoIndex > singlePageThrough) {
            const end = snapshot.repoIndex + 20;
            const batch = snapshot.repos.slice(snapshot.repoIndex, end)
              .filter(candidate => candidate.source !== "authored_inventory" && !blocked(candidate));
            if (batch.length > 1) {
              await request();
              try {
                prefetched = await provider.firstMergedPages(snapshot.identity, batch, signal);
              } catch (cause) {
                if (!(cause instanceof ContributionSsoError) || signal.aborted) throw cause;
                // Re-read this batch individually to attribute the SSO refusal.
                singlePageThrough = end - 1;
              }
            }
          }
          const cached = snapshot.prCursor ? undefined : prefetched.get(repo.id);
          if (cached) {
            page = cached;
            prefetched.delete(repo.id);
          } else {
            await request();
            page = await provider.pulls(snapshot.identity, repo, snapshot.prCursor, signal);
          }
        } catch (cause) {
          if (!(cause instanceof ContributionSsoError) || signal.aborted)
            throw cause;
          addBlocked(cause.organizations, repo);
          skipRepo();
          continue;
        }
        // Process the entire page before applying the UPDATED_AT stop boundary.
        const cursor = nextCursor(snapshot.prCursor, page.cursor, page.more);
        const additions = page.nodes.filter(
          (row) =>
            row.mergedAt &&
            Date.parse(row.mergedAt) >= Date.parse(snapshot.window.start) &&
            Date.parse(row.mergedAt) < Date.parse(snapshot.window.end) &&
            row.mergedBy === snapshot.identity.id
        );
        const unseen = new Map(additions.map(row => [JSON.stringify([row.repo.id, row.id]), row]));
        for (const id of unseen.keys()) if (records.has(id)) unseen.delete(id);
        if (records.size + unseen.size > RECORD_CAP)
          throw new Error(
            "Matching metadata exceeds the 20,000-PR storage limit. Select a shorter range."
          );
        for (const [id, row] of unseen) records.set(id, row);
        if (unseen.size) snapshot.records = [...records.values()];
        if (
          !page.more ||
          (page.oldestUpdatedAt !== null &&
            Date.parse(page.oldestUpdatedAt) <
              Date.parse(snapshot.window.start))
        ) {
          snapshot.repoIndex++;
          snapshot.prCursor = null;
        } else snapshot.prCursor = cursor;
        snapshot.pages++;
        save(snapshot);
      }
      stage = "Authored PR lifecycle collection";
      // Lifecycle requests span repositories; a refusal cannot be assigned to one.
      issueRepoId = null;
      let timelineBatchSize = 25;
      while (true) {
        const pending = snapshot.records
          .filter(
            (row) =>
              row.lifecycle &&
              !row.lifecycle.complete &&
              !blocked(row.repo) &&
              !snapshot.blockedLifecycleIds?.includes(row.id)
          )
          .slice(0, timelineBatchSize);
        if (!pending.length) break;
        await request();
        let pages: Awaited<ReturnType<ContributionProvider["timelines"]>>;
        try {
          pages = await provider.timelines(snapshot.identity, pending, signal);
        } catch (cause) {
          if (!(cause instanceof ContributionSsoError) || signal.aborted)
            throw cause;
          // Isolate a refused batch before assigning the failure to an org.
          if (pending.length > 1) {
            timelineBatchSize = 1;
            continue;
          }
          addBlocked(cause.organizations, pending[0]!.repo);
          snapshot.blockedLifecycleIds ??= [];
          snapshot.blockedLifecycleIds.push(pending[0]!.id);
          save(snapshot);
          continue;
        }
        if (pages.length !== pending.length)
          throw new Error("Some PR lifecycle histories were not returned.");
        const updates = pending.map((row) => {
          const page = pages.find((page) => page.id === row.id),
            lifecycle = row.lifecycle!;
          if (!page) throw new Error("PR lifecycle history was unavailable.");
          const expected = lifecycle.expected ?? page.filteredCount;
          const cursor = nextCursor(lifecycle.cursor, page.cursor, page.more);
          const events = new Map(
            lifecycle.events.map((event) => [event.id, event])
          );
          for (const event of page.events) {
            if (events.has(event.id))
              throw new Error("PR lifecycle history repeated an event ID.");
            events.set(event.id, event);
          }
          if (
            events.size > expected ||
            (!page.more && events.size !== expected)
          )
            throw new Error(
              "PR lifecycle count does not match the initial filtered event count. Refresh to collect a consistent snapshot."
            );
          if (events.size > 2000)
            throw new Error("A PR exceeds the 2,000 lifecycle event limit.");
          if (!page.more) {
            const merges = [...events.values()].filter(
              (event) => event.kind === "merged"
            );
            if (merges.length !== (row.mergedAt ? 1 : 0))
              throw new Error(
                "PR history must contain exactly one terminal merge event for a merged PR."
              );
            const mergeEvent = merges[0];
            if (
              mergeEvent &&
              [...events.values()].some(
                (event) =>
                  event.kind !== "merged" &&
                  !(
                    event.kind === "closed" &&
                    (Date.parse(event.at) === Date.parse(mergeEvent.at) ||
                      Date.parse(event.at) === Date.parse(row.mergedAt!))
                  ) &&
                  Date.parse(event.at) >= Date.parse(mergeEvent.at)
              )
            )
              throw new Error(
                "PR lifecycle contains a state transition after its terminal merge event."
              );
            let state: "OPEN" | "CLOSED" | "MERGED" = "OPEN";
            const transitions = [...events.values()].map((event) =>
              event.kind === "merged" && row.mergedAt
                ? { ...event, at: row.mergedAt }
                : event
            );
            for (const event of transitions.sort(
              (a, b) => Date.parse(a.at) - Date.parse(b.at)
            )) {
              if (Date.parse(event.at) > Date.parse(lifecycle.updatedAt)) break;
              if (
                event.kind === "closed" &&
                mergeEvent &&
                (Date.parse(event.at) === Date.parse(mergeEvent.at) ||
                  Date.parse(event.at) === Date.parse(row.mergedAt!))
              )
                continue;
              state =
                event.kind === "closed"
                  ? "CLOSED"
                  : event.kind === "merged"
                    ? "MERGED"
                    : "OPEN";
            }
            if (
              row.mergedAt &&
              Date.parse(row.mergedAt) <= Date.parse(lifecycle.updatedAt)
            )
              state = "MERGED";
            if (state !== lifecycle.state)
              throw new Error(
                "Lifecycle history does not reconcile with the PR's recorded state. Refresh to collect a consistent snapshot."
              );
          }
          return {
            row,
            lifecycle: {
              ...lifecycle,
              events: [...events.values()],
              complete: !page.more,
              cursor,
              expected
            }
          };
        });
        const eventCount =
          snapshot.records.reduce(
            (sum, row) => sum + (row.lifecycle?.events.length ?? 0),
            0
          ) +
          updates.reduce(
            (sum, update) =>
              sum +
              update.lifecycle.events.length -
              update.row.lifecycle!.events.length,
            0
          );
        if (eventCount > 50_000)
          throw new Error(
            "Lifecycle metadata exceeds the 50,000-event storage limit. Select a shorter range."
          );
        for (const update of updates) update.row.lifecycle = update.lifecycle;
        snapshot.pages++;
        save(snapshot);
      }
      signal.throwIfAborted();
      snapshot.accessibleComplete = true;
      snapshot.status =
        snapshot.inventoryComplete &&
        snapshot.organizationsComplete &&
        snapshot.authoredInventory.complete &&
        !snapshot.blockedOrganizations?.length &&
        !snapshot.blockedRepoIds?.length &&
        !snapshot.blockedLifecycleIds?.length
          ? "complete"
          : "partial";
      if (snapshot.status === "complete")
        snapshot.refreshedAt = new Date().toISOString();
    } catch (cause) {
      snapshot.status = signal.aborted ? "canceled" : "partial";
      snapshot.issues.push({
        repoId: issueRepoId,
        message: `${stage}: ${
          cause instanceof Error
            ? cause.message
            : "Collection stopped; coverage is incomplete."
        }`
      });
      snapshot.retryAt =
        cause instanceof ContributionRateLimitError ? cause.retryAt : null;
    }
    logMain(
      snapshot.status === "partial" ? "warn" : "info",
      "contributions",
      `collection ${snapshot.status} after ${Math.round((Date.now() - startedAt) / 1000)}s: ${snapshot.repoIndex}/${snapshot.repos.length} repositories, ${snapshot.pages} pages, ${snapshot.records.length} PRs`,
      ...(snapshot.issues[0] ? [snapshot.issues[0].message] : [])
    );
    // A profile deletion cascades snapshots; an in-flight read must not recreate it.
    if (
      this.db.prepare("SELECT 1 FROM profiles WHERE id=?").get(scope.profileId)
    )
      save(snapshot);
  }
  async cancel(scope: ContributionScope): Promise<void> {
    this.validateLocalScope(scope.profileId, scope.host);
    const job = this.jobs.get(key(scope));
    if (job) {
      job.controller.abort();
      await job.done;
    }
  }
  async clear(scope: ContributionScope): Promise<void> {
    this.validateLocalScope(scope.profileId, scope.host);
    const accountJobs = [...this.jobs.entries()]
      .filter(([jobKey]) => {
        const [profileId, host, viewerId] = JSON.parse(jobKey) as string[];
        return (
          profileId === scope.profileId &&
          host === scope.host &&
          viewerId === scope.viewerId
        );
      })
      .map(([, job]) => job);
    for (const job of accountJobs) job.controller.abort();
    await Promise.all(accountJobs.map((job) => job.done));
    this.db
      .prepare(
        "DELETE FROM contribution_snapshots WHERE profile_id=? AND host=? AND viewer_id=?"
      )
      .run(scope.profileId, scope.host, scope.viewerId);
  }
  abortProfile(profileId: string): void {
    for (const [key, job] of this.ledgerJobs) {
      if ((JSON.parse(key) as string[])[0] === profileId) job.controller.abort();
    }
  }
  stop(): void {
    for (const job of this.ledgerJobs.values()) job.controller.abort();
    for (const job of this.jobs.values()) job.controller.abort();
  }
  async settled(): Promise<void> {
    await Promise.allSettled([...this.jobs.values(), ...this.ledgerJobs.values()].map((job) => job.done));
  }
}
