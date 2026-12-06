import {
  forgeAllHostsOff,
  forgeSaasHost,
  ok,
  searchableForgeInstances,
  type CloneRepository,
  type ForgeOwner,
  type ForkDialogPrepared,
  type Req,
  type Result
} from "@pwrgit/shared";
import { splitNameWithOwner, type ForgeRepoProvider } from "../forge/repo-provider";
import type { CloneService } from "./clone-service";
import type { ForkService } from "./fork-service";

type Prepare = Req<"repo:forkDialogPrepare">;

/** The initial frame chooses its account from the picker and its upstream
 * from the first preflight choice. Reads of the source can start while the
 * accounts are still on their way. */
export type ForkDialogDefaults = { targetOwner: Promise<string | null> };

/** Keep the promise while a read is running. TTL starts when it settles. */
class RecentReads<T> {
  private readonly entries = new Map<string, { promise: Promise<T>; expires: number }>();
  private nextSweep = 0;

  constructor(private readonly ttl: number) {}

  get(
    key: string,
    load: () => Promise<T>,
    failureTtl?: (cause: unknown) => number
  ): Promise<T> {
    const now = Date.now();
    if (this.nextSweep <= now) {
      for (const [key, entry] of this.entries) {
        if (entry.expires <= now) this.entries.delete(key);
      }
      this.nextSweep = now + this.ttl;
    }
    const cached = this.entries.get(key);
    if (cached && cached.expires > now) return cached.promise;
    const entry = { expires: Infinity, promise: load() };
    this.entries.set(key, entry);
    void entry.promise.then(
      () => { entry.expires = Date.now() + this.ttl; },
      cause => { entry.expires = Date.now() + (failureTtl?.(cause) ?? 0); }
    );
    return entry.promise;
  }
}

/** One generation of read-only answers. Retiring the entire generation means
 * a late reply can only populate a cache that no new caller can reach. */
export class ForkDialogReads {
  private readonly accounts = new RecentReads<ForgeOwner[]>(5 * 60_000);
  private readonly repositories = new RecentReads<CloneRepository>(45_000);
  private readonly prepared = new RecentReads<Result<ForkDialogPrepared>>(3_000);

  owners(provider: ForgeRepoProvider) {
    const key = JSON.stringify([provider.host, provider.hostname]);
    return this.accounts.get(key, () => provider.owners());
  }

  view(provider: ForgeRepoProvider, slug: string) {
    const key = JSON.stringify([provider.host, provider.hostname, slug.toLowerCase()]);
    return this.repositories.get(
      key,
      () => provider.viewRepo(slug),
      cause => provider.isNotFoundError(cause) ? 3_000 : 0
    );
  }

  prepare(input: Prepare, clones: CloneService, forks: ForkService) {
    const source = input.source;
    const key = JSON.stringify([
      input.profileId, input.repoId, source?.host, source?.hostname, source?.nameWithOwner
    ]);
    return this.prepared.get(key, () => prepareForkDialog(input, clones, forks));
  }
}

/** The renderer's forkTargets/defaultForkTarget rules, applied to the same seed. */
async function dialogAccounts(
  input: Prepare,
  catalog: ReturnType<CloneService["catalog"]>,
  forks: ForkService
) {
  const instance = input.source;
  let host = instance?.host;
  let hostname = instance?.hostname;
  if (instance === undefined) {
    const result = await catalog;
    const statuses = result.ok ? result.value.forges : [];
    const first = statuses.find(status => status.installed && status.loggedIn && !forgeAllHostsOff(status));
    host = first?.kind;
    if (first) {
      hostname = searchableForgeInstances([first])[0]?.hostname ?? forgeSaasHost(first.kind);
    }
  }
  const result = host && host !== "other" ? await forks.targets(host, hostname) : ok([]);
  const owners = result.ok ? result.value : [];
  const sourceOwner = instance && splitNameWithOwner(instance.nameWithOwner)?.owner.toLowerCase();
  const targets = owners.filter(owner =>
    owner.host === host && owner.login.toLowerCase() !== sourceOwner
  );
  const selected = targets.find(owner => owner.kind === "user") ?? targets[0];
  return { owners, targetOwner: selected?.login ?? null };
}

async function dialogPreflight(input: Prepare, forks: ForkService, defaults: ForkDialogDefaults) {
  let checkoutPreflight = null;
  let preflight = null;
  let preflightError = null;
  try {
    if (input.repoId !== undefined) {
      const result = await forks.checkoutPreflight(
        { profileId: input.profileId, repoId: input.repoId }, defaults
      );
      if (result.ok) {
        checkoutPreflight = result.value;
        preflight = checkoutPreflight.fork;
      } else preflightError = result.error.message;
    } else if (input.source !== undefined) {
      const { nameWithOwner, ...instance } = input.source;
      const result = await forks.preflight(
        { profileId: input.profileId, ...instance, source: nameWithOwner }, defaults
      );
      if (result.ok) preflight = result.value;
      else preflightError = result.error.message;
    }
  } catch (cause) {
    preflightError = cause instanceof Error ? cause.message : String(cause);
  }
  return { preflight, checkoutPreflight, preflightError };
}

async function prepareForkDialog(
  input: Prepare,
  clones: CloneService,
  forks: ForkService
): Promise<Result<ForkDialogPrepared>> {
  const catalog = clones.catalog(input.profileId);
  const accounts = dialogAccounts(input, catalog, forks).catch(() => ({ owners: [], targetOwner: null }));
  const defaults = { targetOwner: accounts.then(selection => selection.targetOwner) };
  const [result, selection, preflight] = await Promise.all([
    catalog, accounts, dialogPreflight(input, forks, defaults)
  ]);
  if (!result.ok) return result;
  return ok({ catalog: result.value, ...selection, ...preflight });
}
