import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { ok, type Result } from "@pwrgit/shared";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

export type ScopedConfigEntry = {
  scope: string;
  origin: string;
  key: string;
  value: string | null;
};

export type ScopedConfiguration = {
  /** Effective values by Git's normalized key (same shape as `--null --list --includes`). */
  values: Map<string, Array<string | null>>;
  /** Full entries with scope and origin preserved for conditional-include analysis. */
  entries: ScopedConfigEntry[];
};

export function parseGitBoolean(value: string | null): boolean | null {
  if (value === null || ["true", "yes", "on", "1"].includes(value.toLowerCase())) return true;
  if (["", "false", "no", "off", "0"].includes(value.toLowerCase())) return false;
  return null;
}

/**
 * Parse `git config --show-scope --show-origin --null --list --includes`.
 * Each entry is three NUL-delimited fields: `scope`, `origin`, and either
 * `key\nvalue` or bare `key` (valueless boolean).
 */
export function parseScopedConfiguration(stdout: string): ScopedConfiguration | null {
  if (stdout === "") {
    return { values: new Map(), entries: [] };
  }
  if (!stdout.endsWith("\0")) return null;
  const fields = stdout.split("\0").slice(0, -1);
  if (fields.length % 3 !== 0) return null;
  const values = new Map<string, Array<string | null>>();
  const entries: ScopedConfigEntry[] = [];
  for (let i = 0; i < fields.length; i += 3) {
    const scope = fields[i]!;
    const origin = fields[i + 1]!;
    const record = fields[i + 2]!;
    const newline = record.indexOf("\n");
    const key = newline < 0 ? record : record.slice(0, newline);
    const value = newline < 0 ? null : record.slice(newline + 1);
    const list = values.get(key) ?? [];
    list.push(value);
    values.set(key, list);
    entries.push({ scope, origin, key, value });
  }
  return { values, entries };
}

export async function readScopedConfigurationResult(
  git: GitExec,
  cwd: string
): Promise<Result<ScopedConfiguration | null>> {
  const raw = await git(
    ["config", "--show-scope", "--show-origin", "--null", "--list", "--includes"],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) return ok(null);
  return ok(parseScopedConfiguration(raw.value.stdout));
}

export async function readScopedConfiguration(
  git: GitExec,
  cwd: string
): Promise<ScopedConfiguration | null> {
  const res = await readScopedConfigurationResult(git, cwd);
  return res.ok ? res.value : null;
}

/**
 * Keys that can affect branch tracking, remote endpoints/refspecs, or
 * repository/worktree layout across linked checkouts of the same repository.
 */
export function isTrackingOrLayoutConfigKey(section: string, key: string): boolean {
  if (section === "remote") return true;
  if (section === "branch") {
    return key === "remote" || key === "merge" || key === "pushremote";
  }
  if (section === "url") {
    return key === "insteadof" || key === "pushinsteadof";
  }
  if (section === "core") {
    return key === "bare" || key === "worktree" || key === "repositoryformatversion";
  }
  if (section === "extensions") {
    return key === "worktreeconfig";
  }
  if (section === "fetch") {
    return key === "prune" || key === "prunetags";
  }
  if (section === "checkout") {
    return key === "defaultremote";
  }
  return false;
}

type ParsedFileEntry = {
  section: string;
  key: string;
  value: string | null;
};

/**
 * Parse a Git config file into `(section, key, value)` records.
 * Returns `null` on malformed syntax so callers fail closed.
 */
