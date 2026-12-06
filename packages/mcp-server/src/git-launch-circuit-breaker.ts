export type GitLaunchPurpose =
  | "bulk-fetch"
  | "bulk-pull"
  | "active-refresh"
  | "visible-refresh"
  | "remote-check"
  | "authored-sweep"
  | "root-discovery"
  | "exec-git"
  | "exec-git-binary"
  | "exec-git-records"
  | "runtime-probe"
  | "managed-runtime-probe"
  | "ssh-host-trust"
  | "mcp"
  | "mcp-standalone"
  | "other"
  | "unspecified";

export type GitLaunchSite = {
  cwd: string;
  args: readonly string[];
  purpose?: GitLaunchPurpose;
};

export type GitLaunchCircuitLogDetails = {
  event: "opened" | "still-open" | "closed";
  windowLaunches: number;
  maxLaunches: number;
  windowMs: number;
  launchesPerSecond: number;
  cooldownMs: number;
  retryAfterMs: number;
  totalTrips: number;
  suppressedSinceOpen: number;
  distinctCwds?: number;
  startsByPurpose?: Record<string, number>;
  startsByCommand?: Record<string, number>;
  topCwds?: Array<{ cwd: string; count: number }>;
  trigger?: {
    purpose: GitLaunchPurpose;
    command: string;
    cwd: string;
    args: string[];
  };
  stack?: string[];
};

export type GitLaunchCircuitLogger = (details: GitLaunchCircuitLogDetails) => void;

export class GitLaunchCircuitOpenError extends Error {
  readonly code = "GIT_LAUNCH_CIRCUIT_OPEN";
  readonly retryAfterMs: number;
  readonly windowLaunches: number;
  readonly maxLaunches: number;
  readonly windowMs: number;

  constructor(details: {
    retryAfterMs: number;
    windowLaunches: number;
    maxLaunches: number;
    windowMs: number;
  }) {
    super(
      `Git subprocess launch circuit breaker is open (${details.windowLaunches}/${details.maxLaunches} launches in ${details.windowMs}ms; retry after ${details.retryAfterMs}ms).`
    );
    this.name = "GitLaunchCircuitOpenError";
    this.retryAfterMs = details.retryAfterMs;
    this.windowLaunches = details.windowLaunches;
    this.maxLaunches = details.maxLaunches;
    this.windowMs = details.windowMs;
  }
}

export function isGitLaunchCircuitOpenError(error: unknown): error is GitLaunchCircuitOpenError {
  return (
    error instanceof GitLaunchCircuitOpenError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "GIT_LAUNCH_CIRCUIT_OPEN")
  );
}

// Dedicated Git clients (multi-repo fetches, refs/graph refreshes, and fast
// Apple Silicon CI) can legitimately burst several hundred Git spawns inside a
// 2s window, while a runaway spawn storm (like the ~1,500-3,000+ spawns/sec
// macOS CPU peg incident) exceeds 800 launches in well under a second.
export const DEFAULT_GIT_LAUNCH_MAX_LAUNCHES = 800;
export const DEFAULT_GIT_LAUNCH_WINDOW_MS = 2_000;
export const DEFAULT_GIT_LAUNCH_COOLDOWN_MS = 5_000;
export const DEFAULT_GIT_LAUNCH_LOG_INTERVAL_MS = 10_000;

const MAX_LOGGED_ARGS = 12;
const MAX_LOGGED_ARG_CHARS = 120;
const MAX_LOGGED_CWD_CHARS = 240;
const MAX_TOP_CWDS = 5;
const MAX_STACK_FRAMES = 20;
const MAX_STACK_FRAME_CHARS = 240;

const SENSITIVE_CONFIG_KEY =
  /(?:extraheader|token|secret|password|passwd|passphrase|credential|auth|cookie|apikey|api[_-]key|private)/i;
const SENSITIVE_VALUE_TOKEN =
  /(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|x-access-token:|authorization:|proxy-authorization:|bearer\s+\S+|basic\s+\S+)/i;
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/\s]+)@/gi;
const URL_QUERY_SECRET =
  /([?&](?:access_token|private_token|auth|password|passwd|secret|token|api_key|apikey)=)[^&\s]+/gi;
const REDACTED_NEXT_ARG_FLAGS = new Set(["-m", "--message", "-F", "--file", "--notes"]);
const BUNDLED_REDACTED_NEXT_ARG = /^-[A-Za-z]+[mF]$/;
const BUNDLED_REDACTED_INLINE = /^(-[A-Za-z]+[mF]).+$/;
const GLOBAL_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
const CONFIG_VALUE_FLAGS = new Set(["-f", "--blob", "--type", "--default", "--comment"]);
const CONFIG_SUBCOMMANDS = new Set([
  "set",
  "get",
  "unset",
  "list",
  "rename-section",
  "remove-section",
  "edit"
]);

