import {
  err,
  ok,
  type PwrGitError,
  type Result,
  type SshRemoteRecovery
} from "@pwrgit/shared";
import { requireExit0, type GitExec } from "./dugite";

export const SSH_RECOVERY_TEST_TIMEOUT_MS = 15_000;

// BatchMode prevents password, passphrase, and host-key confirmation prompts
// from reopening the GUI process's controlling terminal. User ~/.ssh/config,
// ssh-agent identities, ProxyJump, and host aliases still apply.
export const SSH_RECOVERY_OPENSSH_OPTIONS =
  "-oBatchMode=yes -oNumberOfPasswordPrompts=0 -oConnectTimeout=10 -oConnectionAttempts=1";

export const SSH_RECOVERY_COMMAND = `ssh ${SSH_RECOVERY_OPENSSH_OPTIONS}`;

// Git's connect.c recognizes these explicit non-OpenSSH ssh.variant values;
// "auto" auto-detects from the executable basename, and any other value is
// treated as OpenSSH ("ssh").
const NON_OPENSSH_VARIANTS = new Set([
  "simple",
  "plink",
  "putty",
  "tortoiseplink"
]);

const SHELL_COMMAND_SEPARATORS = new Set([";", ";;", "&", "&&", "|", "||", "|&", "(", ")"]);
const SHELL_RESERVED_WORDS = new Set([
  "{",
  "}",
  "!",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "case",
  "esac",
  "in",
  "for",
  "while",
  "until"
]);

function posixSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isOpenSshBinaryName(executable: string): boolean {
  const lastSep = Math.max(executable.lastIndexOf("/"), executable.lastIndexOf("\\"));
  const base = (lastSep >= 0 ? executable.slice(lastSep + 1) : executable).toLowerCase();
  const withoutExe = base.endsWith(".exe") ? base.slice(0, -4) : base;
  return withoutExe === "ssh";
}

type ShellToken = {
  text: string;
  kind: "word" | "operator" | "io_number";
  hadQuotesOrEscape: boolean;
  isEnvAssignment: boolean;
};

type ShellCommandAnalysis = {
  canAppendOptions: boolean;
  simpleCommandExecutable: string | null;
};

/**
 * Inspect a `GIT_SSH_COMMAND` / `core.sshCommand` shell string (which Git runs
 * via POSIX `sh -c`) to determine whether OpenSSH options can be safely
 * appended at the end and, for simple commands, what executable runs.
 */
