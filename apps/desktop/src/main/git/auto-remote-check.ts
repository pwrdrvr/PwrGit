import {
  err,
  ok,
  type ForgeHostMap,
  type PwrGitError,
  type RemoteEndpoint,
  type Result
} from "@pwrgit/shared";
import { checkoutCommonGitDir } from "@pwrgit/mcp-server/nested-worktrees";
import {
  canConfigVaryAcrossWorktrees,
  readScopedConfigurationResult,
  type ScopedConfiguration
} from "./checkout-config-variance";
import { sanitizeGitLogDetail, type GitExec } from "./dugite";
import {
  addForkParentRemote,
  planUpstreamRemote,
  readCheckoutRemotes
} from "./fork-remotes";
import {
  fetchRefspec,
  fetchRefspecs,
  forkSourceRemote,
  listRemoteEndpoints,
  type ForkParentHint
} from "./git-service";

type Target = { remote: string; remoteRef: string; localRef: string; optional?: boolean };

/** Make a known fork parent visible to the ordinary fork sync path. */
export async function ensureForkParentRemote(
  git: GitExec,
  cwd: string,
  parent: ForkParentHint,
  fork: { hostname: string; nameWithOwner: string },
  hosts: ForgeHostMap = {}
): Promise<Result<void>> {
  const remotes = await readCheckoutRemotes(git, cwd);
  if (!remotes.ok) return remotes;
  const plan = planUpstreamRemote(remotes.value, parent, hosts);
  if (plan.existing) return ok(undefined);
  const added = await addForkParentRemote(
    git, cwd, parent, { name: plan.name }, fork, hosts
  );
  return added.ok ? ok(undefined) : err(added.error);
}

type CheckedWorktree = { id: string; path: string; branch: string };
type TipAnswer = Result<"checked" | "untracked" | "unavailable">;

type SharedTrackingBatch = {
  seedCwd: string;
  matchingIds: Set<string>;
  endpoints: RemoteEndpoint[];
  upstreamsByRef: Map<string, string | null>;
  config: ScopedConfiguration;
};

type SharedTrackingBatchResult =
  | { kind: "shared"; batch: SharedTrackingBatch }
  | { kind: "fallback" }
  | { kind: "abort"; error: PwrGitError };

function isBatchStopError(error: PwrGitError): boolean {
  return error.code === "git_launch_circuit_open" || error.code === "aborted";
}

const OID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const GIT_DISCOVERY_ENV_OVERRIDES = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"] as const;

function hasGitDiscoveryEnvOverride(): boolean {
  return GIT_DISCOVERY_ENV_OVERRIDES.some((key) => process.env[key] !== undefined);
}

/**
 * Read exact local ref OIDs for a set of refs in a single `for-each-ref --stdin`
 * process. Returns `ok(null)` on non-zero exit so callers can fall back per ref.
 */
async function readLocalRefOids(
  git: GitExec,
  cwd: string,
  refs: readonly string[]
): Promise<Result<Map<string, string> | null>> {
  const unique = [...new Set(refs)];
  if (unique.length === 0) return ok(new Map());
  const wanted = new Set(unique);
  const raw = await git(
    ["for-each-ref", "--stdin", "--format=%(refname)%00%(objectname)"],
    cwd,
    { input: `${unique.join("\n")}\n` }
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) return ok(null);
  const oids = new Map<string, string>();
  for (const line of raw.value.stdout.split("\n")) {
    const sep = line.indexOf("\0");
    if (sep <= 0) continue;
    const refName = line.slice(0, sep);
    if (!wanted.has(refName)) continue;
    const oid = line.slice(sep + 1).trim();
    if (oid !== "") oids.set(refName, oid);
  }
  return ok(oids);
}

function parseRemoteFetchConfigs(stdout: string): Map<string, string[]> {
  const byRemote = new Map<string, string[]>();
  const prefix = "remote.";
  const suffix = ".fetch";
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const newline = record.indexOf("\n");
    if (newline <= 0) continue;
    const key = record.slice(0, newline);
    const value = record.slice(newline + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const remote = key.slice(prefix.length, -suffix.length);
    if (remote === "") continue;
    const list = byRemote.get(remote) ?? [];
    list.push(value);
    byRemote.set(remote, list);
  }
  return byRemote;
}

