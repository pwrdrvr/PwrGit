import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BulkSyncRemoteResult } from "@pwrgit/shared";
import type { ReviewedRemoteFetch } from "./bulk-fetch-collisions";
import { mappedTrackingRefs } from "./tracking-refspec";
import type { BulkSyncSnapshot } from "./bulk-sync-preflight";
import type { TargetedRemotePlan, TargetedRemoteRef } from "./bulk-targeted-fetch";

/** Minimum quiet period between automatic fetches of the same physical Git
 *  repository/remote. Safely under the shortest 1-minute auto-sync interval so
 *  a 1-minute cadence still runs every minute, while eliminating duplicate
 *  bursts from staggered windows, overlapping profiles, reloads, or
 *  manual-then-auto ticks. Explicit manual Fetch/Pull always bypasses this
 *  cooldown. */
export const AUTO_FETCH_COOLDOWN_MS = 45_000;

/** How long a targeted branch confirmed absent by `ls-remote` is omitted from
 *  optimistic targeted fetches unless its local tracking ref reappears, the
 *  remote URL changes, or a manual full Fetch clears the cache. */
export const KNOWN_ABSENT_REF_TTL_MS = 60 * 60_000;

export type RemoteFreshnessRecord = {
  at: number;
  /** Reviewed fetch state captured when the remote was fetched (preserves
   *  targeted ref coverage and case-folding review data). */
  reviewed?: ReviewedRemoteFetch;
  /** True when the recorded fetch covered all configured branches of the
   *  remote (full bulk fetch or manual fetch), not just a targeted subset. */
  full: boolean;
};

export type CoalescedFetchOutcome = {
  succeeded: boolean;
  cancelled: boolean;
  remotes: BulkSyncRemoteResult[];
  /** Per-remote reviewed fetch state from the leader (preserves held-back
   *  branches, prune failures, and targeted coverage for coalesced soft-pull). */
  reviewedFetches: ReadonlyMap<string, ReviewedRemoteFetch>;
};

export type FetchAdmission =
  | { kind: "leader"; finish: (outcome: CoalescedFetchOutcome) => void }
  | { kind: "coalesced"; outcome: CoalescedFetchOutcome }
  | { kind: "cooldown"; remoteNames: string[] };

/** Canonicalize a repository or worktree path to its shared `.git` common dir
 *  (resolved through symlinks). Falls back to resolved path when the path does
 *  not exist on disk (e.g. mocked unit tests). */
export function resolveCanonicalRepoKey(repoPath: string): string {
  try {
    const dotGit = join(repoPath, ".git");
    const info = statSync(dotGit);
    if (info.isDirectory()) {
      return realpathSync(dotGit);
    }
    const link = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (link !== null) {
      const admin = resolve(repoPath, link[1]!);
      try {
        const pointer = readFileSync(join(admin, "commondir"), "utf8").trim();
        if (pointer !== "") {
          return realpathSync(resolve(admin, pointer));
        }
      } catch {
        // Standalone gitdir without a commondir pointer (e.g. --separate-git-dir).
      }
      return realpathSync(admin);
    }
  } catch {
    // Non-existent path or not a git checkout: fall back to canonical/resolved path.
  }
  try {
    return realpathSync(repoPath);
  } catch {
    return resolve(repoPath);
  }
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal === undefined) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolvePromise) => {
    const onAbort = (): void => {
      resolvePromise({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise({ aborted: false, value });
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise({
          aborted: false,
          value: {
            succeeded: false,
            cancelled: false,
            remotes: [],
            reviewedFetches: new Map()
          } as unknown as T
        });
      }
    );
  });
}

type AbsentEntry = { at: number; fetchUrl: string; destination: string; oid: string | undefined };
type FullRepoFreshEntry = { at: number; remoteNames: string[]; full: boolean };

/** True when a remote completed cleanly without failures, held-back case
 *  collisions, or prune failures. */
