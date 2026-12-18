// dugite is CommonJS; default-import it so the strict-ESM main bundle loads
// it (a named `import { exec }` throws at runtime).
import { spawn, type ChildProcessWithoutNullStreams, type ExecFileOptions } from "node:child_process";
import { bindGitAbort, gitProcessGroupOptions } from "./git-process-control";
import { bundledGitEnvironment, installedKeychainHelper, userSystemConfig } from "@pwrgit/mcp-server";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, parse, relative, resolve } from "node:path";
import dugite from "dugite";
import { err, ok, type GitReflinkSupport, type PwrGitError, type Result } from "@pwrgit/shared";
import { cliSearchPath } from "../forge/cli-runner";
import { logMain } from "../logs";
import { observeGitResources, currentResourceSource } from "../diagnostics/resource-usage";
import { observePausedSync } from "./sync-audit";
import { gitCpuMonitor } from "./git-cpu-monitor";
import {
  gitLaunchCircuitBreaker,
  isGitLaunchCircuitOpenError,
  type GitLaunchPurpose,
  type GitLaunchSite
} from "./git-launch-circuit-breaker";

let bundledDirectory = dugite.resolveEmbeddedGitDir();
let generatedConfigDirectory: string | null = null;
let installedGit: string | null = null;
/** A verified downloaded build of PwrGit's Git, run in place of the bundle. */
let managedDirectory: string | null = null;
/** Held while the chosen build is checked at launch; rejects when it failed. */
let gitGate: Promise<void> = Promise.resolve();

/** Set once at startup: packaged Git lives outside the asar. */
export function configureBundledGit(directory: string): void {
  bundledDirectory = directory;
}

/**
 * Set once at startup: where the system config PwrGit writes for the bundle
 * lives. Until it is set the bundle runs with Dugite's own config — no LFS
 * filter and no keychain helper — which is what keeps unit tests from writing
 * into the real app data directory.
 */
export function configureBundledGitConfig(directory: string | null): void {
  generatedConfigDirectory = directory;
}

/**
 * The installed Git chosen in Settings, or null for the bundle. Never checked
 * here: a choice that has since broken fails every command loudly instead of
 * quietly running a different Git than the one Settings names.
 */
export function useInstalledGit(path: string | null): void {
  installedGit = path;
}

/**
 * A downloaded build of PwrGit's Git (its whole directory, as the bundle's),
 * or null for the bundle. It is the bundle for every purpose — helpers,
 * templates, LFS, the generated system config and Linux's CA bundle all come
 * from it — and an installed Git chosen in Settings still outranks it. Only
 * a directory `managed/` verified this session is ever passed here.
 */
export function useManagedGit(directory: string | null): void {
  managedDirectory = directory;
}

export function managedGitDirectory(): string | null {
  return managedDirectory;
}

/**
 * Make every Git command wait for `ready` before it starts, and fail with its
 * rejection. Launch uses it while the chosen downloaded build is verified:
 * nothing runs an unchecked build, and a build that failed its check fails
 * every command loudly, as a broken installed Git does, rather than quietly
 * running the bundle instead.
 */
export function holdGitUntil(ready: Promise<void>): void {
  gitGate = ready;
  ready.catch(() => undefined);
}

/** Resolves once Git may run; rejects with the reason it may not. */
export function gitReady(): Promise<void> {
  return gitGate;
}

let reflinkCheckoutWanted = false;
let probedReflink: { path: string; version: string | null; support: GitReflinkSupport } | null = null;

/** Settings › Git › In use › Copy-on-write checkout. */
export function useReflinkCheckout(enabled: boolean): void {
  reflinkCheckoutWanted = enabled;
}

export function reflinkCheckoutEnabled(): boolean {
  return reflinkCheckoutWanted;
}

/** Record what a probe of `path` found. Kept per path, so a runtime switch
 *  stops the flag until the new Git has answered. */
export function noteGitReflinkSupport(
  path: string,
  version: string | null,
  support: GitReflinkSupport
): void {
  probedReflink = { path, version, support };
}

