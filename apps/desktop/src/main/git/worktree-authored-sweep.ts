import { createHash } from "node:crypto";
import { access, lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkoutCommonGitDir, checkoutGitDirs } from "@pwrgit/mcp-server/nested-worktrees";
import {
  canConfigVaryAcrossWorktrees,
  collectWatchedConfigFiles,
  readScopedConfiguration,
  resolveHomeCandidates
} from "./checkout-config-variance";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

type ColdTips = {
  commonDir: string;
  packedRefs: string | null;
  tips: ReadonlyMap<string, { ref: string; oid: string; packed: boolean }>;
};

const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;
const MAX_SHALLOW_BYTES = 64 * 1024;
const MAX_RACY_CONFIG_BYTES = 64 * 1024;
const RACY_WINDOW_MS = 2_000;
/** Covers coarse filesystem timestamp ticks (Windows ~15.6 ms, Linux ~4 ms). */
const COARSE_FS_CLOCK_SLACK_NS = 20_000_000n;
const MAX_PACKED_REFS_CACHE = 512;
const MAX_LOG_FACTS = 4_096;
const MAX_REPO_EMAIL_FACTS = 512;
const MAX_CHECKOUT_EMAIL_FACTS = 2_048;

const COLD_TIP_ENV_KEYS = [
  "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE",
  "GIT_REPLACE_REF_BASE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"
] as const;

const CHECKOUT_INSPECT_ENV_KEYS = [
  ...COLD_TIP_ENV_KEYS,
  "GIT_NO_REPLACE_OBJECTS", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE"
] as const;

function wallClockMs(): number {
  return performance.timeOrigin + performance.now();
}

