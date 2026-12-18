import { readFile, stat, access, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BulkSyncRemoteResult, BulkSyncWorktreeResult } from "@pwrgit/shared";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";
import {
  canConfigVaryAcrossWorktrees,
  parseGitBoolean,
  readScopedConfiguration
} from "./checkout-config-variance";
import { remoteHeadMode, reviewedFetchBlock, standardFetchMapping, type ReviewedRemoteFetch } from "./bulk-fetch-collisions";
import type { BranchSelection } from "./sync-selection";
import { listRemoteEndpoints } from "./git-service";
import { parseStatus } from "./worktree-state";

export const BULK_OPERATION_STATE_PATHS = [
  "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"
] as const;
export const HEAD_REVISIONS = ["--revs-only", "HEAD", "--symbolic-full-name", "HEAD", "--"];
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_FETCH_SYMREF_PROBES = 8;

/** Fetch can write outside refs/remotes through configured refspecs. Compare
 * the whole visible ref namespace, without resolving tracking or ancestry. */
export async function readFetchRefs(git: GitExec, cwd: string): Promise<string | null> {
  const raw = await git([
    "for-each-ref", "--sort=refname", "--format=%(refname)%00%(objectname)%00%(symref)%00"
  ], cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0 || raw.value.stderr !== "") return null;
  const { stdout } = raw.value;
  if (stdout === "") return stdout;
  if (!/\0\r?\n$/.test(stdout) || stdout.includes("\uFFFD")) return null;
  const aliases: string[] = [];
  for (const record of stdout.trimEnd().split(/\r?\n/)) {
    const [name, oid, symbolic, end, extra] = record.split("\0");
    if (!name?.startsWith("refs/") || !oidPattern.test(oid ?? "") ||
      (symbolic !== "" && !symbolic?.startsWith("refs/")) || end !== "" || extra !== undefined) return null;
    if (symbolic !== "") aliases.push(name);
  }
  // %(symref) is recursive. Check direct targets too, so a retargeted alias
  // still invalidates the family when both chains end at the same ref.
  if (aliases.length > MAX_FETCH_SYMREF_PROBES) return null;
  const targets: string[] = [];
  for (const name of aliases) {
    const target = await git(["symbolic-ref", "--no-recurse", "--", name], cwd, NO_OPTIONAL_LOCKS);
    if (!target.ok || target.value.exitCode !== 0 || target.value.stderr !== "" ||
      !/^[^\s\uFFFD]+\r?\n$/.test(target.value.stdout)) return null;
    targets.push(target.value.stdout);
  }
  return stdout + targets.join("");
}

export type BulkSyncRef = {
  name: string;
  oid: string;
  upstream: string;
  remote: string;
  remoteRef: string;
  /** Effective endpoint captured before network I/O, only for planned moves. */
  fetchEndpoint?: string;
  track: string;
  path: string;
  symbolic: string;
};
export type BulkSyncRemote = {
  name: string;
  skipFetchAll: boolean;
  configError: boolean;
  standardMapping: boolean;
  followRemoteHead?: string;
  fetchSpecs?: string[];
  noTags: boolean;
  fetchUrl: string;
  pushUrls: string[];
};
export type BulkSyncSnapshot = {
  path: string;
  refs: Map<string, BulkSyncRef>;
  checkouts: Map<string, BulkSyncRef>;
  remotes: BulkSyncRemote[];
  checkoutDependent: boolean;
  /** Git read this checkout's own .git/config using the files backend. */
  primaryFilesStore?: boolean;
  configuration: string;
  ambiguousUpstreams?: Set<string>;
};

type Configuration = Map<string, Array<string | null>>;

/** Identity-only includes need not disable batching. Compare every effective
 * setting that can change branch tracking or which repository Git reads. */
