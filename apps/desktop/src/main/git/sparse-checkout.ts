import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  LARGE_CHECKOUT_INDEX_ENTRIES,
  canonicalizeConeDirectories,
  classifyCheckoutCost,
  createConeMatcher,
  err,
  formatCheckoutCostSummary,
  normalizeConeDirectory,
  ok,
  parseSparseCheckoutPatterns,
  type CheckoutCostEvidence,
  type PwrGitError,
  type Result,
  type SparseCheckoutAction,
  type SparseCheckoutApplyRequest,
  type SparseCheckoutApplyResult,
  type SparseCheckoutConfigScope,
  type SparseCheckoutDirtyPath,
  type SparseCheckoutIgnoredRisk,
  type SparseCheckoutIssue,
  type SparseCheckoutMode,
  type SparseCheckoutPlan,
  type SparseCheckoutStatus,
  type SparseDirectoryEntry,
  type SparseDirectoryListing
} from "@pwrgit/shared";
import { nestedWorktreeExcludes } from "@pwrgit/mcp-server/nested-worktrees";
import {
  NO_OPTIONAL_LOCKS,
  activeGitPath,
  execGit,
  requireExit0,
  type GitExec
} from "./dugite";
import { CheckoutCostTracker, readGitIndexHeader } from "./checkout-cost";

export type SparseWorktreeTarget = {
  id: string;
  path: string;
  branch: string;
  isPrimary: boolean;
  siblingWorktreePaths: string[];
};

export type SparseCheckoutOptions = {
  costTracker?: CheckoutCostTracker;
  /** Override sparse-index capability detection in tests. */
  sparseIndexSupported?: boolean;
};

type ParsedSparseConfig = {
  sparseCheckout: boolean;
  sparseCheckoutScope: SparseCheckoutConfigScope;
  sparseCheckoutCone: boolean | null;
  indexSparse: boolean;
  worktreeConfig: boolean;
};

type ParsedPorcelainEntry =
  | { kind: "unmerged"; path: string }
  | { kind: "changed"; x: string; y: string; path: string; origPath?: string }
  | { kind: "untracked"; path: string; isDir: boolean }
  | { kind: "ignored"; path: string; isDir: boolean };

const MAX_DIR_LIST_LIMIT = 500;
const DEFAULT_DIR_LIST_LIMIT = 200;
const MAX_SAMPLE_PATHS = 50;
const CAT_FILE_BATCH_SIZE = 500;
const MAX_IGNORED_ANCESTOR_PROBES = 5_000;
const NESTED_EXCLUDE_PREFIX = ":(exclude,top,literal)";

const sparseIndexSupportByExec = new WeakMap<GitExec, boolean>();
let sparseIndexSupportByBinary: { path: string; supported: boolean } | null = null;

function parseGitBool(raw: string): boolean | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on" || lower === "1") {
    return true;
  }
  if (lower === "false" || lower === "no" || lower === "off" || lower === "0") {
    return false;
  }
  return null;
}

function normalizeScope(raw: string): SparseCheckoutConfigScope {
  const lower = raw.trim().toLowerCase();
  if (lower === "worktree") return "worktree";
  if (lower === "local") return "local";
  if (lower === "global" || lower === "system" || lower === "command") {
    return "global";
  }
  return "none";
}

async function readSparseConfig(
  git: GitExec,
  cwd: string
): Promise<Result<ParsedSparseConfig>> {
  const res = await git(
    [
      "config",
      "--show-scope",
      "--get-regexp",
      "^(core\\.sparsecheckout|core\\.sparsecheckoutcone|index\\.sparse|extensions\\.worktreeconfig)$"
    ],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!res.ok) return res;
  // `git config --get-regexp` exits 1 when no keys match; that is a normal
  // full checkout with no sparse config keys set.
  if (res.value.exitCode !== 0 && res.value.exitCode !== 1) {
    const failed = requireExit0(res.value, ["config", "--get-regexp"]);
    if (!failed.ok) return failed;
  }

  let sparseCheckout = false;
  let sparseCheckoutScope: SparseCheckoutConfigScope = "none";
  let sparseCheckoutCone: boolean | null = null;
  let indexSparse = false;
  let worktreeConfig = false;

  for (const line of res.value.stdout.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const scope = normalizeScope(line.slice(0, tab));
    const rest = line.slice(tab + 1);
    const space = rest.indexOf(" ");
    const key = (space === -1 ? rest : rest.slice(0, space)).toLowerCase();
    const rawValue = space === -1 ? "true" : rest.slice(space + 1);
    const bool = parseGitBool(rawValue);
    if (bool === null) continue;

    if (key === "core.sparsecheckout") {
      sparseCheckout = bool;
      sparseCheckoutScope = scope;
    } else if (key === "core.sparsecheckoutcone") {
      sparseCheckoutCone = bool;
    } else if (key === "index.sparse") {
      indexSparse = bool;
    } else if (key === "extensions.worktreeconfig") {
      worktreeConfig = bool;
    }
  }

  return ok({
    sparseCheckout,
    sparseCheckoutScope,
    sparseCheckoutCone,
    indexSparse,
    worktreeConfig
  });
}

/**
 * Detect `--sparse-index` support from `git sparse-checkout set -h` rather than
 * parsing a version string (matching PwrGit's feature-probe rule).
 */