export function parseGitConfigFile(content: string): ParsedFileEntry[] | null {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const entries: ParsedFileEntry[] = [];
  let section: string | null = null;
  let i = 0;
  const len = text.length;

  const skipHorizontalSpace = (): void => {
    while (i < len && (text[i] === " " || text[i] === "\t")) i++;
  };

  const skipCommentToLineEnd = (): void => {
    while (i < len && text[i] !== "\n") i++;
    if (i < len && text[i] === "\n") i++;
  };

  while (i < len) {
    skipHorizontalSpace();
    if (i >= len) break;
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "#" || ch === ";") {
      skipCommentToLineEnd();
      continue;
    }
    if (ch === "[") {
      i++;
      // Section header: [section], [section "subsection"], or [section.subsection]
      let rawSection = "";
      while (i < len && /[A-Za-z0-9-]/.test(text[i]!)) {
        rawSection += text[i]!;
        i++;
      }
      if (rawSection === "") return null;
      skipHorizontalSpace();
      if (i < len && text[i] === "\"") {
        // Quoted subsection
        i++;
        while (i < len && text[i] !== "\"") {
          if (text[i] === "\\") {
            i++;
            if (i >= len || text[i] === "\n") return null;
          } else if (text[i] === "\n") {
            return null;
          }
          i++;
        }
        if (i >= len || text[i] !== "\"") return null;
        i++;
      } else if (i < len && text[i] === ".") {
        // Legacy [section.subsection]
        while (i < len && text[i] !== "]" && text[i] !== "\n") i++;
      }
      skipHorizontalSpace();
      if (i >= len || text[i] !== "]") return null;
      i++;
      section = rawSection.toLowerCase();
      continue;
    }

    if (section === null) return null;
    // Variable name: starts with letter, followed by alphanumeric or '-'
    if (!/[A-Za-z]/.test(ch)) return null;
    let rawKey = "";
    while (i < len && /[A-Za-z0-9-]/.test(text[i]!)) {
      rawKey += text[i]!;
      i++;
    }
    skipHorizontalSpace();
    const next = i < len ? text[i] : undefined;
    if (next === undefined || next === "\n" || next === "\r" || next === "#" || next === ";") {
      entries.push({ section, key: rawKey.toLowerCase(), value: null });
      if (next === "#" || next === ";") skipCommentToLineEnd();
      else if (next !== undefined) i++;
      continue;
    }
    if (next !== "=") return null;
    i++; // consume '='
    skipHorizontalSpace();

    let value = "";
    let inQuote = false;
    let trailingSpaces = "";
    while (i < len) {
      const c = text[i]!;
      if (c === "\r") {
        if (i + 1 < len && text[i + 1] === "\n") {
          i += 2;
          if (inQuote) return null;
          break;
        }
        i++;
        continue;
      }
      if (c === "\n") {
        i++;
        if (inQuote) return null;
        break;
      }
      if (!inQuote && (c === "#" || c === ";")) {
        skipCommentToLineEnd();
        break;
      }
      if (c === "\"") {
        if (trailingSpaces !== "") {
          value += trailingSpaces;
          trailingSpaces = "";
        }
        inQuote = !inQuote;
        i++;
        continue;
      }
      if (c === "\\") {
        if (i + 1 < len && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
          // Line continuation
          i += text[i + 1] === "\r" ? 3 : 2;
          continue;
        }
        if (i + 1 >= len) return null;
        if (trailingSpaces !== "") {
          value += trailingSpaces;
          trailingSpaces = "";
        }
        const esc = text[i + 1]!;
        if (esc === "n") value += "\n";
        else if (esc === "t") value += "\t";
        else if (esc === "b") value += "\b";
        else if (esc === "\"" || esc === "\\") value += esc;
        else return null;
        i += 2;
        continue;
      }
      if (!inQuote && (c === " " || c === "\t")) {
        trailingSpaces += c;
        i++;
        continue;
      }
      if (trailingSpaces !== "") {
        value += trailingSpaces;
        trailingSpaces = "";
      }
      value += c;
      i++;
    }
    if (inQuote) return null;
    entries.push({ section, key: rawKey.toLowerCase(), value });
  }

  return entries;
}

export function resolveHomeCandidates(homeDirOverride?: string): string[] {
  if (homeDirOverride !== undefined) {
    return homeDirOverride === "" ? [] : [homeDirOverride];
  }
  const envHome = process.env["HOME"];
  if (envHome !== undefined && envHome !== "") return [envHome];
  const candidates: string[] = [];
  if (process.platform === "win32") {
    // Git for Windows resolves `~/` using HOME, then HOMEDRIVE+HOMEPATH, then
    // USERPROFILE. Inspect both HOMEDRIVE+HOMEPATH and os.homedir() when they
    // differ so a domain-joined checkout cannot miss an included config file.
    const drive = process.env["HOMEDRIVE"];
    const homePath = process.env["HOMEPATH"];
    if (drive !== undefined && drive !== "" && homePath !== undefined && homePath !== "") {
      candidates.push(`${drive}${homePath}`);
    }
  }
  const fallback = homedir();
  if (fallback !== "" && !candidates.includes(fallback)) {
    candidates.push(fallback);
  }
  return candidates;
}