/** The last probe of the Git in use, or null when it has not answered. */
export function activeGitReflinkProbe(): { version: string | null; support: GitReflinkSupport } | null {
  return probedReflink !== null && probedReflink.path === activeGitPath() ? probedReflink : null;
}

/** Whether every Git process clones on checkout right now: the switch is on
 *  and the Git in use said it can. */
export function reflinkCheckoutActive(): boolean {
  return reflinkCheckoutWanted && activeGitReflinkProbe()?.support.checkout === true;
}

export const REFLINK_CHECKOUT_ARGS: readonly string[] = ["-c", "checkout.reflink=true"];

export function installedGitSelection(): string | null {
  return installedGit;
}

export function bundledGitPath(): string {
  return dugite.resolveGitBinary(bundledDirectory);
}

/** The directory the app runs as its bundle: a chosen downloaded build, or
 *  the one shipped inside the app. */
function bundleInUse(): string {
  return managedDirectory ?? bundledDirectory;
}

/** What `git` the app runs right now. */
export function activeGitPath(): string {
  return installedGit ?? (managedDirectory !== null ? dugite.resolveGitBinary(managedDirectory) : bundledGitPath());
}

/** Directories launchd hands an app opened from Finder or the Dock. */
const LAUNCHD_PATH = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);

/**
 * The PATH walked to the installed Git whose keychain helper the bundle
 * borrows. A keychain item stays readable without a prompt only by the helper
 * that stored it, which is the one the user's terminal Git runs. An app opened
 * from Finder inherits launchd's PATH, where Apple's /usr/bin/git comes before
 * Homebrew's — the reverse of a shell that ran `brew shellenv` — so Homebrew's
 * directories are tried before launchd's, and everything else keeps its order.
 */
function keychainSearchPath(): string {
  const entries = [...new Set(cliSearchPath().split(delimiter).filter(Boolean))];
  const own = entries.filter((entry) => !LAUNCHD_PATH.has(entry));
  const system = entries.filter((entry) => LAUNCHD_PATH.has(entry));
  return [...own, ...system].join(delimiter);
}

/** The installed `git-credential-osxkeychain` the bundle runs, if any. */
export function bundledKeychainHelper(): string | null {
  if (process.platform !== "darwin") return null;
  return installedKeychainHelper({ PATH: keychainSearchPath(), DEVELOPER_DIR: process.env.DEVELOPER_DIR }) ?? null;
}

export type GitOutput = { stdout: string; stderr: string; exitCode: number };

export type GitRecordOutput = {
  /** Only records accepted by the caller's predicate are retained. */
  records: string[];
  stderr: string;
  exitCode: number;
  /** More matching records existed than the bounded result could retain. */
  truncated: boolean;
};

export type GitRecordExecOptions = {
  /** Maximum matching NUL-delimited records retained in memory. */
  maxRecords: number;
  /** Maximum total characters retained across matching records. */
  maxChars: number;
  /** Ordinary records are discarded as their stream chunks arrive. */
  matches: (record: string) => boolean;
  /** Extra environment variables applied to this Git process. */
  env?: Record<string, string | undefined>;
  /** Optional attribution label for launch diagnostics and circuit breaker logs. */
  purpose?: GitLaunchPurpose;
};

/** Streaming counterpart to GitExec for large NUL-delimited metadata walks. */
export type GitRecordExec = (
  args: string[],
  cwd: string,
  options: GitRecordExecOptions
) => Promise<Result<GitRecordOutput, PwrGitError>>;

export type GitProcessEvent = {
  event: "spawn" | "exit" | "close";
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

export type GitExecOptions = {
  /** Lifecycle evidence: exit and pipe closure are distinct events. */
  onProcess?: (event: GitProcessEvent) => void;
  /** Receive stderr as Git writes it (progress output is emitted here). */
  onStderr?: (chunk: string) => void;
  /** Called whenever Git writes stdout or stderr; used by pull watchdogs. */
  onActivity?: () => void;
  /** Extra environment variables applied to this Git process. */
  env?: Record<string, string | undefined>;
  /** Abort Git and close its pipes; on POSIX also terminate its process group. */
  signal?: AbortSignal;
  /** Signal used when `signal` aborts. */
  killSignal?: ExecFileOptions["killSignal"];
  /** Written to Git's stdin, which is then closed — for `--stdin` commands
   *  such as a batched `update-ref`. */
  input?: string;
  /** Optional attribution label for launch diagnostics and circuit breaker logs. */
  purpose?: GitLaunchPurpose;
};

const MAX_LOG_DETAIL_CHARS = 1_200;
const NON_INTERACTIVE_GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "Never"
} as const;