function cleanSingleLine(value: string, maxChars: number): string {
  let out = "";
  let inControl = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const isControl = code < 0x20 || code === 0x7f;
    if (isControl) {
      if (!inControl) {
        out += " ";
        inControl = true;
      }
    } else {
      out += value[i]!;
      inControl = false;
    }
    if (out.length > maxChars) {
      return `${out.slice(0, maxChars - 3)}...`;
    }
  }
  return out;
}

function redactInlineValue(value: string): string {
  const redactedUrl = value
    .replace(URL_USERINFO, "$1<redacted>@")
    .replace(URL_QUERY_SECRET, "$1<redacted>");
  if (SENSITIVE_VALUE_TOKEN.test(redactedUrl)) return "<redacted>";
  return redactedUrl;
}

function sanitizeConfigAssignment(value: string): string {
  const eq = value.indexOf("=");
  if (eq <= 0) return SENSITIVE_CONFIG_KEY.test(value) ? "<redacted>" : redactInlineValue(value);
  const key = value.slice(0, eq);
  const rhs = value.slice(eq + 1);
  const sanitizedKey = redactInlineValue(key);
  if (SENSITIVE_CONFIG_KEY.test(key)) return `${sanitizedKey}=<redacted>`;
  return `${sanitizedKey}=${redactInlineValue(rhs)}`;
}

/**
 * Redact credentials, auth headers, tokens, sensitive `-c` config values, and
 * commit bodies from git argv while preserving subcommand and structural flags
 * needed to identify spawn storms.
 */
export function sanitizeGitArgsForLog(args: readonly string[]): string[] {
  const result: string[] = [];
  let redactNext: "value" | "config" | undefined;
  let skipGlobalValue = false;
  let subcommand: string | undefined;
  let configAfterDoubleDash = false;
  let skipConfigFlagValue = false;
  let configPositionalCount = 0;
  let configKeySensitive = false;
  const limit = Math.min(args.length, MAX_LOGGED_ARGS);
  for (let i = 0; i < limit; i++) {
    const raw = args[i] ?? "";
    if (redactNext === "value") {
      result.push("<redacted>");
      redactNext = undefined;
      continue;
    }
    if (redactNext === "config") {
      result.push(cleanSingleLine(sanitizeConfigAssignment(raw), MAX_LOGGED_ARG_CHARS));
      redactNext = undefined;
      continue;
    }
    if (skipGlobalValue) {
      skipGlobalValue = false;
      result.push(cleanSingleLine(redactInlineValue(raw), MAX_LOGGED_ARG_CHARS));
      continue;
    }
    if (skipConfigFlagValue) {
      skipConfigFlagValue = false;
      result.push(cleanSingleLine(redactInlineValue(raw), MAX_LOGGED_ARG_CHARS));
      continue;
    }
    if (raw === "-c" || raw === "--config-env") {
      result.push(raw);
      redactNext = "config";
      continue;
    }
    if (raw.startsWith("-c") && raw.length > 2) {
      result.push(cleanSingleLine(`-c${sanitizeConfigAssignment(raw.slice(2))}`, MAX_LOGGED_ARG_CHARS));
      continue;
    }
    if (raw.startsWith("--config-env=")) {
      result.push(
        cleanSingleLine(
          `--config-env=${sanitizeConfigAssignment(raw.slice("--config-env=".length))}`,
          MAX_LOGGED_ARG_CHARS
        )
      );
      continue;
    }
    if (subcommand === undefined && GLOBAL_VALUE_FLAGS.has(raw)) {
      skipGlobalValue = true;
      result.push(raw);
      continue;
    }
    if (REDACTED_NEXT_ARG_FLAGS.has(raw) || BUNDLED_REDACTED_NEXT_ARG.test(raw)) {
      result.push(raw);
      redactNext = "value";
      continue;
    }
    if (raw.startsWith("--message=") || raw.startsWith("--file=") || raw.startsWith("--notes=")) {
      const flag = raw.slice(0, raw.indexOf("=") + 1);
      result.push(`${flag}<redacted>`);
      continue;
    }
    if (raw.startsWith("-m") && raw.length > 2) {
      result.push("-m<redacted>");
      continue;
    }
    if (raw.startsWith("-F") && raw.length > 2) {
      result.push("-F<redacted>");
      continue;
    }
    const bundledInline = BUNDLED_REDACTED_INLINE.exec(raw);
    if (bundledInline !== null) {
      result.push(`${bundledInline[1]}<redacted>`);
      continue;
    }
    if (subcommand === undefined) {
      if (raw !== "" && !raw.startsWith("-")) {
        subcommand = raw;
      }
      result.push(cleanSingleLine(redactInlineValue(raw), MAX_LOGGED_ARG_CHARS));
      continue;
    }
    if (subcommand === "config") {
      if (!configAfterDoubleDash) {
        if (raw === "--") {
          configAfterDoubleDash = true;
          result.push(raw);
          continue;
        }
        if (CONFIG_VALUE_FLAGS.has(raw)) {
          skipConfigFlagValue = true;
          result.push(raw);
          continue;
        }
        if (raw.startsWith("-")) {
          result.push(cleanSingleLine(redactInlineValue(raw), MAX_LOGGED_ARG_CHARS));
          continue;
        }
      }
      if (configPositionalCount === 0 && !configAfterDoubleDash && CONFIG_SUBCOMMANDS.has(raw)) {
        result.push(raw);
        continue;
      }
      if (configPositionalCount === 0) {
        configKeySensitive = SENSITIVE_CONFIG_KEY.test(raw);
        configPositionalCount++;
        result.push(cleanSingleLine(redactInlineValue(raw), MAX_LOGGED_ARG_CHARS));
        continue;
      }
      configPositionalCount++;
      if (configKeySensitive) {
        result.push("<redacted>");
        continue;
      }
    }
    result.push(cleanSingleLine(redactInlineValue(raw), MAX_LOGGED_ARG_CHARS));
  }
  if (args.length > MAX_LOGGED_ARGS) {
    result.push(`...(+${args.length - MAX_LOGGED_ARGS} more)`);
  }
  return result;
}

