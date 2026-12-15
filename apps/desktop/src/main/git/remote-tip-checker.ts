import { IterableQueueMapperSimple } from "@shutterstock/p-map-iterable";
import { ok, type Result, type Res } from "@pwrgit/shared";
import { VISIBLE_REPORT_CAP } from "./visible-refresh";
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
};
type Dependencies = {
  isFocused: () => boolean;
  now?: () => number;
  keyFor?: (id: string) => string;
  repositoryFor?: (id: string) => string | null;
  /** Normalize a repository id passed to lifecycle/freshness hooks into the
   *  same canonical repository key returned by `repositoryFor`. */
  resolveRepository?: (repository: string) => string;
  /** True while another sync (e.g. AutoFetchCoordinator bulk fetch) is actively
   *  fetching this canonical repository. */
  isExternalSyncActive?: (repository: string) => boolean;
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
  private readonly backgroundBatches = new Map<string, Batch>();
  private readonly directBatches = new Map<string, Batch>();
  private readonly repoState = new Map<string, RepoState>();
  private readonly answers = new Map<string, { at: number; repository: string; answer: Answer }>();
  private readonly syncedKeys = new Map<string, { at: number; repository: string }>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly removalLocks = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private readonly backgroundQueue: IterableQueueMapperSimple<Batch>;
  private readonly directQueue: IterableQueueMapperSimple<Batch>;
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
        interactionSeq: 0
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

  /** Direct checks bypass an empty bucket but still spend an available token
   *  (clamped at 0) so ambient checks do not immediately burst on top of them. */
  private drainTokenForDirect(now: number): void {
    this.refillBucket(now);
    if (this.ambientTokens > 0) this.ambientTokens -= 1;
  }

  private eligibleAmbientRepos(): string[] {
    const interacted: Array<{ repository: string; at: number; seq: number }> = [];
    for (const [repository, state] of this.repoState) {
      if (state.lastInteractedAt === -Infinity) continue;
      if (this.removalLocks.has(repository)) continue;
      interacted.push({ repository, at: state.lastInteractedAt, seq: state.interactionSeq });
    }
    interacted.sort((a, b) => (b.at !== a.at ? b.at - a.at : b.seq - a.seq));
    return interacted.slice(0, REMOTE_AMBIENT_REPO_CAP).map((entry) => entry.repository);
  }

  private isAmbientEligible(repository: string): boolean {
    const state = this.repoState.get(repository);
    if (state === undefined || state.lastInteractedAt === -Infinity) return false;
    return this.eligibleAmbientRepos().includes(repository);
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

  private freshSelectedAnswer(key: string, repository: string, now: number): Answer | null {
    const cached = this.answers.get(key);
    if (
      cached !== undefined &&
      cached.repository === repository &&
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
    const synced = this.syncedKeys.get(key);
    if (
      synced !== undefined &&
      synced.repository === repository &&
      now - synced.at < REMOTE_SELECTED_FRESH_MS
    ) {
      return ok({ status: "checked" });
    }
    return null;
  }

  private cachedOrSuperseded(key: string, repository: string): Answer {
    const cached = this.answers.get(key);
    if (cached !== undefined && cached.repository === repository) {
      return cached.answer;
    }
    return ok({ status: "superseded" });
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
  }

  /** Cancel any unstarted ambient check queued for this repository because an
   *  external sync (e.g. bulk sync) is starting. Does not promote MRU or reset
   *  backoff. */
  noteSyncStarted(repository: string): void {
    const canonical = this.normalizeRepo(repository);
    for (const entry of [...this.background.values()]) {
      if (entry.repository === canonical) entry.cancel();
    }
  }

  request(id: string, reason: RemoteCheckReason): RemoteCheckHandle {
    const key = this.key(id);
    const repository = this.repository(id);
    const now = this.now();

    if (repository === null || this.stopped || this.removalLocks.has(repository)) {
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
      if (!immediate || this.direct.has(key)) return existing;
      if (existing.started) {
        return {
          result: existing.result.then((answer) =>
            existing.paused && this.key(id) === key && this.repository(id) === repository
              ? this.request(id, reason).result
              : answer
          ),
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
        !this.isAmbientEligible(repository) ||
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
        if (entry.started) return;
        entry.canceled = true;
        if (owners.get(key) === entry) owners.delete(key);
        resolve(ok({ status: "superseded" }));
      }
    };
    owners.set(key, entry);
    const batches = immediate ? this.directBatches : this.backgroundBatches;
    let batch = batches.get(repository);
    if (batch === undefined || batch.started) {
      batch = { repository, reason, entries: [entry], started: false };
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
    }
    for (const [key, cached] of this.answers) {
      if (cached.repository === canonical) this.answers.delete(key);
    }
    for (const [key, synced] of this.syncedKeys) {
      if (synced.repository === canonical) this.syncedKeys.delete(key);
    }
    for (const entry of [...this.background.values(), ...this.direct.values()]) {
      if (entry.repository === canonical) entry.cancel();
    }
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
        const existing = this.repoState.get(canonical);
        const syncedAt =
          existing !== undefined &&
          Number.isFinite(existing.lastCheckedAt) &&
          now - existing.lastCheckedAt >= 0 &&
          now - existing.lastCheckedAt < REMOTE_SELECTED_FRESH_MS
            ? existing.lastCheckedAt
            : now;
        for (const worktreeKey of options.worktreeKeys) {
          this.syncedKeys.set(worktreeKey, { at: syncedAt, repository: canonical });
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
    if (full) {
      state.fullSyncedAt = now;
    }
    if (userAction) {
      state.lastInteractedAt = now;
      state.interactionSeq = ++this.interactionSeq;
      state.unchangedStreak = 0;
    } else if (changed) {
      state.unchangedStreak = 0;
    } else {
      state.unchangedStreak = Math.min(
        REMOTE_CHECK_BACKOFF_STEPS_MS.length,
        state.unchangedStreak + 1
      );
    }
    for (const [key, cached] of this.answers) {
      if (cached.repository === canonical) this.answers.delete(key);
    }
    if (options.worktreeKeys !== undefined) {
      for (const worktreeKey of options.worktreeKeys) {
        this.syncedKeys.set(worktreeKey, { at: now, repository: canonical });
      }
    }
    for (const entry of [...this.background.values()]) {
      if (entry.repository === canonical) entry.cancel();
    }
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
    };
    this.removalLocks.set(canonical, (this.removalLocks.get(canonical) ?? 0) + 1);
    try {
      this.invalidateRepository(canonical);
      this.repoState.delete(canonical);
      this.deps.onLockForRemoval?.(canonical);
      while (this.running.has(canonical)) {
        await this.running.get(canonical);
      }
      this.repoState.delete(canonical);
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
    this.answers.clear();
    this.syncedKeys.clear();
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
    const now = this.now();
    const eligibleOrder = this.eligibleAmbientRepos();
    if (eligibleOrder.length === 0) return;

    const eligibleRank = new Map<string, number>();
    for (let i = 0; i < eligibleOrder.length; i += 1) {
      eligibleRank.set(eligibleOrder[i]!, i);
    }

    const byRepo = new Map<string, string[]>();
    for (const id of ids) {
      const repository = this.repository(id);
      if (repository === null) continue;
      if (!eligibleRank.has(repository)) continue;
      if (this.removalLocks.has(repository)) continue;
      if (this.running.has(repository) || this.hasActiveDirectBatch(repository)) continue;
      if (this.deps.isExternalSyncActive?.(repository) === true) continue;
      if (!this.isAmbientDue(repository, now)) continue;
      const list = byRepo.get(repository) ?? [];
      list.push(id);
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
        if (remainingBudget <= 0) break;
        remainingBudget -= 1;
      }
      for (const id of byRepo.get(repository)!) {
        this.visible.set(id, this.request(id, reason));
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
        this.key(entry.id) !== entry.key ||
        this.repository(entry.id) !== batch.repository ||
        (!immediate && !this.deps.isFocused())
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
          this.deps.check(entries.map((entry) => entry.id), request)
        );
      } catch {
        rawAnswers = new Map(entries.map((entry) => [entry.id, ok({ status: "unavailable" })]));
      }
      const finishedAt = this.now();
      let learned = false;
      let anyChanged = false;
      for (const entry of entries) {
        const { paused, answer: rawAnswer, changed } = unwrapCheckAnswer(rawAnswers.get(entry.id));
        const sameGeneration = !this.stopped && (this.generations.get(batch.repository) ?? 0) === generation;
        if (
          sameGeneration &&
          !paused &&
          (!rawAnswer.ok || rawAnswer.value.status !== "superseded")
        ) {
          learned = true;
          if (changed) anyChanged = true;
        }
        const current =
          sameGeneration &&
          this.key(entry.id) === entry.key &&
          this.repository(entry.id) === batch.repository;
        entry.paused = current && paused;
        const answer: Answer = current && !paused ? rawAnswer : ok({ status: "superseded" });
        if (answer.ok && answer.value.status !== "superseded") {
          this.answers.set(entry.key, { at: finishedAt, repository: batch.repository, answer });
          learned = true;
        }
        entry.resolve(answer);
      }
      if (learned && !this.stopped && !this.removalLocks.has(batch.repository)) {
        const state = this.ensureRepoState(batch.repository);
        state.lastCheckedAt = finishedAt;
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
    const batches = immediate ? this.directBatches : this.backgroundBatches;
    for (const entry of batch.entries) {
      if (owners.get(entry.key) === entry) owners.delete(entry.key);
    }
    if (batches.get(batch.repository) === batch) batches.delete(batch.repository);
  }
}
