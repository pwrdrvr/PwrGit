import { randomUUID } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

const HEADS = "refs/heads/";
const REMOTES = "refs/remotes/";
const trackingPrefix = (remote: string) => `${REMOTES}${remote}/`;
export function foldRefName(name: string): string {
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

/** Enable Git's ordinary tag following with a destination-bearing refspec.
 * Exclude its entire namespace so only automatically followed tags can be
 * written. A branch published after the empty review cannot seed tag following. */
export function tagFollowingRefspecs(): string {
  const excluded = `refs/pwrgit/tag-follow/${randomUUID()}/*`;
  return `+${excluded}:${excluded}\n^${excluded}\n`;
}

export async function caseFoldingRefStore(
  git: GitExec, cwd: string, primaryFilesStore = false
): Promise<{ commonDir: string; gitDir: string } | null> {
  // The scoped config read already located the primary repository. Keep
  // asking Git for redirected stores, linked checkouts and other backends.
  if (primaryFilesStore && !["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"].some(key => process.env[key] !== undefined)) {
    const dir = resolve(cwd, ".git");
    const ordinary = await lstat(dir).then(info => info.isDirectory(), () => false);
    const shared = await lstat(join(dir, "commondir")).then(() => true,
      (cause: NodeJS.ErrnoException) => cause.code !== "ENOENT");
    if (ordinary && !shared) return foldingFilesStore(dir, dir);
  }
  // Use the shared ref store, which may be on another volume than a linked
  // worktree. core.ignoreCase describes Git's worktree behavior.
  const raw = await git(["rev-parse", "--git-common-dir", "--show-ref-format", "--git-dir"], cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const [path, format, gitDir] = raw.value.stdout.trimEnd().split(/\r?\n/);
  // Git before --show-ref-format echoes the unrecognized flag.
  if (!path || !gitDir || (format !== "files" && format !== "--show-ref-format")) return null;
  return foldingFilesStore(resolve(cwd, path), resolve(cwd, gitDir));
}

async function foldingFilesStore(common: string, gitDir: string) {
  try {
    const [lower, upper] = await Promise.all([
      stat(join(common, "refs"), { bigint: true }),
      stat(join(common, "REFS"), { bigint: true })
    ]);
    return lower.isDirectory() && lower.dev === upper.dev && lower.ino === upper.ino
      ? { commonDir: common, gitDir }
      : null;
  } catch {
    return null;
  }
}

export function parseRemoteBranchTips(advertisement: string): {
  heads: Map<string, string>; defaultBranch: string | undefined
} | null {
  const heads = new Map<string, string>();
  let defaultBranch: string | undefined;
  let headOid: string | undefined;
  for (const line of advertisement.split(/\r?\n/)) {
    if (line === "") continue;
    const [oid, name, extra] = line.split("\t");
    if (extra !== undefined || oid === undefined || name === undefined) return null;
    if (name === "HEAD") {
      if (oid.startsWith("ref: ")) defaultBranch = oid.slice("ref: ".length);
      else headOid = oid;
      continue;
    }
    // The HEAD pattern can match other namespaces with that suffix.
    if (!name.startsWith(HEADS)) continue;
    if (name.length === HEADS.length ||
        /[\u0000-\u0020\u007f~^:?*\[\\\uFFFD]/u.test(name) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid) ||
        heads.has(name)) return null;
    heads.set(name, oid);
  }
  if (defaultBranch === undefined && headOid !== undefined) {
    const matching = [...heads].filter(([, oid]) => oid === headOid);
    if (matching.length === 1) defaultBranch = matching[0]![0];
  }
  return { heads, defaultBranch };
}

export type ReviewedRemoteFetch = {
  fetchedRefs: ReadonlyMap<string, string>;
  heldBackRefs: ReadonlySet<string>;
  heldBackBranches: string[];
  refspecs: string[];
  prune: string[];
  pruneFailed?: true;
  /** True when the remote was fetched with an explicit active-ref target list
   *  rather than a full remote branch listing. */
  targeted?: true;
  /** Source for each requested destination, including absent and held-back refs. */
  requestedRefs?: ReadonlyMap<string, string>;
  /** Targeted destinations confirmed absent on the remote during fallback. */
  absentRefs?: ReadonlySet<string>;
};

export type LocalTrackingRef = { name: string; oid: string; symbolic: boolean; target?: string };

export function parseTrackingRefs(stdout: string): LocalTrackingRef[] | null {
  const refs: LocalTrackingRef[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") continue;
    const [name, oid, symbolic, extra] = line.split("\0");
    if (extra !== undefined || !name?.startsWith(REMOTES) || name.includes("\uFFFD") ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid ?? "") || symbolic === undefined) return null;
    refs.push({ name, oid: oid!, symbolic: symbolic !== "", ...(symbolic === "" ? {} : { target: symbolic }) });
  }
  return refs;
}

/** Git skips loose refs it cannot resolve, including dangling symrefs.
 * Keep those spellings in the collision plan without attempting to read or
 * resolve each file. This also covers an alias opened by another client. */
export async function includeUnresolvedTrackingRefs(
  commonDir: string, namespace: string, refs: LocalTrackingRef[]
): Promise<LocalTrackingRef[]> {
  const directory = join(commonDir, "refs", "remotes");
  const read = async (path: string, recursive: boolean) =>
    readdir(path, { withFileTypes: true, recursive }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  const known = new Set(refs.map((ref) => ref.name));
  const protect = (path: string) => {
    const name = REMOTES + relative(directory, path).split(sep).join("/");
    if (!known.has(name) && !name.endsWith(".lock")) refs.push({ name, oid: "", symbolic: true });
  };
  for (const entry of await read(directory, false)) {
    if (foldRefName(entry.name) !== foldRefName(namespace)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const child of await read(path, true)) {
        if (!child.isDirectory()) protect(join(child.parentPath, child.name));
      }
    } else protect(path);
  }
  return refs;
}

/** Match config --get, including last-value precedence and bare keys. */
export function remoteHeadMode(config: ReadonlyMap<string, readonly (string | null)[]>, remote: string): string {
  const setting = config.get(`remote.${remote}.followremotehead`) ?? config.get("fetch.followremotehead");
  return setting === undefined ? "create" : (setting.at(-1) ?? "").trim();
}

/** Only needed if Git could not return the scoped configuration. */
async function readRemoteHeadMode(git: GitExec, cwd: string, remote: string): Promise<string> {
  for (const key of [`remote.${remote}.followRemoteHEAD`, "fetch.followRemoteHEAD"]) {
    const setting = await git(["config", "--get", key], cwd, NO_OPTIONAL_LOCKS);
    if (!setting.ok) return "";
    if (setting.value.exitCode === 0) return setting.value.stdout.trim();
    if (setting.value.exitCode !== 1) return "";
  }
  return "create";
}

/** Create the default alias, or retarget an existing symbol in always mode.
 * Use Git's symref transaction so a concurrently installed ref keeps its name. */
export async function followReviewedRemoteHead(
  git: GitExec, cwd: string, remote: string, advertised: { source: string; oid: string } | undefined,
  reviewed: ReviewedRemoteFetch, local: readonly LocalTrackingRef[], configuredMode?: string
): Promise<void> {
  if (advertised === undefined) return;
  const { source, oid } = advertised;
  const prefix = trackingPrefix(remote);
  const target = prefix + source.slice(HEADS.length);
  if (reviewed.fetchedRefs.get(target) !== source) return;
  const name = prefix + "HEAD";
  const folded = foldRefName(name);
  const conflicts = (ref: string) => {
    const path = foldRefName(ref);
    return path === folded || path.startsWith(folded + "/") || folded.startsWith(path + "/");
  };
  if ([...reviewed.fetchedRefs.keys()].some(conflicts)) return;
  const existing = local.filter((ref) => conflicts(ref.name));
  const current = existing[0];
  if (existing.length > 0 &&
      (existing.length !== 1 || current?.name !== name || !current.symbolic || current.target === target)) return;

  const mode = configuredMode ?? await readRemoteHeadMode(git, cwd, remote);
  if (mode !== "create" && mode !== "always" && mode !== "warn" && !mode.startsWith("warn-if-not-")) return;
  let update = `symref-create ${name} ${target}`;
  if (current !== undefined) {
    if (mode !== "always") return;
    const old = await git(["symbolic-ref", "--quiet", "--no-recurse", name], cwd, NO_OPTIONAL_LOCKS);
    if (!old.ok || old.value.exitCode !== 0) return;
    update = `symref-update ${name} ${target} ref ${old.value.stdout.trim()}`;
  }
  await git(["update-ref", "--no-deref", "--stdin"], cwd, {
    input: `start\nverify ${target} ${oid}\n${update}\ncommit\n`
  });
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
      // An exact object ID binds the write to the advertisement and avoids
      // Git's full remote-ref scan for each source name.
      refspecs.push(`+${heads.get(source)!}:${destination}`);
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
  if (reviewed.targeted && !reviewed.absentRefs?.has(ref)) return {
    outcome: "skipped",
    reason: "upstream_not_fetched",
    message: "The upstream branch was outside the targeted fetch."
  };
  return { outcome: "skipped", reason: "no_upstream", message: "The branch has no usable upstream." };
}