export function isCleanRemoteFetch(remote: BulkSyncRemoteResult): boolean {
  const succeeded =
    remote.outcome === "fetched" ||
    (remote.outcome === "skipped" && remote.reason === "unchanged");
  return (
    succeeded &&
    remote.heldBackBranches === undefined &&
    remote.reason !== "prune_failed"
  );
}

/** True when a reviewed fetch covers every branch target requested by `plan`. */
export function reviewedCoversTargetedPlan(
  reviewed: ReviewedRemoteFetch | undefined,
  plan: TargetedRemotePlan | undefined
): boolean {
  if (plan === undefined || plan.kind !== "targeted") return true;
  if (reviewed === undefined || !reviewed.targeted) return true;
  return plan.refs.every(
    (target) =>
      (reviewed.requestedRefs ?? reviewed.fetchedRefs).get(target.destination) === target.source
  );
}

/**
 * Process-wide coordinator for automatic repository fetches, keyed by
 * canonical `git-common-dir`:
 *
 * 1. Serializes fetches across distinct `repoId`s that share a physical
 *    `.git` directory (linked worktrees, symlinks, multiple profiles).
 * 2. Coalesces concurrent automatic fetches onto an already in-flight fetch,
 *    preserving per-remote failures and case-folding review data.
 * 3. Tracks cooldown per `(canonicalKey, remoteName)` so a partial failure or
 *    single-remote manual fetch never suppresses unfetched/failed remotes.
 * 4. Tracks a per-`canonicalKey` ref-change generation so coalesced or cooldown
 *    sibling `repoId`s still refresh their SQLite/UI state when another entry
 *    fetched new commits.
 * 5. Remembers confirmed-absent targeted refs across scheduled cycles so a
 *    missing branch never triggers repeated `fetch -> exit 128 -> ls-remote`
 *    double-SSH cascades.
 */
export class AutoFetchCoordinator {
  private readonly cooldownMs: number;
  private readonly absentTtlMs: number;
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly inFlight = new Map<string, Promise<CoalescedFetchOutcome>>();
  /** Per-remote freshness records keyed by `canonicalKey -> remoteName`. */
  private readonly freshRemotes = new Map<string, Map<string, RemoteFreshnessRecord>>();
  /** Repo-wide clean freshness set ONLY when every eligible remote completed
   *  cleanly with no failures, held-back refs, prune failures, or untargeted
   *  skips (or after `fetchAllRemotes`). Used for fast-path cooldown on
   *  automatic `fetch` runs. */
  private readonly fullRepoFresh = new Map<string, FullRepoFreshEntry>();
  /** Monotonic generation incremented whenever a fetch updates refs on a
   *  canonical repository, so sibling `repoId`s know to refresh SQLite/UI. */
  private readonly refGenerations = new Map<string, number>();
  /** Last refreshed generation keyed by `${canonicalKey}\0${repoId}`. */
  private readonly repoRefreshedGeneration = new Map<string, number>();
  /** Keyed by `canonicalKey -> remoteName -> sourceRef -> AbsentEntry` so
   *  clearing a repository is O(1) instead of scanning every known repository. */
  private readonly knownAbsent = new Map<string, Map<string, Map<string, AbsentEntry>>>();

  constructor(options?: {
    cooldownMs?: number;
    absentTtlMs?: number;
    now?: () => number;
  }) {
    this.cooldownMs = options?.cooldownMs ?? AUTO_FETCH_COOLDOWN_MS;
    this.absentTtlMs = options?.absentTtlMs ?? KNOWN_ABSENT_REF_TTL_MS;
    this.now = options?.now ?? Date.now;
  }

  /** True while a fetch leader is actively running for this canonical repository. */
  isFetchInFlight(canonicalKey: string): boolean {
    return this.inFlight.has(canonicalKey);
  }

  /** Serialize repository-wide fetch work per canonical `git-common-dir`. */
  async runExclusive<T>(canonicalKey: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(canonicalKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.then(() => current);
    this.locks.set(canonicalKey, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(canonicalKey) === tail) {
        this.locks.delete(canonicalKey);
      }
    }
  }