export type GitProcessInvocation = {
  args: string[];
  processCwd: string;
};

/**
 * Keep the native Git process out of a worktree that PwrGit may delete.
 *
 * Git-for-Windows' `cmd\\git.exe` can hand execution to another process. If
 * the launcher inherits the worktree as its native cwd, Dugite can report the
 * immediate child complete while the handed-off process still prevents
 * `git worktree remove` from deleting that directory. `git -C` preserves Git's
 * repository-relative behavior while every launcher starts from the stable OS
 * temp root instead.
 */
export function gitProcessInvocation(
  args: string[],
  cwd: string
): GitProcessInvocation {
  // Copy-on-write checkout: the bundle gets it from PwrGit's generated system
  // config (`gitExecutionEnvironment`). An installed Git reads its own system
  // config, which PwrGit never writes, so it gets a per-process `-c` while on.
  const flag = installedGit !== null && reflinkCheckoutActive() ? REFLINK_CHECKOUT_ARGS : [];
  return {
    args: [...flag, "-C", cwd, ...args],
    processCwd: tmpdir()
  };
}

/** Preserve per-command overlays while enforcing the GUI's non-interactive
 * invariant even if a caller accidentally attempts to re-enable prompting. */
export function gitExecutionEnvironment(
  overrides: GitExecOptions["env"] = {},
  bundle: string = bundleInUse()
): Record<string, string | undefined> {
  return {
    ...bundledGitEnvironment(bundle, overrides, {
      configDirectory: generatedConfigDirectory,
      // Always written, off included, so the runtime's own config never
      // decides (runtime .2's forced it on). Global and repository config
      // still override it.
      checkoutReflink: installedGit === null && reflinkCheckoutActive(),
      searchPath: keychainSearchPath()
    }),
    ...NON_INTERACTIVE_GIT_ENV
  };
}

const within = (directory: string, value: string): boolean => {
  const path = relative(directory, value);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
};

let lastInstalledGitPath: {
  inheritedPath: string;
  cliPath: string;
  commandDirectory: string;
  bundle: string;
  shipped: string;
  path: string;
} | undefined;

function installedGitPath(inheritedPath: string, command: string, bundle: string, shipped: string): string {
  const windows = process.platform === "win32";
  const cliPath = windows ? "" : cliSearchPath();
  const commandDirectory = dirname(command);
  const last = lastInstalledGitPath;
  if (last?.inheritedPath === inheritedPath && last.cliPath === cliPath && last.commandDirectory === commandDirectory
    && last.bundle === bundle && last.shipped === shipped) {
    return last.path;
  }

  const entries = [inheritedPath, cliPath].join(delimiter).split(delimiter).filter(Boolean);
  const path = [...new Set([
    commandDirectory,
    ...entries.filter((entry) => !within(bundle, entry) && !within(shipped, entry))
  ])].join(delimiter);
  // Relative entries can resolve differently after a CWD change. On Windows,
  // a root like \bin also depends on the current drive.
  if (entries.every((entry) => isAbsolute(entry) && (!windows || parse(entry).root.length > 1))) {
    lastInstalledGitPath = { inheritedPath, cliPath, commandDirectory, bundle, shipped, path };
  }
  return path;
}

/**
 * An environment for an installed Git: nothing of the bundle's. Each bundle
 * variable would redirect it — `GIT_EXEC_PATH` to the bundle's helpers, the
 * generated `GIT_CONFIG_SYSTEM` in place of the installed Git's own, and the
 * bundle's directories on PATH ahead of its `git-lfs`. The installed Git's
 * own directory goes first, then the CLI search path, because an app opened
 * from Finder has no Homebrew on PATH for that Git's hooks and LFS to find.
 */
