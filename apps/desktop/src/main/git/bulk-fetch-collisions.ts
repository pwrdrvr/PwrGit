import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

const HEADS = "refs/heads/";
const REMOTES = "refs/remotes/";
const trackingPrefix = (remote: string) => `${REMOTES}${remote}/`;
function foldRefName(name: string): string {
  // Fold scalar values independently to avoid contextual lowercase (final
  // sigma). The upper/lower round trip also catches expansions such as ß/ss
  // on APFS. Preserve default Unicode's separate dotless i.
  return name.normalize("NFD")
    .replace(/[^\x00-\x7f]/gu, (char) => char === "ı" && process.platform !== "win32"
      ? char : char.toLowerCase().toUpperCase().toLowerCase())
    .toLowerCase()
    .normalize("NFC");
}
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
  for (const line of advertisement.split(/\r?\n/)) {
    if (line === "") continue;
    const [oid, name, extra] = line.split("\t");
    if (extra !== undefined || !name?.startsWith(HEADS) || name.length === HEADS.length ||
        /[\u0000-\u0020\u007f~^:?*\[\\\uFFFD]/u.test(name) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid ?? "") ||
        heads.has(name)) return null;
    heads.set(name, oid!);
  }
  return heads;
}

export type ReviewedRemoteFetch = {
  fetchedRefs: ReadonlyMap<string, string>;
  heldBackRefs: ReadonlySet<string>;
  heldBackBranches: string[];
  refspecs: string[];
  prune: string[];
  pruneFailed?: true;
};

export type LocalTrackingRef = { name: string; oid: string; symbolic: boolean };

export function parseTrackingRefs(stdout: string): LocalTrackingRef[] | null {
  const refs: LocalTrackingRef[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") continue;
    const [name, oid, symbolic, extra] = line.split("\0");
    if (extra !== undefined || !name?.startsWith(REMOTES) || name.includes("\uFFFD") ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid ?? "") || symbolic === undefined) return null;
    refs.push({ name, oid: oid!, symbolic: symbolic !== "" });
  }
  return refs;
}

/** Review exact destination spellings, including parent directories. A loose
 * ref under 'Team/one' can make Git enumerate a new 'team/two' as 'Team/two'.
 * Include packed and symbolic refs so a later loose write cannot shadow them. */
export function planReviewedRemoteFetch(
  remote: string,
  heads: ReadonlyMap<string, string>,
  localRefs: readonly LocalTrackingRef[]
): ReviewedRemoteFetch {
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
  for (const { name } of localRefs) add(name);
  for (const { destination } of candidates) add(destination);

  const symbolicRefs = new Set(localRefs.filter((ref) => ref.symbolic).map((ref) => ref.name));
  const heldBackRefs = new Set<string>();
  const heldBackBranches = [];
  for (const { source, destination } of candidates) {
    if (collides(destination) || symbolicRefs.has(destination)) {
      heldBackRefs.add(destination);
      heldBackBranches.push(source.slice(HEADS.length));
    }
  }
  const fetchedRefs = new Map<string, string>();
  const refspecs = [];
  for (const { source, destination } of candidates) {
    if (!heldBackRefs.has(destination)) {
      fetchedRefs.set(destination, source);
      refspecs.push(`+${source}:${destination}`);
    }
  }
  const prune: string[] = [];
  for (const { name, oid, symbolic } of localRefs) {
    const ambiguous = collides(name);
    if (ambiguous) heldBackRefs.add(name);
    // Pruning uses the same advertisement as the selected fetch and an OID
    // lease. Skip symbolic refs, ambiguous names, and other remote namespaces.
    if (heldBackBranches.length === 0 && !symbolic && !ambiguous &&
        name.startsWith(prefix) && !fetchedRefs.has(name)) {
      prune.push(`delete ${name} ${oid}`);
    }
  }
  return { fetchedRefs, heldBackRefs, heldBackBranches, refspecs, prune };
}

export function reviewedFetchBlock(
  reviewed: ReviewedRemoteFetch | undefined,
  ref: string,
  source?: string
): {
  outcome: "skipped";
  reason: "ref_case_collision" | "upstream_not_fetched" | "no_upstream";
  message: string;
} | null {
  if (reviewed === undefined) return null;
  const fetched = reviewed.fetchedRefs.get(ref);
  if (fetched !== undefined && (source === undefined || fetched === source)) return null;
  if (reviewed.heldBackRefs.has(ref)) return {
    outcome: "skipped",
    reason: "ref_case_collision",
    message: "The upstream branch was held back because its name collides on this filesystem."
  };
  if (reviewed.heldBackBranches.length > 0 || reviewed.pruneFailed) return {
    outcome: "skipped",
    reason: "upstream_not_fetched",
    message: "The upstream branch was outside the verified fetch."
  };
  return { outcome: "skipped", reason: "no_upstream", message: "The branch has no usable upstream." };
}