  /** Atomically elect a leader for `canonicalKey`, coalesce an automatic caller
   *  onto an in-flight fetch, or take the fast-path repo-wide cooldown when
   *  `fastPathCooldown` is allowed and every eligible remote is cleanly fresh.
   *  Explicit manual fetches (`automatic: false`) never skip due to cooldown or
   *  coalesce onto an automatic fetch, and still register as leader once their
   *  turn starts so concurrent automatic callers coalesce onto them. */
  async acquireFetch(
    canonicalKey: string,
    options: { automatic: boolean; fastPathCooldown?: boolean; signal?: AbortSignal }
  ): Promise<FetchAdmission> {
    const startLeader = (): FetchAdmission => {
      let settle!: (outcome: CoalescedFetchOutcome) => void;
      const promise = new Promise<CoalescedFetchOutcome>((resolvePromise) => {
        settle = resolvePromise;
      });
      this.inFlight.set(canonicalKey, promise);
      let settled = false;
      const finish = (outcome: CoalescedFetchOutcome): void => {
        if (settled) return;
        settled = true;
        if (this.inFlight.get(canonicalKey) === promise) {
          this.inFlight.delete(canonicalKey);
        }
        settle(outcome);
      };
      return { kind: "leader", finish };
    };

    for (;;) {
      if (options.signal?.aborted) {
        return {
          kind: "coalesced",
          outcome: { succeeded: false, cancelled: true, remotes: [], reviewedFetches: new Map() }
        };
      }
      const active = this.inFlight.get(canonicalKey);
      if (active !== undefined) {
        const awaited = await awaitWithSignal(active, options.signal);
        if (awaited.aborted) {
          return {
            kind: "coalesced",
            outcome: { succeeded: false, cancelled: true, remotes: [], reviewedFetches: new Map() }
          };
        }
        if (options.automatic) {
          // If the leader was cancelled (e.g. its window closed), let this
          // caller take over instead of falsely reporting cancelled.
          if (awaited.value.cancelled) continue;
          return { kind: "coalesced", outcome: awaited.value };
        }
        // Manual fetch waited for the prior in-flight fetch; re-check loop to
        // become the next leader without skipping.
        continue;
      }
      if (options.automatic && options.fastPathCooldown === true) {
        const recent = this.fullRepoFresh.get(canonicalKey);
        if (recent !== undefined) {
          const elapsed = this.now() - recent.at;
          if (elapsed >= 0 && elapsed < this.cooldownMs) {
            return { kind: "cooldown", remoteNames: [...recent.remoteNames] };
          }
          this.fullRepoFresh.delete(canonicalKey);
        }
      }
      return startLeader();
    }
  }

  /** Check whether a specific remote on `canonicalKey` is cleanly fresh within
   *  the automatic cooldown window AND covers the requested targeted plan. */
  freshRemote(
    canonicalKey: string,
    remoteName: string,
    plan?: TargetedRemotePlan
  ): { fresh: true; reviewed?: ReviewedRemoteFetch } | { fresh: false } {
    const now = this.now();
    const byRemote = this.freshRemotes.get(canonicalKey);
    const entry = byRemote?.get(remoteName);
    if (entry !== undefined) {
      const elapsed = now - entry.at;
      if (elapsed >= 0 && elapsed < this.cooldownMs) {
        if (plan?.kind === "targeted") {
          if (entry.full || reviewedCoversTargetedPlan(entry.reviewed, plan)) {
            return entry.reviewed === undefined
              ? { fresh: true }
              : { fresh: true, reviewed: entry.reviewed };
          }
        } else if (entry.full || entry.reviewed === undefined || !entry.reviewed.targeted) {
          return entry.reviewed === undefined
            ? { fresh: true }
            : { fresh: true, reviewed: entry.reviewed };
        }
      } else {
        byRemote!.delete(remoteName);
        if (byRemote!.size === 0) this.freshRemotes.delete(canonicalKey);
      }
    }
    const fullRepo = this.fullRepoFresh.get(canonicalKey);
    if (fullRepo !== undefined) {
      const elapsed = now - fullRepo.at;
      if (elapsed >= 0 && elapsed < this.cooldownMs) {
        if (fullRepo.full) {
          return { fresh: true };
        }
      } else {
        this.fullRepoFresh.delete(canonicalKey);
      }
    }
    return { fresh: false };
  }

