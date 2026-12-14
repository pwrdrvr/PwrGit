import { execGit } from "./dugite";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { devNull, homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  canonicalForgeHostname,
  type ForgeKind,
  type SshHostTrustProposal,
  type SshHostVerification,
  type SshKeyExchange,
  type SshSavedHostKey
} from "@pwrgit/shared";
import {
  createForgeSshHostKeyProviders,
  parseSshPublicKey,
  type ForgeSshHostKeyProvider,
  type SshPublicKey
} from "../forge/ssh-host-keys";

type Run = (binary: string, args: string[]) => Promise<{ stdout: string; stderr?: string; code: number }>;
const runTool: Run = async (binary, args) => {
  if (binary === "git") {
    const result = await execGit(args, homedir(), {
      signal: AbortSignal.timeout(15_000),
      purpose: "ssh-host-trust"
    });
    if (!result.ok) throw new Error(result.error.message);
    return { stdout: result.value.stdout, code: result.value.exitCode };
  }
  return new Promise((resolveRun, reject) => {
  execFile(binary, args, { timeout: 15000, maxBuffer: 256 * 1024, windowsHide: true, cwd: homedir() }, (error, stdout, stderr) => {
    if (error && (typeof error.code !== "number" || error.killed)) {
      reject(new Error("OpenSSH could not inspect this host. Use the terminal command instead."));
    } else resolveRun({ stdout, stderr, code: error ? Number(error.code) : 0 });
  });
  });
};

type Context = { host: string; port: number; files: string[]; config: string; destination: string };
type Pending = {
  owner: number; at: number; kind: ForgeKind; originalHost: string; context: Context; snapshots: string[]; key: string; proposal: SshHostTrustProposal;
  /** 1-based lines of the destination known_hosts that trusting removes, each
   *  checked again at write time against `removeKeys`. */
  remove: number[];
  removeKeys: string[];
};

/** One known_hosts entry `ssh-keygen -F` reported for the endpoint. */
export type SavedHostEntry = {
  /** Index into the context's known_hosts files. */
  file: number;
  /** 1-based line in that file, or `null` when ssh-keygen did not say. */
  line: number | null;
  /** `@revoked` / `@cert-authority`, which PwrGit never edits. */
  marker: string | null;
  /** `null` when the line holds a key type PwrGit cannot read. */
  key: SshPublicKey | null;
  /** The line names this endpoint alone: its exact name, or a hashed entry
   *  (OpenSSH hashes one host per line). A comma list or a wildcard also
   *  vouches for other hosts, so removing it would take their trust too. */
  only: boolean;
};

export type PublishedHostKeys =
  | { state: "none" }
  | { state: "failed" }
  | { state: "listed"; sourceUrl: string; keys: SshPublicKey[] };

export type HostKeyVerdict = {
  verification: SshHostVerification;
  canTrust: boolean;
  sourceUrl: string | null;
  message: string;
  previous: SshSavedHostKey[];
  remove: number[];
  removeKeys: string[];
};

const sameKey = (a: SshPublicKey, b: SshPublicKey): boolean => a.algorithm === b.algorithm && a.key === b.key;

/**
 * What PwrGit may do about the key a server offers, from what SSH already
 * holds and what the forge publishes. Pure, so the whole table is testable.
 *
 * The rules, in the order they win:
 * - A published list that does not hold the offered key is `mismatch`, always.
 *   It is the one answer that means "do not connect", and no saved-key state
 *   may soften it.
 * - A revoked, CA or unreadable saved entry, or a saved key the server still
 *   offers, is `existing-key`: SSH's refusal is about something PwrGit does not
 *   manage, so the answer is the terminal.
 * - Saved keys the server no longer offers make it a change. Published and
 *   matching is `changed-published`; anything else is `changed-unverified`.
 *   Either is replaceable only when every stale entry sits at a known line of
 *   the file PwrGit writes; one in a global or second file is left alone.
 * - No saved key is a first connection: `published-match`, `lookup-failed` or
 *   `unpublished`.
 */