export function installedGitEnvironment(
  source: NodeJS.ProcessEnv,
  command: string
): NodeJS.ProcessEnv {
  const env = { ...source };
  const bundle = resolve(bundleInUse());
  const shipped = resolve(bundledDirectory);
  const inBundle = (value: string): boolean => within(bundle, value) || within(shipped, value);
  let inheritedPath = "";
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    const value = env[key];
    if (upper === "PATH") {
      inheritedPath = value ?? "";
      delete env[key];
    } else if (
      ["LOCAL_GIT_DIRECTORY", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR"].includes(upper) ||
      (["PREFIX", "GIT_SSL_CAINFO"].includes(upper) && value !== undefined && inBundle(value))
    ) {
      delete env[key];
    } else if (upper === "GIT_CONFIG_SYSTEM") {
      // The user's own system config, unwrapped from any a Pwr app generated;
      // with none, the installed Git reads its own.
      const user = userSystemConfig(bundle, generatedConfigDirectory, value);
      if (user === undefined) delete env[key];
      else env[key] = user;
    }
  }
  env.PATH = installedGitPath(inheritedPath, command, bundle, shipped);
  return { ...env, ...NON_INTERACTIVE_GIT_ENV };
}

export type GitLaunch = { binary: string; env: NodeJS.ProcessEnv };

/**
 * The executable and complete environment for one Git process: the installed
 * Git chosen in Settings, or the bundle. `installed` names a runtime other
 * than the one in use — Settings probes every candidate this way.
 */
export function gitLaunch(
  overrides: GitExecOptions["env"] = {},
  installed: string | null = installedGit
): GitLaunch {
  if (installed !== null) {
    return { binary: installed, env: installedGitEnvironment({ ...process.env, ...overrides }, installed) };
  }
  return bundleLaunch(bundleInUse(), overrides);
}

/** A bundle-shaped Git (the shipped one, or a downloaded build) launched the
 *  way the bundle runs: what `dugite.exec` does with the same overlay, so
 *  process.env beneath it, then that directory's own GIT_EXEC_PATH,
 *  templates, system config and (Linux) CA bundle. Settings probes a build
 *  that is not in use this way. */
export function bundleLaunch(directory: string, overrides: GitExecOptions["env"] = {}): GitLaunch {
  const { env, gitLocation } = dugite.setupEnvironment(gitExecutionEnvironment(overrides, directory));
  return { binary: gitLocation, env };
}

/** The shipped bundle's directory, never a downloaded build's. */
export function shippedBundleDirectory(): string {
  return bundledDirectory;
}

/** Name the Git that failed to start; for an installed one, say where it was chosen. */
function spawnFailureMessage(binary: string, cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  const code = (cause as { code?: unknown } | null)?.code;
  if (binary === installedGit) {
    return `The Git selected in Settings could not run (${binary}): ${message}. Choose another Git, or the bundled one, in Settings › Git.`;
  }
  return code === "ENOENT"
    ? `PwrGit's bundled Git could not run (${binary}). Reinstalling PwrGit restores it.`
    : message;
}

type ExecFileResult<T> = { stdout: T; stderr: T; exitCode: number };

/** `dugite.exec`'s contract for any Git: a non-zero exit resolves; only a
 *  failure to start (a string error code, such as ENOENT) rejects. */
function execFileGit(
  overrides: GitExecOptions["env"],
  args: string[],
  cwd: string,
  site: GitLaunchSite,
  options: {
    encoding: "utf8" | "buffer";
    signal?: AbortSignal;
    killSignal?: ExecFileOptions["killSignal"];
    processCallback?: (child: ChildProcessWithoutNullStreams) => void;
  }
): Promise<ExecFileResult<string | Buffer>> {
  // Admit synchronously before crossing `gitReady().then(...)` so a tripping
  // storm captures the full synchronous caller stack and never spawns or queues
  // past the ceiling.
  gitLaunchCircuitBreaker.admit(site);
  // The Git is picked once the gate opens, not when the command was asked
  // for: a command queued behind the launch check runs the build it chose.
  return gitReady().then(() => runExecFileGit(gitLaunch(overrides), args, cwd, site, options));
}