function trackingConfiguration(config: Configuration): string {
  return JSON.stringify([...config].filter(([key]) =>
    /^branch\..+\.(remote|merge|pushremote)$/.test(key) || key.startsWith("remote.") ||
    /^url\..+\.(insteadof|pushinsteadof)$/.test(key) ||
    key === "core.bare" || key === "core.worktree" || key === "core.repositoryformatversion" ||
    key === "fetch.prune" || key === "fetch.prunetags" || key === "checkout.defaultremote"
  ).sort(([a], [b]) => a.localeCompare(b)));
}

/** The primary's resolved route is reusable only with the same complete
 * tracking configuration, a single explicit merge and the same endpoint.
 * Let Git handle URL rewriting and nonstandard mappings in the usual path. */
export async function sharesCheckoutRoute(
  git: GitExec, path: string, snapshot: BulkSyncSnapshot, ref: BulkSyncRef
): Promise<boolean> {
  const remote = snapshot.remotes.find(r => r.name === ref.remote);
  if (!remote?.standardMapping || !remote.fetchUrl || !ref.remoteRef ||
      endpoint(path, remote.fetchUrl) !== endpoint(snapshot.path, remote.fetchUrl)) return false;
  const scoped = await readScopedConfiguration(git, path);
  if (!scoped || [...scoped.values.keys()].some(key => /^url\..+\.insteadof$/.test(key))) return false;
  const prefix = "branch." + ref.name.slice("refs/heads/".length);
  const merge = scoped.values.get(prefix + ".merge");
  return merge?.length === 1 && merge[0] === ref.remoteRef &&
    scoped.values.get(prefix + ".remote")?.at(-1) === ref.remote &&
    trackingConfiguration(scoped.values) === snapshot.configuration;
}

/** Read effective configuration every cycle. Fetch still uses the primary
 * checkout's configuration, as it does on the ordinary bulk-pull path. */
export async function readBulkSyncSnapshot(
  git: GitExec, cwd: string, purpose: "sync" | "dependencies" = "sync"
): Promise<BulkSyncSnapshot | null> {
  const scoped = await readScopedConfiguration(git, cwd);
  if (scoped === null) return null;
  const config = scoped.values;
  const remotes: BulkSyncRemote[] = [];
  const configuredNames = new Set([...config.keys()].flatMap((key) => /^remote\.(.+)\.[^.]+$/.exec(key)?.[1] ?? []));
  if ([...configuredNames].some((name) => !config.has(`remote.${name}.url`))) return null;
  for (const key of config.keys()) {
    const match = /^remote\.(.+)\.url$/.exec(key);
    if (match === null) continue;
    const name = match[1]!;
    if (name.startsWith("-")) return null;
    const skip = config.get(`remote.${name}.skipfetchall`)?.at(-1);
    const skipFetchAll = skip === undefined ? false : parseGitBoolean(skip);
    // Git accepts additional numeric boolean spellings. Let Git interpret
    // those, and report malformed values, through the ordinary path.
    if (skipFetchAll === null) return null;
    const mappings = config.get(`remote.${name}.fetch`) ?? [];
    const urls = config.get(`remote.${name}.url`) ?? [];
    const pushUrls = (config.get(`remote.${name}.pushurl`) ?? []).filter((value): value is string => value !== null && value !== "");
    remotes.push({
      name, skipFetchAll, configError: false,
      followRemoteHead: remoteHeadMode(config, name),
      fetchSpecs: mappings.filter((value): value is string => value !== null),
      standardMapping: mappings.length === 1 && mappings[0] === standardFetchMapping(name),
      noTags: config.get(`remote.${name}.tagopt`)?.at(-1) === "--no-tags" &&
        !config.has("fetch.prunetags") && !config.has(`remote.${name}.prunetags`),
      // Git fetches from the first URL. A matching secondary URL cannot
      // justify copying another remote's tips. Avoid reuse on empty entries.
      fetchUrl: urls.every(Boolean) ? urls[0] ?? "" : "",
      pushUrls
    });
  }
  // Git expands insteadOf before opening the transport. Resolve rewrites in
  // one local command across remotes, never by comparing raw config strings.
  if ([...config.keys()].some(key => /^url\..+\.insteadof$/.test(key))) {
    const listed = await listRemoteEndpoints(git, cwd);
    if (!listed.ok) return null;
    const urls = new Map(listed.value.map(row => [row.name, row.fetchUrl]));
    for (const remote of remotes) remote.fetchUrl = urls.get(remote.name) ?? "";
  }
  const [refs, checkoutDependent] = await Promise.all([
    readBulkSyncRefs(git, cwd, purpose),
    canConfigVaryAcrossWorktrees(scoped, cwd)
  ]);
  return refs === null ? null : {
    ...refs, remotes, path: resolve(cwd),
    primaryFilesStore: !config.has("extensions.refstorage") &&
      scoped.entries.some(entry => entry.scope === "local" &&
        entry.key === "core.repositoryformatversion" && entry.origin.startsWith("file:") &&
        resolve(cwd, entry.origin.slice(5)) === resolve(cwd, ".git", "config")),
    checkoutDependent,
    ambiguousUpstreams: new Set([...config].flatMap(([key, values]) =>
      key.startsWith("branch.") && key.endsWith(".merge") && values.length !== 1
        ? ["refs/heads/" + key.slice(7, -6)] : [])),
    configuration: trackingConfiguration(config)
  };
}

