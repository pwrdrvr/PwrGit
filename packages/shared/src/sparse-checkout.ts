/**
 * Shared domain types and pure rules for Git sparse-checkout cones.
 *
 * Pure cone rules live here so main, MCP, renderer, and property/oracle tests
 * all agree on directory normalization, cone membership, legacy non-cone
 * detection, and cheap checkout-cost classification.
 */

export const LARGE_CHECKOUT_INDEX_ENTRIES = 50_000;
export const LARGE_CHECKOUT_INDEX_BYTES = 8 * 1024 * 1024;
export const SLOW_STATUS_DURATION_MS = 2_000;

export type SparseCheckoutMode = "full" | "cone" | "non_cone";

export type SparseCheckoutConfigScope = "none" | "worktree" | "local" | "global";

export type CheckoutCostReason = "index_entries" | "index_bytes" | "slow_status";

export type CheckoutCostEvidence = {
  /** Exact entry count from Git's 12-byte DIRC index header, when readable. */
  indexEntries: number | null;
  /** Size in bytes of this worktree's index file from a single stat call. */
  indexBytes: number | null;
  /** Last observed `git status` wall duration in milliseconds, when measured. */
  lastStatusDurationMs: number | null;
  level: "normal" | "large";
  reasons: CheckoutCostReason[];
};

export type SparseCheckoutStatus = {
  worktreeId: string;
  worktreePath: string;
  isPrimary: boolean;
  branch: string;
  /** Full HEAD object id, or null on an unborn repository. */
  head: string | null;
  mode: SparseCheckoutMode;
  /** Active cone directories when `mode === "cone"` (empty means root files only). */
  cones: string[];
  /** Raw patterns from `info/sparse-checkout` when `mode === "non_cone"`. */
  legacyPatterns: string[];
  sparseIndexEnabled: boolean;
  sparseIndexSupported: boolean;
  worktreeConfigEnabled: boolean;
  configScope: SparseCheckoutConfigScope;
  /** Count of other registered worktrees in the same repository. */
  siblingWorktreeCount: number;
  cost: CheckoutCostEvidence;
  /** Non-fatal notice about the current setup (e.g., shared config or legacy patterns). */
  warning?: string;
};

export type SparseDirectoryEntry = {
  /** Repo-relative POSIX directory path, e.g. `manifests/p`. */
  path: string;
  /** Final segment of `path`, e.g. `p`. */
  name: string;
};

export type SparseDirectoryListing = {
  worktreeId: string;
  parentDir: string;
  head: string | null;
  entries: SparseDirectoryEntry[];
  total: number;
  truncated: boolean;
};

export type SparseCheckoutAction =
  | {
      kind: "set_cones";
      directories: string[];
      /** Defaults to true when the active Git supports `--sparse-index`. */
      sparseIndex?: boolean;
    }
  | {
      kind: "disable";
    };

export type SparseCheckoutDirtyCategory =
  | "staged"
  | "unstaged_modified"
  | "unstaged_deleted"
  | "untracked"
  | "unmerged";

export type SparseCheckoutDirtyEffect =
  | "kept_on_disk_expands_index"
  | "staged_hidden_from_disk"
  | "unstaged_deletion_wiped"
  | "blocked_unmerged"
  | "preserved_on_restore";

export type SparseCheckoutDirtyPath = {
  path: string;
  category: SparseCheckoutDirtyCategory;
  effect: SparseCheckoutDirtyEffect;
};

export type SparseCheckoutIgnoredRisk = {
  /** Sample of dropped tracked directories that contain ignored files. */
  directories: string[];
  /** Sample of ignored paths inside tracked directories leaving the cone. */
  samplePaths: string[];
  totalIgnoredEntries: number;
  truncated: boolean;
  /** True when Git would delete ignored files in dropped tracked directories
   *  (or when a very large checkout skipped the deep ignored scan). */
  willDeleteIgnored: boolean;
  /** Set when a huge full-to-narrow checkout skipped a full `--ignored` walk. */
  detectionSkippedReason?: string;
};

export type SparseCheckoutIssue = {
  code: string;
  message: string;
  paths?: string[];
};

