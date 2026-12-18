import { IterableQueueMapperSimple } from "@shutterstock/p-map-iterable";
import { ok, type Result, type Res } from "@pwrgit/shared";
import { VISIBLE_REPORT_CAP } from "./visible-refresh";
import { withSyncTrigger } from "./sync-audit";
import { withResourceSource } from "../diagnostics/resource-usage";

export const REMOTE_VISIBLE_DEBOUNCE_MS = 500;
/** Direct selection skips SSH if this checkout/repo was confirmed or synced
 *  within this window. */
export const REMOTE_SELECTED_FRESH_MS = 60_000;
/** Exponential backoff intervals between automatic tip checks while a remote
 *  stays unchanged. Once exhausted, automatic checks pause until the user
 *  interacts again or a sync observes remote changes. */
export const REMOTE_CHECK_BACKOFF_STEPS_MS = [
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000
] as const;
/** Initial ambient check interval (first backoff step). */
export const REMOTE_VISIBLE_INTERVAL_MS = REMOTE_CHECK_BACKOFF_STEPS_MS[0];
/** Maximum number of most-recently-interacted repositories eligible for ambient
 *  remote tip checks. Untouched repositories are never ambiently checked. */
export const REMOTE_AMBIENT_REPO_CAP = 5;
/** Token bucket burst capacity for automatic tip checks across all repos. */
export const REMOTE_AMBIENT_BUCKET_CAPACITY = 3;
/** One ambient token refills after this interval (up to bucket capacity). */
export const REMOTE_AMBIENT_BUCKET_REFILL_MS = 2 * 60_000;

export type RemoteCheckReason = "visible" | "focus" | "periodic" | "selected" | "hover";
type Answer = Result<Res<"remote:checkSelected">>;
/** A CPU pause stops ambient checks but lets a joined deliberate check retry.
 *  Returning `{ answer, changed }` signals whether any remote ref actually
 *  moved so backoff resets on real activity and grows on idle repositories. */
export type RemoteCheckAnswer =
  | Answer
  | "paused"
  | { answer: Answer; changed?: boolean };
export type RemoteCheckRequest = { reason: RemoteCheckReason; userAction: boolean };
export type RemoteCheckHandle = { result: Promise<Answer>; cancel: () => void };
export type NoteRepositoryCheckedOptions = {
  /** True when a repo-wide fetch refreshed all configured branches. */
  full?: boolean;
  /** True when the sync observed remote ref changes (resets backoff to step 0). */
  changed?: boolean;
  /** True when initiated directly by the user for this single repository
   *  (promotes it in MRU and resets backoff). Bulk sync passes false. */
  userAction?: boolean;
  /** True when this completion reused an already-recorded leader/cooldown sync
   *  for the same canonical repository. Registers `worktreeKeys` freshness
   *  without double-advancing backoff, moving `lastCheckedAt`, or invalidating
   *  cached answers. */
  coalesced?: boolean;
  /** Exact worktree keys (`worktreeId\0branch`) covered by a targeted sync so
   *  selecting them within `REMOTE_SELECTED_FRESH_MS` skips redundant SSH. */
  worktreeKeys?: readonly string[];
};

type Entry = RemoteCheckHandle & {
  id: string;
  key: string;
  repository: string;
  canceled: boolean;
  started: boolean;
  paused: boolean;
  resolve: (answer: Answer) => void;
};
type Batch = {
  repository: string;
  reason: RemoteCheckReason;
  entries: Entry[];
  started: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
};
type RepoState = {
  lastCheckedAt: number;
  unchangedStreak: number;
  fullSyncedAt: number;
  lastInteractedAt: number;
  interactionSeq: number;
  pausedUntil: number;
};
type Dependencies = {
  isFocused: () => boolean;
  now?: () => number;
  keyFor?: (id: string) => string;
  repositoryFor?: (id: string) => string | null;
  /** Optional combined lookup returning `{ key, repository }` in one pass to
   *  avoid duplicate DB/Git queries when both are needed. `repository` is still
   *  passed through `resolveRepository`. */
  describeWorktree?: (id: string) => { key: string; repository: string } | null;
  /** Normalize a repository id passed to lifecycle/freshness hooks into the
   *  same canonical repository key returned by `repositoryFor`. */
  resolveRepository?: (repository: string) => string;
  /** True while another sync (e.g. AutoFetchCoordinator bulk fetch) is actively
   *  fetching this canonical repository. */
  isExternalSyncActive?: (repository: string) => boolean;
  /** True while automatic syncs are paused for this canonical repository (e.g.
   *  CPU protection), so ambient checks skip it without burning tokens or
   *  starving sibling repositories. */
  isAmbientPaused?: (repository: string) => boolean;
  onLockForRemoval?: (repository: string) => void;
  check: (ids: string[], request: RemoteCheckRequest) => Promise<Map<string, RemoteCheckAnswer>>;
};