export async function probeSparseIndexSupport(
  git: GitExec,
  cwd: string
): Promise<boolean> {
  if (git === execGit) {
    const bin = activeGitPath();
    if (sparseIndexSupportByBinary !== null && sparseIndexSupportByBinary.path === bin) {
      return sparseIndexSupportByBinary.supported;
    }
    const res = await git(["sparse-checkout", "set", "-h"], cwd, {
      env: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }
    });
    const text = res.ok ? `${res.value.stdout}\n${res.value.stderr}` : "";
    const supported =
      text.includes("--[no-]sparse-index") || text.includes("--sparse-index");
    sparseIndexSupportByBinary = { path: bin, supported };
    return supported;
  }

  const cached = sparseIndexSupportByExec.get(git);
  if (cached !== undefined) return cached;
  const res = await git(["sparse-checkout", "set", "-h"], cwd, {
    env: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }
  });
  const text = res.ok ? `${res.value.stdout}\n${res.value.stderr}` : "";
  const supported =
    text.includes("--[no-]sparse-index") || text.includes("--sparse-index");
  sparseIndexSupportByExec.set(git, supported);
  return supported;
}

async function resolveHead(git: GitExec, cwd: string): Promise<string | null> {
  const res = await git(
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!res.ok || res.value.exitCode !== 0) return null;
  const sha = res.value.stdout.trim();
  return sha.length > 0 ? sha : null;
}

async function resolveSparseCheckoutFile(
  git: GitExec,
  cwd: string
): Promise<string | null> {
  const res = await git(
    ["rev-parse", "--git-path", "info/sparse-checkout"],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!res.ok || res.value.exitCode !== 0) return null;
  const raw = res.value.stdout.trim();
  if (raw.length === 0) return null;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}

function assessCost(
  worktree: SparseWorktreeTarget,
  tracker?: CheckoutCostTracker
): CheckoutCostEvidence {
  if (tracker !== undefined) {
    return tracker.assess(worktree.id, worktree.path);
  }
  const header = readGitIndexHeader(worktree.path);
  return classifyCheckoutCost({
    indexEntries: header?.entries ?? null,
    indexBytes: header?.bytes ?? null,
    lastStatusDurationMs: null
  });
}

/**
 * Cheap 1-spawn check for whether `extensions.worktreeConfig` is already
 * enabled in this repository, used to decide repository vs worktree lock scope
 * without running a full `inspectSparseCheckout` before acquiring the lock.
 */
export async function isWorktreeConfigEnabled(
  git: GitExec,
  cwd: string
): Promise<boolean> {
  const res = await git(
    ["config", "--bool", "extensions.worktreeConfig"],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  return res.ok && res.value.exitCode === 0 && res.value.stdout.trim() === "true";
}

/**
 * Inspect one worktree's sparse-checkout state, cone directories (or legacy
 * non-cone patterns), sparse-index status, worktree-config isolation, and cheap
 * checkout-cost evidence without scanning the working tree.
 */
export async function inspectSparseCheckout(
  git: GitExec,
  worktree: SparseWorktreeTarget,
  options: SparseCheckoutOptions = {}
): Promise<Result<SparseCheckoutStatus>> {
  const [configRes, head, sparseIndexSupported] = await Promise.all([
    readSparseConfig(git, worktree.path),
    resolveHead(git, worktree.path),
    options.sparseIndexSupported !== undefined
      ? Promise.resolve(options.sparseIndexSupported)
      : probeSparseIndexSupport(git, worktree.path)
  ]);

  if (!configRes.ok) return configRes;
  const cfg = configRes.value;
  const cost = assessCost(worktree, options.costTracker);
  const siblingWorktreeCount = worktree.siblingWorktreePaths.length;

  let mode: SparseCheckoutMode = "full";
  let cones: string[] = [];
  let legacyPatterns: string[] = [];
  let warning: string | undefined;

  if (cfg.sparseCheckout) {
    const [sparseFilePath, listRes] = await Promise.all([
      resolveSparseCheckoutFile(git, worktree.path),
      git(["-c", "core.quotePath=false", "sparse-checkout", "list"], worktree.path, {
        env: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }
      })
    ]);

    let fileContent: string | null = null;
    if (sparseFilePath !== null && existsSync(sparseFilePath)) {
      try {
        fileContent = readFileSync(sparseFilePath, "utf8");
      } catch {
        fileContent = null;
      }
    }

    const gitDisabledCone =
      listRes.ok && /disabling cone pattern matching/i.test(listRes.value.stderr);

    const parsedFile =
      fileContent !== null ? parseSparseCheckoutPatterns(fileContent) : null;

    if (
      cfg.sparseCheckoutCone === false ||
      gitDisabledCone ||
      (parsedFile !== null && !parsedFile.isCone)
    ) {
      mode = "non_cone";
      legacyPatterns =
        parsedFile !== null && !parsedFile.isCone
          ? parsedFile.rawPatterns
          : listRes.ok && listRes.value.exitCode === 0
            ? listRes.value.stdout
                .split(/\r?\n/)
                .map((line) => line.trimEnd())
                .filter((line) => line.length > 0)
            : [];
      warning =
        "This worktree uses legacy non-cone sparse-checkout patterns. PwrGit will not convert them unless you explicitly choose to replace them or restore a full checkout.";
    } else {
      mode = "cone";
      if (parsedFile !== null && parsedFile.isCone) {
        cones = parsedFile.cones;
      } else if (listRes.ok && listRes.value.exitCode === 0) {
        const listed = listRes.value.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        const canonical = canonicalizeConeDirectories(listed);
        cones = canonical.ok ? canonical.cones : [];
      }
      if (
        cfg.sparseCheckoutScope === "local" &&
        !cfg.worktreeConfig &&
        siblingWorktreeCount > 0
      ) {
        warning =
          "Sparse checkout is currently stored in shared repository config rather than worktree config. Applying a change here enables per-worktree config so sibling worktrees stay isolated.";
      }
    }
  }

  return ok({
    worktreeId: worktree.id,
    worktreePath: worktree.path,
    isPrimary: worktree.isPrimary,
    branch: worktree.branch,
    head,
    mode,
    cones,
    legacyPatterns,
    sparseIndexEnabled: cfg.sparseCheckout && cfg.indexSparse,
    sparseIndexSupported,
    worktreeConfigEnabled: cfg.worktreeConfig,
    configScope: cfg.sparseCheckoutScope,
    siblingWorktreeCount,
    cost,
    ...(warning === undefined ? {} : { warning })
  });
}