function analyzeShellCommand(command: string): ShellCommandAnalysis {
  if (command.trim() === "" || /[\r\n\0]/.test(command)) {
    return { canAppendOptions: false, simpleCommandExecutable: null };
  }

  const tokens: ShellToken[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inWord = false;
  let hadQuotesOrEscape = false;
  let pureDigitsUnquoted = true;
  let envVarValid = true;
  let envHasEquals = false;
  let buf = "";
  let sawComment = false;
  let sawOperator = false;
  let sawBacktick = false;
  let sawHeredoc = false;
  let parenDepth = 0;

  const flushWord = (beforeRedir = false): void => {
    if (!inWord) return;
    const isIoNumber = beforeRedir && pureDigitsUnquoted && buf.length > 0;
    tokens.push({
      text: buf,
      kind: isIoNumber ? "io_number" : "word",
      hadQuotesOrEscape,
      isEnvAssignment: !isIoNumber && envHasEquals && envVarValid
    });
    buf = "";
    inWord = false;
    hadQuotesOrEscape = false;
    pureDigitsUnquoted = true;
    envVarValid = true;
    envHasEquals = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        buf += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (escaped) {
        // In POSIX double quotes, `\` escapes only `"`, `\`, `$`, and `` ` ``.
        // Any other `\x` (including Windows drive paths) keeps the backslash.
        if (ch === '"' || ch === "\\" || ch === "$" || ch === "`") {
          buf += ch;
        } else {
          buf += `\\${ch}`;
        }
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "`") {
        sawBacktick = true;
        break;
      } else if (ch === '"') {
        quote = null;
      } else {
        buf += ch;
      }
      continue;
    }

    if (escaped) {
      buf += ch;
      inWord = true;
      hadQuotesOrEscape = true;
      pureDigitsUnquoted = false;
      if (!envHasEquals) envVarValid = false;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      inWord = true;
      hadQuotesOrEscape = true;
      pureDigitsUnquoted = false;
      if (!envHasEquals) envVarValid = false;
      continue;
    }
    if (ch === "`") {
      sawBacktick = true;
      break;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      hadQuotesOrEscape = true;
      pureDigitsUnquoted = false;
      if (!envHasEquals) envVarValid = false;
      continue;
    }
    if (ch === " " || ch === "\t") {
      flushWord();
      continue;
    }
    if (ch === "#" && !inWord) {
      sawComment = true;
      break;
    }
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">"
    ) {
      flushWord(ch === "<" || ch === ">");
      const next = command[i + 1];
      let op = ch;
      if (
        (ch === "&" && next === "&") ||
        (ch === "|" && (next === "|" || next === "&")) ||
        (ch === ";" && next === ";") ||
        (ch === "<" && (next === "<" || next === "&" || next === ">")) ||
        (ch === ">" && (next === ">" || next === "&" || next === "|"))
      ) {
        op = `${ch}${next}`;
        i += 1;
      }
      if (op === "(") {
        parenDepth += 1;
      } else if (op === ")") {
        parenDepth -= 1;
        if (parenDepth < 0) {
          return { canAppendOptions: false, simpleCommandExecutable: null };
        }
      } else if (op === "<<") {
        sawHeredoc = true;
        break;
      }
      tokens.push({
        text: op,
        kind: "operator",
        hadQuotesOrEscape: false,
        isEnvAssignment: false
      });
      sawOperator = true;
      continue;
    }

    if (ch < "0" || ch > "9") {
      pureDigitsUnquoted = false;
    }
    if (!envHasEquals) {
      if (ch === "=") {
        envHasEquals = buf.length > 0 && envVarValid;
        if (!envHasEquals) envVarValid = false;
      } else if (buf.length === 0) {
        if (!/[A-Za-z_]/.test(ch)) envVarValid = false;
      } else if (!/[A-Za-z0-9_]/.test(ch)) {
        envVarValid = false;
      }
    }

    buf += ch;
    inWord = true;
  }

  if (quote !== null || escaped || sawBacktick || sawHeredoc || parenDepth !== 0) {
    return { canAppendOptions: false, simpleCommandExecutable: null };
  }
  flushWord();

  if (tokens.length === 0) {
    return { canAppendOptions: false, simpleCommandExecutable: null };
  }

  const last = tokens[tokens.length - 1]!;
  // Find the start of the trailing command segment after the last separator.
  let segmentStart = 0;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i]!;
    if (token.kind === "operator" && SHELL_COMMAND_SEPARATORS.has(token.text)) {
      segmentStart = i + 1;
      break;
    }
  }

  let segmentExecutable: ShellToken | null = null;
  let lastCommandWord: ShellToken | null = null;
  for (let i = segmentStart; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "io_number") {
      continue;
    }
    if (token.kind === "operator") {
      // Skip redirection target token (`> file`, `2>&1`, etc.).
      i += 1;
      continue;
    }
    if (segmentExecutable === null && token.isEnvAssignment) {
      continue;
    }
    if (segmentExecutable === null) {
      segmentExecutable = token;
    }
    lastCommandWord = token;
  }

  const lastIsReservedWord =
    !last.hadQuotesOrEscape && SHELL_RESERVED_WORDS.has(last.text);
  const execIsReservedWord =
    segmentExecutable !== null &&
    !segmentExecutable.hadQuotesOrEscape &&
    SHELL_RESERVED_WORDS.has(segmentExecutable.text);

  const canAppendOptions =
    !sawComment &&
    last.kind === "word" &&
    lastCommandWord !== null &&
    lastCommandWord.text !== "--" &&
    !lastIsReservedWord &&
    segmentExecutable !== null &&
    !execIsReservedWord;

  return {
    canAppendOptions,
    simpleCommandExecutable:
      !sawOperator && !sawComment && segmentExecutable !== null && !execIsReservedWord
        ? segmentExecutable.text
        : null
  };
}

function readEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  caseInsensitive: boolean
): string | undefined {
  if (!caseInsensitive) return env[name];
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return env[name];
}

function clearDifferentlyCasedKeys(
  env: NodeJS.ProcessEnv,
  canonicalName: string,
  target: Record<string, string | undefined>,
  caseInsensitive: boolean
): void {
  if (!caseInsensitive) return;
  const upper = canonicalName.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key !== canonicalName && key.toUpperCase() === upper) {
      target[key] = undefined;
    }
  }
}

export type SshRecoveryConfig = {
  env?: NodeJS.ProcessEnv;
  coreSshCommand?: string;
  sshVariant?: string;
  /** Case-insensitive env lookup/dedup (defaults to `process.platform === "win32"`). */
  caseInsensitiveEnv?: boolean;
};

/**
 * Resolve the environment overrides for `testSshRemoteRecovery`'s `ls-remote`
 * probe while honoring Git's own SSH precedence (`GIT_SSH_COMMAND` ->
 * `core.sshCommand` -> `GIT_SSH` -> `ssh`) and variant rules
 * (`GIT_SSH_VARIANT` -> `ssh.variant` -> auto-detect).
 *
 * OpenSSH non-interactive/timeout options are appended only when the effective
 * SSH client is OpenSSH-compatible and the command syntax can safely accept
 * trailing flags. Non-OpenSSH clients (e.g. `plink`, `tortoiseplink`, `simple`)
 * and custom wrappers without an explicit OpenSSH variant run untouched, while
 * `SSH_ASKPASS_REQUIRE=never`, closed stdin, a detached POSIX session, and the
 * caller's AbortSignal timeout still preserve GUI non-interactive safety.
 */
export function resolveSshRecoveryEnv(
  config: SshRecoveryConfig = {}
): Record<string, string | undefined> {
  const env = config.env ?? {};
  const caseInsensitive = config.caseInsensitiveEnv ?? process.platform === "win32";
  const base: Record<string, string | undefined> = {
    SSH_ASKPASS_REQUIRE: "never"
  };
  clearDifferentlyCasedKeys(env, "SSH_ASKPASS_REQUIRE", base, caseInsensitive);

  const withGitSshCommand = (value: string): Record<string, string | undefined> => {
    const next: Record<string, string | undefined> = {
      ...base,
      GIT_SSH_COMMAND: value
    };
    clearDifferentlyCasedKeys(env, "GIT_SSH_COMMAND", next, caseInsensitive);
    return next;
  };

  const envGitSshCommand = readEnvVar(env, "GIT_SSH_COMMAND", caseInsensitive);
  const envGitSsh = readEnvVar(env, "GIT_SSH", caseInsensitive);
  const envGitSshVariant = readEnvVar(env, "GIT_SSH_VARIANT", caseInsensitive);

  let source: "git_ssh_command" | "core_ssh_command" | "git_ssh" | "default";
  let raw: string;
  if (envGitSshCommand !== undefined) {
    source = "git_ssh_command";
    raw = envGitSshCommand;
  } else if (config.coreSshCommand !== undefined) {
    source = "core_ssh_command";
    raw = config.coreSshCommand;
  } else if (envGitSsh !== undefined) {
    source = "git_ssh";
    raw = envGitSsh;
  } else {
    source = "default";
    raw = "ssh";
  }

  const configuredVariant = envGitSshVariant ?? config.sshVariant;

  if (source === "default") {
    const isOpenSsh =
      configuredVariant === undefined ||
      configuredVariant === "auto" ||
      !NON_OPENSSH_VARIANTS.has(configuredVariant);
    return isOpenSsh ? withGitSshCommand(SSH_RECOVERY_COMMAND) : base;
  }

  if (raw.trim() === "" || /[\r\n\0]/.test(raw)) {
    return base;
  }

  if (source === "git_ssh") {
    const isOpenSsh =
      configuredVariant !== undefined && configuredVariant !== "auto"
        ? !NON_OPENSSH_VARIANTS.has(configuredVariant)
        : isOpenSshBinaryName(raw);
    if (!isOpenSsh) return base;
    return withGitSshCommand(`${posixSingleQuote(raw)} ${SSH_RECOVERY_OPENSSH_OPTIONS}`);
  }

  const analysis = analyzeShellCommand(raw);
  if (!analysis.canAppendOptions) return base;
  const isOpenSsh =
    configuredVariant !== undefined && configuredVariant !== "auto"
      ? !NON_OPENSSH_VARIANTS.has(configuredVariant)
      : analysis.simpleCommandExecutable !== null &&
        isOpenSshBinaryName(analysis.simpleCommandExecutable);
  if (!isOpenSsh) return base;
  return withGitSshCommand(`${raw} ${SSH_RECOVERY_OPENSSH_OPTIONS}`);
}