function unwrapCheckAnswer(raw: RemoteCheckAnswer | undefined): {
  paused: boolean;
  answer: Answer;
  changed: boolean;
} {
  if (raw === undefined) {
    return { paused: false, answer: ok({ status: "unavailable" }), changed: false };
  }
  if (raw === "paused") {
    return { paused: true, answer: ok({ status: "superseded" }), changed: false };
  }
  if ("answer" in raw) {
    return { paused: false, answer: raw.answer, changed: raw.changed === true };
  }
  return { paused: false, answer: raw, changed: false };
}

/**
 * Bounded, adaptive remote tip checker.
 *
 * - Direct `selected` checks run on open unless the checkout/repo was already
 *   confirmed or synced within `REMOTE_SELECTED_FRESH_MS`.
 * - Hover no longer triggers SSH remote checks.
 * - Ambient checks (`visible`, `focus`, `periodic`) are strictly gated:
 *   1. Only the `REMOTE_AMBIENT_REPO_CAP` (5) most recently user-interacted
 *      repositories are eligible; untouched visible rows are never checked.
 *   2. Per-repository exponential backoff (`2m -> 5m -> 15m -> 30m -> pause`)
 *      quiets idle repositories until remote tips move or the user interacts.
 *   3. A global token bucket (`capacity = 3`, `1 token / 2m`) caps bursts and
 *      overall SSH rate across all repositories.
 *   4. Ambient checks yield when an external sync (e.g. bulk sync) is in flight.
 */
export class RemoteTipChecker {
  private readonly reports = new Map<number, Set<string>>();
  private readonly visible = new Map<string, RemoteCheckHandle>();
  private readonly background = new Map<string, Entry>();
  private readonly direct = new Map<string, Entry>();
  private readonly backgroundByRepo = new Map<string, Set<Entry>>();
  private readonly directByRepo = new Map<string, Set<Entry>>();
  private readonly backgroundBatches = new Map<string, Batch>();
  private readonly directBatches = new Map<string, Batch>();
  private readonly repoState = new Map<string, RepoState>();
  private readonly answersByRepo = new Map<string, Map<string, { at: number; answer: Answer }>>();
  private readonly syncedKeysByRepo = new Map<string, Map<string, number>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly removalLocks = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private readonly backgroundQueue: IterableQueueMapperSimple<Batch>;
  private readonly directQueue: IterableQueueMapperSimple<Batch>;
  private eligibleCache: { order: string[]; rank: Map<string, number> } | null = null;
  private ambientTokens: number = REMOTE_AMBIENT_BUCKET_CAPACITY;
  private lastBucketRefillAt: number | null = null;
  private interactionSeq = 0;
  private stopped = false;