/** One Git invocation for branch tips, tracking, ancestry and checkout owners.
 * trackshort is machine-readable; the long tracking sentence is translated. */
export async function readBulkSyncRefs(
  git: GitExec, cwd: string, purpose: "sync" | "dependencies" = "sync"
): Promise<Pick<BulkSyncSnapshot, "refs" | "checkouts"> | null> {
  // Post-merge refresh needs only owners and symbolic aliases. Keep looking
  // across namespaces for aliases but let Git emit blank lines for idle refs.
  const trackFormat = purpose === "sync" ? "%(upstream:trackshort)" : "";
  const record = `%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00${trackFormat}%00%(worktreepath)%00%(symref)`;
  const format = purpose === "sync" ? record : `%(if)%(worktreepath)%(symref)%(then)${record}%(end)`;
  const raw = await git([
    "for-each-ref", `--format=${format}`,
    "refs/heads", "refs/remotes", "refs/tags"
  ], cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  if (purpose === "dependencies" && raw.value.stderr !== "") return null;
  const refs = new Map<string, BulkSyncRef>();
  const checkouts = new Map<string, BulkSyncRef>();
  for (const line of raw.value.stdout.split("\n")) {
    if (line === "") continue;
    const parts = line.split("\0");
    if (parts.length !== 8) return null;
    const [name, oid, upstream, remote, remoteRef, track, path, symbolic] = parts as [
      string, string, string, string, string, string, string, string
    ];
    if (!oidPattern.test(oid)) return null;
    const ref: BulkSyncRef = { name, oid, upstream, remote, remoteRef, track, path, symbolic };
    refs.set(name, ref);
    if (path !== "") checkouts.set(resolve(path), ref);
  }
  return { refs, checkouts };
}

export type CheckoutTrackingOverride = {
  remote: string;
  upstream: string;
  remoteRef: string;
};

// Local relative URLs are relative to the checkout that runs fetch.
function endpoint(path: string, url: string): string {
  return !url || /^[^/\\]+:/.test(url) ? url : resolve(path, url);
}

export function plannedCheckout(
  snapshot: BulkSyncSnapshot, ref: BulkSyncRef, route: CheckoutTrackingOverride = ref
): BulkSyncRef {
  const url = snapshot.remotes.find(row => row.name === route.remote)?.fetchUrl ?? "";
  return { ...ref, ...route, fetchEndpoint: endpoint(snapshot.path, url) };
}

/** for-each-ref reports just the first merge target. Ask the owning checkout
 * for every effective value and for Git's expanded fetch URL (no network). */
export async function matchesCheckoutRoute(git: GitExec, path: string, planned: BulkSyncRef): Promise<boolean> {
  if (!planned.fetchEndpoint || !planned.remote || planned.remote.startsWith("-")) return false;
  const merge = await git(["config", "--null", "--get-all", `branch.${planned.name.slice("refs/heads/".length)}.merge`], path, NO_OPTIONAL_LOCKS);
  if (!merge.ok || merge.value.exitCode !== 0 || merge.value.stdout !== planned.remoteRef + "\0") return false;
  const url = await git(["remote", "get-url", "--", planned.remote], path, NO_OPTIONAL_LOCKS);
  return url.ok && url.value.exitCode === 0 &&
    endpoint(path, url.value.stdout.replace(/\r?\n$/, "")) === planned.fetchEndpoint;
}

/** Resolve worktree-local or conditional-include tracking for linked checkouts
 *  so targeted fetch never misses an upstream hidden from the primary config. */
export async function readLinkedCheckoutTracking(
  git: GitExec,
  snapshot: BulkSyncSnapshot,
  selection?: BranchSelection
): Promise<Map<string, CheckoutTrackingOverride>> {
  const overrides = new Map<string, CheckoutTrackingOverride>();
  if (!snapshot.checkoutDependent) return overrides;
  const watches = new Set(selection?.tracked.map(row => `${row.remote}\0refs/heads/${row.branch}`));
  for (const [checkoutPath, ref] of snapshot.checkouts) {
    if (checkoutPath === snapshot.path) continue;
    // Failed probes must not fall back to the primary checkout's upstream.
    if (selection) overrides.set(checkoutPath, { remote: "", upstream: "", remoteRef: "" });
    const activity = selection?.activity.get(checkoutPath);
    const eligible = !selection || selection.allWorktrees || selection.focusedPath === checkoutPath ||
      (activity && activity.mergedHead !== ref.oid);
    if (!eligible && watches.size === 0) continue;
    if (selection && await sharesCheckoutRoute(git, checkoutPath, snapshot, ref)) {
      if (eligible || watches.has(`${ref.remote}\0${ref.remoteRef}`)) {
        overrides.set(checkoutPath, { upstream: ref.upstream, remote: ref.remote, remoteRef: ref.remoteRef });
      }
      continue;
    }
    const raw = await git([
      "for-each-ref",
      "--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)",
      ref.name
    ], checkoutPath, NO_OPTIONAL_LOCKS);
    if (!raw.ok || raw.value.exitCode !== 0 || raw.value.stderr !== "") continue;
    const row = raw.value.stdout.replace(/\r?\n$/, "");
    if (row === "" || row.includes("\n")) continue;
    const parts = row.split("\0");
    if (parts.length !== 4 || parts[0] !== ref.name) continue;
    const route = { upstream: parts[1]!, remote: parts[2]!, remoteRef: parts[3]! };
    if (!eligible && !watches.has(`${route.remote}\0${route.remoteRef}`)) continue;
    if (selection && !await matchesCheckoutRoute(git, checkoutPath, plannedCheckout(snapshot, ref, route))) continue;
    overrides.set(checkoutPath, route);
  }
  return overrides;
}

/** Include tag names/ids and symbolic refs: a newly followed tag or a changed
 * default-branch alias must still invalidate the repository's displayed state. */
export function bulkSyncRefsChanged(before: BulkSyncSnapshot["refs"], after: BulkSyncSnapshot["refs"]): boolean {
  return before.size !== after.size || [...before].some(([name, ref]) => {
    const next = after.get(name);
    return next === undefined || ref.oid !== next.oid || ref.symbolic !== next.symbolic;
  });
}

/** Only the ordinary wildcard mapping can use this shortcut. Unusual refspecs
 * retain Git fetch's own mapping, pruning and validation semantics. */
export function remoteTipsUnchanged(snapshot: BulkSyncSnapshot, remote: string, heads: ReadonlyMap<string, string>): boolean {
  const prefix = `refs/remotes/${remote}/`;
  const local = new Map([...snapshot.refs.values()]
    .filter((ref) => ref.name.startsWith(prefix) && ref.symbolic === "")
    .map((ref) => [`refs/heads/${ref.name.slice(prefix.length)}`, ref.oid]));
  return local.size === heads.size && [...heads].every(([name, oid]) => local.get(name) === oid);
}

type PullCheckout = {
  branch: string;
  head: string;
  blocked: "conflicts" | "in_progress" | null;
};
type ReadOnlyResult = Pick<BulkSyncWorktreeResult, "branch" | "outcome" | "reason" | "message" | "beforeHead" | "afterHead">;

/** Resolve paths with Git so the index and operation markers belong to the
 * checkout under the lock, including linked and separately stored gitdirs. */
export async function probePullCheckout(
  git: GitExec,
  path: string,
  expected?: { ref: string; head: string; trackedRef?: string }
): Promise<PullCheckout | null> {
  const markers = [...BULK_OPERATION_STATE_PATHS, "sequencer"];
  const index = await git(["ls-files", "--unmerged", "-z"], path, NO_OPTIONAL_LOCKS);
  if (!index.ok || index.value.exitCode !== 0 || index.value.stderr !== "" ||
    (index.value.stdout !== "" && !index.value.stdout.endsWith("\0"))) return null;
  // For a no-op fork sync prove both remote tips and the live upstream
  // under the checkout lock in the same read as HEAD and operation paths.
  const tracked = expected?.trackedRef;
  const raw = await git([
    "rev-parse", "--is-inside-work-tree", "--show-prefix",
    ...markers.flatMap((marker) => ["--git-path", marker]),
    "--revs-only", "HEAD", ...(expected === undefined ? [] : [expected.ref]),
    ...(tracked ? [tracked] : []),
    "--symbolic-full-name", "HEAD", ...(tracked ? ["@{u}"] : []), "--"
  ], path, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0 || raw.value.stderr !== "") return null;
  const lines = raw.value.stdout.trimEnd().split(/\r?\n/);
  const revisions = lines.slice(markers.length + 2);
  const expectedLength = tracked ? 5 : expected ? 3 : 2;
  if (revisions.length !== expectedLength || lines[0] !== "true" || lines[1] !== "") return null;
  const head = revisions[0]!;
  const headRef = revisions.at(tracked ? -2 : -1)!;
  if (!oidPattern.test(head) || (headRef !== "HEAD" && !headRef.startsWith("refs/heads/")) ||
    (expected && revisions[1] !== expected.head) ||
    (tracked && (revisions[2] !== expected?.head || revisions[4] !== tracked))) return null;
  const paths = lines.slice(2, markers.length + 2);
  if (paths.some((value, index) => value === "" || !value.replaceAll("\\", "/").endsWith(`/${markers[index]}`))) return null;
  const operating = await Promise.all(paths.map((value) =>
    lstat(resolve(path, value)).then(() => true, (cause: NodeJS.ErrnoException) =>
      cause.code === "ENOENT" ? false : null)));
  if (operating.includes(null)) return null;
  return {
    head,
    branch: headRef === "HEAD" ? "" : headRef.slice("refs/heads/".length),
    blocked: index.value.stdout !== "" ? "conflicts" : operating.includes(true) ? "in_progress" : null
  };
}

export const pullBlockMessages = {
  conflicts: "The worktree has unresolved conflicts.",
  in_progress: "A merge, rebase, cherry-pick, revert, or bisect is in progress."
} as const;

/** Settle only a conclusively idle checkout. Read its config and ancestry
 * through Git after taking the worktree lock, even when the batch was current. */
export async function inspectScheduledWorktree(
  git: GitExec,
  snapshot: BulkSyncSnapshot | null,
  path: string,
  remotes: ReadonlyMap<string, BulkSyncRemoteResult>,
  reviewedFetches: ReadonlyMap<string, ReviewedRemoteFetch>
): Promise<ReadOnlyResult | null> {
  if (snapshot === null) return null;
  const ref = snapshot.checkouts.get(resolve(path));
  if (ref?.track === "<" || ref?.track === "<>") return null;
  const live = await probePullCheckout(git, path);
  if (live === null) return null;
  const { branch, head, blocked } = live;
  if (blocked !== null) return {
    branch: branch || "(detached)", outcome: "skipped", reason: blocked, message: pullBlockMessages[blocked]
  };
  if (branch === "") return {
    branch: "(detached)", outcome: "skipped", reason: "detached_head",
    message: "Detached HEADs are never moved by bulk pull."
  };
  if (ref?.name !== `refs/heads/${branch}` || ref.oid !== head) return null;
  const upstream = await git([
    "for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:trackshort)%00%(HEAD)%00%(upstream:remoteref)",
    ref.name
  ], path, NO_OPTIONAL_LOCKS);
  if (!upstream.ok || upstream.value.exitCode !== 0 || upstream.value.stderr !== "") return null;
  const row = upstream.value.stdout.replace(/\r?\n$/, "");
  if (row.includes("\n")) return null;
  const fields = row.split("\0");
  if (fields.length !== 7) return null;
  const [name, oid, upstreamName, remoteName, track, current, source] = fields;
  if (current !== "*" || name !== ref.name || oid !== head ||
    upstreamName !== ref.upstream || remoteName !== ref.remote) return null;
  const reviewed = reviewedFetches.get(ref.remote);
  if (reviewed !== undefined && upstreamName !== "") {
    if (!source) return null;
    const blockedUpstream = reviewedFetchBlock(reviewed, upstreamName, source);
    if (blockedUpstream !== null && (track !== "" || blockedUpstream.reason !== "no_upstream")) {
      return { branch, ...blockedUpstream };
    }
  }
  if (track === "") {
    if (upstreamName !== "" || remoteName !== "") {
      // A tracking config can survive pruning. Confirm the exact ref is
      // still absent in this checkout instead of treating a failed walk as
      // proof that the upstream is gone.
      if (!upstreamName?.startsWith("refs/remotes/") || snapshot.refs.has(upstreamName)) return null;
      const exists = await git(["show-ref", "--verify", "--quiet", upstreamName], path, NO_OPTIONAL_LOCKS);
      if (!exists.ok || exists.value.exitCode !== 1 || exists.value.stderr !== "") return null;
    }
    return { branch, outcome: "skipped", reason: "no_upstream", message: "The branch has no usable upstream." };
  }
  const remote = remotes.get(ref.remote);
  if (ref.remote === "." || (remote?.outcome !== "fetched" && remote?.reason !== "unchanged")) return null;
  if (track === "=" && snapshot.refs.get(ref.upstream)?.oid === head) return {
    branch, outcome: "up_to_date", beforeHead: head, afterHead: head
  };
  if (track === ">" && ref.track === ">") return {
    branch, outcome: "skipped", reason: "ahead", message: "The local branch is ahead; there is nothing to fast-forward."
  };
  return null;
}

/** A live read can settle checkouts with nothing to pull. Every possible
 * fast-forward still needs the full inspection and its pre-merge recheck. */
export async function inspectReadOnlyWorktree(
  git: GitExec,
  snapshot: BulkSyncSnapshot | null,
  path: string,
  remotes: ReadonlyMap<string, BulkSyncRemoteResult>,
  reviewedFetches: ReadonlyMap<string, ReviewedRemoteFetch>
): Promise<ReadOnlyResult | null> {
  const resolvedPath = resolve(path);
  const ref = snapshot?.checkouts.get(resolvedPath);
  if (ref?.track === "<" || ref?.track === "<>") return null;
  // The filesystem path is only authoritative for normal Git discovery.
  if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"].some((key) => process.env[key] !== undefined)) return null;

  let admin: string;
  try {
    const dotGit = join(path, ".git");
    const info = await stat(dotGit);
    const pointer = info.isDirectory() ? null : /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"));
    if (!info.isDirectory() && pointer === null) return null;
    admin = info.isDirectory() ? dotGit : resolve(path, pointer![1]!);
  } catch { return null; }

  // This runs under the checkout lock, after networking and queue waits.
  // Git resolves the live HEAD/upstream relationship and reads unmerged index
  // stages. Dirt only matters when a fast-forward could change the checkout.
  const raw = await git(["status", "--porcelain=v2", "--branch", "--ahead-behind", "--untracked-files=no"], path, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const lines = raw.value.stdout.split("\n");
  const live = parseStatus(raw.value.stdout);
  let detached: boolean;
  try {
    const head = (await readFile(join(admin, "HEAD"), "utf8")).trim();
    detached = live.branch === "(detached)" && head === live.head && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head);
    if (!detached && (live.branch === "" || head !== `ref: refs/heads/${live.branch}`)) return null;
    const operating = await Promise.all(BULK_OPERATION_STATE_PATHS.map((name) =>
      access(join(admin, name)).then(() => true, (cause: NodeJS.ErrnoException) => cause.code !== "ENOENT")));
    if (operating.some(Boolean)) return null;
  } catch { return null; }
  const branch = live.branch;
  if (lines.some((line) => line.startsWith("u "))) return {
    branch, outcome: "skipped", reason: "conflicts", message: "The worktree has unresolved conflicts."
  };
  if (detached) return {
    branch, outcome: "skipped", reason: "detached_head", message: "Detached HEADs are never moved by bulk pull."
  };
  if (live.head === "(initial)") return {
    branch, outcome: "skipped", reason: "no_head", message: "The checked-out branch has no commit to fast-forward."
  };
  if (live.head === "") return null;
  const partial = ref === undefined ? undefined : reviewedFetches.get(ref.remote);
  if (!live.hasUpstream && partial !== undefined) return null;
  if (!live.hasUpstream) return {
    branch, outcome: "skipped", reason: "no_upstream", message: "The branch has no usable upstream."
  };

  if (snapshot === null || ref === undefined || live.branch !== ref.name.slice("refs/heads/".length) || live.head !== ref.oid) return null;
  const upstreamName = lines.find((line) => line.startsWith("# branch.upstream "))?.slice(18).trim() ?? "";
  const expectedUpstream = ref.upstream.replace(/^refs\/(?:remotes|heads)\//, "");
  if (upstreamName !== expectedUpstream) return null;
  if (snapshot.checkoutDependent && resolvedPath !== snapshot.path) {
    const scoped = await readScopedConfiguration(git, path);
    if (scoped === null || trackingConfiguration(scoped.values) !== snapshot.configuration) return null;
  }
  const blocked = reviewedFetchBlock(partial, ref.upstream);
  if (blocked !== null) return { branch, ...blocked };
  const upstream = snapshot.refs.get(ref.upstream);
  if (live.upstreamGone && upstream === undefined && ref.upstream.startsWith("refs/remotes/")) return {
    branch, outcome: "skipped", reason: "no_upstream", message: "The branch has no usable upstream."
  };
  if (live.upstreamGone || live.behind !== 0) return null;
  const remote = remotes.get(ref.remote);
  if (remote?.outcome !== "fetched" && remote?.reason !== "unchanged") return null;
  if (upstream?.oid === ref.oid && live.ahead === 0) return {
    branch, outcome: "up_to_date", beforeHead: ref.oid, afterHead: ref.oid
  };
  if (ref.track === ">" && live.ahead > 0) return {
    branch, outcome: "skipped", reason: "ahead", message: "The local branch is ahead; there is nothing to fast-forward."
  };
  return null;
}