async function readSharedTrackingBatch(
  git: GitExec,
  worktrees: CheckedWorktree[],
  commonDirById: ReadonlyMap<string, string | null>
): Promise<SharedTrackingBatchResult> {
  if (worktrees.length <= 1 || hasGitDiscoveryEnvOverride()) return { kind: "fallback" };
  // Group worktrees by their resolved common git dir so a single missing or
  // deleted worktree does not disable shared batching for the remaining
  // healthy siblings of the same repository.
  const groups = new Map<string, CheckedWorktree[]>();
  for (const worktree of worktrees) {
    const dir = commonDirById.get(worktree.id);
    if (dir === null || dir === undefined) continue;
    const list = groups.get(dir) ?? [];
    list.push(worktree);
    groups.set(dir, list);
  }
  let sharedWorktrees: CheckedWorktree[] | null = null;
  for (const list of groups.values()) {
    if (list.length >= 2 && (sharedWorktrees === null || list.length > sharedWorktrees.length)) {
      sharedWorktrees = list;
    }
  }
  if (sharedWorktrees === null) return { kind: "fallback" };

  const seedCwd = sharedWorktrees[0]!.path;
  const configRes = await readScopedConfigurationResult(git, seedCwd);
  if (!configRes.ok) {
    return isBatchStopError(configRes.error) ? { kind: "abort", error: configRes.error } : { kind: "fallback" };
  }
  if (configRes.value === null) return { kind: "fallback" };
  if (await canConfigVaryAcrossWorktrees(configRes.value, seedCwd)) return { kind: "fallback" };

  const endpoints = await listRemoteEndpoints(git, seedCwd);
  if (!endpoints.ok) {
    return isBatchStopError(endpoints.error) ? { kind: "abort", error: endpoints.error } : { kind: "fallback" };
  }

  const uniqueRefs = [
    ...new Set(
      sharedWorktrees
        .filter((w) => w.branch !== "" && !w.branch.startsWith("detached@"))
        .map((w) => `refs/heads/${w.branch}`)
    )
  ];
  const upstreamsByRef = new Map<string, string | null>();
  if (uniqueRefs.length > 0) {
    // Pass requested branch refs over stdin so large visible fleets never hit
    // Windows' command-line length limit.
    const tracking = await git(
      ["for-each-ref", "--stdin", "--format=%(refname)%00%(upstream)"],
      seedCwd,
      { input: `${uniqueRefs.join("\n")}\n` }
    );
    if (!tracking.ok) {
      return isBatchStopError(tracking.error) ? { kind: "abort", error: tracking.error } : { kind: "fallback" };
    }
    if (tracking.value.exitCode !== 0) return { kind: "fallback" };
    for (const line of tracking.value.stdout.split("\n")) {
      const sep = line.indexOf("\0");
      if (sep <= 0) continue;
      const refName = line.slice(0, sep);
      const upstream = line.slice(sep + 1).trim();
      upstreamsByRef.set(refName, upstream === "" ? null : upstream);
    }
  }
  return {
    kind: "shared",
    batch: {
      seedCwd,
      matchingIds: new Set(sharedWorktrees.map((w) => w.id)),
      endpoints: endpoints.value,
      upstreamsByRef,
      config: configRes.value
    }
  };
}

/** Resolve every requested checkout before networking. One advertisement per
 * remote answers all its requested heads; absence is tested per exact ref. */