export function classifyHostKey(input: {
  offered: SshPublicKey;
  scanned: readonly SshPublicKey[];
  saved: readonly SavedHostEntry[];
  destination: number;
  published: PublishedHostKeys;
}): HostKeyVerdict {
  const { offered, scanned, saved, destination, published } = input;
  const listed = published.state === "listed";
  const matches = listed && published.keys.some((item) => sameKey(item, offered));
  const sourceUrl = listed ? published.sourceUrl : null;
  const stale = saved.filter((entry): entry is SavedHostEntry & { key: SshPublicKey } =>
    entry.marker === null && entry.key !== null && !scanned.some((item) => sameKey(item, entry.key!)));
  const previous: SshSavedHostKey[] = [];
  for (const entry of stale) {
    if (!previous.some((item) => item.fingerprint === entry.key.fingerprint)) {
      previous.push({ algorithm: entry.key.algorithm, fingerprint: entry.key.fingerprint });
    }
  }
  const none = { previous: [] as SshSavedHostKey[], remove: [] as number[], removeKeys: [] as string[] };
  if (listed && !matches) {
    return {
      verification: "mismatch", canTrust: false, sourceUrl, previous, remove: [], removeKeys: [],
      message: saved.length === 0
        ? "Does not match the forge’s published host keys. Do not connect; verify this with the host administrator."
        : "Does not match the forge’s published host keys, and a key for this endpoint is already trusted. Do not connect; PwrGit will not replace it."
    };
  }
  if (saved.length === 0) {
    if (matches) return { verification: "published-match", canTrust: true, sourceUrl, message: "Matches the host key published by the forge over HTTPS.", ...none };
    if (published.state === "failed") {
      return { verification: "lookup-failed", canTrust: true, sourceUrl: null, message: "The published key lookup failed. This key has NOT been verified. Verify it independently before trusting, or cancel and try again.", ...none };
    }
    return { verification: "unpublished", canTrust: true, sourceUrl: null, message: "No published key source is available for this endpoint. Verify this fingerprint with the host administrator before trusting it.", ...none };
  }
  if (saved.some((entry) => entry.marker !== null || entry.key === null)) {
    return { verification: "existing-key", canTrust: false, sourceUrl, message: "SSH holds a revoked, certificate-authority or unreadable entry for this endpoint. PwrGit will not change it; check it in a terminal.", ...none };
  }
  if (stale.length < saved.length) {
    return { verification: "existing-key", canTrust: false, sourceUrl, message: "SSH already trusts a key this server offers, so the failure has another cause. Check it in a terminal.", ...none };
  }
  const verification: SshHostVerification = matches ? "changed-published" : "changed-unverified";
  const removable = stale.every((entry) => entry.file === destination && entry.line !== null && entry.only);
  if (!removable) {
    return {
      verification, canTrust: false, sourceUrl, previous, remove: [], removeKeys: [],
      message: "The old key is saved where PwrGit will not edit it: another known_hosts file, or a line shared with other hosts. Remove it in a terminal, then retry."
    };
  }
  return {
    verification, canTrust: true, sourceUrl, previous,
    remove: [...new Set(stale.map((entry) => entry.line!))].sort((a, b) => a - b),
    removeKeys: [...new Set(stale.map((entry) => entry.key.key))],
    message: matches
      ? "The saved key is no longer offered, and the forge publishes the new one: the server's key was rotated."
      : "The saved key is no longer offered, and nothing can vouch for the new one. Confirm the change with the host administrator before replacing it."
  };
}

