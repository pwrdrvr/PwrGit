import { canonicalForgeHostname, type CloneRepository, type ForgeRepoRef } from "@pwrgit/shared";
import type { ForgeRepoProvider } from "../forge/repo-provider";

/** How long an answer about one repository's forks is reused. Retyping a
 *  query re-asks only about rows not seen this recently. */
export const VIEWER_FORKS_TTL_MS = 5 * 60_000;
/** How long a search waits for the answer before returning its rows without
 *  it. The request keeps running and fills the cache for the next search. */
export const VIEWER_FORKS_BUDGET_MS = 2_000;
/** Repositories remembered at most, oldest dropped first. */
export const VIEWER_FORKS_CACHE_LIMIT = 1_000;

type Entry = { at: number; forks: ForgeRepoRef[] };

function cacheKey(hostname: string, nameWithOwner: string): string {
  return `${canonicalForgeHostname(hostname) ?? hostname.toLowerCase()}|${nameWithOwner.toLowerCase()}`;
}

/**
 * Where the signed-in account has already forked each search row.
 *
 * One forge request per search answer, for the rows not already known; a
 * row asked about by a request still in flight waits for that request
 * instead of asking again. A failure or a slow answer leaves rows without
 * `viewerForks` ("not asked"): it never fails the search, and it is never
 * remembered as "no fork".
 */
export class ViewerForkReads {
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Map<string, ForgeRepoRef[]> | null>>();
  private generation = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly budgetMs: number = VIEWER_FORKS_BUDGET_MS,
    private readonly ttlMs: number = VIEWER_FORKS_TTL_MS,
    private readonly limit: number = VIEWER_FORKS_CACHE_LIMIT
  ) {}

  /** Forget every answer: a fork was just made, or the sign-in changed. */
  invalidate(): void {
    this.cache.clear();
    this.inflight.clear();
    this.generation += 1;
  }

  async annotate(
    provider: ForgeRepoProvider,
    rows: readonly CloneRepository[]
  ): Promise<CloneRepository[]> {
    const lookup = provider.viewerForks?.bind(provider);
    const eligible = rows.filter((row) => row.localPath === undefined && row.host === provider.host);
    if (lookup === undefined || eligible.length === 0) return [...rows];

    const waits: Promise<unknown>[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const row of eligible) {
      const key = cacheKey(row.hostname, row.nameWithOwner);
      if (seen.has(key) || this.fresh(key) !== null) continue;
      seen.add(key);
      const pending = this.inflight.get(key);
      if (pending !== undefined) waits.push(pending);
      else missing.push(row.nameWithOwner);
    }
    if (missing.length > 0) waits.push(this.ask(lookup, provider.hostname, missing));
    if (waits.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.budgetMs);
      });
      await Promise.race([Promise.allSettled(waits), budget]);
      if (timer !== undefined) clearTimeout(timer);
    }
    return rows.map((row) => {
      if (row.localPath !== undefined || row.host !== provider.host) return row;
      const known = this.fresh(cacheKey(row.hostname, row.nameWithOwner));
      return known === null ? row : { ...row, viewerForks: known.map((fork) => ({ ...fork })) };
    });
  }

  private fresh(key: string): ForgeRepoRef[] | null {
    const entry = this.cache.get(key);
    if (entry === undefined) return null;
    if (this.now() - entry.at > this.ttlMs) {
      this.cache.delete(key);
      return null;
    }
    return entry.forks;
  }

  private ask(
    lookup: NonNullable<ForgeRepoProvider["viewerForks"]>,
    hostname: string,
    slugs: string[]
  ): Promise<Map<string, ForgeRepoRef[]> | null> {
    const generation = this.generation;
    const keys = slugs.map((slug) => cacheKey(hostname, slug));
    const request = lookup(slugs)
      .then((answers) => {
        if (generation !== this.generation) return answers;
        for (const [slug, forks] of answers) {
          const key = cacheKey(hostname, slug);
          this.cache.delete(key);
          this.cache.set(key, { at: this.now(), forks });
        }
        this.trim();
        return answers;
      })
      .catch(() => null)
      .finally(() => {
        for (const key of keys) {
          if (this.inflight.get(key) === request) this.inflight.delete(key);
        }
      });
    for (const key of keys) this.inflight.set(key, request);
    return request;
  }

  private trim(): void {
    while (this.cache.size > this.limit) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) return;
      this.cache.delete(oldest);
    }
  }
}