export async function checkRemoteTips(
  git: GitExec,
  worktrees: CheckedWorktree[],
  parent: ForkParentHint | null,
  exclusive: <T>(run: () => Promise<T>) => Promise<T>,
  onFetched: () => void
): Promise<Map<string, TipAnswer>> {
  const answers = new Map<string, TipAnswer>();
  const symbolicHeads = new Map<string, Promise<Awaited<ReturnType<GitExec>>>>();
  const byRemote = new Map<string, {
    remote: string; cwd: string;
    targets: Map<string, { target: Target; cwd: string; commonDir: string | null; owners: Map<string, boolean> }>
  }>();
  const abortRemaining = (stop: TipAnswer): Map<string, TipAnswer> => {
    for (const rest of worktrees) {
      const existing = answers.get(rest.id);
      if (existing === undefined || (existing.ok && existing.value === "unavailable")) {
        answers.set(rest.id, stop);
      }
    }
    return answers;
  };
  const commonDirById = new Map<string, string | null>();
  if (worktrees.length > 0 && !hasGitDiscoveryEnvOverride()) {
    const dirs = await Promise.all(worktrees.map((w) => checkoutCommonGitDir(w.path)));
    for (let i = 0; i < worktrees.length; i++) {
      commonDirById.set(worktrees[i]!.id, dirs[i] ?? null);
    }
  }
  const sharedResult = await readSharedTrackingBatch(git, worktrees, commonDirById);
  if (sharedResult.kind === "abort") {
    return abortRemaining(err(sharedResult.error));
  }
  const shared = sharedResult.kind === "shared" ? sharedResult.batch : null;
  for (const worktree of worktrees) {
    let endpoints: RemoteEndpoint[];
    let upstreamRef: string | null;
    let mergeRef: string;
    let fetchMappings: (remote: string) => ReturnType<GitExec>;
    let symbolicScopeCwd: string;

    if (shared !== null && shared.matchingIds.has(worktree.id)) {
      endpoints = shared.endpoints;
      upstreamRef = shared.upstreamsByRef.get(`refs/heads/${worktree.branch}`) ?? null;
      const rawMerge = shared.config.values.get(`branch.${worktree.branch}.merge`)?.at(-1);
      mergeRef = typeof rawMerge === "string" ? rawMerge.trim() : "";
      symbolicScopeCwd = shared.seedCwd;
      fetchMappings = async (remote) => {
        const specs = (shared.config.values.get(`remote.${remote}.fetch`) ?? [])
          .filter((value): value is string => value !== null);
        return ok({
          exitCode: specs.length > 0 ? 0 : 1,
          stdout: specs.length > 0 ? `${specs.join("\n")}\n` : "",
          stderr: ""
        });
      };
    } else {
      // Tracking, conditional includes, and remote URLs are effective checkout
      // configuration, even though these worktrees share the same ref storage.
      const config = await readTrackingConfiguration(git, worktree.path, worktree.branch);
      if (!config.ok) {
        answers.set(worktree.id, config);
        if (isBatchStopError(config.error)) return abortRemaining(config);
        continue;
      }
      ({ endpoints, upstreamRef, mergeRef } = config.value);
      symbolicScopeCwd = worktree.path;
      let fallbackFetchSpecs: Promise<Result<Map<string, string[]> | null>> | null = null;
      fetchMappings = async (remote) => {
        if (endpoints.length <= 1) {
          return git(["config", "--get-all", `remote.${remote}.fetch`], worktree.path);
        }
        if (fallbackFetchSpecs === null) {
          fallbackFetchSpecs = git(
            ["config", "--null", "--get-regexp", "^remote\\..*\\.fetch$"],
            worktree.path
          ).then((raw) => {
            if (!raw.ok) return raw;
            if (raw.value.exitCode === 0) return ok(parseRemoteFetchConfigs(raw.value.stdout));
            if (raw.value.exitCode === 1) return ok(new Map<string, string[]>());
            return ok(null);
          });
        }
        const cached = await fallbackFetchSpecs;
        if (!cached.ok) return cached;
        if (cached.value !== null) {
          const specs = cached.value.get(remote) ?? [];
          return ok({
            exitCode: specs.length > 0 ? 0 : 1,
            stdout: specs.length > 0 ? `${specs.join("\n")}\n` : "",
            stderr: ""
          });
        }
        return git(["config", "--get-all", `remote.${remote}.fetch`], worktree.path);
      };
    }

    const symbolicHead = (ref: string): ReturnType<GitExec> => {
      const key = `${symbolicScopeCwd}\0${ref}`;
      let result = symbolicHeads.get(key);
      if (result === undefined) {
        result = git(["symbolic-ref", "--quiet", ref], symbolicScopeCwd);
        symbolicHeads.set(key, result);
      }
      return result;
    };
    const planned = await remoteTargets(worktree.branch, parent, endpoints, upstreamRef, mergeRef, symbolicHead,
      fetchMappings);
    if (!planned.ok) {
      answers.set(worktree.id, planned);
      if (isBatchStopError(planned.error)) return abortRemaining(planned);
      continue;
    }
    answers.set(worktree.id, ok(planned.value.length === 0 ? "untracked" : "unavailable"));
    const worktreeCommonDir = commonDirById.get(worktree.id) ?? null;
    for (const target of planned.value) {
      const endpoint = endpoints.find((endpoint) => endpoint.name === target.remote)!;
      // A worktree override can give the same remote name a different URL.
      // Only advertisements for the same effective endpoint may be shared.
      const key = `${target.remote}\0${endpoint.fetchUrl}`;
      const group = byRemote.get(key) ?? { remote: target.remote, cwd: worktree.path, targets: new Map() };
      byRemote.set(key, group);
      const refKey = `${target.remoteRef}\0${target.localRef}`;
      const entry = group.targets.get(refKey) ?? {
        target, cwd: worktree.path, commonDir: worktreeCommonDir, owners: new Map<string, boolean>()
      };
      entry.owners.set(worktree.id, target.optional === true);
      group.targets.set(refKey, entry);
    }
  }
  const groups = [...byRemote.values()];
  const required = (group: typeof groups[number]): boolean => [...group.targets.values()]
    .some(({ owners }) => [...owners.values()].some((optional) => !optional));
  // Source/tracked checks run before optional publication counterparts, which
  // can exhaust the shared timeout. Optional failures stay local to that ref.
  groups.sort((a, b) => Number(required(b)) - Number(required(a)));
  const failOwners = (owners: Map<string, boolean>, answer: TipAnswer): void => {
    for (const [id, optional] of owners) if (!optional) answers.set(id, answer);
  };
  for (const { remote, cwd, targets } of groups) {
    const fail = (answer: TipAnswer): void => {
      for (const { owners } of targets.values()) failOwners(owners, answer);
    };
    if (remote.startsWith("-")) {
      fail(err({ kind: "remote", code: "remote_config_failed", message: "The remote name cannot be checked safely." }));
      continue;
    }
    const refs = [...new Set([...targets.values()].map(({ target }) => target.remoteRef))];
    // Keep one advertisement even for a batch whose names would exceed
    // Windows' command-line limit: ask for all heads, then select exact refs.
    const patterns = refs.reduce((length, ref) => length + ref.length + 1, 0) < 8_000 ? refs : [];
    const advertised = await git(["ls-remote", "--heads", remote, ...patterns], cwd);
    if (!advertised.ok) {
      fail(advertised);
      if (isBatchStopError(advertised.error)) return abortRemaining(advertised);
      continue;
    }
    if (advertised.value.exitCode !== 0) {
      fail(err({ kind: "remote", code: "fetch_failed", message: sanitizeGitLogDetail(advertised.value.stderr) || "Remote tip check failed." }));
      continue;
    }
    const heads = new Map(advertised.value.stdout.trim().split("\n").map((line) => {
      const [oid, ref] = line.split("\t");
      return [ref, oid] as const;
    }));
    const targetList = [...targets.values()];
    // Batch local `refs/remotes/*` OID reads per commonDir in one `for-each-ref --stdin`
    // call rather than spawning `git rev-parse` once per target (O(W * R) -> O(R)).
    const localOidsByCommonDir = new Map<string, Map<string, string> | null>();
    const refsByCommonDir = new Map<string, { cwd: string; refs: string[] }>();
    for (const item of targetList) {
      if (item.commonDir === null || !item.target.localRef.startsWith("refs/remotes/")) continue;
      let bucket = refsByCommonDir.get(item.commonDir);
      if (bucket === undefined) {
        bucket = { cwd: item.cwd, refs: [] };
        refsByCommonDir.set(item.commonDir, bucket);
      }
      bucket.refs.push(item.target.localRef);
    }
    for (const [commonDir, { cwd: readCwd, refs: localRefs }] of refsByCommonDir) {
      const batchOids = await readLocalRefOids(git, readCwd, localRefs);
      if (!batchOids.ok) {
        for (const item of targetList) {
          if (item.commonDir === commonDir) failOwners(item.owners, batchOids);
        }
        if (isBatchStopError(batchOids.error)) return abortRemaining(batchOids);
        localOidsByCommonDir.set(commonDir, null);
        continue;
      }
      localOidsByCommonDir.set(commonDir, batchOids.value);
    }

    type PendingSync = {
      target: Target;
      cwd: string;
      commonDir: string | null;
      owners: Map<string, boolean>;
      remoteHead: string;
      deleted: boolean;
    };
    const pendingDeletes: PendingSync[] = [];
    const pendingFetches: PendingSync[] = [];
    const markChecked = (owners: Map<string, boolean>): void => {
      for (const id of owners.keys()) if (answers.get(id)?.ok) answers.set(id, ok("checked"));
    };

    for (const item of targetList) {
      const { target, cwd: targetCwd, commonDir, owners } = item;
      const remoteHead = heads.get(target.remoteRef) ?? "";
      const deleted = !heads.has(target.remoteRef);
      const batchedMap =
        commonDir !== null && target.localRef.startsWith("refs/remotes/")
          ? localOidsByCommonDir.get(commonDir) ?? null
          : null;
      let current: string | null;
      if (batchedMap !== null) {
        current = batchedMap.get(target.localRef) ?? null;
      } else {
        const local = await git(["rev-parse", "--verify", "--quiet", target.localRef], targetCwd);
        if (!local.ok) {
          failOwners(owners, local);
          if (isBatchStopError(local.error)) return abortRemaining(local);
          continue;
        }
        current = local.value.exitCode === 0 ? local.value.stdout.trim() : null;
      }
      if (deleted ? current === null : current === remoteHead) {
        markChecked(owners);
        continue;
      }
      if (deleted) {
        pendingDeletes.push({ target, cwd: targetCwd, commonDir, owners, remoteHead, deleted });
      } else if (!OID_PATTERN.test(remoteHead)) {
        failOwners(owners, err({ kind: "remote", code: "remote_missing", message: "Remote branch was not advertised." }));
      } else {
        pendingFetches.push({ target, cwd: targetCwd, commonDir, owners, remoteHead, deleted });
      }
    }

    const syncOne = async (item: PendingSync): Promise<Map<string, TipAnswer> | null> => {
      const updated = await exclusive(() =>
        syncTrackingRef(git, item.cwd, item.target, item.remoteHead, item.deleted)
      );
      if (!updated.ok) {
        failOwners(item.owners, updated);
        if (isBatchStopError(updated.error)) return abortRemaining(updated);
        return null;
      }
      if (updated.value) onFetched();
      markChecked(item.owners);
      return null;
    };

    // Group moved non-deleted targets by commonDir so M moved branches on the
    // same remote fetch in one `git fetch` under a single repository lock,
    // falling back per target on non-stop errors so one bad ref never poisons siblings.
    const fetchBuckets = new Map<string, PendingSync[]>();
    const ungroupedFetches: PendingSync[] = [];
    for (const item of pendingFetches) {
      if (item.commonDir !== null && item.target.localRef.startsWith("refs/remotes/")) {
        const list = fetchBuckets.get(item.commonDir) ?? [];
        list.push(item);
        fetchBuckets.set(item.commonDir, list);
      } else {
        ungroupedFetches.push(item);
      }
    }
    for (const bucket of fetchBuckets.values()) {
      if (bucket.length < 2) {
        ungroupedFetches.push(...bucket);
        continue;
      }
      const batchCwd = bucket[0]!.cwd;
      const batchResult = await exclusive(async (): Promise<
        | { kind: "ok"; fetched: boolean }
        | { kind: "stop"; error: PwrGitError }
        | { kind: "fallback" }
      > => {
        const reread = await readLocalRefOids(
          git,
          batchCwd,
          bucket.map((item) => item.target.localRef)
        );
        if (!reread.ok) {
          return isBatchStopError(reread.error)
            ? { kind: "stop", error: reread.error }
            : { kind: "fallback" };
        }
        if (reread.value === null) return { kind: "fallback" };
        const stale = bucket.filter(
          (item) => (reread.value!.get(item.target.localRef) ?? null) !== item.remoteHead
        );
        if (stale.length === 0) return { kind: "ok", fetched: false };
        const refspecs = stale.map(
          (item) => `+${item.target.remoteRef}:${item.target.localRef}`
        );
        // Chunk refspecs under Windows' ~8KB argv limit.
        const chunks: string[][] = [];
        let currentChunk: string[] = [];
        let currentLen = 0;
        for (const spec of refspecs) {
          if (currentChunk.length > 0 && currentLen + spec.length + 1 >= 8_000) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentLen = 0;
          }
          currentChunk.push(spec);
          currentLen += spec.length + 1;
        }
        if (currentChunk.length > 0) chunks.push(currentChunk);
        for (const chunk of chunks) {
          const fetched = await fetchRefspecs(git, batchCwd, remote, chunk);
          if (!fetched.ok) {
            return isBatchStopError(fetched.error)
              ? { kind: "stop", error: fetched.error }
              : { kind: "fallback" };
          }
        }
        return { kind: "ok", fetched: true };
      });
      if (batchResult.kind === "ok") {
        if (batchResult.fetched) onFetched();
        for (const item of bucket) markChecked(item.owners);
        continue;
      }
      if (batchResult.kind === "stop") {
        const stopErr = err(batchResult.error);
        for (const item of bucket) failOwners(item.owners, stopErr);
        return abortRemaining(stopErr);
      }
      for (const item of bucket) {
        const stopped = await syncOne(item);
        if (stopped !== null) return stopped;
      }
    }
    for (const item of ungroupedFetches) {
      const stopped = await syncOne(item);
      if (stopped !== null) return stopped;
    }
    for (const item of pendingDeletes) {
      const stopped = await syncOne(item);
      if (stopped !== null) return stopped;
    }
  }
  return answers;
}