/** Parses `ssh-keygen -F` output: `# Host x found: line N` before each entry. */
export function parseSavedEntries(stdout: string, file: number, target: string): SavedHostEntry[] {
  const entries: SavedHostEntry[] = [];
  let line: number | null = null;
  for (const raw of stdout.split(/\r?\n/)) {
    const header = /^#\s*Host .* found: line (\d+)/.exec(raw);
    if (header) { line = Number(header[1]); continue; }
    const text = raw.trim();
    if (text === "" || text.startsWith("#")) continue;
    const parts = text.split(/\s+/);
    const marker = parts[0]!.startsWith("@") ? parts.shift()! : null;
    const hosts = parts.shift() ?? "";
    entries.push({
      file, line, marker, key: parseSshPublicKey(parts.join(" ")),
      only: hosts === target || hosts.startsWith("|1|")
    });
    line = null;
  }
  return entries;
}

/** The hybrid ML-KEM and sntrup761 methods OpenSSH names. */
export function isPostQuantumKex(name: string): boolean {
  return /^(mlkem\d+|sntrup\d+)/i.test(name);
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
async function contents(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 2_000_000) throw new Error("Unsupported known_hosts file. Use the terminal command.");
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Only an explicit, main-owned proposal can write a key. A saved key is
 * replaced only when the server no longer offers it, the entry is a plain line
 * of the user's own known_hosts, and the user approved the proposal that named
 * it (`classifyHostKey`). Revoked, CA and other files' entries are never
 * touched or bypassed. */
export class SshHostTrustService {
  private readonly pending = new Map<string, Pending>();
  /** Inspections and approvals run one at a time, in arrival order. A second
   *  caller waits its turn rather than being refused: React's StrictMode runs
   *  the card's check twice in a dev build, and two windows can each open a
   *  card. The wait is bounded so a burst cannot queue scans without limit. */
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;
  private serial<T>(work: () => Promise<T>): Promise<T> {
    if (this.waiting >= 4) return Promise.reject(new Error("Too many SSH host checks are waiting. Try again in a moment."));
    this.waiting++;
    const run = this.tail.then(work);
    this.tail = run.then(() => undefined, () => undefined);
    return run.finally(() => { this.waiting--; });
  }
  constructor(private readonly deps: {
    allowed: (kind: ForgeKind, hostname: string) => boolean;
    providers?: Record<ForgeKind, ForgeSshHostKeyProvider>;
    run?: Run;
    home?: string;
    now?: () => number;
    env?: NodeJS.ProcessEnv;
  }) {}
  private get run(): Run { return this.deps.run ?? runTool; }
  private get home(): string { return this.deps.home ?? homedir(); }
  private get now(): number { return (this.deps.now ?? Date.now)(); }

  private async context(hostname: string): Promise<Context> {
    const env = this.deps.env ?? process.env;
    if (env.GIT_SSH || env.GIT_SSH_COMMAND || env.GIT_SSH_VARIANT) throw new Error("Custom SSH commands require terminal verification.");
    const gitConfig = await this.run("git", ["config", "--get", "core.sshCommand"]);
    if (gitConfig.code !== 1) throw new Error("Custom Git SSH configuration requires terminal verification.");
    const config = await this.run("ssh", ["-G", "-o", "PermitLocalCommand=no", "--", `git@${hostname}`]);
    if (config.code !== 0) throw new Error("SSH configuration could not be resolved.");
    const value = (key: string) => config.stdout.split(/\r?\n/).find((line) => line.startsWith(`${key} `))?.slice(key.length + 1).trim();
    if (["proxycommand", "proxyjump", "hostkeyalias", "knownhostscommand"].some((key) => value(key) && value(key) !== "none")) {
      throw new Error("This host uses custom SSH routing or trust configuration. Use the terminal command.");
    }
    if (!["true", "yes", "ask", "accept-new"].includes(value("stricthostkeychecking") ?? "")) {
      throw new Error("SSH host checking is disabled in your configuration. Use the terminal to correct it before trusting a host.");
    }
    const rawHost = (value("hostname") ?? "").toLowerCase();
    const host = canonicalForgeHostname(rawHost);
    // Forge canonicalization strips www.; SSH routing must never do that.
    if (host !== rawHost) throw new Error("This SSH hostname requires terminal verification.");
    // The caller authorized ONE hostname — `allowed()` was asked about the
    // forge host the renderer named. A `Host x / HostName y` stanza makes
    // `ssh -G` answer with a different endpoint, and everything downstream
    // (the keyscan, and the known_hosts line `trust()` appends) would then act
    // on a host that was never checked against the enabled-host list. Refuse,
    // the way the proxycommand/knownhostscommand redirects above are refused.
    if (host !== hostname) throw new Error("This host is redirected by your SSH configuration. Use the terminal command.");
    const port = Number(value("port"));
    if (host === null || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Unsupported SSH endpoint.");
    const paths = (text: string) => (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((path) => {
      const unquoted = path.replace(/^["']|["']$/g, "");
      return unquoted.startsWith("~/") ? join(this.home, unquoted.slice(2)) : resolve(unquoted);
    });
    const userFiles = paths(value("userknownhostsfile") ?? "");
    const destination = join(this.home, ".ssh", "known_hosts");
    if (userFiles.length === 0 || userFiles[0] !== destination || userFiles.some((path) => path !== destination && path !== `${destination}2`)) {
      throw new Error("Custom known_hosts locations require terminal verification.");
    }
    const globalFiles = paths(value("globalknownhostsfile") ?? "");
    return { host, port, files: [...new Set([...userFiles, ...globalFiles])], destination, config: config.stdout };
  }

  inspect(kind: ForgeKind, hostname: string, owner: number): Promise<SshHostTrustProposal> {
    return this.serial(() => this.inspectNow(kind, hostname, owner));
  }

  private async inspectNow(kind: ForgeKind, hostname: string, owner: number): Promise<SshHostTrustProposal> {
    const canonical = canonicalForgeHostname(hostname);
    if (canonical === null || !this.deps.allowed(kind, canonical)) throw new Error("This forge host is not enabled.");
    for (const [id, item] of this.pending) if (item.owner === owner || this.now - item.at > 300000) this.pending.delete(id);
    if (this.pending.size >= 16) throw new Error("Too many pending host verifications.");
    const context = await this.context(canonical);
    // Three independent questions, asked at once: what the server offers,
    // what the forge publishes, and how this computer's SSH talks to it.
    const [scan, published, keyExchange] = await Promise.all([
      this.run("ssh-keyscan", ["-T", "5", "-p", String(context.port), "-t", "ed25519,ecdsa,rsa", context.host]),
      this.published(kind, context),
      this.keyExchange(context)
    ]);
    const keys = scan.stdout.split(/\r?\n/).flatMap((line) => {
      if (line.startsWith("#")) return [];
      const parts = line.trim().split(/\s+/);
      const key = parseSshPublicKey(parts.slice(1).join(" "));
      return key === null ? [] : [key];
    });
    if (keys.length === 0) throw new Error("No SSH server key was received. Use the terminal command.");
    const key = keys.find((item) => item.algorithm === "ssh-ed25519") ?? keys[0]!;
    const snapshots = await Promise.all(context.files.map(contents));
    const target = context.port === 22 ? context.host : `[${context.host}]:${context.port}`;
    const saved: SavedHostEntry[] = [];
    for (let i = 0; i < context.files.length; i++) {
      if (!snapshots[i]) continue;
      const found = await this.run("ssh-keygen", ["-F", target, "-f", context.files[i]!]);
      if (found.code !== 0 && found.code !== 1) throw new Error("Existing SSH trust could not be checked.");
      if (found.code === 0) {
        const entries = parseSavedEntries(found.stdout, i, target);
        // Found, but nothing readable came back: never treat that as "no
        // saved key", which would offer a first-connection trust.
        saved.push(...(entries.length > 0 ? entries : [{ file: i, line: null, marker: null, key: null, only: false }]));
      }
    }
    const verdict = classifyHostKey({
      offered: key, scanned: keys, saved, published,
      destination: context.files.indexOf(context.destination)
    });
    const proposal: SshHostTrustProposal = {
      id: randomUUID(), hostname: context.host, port: context.port,
      algorithm: key.algorithm, fingerprint: key.fingerprint,
      verification: verdict.verification, sourceUrl: verdict.sourceUrl,
      message: verdict.message, canTrust: verdict.canTrust,
      previous: verdict.previous, keyExchange
    };
    this.pending.set(proposal.id, {
      owner, at: this.now, kind, originalHost: canonical, context,
      snapshots: snapshots.map(digest), key: `${key.algorithm} ${key.key}`, proposal,
      remove: verdict.remove, removeKeys: verdict.removeKeys
    });
    return proposal;
  }

  private async published(kind: ForgeKind, context: Context): Promise<PublishedHostKeys> {
    try {
      const provider = (this.deps.providers ?? createForgeSshHostKeyProviders())[kind];
      const found = await provider.lookup(context.host, context.port);
      return found === null ? { state: "none" } : { state: "listed", sourceUrl: found.sourceUrl, keys: found.keys };
    } catch {
      return { state: "failed" };
    }
  }

  /**
   * Which key exchange this computer's SSH and the server agree on, from a
   * connection that ends at host-key verification: an empty known_hosts with
   * strict checking means SSH stops before any authentication, so no key or
   * password is ever offered. The probe reads trust from nowhere and writes
   * none. A probe that fails answers `null`; it never blocks the verdict.
   */
  private async keyExchange(context: Context): Promise<SshKeyExchange | null> {
    try {
      const probe = await this.run("ssh", [
          "-v", "-o", "BatchMode=yes", "-o", "PreferredAuthentications=none", "-o", "PubkeyAuthentication=no",
          "-o", `UserKnownHostsFile=${devNull}`, "-o", `GlobalKnownHostsFile=${devNull}`,
          "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "ControlMaster=no",
          "-o", "ControlPath=none", "-o", "ConnectTimeout=5", "-o", "PermitLocalCommand=no",
          "-p", String(context.port), "--", `git@${context.host}`, "exit"
      ]);
      // What this computer's SSH will OFFER, from the effective config `ssh -G`
      // already printed — not `ssh -Q kex`, which lists what the build
      // supports even when the user's KexAlgorithms leaves post-quantum out.
      const offered = /^kexalgorithms (\S+)$/m.exec(context.config)?.[1]?.split(",") ?? [];
      const clientSupportsPostQuantum = offered.some(isPostQuantumKex);
      const algorithm = /kex: algorithm: (\S+)/.exec(probe.stderr ?? "")?.[1] ?? null;
      return { algorithm, postQuantum: algorithm !== null && isPostQuantumKex(algorithm), clientSupportsPostQuantum };
    } catch {
      return null;
    }
  }

  /**
   * The exclusive `wx` create that serializes two PwrGit windows against one
   * known_hosts, plus the recovery a bare `wx` has none of.
   *
   * Without it, one kill between the create and the `unlink` in `trust()`'s
   * finally leaves the file behind and every later approval — for any host,
   * forever — fails with a raw `EEXIST` the panel prints verbatim. A lock this
   * process is not holding and has not touched for a minute cannot belong to a
   * live approval: `trust()` holds it across a handful of small file
   * operations, and the proposal it serves expires after five.
   */
  private async acquireLock(lockPath: string): Promise<Awaited<ReturnType<typeof open>>> {
    try {
      return await open(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(lockPath).catch(() => null);
      if (info === null) return await open(lockPath, "wx", 0o600);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error("An unexpected SSH trust lock file is present. Remove ~/.ssh/.pwrgit-host-trust.lock, then inspect the host again.");
      }
      // Wall clock on both sides. `this.now` is the injected proposal clock,
      // which a test moves freely; an mtime is real time, so comparing the two
      // would answer from whatever offset the fake clock happens to sit at.
      if (Date.now() - info.mtimeMs < 60000) throw new Error("Another SSH host approval is in progress. Try again in a moment.");
      await unlink(lockPath);
      return await open(lockPath, "wx", 0o600);
    }
  }

  trust(id: string, owner: number): Promise<void> {
    return this.serial(() => this.trustNow(id, owner));
  }

  private async trustNow(id: string, owner: number): Promise<void> {
    const item = this.pending.get(id);
    if (!item || item.owner !== owner || !item.proposal.canTrust || this.now < item.at || this.now - item.at > 300000) throw new Error("This SSH approval is unavailable or expired. Inspect the host again.");
    if (!this.deps.allowed(item.kind, item.originalHost)) throw new Error("This forge host is no longer enabled.");
    this.pending.delete(id);
    let lock: Awaited<ReturnType<typeof open>> | undefined;
    const directory = join(this.home, ".ssh");
    const lockPath = join(directory, ".pwrgit-host-trust.lock");
    try {
      const context = await this.context(item.originalHost);
      if (context.config !== item.context.config) throw new Error("SSH configuration changed. Inspect the host again.");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if ((await lstat(directory)).isSymbolicLink()) throw new Error("A linked SSH directory requires terminal verification.");
      lock = await this.acquireLock(lockPath);
      const snapshots = await Promise.all(context.files.map(contents));
      if (snapshots.some((text, i) => digest(text) !== item.snapshots[i])) throw new Error("SSH trust changed while approval was open. Inspect the host again.");
      const target = context.port === 22 ? context.host : `[${context.host}]:${context.port}`;
      const before = snapshots[context.files.indexOf(context.destination)] ?? "";
      if (item.remove.length > 0) await this.replace(context.destination, before, item, target, `${target} ${item.key}`);
      else await this.append(context.destination, before, `${target} ${item.key}`);
    } finally {
      if (lock) { await lock.close(); await unlink(lockPath); }
    }
  }

  /** Append only the exact key shown in the proposal. No scan at approval
   *  time and no StrictHostKeyChecking bypass on retry. */
  private async append(destination: string, before: string, line: string): Promise<void> {
    const file = await open(destination, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const current = await file.readFile("utf8");
      const handleStat = await file.stat();
      const pathStat = await lstat(destination);
      if (current !== before || pathStat.isSymbolicLink() || pathStat.ino !== handleStat.ino || !handleStat.isFile()) {
        throw new Error("SSH trust changed while approval was open. Inspect the host again.");
      }
      await file.writeFile(`${before !== "" && !before.endsWith("\n") ? "\n" : ""}${line}\n`, "utf8");
      await file.sync();
    } finally { await file.close(); }
  }

  /**
   * Swap the stale saved key for the one the proposal showed, and nothing
   * else: every other line keeps its bytes and its place. The old file is kept
   * as `known_hosts.old`, the name `ssh-keygen -R` uses, and the new one lands
   * by rename so a reader never sees half a file.
   */
  private async replace(destination: string, before: string, item: Pending, target: string, line: string): Promise<void> {
    const pathStat = await lstat(destination);
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) throw new Error("SSH trust changed while approval was open. Inspect the host again.");
    const lines = before.split("\n");
    const remove = new Set(item.remove);
    for (const number of remove) {
      const text = lines[number - 1];
      const fields = text?.trim().split(/\s+/) ?? [];
      if (text === undefined || !item.removeKeys.some((blob) => fields.includes(blob)) ||
        !(fields[0] === target || fields[0]?.startsWith("|1|"))) {
        throw new Error("SSH trust changed while approval was open. Inspect the host again.");
      }
    }
    const kept = lines.filter((_, index) => !remove.has(index + 1));
    let text = kept.join("\n");
    if (text !== "" && !text.endsWith("\n")) text += "\n";
    text += `${line}\n`;
    const temporary = `${destination}.pwrgit-${randomUUID()}`;
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    try {
      await chmod(temporary, pathStat.mode & 0o777);
      if (digest(await readFile(destination, "utf8")) !== digest(before)) {
        throw new Error("SSH trust changed while approval was open. Inspect the host again.");
      }
      // Only once the write is certain: a refused one keeps the user's
      // previous backup.
      await writeFile(`${destination}.old`, before, { mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