async function readGitSshConfig(
  git: GitExec,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<Result<{ coreSshCommand?: string; sshVariant?: string }>> {
  const caseInsensitive = process.platform === "win32";
  if (
    readEnvVar(env, "GIT_SSH_COMMAND", caseInsensitive) !== undefined &&
    readEnvVar(env, "GIT_SSH_VARIANT", caseInsensitive) !== undefined
  ) {
    return ok({});
  }
  const args = [
    "config",
    "--null",
    "--get-regexp",
    "^(core\\.sshcommand|ssh\\.variant)$"
  ];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 1) return ok({});
  if (raw.value.exitCode !== 0) {
    const checked = requireExit0(raw.value, args);
    return checked.ok ? ok({}) : checked;
  }

  let coreSshCommand: string | undefined;
  let sshVariant: string | undefined;
  for (const record of raw.value.stdout.split("\0")) {
    if (record === "") continue;
    const sep = record.indexOf("\n");
    if (sep < 0) {
      // A valueless key (e.g. `[core]\n\tsshCommand` with no `=`) is a Git
      // config error. Clear any lower-precedence value so we do not inject
      // GIT_SSH_COMMAND and mask Git's own config diagnostic.
      if (record === "core.sshcommand") coreSshCommand = "";
      else if (record === "ssh.variant") sshVariant = undefined;
      continue;
    }
    const key = record.slice(0, sep);
    const value = record.slice(sep + 1);
    if (key === "core.sshcommand") coreSshCommand = value;
    else if (key === "ssh.variant") sshVariant = value;
  }
  return ok({
    ...(coreSshCommand !== undefined ? { coreSshCommand } : {}),
    ...(sshVariant !== undefined ? { sshVariant } : {})
  });
}

export function githubHttpsToSsh(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, rawRepo] = parts;
  if (owner === undefined || rawRepo === undefined) return null;
  const repo = rawRepo.replace(/\.git$/i, "");
  if (owner === "" || repo === "") return null;
  return `git@github.com:${owner}/${repo}.git`;
}

async function output(
  git: GitExec,
  cwd: string,
  args: string[]
): Promise<Result<string>> {
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  return checked.ok ? ok(checked.value.stdout.trim()) : checked;
}