/** Git applies config.worktree and conditional includes in this context. */
async function readTrackingConfiguration(git: GitExec, cwd: string, branch: string): Promise<Result<{
  endpoints: RemoteEndpoint[];
  upstreamRef: string | null;
  mergeRef: string;
}>> {
  const endpoints = await listRemoteEndpoints(git, cwd);
  if (!endpoints.ok) return endpoints;
  const head = `refs/heads/${branch}`;
  const tracking = await git([
    "for-each-ref", "--format=%(refname)%00%(upstream)", head
  ], cwd);
  if (!tracking.ok) return tracking;
  if (tracking.value.exitCode !== 0) return err({
    kind: "remote", code: "remote_config_failed", message: "Could not read branch tracking."
  });
  // for-each-ref also includes descendants of this name; select the exact ref.
  const upstreamRef = tracking.value.stdout.split("\n")
    .find((line) => line.startsWith(`${head}\0`))?.slice(head.length + 1).trim() || null;
  const config = await git(["config", "--get", `branch.${branch}.merge`], cwd);
  if (!config.ok) return config;
  if (config.value.exitCode !== 0 && config.value.exitCode !== 1) return err({
    kind: "remote", code: "remote_config_failed", message: "Could not read branch merge refs."
  });
  return ok({ endpoints: endpoints.value, upstreamRef, mergeRef: config.value.stdout.trim() });
}