function runExecFileGit(
  launch: GitLaunch,
  args: string[],
  cwd: string,
  site: GitLaunchSite,
  options: {
    encoding: "utf8" | "buffer";
    signal?: AbortSignal;
    killSignal?: ExecFileOptions["killSignal"];
    processCallback?: (child: ChildProcessWithoutNullStreams) => void;
  }
): Promise<ExecFileResult<string | Buffer>> {
  return new Promise((resolveExec, rejectExec) => {
    if (options.signal?.aborted) {
      rejectExec(new Error("Git was stopped before it started.", { cause: options.signal.reason }));
      return;
    }
    let unbindAbort: (() => void) | undefined;
    // execFile does not forward `detached` to spawn. Use spawn directly so
    // cancellable commands really own the process group we terminate.
    const child = spawn(launch.binary, args, {
      cwd, env: launch.env, ...gitProcessGroupOptions(options.signal)
    });
    observeGitResources(child, args);
    gitCpuMonitor.observe(child, args);
    observePausedSync(child, site.args, site.cwd, site.purpose);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (cause) => {
      unbindAbort?.();
      rejectExec(new Error(spawnFailureMessage(launch.binary, cause), { cause }));
    });
    child.on("close", (code, signal) => {
      unbindAbort?.();
      if (code === null) {
        rejectExec(new Error(`Git stopped by ${signal ?? "an unknown signal"}.`));
        return;
      }
      const output = Buffer.concat(stdout);
      const errors = Buffer.concat(stderr);
      resolveExec({
        stdout: options.encoding === "buffer" ? output : output.toString("utf8"),
        stderr: options.encoding === "buffer" ? errors : errors.toString("utf8"),
        exitCode: code
      });
    });
    // Git can close stdin before a write lands; the exit code says what happened.
    child.stdin?.on("error", () => undefined);
    options.processCallback?.(child);
    unbindAbort = bindGitAbort(child, options.signal, options.killSignal, (terminationError) => {
      if (terminationError !== undefined) {
        logMain("error", "git", `Git process-group termination failed pid=${child.pid ?? "unknown"}: ${sanitizeGitLogDetail(terminationError)}`);
      }
      rejectExec(new Error("Git was stopped before it completed.", { cause: options.signal?.reason }));
    });
  });
}

/** Read-only probes should never compete with a mutating Git command's lock. */
export const NO_OPTIONAL_LOCKS = {
  env: { GIT_OPTIONAL_LOCKS: "0" }
} satisfies GitExecOptions;

/** Strips ANSI CSI sequences (colors, erase-to-EOL `\x1b[K`, cursor control). */
export const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;
export const MAX_GIT_OUTPUT_DETAIL_LINES = 40;
export const MAX_GIT_OUTPUT_DETAIL_CHARS = 4_000;