/** Extract the git subcommand even when global options precede it. */
export function extractGitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg) continue;
    if (
      arg === "-C" ||
      arg === "-c" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--config-env"
    ) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return cleanSingleLine(arg, 40);
  }
  return "other";
}

const INTERNAL_BREAKER_FRAME =
  /(?:git-launch-circuit-breaker\.[cm]?[jt]s(?::|\)|$)|GitLaunchCircuitBreaker\.(?:admit|rejectOpen)|captureCallerStack)/;

function captureCallerStack(): string[] {
  const raw = new Error("Git launch circuit breaker").stack;
  if (!raw) return [];
  const frames: string[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const frame = lines[i]!.trim();
    if (!frame || INTERNAL_BREAKER_FRAME.test(frame)) continue;
    frames.push(cleanSingleLine(frame, MAX_STACK_FRAME_CHARS));
    if (frames.length >= MAX_STACK_FRAMES) break;
  }
  return frames;
}

/**
 * Format structured breaker details into a compact plain object with bounded
 * top-level field count (<= 14 keys, well under logger compaction caps).
 */
export function formatGitLaunchCircuitLogPayload(
  details: GitLaunchCircuitLogDetails
): Record<string, unknown> {
  if (details.event === "closed") {
    return {
      event: details.event,
      windowLaunches: details.windowLaunches,
      maxLaunches: details.maxLaunches,
      windowMs: details.windowMs,
      launchesPerSecond: details.launchesPerSecond,
      cooldownMs: details.cooldownMs,
      totalTrips: details.totalTrips,
      suppressedSinceOpen: details.suppressedSinceOpen
    };
  }
  const formatCounts = (counts?: Record<string, number>): string[] | undefined =>
    counts
      ? Object.entries(counts)
          .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
          .slice(0, 8)
          .map(([key, count]) => `${key}:${count}`)
      : undefined;
  return {
    event: details.event,
    windowLaunches: details.windowLaunches,
    maxLaunches: details.maxLaunches,
    windowMs: details.windowMs,
    launchesPerSecond: details.launchesPerSecond,
    retryAfterMs: details.retryAfterMs,
    totalTrips: details.totalTrips,
    suppressedSinceOpen: details.suppressedSinceOpen,
    distinctCwds: details.distinctCwds,
    trigger: details.trigger,
    stack: details.stack,
    topCwds: details.topCwds?.map((entry) => `${entry.count}:${entry.cwd}`),
    startsByPurpose: formatCounts(details.startsByPurpose),
    startsByCommand: formatCounts(details.startsByCommand)
  };
}

type RecordedLaunch = {
  at: number;
  purpose: GitLaunchPurpose;
  command: string;
  cwd: string;
};