function formatStatVersion(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function isRacyMtime(mtimeNs: bigint, observedAtWallMs: number): boolean {
  return Number(mtimeNs / 1_000_000n) >= observedAtWallMs - RACY_WINDOW_MS;
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

async function packedRefsVersion(commonDir: string): Promise<string | null | undefined> {
  try {
    const file = await lstat(join(commonDir, "packed-refs"), { bigint: true });
    return file.isFile() ? formatStatVersion(file) : undefined;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** Check the entry itself so a dangling Git symref still counts as present. */
async function looseRefEntry(path: string) {
  try {
    return await lstat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/** Asynchronous counterpart to `checkoutExists` for background sweeps. */
export async function checkoutPresent(worktreePath: string): Promise<boolean> {
  try {
    await access(join(worktreePath, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * `git log --since` prunes an old tip before walking any of its parents.
 * Get that negative answer from one ref query for the attached worktrees
 * whose live branch Git can identify. A recent tip still needs the ordinary
 * checkout-local history and identity reads.
 */
export async function readColdAuthoredTips(
  git: GitExec, repoPath: string, branches: ReadonlySet<string>, sinceMs: number
): Promise<ColdTips | null> {
  if (COLD_TIP_ENV_KEYS.some((key) => process.env[key] !== undefined)) return null;
  const commonDir = await checkoutCommonGitDir(repoPath);
  if (commonDir === null) return null;
  const packedRefs = await packedRefsVersion(commonDir);
  if (packedRefs === undefined) return null;
  const result = await git([
    "for-each-ref", "--stdin",
    "--format=%(refname)%00%(worktreepath)%00%(committerdate:unix)%00%(symref)%00%(objectname)%00%(flag)%00"
  ], repoPath, {
    env: { ...NO_OPTIONAL_LOCKS.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
    input: [...branches, "refs/replace", ""].join("\n")
  });
  if (!result.ok || result.value.exitCode !== 0) return null;

  const cutoff = Math.floor(sinceMs / 1000);
  const tips = new Map<string, { ref: string; oid: string; packed: boolean }>();
  for (const line of result.value.stdout.split(/\0\r?\n/)) {
    if (line === "") continue;
    const fields = line.split("\0");
    if (fields.length !== 6) return null;
    const [ref, path, date, symbolic, oid, flags] = fields;
    // Worktree-specific config can choose whether to honor replacement refs.
    if (ref?.startsWith("refs/replace/")) return null;
    if (ref === undefined || !branches.has(ref) || !path || !oid || symbolic !== "" ||
        date === undefined || !/^\d+$/.test(date)) continue;
    if (Number(date) < cutoff) {
      tips.set(resolve(path), { ref, oid, packed: flags?.split(",").includes("packed") === true });
    }
  }
  return { commonDir, packedRefs, tips };
}

/** Recheck the checkout, ref and replacement namespace before using the batch. */
export async function stillColdAuthoredTip(path: string, snapshot: ColdTips | null): Promise<boolean> {
  const tip = snapshot?.tips.get(resolve(path));
  if (snapshot === null || tip === undefined) return false;
  const dirs = await checkoutGitDirs(path);
  if (dirs?.commonDir !== snapshot.commonDir) return false;
  try {
    const head = await readFile(join(dirs.gitDir, "HEAD"), "utf8");
    if (head.trimEnd() !== `ref: ${tip.ref}`) return false;
    const ref = join(dirs.commonDir, tip.ref);
    const loose = await looseRefEntry(ref);
    if (loose === null) {
      if (!tip.packed || snapshot.packedRefs === null) return false;
    } else if (!loose.isFile() || (await readFile(ref, "utf8")).trimEnd() !== tip.oid) {
      return false;
    }
    // A replacement changes the history behind an unchanged OID. Check
    // loose refs first so a concurrent pack cannot hide one between reads.
    // An empty `refs/replace` directory contains no replacements and must not
    // disable cold-tip batching.
    const replaceEntry = await looseRefEntry(join(dirs.commonDir, "refs", "replace"));
    if (replaceEntry !== null) {
      if (!replaceEntry.isDirectory()) return false;
      const entries = await readdir(join(dirs.commonDir, "refs", "replace"));
      if (entries.length > 0) return false;
    }
    return await packedRefsVersion(dirs.commonDir) === snapshot.packedRefs;
  } catch {
    return false;
  }
}

type VerifiedCommitHead = {
  status: "commit";
  gitDir: string;
  commonDir: string;
  /** Exact `refs/heads/...` when attached, or `null` when detached. */
  headRef: string | null;
  headOid: string;
  /** Exact shallow boundary content when `.git/shallow` exists, or `null`. */
  shallowVersion: string | null;
};

type CheckoutAuthoredInspection =
  | { status: "missing" }
  | { status: "fallback" }
  | {
      status: "unborn";
      gitDir: string;
      commonDir: string;
      headRef: string;
      shallowVersion: string | null;
    }
  | VerifiedCommitHead;

type ParsedPackedRefs = {
  version: string;
  observedAtWallMs: number;
  hasReplace: boolean;
  heads: Map<string, string>;
};

type CachedShallowFile = {
  version: string;
  observedAtWallMs: number;
  content: string;
};

type CachedEmptyReplaceDir = {
  version: string;
  observedAtWallMs: number;
  empty: boolean;
};

type AuthoredCandidate = {
  emailLower: string;
  authoredAt: string;
  authoredAtMs: number;
  committerSec: number;
  isHead: boolean;
};

type AuthoredLogFact =
  | {
      kind: "empty";
      verifiedSinceMs: number;
    }
  | {
      kind: "rows";
      verifiedSinceMs: number;
      truncated: boolean;
      minCommitterSec: number;
      candidates: readonly AuthoredCandidate[];
    };

type WatchedFileSnapshot = {
  path: string;
  /** `null` when ENOENT/ENOTDIR at observation time. */
  statVersion: string | null;
  /** Non-null when `path` itself was a symlink (catches symlink retargeting). */
  lstatVersion: string | null;
  /** Content digest captured when mtime fell inside the racy window. */
  contentHash: string | null;
};

type EmailFact = {
  emailLower: string | undefined;
  envFingerprint: string;
  watchedFiles: readonly WatchedFileSnapshot[];
};

type RepoEmailResolution =
  | { shared: true; emailLower: string | undefined }
  | { shared: false };

type AuthoredSweepContext = {
  pendingLogs: Map<string, Promise<AuthoredLogFact | null>>;
  pendingRepoEmails: Map<string, Promise<RepoEmailResolution>>;
  verifiedRepoEmails: Map<string, Promise<{ valid: boolean; emailLower: string | undefined }>>;
  pendingCheckoutEmails: Map<string, Promise<string | undefined>>;
  resolvedRealpaths: Map<string, Promise<string>>;
  packedRefsReads: Map<string, Promise<ParsedPackedRefs | null | undefined>>;
  shallowReads: Map<string, Promise<string | null | undefined>>;
  replaceDirChecks: Map<string, Promise<boolean>>;
};

export function createAuthoredSweepContext(): AuthoredSweepContext {
  return {
    pendingLogs: new Map(),
    pendingRepoEmails: new Map(),
    verifiedRepoEmails: new Map(),
    pendingCheckoutEmails: new Map(),
    resolvedRealpaths: new Map(),
    packedRefsReads: new Map(),
    shallowReads: new Map(),
    replaceDirChecks: new Map()
  };
}

function isIdentityConfigKey(section: string, key: string): boolean {
  return section === "user" && key === "email";
}

function isSafeBranchRef(ref: string): boolean {
  if (!ref.startsWith("refs/heads/") || ref === "refs/heads/.invalid") return false;
  if (/[\0\r\n\\]/.test(ref)) return false;
  const parts = ref.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function parsePackedRefsContent(content: string): { hasReplace: boolean; heads: Map<string, string> } | null {
  let hasReplace = false;
  const heads = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    if (rawLine === "" || rawLine.startsWith("#") || rawLine.startsWith("^")) continue;
    const space = rawLine.indexOf(" ");
    if (space <= 0) return null;
    const oid = rawLine.slice(0, space);
    const refName = rawLine.slice(space + 1);
    if (!OID_RE.test(oid) || refName === "") return null;
    if (refName.startsWith("refs/replace/")) {
      hasReplace = true;
    } else if (refName.startsWith("refs/heads/")) {
      heads.set(refName, oid);
    }
  }
  return { hasReplace, heads };
}

function configEnvFingerprint(): string | null {
  // Command-line or override-env config cannot be stat-verified on disk.
  if (
    (process.env["GIT_CONFIG"] !== undefined && process.env["GIT_CONFIG"] !== "") ||
    (process.env["GIT_CONFIG_PARAMETERS"] !== undefined && process.env["GIT_CONFIG_PARAMETERS"] !== "") ||
    (process.env["GIT_CONFIG_COUNT"] !== undefined && process.env["GIT_CONFIG_COUNT"] !== "")
  ) {
    return null;
  }
  const keys = [
    "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
    "HOME", "XDG_CONFIG_HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"
  ];
  return keys.map((key) => {
    const val = process.env[key];
    return val === undefined ? "0" : `1:${val}`;
  }).join("\0");
}

function standardConfigCandidates(commonDir: string, gitDir: string | null): string[] {
  const paths = new Set<string>();
  paths.add(join(commonDir, "config"));
  if (gitDir !== null) {
    paths.add(join(gitDir, "config.worktree"));
  }
  const envGlobal = process.env["GIT_CONFIG_GLOBAL"];
  if (envGlobal !== undefined && envGlobal !== "") {
    paths.add(resolve(envGlobal));
  } else {
    const xdg = process.env["XDG_CONFIG_HOME"];
    if (xdg !== undefined && xdg !== "") {
      paths.add(join(xdg, "git", "config"));
    }
    for (const home of resolveHomeCandidates()) {
      paths.add(join(home, ".gitconfig"));
      if (xdg === undefined || xdg === "") {
        paths.add(join(home, ".config", "git", "config"));
      }
    }
  }
  const envSystem = process.env["GIT_CONFIG_SYSTEM"];
  if (envSystem !== undefined && envSystem !== "") {
    paths.add(resolve(envSystem));
  }
  return [...paths];
}

type ObservedWatchedFile = {
  snap: WatchedFileSnapshot;
  /** Latest mtime/ctime (ns) across the link and target, or null when ENOENT. */
  latestChangeNs: bigint | null;
  /** Underlying `dev:ino` identity when available (deduplicates symlinked repo paths). */
  fileId: string | null;
};

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

async function readLiveHeadRef(
  gitDir: string
): Promise<{ ok: true; headRef: string | null } | { ok: false }> {
  try {
    const entry = await looseRefEntry(join(gitDir, "HEAD"));
    if (entry === null || !entry.isFile()) return { ok: false };
    const headRaw = (await readFile(join(gitDir, "HEAD"), "utf8")).trimEnd();
    if (OID_RE.test(headRaw)) return { ok: true, headRef: null };
    if (headRaw.startsWith("ref: ")) {
      const refName = headRaw.slice("ref: ".length);
      return isSafeBranchRef(refName) ? { ok: true, headRef: refName } : { ok: false };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

async function snapshotWatchedFile(
  filePath: string,
  observedAtWallMs: number
): Promise<ObservedWatchedFile | null> {
  let linfo;
  try {
    linfo = await lstat(filePath, { bigint: true });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        snap: { path: filePath, statVersion: null, lstatVersion: null, contentHash: null },
        latestChangeNs: null,
        fileId: null
      };
    }
    return null;
  }

  let lstatVersion: string | null = null;
  let info = linfo;
  let latestChangeNs = maxBigInt(linfo.mtimeNs, linfo.ctimeNs);
  if (linfo.isSymbolicLink()) {
    lstatVersion = formatStatVersion(linfo);
    try {
      info = await stat(filePath, { bigint: true });
      latestChangeNs = maxBigInt(latestChangeNs, maxBigInt(info.mtimeNs, info.ctimeNs));
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          snap: { path: filePath, statVersion: null, lstatVersion, contentHash: null },
          latestChangeNs,
          fileId: null
        };
      }
      return null;
    }
  }
  if (!info.isFile()) return null;

  const statVer = formatStatVersion(info);
  const fileId = info.ino !== 0n ? `${info.dev}:${info.ino}` : null;
  let contentHash: string | null = null;
  if (isRacyMtime(info.mtimeNs, observedAtWallMs)) {
    if (info.size > BigInt(MAX_RACY_CONFIG_BYTES)) return null;
    try {
      const bytes = await readFile(filePath);
      contentHash = createHash("sha256").update(bytes).digest("hex");
    } catch {
      return null;
    }
  }
  return {
    snap: { path: filePath, statVersion: statVer, lstatVersion, contentHash },
    latestChangeNs,
    fileId
  };
}

async function watchedFileMatches(snap: WatchedFileSnapshot): Promise<boolean> {
  let linfo;
  try {
    linfo = await lstat(snap.path, { bigint: true });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return (code === "ENOENT" || code === "ENOTDIR") && snap.statVersion === null && snap.lstatVersion === null;
  }

  let info = linfo;
  if (linfo.isSymbolicLink()) {
    if (snap.lstatVersion === null || formatStatVersion(linfo) !== snap.lstatVersion) return false;
    try {
      info = await stat(snap.path, { bigint: true });
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      return (code === "ENOENT" || code === "ENOTDIR") && snap.statVersion === null;
    }
  } else {
    if (snap.lstatVersion !== null || !linfo.isFile()) return false;
  }
  if (!info.isFile()) return false;
  if (formatStatVersion(info) !== snap.statVersion) return false;
  if (snap.contentHash !== null) {
    try {
      const bytes = await readFile(snap.path);
      return createHash("sha256").update(bytes).digest("hex") === snap.contentHash;
    } catch {
      return false;
    }
  }
  return true;
}

async function allWatchedFilesMatch(watchedFiles: readonly WatchedFileSnapshot[]): Promise<boolean> {
  const results = await Promise.all(watchedFiles.map(watchedFileMatches));
  return results.every(Boolean);
}

function parseAuthoredLogFact(
  stdout: string,
  headOid: string,
  sinceMs: number
): AuthoredLogFact | null {
  const lines = stdout.split("\n").filter((row) => row !== "");
  if (lines.length === 0) {
    return { kind: "empty", verifiedSinceMs: sinceMs };
  }
  const truncated = lines.length >= 2000;
  let minCommitterSec = Number.POSITIVE_INFINITY;
  const maxAuthoredByEmail = new Map<string, number>();
  const candidates: AuthoredCandidate[] = [];

  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i]!.split("\t");
    if (parts.length !== 4) return null;
    const [oid, committerSecStr, author, at] = parts;
    if (oid === undefined || committerSecStr === undefined || !/^\d+$/.test(committerSecStr)) {
      return null;
    }
    const committerSec = Number(committerSecStr);
    if (!Number.isSafeInteger(committerSec)) return null;
    if (committerSec < minCommitterSec) minCommitterSec = committerSec;
    if (author === undefined || at === undefined) continue;
    const emailLower = author.trim().toLowerCase();
    const trimmedAt = at.trim();
    const authoredAtMs = Date.parse(trimmedAt);
    if (emailLower === "" || !Number.isFinite(authoredAtMs) || authoredAtMs < sinceMs) continue;
    const prevMax = maxAuthoredByEmail.get(emailLower);
    if (prevMax !== undefined && authoredAtMs <= prevMax) continue;
    maxAuthoredByEmail.set(emailLower, authoredAtMs);
    candidates.push({
      emailLower,
      authoredAt: trimmedAt,
      authoredAtMs,
      committerSec,
      isHead: i === 0 && oid === headOid
    });
  }

  return {
    kind: "rows",
    verifiedSinceMs: sinceMs,
    truncated,
    minCommitterSec,
    candidates
  };
}

function evaluateCachedLogFact(
  fact: AuthoredLogFact,
  emailLower: string | undefined,
  sinceMs: number
): { hit: true; value: string | undefined } | { hit: false } {
  if (sinceMs < fact.verifiedSinceMs) return { hit: false };
  if (fact.kind === "empty") return { hit: true, value: undefined };
  if (emailLower === undefined || emailLower === "") return { hit: true, value: undefined };

  const match = fact.candidates.find(
    (c) => c.emailLower === emailLower && c.authoredAtMs >= sinceMs
  );
  if (match !== undefined) {
    // HEAD itself needs no parent traversal; it stays the first matching commit
    // until either its author date or committer date crosses the cutoff.
    if (match.isHead && match.committerSec * 1000 - 1000 >= sinceMs) {
      return { hit: true, value: match.authoredAt };
    }
    // When the log was not truncated and every emitted commit is still inside
    // `--since`, Git emits the exact same sequence of commits in the same order.
    if (!fact.truncated && fact.minCommitterSec * 1000 - 1000 >= sinceMs) {
      return { hit: true, value: match.authoredAt };
    }
    return { hit: false };
  }

  // When not truncated and sinceMs >= verifiedSinceMs, commits(sinceMs) is a
  // subset of commits(verifiedSinceMs); no matching commit can appear.
  if (!fact.truncated) {
    return { hit: true, value: undefined };
  }
  return { hit: false };
}

function evaluateFreshLogFact(
  fact: AuthoredLogFact,
  emailLower: string | undefined,
  sinceMs: number
): string | undefined {
  if (fact.kind === "empty" || emailLower === undefined || emailLower === "") return undefined;
  return fact.candidates.find(
    (c) => c.emailLower === emailLower && c.authoredAtMs >= sinceMs
  )?.authoredAt;
}

async function readRawUserEmail(git: GitExec, path: string): Promise<string | undefined> {
  const email = await git(["config", "--get", "user.email"], path, NO_OPTIONAL_LOCKS);
  if (!email.ok || email.value.exitCode !== 0) return undefined;
  const me = email.value.stdout.trim().toLowerCase();
  return me === "" ? undefined : me;
}

/**
 * Instance-scoped verified fact cache for `readLastAuthoredAt` / `sweepAuthored`.
 *
 * Never uses a blind TTL or a cache keyed only on HEAD: every reuse verifies
 * live `.git` layout, loose/packed ref resolution, absence of replacement refs,
 * grafts, reftable, shallow boundary identity, monotonic `--since` cutoff bounds,
 * and watched config file fingerprints (including `includeIf`, `onbranch`, and
 * `worktreeConfig`). Any unverified or exotic layout fails closed to real Git.
 */
export class AuthoredFactCache {
  private readonly packedRefs = new Map<string, ParsedPackedRefs>();
  private readonly shallowFiles = new Map<string, CachedShallowFile>();
  private readonly emptyReplaceDirs = new Map<string, CachedEmptyReplaceDir>();
  private readonly logFacts = new Map<string, AuthoredLogFact>();
  private readonly repoEmailFacts = new Map<string, EmailFact>();
  private readonly checkoutEmailFacts = new Map<string, EmailFact>();

  private logKey(commonDir: string, headOid: string, shallowVersion: string | null): string {
    return `${commonDir}\0${headOid}\0${shallowVersion ?? ""}`;
  }

  private checkoutEmailKey(path: string, head: VerifiedCommitHead): string {
    return JSON.stringify([resolve(path), head.gitDir, head.commonDir, head.headRef]);
  }

  private resolveRealpath(rawPath: string, sweepCtx?: AuthoredSweepContext): Promise<string> {
    if (sweepCtx === undefined) return realpath(rawPath);
    let pending = sweepCtx.resolvedRealpaths.get(rawPath);
    if (pending === undefined) {
      pending = realpath(rawPath);
      sweepCtx.resolvedRealpaths.set(rawPath, pending);
    }
    return pending;
  }

  /**
   * Inspect a checkout purely on the filesystem to verify whether its HEAD,
   * refs, shallow boundary, and replacement/graft state allow verified-fact reuse.
   */
  async inspectCheckout(
    path: string,
    sweepCtx?: AuthoredSweepContext
  ): Promise<CheckoutAuthoredInspection> {
    const dotGit = join(path, ".git");
    let dotGitInfo;
    try {
      dotGitInfo = await stat(dotGit);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing" } : { status: "fallback" };
    }

    if (CHECKOUT_INSPECT_ENV_KEYS.some((key) => process.env[key] !== undefined)) {
      return { status: "fallback" };
    }

    let gitDir: string;
    let commonDir: string;
    try {
      if (dotGitInfo.isDirectory()) {
        const dir = await this.resolveRealpath(dotGit, sweepCtx);
        gitDir = dir;
        commonDir = dir;
      } else {
        const link = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"));
        if (link === null) return { status: "fallback" };
        const admin = resolve(path, link[1] as string);
        const pointer = (await readFile(join(admin, "commondir"), "utf8")).trim();
        gitDir = admin;
        commonDir = await this.resolveRealpath(resolve(admin, pointer), sweepCtx);
      }
    } catch {
      return { status: "fallback" };
    }

    try {
      const headEntry = await looseRefEntry(join(gitDir, "HEAD"));
      if (headEntry === null || !headEntry.isFile()) return { status: "fallback" };
      const headRaw = (await readFile(join(gitDir, "HEAD"), "utf8")).trimEnd();

      let headRef: string | null = null;
      let looseOid: string | null = null;
      if (OID_RE.test(headRaw)) {
        looseOid = headRaw;
      } else if (headRaw.startsWith("ref: ")) {
        const refName = headRaw.slice("ref: ".length);
        if (!isSafeBranchRef(refName)) return { status: "fallback" };
        headRef = refName;
        // Read loose ref BEFORE packed-refs so a concurrent `git pack-refs`
        // cannot hide an update by writing packed-refs then deleting the loose ref.
        const loose = await looseRefEntry(join(commonDir, refName));
        if (loose !== null) {
          if (!loose.isFile()) return { status: "fallback" };
          const rawOid = (await readFile(join(commonDir, refName), "utf8")).trimEnd();
          if (!OID_RE.test(rawOid)) return { status: "fallback" };
          looseOid = rawOid;
        }
      } else {
        return { status: "fallback" };
      }

      // Check loose replacement refs, grafts, reftable, and shallow BEFORE packed-refs.
      const [replaceClean, graftsEntry, reftableEntry, shallowVersion] = await Promise.all([
        this.isReplaceDirClean(commonDir, sweepCtx),
        looseRefEntry(join(commonDir, "info", "grafts")),
        looseRefEntry(join(commonDir, "reftable")),
        this.readVerifiedShallow(commonDir, sweepCtx)
      ]);
      if (!replaceClean || graftsEntry !== null || reftableEntry !== null || shallowVersion === undefined) {
        return { status: "fallback" };
      }

      const packed = await this.readVerifiedPackedRefs(commonDir, sweepCtx);
      if (packed === undefined) return { status: "fallback" };
      if (packed !== null && packed.hasReplace) return { status: "fallback" };

      if (headRef !== null && looseOid === null) {
        const packedOid = packed?.heads.get(headRef);
        if (packedOid === undefined) {
          return { status: "unborn", gitDir, commonDir, headRef, shallowVersion };
        }
        return { status: "commit", gitDir, commonDir, headRef, headOid: packedOid, shallowVersion };
      }

      return { status: "commit", gitDir, commonDir, headRef, headOid: looseOid!, shallowVersion };
    } catch {
      return { status: "fallback" };
    }
  }

  private async isReplaceDirClean(
    commonDir: string,
    sweepCtx?: AuthoredSweepContext
  ): Promise<boolean> {
    const replaceDir = join(commonDir, "refs", "replace");
    let info;
    try {
      info = await lstat(replaceDir, { bigint: true });
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!info.isDirectory()) return false;
    const version = formatStatVersion(info);
    const cached = lruGet(this.emptyReplaceDirs, commonDir);
    if (cached !== undefined && cached.version === version && !isRacyMtime(info.mtimeNs, cached.observedAtWallMs)) {
      return cached.empty;
    }
    const sweepKey = `${commonDir}\0${version}`;
    const inflight = sweepCtx?.replaceDirChecks.get(sweepKey);
    if (inflight !== undefined) return inflight;

    const check = (async (): Promise<boolean> => {
      try {
        const observedAtWallMs = wallClockMs();
        const entries = await readdir(replaceDir);
        const empty = entries.length === 0;
        lruSet(this.emptyReplaceDirs, commonDir, { version, observedAtWallMs, empty }, MAX_PACKED_REFS_CACHE);
        return empty;
      } catch {
        return false;
      }
    })();
    sweepCtx?.replaceDirChecks.set(sweepKey, check);
    return check;
  }

  private async readVerifiedShallow(
    commonDir: string,
    sweepCtx?: AuthoredSweepContext
  ): Promise<string | null | undefined> {
    const shallowPath = join(commonDir, "shallow");
    let info;
    try {
      info = await lstat(shallowPath, { bigint: true });
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
    }
    if (!info.isFile() || info.size > BigInt(MAX_SHALLOW_BYTES)) return undefined;
    const version = formatStatVersion(info);
    const cached = lruGet(this.shallowFiles, commonDir);
    if (cached !== undefined && cached.version === version && !isRacyMtime(info.mtimeNs, cached.observedAtWallMs)) {
      return cached.content;
    }
    const sweepKey = `${commonDir}\0${version}`;
    const inflight = sweepCtx?.shallowReads.get(sweepKey);
    if (inflight !== undefined) return inflight;

    const read = (async (): Promise<string | null | undefined> => {
      try {
        const observedAtWallMs = wallClockMs();
        const content = await readFile(shallowPath, "utf8");
        lruSet(this.shallowFiles, commonDir, { version, observedAtWallMs, content }, MAX_PACKED_REFS_CACHE);
        return content;
      } catch {
        return undefined;
      }
    })();
    sweepCtx?.shallowReads.set(sweepKey, read);
    return read;
  }

  private async readVerifiedPackedRefs(
    commonDir: string,
    sweepCtx?: AuthoredSweepContext
  ): Promise<ParsedPackedRefs | null | undefined> {
    let info;
    try {
      info = await lstat(join(commonDir, "packed-refs"), { bigint: true });
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
    }
    if (!info.isFile() || info.size > BigInt(MAX_PACKED_REFS_BYTES)) return undefined;
    const version = formatStatVersion(info);
    const cached = lruGet(this.packedRefs, commonDir);
    if (cached !== undefined && cached.version === version && !isRacyMtime(info.mtimeNs, cached.observedAtWallMs)) {
      return cached;
    }
    const sweepKey = `${commonDir}\0${version}`;
    const inflight = sweepCtx?.packedRefsReads.get(sweepKey);
    if (inflight !== undefined) return inflight;

    const read = (async (): Promise<ParsedPackedRefs | null | undefined> => {
      try {
        const observedAtWallMs = wallClockMs();
        const content = await readFile(join(commonDir, "packed-refs"), "utf8");
        const parsed = parsePackedRefsContent(content);
        if (parsed === null) return undefined;
        const entry: ParsedPackedRefs = {
          version,
          observedAtWallMs,
          hasReplace: parsed.hasReplace,
          heads: parsed.heads
        };
        lruSet(this.packedRefs, commonDir, entry, MAX_PACKED_REFS_CACHE);
        return entry;
      } catch {
        return undefined;
      }
    })();
    sweepCtx?.packedRefsReads.set(sweepKey, read);
    return read;
  }

  recordColdTip(
    commonDir: string,
    headOid: string,
    shallowVersion: string | null,
    verifiedSinceMs: number
  ): void {
    const key = this.logKey(commonDir, headOid, shallowVersion);
    const existing = this.logFacts.get(key);
    if (existing !== undefined && existing.kind === "empty" && existing.verifiedSinceMs <= verifiedSinceMs) {
      return;
    }
    lruSet(this.logFacts, key, { kind: "empty", verifiedSinceMs }, MAX_LOG_FACTS);
  }

  /**
   * Attempt to answer `readLastAuthoredAt` solely from verified cached facts.
   * Returns `{ hit: false }` when the commit's log has not been verified for `sinceMs`.
   */
  async tryResolveCachedCommit(
    git: GitExec,
    path: string,
    head: VerifiedCommitHead,
    sinceMs: number,
    sweepCtx?: AuthoredSweepContext
  ): Promise<
    | { hit: true; value: string | undefined }
    | { hit: false; resolvedEmail?: { value: string | undefined } }
  > {
    const key = this.logKey(head.commonDir, head.headOid, head.shallowVersion);
    const fact = lruGet(this.logFacts, key);
    if (fact === undefined) return { hit: false };
    if (fact.kind === "empty") {
      return sinceMs >= fact.verifiedSinceMs
        ? { hit: true, value: undefined }
        : { hit: false };
    }
    if (sinceMs < fact.verifiedSinceMs) return { hit: false };
    const emailLower = await this.resolveUserEmail(git, path, head, sweepCtx);
    const evaluated = evaluateCachedLogFact(fact, emailLower, sinceMs);
    if (evaluated.hit) return evaluated;
    return { hit: false, resolvedEmail: { value: emailLower } };
  }

  /**
   * Resolve `lastAuthoredAt` for a verified commit checkout, sharing in-flight
   * commit-log and repo-config reads across sibling worktrees and caching
   * verified facts for future sweeps.
   */
  async resolveCommit(
    git: GitExec,
    path: string,
    head: VerifiedCommitHead,
    sinceMs: number,
    sweepCtx?: AuthoredSweepContext,
    alreadyMissed?: { resolvedEmail?: { value: string | undefined } }
  ): Promise<string | undefined> {
    let resolvedEmail = alreadyMissed?.resolvedEmail;
    if (alreadyMissed === undefined) {
      const cached = await this.tryResolveCachedCommit(git, path, head, sinceMs, sweepCtx);
      if (cached.hit) return cached.value;
      resolvedEmail = cached.resolvedEmail;
    }

    const pendingKey = `${this.logKey(head.commonDir, head.headOid, head.shallowVersion)}\0${Math.floor(sinceMs / 1000)}`;
    let pending = sweepCtx?.pendingLogs.get(pendingKey);
    if (pending === undefined) {
      pending = this.fetchAndCacheLogFact(git, path, head, sinceMs);
      sweepCtx?.pendingLogs.set(pendingKey, pending);
    }
    const fact = await pending;
    if (fact === null) return this.readFallback(git, path, sinceMs);
    if (fact.kind === "empty") return undefined;

    const emailLower =
      resolvedEmail !== undefined
        ? resolvedEmail.value
        : await this.resolveUserEmail(git, path, head, sweepCtx);
    return evaluateFreshLogFact(fact, emailLower, sinceMs);
  }

  private async fetchAndCacheLogFact(
    git: GitExec,
    path: string,
    head: VerifiedCommitHead,
    sinceMs: number
  ): Promise<AuthoredLogFact | null> {
    const since = new Date(sinceMs).toISOString();
    const log = await git(
      ["log", `--since=${since}`, "--max-count=2000", "--format=%H%x09%ct%x09%ae%x09%aI", "HEAD"],
      path,
      NO_OPTIONAL_LOCKS
    );
    if (!log.ok || log.value.exitCode !== 0) return null;
    const fact = parseAuthoredLogFact(log.value.stdout, head.headOid, sinceMs);
    if (fact === null) return null;

    // Re-verify checkout state after `git log` so a concurrent HEAD move,
    // replacement ref, graft, or shallow change cannot poison the OID cache
    // or leak an unverified moved-HEAD log to sibling worktrees awaiting pendingLogs.
    const after = await this.inspectCheckout(path);
    if (
      after.status !== "commit" ||
      after.commonDir !== head.commonDir ||
      after.headOid !== head.headOid ||
      after.shallowVersion !== head.shallowVersion
    ) {
      return null;
    }
    lruSet(this.logFacts, this.logKey(head.commonDir, head.headOid, head.shallowVersion), fact, MAX_LOG_FACTS);
    return fact;
  }

  private async resolveUserEmail(
    git: GitExec,
    path: string,
    head: VerifiedCommitHead,
    sweepCtx?: AuthoredSweepContext
  ): Promise<string | undefined> {
    const envFp = configEnvFingerprint();
    if (envFp === null) {
      return readRawUserEmail(git, path);
    }

    const priorWatchedPaths = new Set<string>();

    // 1. Check verified repo-wide EmailFact (memoized per commonDir within a sweep).
    const repoFact = lruGet(this.repoEmailFacts, head.commonDir);
    if (repoFact !== undefined && repoFact.envFingerprint === envFp) {
      let check = sweepCtx?.verifiedRepoEmails.get(head.commonDir);
      if (check === undefined) {
        check = allWatchedFilesMatch(repoFact.watchedFiles).then((valid) => ({
          valid,
          emailLower: repoFact.emailLower
        }));
        sweepCtx?.verifiedRepoEmails.set(head.commonDir, check);
      }
      const verified = await check;
      if (verified.valid) return verified.emailLower;
      for (const f of repoFact.watchedFiles) priorWatchedPaths.add(f.path);
      this.repoEmailFacts.delete(head.commonDir);
      sweepCtx?.verifiedRepoEmails.delete(head.commonDir);
    }

    // 2. Check verified checkout-local EmailFact.
    const checkoutKey = this.checkoutEmailKey(path, head);
    const checkoutFact = lruGet(this.checkoutEmailFacts, checkoutKey);
    if (checkoutFact !== undefined && checkoutFact.envFingerprint === envFp) {
      if (await allWatchedFilesMatch(checkoutFact.watchedFiles)) {
        return checkoutFact.emailLower;
      }
      for (const f of checkoutFact.watchedFiles) priorWatchedPaths.add(f.path);
      this.checkoutEmailFacts.delete(checkoutKey);
    }

    // 3. Deduplicate concurrent repo-wide config discovery within a sweep.
    if (sweepCtx !== undefined) {
      const inflightRepo = sweepCtx.pendingRepoEmails.get(head.commonDir);
      if (inflightRepo !== undefined) {
        const res = await inflightRepo;
        if (res.shared) return res.emailLower;
      } else {
        const probe = this.fetchAndCacheUserEmail(git, path, head, envFp, priorWatchedPaths);
        const repoPromise = probe.then((res): RepoEmailResolution =>
          res.shared ? { shared: true, emailLower: res.emailLower } : { shared: false }
        );
        sweepCtx.pendingRepoEmails.set(head.commonDir, repoPromise);
        return (await probe).emailLower;
      }

      // Repo varies across worktrees: deduplicate identical checkout keys only.
      let inflightCheckout = sweepCtx.pendingCheckoutEmails.get(checkoutKey);
      if (inflightCheckout === undefined) {
        inflightCheckout = this.fetchAndCacheUserEmail(git, path, head, envFp, priorWatchedPaths).then((r) => r.emailLower);
        sweepCtx.pendingCheckoutEmails.set(checkoutKey, inflightCheckout);
      }
      return inflightCheckout;
    }

    return (await this.fetchAndCacheUserEmail(git, path, head, envFp, priorWatchedPaths)).emailLower;
  }

  private async fetchAndCacheUserEmail(
    git: GitExec,
    path: string,
    head: VerifiedCommitHead,
    envFp: string,
    priorWatchedPaths: ReadonlySet<string>
  ): Promise<{ shared: boolean; emailLower: string | undefined }> {
    const preWallMs = wallClockMs();
    const preStartNs = BigInt(Math.floor(preWallMs * 1_000_000));
    const preCandidateSet = new Set<string>([
      ...standardConfigCandidates(head.commonDir, head.gitDir),
      ...priorWatchedPaths
    ]);
    const [preBaseObserved, preHead] = await Promise.all([
      Promise.all([...preCandidateSet].map((filePath) => snapshotWatchedFile(filePath, preWallMs))),
      readLiveHeadRef(head.gitDir)
    ]);

    const config = await readScopedConfiguration(git, path);
    if (config === null) {
      return { shared: false, emailLower: await readRawUserEmail(git, path) };
    }

    const raw = config.values.get("user.email")?.at(-1);
    const trimmed = raw === undefined || raw === null ? "" : raw.trim().toLowerCase();
    const emailLower = trimmed === "" ? undefined : trimmed;

    // Require either an observed global config origin or a repo/worktree-scoped
    // user.email (which outranks global), so creating a missing global config
    // under an opaque GitExec env cannot silently supersede a cached answer.
    const hasGlobalOrigin = config.entries.some((entry) => entry.scope === "global");
    const lastEmailEntry = config.entries.filter((entry) => entry.key === "user.email").at(-1);
    const emailOutranksGlobal =
      lastEmailEntry !== undefined &&
      (lastEmailEntry.scope === "local" || lastEmailEntry.scope === "worktree");
    if (!hasGlobalOrigin && !emailOutranksGlobal) {
      return { shared: false, emailLower };
    }

    // Confirm pre-snapshotted config files did not change concurrently while `git config` ran.
    if (preBaseObserved.some((obs) => obs === null)) {
      return { shared: false, emailLower };
    }
    const validPreObserved = preBaseObserved as ObservedWatchedFile[];
    const validPreSnaps = validPreObserved.map((obs) => obs.snap);
    const preFileIds = new Set<string>();
    for (const obs of validPreObserved) {
      if (obs.fileId !== null) preFileIds.add(obs.fileId);
    }
    if (!(await allWatchedFilesMatch(validPreSnaps))) {
      return { shared: false, emailLower };
    }

    const [variesAcrossWorktrees, collectedFiles] = await Promise.all([
      canConfigVaryAcrossWorktrees(config, path, { isRelevantKey: isIdentityConfigKey }),
      collectWatchedConfigFiles(config, path, { isRelevantKey: isIdentityConfigKey })
    ]);
    if (collectedFiles === null) {
      return { shared: false, emailLower };
    }

    const observedFileOrigins = new Set<string>();
    for (const entry of config.entries) {
      if (entry.origin.startsWith("file:")) {
        observedFileOrigins.add(resolve(path, entry.origin.slice("file:".length)));
      }
    }

    const watchedPathSet = new Set<string>([
      ...collectedFiles,
      ...standardConfigCandidates(head.commonDir, variesAcrossWorktrees ? head.gitDir : null)
    ]);
    const postWallMs = wallClockMs();
    const watchedObserved = await Promise.all(
      [...watchedPathSet].map((filePath) => snapshotWatchedFile(filePath, postWallMs))
    );
    if (watchedObserved.some((obs) => obs === null)) {
      return { shared: false, emailLower };
    }
    const validWatched = watchedObserved as ObservedWatchedFile[];

    // Close the TOCTOU window for newly-discovered files that were not in
    // `preCandidateSet`: refuse to cache if a file that contributed config
    // vanished or if a newly-discovered file was modified/created at or after
    // `readScopedConfiguration` started (within coarse-FS timestamp slack).
    // Recognize symlinked repo-path aliases by underlying `dev:ino`, while
    // retaining every watched path so symlinked-directory retargets invalidate.
    const mutationCutoffNs = preStartNs - COARSE_FS_CLOCK_SLACK_NS;
    for (const obs of validWatched) {
      const wasPreSnapshotted =
        preCandidateSet.has(obs.snap.path) ||
        (obs.fileId !== null && preFileIds.has(obs.fileId));
      if (wasPreSnapshotted) continue;
      if (obs.snap.statVersion === null && observedFileOrigins.has(obs.snap.path)) {
        return { shared: false, emailLower };
      }
      if (obs.latestChangeNs !== null && obs.latestChangeNs >= mutationCutoffNs) {
        return { shared: false, emailLower };
      }
    }

    // Re-check pre-snapshots after collecting includes so a late mutation is never cached.
    if (!(await allWatchedFilesMatch(validPreSnaps))) {
      return { shared: false, emailLower };
    }

    const fact: EmailFact = {
      emailLower,
      envFingerprint: envFp,
      watchedFiles: validWatched.map((obs) => obs.snap)
    };
    if (!variesAcrossWorktrees) {
      lruSet(this.repoEmailFacts, head.commonDir, fact, MAX_REPO_EMAIL_FACTS);
      return { shared: true, emailLower };
    }

    // Checkout-local identity can depend on `includeIf.onbranch:`; refuse to
    // cache under `head.headRef` if HEAD switched branches before or during `git config`.
    if (!preHead.ok || preHead.headRef !== head.headRef) {
      return { shared: false, emailLower };
    }
    const postHead = await readLiveHeadRef(head.gitDir);
    if (!postHead.ok || postHead.headRef !== head.headRef) {
      return { shared: false, emailLower };
    }
    lruSet(this.checkoutEmailFacts, this.checkoutEmailKey(path, head), fact, MAX_CHECKOUT_EMAIL_FACTS);
    return { shared: false, emailLower };
  }

  /** Uncached checkout-local Git query used when FS verification fails closed. */
  async readFallback(git: GitExec, path: string, sinceMs: number): Promise<string | undefined> {
    const since = new Date(sinceMs).toISOString();
    const log = await git(
      // %ae, not the mailmapped %aE: it is compared with the raw user.email.
      ["log", `--since=${since}`, "--max-count=2000", "--format=%ae%x09%aI", "HEAD"],
      path,
      NO_OPTIONAL_LOCKS
    );
    if (!log.ok || log.value.exitCode !== 0) return undefined;
    const rows = log.value.stdout.split("\n").filter((row) => row !== "");
    if (rows.length === 0) return undefined;
    const me = await readRawUserEmail(git, path);
    if (me === undefined) return undefined;
    for (const row of rows) {
      const [author, at] = row.split("\t");
      // `--since` filters by commit date; a rebased or amended old commit can
      // carry an author date outside the window, which is not recent work.
      if (author?.trim().toLowerCase() !== me || at === undefined) continue;
      const authoredAt = Date.parse(at.trim());
      // Newest first by commit date, so the first of yours in the window wins.
      if (Number.isFinite(authoredAt) && authoredAt >= sinceMs) return at.trim();
    }
    return undefined;
  }
}