function resolveIncludeTargets(
  declaringFile: string,
  targetPath: string,
  homeDirs: readonly string[]
): string[] | null {
  if (targetPath === "") return null;
  if (targetPath.startsWith("~/") || targetPath.startsWith("~\\")) {
    if (homeDirs.length === 0) return null;
    // Git's interpolate_path strips leading slashes after `~` relative to HOME;
    // path.resolve(home, "/foo") would discard `home` and fail open on ENOENT.
    const suffix = targetPath.slice(2).replace(/^[/\\]+/, "");
    return homeDirs.map((home) => resolve(home, suffix));
  }
  // `~user/...` and `%(prefix)/...` depend on OS/install lookup — fail closed.
  if (targetPath.startsWith("~") || targetPath.startsWith("%(")) return null;
  return [resolve(dirname(declaringFile), targetPath)];
}

/**
 * Determine whether effective Git configuration matching `isRelevantKey` can
 * vary across linked worktrees of the same repository.
 *
 * Returns `false` only when we can prove that:
 * - `extensions.worktreeConfig` is not enabled (and no `worktree`-scoped entry exists), and
 * - every declared `[includeIf ...]` target file (and any file recursively
 *   included by it, matched or unmatched at `cwd`) exists or is `ENOENT` and
 *   declares no key matching `isRelevantKey`.
 *
 * Fails closed (`true`) on unreadable/malformed include files, unresolvable
 * include origins/paths, or non-boolean `extensions.worktreeConfig`.
 */
export async function canConfigVaryAcrossWorktrees(
  config: ScopedConfiguration,
  cwd: string,
  options: {
    isRelevantKey?: (section: string, key: string) => boolean;
    homeDir?: string;
  } = {}
): Promise<boolean> {
  const isRelevantKey = options.isRelevantKey ?? isTrackingOrLayoutConfigKey;
  const homeDirs = resolveHomeCandidates(options.homeDir);

  const worktreeConfig = config.values.get("extensions.worktreeconfig")?.at(-1);
  if (worktreeConfig !== undefined && parseGitBoolean(worktreeConfig) !== false) {
    return true;
  }
  // Repository extensions live in local config; a command-line `-c` override
  // cannot disable a local `extensions.worktreeConfig = true`.
  const localWorktreeConfig = config.entries
    .filter((entry) => entry.scope === "local" && entry.key === "extensions.worktreeconfig")
    .at(-1);
  if (localWorktreeConfig !== undefined && parseGitBoolean(localWorktreeConfig.value) !== false) {
    return true;
  }

  const queue: string[] = [];
  const visited = new Set<string>();

  for (const entry of config.entries) {
    if (entry.scope === "worktree") return true;
    const isConditionalPath =
      entry.key.startsWith("includeif.") && entry.key.endsWith(".path");
    if (!isConditionalPath) continue;
    if (entry.value === null) return true;
    if (entry.value === "") continue;
    if (!entry.origin.startsWith("file:")) return true;
    const declaringFile = resolve(cwd, entry.origin.slice("file:".length));
    const resolvedTargets = resolveIncludeTargets(declaringFile, entry.value, homeDirs);
    if (resolvedTargets === null) return true;
    for (const resolved of resolvedTargets) {
      if (!visited.has(resolved)) {
        visited.add(resolved);
        queue.push(resolved);
      }
    }
  }

  while (queue.length > 0) {
    const filePath = queue.pop()!;
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      // Git silently ignores missing include files. Any other I/O error fails closed.
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return true;
    }
    const parsed = parseGitConfigFile(content);
    if (parsed === null) return true;
    for (const item of parsed) {
      if ((item.section === "include" || item.section === "includeif") && item.key === "path") {
        if (item.value === null) return true;
        if (item.value === "") continue;
        const nestedTargets = resolveIncludeTargets(filePath, item.value, homeDirs);
        if (nestedTargets === null) return true;
        for (const nested of nestedTargets) {
          if (!visited.has(nested)) {
            visited.add(nested);
            queue.push(nested);
          }
        }
        continue;
      }
      if (isRelevantKey(item.section, item.key)) {
        return true;
      }
    }
  }

  return false;
}