export type GitLaunchCircuitBreakerOptions = {
  maxLaunches?: number;
  windowMs?: number;
  cooldownMs?: number;
  logIntervalMs?: number;
  now?: () => number;
  onLog?: GitLaunchCircuitLogger;
};

const defaultLogger: GitLaunchCircuitLogger = (details) => {
  const payload = formatGitLaunchCircuitLogPayload(details);
  const prefix =
    details.event === "closed"
      ? "[git-launch-circuit] Git subprocess launch circuit breaker closed after cooldown"
      : details.event === "opened"
        ? "[git-launch-circuit] Git subprocess launch circuit breaker tripped; disallowing Git spawns"
        : "[git-launch-circuit] Git subprocess launch circuit breaker remains open; suppressing Git spawns";
  try {
    process.stderr.write(`${prefix} ${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore closed stderr pipes.
  }
};

/**
 * Process-wide rolling-window launch-rate circuit breaker for Git subprocesses.
 *
 * Normal launches have zero stack-capture overhead and O(1) amortized cost.
 * When a degenerate loop attempts to spawn Git above the sustained ceiling,
 * the breaker trips open, rejects launches before spawning OS processes, and
 * emits rate-limited structured error logs containing the caller stack,
 * window rate stats, busiest directories/purposes/commands, triggering cwd,
 * and credential-redacted bounded command args.
 */
export class GitLaunchCircuitBreaker {
  private readonly maxLaunches: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly logIntervalMs: number;
  private readonly now: () => number;
  private onLog: GitLaunchCircuitLogger;
  private launches: RecordedLaunch[] = [];
  private head = 0;
  private openUntil = 0;
  private openWindowLaunches = 0;
  private lastLogAt = -Infinity;
  private suppressedSinceOpen = 0;
  private totalTrips = 0;

  constructor(options: GitLaunchCircuitBreakerOptions = {}) {
    this.maxLaunches = Math.max(1, options.maxLaunches ?? DEFAULT_GIT_LAUNCH_MAX_LAUNCHES);
    this.windowMs = Math.max(1, options.windowMs ?? DEFAULT_GIT_LAUNCH_WINDOW_MS);
    this.cooldownMs = Math.max(1, options.cooldownMs ?? DEFAULT_GIT_LAUNCH_COOLDOWN_MS);
    this.logIntervalMs = Math.max(1, options.logIntervalMs ?? DEFAULT_GIT_LAUNCH_LOG_INTERVAL_MS);
    this.now = options.now ?? (() => Number(process.hrtime.bigint()) / 1_000_000);
    this.onLog = options.onLog ?? defaultLogger;
  }

  /** Replace the log sink (used by desktop startup to wire `logMain`). */
  setLogger(logger: GitLaunchCircuitLogger): void {
    this.onLog = logger;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.head < this.launches.length && this.launches[this.head]!.at <= cutoff) {
      this.head++;
    }
    if (this.head > 64 && this.head * 2 >= this.launches.length) {
      this.launches = this.launches.slice(this.head);
      this.head = 0;
    }
  }

  private activeLaunchCount(): number {
    return this.launches.length - this.head;
  }

  private emitLog(details: GitLaunchCircuitLogDetails): void {
    try {
      this.onLog(details);
    } catch {
      // Never allow a log sink failure to mask circuit rejection or break recovery.
    }
  }

  private maybeCloseExpired(now: number): void {
    if (this.openUntil <= 0 || now < this.openUntil) return;
    const suppressed = this.suppressedSinceOpen;
    const windowLaunches = this.openWindowLaunches;
    this.openUntil = 0;
    this.openWindowLaunches = 0;
    this.suppressedSinceOpen = 0;
    // Clear pre-trip timestamps so post-cooldown recovery starts fresh.
    this.launches = [];
    this.head = 0;
    if (suppressed > 0) {
      this.emitLog({
        event: "closed",
        windowLaunches,
        maxLaunches: this.maxLaunches,
        windowMs: this.windowMs,
        launchesPerSecond: Math.round((windowLaunches * 1_000) / this.windowMs),
        cooldownMs: this.cooldownMs,
        retryAfterMs: 0,
        totalTrips: this.totalTrips,
        suppressedSinceOpen: suppressed
      });
    }
  }

  private summarizeWindow(): {
    distinctCwds: number;
    startsByPurpose: Record<string, number>;
    startsByCommand: Record<string, number>;
    topCwds: Array<{ cwd: string; count: number }>;
  } {
    const purposeCounts = new Map<string, number>();
    const commandCounts = new Map<string, number>();
    const cwdCounts = new Map<string, number>();
    for (let i = this.head; i < this.launches.length; i++) {
      const entry = this.launches[i]!;
      purposeCounts.set(entry.purpose, (purposeCounts.get(entry.purpose) ?? 0) + 1);
      commandCounts.set(entry.command, (commandCounts.get(entry.command) ?? 0) + 1);
      cwdCounts.set(entry.cwd, (cwdCounts.get(entry.cwd) ?? 0) + 1);
    }
    const toCountRecord = (counts: Map<string, number>): Record<string, number> => {
      const record = Object.create(null) as Record<string, number>;
      for (const [key, count] of counts) {
        record[key] = count;
      }
      return record;
    };
    const topCwds = [...cwdCounts.entries()]
      .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
      .slice(0, MAX_TOP_CWDS)
      .map(([cwd, count]) => ({ cwd: cleanSingleLine(cwd, MAX_LOGGED_CWD_CHARS), count }));
    return {
      distinctCwds: cwdCounts.size,
      startsByPurpose: toCountRecord(purposeCounts),
      startsByCommand: toCountRecord(commandCounts),
      topCwds
    };
  }

  private buildTrigger(site: GitLaunchSite) {
    return {
      purpose: site.purpose ?? ("unspecified" as const),
      command: extractGitSubcommand(site.args),
      cwd: cleanSingleLine(site.cwd, MAX_LOGGED_CWD_CHARS),
      args: sanitizeGitArgsForLog(site.args)
    };
  }

  private rejectOpen(now: number, site: GitLaunchSite, event: "opened" | "still-open"): never {
    this.suppressedSinceOpen++;
    const retryAfterMs = Math.max(1, Math.ceil(this.openUntil - now));
    const windowLaunches = this.openWindowLaunches;
    const shouldLog = event === "opened" || now - this.lastLogAt >= this.logIntervalMs;
    if (shouldLog) {
      this.lastLogAt = now;
      const summary = this.summarizeWindow();
      this.emitLog({
        event,
        windowLaunches,
        maxLaunches: this.maxLaunches,
        windowMs: this.windowMs,
        launchesPerSecond: Math.round((windowLaunches * 1_000) / this.windowMs),
        cooldownMs: this.cooldownMs,
        retryAfterMs,
        totalTrips: this.totalTrips,
        suppressedSinceOpen: this.suppressedSinceOpen,
        ...summary,
        trigger: this.buildTrigger(site),
        stack: captureCallerStack()
      });
    }
    throw new GitLaunchCircuitOpenError({
      retryAfterMs,
      windowLaunches,
      maxLaunches: this.maxLaunches,
      windowMs: this.windowMs
    });
  }

  /**
   * Admit a Git subprocess launch right before spawning. Records the launch in
   * the rolling window or trips the circuit breaker open and throws
   * `GitLaunchCircuitOpenError` without spawning an OS process.
   */
  admit(site: GitLaunchSite): void {
    const now = this.now();
    this.maybeCloseExpired(now);
    if (this.openUntil > now) {
      this.rejectOpen(now, site, "still-open");
    }
    this.prune(now);
    const active = this.activeLaunchCount();
    if (active >= this.maxLaunches) {
      this.totalTrips++;
      this.openUntil = now + this.cooldownMs;
      this.openWindowLaunches = active;
      this.suppressedSinceOpen = 0;
      this.rejectOpen(now, site, "opened");
    }
    this.launches.push({
      at: now,
      purpose: site.purpose ?? "unspecified",
      command: extractGitSubcommand(site.args),
      cwd: site.cwd
    });
  }

  /** Snapshot current breaker state for diagnostics and tests. */
  status(): {
    open: boolean;
    retryAfterMs: number;
    windowLaunches: number;
    totalTrips: number;
    suppressedSinceOpen: number;
  } {
    const now = this.now();
    this.maybeCloseExpired(now);
    const open = this.openUntil > now;
    if (!open) this.prune(now);
    return {
      open,
      retryAfterMs: open ? Math.max(1, Math.ceil(this.openUntil - now)) : 0,
      windowLaunches: open ? this.openWindowLaunches : this.activeLaunchCount(),
      totalTrips: this.totalTrips,
      suppressedSinceOpen: this.suppressedSinceOpen
    };
  }

  /** Reset internal window and breaker state (for tests). */
  reset(): void {
    this.launches = [];
    this.head = 0;
    this.openUntil = 0;
    this.openWindowLaunches = 0;
    this.lastLogAt = -Infinity;
    this.suppressedSinceOpen = 0;
    this.totalTrips = 0;
  }
}

export const gitLaunchCircuitBreaker = new GitLaunchCircuitBreaker();
