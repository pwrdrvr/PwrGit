import {
  eligibleSiblingForkRemotes,
  isForkSyncRemoteEnabled,
  remoteMatchesForgeRepo,
  type RemoteEndpoint
} from "@pwrgit/shared";
import {
  foldRefName,
  type LocalTrackingRef,
  type ReviewedRemoteFetch
} from "./bulk-fetch-collisions";
import type { BulkSyncForkConfig } from "./bulk-sync-fork";
import type {
  BulkSyncRemote,
  BulkSyncSnapshot,
  CheckoutTrackingOverride
} from "./bulk-sync-preflight";

const HEADS = "refs/heads/";
const REMOTES = "refs/remotes/";
const trackingPrefix = (remote: string): string => `${REMOTES}${remote}/`;
const unsafeRefChars = /[\u0000-\u0020\u007f~^:?*\[\\\uFFFD]/u;

export type TargetedRemoteRef = {
  /** Exact remote branch ref, e.g. `refs/heads/main`. */
  source: string;
  /** Exact local tracking destination, e.g. `refs/remotes/origin/main`. */
  destination: string;
};

export type TargetedRemotePlan =
  /** Non-standard configured fetch mapping or non-branch upstream: stay on Git's ordinary fetch. */
  | { kind: "ordinary" }
  /** Standard remote with zero active targets: skip without network I/O. */
  | { kind: "skip"; absentRefs?: ReadonlySet<string> }
  /** Standard remote with a bounded, deduplicated set of active branch refs. */
  | { kind: "targeted"; refs: TargetedRemoteRef[]; absentRefs?: ReadonlySet<string> };

function isSafeHeadRef(ref: string): boolean {
  if (!ref.startsWith(HEADS) || ref.length <= HEADS.length) return false;
  const branch = ref.slice(HEADS.length);
  if (
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    unsafeRefChars.test(ref)
  ) {
    return false;
  }
  return true;
}

function remoteEndpointsOf(remotes: readonly BulkSyncRemote[]): RemoteEndpoint[] {
  return remotes
    .filter((remote) => !remote.configError && remote.fetchUrl !== "")
    .map((remote) => ({
      name: remote.name,
      fetchUrl: remote.fetchUrl,
      pushUrl: remote.pushUrls[0] ?? remote.fetchUrl,
      ...(remote.pushUrls.length > 0 ? { pushUrls: [...remote.pushUrls] } : {})
    }));
}

function knownDefaultBranchForRemote(
  snapshot: BulkSyncSnapshot,
  remoteName: string
): string | null {
  const prefix = trackingPrefix(remoteName);
  const headSymbolic = snapshot.refs.get(`${prefix}HEAD`)?.symbolic ?? "";
  if (headSymbolic.startsWith(prefix) && headSymbolic.length > prefix.length) {
    return headSymbolic.slice(prefix.length);
  }
  if (snapshot.refs.has(`${prefix}main`)) return "main";
  if (snapshot.refs.has(`${prefix}master`)) return "master";
  return null;
}

/**
 * Plan the minimal set of remote branch refs needed for Try Pull and scheduled
 * sync on each eligible configured remote:
 *   1. Active worktree upstreams (including linked worktree overrides).
 *   2. Fork source refs and enabled writable sibling fork refs.
 *   3. Primary repository default branch (and fork source default branch) so
 *      ahead/behind-default and merged-into-default indicators stay fresh even
 *      when every worktree is on a feature branch.
 *
 * Non-standard `remote.<name>.fetch` mappings stay on Git's ordinary fetch path
 * so custom namespaces, renamed tracking refs, and negative refspecs are never
 * bypassed. Unreferenced standard remotes are skipped with zero network I/O.
 */
export function planTargetedRemoteRefs(
  snapshot: BulkSyncSnapshot,
  options?: {
    worktreeOverrides?: ReadonlyMap<string, CheckoutTrackingOverride>;
    forkSync?: BulkSyncForkConfig;
    /** Confirmed-absent remote source refs (`refs/heads/...`) per remote name. */
    knownAbsentRefs?: ReadonlyMap<string, ReadonlySet<string>>;
    /** When true (scheduled runs), omit worktree upstreams whose local tracking
     *  ref is already absent on a remote that has tracking refs (`[gone]`),
     *  avoiding repeated `couldn't find remote ref` fallback cascades. Manual
     *  runs still probe unfetched upstreams unless explicitly in `knownAbsentRefs`. */
    skipGoneUpstreams?: boolean;
  }
): Map<string, TargetedRemotePlan> {
  const eligible = snapshot.remotes.filter(
    (remote) => !remote.skipFetchAll && !remote.configError
  );
  const eligibleByName = new Map(eligible.map((remote) => [remote.name, remote]));
  const ordinary = new Set<string>(
    eligible.filter((remote) => !remote.standardMapping).map((remote) => remote.name)
  );
  const targetsByRemote = new Map<string, Map<string, TargetedRemoteRef>>();
  const absentByRemote = new Map<string, Set<string>>();
  const knownAbsentRefs = options?.knownAbsentRefs;

  // Remotes that already have at least one non-symbolic local tracking ref.
  // An active checkout whose upstream tracking ref is absent on such a remote
  // is a previously-pruned `[gone]` branch — requesting it in an atomic
  // targeted fetch would fail with `couldn't find remote ref` and force an
  // extra `ls-remote` + retry `fetch` on every scheduled cycle.
  const remoteHasTrackingRefs = new Set<string>();
  const localRemoteSpellings = new Map<string, string | null>();
  for (const ref of snapshot.refs.values()) {
    if (!ref.name.startsWith(REMOTES)) continue;
    for (const prefix of refPrefixes(ref.name)) {
      const folded = foldRefName(prefix);
      const existing = localRemoteSpellings.get(folded);
      if (existing === undefined) localRemoteSpellings.set(folded, prefix);
      else if (existing !== prefix) localRemoteSpellings.set(folded, null);
    }
    if (ref.symbolic !== "") continue;
    for (const remote of eligible) {
      if (ref.name.startsWith(trackingPrefix(remote.name))) {
        remoteHasTrackingRefs.add(remote.name);
      }
    }
  }
  const hasLocalCaseCollision = (destination: string): boolean => {
    for (const prefix of refPrefixes(destination)) {
      const existing = localRemoteSpellings.get(foldRefName(prefix));
      if (existing !== undefined && existing !== prefix) return true;
    }
    return false;
  };
  const markAbsent = (remoteName: string, destination: string): void => {
    let set = absentByRemote.get(remoteName);
    if (set === undefined) {
      set = new Set();
      absentByRemote.set(remoteName, set);
    }
    set.add(destination);
  };

  const addBranch = (remoteName: string, branch: string): void => {
    const remote = eligibleByName.get(remoteName);
    if (remote === undefined || ordinary.has(remoteName)) return;
    const source = `${HEADS}${branch}`;
    if (!isSafeHeadRef(source)) return;
    const destination = `${trackingPrefix(remoteName)}${branch}`;
    let map = targetsByRemote.get(remoteName);
    if (map === undefined) {
      map = new Map();
      targetsByRemote.set(remoteName, map);
    }
    if (!map.has(source)) {
      map.set(source, { source, destination });
    }
  };

  // 1. Active worktree upstreams.
  const trackedUpstreams: Array<{ remote: string; branch: string }> = [];
  const trackedRemotesInOrder: string[] = [];
  for (const [checkoutPath, ref] of snapshot.checkouts) {
    const override = options?.worktreeOverrides?.get(checkoutPath);
    const remote = override?.remote ?? ref.remote;
    const upstream = override?.upstream ?? ref.upstream;
    const remoteRef = override?.remoteRef ?? ref.remoteRef;
    if (remote === "" || remote === ".") continue;
    const remoteInfo = eligibleByName.get(remote);
    if (remoteInfo === undefined) continue;
    if (!trackedRemotesInOrder.includes(remote)) trackedRemotesInOrder.push(remote);
    if (ordinary.has(remote)) continue;
    if (!remoteRef.startsWith(HEADS) || !isSafeHeadRef(remoteRef)) {
      if (remoteRef !== "") ordinary.add(remote);
      continue;
    }
    const branch = remoteRef.slice(HEADS.length);
    const expectedUpstream = `${trackingPrefix(remote)}${branch}`;
    if (upstream !== "" && upstream !== expectedUpstream) {
      ordinary.add(remote);
      continue;
    }
    // Skip already-gone (on scheduled runs) or confirmed-absent upstreams unless
    // a local case-folding collision exists (which reviewed fetch must report).
    const trackingExists = snapshot.refs.has(expectedUpstream);
    const skipAsGone = options?.skipGoneUpstreams === true && remoteHasTrackingRefs.has(remote);
    if (
      !trackingExists &&
      !hasLocalCaseCollision(expectedUpstream) &&
      (skipAsGone || knownAbsentRefs?.get(remote)?.has(remoteRef) === true)
    ) {
      markAbsent(remote, expectedUpstream);
      continue;
    }
    addBranch(remote, branch);
    trackedUpstreams.push({ remote, branch });
  }

  // 2. Fork source remotes and enabled writable sibling forks.
  const forkSync = options?.forkSync;
  const endpoints = remoteEndpointsOf(snapshot.remotes);
  const forkSources = new Set<string>();
  if (eligibleByName.has("upstream")) {
    forkSources.add("upstream");
  }
  if (forkSync?.parent !== null && forkSync?.parent !== undefined) {
    for (const remote of eligible) {
      if (
        remote.fetchUrl !== "" &&
        remoteMatchesForgeRepo(remote.fetchUrl, forkSync.parent, forkSync.hosts)
      ) {
        forkSources.add(remote.name);
      }
    }
  }

  for (const { remote: trackedRemote, branch: trackedBranch } of trackedUpstreams) {
    const trackedPrefix = trackingPrefix(trackedRemote);
    const homeHeadTarget = snapshot.refs.get(`${trackedPrefix}HEAD`)?.symbolic ?? "";
    const isHomeDefault =
      homeHeadTarget === `${trackedPrefix}${trackedBranch}` ||
      (homeHeadTarget === "" && (trackedBranch === "main" || trackedBranch === "master"));

    for (const sourceRemote of forkSources) {
      if (sourceRemote === trackedRemote) continue;
      const sourceTracking = `${trackingPrefix(sourceRemote)}${trackedBranch}`;
      const sourceHasBranch = snapshot.refs.has(sourceTracking);
      const sourceDefault = isHomeDefault
        ? knownDefaultBranchForRemote(snapshot, sourceRemote)
        : null;
      // Only request `trackedBranch` from the fork source when the source
      // actually has it locally, or when its own default branch is not yet
      // known to be a different name (e.g. fork default `pwrdrvr` vs upstream
      // default `main`).
      if (
        sourceHasBranch ||
        (isHomeDefault && (sourceDefault === null || sourceDefault === trackedBranch))
      ) {
        if (sourceHasBranch || !knownAbsentRefs?.get(sourceRemote)?.has(`${HEADS}${trackedBranch}`)) {
          addBranch(sourceRemote, trackedBranch);
        }
      }
      if (sourceDefault !== null) {
        const defaultTracking = `${trackingPrefix(sourceRemote)}${sourceDefault}`;
        if (
          snapshot.refs.has(defaultTracking) ||
          !knownAbsentRefs?.get(sourceRemote)?.has(`${HEADS}${sourceDefault}`)
        ) {
          addBranch(sourceRemote, sourceDefault);
        }
      }
      if (forkSync?.mode === "sync") {
        const siblings = eligibleSiblingForkRemotes(endpoints, {
          sourceRemote,
          trackedRemote,
          identity: forkSync.identity,
          remoteIdentities: forkSync.remoteIdentities,
          hosts: forkSync.hosts
        });
        for (const sibling of siblings) {
          if (
            !isForkSyncRemoteEnabled(
              sibling.remote,
              forkSync.forkSyncPrefs,
              endpoints,
              forkSync.hosts
            )
          ) {
            continue;
          }
          if (snapshot.refs.has(`${trackingPrefix(sibling.remote)}${trackedBranch}`)) {
            addBranch(sibling.remote, trackedBranch);
          }
        }
      }
    }
  }

  for (const sourceRemote of forkSources) {
    const sourceDefault = knownDefaultBranchForRemote(snapshot, sourceRemote);
    if (sourceDefault !== null) {
      const defaultTracking = `${trackingPrefix(sourceRemote)}${sourceDefault}`;
      if (
        snapshot.refs.has(defaultTracking) ||
        !knownAbsentRefs?.get(sourceRemote)?.has(`${HEADS}${sourceDefault}`)
      ) {
        addBranch(sourceRemote, sourceDefault);
      }
    }
  }

  // 3. Repository primary default branch (even when no worktree is on it).
  const primaryRemote = eligibleByName.has("origin")
    ? "origin"
    : eligible.length === 1
      ? eligible[0]!.name
      : trackedRemotesInOrder[0];
  if (primaryRemote !== undefined) {
    const primaryDefault = knownDefaultBranchForRemote(snapshot, primaryRemote);
    if (primaryDefault !== null) {
      const defaultTracking = `${trackingPrefix(primaryRemote)}${primaryDefault}`;
      if (
        snapshot.refs.has(defaultTracking) ||
        !knownAbsentRefs?.get(primaryRemote)?.has(`${HEADS}${primaryDefault}`)
      ) {
        addBranch(primaryRemote, primaryDefault);
      }
    }
  }

  // 4. Finalize deterministic per-remote plans.
  const plans = new Map<string, TargetedRemotePlan>();
  for (const remote of eligible) {
    if (ordinary.has(remote.name)) {
      plans.set(remote.name, { kind: "ordinary" });
      continue;
    }
    const absentRefs = absentByRemote.get(remote.name);
    const map = targetsByRemote.get(remote.name);
    if (map === undefined || map.size === 0) {
      plans.set(
        remote.name,
        absentRefs === undefined ? { kind: "skip" } : { kind: "skip", absentRefs }
      );
      continue;
    }
    const refs = [...map.values()].sort((a, b) => a.source.localeCompare(b.source));
    plans.set(
      remote.name,
      absentRefs === undefined
        ? { kind: "targeted", refs }
        : { kind: "targeted", refs, absentRefs }
    );
  }
  return plans;
}

function* refPrefixes(ref: string): Generator<string> {
  for (let index = ref.indexOf("/"); index !== -1; index = ref.indexOf("/", index + 1)) {
    yield ref.slice(0, index);
  }
  yield ref;
}

/**
 * Whether two distinct requested target destinations (or their parent
 * directories) fold to the same name on a case-folding ref store.
 */
export function hasInternalCaseCollision(targets: readonly TargetedRemoteRef[]): boolean {
  const spellings = new Map<string, string>();
  for (const { destination } of targets) {
    for (const path of refPrefixes(destination)) {
      const key = foldRefName(path);
      const previous = spellings.get(key);
      if (previous === undefined) spellings.set(key, path);
      else if (previous !== path) return true;
    }
  }
  return false;
}

export type TargetedReviewedFetch = ReviewedRemoteFetch & {
  safeTargets: TargetedRemoteRef[];
  missingTargets: TargetedRemoteRef[];
};

/**
 * Review a targeted branch set on a case-folding files ref store (or after an
 * advertisement fallback for deleted targets).
 *
 * - Without `advertisedHeads`: reviews exact targets against local tracking
 *   refs and symbolic/dangling refs without needing an upfront `ls-remote`.
 * - With `advertisedHeads`: filters targets to surviving remote heads (pinned
 *   by exact OID), catches real collisions among surviving targets and local
 *   refs, and builds OID-leased prune commands ONLY for confirmed-deleted
 *   targets when no collision occurred.
 */
export function planTargetedReviewedFetch(
  targets: readonly TargetedRemoteRef[],
  localRefs: readonly LocalTrackingRef[],
  advertisedHeads?: ReadonlyMap<string, string>,
  leaseOids?: ReadonlyMap<string, string>,
  options?: { caseFolding?: boolean }
): TargetedReviewedFetch {
  const caseFolding = options?.caseFolding ?? true;
  const present: TargetedRemoteRef[] = [];
  const missingTargets: TargetedRemoteRef[] = [];
  if (advertisedHeads === undefined) {
    present.push(...targets);
  } else {
    for (const target of targets) {
      if (advertisedHeads.has(target.source)) present.push(target);
      else missingTargets.push(target);
    }
  }

  const spellings = new Map<string, string | null>();
  const add = (ref: string): void => {
    for (const path of refPrefixes(ref)) {
      const key = foldRefName(path);
      const previous = spellings.get(key);
      if (previous === undefined) spellings.set(key, path);
      else if (previous !== path) spellings.set(key, null);
    }
  };
  const collides = (ref: string): boolean => {
    if (!caseFolding) return false;
    for (const path of refPrefixes(ref)) {
      if (spellings.get(foldRefName(path)) === null) return true;
    }
    return false;
  };
  if (caseFolding) {
    for (const { name } of localRefs) add(name);
    for (const { destination } of present) add(destination);
  }

  const symbolicRefs = new Set(
    localRefs.filter((ref) => ref.symbolic).map((ref) => ref.name)
  );
  const heldBackRefs = new Set<string>();
  const heldBackBranches: string[] = [];
  for (const { source, destination } of present) {
    if (collides(destination) || symbolicRefs.has(destination)) {
      heldBackRefs.add(destination);
      heldBackBranches.push(source.slice(HEADS.length));
    }
  }

  const fetchedRefs = new Map<string, string>();
  const safeTargets: TargetedRemoteRef[] = [];
  const refspecs: string[] = [];
  for (const target of present) {
    if (!heldBackRefs.has(target.destination)) {
      fetchedRefs.set(target.destination, target.source);
      safeTargets.push(target);
      const oid = advertisedHeads?.get(target.source);
      refspecs.push(
        oid === undefined
          ? `+${target.source}:${target.destination}`
          : `+${oid}:${target.destination}`
      );
    }
  }

  const localByName = new Map<string, LocalTrackingRef>();
  for (const ref of localRefs) {
    if (collides(ref.name)) heldBackRefs.add(ref.name);
    if (!ref.symbolic && ref.oid !== "") localByName.set(ref.name, ref);
  }

  const prune: string[] = [];
  if (advertisedHeads !== undefined && heldBackBranches.length === 0) {
    for (const missing of missingTargets) {
      const localRef = localByName.get(missing.destination);
      if (localRef !== undefined && !collides(localRef.name)) {
        const lease = leaseOids?.get(localRef.name) ?? localRef.oid;
        prune.push(`delete ${localRef.name} ${lease}`);
      }
    }
  }

  return {
    fetchedRefs,
    heldBackRefs,
    heldBackBranches,
    refspecs,
    prune,
    targeted: true,
    ...(missingTargets.length > 0
      ? { absentRefs: new Set(missingTargets.map((target) => target.destination)) }
      : {}),
    safeTargets,
    missingTargets
  };
}

/** Match Git's `LC_ALL=C` error when a targeted fetch asks for a deleted branch. */
export function isMissingRemoteRefError(stderr: string): boolean {
  return /couldn't find remote ref/i.test(stderr);
}