async function inspectNamedRemoteRecovery(
  git: GitExec,
  cwd: string,
  remoteName: string
): Promise<Result<SshRemoteRecovery | null>> {
  if (remoteName === "" || remoteName === "." || remoteName.startsWith("-")) {
    return ok(null);
  }

  const fetchUrlRaw = await git(["remote", "get-url", remoteName], cwd);
  if (!fetchUrlRaw.ok) return fetchUrlRaw;
  if (fetchUrlRaw.value.exitCode !== 0) {
    // Exit 2 is Git's "No such remote" — nothing to recover.
    if (fetchUrlRaw.value.exitCode === 2) return ok(null);
    const checked = requireExit0(fetchUrlRaw.value, [
      "remote",
      "get-url",
      remoteName
    ]);
    return checked.ok ? ok(null) : checked;
  }
  const fetchUrl = fetchUrlRaw.value.stdout.trim();
  const sshUrl = githubHttpsToSsh(fetchUrl);
  if (sshUrl === null) return ok(null);

  const pushUrlsRaw = await git(
    ["config", "--get-all", `remote.${remoteName}.pushurl`],
    cwd
  );
  if (!pushUrlsRaw.ok) return pushUrlsRaw;
  if (pushUrlsRaw.value.exitCode !== 0 && pushUrlsRaw.value.exitCode !== 1) {
    const checked = requireExit0(pushUrlsRaw.value, [
      "config",
      "--get-all",
      `remote.${remoteName}.pushurl`
    ]);
    if (!checked.ok) return err(checked.error);
    return err({
      kind: "remote",
      code: "remote_config_failed",
      message: "Could not inspect the remote push URL configuration."
    });
  }
  const pushUrlWillAlsoChange = pushUrlsRaw.value.stdout.trim() === "";

  return ok({
    remote: remoteName,
    httpsUrl: fetchUrl,
    sshUrl,
    pushUrlWillAlsoChange
  });
}

/** Inspect only local Git config; this never contacts a remote. */
export async function inspectSshRemoteRecovery(
  git: GitExec,
  cwd: string,
  targetRemote?: string
): Promise<Result<SshRemoteRecovery | null>> {
  if (targetRemote !== undefined) {
    return inspectNamedRemoteRecovery(git, cwd, targetRemote.trim());
  }

  const branch = await output(git, cwd, ["branch", "--show-current"]);
  if (!branch.ok) return branch;

  if (branch.value !== "") {
    const remote = await output(git, cwd, [
      "config",
      "--get",
      `branch.${branch.value}.remote`
    ]);
    if (!remote.ok) {
      if (remote.error.code !== "exit_1") return remote;
    } else if (remote.value !== "") {
      return inspectNamedRemoteRecovery(git, cwd, remote.value);
    }
  }

  // Git falls back to `origin` for bare `git fetch` on a detached HEAD or a
  // branch with no configured tracking remote.
  return inspectNamedRemoteRecovery(git, cwd, "origin");
}

/**
 * Resolve the remote a bare `git push` actually targets, in Git's own order:
 * `branch.<name>.pushRemote` -> `remote.pushDefault` -> `branch.<name>.remote`.
 * Reads `branch --show-current` once.
 */
async function resolveBarePushRemote(
  git: GitExec,
  cwd: string
): Promise<Result<string | null>> {
  const branch = await output(git, cwd, ["branch", "--show-current"]);
  if (!branch.ok) return branch;

  const keys =
    branch.value === ""
      ? ["remote.pushDefault"]
      : [
          `branch.${branch.value}.pushRemote`,
          "remote.pushDefault",
          `branch.${branch.value}.remote`
        ];
  for (const key of keys) {
    const value = await output(git, cwd, ["config", "--get", key]);
    if (!value.ok) {
      if (value.error.code === "exit_1") continue;
      return value;
    }
    if (value.value !== "") return ok(value.value);
  }
  return ok(null);
}

/**
 * The same recovery, offered for a failed push only when applying it changes
 * the address that push used.
 *
 * The recovery rewrites the destination remote's fetch URL. When `targetRemote`
 * is omitted (bare `git push`), Git's actual push destination is resolved first
 * (`branch.<name>.pushRemote` -> `remote.pushDefault` -> `branch.<name>.remote`),
 * so triangular fork workflows still recover the remote that failed. A separate
 * `remote.<dest>.pushurl` keeps HTTPS after changing the fetch URL, so no
 * recovery is offered there.
 */