export type SparseCheckoutPlan = {
  /** SHA-256 fingerprint over live worktree state + target action; verified on apply. */
  fingerprint: string;
  worktreeId: string;
  worktreePath: string;
  head: string | null;
  currentMode: SparseCheckoutMode;
  currentCones: string[];
  legacyPatterns: string[];
  targetMode: "cone" | "full";
  targetCones: string[];
  addedCones: string[];
  removedCones: string[];
  subsumedCones: Array<{ path: string; coveredBy: string }>;
  willUseSparseIndex: boolean;
  willEnableWorktreeConfig: boolean;
  siblingWorktreeCount: number;
  isNoOp: boolean;
  requiresLegacyConversionConfirm: boolean;
  requiresIgnoredRemovalConfirm: boolean;
  blockers: SparseCheckoutIssue[];
  warnings: SparseCheckoutIssue[];
  dirtyOutsideTarget: SparseCheckoutDirtyPath[];
  ignoredRisk: SparseCheckoutIgnoredRisk;
  tradeoffs: string[];
  cost: CheckoutCostEvidence;
};

export type SparseCheckoutApplyRequest = {
  worktreeId: string;
  action: SparseCheckoutAction;
  /** Fingerprint returned by `worktree:sparsePlan`. When supplied, apply refuses
   *  with `plan_stale` if the worktree state moved since planning. */
  expectedFingerprint?: string;
  /** Must be true to replace an existing legacy non-cone definition with cone mode. */
  allowLegacyNonConeConversion?: boolean;
  /** Must be true when narrowing drops tracked directories that may contain ignored files. */
  allowIgnoredRemoval?: boolean;
};

export type SparseCheckoutApplyResult = {
  worktreeId: string;
  status: SparseCheckoutStatus;
  warnings: string[];
  durationMs: number;
};

/**
 * Normalize one repo-relative directory path for Git cone mode.
 * Returns null if the input is empty, absolute-escaped, contains `.`, `..`,
 * `.git`, backslashes, or control characters.
 */
export function normalizeConeDirectory(input: string): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 2_048) {
    return null;
  }
  if (/[\x00-\x1f\x7f\\]/.test(input)) return null;
  // Strip leading and trailing forward slashes (users often paste `/a/b/`).
  const stripped = input.replace(/^\/+|\/+$/g, "");
  if (stripped.length === 0) return null;
  const segments = stripped.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.toLowerCase() === ".git"
    ) {
      return null;
    }
  }
  return segments.join("/");
}

/**
 * Normalize, deduplicate, and collapse nested cone directories (if `a` is
 * selected, `a/b` is subsumed by `a`).
 */
export function canonicalizeConeDirectories(
  inputs: readonly string[]
):
  | {
      ok: true;
      cones: string[];
      subsumed: Array<{ path: string; coveredBy: string }>;
    }
  | { ok: false; invalid: string[] } {
  const invalid: string[] = [];
  const unique = new Set<string>();
  for (const raw of inputs) {
    const normalized = normalizeConeDirectory(raw);
    if (normalized === null) {
      invalid.push(raw);
    } else {
      unique.add(normalized);
    }
  }
  if (invalid.length > 0) return { ok: false, invalid };

  // Sort shallowest first so parent cones are always visited before children.
  const ordered = [...unique].sort((a, b) => {
    const depthDiff = a.split("/").length - b.split("/").length;
    return depthDiff !== 0 ? depthDiff : a < b ? -1 : a > b ? 1 : 0;
  });

  const accepted = new Set<string>();
  const cones: string[] = [];
  const subsumed: Array<{ path: string; coveredBy: string }> = [];
  for (const candidate of ordered) {
    let parent: string | undefined;
    let slash = candidate.indexOf("/");
    while (slash !== -1) {
      const prefix = candidate.slice(0, slash);
      if (accepted.has(prefix)) {
        parent = prefix;
        break;
      }
      slash = candidate.indexOf("/", slash + 1);
    }
    if (parent !== undefined) {
      subsumed.push({ path: candidate, coveredBy: parent });
    } else {
      accepted.add(candidate);
      cones.push(candidate);
    }
  }
  cones.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { ok: true, cones, subsumed };
}

export type ConeMatcher = {
  isPathInCone(relPath: string): boolean;
  coverageForDirectory(dirPath: string): "included" | "ancestor" | "excluded";
  hasDirectCone(dirPath: string): boolean;
};

/**
 * Build an O(depth)-per-query cone matcher from canonical cone directories so
 * large cone lists and large status/directory outputs never degrade to O(n * k).
 */