function redactGitCredentials(raw: string): string {
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/'"()<>]+@/gi, "$1[redacted]@")
    .replace(
      /\b(?:gh[pousr]_[a-z0-9_]{8,}|github_pat_[a-z0-9_]{8,}|gl(?:pat|rt|oas|cbt|dt)-[a-z0-9_-]{8,})\b/gi,
      "[redacted credential]"
    )
    .replace(
      /([?&](?:access_token|auth|password|token|private_token|api_key|client_secret)=)[^&\s'"()<>]+/gi,
      "$1[redacted]"
    )
    .replace(
      /(?:authorization|proxy-authorization):[^\r\n]*/gi,
      (match) => `${match.slice(0, match.indexOf(":"))}: [redacted]`
    );
}

/** Keep Git diagnostics useful in Logs without retaining common credentials. */
export function sanitizeGitLogDetail(detail: unknown): string {
  const raw =
    typeof detail === "string"
      ? detail
      : detail instanceof Error
        ? detail.message
        : (() => {
            try {
              return JSON.stringify(detail) ?? String(detail);
            } catch {
              return String(detail);
            }
          })();
  const sanitized = redactGitCredentials(raw)
    .replace(/[\r\n]+/g, " | ")
    .replace(/\s+/g, " ")
    .trim();
  return sanitized.length <= MAX_LOG_DETAIL_CHARS
    ? sanitized
    : `…${sanitized.slice(-MAX_LOG_DETAIL_CHARS)}`;
}

/** Last non-whitespace CR-delimited segment within `text.slice(start, end)`. */
function lastCrSegment(text: string, start: number, end: number): string {
  let segEnd = end;
  while (segEnd > start) {
    const cr = text.lastIndexOf("\r", segEnd - 1);
    const segStart = cr < start ? start : cr + 1;
    const raw = text.slice(segStart, segEnd);
    if (raw.trim() !== "") return raw;
    if (cr < start) break;
    segEnd = cr;
  }
  return "";
}

/**
 * Keep multi-line Git stderr readable in status cards and error details while
 * stripping ANSI escapes, CR-rewritten progress frames, and credentials.
 *
 * Scans backwards from the end so multi-megabyte `--progress` stderr does
 * O(retained tail) work instead of splitting and regex-scanning discarded lines.
 */
export function sanitizeGitOutput(detail: string): string {
  const kept: string[] = [];
  let totalChars = 0;
  let lineEnd = detail.length;

  while (lineEnd > 0 && kept.length < MAX_GIT_OUTPUT_DETAIL_LINES) {
    const nl = detail.lastIndexOf("\n", lineEnd - 1);
    const lineStart = nl + 1;
    const segment = lastCrSegment(detail, lineStart, lineEnd);
    lineEnd = nl;
    if (segment === "") continue;

    // Bound a single pathologically long line before regex scanning while
    // keeping enough tail context for credential redaction.
    const truncatedLine = segment.length > MAX_GIT_OUTPUT_DETAIL_CHARS * 2;
    const slice = truncatedLine
      ? segment.slice(-(MAX_GIT_OUTPUT_DETAIL_CHARS * 2))
      : segment;
    const cleaned = redactGitCredentials(slice.replace(ANSI_ESCAPE, "")).trim();
    if (cleaned === "") continue;

    const line =
      cleaned.length > MAX_GIT_OUTPUT_DETAIL_CHARS
        ? `…${cleaned.slice(-(MAX_GIT_OUTPUT_DETAIL_CHARS - 1))}`
        : truncatedLine
          ? `…${cleaned}`
          : cleaned;

    const separator = kept.length === 0 ? 0 : 1;
    if (totalChars + separator + line.length > MAX_GIT_OUTPUT_DETAIL_CHARS) {
      if (kept.length === 0) {
        kept.push(`…${line.slice(-(MAX_GIT_OUTPUT_DETAIL_CHARS - 1))}`);
      }
      break;
    }
    kept.push(line);
    totalChars += separator + line.length;
  }

  return kept.reverse().join("\n");
}

function gitCommandLogLabel(args: string[], cwd: string): string {
  return sanitizeGitLogDetail(`git ${args.join(" ")} (${cwd})`);
}

function abortError(signal: AbortSignal): PwrGitError {
  const reason = signal.reason;
  if (
    typeof reason === "object" &&
    reason !== null &&
    "kind" in reason &&
    "code" in reason &&
    "message" in reason
  ) {
    return reason as PwrGitError;
  }
  return {
    kind: "git",
    code: "aborted",
    message: "Git was stopped before it completed.",
    cause: reason
  };
}

function abortedSignal(options: GitExecOptions | undefined): AbortSignal | null {
  return options?.signal?.aborted === true ? options.signal : null;
}

/**
 * Runs a git command in `cwd` and resolves to the process output. Injected
 * everywhere git is needed so callers stay decoupled from dugite — tests pass
 * a system-git-backed exec instead of dugite's bundled binary.
 *
 * A completed process (any exit code) resolves to `ok`; only a spawn failure
 * resolves to `err`. Callers inspect `exitCode` when non-zero matters.
 */
export type GitExec = (
  args: string[],
  cwd: string,
  options?: GitExecOptions
) => Promise<Result<GitOutput, PwrGitError>>;

function gitSpawnFailureError(cause: unknown): PwrGitError {
  return {
    kind: "git",
    code: isGitLaunchCircuitOpenError(cause) ? "git_launch_circuit_open" : "spawn_failed",
    message: cause instanceof Error ? cause.message : String(cause),
    cause
  };
}

/** Production GitExec: dugite's bundled git binary (KTD1), or the installed
 *  Git chosen in Settings. */
export const execGit: GitExec = async (args, cwd, options) => {
  const alreadyAborted = abortedSignal(options);
  if (alreadyAborted !== null) return err(abortError(alreadyAborted));
  const site: GitLaunchSite = {
    cwd,
    args,
    purpose: options?.purpose ?? currentResourceSource() ?? "exec-git"
  };
  try {
    const invocation = gitProcessInvocation(args, cwd);
    const result = await execFileGit(options?.env, invocation.args, invocation.processCwd, site, {
      encoding: "utf8",
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.killSignal !== undefined
        ? { killSignal: options.killSignal }
        : {}),
      processCallback: (child) => {
        if (options?.onProcess !== undefined) {
          for (const event of ["spawn", "exit", "close"] as const) {
            child.on(event, () => options.onProcess?.({
              event, pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode
            }));
          }
        }
        // Always closed: nothing here answers a prompt, and a `--stdin`
        // command whose input went missing would otherwise wait for an EOF
        // that never comes. The test double closes it the same way.
        child.stdin?.end(options?.input);
        child.stdout?.on("data", () => options?.onActivity?.());
        child.stderr?.on("data", (chunk: Buffer | string) => {
          options?.onActivity?.();
          options?.onStderr?.(chunk.toString());
        });
      }
    });
    const aborted = abortedSignal(options);
    if (aborted !== null) return err(abortError(aborted));
    // Non-zero exits are logged at debug: many are routine probes (cat-file
    // -e, stash pop with conflicts), but when a command silently fails this
    // is the ground truth the Logs window surfaces.
    if (result.exitCode !== 0) {
      logMain(
        "debug",
        "git",
        `${gitCommandLogLabel(args, cwd)} exited ${result.exitCode}:`,
        sanitizeGitLogDetail(result.stderr)
      );
    }
    return ok({
      stdout: String(result.stdout),
      stderr: String(result.stderr),
      exitCode: result.exitCode
    });
  } catch (cause) {
    const aborted = abortedSignal(options);
    if (aborted !== null) return err(abortError(aborted));
    // The circuit breaker already emits rate-limited structured error logs.
    if (!isGitLaunchCircuitOpenError(cause)) {
      logMain(
        "error",
        "git",
        `${gitCommandLogLabel(args, cwd)} failed to spawn:`,
        sanitizeGitLogDetail(cause)
      );
    }
    return err(gitSpawnFailureError(cause));
  }
};

