import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

const HEADS = "refs/heads/";
const REMOTES = "refs/remotes/";
const trackingPrefix = (remote: string) => `${REMOTES}${remote}/`;
export const foldRefName = (name: string) => name.normalize("NFC").toLowerCase();
export const standardFetchMapping = (remote: string) => `+${HEADS}*:${trackingPrefix(remote)}*`;

export async function hasCaseFoldingRefStore(git: GitExec, cwd: string): Promise<boolean> {
  // Use the shared ref store, which may be on another volume than a linked
  // worktree. core.ignoreCase describes Git's worktree behavior.
  const raw = await git(["rev-parse", "--git-common-dir", "--show-ref-format"], cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0) return false;
  const [path, format] = raw.value.stdout.trimEnd().split(/\r?\n/);
  // Git before --show-ref-format echoes the unrecognized flag.
  if (!path || (format !== "files" && format !== "--show-ref-format")) return false;
  const common = resolve(cwd, path);
  try {
    const [lower, upper] = await Promise.all([
      stat(join(common, "refs"), { bigint: true }),
      stat(join(common, "REFS"), { bigint: true })
    ]);
    return lower.isDirectory() && lower.dev === upper.dev && lower.ino === upper.ino;
  } catch {
    return false;
  }
}

export function parseRemoteBranchTips(advertisement: string): Map<string, string> | null {
  const heads = new Map<string, string>();
  for (const line of advertisement.split("\n")) {
    if (line === "") continue;
    const [oid, name, extra] = line.split("\t");
    if (extra !== undefined || !name?.startsWith(HEADS) || name.length === HEADS.length ||
        /[\u0000-\u0020\u007f~^:?*\[\\\uFFFD]/u.test(name) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid ?? "") ||
        heads.has(name)) return null;
    heads.set(name, oid!);
  }
  return heads;
}

/** Index once so unrelated remotes do not rescan the checkout snapshot. */
export function groupRemoteRefNamespaces(refs: Iterable<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const ref of refs) {
    if (!ref.startsWith(REMOTES)) continue;
    const key = foldRefName(ref.slice(REMOTES.length).split("/", 1)[0]!);
    const group = groups.get(key) ?? [];
    group.push(ref);
    groups.set(key, group);
  }
  return groups;
}

export type PartialRemoteFetch = {
  fetchedRefs: ReadonlyMap<string, string>;
  heldBackRefs: ReadonlySet<string>;
  heldBackBranches: string[];
  refspecs: string[];
};

/** Review exact destination spellings, including parent directories. A loose
 * ref under 'Team/one' can make Git enumerate a new 'team/two' as 'Team/two'.
 * Include packed and symbolic refs so a later loose write cannot shadow them. */
export function planPartialRemoteFetch(
  remote: string,
  heads: ReadonlyMap<string, string>,
  localRefs: Iterable<string>
): PartialRemoteFetch | null {
  const prefix = trackingPrefix(remote);
  const candidates = [...heads.keys()].map((source) => ({
    source, destination: prefix + source.slice(HEADS.length)
  }));
  function* prefixes(ref: string) {
    for (let index = ref.indexOf("/"); index !== -1; index = ref.indexOf("/", index + 1)) {
      yield ref.slice(0, index);
    }
    yield ref;
  }
  const spellings = new Map<string, string | null>();
  const add = (ref: string) => {
    for (const path of prefixes(ref)) {
      const key = foldRefName(path);
      const previous = spellings.get(key);
      if (previous === undefined) spellings.set(key, path);
      else if (previous !== path) spellings.set(key, null);
    }
  };
  const collides = (ref: string) => {
    for (const path of prefixes(ref)) {
      if (spellings.get(foldRefName(path)) === null) return true;
    }
    return false;
  };
  for (const ref of localRefs) add(ref);
  for (const { destination } of candidates) add(destination);

  const heldBackRefs = new Set<string>();
  const heldBackBranches = [];
  for (const { source, destination } of candidates) {
    if (collides(destination)) {
      heldBackRefs.add(destination);
      heldBackBranches.push(source.slice(HEADS.length));
    }
  }
  if (heldBackBranches.length === 0) return null;
  const fetchedRefs = new Map<string, string>();
  const refspecs = [];
  for (const { source, destination } of candidates) {
    if (!heldBackRefs.has(destination)) {
      fetchedRefs.set(destination, source);
      refspecs.push(`+${source}:${destination}`);
    }
  }
  for (const ref of localRefs) {
    if (collides(ref)) heldBackRefs.add(ref);
  }
  return { fetchedRefs, heldBackRefs, heldBackBranches, refspecs };
}

export function partialFetchBlock(
  partial: PartialRemoteFetch | undefined,
  ref: string,
  source?: string
): {
  outcome: "skipped";
  reason: "ref_case_collision" | "upstream_not_fetched";
  message: string;
} | null {
  if (partial === undefined) return null;
  const fetched = partial.fetchedRefs.get(ref);
  if (fetched !== undefined && (source === undefined || fetched === source)) return null;
  return partial.heldBackRefs.has(ref) ? {
    outcome: "skipped",
    reason: "ref_case_collision",
    message: "The upstream branch was held back because its name collides on this filesystem."
  } : {
    outcome: "skipped",
    reason: "upstream_not_fetched",
    message: "The upstream branch was outside the verified fetch."
  };
}