async function remoteTargets(
  branch: string, parent: ForkParentHint | null, endpoints: RemoteEndpoint[],
  upstreamRef: string | null, remoteRef: string,
  symbolicHead: (ref: string) => ReturnType<GitExec>,
  fetchMappings: (remote: string) => ReturnType<GitExec>
): Promise<Result<Target[]>> {
  const tracked = upstreamRef === null ? undefined : [...endpoints]
    .sort((a, b) => b.name.length - a.name.length)
    .find((endpoint) => upstreamRef.startsWith(`refs/remotes/${endpoint.name}/`));
  if (upstreamRef !== null && tracked === undefined) {
    return err({ kind: "remote", code: "remote_missing", message: "The tracked remote is not configured." });
  }
  const trackedBranch = tracked === undefined || upstreamRef === null
    ? branch : upstreamRef.slice(`refs/remotes/${tracked.name}/`.length);
  const source = forkSourceRemote(endpoints, tracked?.name ?? null, parent);
  const counterparts = upstreamRef === null && !branch.startsWith("detached@");
  const targets: Target[] = [];
  if (tracked !== undefined && upstreamRef !== null) {
    // A custom fetch refspec can map refs/heads/main to origin/other-name.
    // The configured merge ref is the server branch; @{u} is its local home.
    if (!remoteRef.startsWith("refs/heads/") || remoteRef === "refs/heads/") {
      return err({ kind: "remote", code: "remote_config_failed", message: "The tracked branch has no remote head." });
    }
    targets.push({ remote: tracked.name, remoteRef, localRef: upstreamRef });
  } else if (counterparts) {
    // A branch may be published without -u. Refresh its mapped counterparts
    // so another client's push stops contributing stale local-only counts.
    for (const endpoint of endpoints) {
      const optional = endpoint.name !== source?.remote;
      const mappings = await fetchMappings(endpoint.name);
      if (!mappings.ok) {
        if (!optional || isBatchStopError(mappings.error)) return mappings;
        continue;
      }
      if (mappings.value.exitCode !== 0 && mappings.value.exitCode !== 1) {
        if (!optional) return err({ kind: "remote", code: "remote_config_failed", message: "Could not read fetch mappings." });
        continue;
      }
      const remoteRef = `refs/heads/${branch}`;
      for (const localRef of mappedTrackingRefs(remoteRef, mappings.value.stdout.trim().split("\n"))) {
        targets.push({ remote: endpoint.name, remoteRef, localRef, optional });
      }
    }
  }
  if (!counterparts && source !== null && !targets.some((target) => target.remote === source.remote)) {
    const prefix = `refs/remotes/${source.remote}/`;
    const sourceRef = `${prefix}${trackedBranch}`;
    targets.push({ remote: source.remote, remoteRef: `refs/heads/${trackedBranch}`, localRef: sourceRef });
    // Match resolveForkStatus: a branch tracking its home remote's default
    // may use the source's default under a different name when its own name
    // is absent there. Checking both also keeps the default drift fresh.
    if (tracked !== undefined && upstreamRef !== null) {
      const homeHead = await symbolicHead(`refs/remotes/${tracked.name}/HEAD`);
      if (!homeHead.ok) return homeHead;
      if (homeHead.value.exitCode === 0 && homeHead.value.stdout.trim() === upstreamRef) {
        const sourceHead = await symbolicHead(`${prefix}HEAD`);
        if (!sourceHead.ok) return sourceHead;
        const defaultRef = sourceHead.value.exitCode === 0
          ? sourceHead.value.stdout.trim() : "";
        if (defaultRef.startsWith(prefix) && defaultRef !== sourceRef) {
          targets.push({
            remote: source.remote,
            remoteRef: `refs/heads/${defaultRef.slice(prefix.length)}`,
            localRef: defaultRef
          });
        }
      }
    }
  }

  return ok(targets);
}