function splitConfigKey(normalizedKey: string): { section: string; key: string } | null {
  const firstDot = normalizedKey.indexOf(".");
  const lastDot = normalizedKey.lastIndexOf(".");
  if (firstDot <= 0 || lastDot >= normalizedKey.length - 1) return null;
  return { section: normalizedKey.slice(0, firstDot), key: normalizedKey.slice(lastDot + 1) };
}

/**
 * Collect every config file path that could affect the effective configuration
 * at `cwd`: every `file:` origin observed in `config`, plus every declared
 * `[include]` and `[includeIf ...]` target path (recursively, including paths
 * that currently return `ENOENT` so creating them later invalidates a cache).
 *
 * Returns `null` (fail closed) on non-`file:` origins (except unrelated
 * `command line:` flags such as `-c checkout.reflink=true` when `isRelevantKey`
 * is provided), unresolvable include targets, or unreadable/malformed include files.
 */
export async function collectWatchedConfigFiles(
  config: ScopedConfiguration,
  cwd: string,
  options: {
    homeDir?: string;
    isRelevantKey?: (section: string, key: string) => boolean;
  } = {}
): Promise<string[] | null> {
  const homeDirs = resolveHomeCandidates(options.homeDir);
  const watched = new Set<string>();
  const visitedIncludes = new Set<string>();
  const queue: string[] = [];

  for (const entry of config.entries) {
    const isIncludePath =
      entry.key === "include.path" ||
      (entry.key.startsWith("includeif.") && entry.key.endsWith(".path"));
    if (!entry.origin.startsWith("file:")) {
      // Allow unrelated command-line flags injected by the Git launcher (such
      // as dugite's `-c checkout.reflink=true`) when a key filter is supplied,
      // while still failing closed on relevant keys, includes, worktreeConfig,
      // remote URLs (which can affect `includeIf.hasconfig`), and non-command origins.
      if (
        options.isRelevantKey === undefined ||
        entry.scope !== "command" ||
        entry.origin !== "command line:" ||
        isIncludePath ||
        entry.key === "extensions.worktreeconfig"
      ) {
        return null;
      }
      const parts = splitConfigKey(entry.key);
      if (
        parts === null ||
        options.isRelevantKey(parts.section, parts.key) ||
        (parts.section === "remote" && parts.key === "url")
      ) {
        return null;
      }
      continue;
    }
    const declaringFile = resolve(cwd, entry.origin.slice("file:".length));
    watched.add(declaringFile);
    if (!isIncludePath) continue;
    if (entry.value === null) return null;
    if (entry.value === "") continue;
    const targets = resolveIncludeTargets(declaringFile, entry.value, homeDirs);
    if (targets === null) return null;
    for (const target of targets) {
      watched.add(target);
      if (!visitedIncludes.has(target)) {
        visitedIncludes.add(target);
        queue.push(target);
      }
    }
  }

  while (queue.length > 0) {
    const filePath = queue.pop()!;
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return null;
    }
    const parsed = parseGitConfigFile(content);
    if (parsed === null) return null;
    for (const item of parsed) {
      if ((item.section === "include" || item.section === "includeif") && item.key === "path") {
        if (item.value === null) return null;
        if (item.value === "") continue;
        const nestedTargets = resolveIncludeTargets(filePath, item.value, homeDirs);
        if (nestedTargets === null) return null;
        for (const nested of nestedTargets) {
          watched.add(nested);
          if (!visitedIncludes.has(nested)) {
            visitedIncludes.add(nested);
            queue.push(nested);
          }
        }
      }
    }
  }

  return [...watched];
}