export function createConeMatcher(cones: readonly string[]): ConeMatcher {
  const coneSet = new Set<string>();
  const ancestorSet = new Set<string>();
  for (const cone of cones) {
    const clean = cone.replace(/^\/+|\/+$/g, "");
    if (clean.length === 0) continue;
    coneSet.add(clean);
    let slash = clean.indexOf("/");
    while (slash !== -1) {
      ancestorSet.add(clean.slice(0, slash));
      slash = clean.indexOf("/", slash + 1);
    }
  }

  const isIncludedDir = (cleanDir: string): boolean => {
    if (coneSet.has(cleanDir)) return true;
    let slash = cleanDir.indexOf("/");
    while (slash !== -1) {
      if (coneSet.has(cleanDir.slice(0, slash))) return true;
      slash = cleanDir.indexOf("/", slash + 1);
    }
    return false;
  };

  return {
    isPathInCone(relPath: string): boolean {
      const clean = relPath.replace(/^\/+|\/+$/g, "");
      const slash = clean.lastIndexOf("/");
      if (slash === -1) return true;
      const dir = clean.slice(0, slash);
      return ancestorSet.has(dir) || isIncludedDir(dir);
    },
    coverageForDirectory(dirPath: string): "included" | "ancestor" | "excluded" {
      const clean = dirPath.replace(/^\/+|\/+$/g, "");
      if (clean.length === 0) return "ancestor";
      if (isIncludedDir(clean)) return "included";
      if (ancestorSet.has(clean)) return "ancestor";
      return "excluded";
    },
    hasDirectCone(dirPath: string): boolean {
      return coneSet.has(dirPath.replace(/^\/+|\/+$/g, ""));
    }
  };
}

/**
 * Git cone-mode membership rule for a repo-relative POSIX file path.
 *
 * In cone mode, Git includes:
 *   1. All files at the repository root (no slash in path).
 *   2. All files recursively inside any selected cone directory `c`.
 *   3. Direct files inside every ancestor directory of any selected cone `c`.
 */