/**
 * List immediate child directories under `parentDir` from `HEAD` via a single
 * non-recursive `git ls-tree -d` call (O(immediate children), zero filesystem walk).
 */
export async function listSparseDirectories(
  git: GitExec,
  worktreeId: string,
  worktreePath: string,
  options: { parentDir?: string; query?: string; limit?: number } = {}
): Promise<Result<SparseDirectoryListing>> {
  const rawParent = options.parentDir ?? "";
  let parentDir = "";
  if (rawParent.length > 0) {
    const normalized = normalizeConeDirectory(rawParent);
    if (normalized === null) {
      return err({
        kind: "validation",
        code: "invalid_directory",
        message: `Invalid directory path: "${rawParent}"`
      });
    }
    parentDir = normalized;
  }

  const head = await resolveHead(git, worktreePath);
  if (head === null) {
    return ok({
      worktreeId,
      parentDir,
      head: null,
      entries: [],
      total: 0,
      truncated: false
    });
  }

  const args =
    parentDir.length === 0
      ? ["ls-tree", "-d", "-z", "--name-only", head]
      : ["ls-tree", "-d", "-z", "--name-only", head, "--", `${parentDir}/`];

  const listed = await git(args, worktreePath, NO_OPTIONAL_LOCKS);
  if (!listed.ok) return listed;
  const checked = requireExit0(listed.value, ["ls-tree"]);
  if (!checked.ok) return checked;

  const query = options.query?.trim().toLowerCase() ?? "";
  const limit = Math.max(
    1,
    Math.min(MAX_DIR_LIST_LIMIT, Math.trunc(options.limit ?? DEFAULT_DIR_LIST_LIMIT))
  );

  const all: SparseDirectoryEntry[] = [];
  for (const token of checked.value.stdout.split("\0")) {
    if (token.length === 0) continue;
    const path = token.replace(/^\/+|\/+$/g, "");
    if (path.length === 0) continue;
    // Defensive guard against listing `parentDir` itself.
    if (path === parentDir) continue;
    const slash = path.lastIndexOf("/");
    const name = slash === -1 ? path : path.slice(slash + 1);
    if (
      query.length > 0 &&
      !name.toLowerCase().includes(query) &&
      !path.toLowerCase().includes(query)
    ) {
      continue;
    }
    all.push({ path, name });
  }

  all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ok({
    worktreeId,
    parentDir,
    head,
    entries: all.slice(0, limit),
    total: all.length,
    truncated: all.length > limit
  });
}

/**
 * Parse NUL-delimited `git status --porcelain=v2 -z` output, including rename
 * records (`2 `) that carry an extra NUL-terminated `origPath` field.
 */
export function parsePorcelainV2Z(stdout: string): ParsedPorcelainEntry[] {
  const tokens = stdout.split("\0");
  const entries: ParsedPorcelainEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) continue;
    if (token.startsWith("# ")) continue;

    if (token.startsWith("1 ")) {
      // `1 XY sub mH mI mW hH hI path` — 8 space-separated fields before path.
      const path = nthSpaceRemainder(token, 8);
      if (path !== null) {
        entries.push({
          kind: "changed",
          x: token[2] ?? ".",
          y: token[3] ?? ".",
          path
        });
      }
      continue;
    }

    if (token.startsWith("2 ")) {
      // `2 XY sub mH mI mW hH hI Xscore path\0origPath`
      const path = nthSpaceRemainder(token, 9);
      const origPath = tokens[i + 1];
      i += 1;
      if (path !== null) {
        entries.push({
          kind: "changed",
          x: token[2] ?? ".",
          y: token[3] ?? ".",
          path,
          ...(origPath !== undefined && origPath.length > 0 ? { origPath } : {})
        });
      }
      continue;
    }

    if (token.startsWith("u ")) {
      // `u XY sub m1 m2 m3 mW h1 h2 h3 path` — 10 space-separated fields before path.
      const path = nthSpaceRemainder(token, 10);
      if (path !== null) {
        entries.push({ kind: "unmerged", path });
      }
      continue;
    }

    if (token.startsWith("? ")) {
      const raw = token.slice(2);
      const isDir = raw.endsWith("/");
      entries.push({
        kind: "untracked",
        path: isDir ? raw.slice(0, -1) : raw,
        isDir
      });
      continue;
    }

    if (token.startsWith("! ")) {
      const raw = token.slice(2);
      const isDir = raw.endsWith("/");
      entries.push({
        kind: "ignored",
        path: isDir ? raw.slice(0, -1) : raw,
        isDir
      });
    }
  }

  return entries;
}

function nthSpaceRemainder(line: string, spacesBeforePath: number): string | null {
  let index = 0;
  for (let count = 0; count < spacesBeforePath; count += 1) {
    index = line.indexOf(" ", index);
    if (index === -1) return null;
    index += 1;
  }
  return line.slice(index);
}

function ancestorDirectories(relPath: string, isDir: boolean): string[] {
  const clean = relPath.replace(/^\/+|\/+$/g, "");
  if (clean.length === 0) return [];
  const parts = clean.split("/");
  const depth = isDir ? parts.length : parts.length - 1;
  const result: string[] = [];
  for (let i = 1; i <= depth; i += 1) {
    result.push(parts.slice(0, i).join("/"));
  }
  return result;
}

