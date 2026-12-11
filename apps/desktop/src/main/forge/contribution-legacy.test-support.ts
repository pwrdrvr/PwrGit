import {
  contributionWindow,
  type ContributionIdentity,
  type ContributionRecord,
  type ContributionSnapshot,
  type ContributionWindow,
  type ForgeKind
} from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import { logMain } from "../logs";
import type { ForgeHosts } from "./hosts";
import type { ContributionProvider } from "./github/contribution-provider";
import { decodeLegacyContributionSnapshot } from "./contribution-ledger";
import {
  ContributionService,
  newContributionSnapshot
} from "./contribution-service";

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
const RETENTION_MS = 30 * 86_400_000;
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

/** Exercises the shared collector with the old storage format and seeds upgrade fixtures. */
export class LegacyContributionHarness extends ContributionService {
  private jobs = new Map<string, Job>();
  private starting = false;
  constructor(
    private readonly legacyDb: DB,
    hosts: Pick<ForgeHosts, "kindFor" | "isEnabled">,
    providerFor: (kind: ForgeKind, host: string) => ContributionProvider | null,
    pause: (signal: AbortSignal) => Promise<void>
  ) {
    super(legacyDb, hosts, providerFor, pause);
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
    this.legacyDb
      .prepare("DELETE FROM contribution_snapshots WHERE updated_at_ms < ?")
      .run(Date.now() - RETENTION_MS);
    const row = this.legacyDb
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
  private save(snapshot: ContributionSnapshot): void {
    const stored: StoredSnapshot = {
      ...snapshot,
      records: snapshot.records.map(({ repo, ...record }) => ({
        ...record,
        repoId: repo.id
      }))
    };
    const json = JSON.stringify(stored);
    this.legacyDb.transaction(() => {
      this.legacyDb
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
      this.legacyDb
        .prepare(
          `DELETE FROM contribution_snapshots
           WHERE profile_id=? AND rowid NOT IN (
             SELECT rowid FROM contribution_snapshots
             WHERE profile_id=? ORDER BY updated_at_ms DESC LIMIT 4)`
        )
        .run(snapshot.profileId, snapshot.profileId);
      this.legacyDb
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
    const snapshot =
      cached ?? newContributionSnapshot(scope.profileId, identity, window);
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
    job.done = this.collect(
      scope,
      snapshot,
      provider,
      controller.signal,
      (value) => this.save(value)
    )
      .then(() => undefined)
      .catch(() => {
        // Failed checkpoint writes leave the last stored page incomplete; no payload logging.
      })
      .finally(() => this.jobs.delete(key(scope)));
    return snapshot;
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
    this.legacyDb
      .prepare(
        "DELETE FROM contribution_snapshots WHERE profile_id=? AND host=? AND viewer_id=?"
      )
      .run(scope.profileId, scope.host, scope.viewerId);
  }
  override stop(): void {
    super.stop();
    for (const job of this.jobs.values()) job.controller.abort();
  }
  override async settled(): Promise<void> {
    await Promise.all([
      super.settled(),
      ...[...this.jobs.values()].map((job) => job.done)
    ]);
  }
}