  constructor(private readonly deps: Dependencies) {
    this.backgroundQueue = new IterableQueueMapperSimple((batch) => this.run(batch), { concurrency: 4 });
    this.directQueue = new IterableQueueMapperSimple((batch) => this.run(batch), { concurrency: 2 });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private key(id: string): string {
    return this.deps.keyFor?.(id) ?? id;
  }

  private normalizeRepo(repository: string): string {
    return this.deps.resolveRepository?.(repository) ?? repository;
  }

  private repository(id: string): string | null {
    if (this.deps.repositoryFor === undefined) return this.key(id);
    const raw = this.deps.repositoryFor(id);
    return raw === null ? null : this.normalizeRepo(raw);
  }

  private describe(id: string): { key: string; repository: string } | null {
    if (this.deps.describeWorktree !== undefined) {
      const info = this.deps.describeWorktree(id);
      if (info === null) return null;
      return { key: info.key, repository: this.normalizeRepo(info.repository) };
    }
    const repository = this.repository(id);
    if (repository === null) return null;
    return { key: this.key(id), repository };
  }

  private hasActiveDirectBatch(repository: string): boolean {
    const batch = this.directBatches.get(repository);
    return batch !== undefined && batch.entries.some((entry) => !entry.canceled);
  }

  private ensureRepoState(repository: string): RepoState {
    let state = this.repoState.get(repository);
    if (state === undefined) {
      state = {
        lastCheckedAt: -Infinity,
        unchangedStreak: 0,
        fullSyncedAt: -Infinity,
        lastInteractedAt: -Infinity,
        interactionSeq: 0,
        pausedUntil: -Infinity
      };
      this.repoState.set(repository, state);
    }
    return state;
  }

  private refillBucket(now: number): void {
    if (this.lastBucketRefillAt === null || now < this.lastBucketRefillAt) {
      this.lastBucketRefillAt = now;
      return;
    }
    if (this.ambientTokens >= REMOTE_AMBIENT_BUCKET_CAPACITY) {
      this.lastBucketRefillAt = now;
      return;
    }
    const elapsed = now - this.lastBucketRefillAt;
    const gained = Math.floor(elapsed / REMOTE_AMBIENT_BUCKET_REFILL_MS);
    if (gained <= 0) return;
    this.ambientTokens = Math.min(REMOTE_AMBIENT_BUCKET_CAPACITY, this.ambientTokens + gained);
    this.lastBucketRefillAt =
      this.ambientTokens >= REMOTE_AMBIENT_BUCKET_CAPACITY
        ? now
        : this.lastBucketRefillAt + gained * REMOTE_AMBIENT_BUCKET_REFILL_MS;
  }

  private availableAmbientTokens(now: number): number {
    this.refillBucket(now);
    return this.ambientTokens;
  }

  private tryConsumeAmbientToken(now: number): boolean {
    this.refillBucket(now);
    if (this.ambientTokens < 1) return false;
    this.ambientTokens -= 1;
    return true;
  }

  /** Refund an ambient token when a check settled as CPU-paused without
   *  touching the remote, so paused repos cannot starve healthy siblings. */
  private refundAmbientToken(now: number): void {
    this.refillBucket(now);
    this.ambientTokens = Math.min(REMOTE_AMBIENT_BUCKET_CAPACITY, this.ambientTokens + 1);
    if (this.ambientTokens >= REMOTE_AMBIENT_BUCKET_CAPACITY) {
      this.lastBucketRefillAt = now;
    }
  }

  /** Direct checks bypass an empty bucket but still spend an available token
   *  (clamped at 0) so ambient checks do not immediately burst on top of them. */
  private drainTokenForDirect(now: number): void {
    this.refillBucket(now);
    if (this.ambientTokens > 0) this.ambientTokens -= 1;
  }

  private eligibleAmbient(): { order: string[]; rank: Map<string, number> } {
    if (this.eligibleCache !== null) return this.eligibleCache;
    // Maintain only the top REMOTE_AMBIENT_REPO_CAP (5) in O(N) instead of
    // sorting all N repositories on every reconcile/request.
    const top: Array<{ repository: string; at: number; seq: number }> = [];
    const beats = (
      a: { at: number; seq: number },
      b: { at: number; seq: number }
    ): boolean => (a.at !== b.at ? a.at > b.at : a.seq > b.seq);
    for (const [repository, state] of this.repoState) {
      if (state.lastInteractedAt === -Infinity) continue;
      if (this.removalLocks.has(repository)) continue;
      const candidate = { repository, at: state.lastInteractedAt, seq: state.interactionSeq };
      if (
        top.length >= REMOTE_AMBIENT_REPO_CAP &&
        !beats(candidate, top[top.length - 1]!)
      ) {
        continue;
      }
      let pos = top.length;
      while (pos > 0 && beats(candidate, top[pos - 1]!)) pos -= 1;
      top.splice(pos, 0, candidate);
      if (top.length > REMOTE_AMBIENT_REPO_CAP) top.pop();
    }
    const order = top.map((entry) => entry.repository);
    const rank = new Map<string, number>();
    for (let i = 0; i < order.length; i += 1) {
      rank.set(order[i]!, i);
    }
    this.eligibleCache = { order, rank };
    return this.eligibleCache;
  }

  private isAmbientEligible(repository: string): boolean {
    const state = this.repoState.get(repository);
    if (state === undefined || state.lastInteractedAt === -Infinity) return false;
    return this.eligibleAmbient().rank.has(repository);
  }

  private isAmbientPaused(repository: string, now: number): boolean {
    if (this.deps.isAmbientPaused?.(repository) === true) return true;
    const state = this.repoState.get(repository);
    return state !== undefined && now < state.pausedUntil;
  }

  private nextAmbientIntervalMs(state: RepoState | undefined): number {
    if (state === undefined) return Number.POSITIVE_INFINITY;
    if (state.unchangedStreak >= REMOTE_CHECK_BACKOFF_STEPS_MS.length) {
      return Number.POSITIVE_INFINITY;
    }
    return REMOTE_CHECK_BACKOFF_STEPS_MS[state.unchangedStreak]!;
  }

  private isAmbientDue(repository: string, now: number): boolean {
    const state = this.repoState.get(repository);
    if (state === undefined || state.lastInteractedAt === -Infinity) return false;
    const interval = this.nextAmbientIntervalMs(state);
    if (!Number.isFinite(interval)) return false;
    return now - state.lastCheckedAt >= interval;
  }

  private pruneExpiredSyncedKeys(repository: string, now: number): void {
    const synced = this.syncedKeysByRepo.get(repository);
    if (synced === undefined) return;
    for (const [key, at] of synced) {
      const elapsed = now - at;
      if (elapsed < 0 || elapsed >= REMOTE_SELECTED_FRESH_MS) {
        synced.delete(key);
      }
    }
    if (synced.size === 0) this.syncedKeysByRepo.delete(repository);
  }

  private freshSelectedAnswer(key: string, repository: string, now: number): Answer | null {
    const cached = this.answersByRepo.get(repository)?.get(key);
    if (
      cached !== undefined &&
      now - cached.at < REMOTE_SELECTED_FRESH_MS &&
      cached.answer.ok &&
      (cached.answer.value.status === "checked" || cached.answer.value.status === "untracked")
    ) {
      return cached.answer;
    }
    const state = this.repoState.get(repository);
    if (state !== undefined && now - state.fullSyncedAt < REMOTE_SELECTED_FRESH_MS) {
      return ok({ status: "checked" });
    }
    const repoSynced = this.syncedKeysByRepo.get(repository);
    const syncedAt = repoSynced?.get(key);
    if (syncedAt !== undefined) {
      const elapsed = now - syncedAt;
      if (elapsed >= 0 && elapsed < REMOTE_SELECTED_FRESH_MS) {
        return ok({ status: "checked" });
      }
      repoSynced!.delete(key);
      if (repoSynced!.size === 0) this.syncedKeysByRepo.delete(repository);
    }
    return null;
  }

  private cachedOrSuperseded(key: string, repository: string): Answer {
    const cached = this.answersByRepo.get(repository)?.get(key);
    if (cached !== undefined) {
      return cached.answer;
    }
    return ok({ status: "superseded" });
  }

  private trackEntry(byRepo: Map<string, Set<Entry>>, entry: Entry): void {
    let set = byRepo.get(entry.repository);
    if (set === undefined) {
      set = new Set();
      byRepo.set(entry.repository, set);
    }
    set.add(entry);
  }

  private untrackEntry(byRepo: Map<string, Set<Entry>>, entry: Entry): void {
    const set = byRepo.get(entry.repository);
    if (set === undefined) return;
    set.delete(entry);
    if (set.size === 0) byRepo.delete(entry.repository);
  }

  private cancelRepoEntries(byRepo: Map<string, Set<Entry>>, canonical: string): void {
    const set = byRepo.get(canonical);
    if (set === undefined) return;
    for (const entry of [...set]) {
      entry.cancel();
    }
  }

  /** Record direct user interaction with a repository (promotes it in the
   *  top-5 MRU list and resets its backoff ladder to the initial step). */
  noteUserInteraction(repository: string): void {
    if (this.stopped) return;
    const canonical = this.normalizeRepo(repository);
    if (this.removalLocks.has(canonical)) return;
    const now = this.now();
    const state = this.ensureRepoState(canonical);
    state.lastInteractedAt = now;
    state.interactionSeq = ++this.interactionSeq;
    state.unchangedStreak = 0;
    state.pausedUntil = -Infinity;
    this.eligibleCache = null;
  }

  /** Cancel any unstarted ambient check queued for this repository because an
   *  external sync (e.g. bulk sync) is starting. Does not promote MRU or reset
   *  backoff. */
  noteSyncStarted(repository: string): void {
    const canonical = this.normalizeRepo(repository);
    this.cancelRepoEntries(this.backgroundByRepo, canonical);
  }

  request(id: string, reason: RemoteCheckReason): RemoteCheckHandle {
    const info = this.describe(id);
    if (info === null || this.stopped || this.removalLocks.has(info.repository)) {
      return { result: Promise.resolve(ok({ status: "superseded" })), cancel: () => undefined };
    }
    return this.enqueueRequest(id, info.key, info.repository, reason, false);
  }

  private enqueueRequest(
    id: string,
    key: string,
    repository: string,
    reason: RemoteCheckReason,
    ambientEligibleVerified: boolean
  ): RemoteCheckHandle {
    const now = this.now();

    if (this.stopped || this.removalLocks.has(repository)) {
      return { result: Promise.resolve(ok({ status: "superseded" })), cancel: () => undefined };
    }

    // Hover no longer triggers remote SSH checks.
    if (reason === "hover") {
      const fresh = this.freshSelectedAnswer(key, repository, now);
      return {
        result: Promise.resolve(fresh ?? ok({ status: "superseded" })),
        cancel: () => undefined
      };
    }

    const immediate = reason === "selected";
    if (immediate) {
      this.noteUserInteraction(repository);
    }

    const existing = this.direct.get(key) ?? this.background.get(key);
    if (existing !== undefined && !existing.canceled) {
      if (!immediate && this.direct.has(key)) {
        return { result: existing.result, cancel: () => undefined };
      }
      if (!immediate || this.direct.has(key)) {
        if (!immediate && reason !== "periodic") {
          const existingBatch = this.backgroundBatches.get(repository);
          if (existingBatch !== undefined && !existingBatch.started && existingBatch.reason === "periodic") {
            existingBatch.reason = reason;
          }
        }
        return existing;
      }
      if (existing.started) {
        return {
          result: existing.result.then((answer) => {
            if (!existing.paused) return answer;
            const current = this.describe(id);
            return current !== null && current.key === key && current.repository === repository
              ? this.request(id, reason).result
              : answer;
          }),
          cancel: existing.cancel
        };
      }
      existing.cancel(); // Move this member to the direct lane, retaining its siblings.
    }

    if (immediate) {
      const fresh = this.freshSelectedAnswer(key, repository, now);
      if (fresh !== null) {
        return { result: Promise.resolve(fresh), cancel: () => undefined };
      }
    } else {
      if (!this.deps.isFocused()) {
        return { result: Promise.resolve(ok({ status: "superseded" })), cancel: () => undefined };
      }
      if (
        this.deps.isExternalSyncActive?.(repository) === true ||
        this.isAmbientPaused(repository, now) ||
        (!ambientEligibleVerified && !this.isAmbientEligible(repository)) ||
        !this.isAmbientDue(repository, now) ||
        this.availableAmbientTokens(now) < 1
      ) {
        return {
          result: Promise.resolve(this.cachedOrSuperseded(key, repository)),
          cancel: () => undefined
        };
      }
    }

    let resolve!: (answer: Answer) => void;
    const result = new Promise<Answer>((settle) => { resolve = settle; });
    const owners = immediate ? this.direct : this.background;
    const byRepo = immediate ? this.directByRepo : this.backgroundByRepo;
    const batches = immediate ? this.directBatches : this.backgroundBatches;
    let ownerBatch: Batch | undefined;
    const entry: Entry = {
      id,
      key,
      repository,
      result,
      resolve,
      canceled: false,
      started: false,
      paused: false,
      cancel: () => {
        if (entry.started || entry.canceled) return;
        entry.canceled = true;
        if (owners.get(key) === entry) owners.delete(key);
        this.untrackEntry(byRepo, entry);
        if (
          ownerBatch !== undefined &&
          !ownerBatch.started &&
          ownerBatch.entries.every((member) => member.canceled)
        ) {
          if (ownerBatch.timer !== undefined) {
            clearTimeout(ownerBatch.timer);
            ownerBatch.timer = undefined;
          }
          if (batches.get(repository) === ownerBatch) {
            batches.delete(repository);
          }
        }
        resolve(ok({ status: "superseded" }));
      }
    };
    owners.set(key, entry);
    this.trackEntry(byRepo, entry);
    let batch = batches.get(repository);
    if (batch === undefined || batch.started || batch.entries.every((member) => member.canceled)) {
      if (batch !== undefined && !batch.started && batch.timer !== undefined) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
      batch = { repository, reason, entries: [entry], started: false };
      ownerBatch = batch;
      batches.set(repository, batch);
      const pending = batch;
      const enqueue = (): void => {
        pending.timer = undefined;
        void (immediate ? this.directQueue : this.backgroundQueue).enqueue(pending);
      };
      // Direct requests join during this turn; viewport requests join across
      // the debounce window. Tombstones are filtered when the batch dequeues.
      if (immediate) enqueue();
      else batch.timer = setTimeout(enqueue, REMOTE_VISIBLE_DEBOUNCE_MS);
    } else {
      ownerBatch = batch;
      if (!immediate && batch.reason === "periodic" && reason !== "periodic") {
        batch.reason = reason;
      }
      batch.entries.push(entry);
    }
    return entry;
  }

  report(webContentsId: number, ids: readonly string[]): void {
    this.reports.set(webContentsId, new Set(ids.slice(0, VISIBLE_REPORT_CAP)));
    this.reconcile("visible");
  }

  releaseWebContents(webContentsId: number): void {
    this.reports.delete(webContentsId);
    this.reconcile("visible");
  }

  focus(): void {
    this.reconcile("focus");
  }

  tick(): void {
    this.reconcile("periodic");
  }

  /** An explicit Git operation supersedes queued checks and their freshness. */
  invalidateRepository(repository: string): void {
    const canonical = this.normalizeRepo(repository);
    this.generations.set(canonical, (this.generations.get(canonical) ?? 0) + 1);
    const state = this.repoState.get(canonical);
    if (state !== undefined) {
      state.lastCheckedAt = -Infinity;
      state.fullSyncedAt = -Infinity;
      state.pausedUntil = -Infinity;
    }
    this.answersByRepo.delete(canonical);
    this.syncedKeysByRepo.delete(canonical);
    this.cancelRepoEntries(this.backgroundByRepo, canonical);
    this.cancelRepoEntries(this.directByRepo, canonical);
  }

  /** Record that another sync path (bulk sync or explicit Fetch/Pull) just
   *  refreshed this repository so neither ambient polls nor an immediate
   *  selection check fires a redundant ls-remote. */
  noteRepositoryChecked(repository: string, options: NoteRepositoryCheckedOptions = {}): void {
    if (this.stopped) return;
    const canonical = this.normalizeRepo(repository);
    if (this.removalLocks.has(canonical)) return;
    const now = this.now();

    if (options.coalesced === true) {
      if (options.worktreeKeys !== undefined) {
        this.pruneExpiredSyncedKeys(canonical, now);
        const existing = this.repoState.get(canonical);
        const syncedAt =
          existing !== undefined &&
          Number.isFinite(existing.lastCheckedAt) &&
          now - existing.lastCheckedAt >= 0 &&
          now - existing.lastCheckedAt < REMOTE_SELECTED_FRESH_MS
            ? existing.lastCheckedAt
            : now;
        let synced = this.syncedKeysByRepo.get(canonical);
        if (synced === undefined) {
          synced = new Map();
          this.syncedKeysByRepo.set(canonical, synced);
        }
        for (const worktreeKey of options.worktreeKeys) {
          synced.set(worktreeKey, syncedAt);
        }
      }
      return;
    }

    const full = options.full ?? (options.worktreeKeys === undefined);
    const changed = options.changed === true;
    const userAction = options.userAction === true;

    this.generations.set(canonical, (this.generations.get(canonical) ?? 0) + 1);
    const state = this.ensureRepoState(canonical);
    state.lastCheckedAt = now;
    state.pausedUntil = -Infinity;
    if (full) {
      state.fullSyncedAt = now;
    }
    if (userAction) {
      state.lastInteractedAt = now;
      state.interactionSeq = ++this.interactionSeq;
      state.unchangedStreak = 0;
      this.eligibleCache = null;
    } else if (changed) {
      state.unchangedStreak = 0;
    } else {
      state.unchangedStreak = Math.min(
        REMOTE_CHECK_BACKOFF_STEPS_MS.length,
        state.unchangedStreak + 1
      );
    }
    this.answersByRepo.delete(canonical);
    this.pruneExpiredSyncedKeys(canonical, now);
    if (options.worktreeKeys !== undefined && options.worktreeKeys.length > 0) {
      let synced = this.syncedKeysByRepo.get(canonical);
      if (synced === undefined) {
        synced = new Map();
        this.syncedKeysByRepo.set(canonical, synced);
      }
      for (const worktreeKey of options.worktreeKeys) {
        synced.set(worktreeKey, now);
      }
    }
    this.cancelRepoEntries(this.backgroundByRepo, canonical);
  }

  /**
   * Lock a repository for removal: cancel queued checks, notify the caller to
   * abort any in-flight Git subprocesses, block new checks until released, and
   * wait until any already-running check for this repository has settled.
   */
  async lockForRemoval(repository: string): Promise<() => void> {
    const canonical = this.normalizeRepo(repository);
    const decrement = (): void => {
      const count = this.removalLocks.get(canonical) ?? 0;
      if (count <= 1) this.removalLocks.delete(canonical);
      else this.removalLocks.set(canonical, count - 1);
      this.eligibleCache = null;
    };
    this.removalLocks.set(canonical, (this.removalLocks.get(canonical) ?? 0) + 1);
    this.eligibleCache = null;
    try {
      this.invalidateRepository(canonical);
      this.repoState.delete(canonical);
      this.deps.onLockForRemoval?.(canonical);
      while (this.running.has(canonical)) {
        await this.running.get(canonical);
      }
      this.repoState.delete(canonical);
      this.answersByRepo.delete(canonical);
      this.syncedKeysByRepo.delete(canonical);
      this.eligibleCache = null;
    } catch (cause) {
      decrement();
      throw cause;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      decrement();
    };
  }

  stop(): void {
    this.stopped = true;
    for (const entry of [...this.background.values(), ...this.direct.values()]) entry.cancel();
    for (const batch of [...this.backgroundBatches.values(), ...this.directBatches.values()]) {
      clearTimeout(batch.timer);
    }
    this.reports.clear();
    this.visible.clear();
    this.repoState.clear();
    this.answersByRepo.clear();
    this.syncedKeysByRepo.clear();
    this.backgroundByRepo.clear();
    this.directByRepo.clear();
    this.eligibleCache = null;
  }

  private reconcile(reason: RemoteCheckReason): void {
    const ids = new Set([...this.reports.values()].flatMap((set) => [...set]));
    for (const [id, handle] of this.visible) {
      if (!ids.has(id)) {
        handle.cancel();
        this.visible.delete(id);
      }
    }
    if (this.stopped || !this.deps.isFocused()) return;
    const { order: eligibleOrder, rank: eligibleRank } = this.eligibleAmbient();
    if (eligibleOrder.length === 0) return;

    const now = this.now();
    const byRepo = new Map<string, Array<{ id: string; key: string }>>();
    const repoChecked = new Map<string, boolean>();
    for (const id of ids) {
      const info = this.describe(id);
      if (info === null) continue;
      const { repository, key } = info;
      let runnable = repoChecked.get(repository);
      if (runnable === undefined) {
        runnable =
          eligibleRank.has(repository) &&
          !this.removalLocks.has(repository) &&
          !this.running.has(repository) &&
          !this.hasActiveDirectBatch(repository) &&
          this.deps.isExternalSyncActive?.(repository) !== true &&
          !this.isAmbientPaused(repository, now) &&
          this.isAmbientDue(repository, now);
        repoChecked.set(repository, runnable);
      }
      if (!runnable) continue;
      const list = byRepo.get(repository) ?? [];
      list.push({ id, key });
      byRepo.set(repository, list);
    }
    if (byRepo.size === 0) return;

    const sortedRepos = [...byRepo.keys()].sort(
      (a, b) => eligibleRank.get(a)! - eligibleRank.get(b)!
    );
    const pendingAmbientRepos = new Set<string>();
    for (const [repo, batch] of this.backgroundBatches) {
      if (!batch.started && batch.entries.some((entry) => !entry.canceled)) {
        pendingAmbientRepos.add(repo);
      }
    }
    let remainingBudget = Math.max(
      0,
      Math.floor(this.availableAmbientTokens(now)) - pendingAmbientRepos.size
    );

    for (const repository of sortedRepos) {
      const alreadyQueued = pendingAmbientRepos.has(repository);
      if (!alreadyQueued) {
        if (remainingBudget <= 0) continue;
        remainingBudget -= 1;
      }
      for (const item of byRepo.get(repository)!) {
        this.visible.set(
          item.id,
          this.enqueueRequest(item.id, item.key, repository, reason, true)
        );
      }
    }
  }

  private async run(batch: Batch): Promise<void> {
    batch.started = true;
    const immediate = batch.reason === "selected";
    const valid = (entry: Entry): boolean => {
      if (entry.canceled) return false;
      if (
        this.stopped ||
        this.removalLocks.has(batch.repository) ||
        (!immediate && !this.deps.isFocused())
      ) {
        entry.cancel();
        return false;
      }
      const current = this.describe(entry.id);
      if (
        current === null ||
        current.key !== entry.key ||
        current.repository !== batch.repository
      ) {
        entry.cancel();
        return false;
      }
      return true;
    };
    let entries = batch.entries.filter(valid);
    if (entries.length === 0) {
      this.forget(batch);
      return;
    }
    // A direct batch and a background batch must not advertise the same repo
    // concurrently. Recheck freshness, branch and cancellation after waiting.
    while (this.running.has(batch.repository)) {
      await this.running.get(batch.repository);
    }
    entries = entries.filter(valid);
    let release!: () => void;
    const running = new Promise<void>((resolve) => { release = resolve; });
    try {
      if (entries.length === 0) return;
      const now = this.now();
      if (!immediate) {
        if (
          this.deps.isExternalSyncActive?.(batch.repository) === true ||
          this.isAmbientPaused(batch.repository, now) ||
          !this.isAmbientEligible(batch.repository) ||
          !this.isAmbientDue(batch.repository, now) ||
          !this.tryConsumeAmbientToken(now)
        ) {
          for (const entry of entries) {
            entry.resolve(this.cachedOrSuperseded(entry.key, batch.repository));
          }
          return;
        }
      } else {
        // Direct check: if every entry became fresh while waiting in queue,
        // answer without touching the network.
        const freshAnswers = entries.map((entry) =>
          this.freshSelectedAnswer(entry.key, batch.repository, now)
        );
        if (freshAnswers.every((answer) => answer !== null)) {
          for (let i = 0; i < entries.length; i += 1) {
            entries[i]!.resolve(freshAnswers[i]!);
          }
          return;
        }
        this.drainTokenForDirect(now);
      }

      this.running.set(batch.repository, running);
      const generation = this.generations.get(batch.repository) ?? 0;
      const startedInteractionSeq = this.repoState.get(batch.repository)?.interactionSeq ?? 0;
      for (const entry of entries) entry.started = true;
      let rawAnswers: Map<string, RemoteCheckAnswer>;
      try {
        const request = { reason: batch.reason, userAction: batch.reason !== "periodic" };
        rawAnswers = await withResourceSource("remote-check", () =>
          withSyncTrigger(`tip-check:${request.reason}`, () =>
            this.deps.check(entries.map((entry) => entry.id), request))
        );
      } catch {
        rawAnswers = new Map(entries.map((entry) => [entry.id, ok({ status: "unavailable" })]));
      }
      const finishedAt = this.now();
      let learned = false;
      let anyChanged = false;
      let allPaused = entries.length > 0;
      const sameGeneration = !this.stopped && (this.generations.get(batch.repository) ?? 0) === generation;
      for (const entry of entries) {
        const { paused, answer: rawAnswer, changed } = unwrapCheckAnswer(rawAnswers.get(entry.id));
        if (!paused) allPaused = false;
        if (
          sameGeneration &&
          !paused &&
          (!rawAnswer.ok || rawAnswer.value.status !== "superseded")
        ) {
          learned = true;
          if (changed) anyChanged = true;
        }
        const currentInfo = sameGeneration ? this.describe(entry.id) : null;
        const current =
          currentInfo !== null &&
          currentInfo.key === entry.key &&
          currentInfo.repository === batch.repository;
        entry.paused = current && paused;
        const answer: Answer = current && !paused ? rawAnswer : ok({ status: "superseded" });
        if (answer.ok && answer.value.status !== "superseded") {
          let repoAnswers = this.answersByRepo.get(batch.repository);
          if (repoAnswers === undefined) {
            repoAnswers = new Map();
            this.answersByRepo.set(batch.repository, repoAnswers);
          }
          repoAnswers.set(entry.key, { at: finishedAt, answer });
          learned = true;
        }
        entry.resolve(answer);
      }
      if (!immediate && allPaused) {
        // CPU pause skipped the remote check before touching SSH; refund the
        // ambient token and back off briefly so paused repos cannot starve
        // healthy siblings.
        this.refundAmbientToken(finishedAt);
        if (!this.stopped && !this.removalLocks.has(batch.repository)) {
          const state = this.repoState.get(batch.repository);
          if (state !== undefined) {
            state.pausedUntil = finishedAt + REMOTE_SELECTED_FRESH_MS;
          }
        }
      } else if (learned && !this.stopped && !this.removalLocks.has(batch.repository)) {
        const state = this.ensureRepoState(batch.repository);
        state.lastCheckedAt = finishedAt;
        state.pausedUntil = -Infinity;
        const userInteractedMidFlight = state.interactionSeq > startedInteractionSeq;
        if (immediate || anyChanged || userInteractedMidFlight) {
          state.unchangedStreak = 0;
        } else {
          state.unchangedStreak = Math.min(
            REMOTE_CHECK_BACKOFF_STEPS_MS.length,
            state.unchangedStreak + 1
          );
        }
      }
    } finally {
      if (this.running.get(batch.repository) === running) {
        this.running.delete(batch.repository);
      }
      release();
      this.forget(batch);
    }
  }

  private forget(batch: Batch): void {
    const immediate = batch.reason === "selected";
    const owners = immediate ? this.direct : this.background;
    const byRepo = immediate ? this.directByRepo : this.backgroundByRepo;
    const batches = immediate ? this.directBatches : this.backgroundBatches;
    for (const entry of batch.entries) {
      if (owners.get(entry.key) === entry) owners.delete(entry.key);
      this.untrackEntry(byRepo, entry);
    }
    if (batches.get(batch.repository) === batch) batches.delete(batch.repository);
  }
}