async function trackedDirectoriesInHead(
  git: GitExec,
  cwd: string,
  head: string,
  candidates: readonly string[]
): Promise<Result<Set<string>>> {
  const unique = [...new Set(candidates)].filter(
    (dir) => dir.length > 0 && !/[\r\n\0]/.test(dir)
  );
  if (unique.length === 0) return ok(new Set());
  // Use `cat-file --batch-check` in bounded stdin chunks instead of `ls-tree -d`
  // because `ls-tree -d` silently suppresses a parent directory when a deeper
  // nonexistent child path is also passed in the same pathspec list.
  const found = new Set<string>();
  for (let offset = 0; offset < unique.length; offset += CAT_FILE_BATCH_SIZE) {
    const batch = unique.slice(offset, offset + CAT_FILE_BATCH_SIZE);
    const input = `${batch.map((dir) => `${head}:${dir}`).join("\n")}\n`;
    const res = await git(["cat-file", "--batch-check=%(objecttype)"], cwd, {
      env: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      input
    });
    if (!res.ok) return res;
    const checked = requireExit0(res.value, ["cat-file", "--batch-check"]);
    if (!checked.ok) return checked;
    const lines = checked.value.stdout.split(/\r?\n/);
    for (let i = 0; i < batch.length; i += 1) {
      if (lines[i]?.trim() === "tree") {
        found.add(batch[i]!);
      }
    }
  }
  return ok(found);
}

function relativeDirsFromNestedExcludes(excludes: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const spec of excludes) {
    if (!spec.startsWith(NESTED_EXCLUDE_PREFIX)) continue;
    const normalized = normalizeConeDirectory(
      spec.slice(NESTED_EXCLUDE_PREFIX.length)
    );
    if (normalized !== null) dirs.push(normalized);
  }
  return dirs;
}

function nestedSiblingRelativeDirs(
  worktreePath: string,
  siblingWorktreePaths: readonly string[]
): string[] {
  if (siblingWorktreePaths.length === 0) return [];
  let canonicalSelf: string;
  try {
    canonicalSelf = realpathSync.native(worktreePath);
  } catch {
    canonicalSelf = worktreePath;
  }
  const nested: string[] = [];
  for (const sibling of siblingWorktreePaths) {
    let canonicalSibling: string;
    try {
      canonicalSibling = realpathSync.native(sibling);
    } catch {
      canonicalSibling = sibling;
    }
    const rel = relative(canonicalSelf, canonicalSibling);
    if (
      rel.length === 0 ||
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel)
    ) {
      continue;
    }
    const posixRel = rel.split(sep).join("/");
    const normalized = normalizeConeDirectory(posixRel);
    if (normalized !== null) nested.push(normalized);
  }
  return nested;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function emptyIgnoredRisk(): SparseCheckoutIgnoredRisk {
  return {
    directories: [],
    samplePaths: [],
    totalIgnoredEntries: 0,
    truncated: false,
    willDeleteIgnored: false
  };
}