export function isPathInCone(relPath: string, cones: readonly string[]): boolean {
  const clean = relPath.replace(/^\/+|\/+$/g, "");
  const slash = clean.lastIndexOf("/");
  if (slash === -1) return true;
  const dir = clean.slice(0, slash);
  for (const cone of cones) {
    if (dir === cone || dir.startsWith(`${cone}/`) || cone.startsWith(`${dir}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether an entire directory subtree `dirPath` is selected by `cones`
 * ("included"), is only a parent prefix whose direct files are kept ("ancestor"),
 * or is outside the cone ("excluded").
 */
export function coneCoverageForDirectory(
  dirPath: string,
  cones: readonly string[]
): "included" | "ancestor" | "excluded" {
  const clean = dirPath.replace(/^\/+|\/+$/g, "");
  if (clean.length === 0) return "ancestor";
  for (const cone of cones) {
    if (clean === cone || clean.startsWith(`${cone}/`)) return "included";
  }
  for (const cone of cones) {
    if (cone.startsWith(`${clean}/`)) return "ancestor";
  }
  return "excluded";
}

function unescapeConeSegment(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

function hasUnescapedGlob(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    // Git's cone writer escapes `*`, `?`, and `[` (e.g. `/app/\[slug]/`) while
    // leaving `]` unescaped, because `]` is only a glob delimiter with `[`.
    if (ch === "*" || ch === "?" || ch === "[") return true;
  }
  return false;
}

// Strictly parse a Git `info/sparse-checkout` file as cone-mode patterns.
//
// Returns `{ isCone: true, cones }` only when every non-blank, non-comment rule
// conforms to Git's cone grammar (`/*`, `!/*/`, `/dir/`, `!/dir/*/`). Any custom
// glob, file-level pattern, or unexpected negation returns `{ isCone: false,
// rawPatterns }` so callers never silently treat legacy rules as cone mode.
export function parseSparseCheckoutPatterns(content: string):
  | { isCone: true; cones: string[] }
  | { isCone: false; rawPatterns: string[] } {
  const rawPatterns = content
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (rawPatterns.length === 0) {
    return { isCone: false, rawPatterns: [] };
  }

  let sawRootInclude = false;
  let sawRootExclude = false;
  const included = new Set<string>();
  const excludedChildrenOf = new Set<string>();

  for (const line of rawPatterns) {
    if (line === "/*") {
      sawRootInclude = true;
      continue;
    }
    if (line === "!/*/") {
      sawRootExclude = true;
      continue;
    }
    if (line.startsWith("!/") && line.endsWith("/*/")) {
      const inner = line.slice(2, -3);
      if (inner.length === 0 || hasUnescapedGlob(inner)) {
        return { isCone: false, rawPatterns };
      }
      const dir = normalizeConeDirectory(unescapeConeSegment(inner));
      if (dir === null) return { isCone: false, rawPatterns };
      excludedChildrenOf.add(dir);
      continue;
    }
    if (line.startsWith("/") && line.endsWith("/") && line.length > 2) {
      const inner = line.slice(1, -1);
      if (hasUnescapedGlob(inner)) {
        return { isCone: false, rawPatterns };
      }
      const dir = normalizeConeDirectory(unescapeConeSegment(inner));
      if (dir === null) return { isCone: false, rawPatterns };
      included.add(dir);
      continue;
    }
    return { isCone: false, rawPatterns };
  }

  if (!sawRootInclude || !sawRootExclude) {
    return { isCone: false, rawPatterns };
  }

  // Every excluded parent must also have been included as an ancestor prefix.
  for (const dir of excludedChildrenOf) {
    if (!included.has(dir)) {
      return { isCone: false, rawPatterns };
    }
  }

  // Leaf cones are included directories whose children were NOT excluded.
  const rawLeafCones = [...included].filter((dir) => !excludedChildrenOf.has(dir));
  const canonical = canonicalizeConeDirectories(rawLeafCones);
  if (!canonical.ok) {
    return { isCone: false, rawPatterns };
  }

  // Verify the cone file has exact ancestor prefixes (`/<anc>/` + `!/<anc>/*/`)
  // for every leaf cone and no dangling excluded parent without a child cone.
  const requiredAncestors = new Set<string>();
  for (const cone of canonical.cones) {
    let slash = cone.indexOf("/");
    while (slash !== -1) {
      requiredAncestors.add(cone.slice(0, slash));
      slash = cone.indexOf("/", slash + 1);
    }
  }
  for (const anc of requiredAncestors) {
    if (!included.has(anc) || !excludedChildrenOf.has(anc)) {
      return { isCone: false, rawPatterns };
    }
  }
  for (const dir of excludedChildrenOf) {
    if (!requiredAncestors.has(dir)) {
      return { isCone: false, rawPatterns };
    }
  }

  return { isCone: true, cones: canonical.cones };
}

/**
 * Classify cheap checkout-cost evidence into a normal or large checkout signal
 * without performing any filesystem tree scan.
 */
export function classifyCheckoutCost(evidence: {
  indexEntries: number | null;
  indexBytes: number | null;
  lastStatusDurationMs: number | null;
}): CheckoutCostEvidence {
  const reasons: CheckoutCostReason[] = [];
  if (
    evidence.indexEntries !== null &&
    evidence.indexEntries >= LARGE_CHECKOUT_INDEX_ENTRIES
  ) {
    reasons.push("index_entries");
  }
  if (
    evidence.indexBytes !== null &&
    evidence.indexBytes >= LARGE_CHECKOUT_INDEX_BYTES
  ) {
    reasons.push("index_bytes");
  }
  if (
    evidence.lastStatusDurationMs !== null &&
    evidence.lastStatusDurationMs >= SLOW_STATUS_DURATION_MS
  ) {
    reasons.push("slow_status");
  }
  return {
    indexEntries: evidence.indexEntries,
    indexBytes: evidence.indexBytes,
    lastStatusDurationMs: evidence.lastStatusDurationMs,
    level: reasons.length > 0 ? "large" : "normal",
    reasons
  };
}

export function formatIndexBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function formatCheckoutCostSummary(cost: CheckoutCostEvidence): string {
  const parts: string[] = [];
  if (cost.indexEntries !== null) {
    parts.push(`${cost.indexEntries.toLocaleString("en-US")} indexed entries`);
  }
  if (cost.indexBytes !== null) {
    parts.push(`${formatIndexBytes(cost.indexBytes)} index`);
  }
  if (cost.lastStatusDurationMs !== null && cost.lastStatusDurationMs >= 500) {
    parts.push(`${(cost.lastStatusDurationMs / 1000).toFixed(1)} s status`);
  }
  return parts.join(" · ");
}