  /** Record per-remote completion after a bulk sync run. Only cleanly
   *  refreshed remotes enter cooldown; failed, cancelled, untargeted,
   *  held-back, and prune-failed remotes are never suppressed. */
  recordCompleted(
    canonicalKey: string,
    remotes: readonly BulkSyncRemoteResult[],
    options?: {
      reviewedFetches?: ReadonlyMap<string, ReviewedRemoteFetch>;
      full?: boolean;
      clearKnownAbsent?: boolean;
    }
  ): void {
    const now = this.now();
    let byRemote = this.freshRemotes.get(canonicalKey);
    const eligibleRemotes = remotes.filter((remote) => remote.reason !== "skip_fetch_all");
    let allEligibleClean = eligibleRemotes.length > 0;
    const cleanNames: string[] = [];

    for (const remote of eligibleRemotes) {
      const reviewed = options?.reviewedFetches?.get(remote.remote);
      if (isCleanRemoteFetch(remote)) {
        if (byRemote === undefined) {
          byRemote = new Map();
          this.freshRemotes.set(canonicalKey, byRemote);
        }
        const isFull = options?.full === true && reviewed?.targeted !== true;
        byRemote.set(remote.remote, {
          at: now,
          ...(reviewed === undefined ? {} : { reviewed }),
          full: isFull
        });
        cleanNames.push(remote.remote);
      } else {
        allEligibleClean = false;
        // A failure, held-back collision, or prune failure invalidates any
        // prior clean freshness for this remote so it is not suppressed.
        if (remote.reason !== "not_targeted") {
          byRemote?.delete(remote.remote);
        }
      }
    }

    if (byRemote !== undefined && byRemote.size === 0) {
      this.freshRemotes.delete(canonicalKey);
    }

    if (allEligibleClean) {
      const allFull =
        options?.full === true &&
        eligibleRemotes.every((r) => options?.reviewedFetches?.get(r.remote)?.targeted !== true);
      this.fullRepoFresh.set(canonicalKey, {
        at: now,
        remoteNames: cleanNames,
        full: allFull
      });
    } else {
      this.fullRepoFresh.delete(canonicalKey);
    }

    if (options?.clearKnownAbsent) {
      this.clearKnownAbsentByKey(canonicalKey);
    }
  }

  /** Record a manual fetch/pull from `remote-handlers.ts`:
   *  - `allRemotes: true` (e.g. `fetchAllRemotes`): marks all remotes fresh.
   *  - `remoteNames: [...]`: marks ONLY those specific remotes fresh.
   *  - Neither (e.g. single-branch `remote:pull` or bare `git fetch`): bumps
   *    the shared ref generation so sibling profiles refresh without
   *    suppressing unfetched remotes. */
  recordManualFetch(
    repoPath: string,
    options?: {
      remoteNames?: readonly string[];
      allRemotes?: boolean;
      repoId?: string;
      clearKnownAbsent?: boolean;
    }
  ): void {
    const key = resolveCanonicalRepoKey(repoPath);
    const now = this.now();
    if (options?.allRemotes === true) {
      this.fullRepoFresh.set(key, {
        at: now,
        remoteNames: [...(options.remoteNames ?? [])],
        full: true
      });
    }
    if (options?.remoteNames !== undefined && options.remoteNames.length > 0) {
      let byRemote = this.freshRemotes.get(key);
      if (byRemote === undefined) {
        byRemote = new Map();
        this.freshRemotes.set(key, byRemote);
      }
      for (const remoteName of options.remoteNames) {
        byRemote.set(remoteName, { at: now, full: true });
      }
    }
    if (options?.clearKnownAbsent) {
      this.clearKnownAbsentByKey(key);
    }
    const gen = this.bumpRefGeneration(key);
    if (options?.repoId !== undefined) {
      this.markRepoRefreshed(key, options.repoId, gen);
    }
  }