/** Match Git's exact/pattern fetch mappings, including negative exclusions.
 * Only remote-tracking refs may be written by an automatic counterpart check. */
function mappedTrackingRefs(remoteRef: string, refspecs: string[]): string[] {
  const match = (pattern: string): string | null => {
    const star = pattern.indexOf("*");
    if (star === -1) return pattern === remoteRef ? "" : null;
    if (pattern.indexOf("*", star + 1) !== -1) return null;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    return remoteRef.startsWith(prefix) && remoteRef.endsWith(suffix) && remoteRef.length >= prefix.length + suffix.length
      ? remoteRef.slice(prefix.length, remoteRef.length - suffix.length) : null;
  };
  if (refspecs.some((refspec) => refspec.startsWith("^") && match(refspec.slice(1)) !== null)) return [];
  const destinations = new Set<string>();
  for (const refspec of refspecs) {
    const positive = refspec.startsWith("+") ? refspec.slice(1) : refspec;
    const colon = positive.indexOf(":");
    if (colon === -1 || positive.startsWith("^")) continue;
    const from = positive.slice(0, colon);
    const to = positive.slice(colon + 1);
    const captured = match(from);
    if (captured === null || from.includes("*") !== to.includes("*")) continue;
    const destination = to.replace("*", captured);
    if (destination.startsWith("refs/remotes/") && destination !== "refs/remotes/" && !destination.includes("*")) {
      destinations.add(destination);
    }
  }
  return [...destinations];
}