function computePlanFingerprint(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function formatSparseStdinLine(cone: string): string {
  // `git sparse-checkout set --stdin` runs `unquote_c_style` whenever a line
  // starts with `"`, so quote any leading-quote cone path to preserve it.
  if (cone.startsWith('"')) {
    return `"${cone.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return cone;
}

/**
 * Dry-run / review a sparse-checkout cone change or full-checkout restore for
 * one worktree, checking dirty regions, staged/unstaged/untracked/unmerged
 * files, nested linked worktrees, legacy non-cone definitions, and Git's
 * deletion of ignored files inside dropped tracked directories.
 */
export async function planSparseCheckout(
  git: GitExec,
  worktree: SparseWorktreeTarget,
  action: SparseCheckoutAction,
  options: SparseCheckoutOptions = {}
): Promise<Result<SparseCheckoutPlan>> {
  const res = await planSparseCheckoutWithStatus(git, worktree, action, options);
  return res.ok ? ok(res.value.plan) : res;
}

async function planSparseCheckoutWithStatus(
  git: GitExec,
  worktree: SparseWorktreeTarget,
  action: SparseCheckoutAction,
  options: SparseCheckoutOptions = {}
): Promise<Result<{ plan: SparseCheckoutPlan; status: SparseCheckoutStatus }>> {
  const inspected = await inspectSparseCheckout(git, worktree, options);
  if (!inspected.ok) return inspected;
  const status = inspected.value;

  let targetMode: "cone" | "full";
  let targetCones: string[] = [];
  let subsumedCones: Array<{ path: string; coveredBy: string }> = [];
  let willUseSparseIndex = false;

  if (action.kind === "disable") {
    targetMode = "full";
  } else {
    targetMode = "cone";
    const canonical = canonicalizeConeDirectories(action.directories);
    if (!canonical.ok) {
      return err({
        kind: "validation",
        code: "invalid_cone_directory",
        message: `Invalid cone directory path${canonical.invalid.length === 1 ? "" : "s"}: ${canonical.invalid.join(", ")}`
      });
    }
    targetCones = canonical.cones;
    subsumedCones = canonical.subsumed;
    willUseSparseIndex =
      status.sparseIndexSupported && (action.sparseIndex ?? true);
  }

  const currentMatcher = createConeMatcher(status.cones);
  const targetMatcher = createConeMatcher(targetCones);

  const addedCones =
    targetMode === "cone"
      ? targetCones.filter(
          (cone) =>
            status.mode !== "cone" ||
            currentMatcher.coverageForDirectory(cone) !== "included"
        )
      : [];
  const removedCones =
    targetMode === "cone" && status.mode === "cone"
      ? status.cones.filter(
          (cone) => targetMatcher.coverageForDirectory(cone) !== "included"
        )
      : [];

  const isNoOp =
    (targetMode === "full" && status.mode === "full") ||
    (targetMode === "cone" &&
      status.mode === "cone" &&
      sameStringList(status.cones, targetCones) &&
      status.sparseIndexEnabled === willUseSparseIndex);

  const requiresLegacyConversionConfirm =
    status.mode === "non_cone" && targetMode === "cone";

  const blockers: SparseCheckoutIssue[] = [];
  const warnings: SparseCheckoutIssue[] = [];
  const dirtyOutsideTarget: SparseCheckoutDirtyPath[] = [];

  // Any non-noop cone apply invokes `unpack_trees`, which removes ignored files
  // inside any excluded tracked directory currently on disk (even when adding
  // a new cone). Gather status + ignored entries in a single `git status` pass
  // unless the active index exceeds the large-checkout threshold.
  const mayDeleteIgnored =
    targetMode === "cone" && !isNoOp && status.head !== null;
  const isHugeCheckout =
    status.cost.indexEntries !== null &&
    status.cost.indexEntries >= LARGE_CHECKOUT_INDEX_ENTRIES;
  const includeIgnoredInStatus = mayDeleteIgnored && !isHugeCheckout;

  // Read live status without optional locks so planning never contends with
  // other Git readers and never walks into nested agent worktrees.
  const liveNestedExcludes = await nestedWorktreeExcludes(worktree.path);
  const nestedExcludes =
    liveNestedExcludes.length === 0 ? [] : ["--", ...liveNestedExcludes];
  const baseStatusArgs = [
    "status",
    "--porcelain=v2",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none"
  ];

  let statusStdout = "";
  let ignoredScanFailed = false;
  if (includeIgnoredInStatus) {
    const combinedRes = await git(
      [...baseStatusArgs, "--ignored=matching", ...nestedExcludes],
      worktree.path,
      NO_OPTIONAL_LOCKS
    );
    if (combinedRes.ok && combinedRes.value.exitCode === 0) {
      statusStdout = combinedRes.value.stdout;
    } else {
      // Fail safe on ignored-file verification while still inspecting dirty state.
      ignoredScanFailed = true;
      const fallbackRes = await git(
        [...baseStatusArgs, ...nestedExcludes],
        worktree.path,
        NO_OPTIONAL_LOCKS
      );
      if (!fallbackRes.ok) return fallbackRes;
      const checkedFallback = requireExit0(fallbackRes.value, ["status"]);
      if (!checkedFallback.ok) return checkedFallback;
      statusStdout = checkedFallback.value.stdout;
    }
  } else {
    const statusRes = await git(
      [...baseStatusArgs, ...nestedExcludes],
      worktree.path,
      NO_OPTIONAL_LOCKS
    );
    if (!statusRes.ok) return statusRes;
    const checkedStatus = requireExit0(statusRes.value, ["status"]);
    if (!checkedStatus.ok) return checkedStatus;
    statusStdout = checkedStatus.value.stdout;
  }

  const porcelain = parsePorcelainV2Z(statusStdout);
  const unmergedPaths: string[] = [];
  const stagedOutside: string[] = [];
  const unstagedDeletedOutside: string[] = [];
  const unstagedModifiedOutside: string[] = [];
  const untrackedOutside: string[] = [];
  const ignoredEntries: Extract<ParsedPorcelainEntry, { kind: "ignored" }>[] = [];
  let restorePreservedDirtyCount = 0;

  for (const entry of porcelain) {
    if (entry.kind === "ignored") {
      ignoredEntries.push(entry);
      continue;
    }

    if (entry.kind === "unmerged") {
      unmergedPaths.push(entry.path);
      dirtyOutsideTarget.push({
        path: entry.path,
        category: "unmerged",
        effect: "blocked_unmerged"
      });
      continue;
    }

    if (targetMode === "full") {
      if (entry.kind === "changed" || entry.kind === "untracked") {
        restorePreservedDirtyCount += 1;
      }
      continue;
    }

    // targetMode === "cone"
    if (entry.kind === "untracked") {
      const outside = entry.isDir
        ? targetMatcher.coverageForDirectory(entry.path) === "excluded"
        : !targetMatcher.isPathInCone(entry.path);
      if (outside) {
        untrackedOutside.push(entry.isDir ? `${entry.path}/` : entry.path);
        dirtyOutsideTarget.push({
          path: entry.isDir ? `${entry.path}/` : entry.path,
          category: "untracked",
          effect: "kept_on_disk_expands_index"
        });
      }
      continue;
    }

    if (entry.kind === "changed") {
      const pathOutside = !targetMatcher.isPathInCone(entry.path);
      const origOutside =
        entry.origPath !== undefined && !targetMatcher.isPathInCone(entry.origPath);
      if (!pathOutside && !origOutside) continue;

      if (entry.x !== "." && entry.x !== "?") {
        const stagedPath = pathOutside ? entry.path : entry.origPath!;
        stagedOutside.push(stagedPath);
        dirtyOutsideTarget.push({
          path: stagedPath,
          category: "staged",
          effect: "staged_hidden_from_disk"
        });
      }
      // Worktree-vs-index changes (`entry.y`) always belong to `entry.path`,
      // never to a rename's `origPath`.
      if (pathOutside) {
        if (entry.y === "D") {
          unstagedDeletedOutside.push(entry.path);
          dirtyOutsideTarget.push({
            path: entry.path,
            category: "unstaged_deleted",
            effect: "unstaged_deletion_wiped"
          });
        } else if (entry.y !== "." && entry.y !== "?") {
          unstagedModifiedOutside.push(entry.path);
          dirtyOutsideTarget.push({
            path: entry.path,
            category: "unstaged_modified",
            effect: "kept_on_disk_expands_index"
          });
        }
      }
    }
  }

  if (unmergedPaths.length > 0) {
    blockers.push({
      code: "unmerged_paths",
      message:
        "Resolve merge or rebase conflicts before changing sparse checkout.",
      paths: unmergedPaths.slice(0, MAX_SAMPLE_PATHS)
    });
  }

  if (stagedOutside.length > 0) {
    blockers.push({
      code: "staged_outside_cone",
      message:
        "Staged changes exist outside the selected folders. Commit, unstage, or include their folders so Git does not remove staged files from disk and expand the sparse index.",
      paths: stagedOutside.slice(0, MAX_SAMPLE_PATHS)
    });
  }

  if (unstagedDeletedOutside.length > 0) {
    blockers.push({
      code: "unstaged_deletion_outside_cone",
      message:
        "Unstaged file deletions exist outside the selected folders. Applying sparse checkout would mark them skip-worktree and lose those deletions. Restore, stage, or include their folders first.",
      paths: unstagedDeletedOutside.slice(0, MAX_SAMPLE_PATHS)
    });
  }

  // Protect nested linked worktrees (both indexed in SQLite and live on disk
  // in `.git/worktrees`) living inside tracked directories being removed.
  if (targetMode === "cone" && status.head !== null) {
    const nestedRelDirs = [
      ...new Set([
        ...nestedSiblingRelativeDirs(
          worktree.path,
          worktree.siblingWorktreePaths
        ),
        ...relativeDirsFromNestedExcludes(liveNestedExcludes)
      ])
    ]
      .filter((dir) => targetMatcher.coverageForDirectory(dir) === "excluded")
      .sort();
    if (nestedRelDirs.length > 0) {
      const candidateAncestors = nestedRelDirs.flatMap((dir) =>
        ancestorDirectories(dir, true)
      );
      const trackedRes = await trackedDirectoriesInHead(
        git,
        worktree.path,
        status.head,
        candidateAncestors
      );
      if (!trackedRes.ok) return trackedRes;
      const tracked = trackedRes.value;
      const blockedNested = nestedRelDirs.filter((dir) =>
        ancestorDirectories(dir, true).some(
          (anc) =>
            tracked.has(anc) &&
            targetMatcher.coverageForDirectory(anc) === "excluded"
        )
      );
      if (blockedNested.length > 0) {
        blockers.push({
          code: "nested_worktree_outside_cone",
          message:
            "A linked worktree is nested inside a tracked folder being removed from the cone. Include its parent folder or move the nested worktree first.",
          paths: blockedNested
        });
      }
    }
  }

  if (unstagedModifiedOutside.length > 0) {
    warnings.push({
      code: "dirty_outside_cone",
      message:
        "Unstaged edits outside the selected folders are kept on disk so your work is preserved, but files outside the cone force Git to expand the sparse index.",
      paths: unstagedModifiedOutside.slice(0, MAX_SAMPLE_PATHS)
    });
  }

  if (untrackedOutside.length > 0) {
    warnings.push({
      code: "untracked_outside_cone",
      message:
        "Untracked files outside the selected folders are kept on disk, but leaving them outside the cone forces Git to expand the sparse index.",
      paths: untrackedOutside.slice(0, MAX_SAMPLE_PATHS)
    });
  }

  if (requiresLegacyConversionConfirm) {
    warnings.push({
      code: "legacy_non_cone_conversion",
      message:
        "This worktree currently uses legacy non-cone sparse-checkout rules. Applying cone mode replaces those custom patterns."
    });
  }

  if (targetMode === "cone" && targetCones.length > 0 && status.head !== null) {
    const existingConesRes = await trackedDirectoriesInHead(
      git,
      worktree.path,
      status.head,
      targetCones
    );
    if (!existingConesRes.ok) return existingConesRes;
    const existingCones = existingConesRes.value;
    const missingCones = targetCones.filter((cone) => !existingCones.has(cone));
    if (missingCones.length > 0) {
      warnings.push({
        code: "cone_directory_not_in_head",
        message:
          "Some selected folders do not exist on the current branch HEAD. Git will record them in the cone definition, and their files will appear if they exist on another commit or branch.",
        paths: missingCones.slice(0, MAX_SAMPLE_PATHS)
      });
    }
  }

  if (targetMode === "full" && restorePreservedDirtyCount > 0) {
    warnings.push({
      code: "restore_preserves_local_edits",
      message: `This worktree has ${restorePreservedDirtyCount} local change${restorePreservedDirtyCount === 1 ? "" : "s"}. Restoring a full checkout preserves existing local edits on disk.`
    });
  }

  // Investigate Git's deletion of ignored files inside dropped tracked directories.
  let ignoredRisk = emptyIgnoredRisk();
  const markUnverifiedIgnoredRisk = (code: string, reason: string) => {
    ignoredRisk = {
      directories: [],
      samplePaths: [],
      totalIgnoredEntries: 0,
      truncated: false,
      willDeleteIgnored: true,
      detectionSkippedReason: reason
    };
    warnings.push({ code, message: reason });
  };

  if (mayDeleteIgnored && status.head !== null) {
    if (isHugeCheckout) {
      markUnverifiedIgnoredRisk(
        "ignored_files_removed_large_checkout",
        "Skipped full ignored-file scan to avoid a slow walk on this large checkout. Narrowing removes local gitignored files (such as .env files, caches, or build output) from disk inside hidden folders in this worktree. Tracked files stay safely in Git, but ignored files aren't stored in Git and won't come back if you restore later."
      );
    } else if (ignoredScanFailed) {
      markUnverifiedIgnoredRisk(
        "ignored_files_scan_failed",
        "Could not verify ignored files in folders being hidden from this worktree. Narrowing removes local gitignored files (such as .env files, caches, or build output) from disk inside those folders. Tracked files stay safely in Git, but ignored files aren't stored in Git and won't come back if you restore later."
      );
    } else {
      const outsideIgnored = ignoredEntries.filter((entry) =>
        entry.isDir
          ? targetMatcher.coverageForDirectory(entry.path) === "excluded"
          : !targetMatcher.isPathInCone(entry.path)
      );
      if (outsideIgnored.length > 0) {
        const uniqueAncestors = [
          ...new Set(
            outsideIgnored.flatMap((entry) =>
              ancestorDirectories(entry.path, entry.isDir)
            )
          )
        ];
        if (uniqueAncestors.length > MAX_IGNORED_ANCESTOR_PROBES) {
          markUnverifiedIgnoredRisk(
            "ignored_files_probe_limit_exceeded",
            "Too many ignored directories exist outside the selected folders to verify individually. Narrowing removes local gitignored files (such as .env files, caches, or build output) from disk inside hidden folders in this worktree. Tracked files stay safely in Git, but ignored files aren't stored in Git and won't come back if you restore later."
          );
        } else {
          const trackedAncestorsRes = await trackedDirectoriesInHead(
            git,
            worktree.path,
            status.head,
            uniqueAncestors
          );
          if (!trackedAncestorsRes.ok) {
            markUnverifiedIgnoredRisk(
              "ignored_files_probe_failed",
              "Could not verify which ignored folders live inside tracked folders being hidden from this worktree. Narrowing removes local gitignored files (such as .env files, caches, or build output) from disk inside hidden folders. Tracked files stay safely in Git, but ignored files aren't stored in Git and won't come back if you restore later."
            );
          } else {
            const trackedAncestors = trackedAncestorsRes.value;
            const affectedDirs = new Set<string>();
            const affectedPaths: string[] = [];
            for (const entry of outsideIgnored) {
              const matchingTracked = ancestorDirectories(
                entry.path,
                entry.isDir
              ).find(
                (anc) =>
                  trackedAncestors.has(anc) &&
                  targetMatcher.coverageForDirectory(anc) === "excluded"
              );
              if (matchingTracked !== undefined) {
                affectedDirs.add(matchingTracked);
                affectedPaths.push(entry.isDir ? `${entry.path}/` : entry.path);
              }
            }
            if (affectedPaths.length > 0) {
              const sortedDirs = [...affectedDirs].sort();
              ignoredRisk = {
                directories: sortedDirs.slice(0, MAX_SAMPLE_PATHS),
                samplePaths: affectedPaths.slice(0, MAX_SAMPLE_PATHS),
                totalIgnoredEntries: affectedPaths.length,
                truncated:
                  affectedPaths.length > MAX_SAMPLE_PATHS ||
                  sortedDirs.length > MAX_SAMPLE_PATHS,
                willDeleteIgnored: true
              };
              warnings.push({
                code: "ignored_files_will_be_deleted",
                message:
                  "Local gitignored files inside hidden folders will be removed from disk in this worktree. Tracked files stay safely in Git and come back if you expand or restore a full checkout, but ignored files (such as .env, caches, or build output) aren't stored in Git and cannot be restored by Git once removed.",
                paths: ignoredRisk.samplePaths
              });
            }
          }
        }
      }
    }
  }

  const requiresIgnoredRemovalConfirm =
    targetMode === "cone" && ignoredRisk.willDeleteIgnored;

  const tradeoffs: string[] = [];
  if (status.siblingWorktreeCount > 0) {
    tradeoffs.push(
      `Scoped to this worktree only (${worktree.branch}); ${status.siblingWorktreeCount} other worktree${status.siblingWorktreeCount === 1 ? "" : "s"} in this repository will not be changed.`
    );
  } else {
    tradeoffs.push(`Scoped to this worktree (${worktree.branch}) via per-worktree Git config.`);
  }
  if (targetMode === "cone") {
    tradeoffs.push(
      targetCones.length === 0
        ? "Only files at the repository root will remain checked out; all subdirectories will be removed from disk in this worktree."
        : `Repository root files and ${targetCones.length} selected folder cone${targetCones.length === 1 ? "" : "s"} (plus direct files in their parent folders) will stay checked out.`
    );
    tradeoffs.push(
      willUseSparseIndex
        ? "Git sparse index will be enabled so status and checkout stay fast on large trees."
        : status.sparseIndexSupported
          ? "Git sparse index is turned off for this plan; full index entries will remain expanded."
          : "The active Git runtime does not advertise --sparse-index; cone mode will still narrow working-tree files."
    );
    if (
      status.mode === "full" &&
      status.cost.level === "large"
    ) {
      const summary = formatCheckoutCostSummary(status.cost);
      tradeoffs.push(
        `Initial conversion from a large full checkout${summary ? ` (${summary})` : ""} removes unselected files from disk and can take a while once, after which status becomes much faster.`
      );
    }
    tradeoffs.push("You can expand folders or restore a full checkout anytime.");
  } else {
    tradeoffs.push(
      "Restoring a full checkout materializes every tracked file on this branch in this worktree and disables sparse index here."
    );
    if (status.mode === "cone" && status.cones.length > 0) {
      tradeoffs.push(
        "On very large repositories, a full checkout can make git status and branch switches significantly slower."
      );
    }
  }

  const fingerprint = computePlanFingerprint({
    worktreePath: worktree.path,
    head: status.head,
    currentMode: status.mode,
    currentCones: status.cones,
    legacyPatterns: status.legacyPatterns,
    targetMode,
    targetCones,
    willUseSparseIndex,
    blockers: blockers.map((b) => ({ code: b.code, paths: b.paths ?? [] })),
    dirtyOutsideTarget,
    ignoredRisk: {
      willDeleteIgnored: ignoredRisk.willDeleteIgnored,
      totalIgnoredEntries: ignoredRisk.totalIgnoredEntries,
      samplePaths: ignoredRisk.samplePaths,
      detectionSkippedReason: ignoredRisk.detectionSkippedReason ?? null
    }
  });

  return ok({
    status,
    plan: {
      fingerprint,
      worktreeId: worktree.id,
      worktreePath: worktree.path,
      head: status.head,
      currentMode: status.mode,
      currentCones: status.cones,
      legacyPatterns: status.legacyPatterns,
      targetMode,
      targetCones,
      addedCones,
      removedCones,
      subsumedCones,
      willUseSparseIndex,
      willEnableWorktreeConfig: !status.worktreeConfigEnabled && !isNoOp,
      siblingWorktreeCount: status.siblingWorktreeCount,
      isNoOp,
      requiresLegacyConversionConfirm,
      requiresIgnoredRemovalConfirm,
      blockers,
      warnings,
      dirtyOutsideTarget,
      ignoredRisk,
      tradeoffs,
      cost: status.cost
    }
  });
}

function extractGitWarnings(stderr: string): string[] {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const warnings: string[] = [];
  for (const line of lines) {
    if (line.startsWith("warning:")) {
      warnings.push(line.replace(/^warning:\s*/i, ""));
    }
  }
  return warnings.slice(0, 20);
}

/**
 * Apply a sparse-checkout cone change or restore a full checkout on one worktree.
 * Re-plans live inside the caller's operation lock, verifies the plan fingerprint
 * and explicit opt-in confirmations, executes Git, and returns freshly inspected
 * post-apply state.
 */
export async function applySparseCheckout(
  git: GitExec,
  worktree: SparseWorktreeTarget,
  request: SparseCheckoutApplyRequest,
  options: SparseCheckoutOptions = {}
): Promise<Result<SparseCheckoutApplyResult>> {
  const started = performance.now();
  const planned = await planSparseCheckoutWithStatus(
    git,
    worktree,
    request.action,
    options
  );
  if (!planned.ok) return planned;
  const { plan, status } = planned.value;

  if (
    request.expectedFingerprint !== undefined &&
    request.expectedFingerprint !== plan.fingerprint
  ) {
    return err({
      kind: "validation",
      code: "plan_stale",
      message:
        "Worktree state changed since this sparse-checkout plan was reviewed. Review the updated plan and try again."
    });
  }

  if (plan.blockers.length > 0) {
    const first = plan.blockers[0]!;
    return err({
      kind: "validation",
      code: first.code,
      message: first.message,
      ...(first.paths === undefined ? {} : { paths: first.paths })
    });
  }

  if (
    plan.requiresLegacyConversionConfirm &&
    request.allowLegacyNonConeConversion !== true
  ) {
    return err({
      kind: "validation",
      code: "legacy_non_cone_confirmation_required",
      message:
        "This worktree uses legacy non-cone sparse-checkout rules. Explicitly confirm replacing them before converting to cone mode."
    });
  }

  if (plan.requiresIgnoredRemovalConfirm && request.allowIgnoredRemoval !== true) {
    return err({
      kind: "validation",
      code: "ignored_removal_confirmation_required",
      message:
        "Narrowing this worktree will remove local gitignored files from disk inside hidden folders (tracked files stay safely in Git, but ignored files cannot be restored by Git). Explicitly confirm ignored-file removal to continue.",
      ...(plan.ignoredRisk.samplePaths.length > 0
        ? { paths: plan.ignoredRisk.samplePaths }
        : {})
    });
  }

  if (plan.isNoOp) {
    return ok({
      worktreeId: worktree.id,
      status,
      warnings: [],
      durationMs: Math.round(performance.now() - started)
    });
  }

  let runRes: Result<{ stdout: string; stderr: string; exitCode: number }, PwrGitError>;
  if (request.action.kind === "disable") {
    runRes = await git(["sparse-checkout", "disable"], worktree.path, {
      env: { LC_ALL: "C" }
    });
  } else {
    const args = ["sparse-checkout", "set", "--cone"];
    if (plan.willUseSparseIndex) {
      args.push("--sparse-index");
    } else if (
      options.sparseIndexSupported ??
      (await probeSparseIndexSupport(git, worktree.path))
    ) {
      args.push("--no-sparse-index");
    }
    if (plan.targetCones.length > 0) {
      args.push("--stdin");
      runRes = await git(args, worktree.path, {
        env: { LC_ALL: "C" },
        input: `${plan.targetCones.map(formatSparseStdinLine).join("\n")}\n`
      });
    } else {
      runRes = await git(args, worktree.path, {
        env: { LC_ALL: "C" }
      });
    }
  }

  if (!runRes.ok) return runRes;
  const checked = requireExit0(runRes.value, ["sparse-checkout"]);
  if (!checked.ok) return checked;

  // After a sparse-checkout shape change, clear the prior status-duration sample
  // so stale pre-narrowing timings do not linger on a newly narrowed checkout.
  options.costTracker?.clear(worktree.id);

  const fresh = await inspectSparseCheckout(git, worktree, options);
  if (!fresh.ok) return fresh;

  return ok({
    worktreeId: worktree.id,
    status: fresh.value,
    warnings: extractGitWarnings(checked.value.stderr),
    durationMs: Math.round(performance.now() - started)
  });
}