  /** Increment the shared ref-change generation for `canonicalKey` so sibling
   *  `repoId`s sharing this physical `.git` directory know to refresh their
   *  SQLite/UI state even when their network fetch is coalesced or skipped. */
  bumpRefGeneration(canonicalKey: string): number {
    const next = (this.refGenerations.get(canonicalKey) ?? 0) + 1;
    this.refGenerations.set(canonicalKey, next);
    return next;
  }

  currentRefGeneration(canonicalKey: string): number {
    return this.refGenerations.get(canonicalKey) ?? 0;
  }

  needsRepoRefresh(canonicalKey: string, repoId: string): boolean {
    const current = this.refGenerations.get(canonicalKey) ?? 0;
    if (current === 0) return false;
    const seen = this.repoRefreshedGeneration.get(`${canonicalKey}\0${repoId}`) ?? 0;
    return current > seen;
  }

  markRepoRefreshed(canonicalKey: string, repoId: string, generation?: number): void {
    const target = generation ?? this.currentRefGeneration(canonicalKey);
    const mapKey = `${canonicalKey}\0${repoId}`;
    const prev = this.repoRefreshedGeneration.get(mapKey) ?? 0;
    if (target > prev) {
      this.repoRefreshedGeneration.set(mapKey, target);
    }
  }

  clearCooldown(repoPath: string): void {
    const key = resolveCanonicalRepoKey(repoPath);
    this.fullRepoFresh.delete(key);
    this.freshRemotes.delete(key);
  }

  clearKnownAbsent(repoPath: string): void {
    const key = resolveCanonicalRepoKey(repoPath);
    this.clearKnownAbsentByKey(key);
  }

  clearKnownAbsentByKey(canonicalKey: string): void {
    this.knownAbsent.delete(canonicalKey);
  }

  knownAbsentFor(
    canonicalKey: string,
    snapshot: BulkSyncSnapshot
  ): Map<string, Set<string>> {
    const byRemote = this.knownAbsent.get(canonicalKey);
    if (byRemote === undefined) return new Map();
    const now = this.now();
    const result = new Map<string, Set<string>>();
    for (const remote of snapshot.remotes) {
      const entries = byRemote.get(remote.name);
      if (entries === undefined) continue;
      const valid = new Set<string>();
      for (const [source, entry] of entries) {
        const elapsed = now - entry.at;
        const urlMatches =
          remote.fetchUrl !== undefined &&
          remote.fetchUrl !== "" &&
          entry.fetchUrl === remote.fetchUrl;
        const live = snapshot.refs.get(entry.destination);
        const mapped = mappedTrackingRefs(source, remote.fetchSpecs ?? []);
        if (elapsed >= 0 && elapsed < this.absentTtlMs && urlMatches &&
            mapped.length === 1 && mapped[0] === entry.destination && !live?.symbolic && live?.oid === entry.oid) {
          valid.add(source);
        } else {
          entries.delete(source);
        }
      }
      if (entries.size === 0) byRemote.delete(remote.name);
      if (valid.size > 0) result.set(remote.name, valid);
    }
    if (byRemote.size === 0) this.knownAbsent.delete(canonicalKey);
    return result;
  }

  recordAbsent(
    canonicalKey: string,
    remoteName: string,
    fetchUrl: string | undefined,
    missing: readonly TargetedRemoteRef[],
    retained?: ReadonlyMap<string, string>
  ): void {
    if (fetchUrl === undefined || fetchUrl === "" || missing.length === 0) return;
    let byRemote = this.knownAbsent.get(canonicalKey);
    if (byRemote === undefined) {
      byRemote = new Map();
      this.knownAbsent.set(canonicalKey, byRemote);
    }
    let entries = byRemote.get(remoteName);
    if (entries === undefined) {
      entries = new Map();
      byRemote.set(remoteName, entries);
    }
    const at = this.now();
    for (const { source, destination } of missing) {
      entries.set(source, { at, fetchUrl, destination, oid: retained?.get(destination) });
    }
  }
}