/** Bring one tracking ref to the advertised tip; true when it moved. */
async function syncTrackingRef(
  git: GitExec,
  cwd: string,
  target: Target,
  remoteHead: string,
  deleted: boolean
): Promise<Result<boolean>> {
  const local = await git(["rev-parse", "--verify", "--quiet", target.localRef], cwd);
  if (!local.ok) return local;
  // A deleted branch must stop contributing stale counts. Compare the old
  // OID when deleting so another Git client cannot lose a newer update.
  if (deleted) {
    if (local.value.exitCode !== 0) return ok(false);
    const removed = await git(
      ["update-ref", "-d", target.localRef, local.value.stdout.trim()], cwd
    );
    if (!removed.ok) return removed;
    if (removed.value.exitCode !== 0) {
      return err({ kind: "remote", code: "fetch_failed", message: "Remote ref changed during the check." });
    }
    return ok(true);
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(remoteHead)) {
    return err({ kind: "remote", code: "remote_missing", message: "Remote branch was not advertised." });
  }
  if (local.value.exitCode === 0 && local.value.stdout.trim() === remoteHead) return ok(false);
  const fetched = await fetchRefspec(
    git,
    cwd,
    target.remote,
    `+${target.remoteRef}:${target.localRef}`
  );
  return fetched.ok ? ok(true) : fetched;
}