export async function inspectSshPushRecovery(
  git: GitExec,
  cwd: string,
  targetRemote?: string
): Promise<Result<SshRemoteRecovery | null>> {
  let remoteName: string;
  if (targetRemote !== undefined) {
    remoteName = targetRemote.trim();
  } else {
    const resolved = await resolveBarePushRemote(git, cwd);
    if (!resolved.ok) return resolved;
    if (resolved.value === null) return ok(null);
    remoteName = resolved.value;
  }

  const inspected = await inspectNamedRemoteRecovery(git, cwd, remoteName);
  if (!inspected.ok || inspected.value === null) return inspected;
  return ok(inspected.value.pushUrlWillAlsoChange ? inspected.value : null);
}

/**
 * Inspect a list of candidate remotes in order, using a single `git config`
 * read so multi-remote repositories stay O(1) in Git process starts.
 */
export async function inspectSshRemotesRecovery(
  git: GitExec,
  cwd: string,
  remotes: readonly string[],
  operation: "fetch" | "pull" | "push"
): Promise<Result<SshRemoteRecovery | null>> {
  const unique = [
    ...new Set(
      remotes
        .map((r) => r.trim())
        .filter((r) => r !== "" && r !== "." && !r.startsWith("-"))
    )
  ];
  if (unique.length === 0) return ok(null);
  if (unique.length === 1) {
    return operation === "push"
      ? inspectSshPushRecovery(git, cwd, unique[0]!)
      : inspectSshRemoteRecovery(git, cwd, unique[0]!);
  }

  const raw = await git(
    [
      "config",
      "--null",
      "--get-regexp",
      "^(remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadOf|pushInsteadOf))$"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 1) return ok(null);
  if (raw.value.exitCode !== 0) {
    const checked = requireExit0(raw.value, [
      "config",
      "--null",
      "--get-regexp"
    ]);
    return checked.ok ? ok(null) : checked;
  }

  const fetchUrlByRemote = new Map<string, string>();
  const hasPushUrl = new Set<string>();
  const insteadOfPrefixes: string[] = [];
  const pushInsteadOfPrefixes: string[] = [];

  for (const record of raw.value.stdout.split("\0")) {
    if (record === "") continue;
    const sep = record.indexOf("\n");
    if (sep < 0) continue;
    const key = record.slice(0, sep);
    const value = record.slice(sep + 1).trim();
    if (key.startsWith("url.")) {
      if (value !== "" && key.endsWith(".insteadof")) {
        insteadOfPrefixes.push(value);
      } else if (value !== "" && key.endsWith(".pushinsteadof")) {
        pushInsteadOfPrefixes.push(value);
      }
      continue;
    }
    if (!key.startsWith("remote.")) continue;
    if (key.endsWith(".url")) {
      const name = key.slice("remote.".length, -".url".length);
      if (value !== "") fetchUrlByRemote.set(name, value);
    } else if (key.endsWith(".pushurl")) {
      const name = key.slice("remote.".length, -".pushurl".length);
      if (value === "") hasPushUrl.delete(name);
      else hasPushUrl.add(name);
    }
  }

  for (const name of unique) {
    const pushUrlWillAlsoChange = !hasPushUrl.has(name);
    if (operation === "push" && !pushUrlWillAlsoChange) continue;
    const fetchUrl = fetchUrlByRemote.get(name);
    if (fetchUrl === undefined) continue;
    if (
      operation === "push" &&
      pushInsteadOfPrefixes.some((prefix) => fetchUrl.startsWith(prefix))
    ) {
      const effectivePush = await output(git, cwd, ["remote", "get-url", "--push", name]);
      if (!effectivePush.ok) return effectivePush;
      if (githubHttpsToSsh(effectivePush.value) === null) continue;
    }
    const affectedByInsteadOf = insteadOfPrefixes.some((prefix) =>
      fetchUrl.startsWith(prefix)
    );
    if (affectedByInsteadOf) {
      // Only ask Git to resolve `insteadOf` for remotes whose raw URL actually
      // matches a configured `url.<base>.insteadOf` prefix.
      const checked = await inspectNamedRemoteRecovery(git, cwd, name);
      if (!checked.ok) return checked;
      if (
        checked.value !== null &&
        (operation !== "push" || checked.value.pushUrlWillAlsoChange)
      ) {
        return ok(checked.value);
      }
      continue;
    }
    const sshUrl = githubHttpsToSsh(fetchUrl);
    if (sshUrl === null) continue;
    return ok({
      remote: name,
      httpsUrl: fetchUrl,
      sshUrl,
      pushUrlWillAlsoChange
    });
  }
  return ok(null);
}

function sameRecovery(
  current: SshRemoteRecovery | null,
  reviewed: SshRemoteRecovery
): boolean {
  return (
    current !== null &&
    current.remote === reviewed.remote &&
    current.httpsUrl === reviewed.httpsUrl &&
    current.sshUrl === reviewed.sshUrl &&
    current.pushUrlWillAlsoChange === reviewed.pushUrlWillAlsoChange
  );
}

async function revalidateRecovery(
  git: GitExec,
  cwd: string,
  reviewed: SshRemoteRecovery
): Promise<Result<SshRemoteRecovery>> {
  const inspected = await inspectSshRemoteRecovery(git, cwd, reviewed.remote);
  if (!inspected.ok) return inspected;
  if (!sameRecovery(inspected.value, reviewed)) {
    return err({
      kind: "remote",
      code: "remote_changed",
      message:
        "The checked-out branch, upstream, or remote URL changed. Try the operation again to inspect the current authentication failure."
    });
  }
  return ok(reviewed);
}

function sshTestFailure(stderr: string): PwrGitError {
  const detail = stderr.trim();
  if (/host key verification failed|authenticity of host/i.test(detail)) {
    return {
      kind: "remote",
      code: "ssh_host_unverified",
      message:
        "SSH could not verify github.com on this machine. Verify the GitHub SSH host key outside PwrGit, then test again."
    };
  }
  if (/permission denied|publickey|could not read from remote repository/i.test(detail)) {
    return {
      kind: "remote",
      code: "ssh_authentication_failed",
      message:
        "SSH reached GitHub but could not read this repository with the available keys."
    };
  }
  return {
    kind: "remote",
    code: "ssh_test_failed",
    message:
      "SSH could not read this repository. Check the network, SSH configuration, and repository access, then test again."
  };
}

/** Test Git ref access only. No fetch, ref update, checkout, or LFS transfer. */
export async function testSshRemoteRecovery(
  git: GitExec,
  cwd: string,
  reviewed: SshRemoteRecovery,
  timeoutMs = SSH_RECOVERY_TEST_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env
): Promise<Result<void>> {
  const valid = await revalidateRecovery(git, cwd, reviewed);
  if (!valid.ok) return valid;

  const sshConfig = await readGitSshConfig(git, cwd, env);
  if (!sshConfig.ok) return sshConfig;
  const recoveryEnv = resolveSshRecoveryEnv({
    env,
    ...sshConfig.value
  });

  const controller = new AbortController();
  const timeoutError: PwrGitError = {
    kind: "remote",
    code: "ssh_test_timed_out",
    message: `SSH did not complete within ${Math.ceil(timeoutMs / 1_000)} seconds.`
  };
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  try {
    const raw = await git(
      ["ls-remote", "--symref", reviewed.sshUrl, "HEAD"],
      cwd,
      {
        signal: controller.signal,
        killSignal: "SIGKILL",
        env: recoveryEnv
      }
    );
    if (!raw.ok) return raw;
    return raw.value.exitCode === 0
      ? ok(undefined)
      : err(sshTestFailure(raw.value.stderr));
  } finally {
    clearTimeout(timer);
  }
}

/** Change only the reviewed fetch URL; an explicit custom pushurl is kept. */
export async function applySshRemoteRecovery(
  git: GitExec,
  cwd: string,
  reviewed: SshRemoteRecovery
): Promise<Result<void>> {
  const valid = await revalidateRecovery(git, cwd, reviewed);
  if (!valid.ok) return valid;
  const args = ["remote", "set-url", reviewed.remote, reviewed.sshUrl];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) {
    return err({
      kind: "remote",
      code: "remote_update_failed",
      message: checked.error.message
    });
  }
  return ok(undefined);
}
