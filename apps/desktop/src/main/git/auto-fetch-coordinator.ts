import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BulkSyncRemoteResult } from "@pwrgit/shared";

/** Minimum quiet period between automatic fetches of the same physical Git
 *  repository. Safely under the shortest 1-minute auto-sync interval so a
 *  1-minute cadence still runs every minute, while eliminating duplicate bursts
 *  from staggered windows, overlapping profiles, reloads, or manual-then-auto
 *  ticks. Explicit manual Fetch/Pull always bypasses this cooldown. */
export const AUTO_FETCH_COOLDOWN_MS = 45_000;

/** How long a targeted branch confirmed absent by `ls-remote` is omitted from
 *  optimistic targeted fetches unless its local tracking ref reappears, the
 *  remote URL changes, or a manual full Fetch clears the cache. */
export const KNOWN_ABSENT_REF_TTL_MS = 60 * 60_000;

export type CoalescedFetchOutcome = {
  succeeded: boolean;
  cancelled: boolean;
  remotes: BulkSyncRemoteResult[];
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
          value: { succeeded: false, cancelled: false, remotes: [] } as unknown as T
        });
      }
    );
  });
}

type AbsentEntry = { at: number; fetchUrl: string };

/**
 * Process-wide coordinator for automatic repository fetches, keyed by
 * canonical `git-common-dir`:
 *
 * 1. Serializes fetches across distinct `repoId`s that share a physical
 *    `.git` directory (linked worktrees, symlinks, multiple profiles).
 * 2. Coalesces concurrent automatic fetches onto an already in-flight fetch.
 * 3. Suppresses duplicate automatic fetches within `AUTO_FETCH_COOLDOWN_MS`
 *    after any successful fetch (automatic or manual), while never blocking
 *    explicit user-initiated Fetch/Pull.
 * 4. Remembers confirmed-absent targeted refs across scheduled cycles so a
 *    missing branch never triggers repeated `fetch -> exit 128 -> ls-remote`
 *    double-SSH cascades.
 */
export class AutoFetchCoordinator {
  private readonly cooldownMs: number;
  private readonly absentTtlMs: number;
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly inFlight = new Map<string, Promise<CoalescedFetchOutcome>>();
  private readonly lastFetched = new Map<string, { at: number; remoteNames: string[] }>();
  /** Keyed by `${canonicalKey}\0${remoteName}` -> Map<sourceRef, AbsentEntry>. */
  private readonly knownAbsent = new Map<string, Map<string, AbsentEntry>>();

  constructor(options?: {
    cooldownMs?: number;
    absentTtlMs?: number;
    now?: () => number;
  }) {
    this.cooldownMs = options?.cooldownMs ?? AUTO_FETCH_COOLDOWN_MS;
    this.absentTtlMs = options?.absentTtlMs ?? KNOWN_ABSENT_REF_TTL_MS;
    this.now = options?.now ?? Date.now;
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
   *  onto an in-flight fetch, or suppress an automatic caller within the recent
   *  fetch cooldown. Explicit manual fetches (`automatic: false`) never skip
   *  due to cooldown or coalesce onto an automatic fetch, and still register as
   *  leader once their turn starts so concurrent automatic callers coalesce
   *  onto them. */
  async acquireFetch(
    canonicalKey: string,
    options: { automatic: boolean; signal?: AbortSignal }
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
          outcome: { succeeded: false, cancelled: true, remotes: [] }
        };
      }
      const active = this.inFlight.get(canonicalKey);
      if (active !== undefined) {
        const awaited = await awaitWithSignal(active, options.signal);
        if (awaited.aborted) {
          return {
            kind: "coalesced",
            outcome: { succeeded: false, cancelled: true, remotes: [] }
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
      if (options.automatic) {
        const recent = this.lastFetched.get(canonicalKey);
        if (recent !== undefined) {
          const elapsed = this.now() - recent.at;
          if (elapsed >= 0 && elapsed < this.cooldownMs) {
            return { kind: "cooldown", remoteNames: [...recent.remoteNames] };
          }
          this.lastFetched.delete(canonicalKey);
        }
      }
      return startLeader();
    }
  }

  recordCompleted(
    canonicalKey: string,
    remoteNames: readonly string[],
    options?: { clearKnownAbsent?: boolean }
  ): void {
    this.lastFetched.set(canonicalKey, {
      at: this.now(),
      remoteNames: [...remoteNames]
    });
    if (options?.clearKnownAbsent) {
      this.clearKnownAbsentByKey(canonicalKey);
    }
  }

  recordManualFetch(
    repoPath: string,
    options?: { remoteNames?: readonly string[]; clearKnownAbsent?: boolean }
  ): void {
    const key = resolveCanonicalRepoKey(repoPath);
    const existing = this.lastFetched.get(key);
    this.recordCompleted(key, options?.remoteNames ?? existing?.remoteNames ?? [], {
      ...(options?.clearKnownAbsent ? { clearKnownAbsent: true } : {})
    });
  }

  clearCooldown(repoPath: string): void {
    const key = resolveCanonicalRepoKey(repoPath);
    this.lastFetched.delete(key);
  }

  clearKnownAbsent(repoPath: string): void {
    const key = resolveCanonicalRepoKey(repoPath);
    this.clearKnownAbsentByKey(key);
  }

  clearKnownAbsentByKey(canonicalKey: string): void {
    const prefix = `${canonicalKey}\0`;
    for (const key of this.knownAbsent.keys()) {
      if (key.startsWith(prefix)) this.knownAbsent.delete(key);
    }
  }

  knownAbsentFor(
    canonicalKey: string,
    remotes: ReadonlyArray<{ name: string; fetchUrl?: string }>
  ): Map<string, Set<string>> {
    const now = this.now();
    const result = new Map<string, Set<string>>();
    for (const remote of remotes) {
      const mapKey = `${canonicalKey}\0${remote.name}`;
      const entries = this.knownAbsent.get(mapKey);
      if (entries === undefined) continue;
      const valid = new Set<string>();
      for (const [source, entry] of entries) {
        const elapsed = now - entry.at;
        const urlMatches =
          remote.fetchUrl !== undefined &&
          remote.fetchUrl !== "" &&
          entry.fetchUrl === remote.fetchUrl;
        if (elapsed >= 0 && elapsed < this.absentTtlMs && urlMatches) {
          valid.add(source);
        } else {
          entries.delete(source);
        }
      }
      if (entries.size === 0) this.knownAbsent.delete(mapKey);
      if (valid.size > 0) result.set(remote.name, valid);
    }
    return result;
  }

  recordAbsent(
    canonicalKey: string,
    remoteName: string,
    fetchUrl: string | undefined,
    sources: readonly string[]
  ): void {
    if (fetchUrl === undefined || fetchUrl === "" || sources.length === 0) return;
    const mapKey = `${canonicalKey}\0${remoteName}`;
    let entries = this.knownAbsent.get(mapKey);
    if (entries === undefined) {
      entries = new Map();
      this.knownAbsent.set(mapKey, entries);
    }
    const at = this.now();
    for (const source of sources) {
      entries.set(source, { at, fetchUrl });
    }
  }
}