const MAX_STREAM_STDERR_CHARS = 32_768;

/**
 * Run a NUL-delimited Git query without allowing its complete stdout to be
 * buffered by Dugite. This is for metadata commands such as ls-tree and
 * ls-files where a million ordinary tracked paths may precede the handful of
 * records the caller needs. Non-matching records are discarded immediately;
 * once either the record or retained-character limit would be exceeded, Git
 * is stopped and the bounded result is marked truncated.
 */
export const execGitRecords: GitRecordExec = (args, cwd, options) => {
  const site: GitLaunchSite = {
    cwd,
    args,
    purpose: options.purpose ?? currentResourceSource() ?? "exec-git-records"
  };
  try {
    gitLaunchCircuitBreaker.admit(site);
  } catch (cause) {
    return Promise.resolve(err(gitSpawnFailureError(cause)));
  }
  return gitReady().then(
    () => runGitRecords(args, cwd, options),
    (cause: unknown) => err(gitSpawnFailureError(cause))
  );
};

const runGitRecords: GitRecordExec = (args, cwd, options) =>
  new Promise((resolveResult) => {
    let child: ChildProcessWithoutNullStreams;
    const launch = gitLaunch(options.env);
    try {
      const invocation = gitProcessInvocation(args, cwd);
      child = spawn(launch.binary, invocation.args, {
        cwd: invocation.processCwd,
        env: launch.env
      });
      observeGitResources(child, invocation.args);
      gitCpuMonitor.observe(child, invocation.args);
      observePausedSync(child, args, cwd, options.purpose);
    } catch (cause) {
      resolveResult(err(gitSpawnFailureError(cause)));
      return;
    }

    const records: string[] = [];
    let retainedChars = 0;
    let remainder = "";
    let stderr = "";
    let truncated = false;
    let settled = false;

    const finish = (result: Result<GitRecordOutput, PwrGitError>): void => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      // Once intentionally truncated, keep draining the pipe until the process
      // exits but retain no more bytes if termination is not instantaneous.
      if (truncated) return;
      remainder += chunk;
      if (remainder.length > options.maxChars) {
        truncated = true;
        remainder = "";
        child.kill();
        return;
      }
      let boundary = remainder.indexOf("\0");
      while (boundary >= 0) {
        const record = remainder.slice(0, boundary);
        remainder = remainder.slice(boundary + 1);
        if (record !== "" && options.matches(record)) {
          if (
            records.length >= options.maxRecords ||
            retainedChars + record.length > options.maxChars
          ) {
            truncated = true;
            remainder = "";
            child.kill();
            return;
          }
          records.push(record);
          retainedChars += record.length;
        }
        boundary = remainder.indexOf("\0");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-MAX_STREAM_STDERR_CHARS);
    });
    child.on("error", (cause) => {
      finish(
        err({
          kind: "git",
          code: "spawn_failed",
          message: spawnFailureMessage(launch.binary, cause),
          cause
        })
      );
    });
    child.on("close", (exitCode) => {
      finish(
        ok({
          records,
          stderr,
          // A deliberate bound is a successful partial query even though the
          // terminated process can report a platform-specific signal code.
          exitCode: truncated ? 0 : (exitCode ?? 1),
          truncated
        })
      );
    });
  });

export type GitBinaryOutput = {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
};

/**
 * Like `GitExec`, but keeps stdout as raw bytes. Blob contents (image
 * previews) must not go through utf8 decoding — it replaces every byte that
 * isn't valid UTF-8 and silently corrupts the file.
 */
export type GitExecBinary = (
  args: string[],
  cwd: string
) => Promise<Result<GitBinaryOutput, PwrGitError>>;

/** Production GitExecBinary: the same runtime as `execGit`. */
export const execGitBinary: GitExecBinary = async (args, cwd) => {
  const site: GitLaunchSite = {
    cwd,
    args,
    purpose: currentResourceSource() ?? "exec-git-binary"
  };
  try {
    const invocation = gitProcessInvocation(args, cwd);
    const result = await execFileGit(NO_OPTIONAL_LOCKS.env, invocation.args, invocation.processCwd, site, {
      encoding: "buffer"
    });
    return ok({
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout),
      stderr: result.stderr.toString(),
      exitCode: result.exitCode
    });
  } catch (cause) {
    if (!isGitLaunchCircuitOpenError(cause)) {
      logMain(
        "error",
        "git",
        `${gitCommandLogLabel(args, cwd)} failed to spawn:`,
        sanitizeGitLogDetail(cause)
      );
    }
    return err(gitSpawnFailureError(cause));
  }
};

/** Turn a non-zero git exit into a typed error; pass through ok output. */
export function requireExit0(
  output: GitOutput,
  args: string[]
): Result<GitOutput, PwrGitError> {
  if (output.exitCode !== 0) {
    return err({
      kind: "git",
      code: `exit_${output.exitCode}`,
      message:
        output.stderr.trim() !== ""
          ? output.stderr.trim()
          : `git ${args.join(" ")} exited ${output.exitCode}`
    });
  }
  return ok(output);
}
