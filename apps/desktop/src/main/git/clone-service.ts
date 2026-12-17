import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from "node:path";
import {
  err,
  filterForgeStatusesForProfile,
  forgeCloneUrls,
  isSaasForgeHost,
  profileAllowsForgeHost,
  searchableForgeInstances,
  canonicalForgeHostname,
  forgeBlockAt,
  forgeCliNames,
  forgeProductOrAssumed,
  forgeSaasHost,
  isSafeForgeHostname,
  isSafeProjectPath,
  isShallowUnsupportedError,
  ok,
  describeHistoryLimit,
  historyLimitHint,
  isNoCommitsInPeriodError,
  validateHistoryLimit,
  type CloneHistoryLimit,
  type CloneCatalog,
  type CloneDestination,
  type CloneProgress,
  type CloneProtocol,
  type CloneRepository,
  type CloneSearchResult,
  type CloneSearchSkip,
  type ClonedRepo,
  type ForgeHost,
  type ForgeHostMap,
  type ForgeStatus,
  type Err,
  type Profile,
  type PwrGitError,
  type Repo,
  type Result
} from "@pwrgit/shared";
import { mapLimit } from "../util/map-limit";
import type { DB } from "../persistence/db";
import type { CommandContext } from "../command-bus";
import type { ProfileService } from "../profiles/profile-service";
import type {
  RepoSearch,
  ForgeRepoProvider,
  ForgeRepoRegistry
} from "../forge/repo-provider";
import type { ForgeStatusService } from "../forge/status";
import { requireExit0, type GitExec } from "./dugite";
import { inaccessibleRepositoryMessage } from "./clone-messages";
import { keepForkOriginal } from "./fork-remotes";
import { shallowUnsupportedError } from "./shallow-history";
import type { RepoIndexer } from "./repo-indexer";
import { ViewerForkReads } from "./viewer-forks";

/** How many repositories one search asks the forge for. A search result the
 *  user scrolls past 40 rows of is a query that needs narrowing, not a longer
 *  page. */
const SEARCH_LIMIT = 40;

type LocalForgeState = {
  owners: Map<string, Map<string, string>>;
  /** Keyed `hostname:nameWithOwner`, lowercased — two forges can host the same
   *  slug, and merging them would attach the wrong checkout to a repository. */
  pathsByRepo: Map<string, string[]>;
};

/**
 * The INSTANCE, not the kind.
 *
 * `acme/api` on `ghe.acme.example` and `acme/api` on github.com are different
 * repositories that happen to share a slug, and keying on `ForgeHost` merged
 * them — the clone dialog then marked the SaaS one "already cloned" and its
 * tooltip named the Enterprise checkout's path. That was unreachable while a
 * self-managed origin classified as `other` and was skipped; once host
 * enumeration makes those identities resolve, the kind stops being unique.
 * `ForkService.checkoutsFor` already compares host + hostname.
 */
function repoKey(hostname: string, nameWithOwner: string): string {
  return `${hostname}:${nameWithOwner}`.toLowerCase();
}

type RootIdentity = { display: string; canonical: string };

function canonicalExistingPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** Resolve the absolute/home-relative forms the clone dialog recognizes.
 * Relative paths are intentionally rejected: the main process's cwd is an
 * implementation detail and would make the same text clone different repos. */
export function resolveLocalClonePath(
  input: string,
  homePath = homedir()
): string | null {
  const trimmed = input.trim();
  if (trimmed === "~") return resolve(homePath);
  if (/^~[\\/]/.test(trimmed)) {
    return resolve(homePath, trimmed.slice(2));
  }
  if (!isAbsolute(trimmed)) return null;
  return resolve(trimmed);
}

function rootsFor(profile: Profile): RootIdentity[] {
  return profile.roots.map((root) => ({
    display: root,
    canonical: canonicalExistingPath(root)
  }));
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function containingRoot(
  roots: RootIdentity[],
  path: string
): RootIdentity | undefined {
  const canonical = canonicalExistingPath(path);
  return roots
    .filter((root) => isWithin(root.canonical, canonical))
    .sort((a, b) => b.canonical.length - a.canonical.length)[0];
}

/** Accept a project path for either forge. GitLab nests subgroups, so this is
 *  no longer "exactly two segments" — `isSafeProjectPath` bounds the depth and
 *  the characters instead. */
export function normalizeRepositoryPath(input: string): string | null {
  const trimmed = input.trim().replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  return isSafeProjectPath(trimmed) ? trimmed : null;
}

function inferredRecency(path: string): number {
  try {
    const stat = statSync(path);
    return Math.max(stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs);
  } catch {
    return 0;
  }
}

/** Snapshot a canonical directory. Recheck after a network wait before using
 * its name again, including before cleaning up a partial transfer. */
function directoryGuard(path: string): (() => boolean) | null {
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isDirectory() || realpathSync.native(path) !== path) return null;
    return () => {
      try {
        const current = statSync(path, { bigint: true });
        return current.dev === stat.dev && current.ino === stat.ino && realpathSync.native(path) === path;
      } catch { return false; }
    };
  } catch { return null; }
}

export function checkoutDirectoryChanged(checkoutState?: PwrGitError["checkoutState"]): Err<PwrGitError> {
  return err({ kind: "validation", code: "destination_changed", ...(checkoutState ? { checkoutState } : {}), message: "The checkout directory changed during this operation." });
}

/** Validate a checkout folder and the repository folder that would be made
 *  inside it. Shared by clone and fork so the two cannot disagree about what
 *  counts as a legal destination — the roots check is a real boundary, not a
 *  nicety. */
export function validateCheckoutDestination(
  profile: Profile,
  parentPathInput: string,
  repoName: string
): Result<{ parentPath: string; destination: string; parentUnchanged: () => boolean }> {
  const parentPath = canonicalExistingPath(parentPathInput);
  if (containingRoot(rootsFor(profile), parentPath) === undefined) {
    return err({
      kind: "validation",
      code: "destination_outside_roots",
      message:
        "Choose a checkout folder inside one of this profile's repo folders."
    });
  }
  const parentUnchanged = directoryGuard(parentPath);
  if (!parentUnchanged) {
    return err({
      kind: "validation",
      code: "destination_missing",
      message: `Checkout folder does not exist: ${parentPath}`
    });
  }
  const destination = join(parentPath, repoName);
  if (existsSync(destination)) {
    return err({
      kind: "validation",
      code: "destination_exists",
      message: `A file or folder already exists at ${destination}`
    });
  }
  return ok({ parentPath, destination, parentUnchanged });
}

/** Registered roots plus every ancestor prefix between a root and a repo. */
export function cloneDestinations(
  db: DB,
  profile: Profile,
  repos: Repo[]
): CloneDestination[] {
  const roots = rootsFor(profile);
  const repoPaths = repos.map((repo) => canonicalExistingPath(repo.path));
  const candidates = new Map<string, { root: RootIdentity; recency: number }>();

  for (const root of roots) {
    candidates.set(root.canonical, {
      root,
      recency: inferredRecency(root.canonical)
    });
  }

  for (const repoPath of repoPaths) {
    const root = containingRoot(roots, repoPath);
    if (root === undefined) continue;
    const recency = inferredRecency(repoPath);
    let prefix = dirname(repoPath);
    while (isWithin(root.canonical, prefix)) {
      const previous = candidates.get(prefix);
      candidates.set(prefix, {
        root,
        recency: Math.max(previous?.recency ?? 0, recency)
      });
      if (prefix === root.canonical) break;
      const parent = dirname(prefix);
      if (parent === prefix) break;
      prefix = parent;
    }
  }

  const recentRows = db
    .prepare(
      `SELECT path, last_used_at FROM clone_destinations
       WHERE profile_id = ? ORDER BY last_used_at DESC`
    )
    .all(profile.id) as { path: string; last_used_at: string }[];
  const lastUsedByPath = new Map<string, string>();
  for (const row of recentRows) {
    const path = canonicalExistingPath(row.path);
    const root = containingRoot(roots, path);
    if (root === undefined || !existsSync(path)) continue;
    lastUsedByPath.set(path, row.last_used_at);
    const previous = candidates.get(path);
    candidates.set(path, {
      root,
      recency: previous?.recency ?? inferredRecency(path)
    });
  }

  return [...candidates.entries()]
    .map(([path, candidate]): CloneDestination => {
      const relativePath = relative(candidate.root.canonical, path);
      const destination: CloneDestination = {
        path,
        root: candidate.root.display,
        relativePath,
        repoCount: repoPaths.filter((repoPath) => isWithin(path, repoPath)).length
      };
      const lastUsedAt = lastUsedByPath.get(path);
      if (lastUsedAt !== undefined) destination.lastUsedAt = lastUsedAt;
      return destination;
    })
    .sort((a, b) => {
      const aUsed = a.lastUsedAt ?? "";
      const bUsed = b.lastUsedAt ?? "";
      if (aUsed !== bUsed) return bUsed.localeCompare(aUsed);
      const aRoot = a.relativePath === "";
      const bRoot = b.relativePath === "";
      if (aRoot !== bRoot) return aRoot ? -1 : 1;
      const recency =
        (candidates.get(b.path)?.recency ?? 0) -
        (candidates.get(a.path)?.recency ?? 0);
      if (recency !== 0) return recency;
      if (a.repoCount !== b.repoCount) return b.repoCount - a.repoCount;
      return a.path.localeCompare(b.path);
    });
}

function messageFromUnknown(provider: ForgeRepoProvider, cause: unknown): string {
  const message = provider.errorMessage(cause);
  return message.split("\n")[0] ?? message;
}

/**
 * One wording for "PwrGit does not know this host".
 *
 * Never interpolate the `ForgeHost` enum: it renders as the literal word
 * "other", which names nothing the user chose or can act on. Every site that
 * hits a null provider says the same thing and names the same remedy.
 *
 * The remedy has to be one the user can actually carry out today. Settings →
 * Forges lists and switches the hosts enumeration already found; it has no
 * add-a-host control, so pointing there is a dead end. Signing the CLI in is
 * what puts a host on the list — which is the same rule the rest of this
 * layer runs on: hosts are enumerated, never guessed from a name.
 */
export function unsupportedHostMessage(verb: string): string {
  // The CLIs are listed from the registry, not by hand: this sentence names
  // the remedy, and a hand-written pair would tell the user to sign in with
  // two CLIs that have nothing to do with the host they are looking at.
  const clis = forgeCliNames().join(" or ");
  return `PwrGit doesn't know which forge runs at that host, so it can't ${verb} repositories there. Sign in to it with the ${clis} CLI, or use SSH or HTTPS.`;
}


const CLONE_PHASES: Record<string, CloneProgress["phase"]> = {
  "Counting objects": "counting",
  "Compressing objects": "compressing",
  "Receiving objects": "receiving",
  "Resolving deltas": "resolving",
  "Updating files": "checking_out",
  "Filtering content": "checking_out"
};
const CLONE_ENV = { LC_ALL: "C", LANG: "C" } as const;

/**
 * The `git clone` options for recent history only, or none for full history.
 *
 * By age: `--shallow-since=<UTC instant>`, the instant computed here from
 * `now` rather than handed to Git's approxidate as "90 days ago", so the
 * period is exactly the one the user picked. By commits: `--depth N`.
 *
 * `--no-single-branch` is not optional: `--depth` alone implies
 * `--single-branch`, which fetches only the default branch AND rewrites
 * `remote.origin.fetch` to name it, so every other branch would be missing
 * from PwrGit — today and after every later fetch. With it, every branch and
 * every tag arrives with its own newest N commits, and the refspec stays the
 * default. (A repository with many old tags downloads history near each.)
 * Re-validated here because `ForkService` reaches `runClone` directly.
 */
export function cloneHistoryArgs(
  history: CloneHistoryLimit | undefined,
  now: number = Date.now()
): Result<string[]> {
  if (history === undefined) return ok([]);
  const limit = validateHistoryLimit(history);
  if (limit === null) {
    return err({ kind: "validation", code: "invalid_history_limit", message: historyLimitHint(history) });
  }
  if (limit.kind === "commits") {
    return ok(["--depth", String(limit.commits), "--no-single-branch"]);
  }
  const since = new Date(now - limit.days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return ok([`--shallow-since=${since}`, "--no-single-branch"]);
}

/** Parse one carriage-return-delimited progress update written by Git. */
export function parseCloneProgressLine(line: string): CloneProgress | null {
  const normalized = line
    .replace(/\u001b\[[0-9;]*m/g, "")
    .trim()
    .replace(/^remote:\s*/, "");
  const match = /^(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Filtering content):\s+(\d+)%\s+\((\d+)\/(\d+)\)(.*)$/.exec(
    normalized
  );
  if (match === null) return null;

  const progress: CloneProgress = {
    phase: CLONE_PHASES[match[1]!]!,
    percent: Number(match[2]),
    completedObjects: Number(match[3]),
    totalObjects: Number(match[4])
  };
  if (progress.phase === "receiving") {
    const suffix = match[5] ?? "";
    const bytes = /,\s*([\d.]+\s+(?:bytes?|[KMGTPE]i?B))/i.exec(suffix)?.[1];
    const rate = /\|\s*([^,]+?\/s)(?:,|$)/i.exec(suffix)?.[1];
    if (bytes !== undefined) progress.bytesReceived = bytes;
    if (rate !== undefined) progress.transferRate = rate.trim();
  }
  return progress;
}

/** Reassemble chunked stderr into the updates Git separates with CR/LF. */
export function createCloneProgressParser(
  onProgress: (progress: CloneProgress) => void
): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    const lines = `${pending}${chunk}`.split(/[\r\n]/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const progress = parseCloneProgressLine(line);
      if (progress !== null) onProgress(progress);
    }
  };
}

/** Remove high-volume progress meters while preserving actionable failures. */
export function sanitizeCloneStderr(stderr: string): string {
  return stderr
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => {
      if (line === "") return false;
      if (parseCloneProgressLine(line) !== null) return false;
      if (/^Cloning into .+\.\.\.$/.test(line)) return false;
      if (/^remote:\s+Enumerating objects:/i.test(line)) return false;
      if (/^remote:\s+Total \d+/i.test(line)) return false;
      return true;
    })
    .join("\n");
}

function cloneMessageFromUnknown(
  provider: ForgeRepoProvider,
  cause: unknown
): string {
  if (provider.isAuthError(cause)) return provider.errorMessage(cause);
  if (!(cause instanceof Error)) return provider.errorMessage(cause);
  const stderr = (cause as Error & { stderr?: string }).stderr;
  const sanitized = sanitizeCloneStderr(stderr ?? "");
  return provider.errorMessage(sanitized || cause.message);
}

function cancellationError(
  signal: AbortSignal,
  fallbackMessage: string
): PwrGitError {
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
    message: fallbackMessage,
    cause: reason
  };
}

export function operationWasCanceled(
  signal: AbortSignal | undefined
): signal is AbortSignal {
  return signal?.aborted === true;
}

/** Git can clone into an empty directory. Claim it atomically before the
 * transfer so a second caller cannot enter the first transfer's cleanup. */
export function claimCheckoutDestination(
  destination: string,
  parentUnchanged: () => boolean,
  checkCheckoutRoot?: CommandContext["checkCheckoutRoot"]
): Result<() => boolean> {
  const denied = checkCheckoutRoot?.(dirname(destination));
  if (denied) return denied;
  if (!parentUnchanged()) return checkoutDirectoryChanged();
  try {
    mkdirSync(destination);
    const unchanged = directoryGuard(destination);
    if (!unchanged || !parentUnchanged()) return checkoutDirectoryChanged();
    return ok(() => parentUnchanged() && unchanged());
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") {
      return err({ kind: "validation", code: "destination_exists", message: `A file or folder already exists at ${destination}` });
    }
    return err({ kind: "repo", code: "destination_unavailable", message: `Cannot create checkout folder ${destination}: ${String(cause)}` });
  }
}

export async function removePartialCheckout(
  destination: string, unchanged: () => boolean
): Promise<boolean> {
  if (!unchanged()) return false;
  try {
    await rm(destination, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50
    });
    return true;
  } catch {
    // Preserve the actionable transfer error. A locked file on Windows may
    // prevent best-effort cleanup, but must not turn "authentication failed"
    // into a raw filesystem diagnostic.
    return false;
  }
}

export class CloneService {
  constructor(
    private readonly db: DB,
    private readonly git: GitExec,
    private readonly indexer: RepoIndexer,
    private readonly profiles: ProfileService,
    private readonly forges: ForgeRepoRegistry,
    private readonly forgeStatus: ForgeStatusService,
    /** `ForgeHosts.overrides()`, so a fork's original is recognised among the
     *  remotes a forge CLI already wrote — on a self-managed instance too. */
    private readonly hosts: () => ForgeHostMap = () => ({}),
    /** The clock a "last N days" clone counts back from. */
    private readonly now: () => number = Date.now,
    /** Where the signed-in account has forked each search row. */
    private readonly viewerForkCache: ViewerForkReads = new ViewerForkReads()
  ) {
    this.viewerForkRevision = forgeStatus.readRevision;
  }

  private viewerForkRevision: number;

  /** Forget what is known about the account's forks: one was just made. */
  invalidateViewerForks(): void {
    this.viewerForkCache.invalidate();
  }

  /** The fork answers, dropped whenever a forge sign-in changes. */
  private viewerForkReads(): ViewerForkReads {
    if (this.viewerForkRevision !== this.forgeStatus.readRevision) {
      this.viewerForkCache.invalidate();
      this.viewerForkRevision = this.forgeStatus.readRevision;
    }
    return this.viewerForkCache;
  }

  /**
   * What the dialogs need to open: which accounts to scope a search to, and
   * which forges can answer one.
   *
   * Costs no forge call and no subprocess. It used to list every owner's
   * repositories here — one `gh repo list` per account, three at a time —
   * which is why the dialog sat on "Loading repositories…" for ten seconds
   * before the user had typed anything. Repositories now come from
   * `searchSources`, on settled input.
   */
  async catalog(profileId: string): Promise<Result<CloneCatalog>> {
    const profile = this.profiles.get(profileId);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${profileId}"`
      });
    }
    const forges = filterForgeStatusesForProfile(
      await this.statuses(),
      profile.forgeHosts
    );
    const local = localForgeState(this.indexer.listRepos(profileId, { includeHidden: true }));
    // Only public SaaS instances prefer locally-indexed owners on a bare term;
    // private/self-hosted instances always search the whole instance so
    // repositories in orgs the user has not cloned yet stay discoverable.
    const owners = searchableForgeInstances(forges).flatMap(({ host, hostname }) =>
      isSaasForgeHost(host, hostname)
        ? ownerLogins(profile, local, hostname).map((login) => ({
            host, hostname, login, kind: "organization" as const
          }))
        : []
    );
    return ok({ owners, forges });
  }

  /**
   * Repositories matching what the user typed, from the forge's own search.
   *
   * `owner/term` scopes to that owner, which is what makes a half-typed slug
   * useful — `pwrdrvr/micro` lists the account's matches instead of only
   * 404-ing as an exact name. A bare term searches the accounts already in
   * this profile, or the whole forge when there are none yet.
   */
  async searchSources(
    profileId: string,
    input: string,
    host: ForgeHost | "all" = "github",
    hostname?: string,
    options: { viewerForks?: boolean } = {}
  ): Promise<Result<CloneSearchResult>> {
    const profile = this.profiles.get(profileId);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${profileId}"`
      });
    }
    const parsed = parseSearchInput(input);
    if (parsed === null) return ok({ repositories: [], skipped: [] });
    const forges = filterForgeStatusesForProfile(
      await this.statuses(),
      profile.forgeHosts
    );
    if (host !== "all" && host !== "other") {
      const targetHostname = hostname ?? defaultHostname(host);
      if (!profileAllowsForgeHost(profile.forgeHosts, targetHostname)) {
        return err({
          kind: "remote",
          code: "forge_host_off",
          message: `${targetHostname} is not enabled for this profile.`
        });
      }
      const unavailable = forgeUnavailable(forges, host, hostname);
      if (unavailable !== null) return unavailable;
    }
    const exact = host === "all" ? normalizeRepositoryPath(input) : null;
    const targets = host === "all"
      ? searchableForgeInstances(forges)
      : [{ host, hostname: hostname ?? defaultHostname(host) }];
    const local = localForgeState(this.indexer.listRepos(profileId, { includeHidden: true }));
    const answers = await mapLimit(targets, 3, async (target): Promise<Result<CloneRepository[]>> => {
      const provider = this.forges.get(target.host, target.hostname);
      if (provider === null) {
        return err({ kind: "remote", code: "unsupported_host", message: unsupportedHostMessage("search") });
      }
      try {
        const searched = await searchForProfile(
          provider,
          parsed,
          profile,
          local,
          exact
        );
        // In the same answer as the rows, so the dialog ranks and draws them
        // once: a fork chip or reorder arriving later would move rows under
        // the pointer. Bounded, and never a reason the search fails. Only a
        // caller that draws the forks asks: Fork… would wait for nothing.
        const found = options.viewerForks === true
          ? await this.viewerForkReads().annotate(provider, searched)
          : searched;
        return ok(found.map((repository) => ({
          ...repository,
          localPaths: local.pathsByRepo.get(repoKey(repository.hostname, repository.nameWithOwner)) ?? []
        })));
      } catch (cause) {
        return err({
          kind: "remote",
          code: provider.isAuthError(cause) ? "forge_login_required" : "search_failed",
          message: messageFromUnknown(provider, cause)
        });
      }
    });
    const repositories = answers.flatMap((answer) => answer.ok ? answer.value : []);
    // A scoped search has one instance, and its failure is the answer.
    if (host !== "all") {
      const failure = answers.find((answer) => !answer.ok);
      return failure ?? ok({ repositories, skipped: [] });
    }
    // All names every instance that did not answer, also beside another
    // instance's rows. Dropping it whenever any rows came back is how an
    // expired Enterprise sign-in read as "that repository does not exist".
    const skipped = answers.flatMap((answer, index): CloneSearchSkip[] => {
      if (answer.ok) return [];
      const target = targets[index]!;
      return [{ host: target.host, hostname: target.hostname, code: answer.error.code, message: answer.error.message }];
    });
    return ok({ repositories, skipped });
  }

  destinations(
    profileId: string,
    includeNested: boolean
  ): Result<CloneDestination[]> {
    const profile = this.profiles.get(profileId);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${profileId}"`
      });
    }
    return ok(
      cloneDestinations(
        this.db,
        profile,
        includeNested ? this.indexer.listRepos(profileId, { includeHidden: true }) : []
      )
    );
  }

  async checkSource(
    profileId: string,
    input: string,
    host: ForgeHost = "github",
    /** The instance the slug was named on. Omitted means the SaaS instance;
     *  passing it is what stops a self-managed project being confirmed against
     *  github.com/gitlab.com's repository of the same name. */
    hostname?: string,
    /** `viewerForks: true` also asks where the account has forked it, for a
     *  row the dialog draws. Off for every other caller: the lineage lookup
     *  that gates Clone and a clone's upstream check never read the answer
     *  and must not wait on it. */
    options: { viewerForks?: boolean } = {}
  ): Promise<Result<CloneRepository>> {
    const profile = this.profiles.get(profileId);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${profileId}"`
      });
    }
    const nameWithOwner = normalizeRepositoryPath(input);
    if (nameWithOwner === null) {
      return err({
        kind: "validation",
        code: "invalid_repository",
        message: "Enter a repository as owner/name."
      });
    }
    const provider = this.forges.get(host, hostname);
    if (provider === null) {
      // `host` is the enum, and `other` is not a word to show anyone. This is
      // reached for a remote on a host no CLI is signed in to and nobody has
      // named in Settings → Forges, or for one whose forge cannot be pointed
      // at another instance — a repository PwrGit cannot confirm, not one it
      // cannot clone.
      return err({
        kind: "remote",
        code: "unsupported_host",
        message: unsupportedHostMessage("look up")
      });
    }
    if (!profileAllowsForgeHost(profile.forgeHosts, provider.hostname)) {
      return err({
        kind: "remote",
        code: "forge_host_off",
        message: `${provider.hostname} is not enabled for this profile.`
      });
    }
    // The instance the provider actually points at, so a machine signed in
    // only to a company host is not told to sign in to github.com.
    const unavailable = forgeUnavailable(
      filterForgeStatusesForProfile(await this.statuses(), profile.forgeHosts),
      host,
      provider.hostname
    );
    if (unavailable !== null) return unavailable;
    try {
      const viewed = await provider.viewRepo(nameWithOwner);
      const repository = options.viewerForks === true
        ? ((await this.viewerForkReads().annotate(provider, [viewed]))[0] ?? viewed)
        : viewed;
      const local = localForgeState(this.indexer.listRepos(profileId, { includeHidden: true }));
      repository.localPaths =
        local.pathsByRepo.get(
          repoKey(repository.hostname, repository.nameWithOwner)
        ) ?? [];
      return ok(repository);
    } catch (cause) {
      if (provider.isAuthError(cause)) {
        return err({
          kind: "remote",
          code: "forge_login_required",
          message: provider.errorMessage(cause)
        });
      }
      if (provider.isNotFoundError(cause)) {
        return err({
          kind: "remote",
          code: "repository_not_found",
          message: inaccessibleRepositoryMessage(host, nameWithOwner)
        });
      }
      return err({
        kind: "remote",
        code: "lookup_failed",
        message: `Couldn't look up ${nameWithOwner}. ${messageFromUnknown(provider, cause)}`
      });
    }
  }

  async checkLocalSource(
    profileId: string,
    input: string
  ): Promise<Result<CloneRepository>> {
    if (this.profiles.get(profileId) === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${profileId}"`
      });
    }
    return this.localSource(input);
  }

  private async localSource(input: string): Promise<Result<CloneRepository>> {
    const path = resolveLocalClonePath(input);
    if (path === null) {
      return err({
        kind: "validation",
        code: "invalid_repository",
        message: "Enter an absolute repository path or one beginning with ~/."
      });
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(path).isDirectory();
    } catch {
      // The validation result below keeps raw filesystem errors out of IPC.
    }
    if (!isDirectory) {
      return err({
        kind: "validation",
        code: "local_source_missing",
        message: `No repository folder exists at ${path}`
      });
    }
    const canonical = canonicalExistingPath(path);
    const probeArgs = ["rev-parse", "--git-dir"];
    const probe = await this.git(probeArgs, canonical);
    if (!probe.ok) return probe;
    const checked = requireExit0(probe.value, probeArgs);
    if (!checked.ok) {
      return err({
        kind: "validation",
        code: "not_a_repo",
        message: `No Git repository found at ${canonical}`
      });
    }
    const name = basename(canonical).replace(/\.git$/i, "") || "repository";
    return ok({
      name,
      owner: "Local",
      nameWithOwner: canonical,
      description: "Local Git repository",
      visibility: "unknown",
      host: "other",
      hostname: "local",
      sshUrl: canonical,
      httpsUrl: canonical,
      localPath: canonical,
      localPaths: []
    });
  }

  async clone(
    input: {
      profileId: string;
      nameWithOwner: string;
      sourcePath?: string;
      protocol: CloneProtocol;
      parentPath: string;
      host?: ForgeHost;
      hostname?: string;
      /** A fork's parent or network root, kept as a remote beside `origin`. */
      upstream?: string | null;
      /** Recent history only: commits per branch. Absent clones everything. */
      history?: CloneHistoryLimit;
    },
    onProgress: (progress: CloneProgress) => void = () => undefined,
    signal?: AbortSignal,
    checkCheckoutRoot?: CommandContext["checkCheckoutRoot"]
  ): Promise<Result<ClonedRepo>> {
    const profile = this.profiles.get(input.profileId);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${input.profileId}"`
      });
    }
    // Before anything touches the disk or a forge: a count Git would reject,
    // or one the renderer garbled, is the user's to fix — never a reason to
    // clone the whole history instead.
    const history = input.history === undefined ? null : validateHistoryLimit(input.history);
    if (input.history !== undefined && history === null) {
      return err({
        kind: "validation",
        code: "invalid_history_limit",
        message: historyLimitHint(input.history)
      });
    }
    const local =
      input.sourcePath === undefined
        ? null
        : await this.localSource(input.sourcePath);
    if (local !== null && !local.ok) return local;
    const nameWithOwner =
      local?.ok === true
        ? local.value.nameWithOwner
        : normalizeRepositoryPath(input.nameWithOwner);
    if (nameWithOwner === null) {
      return err({
        kind: "validation",
        code: "invalid_repository",
        message: "Enter a repository as owner/name."
      });
    }
    if (!(["ssh", "https", "cli"] as const).includes(input.protocol)) {
      return err({
        kind: "validation",
        code: "invalid_clone_protocol",
        message: "Choose SSH, HTTPS, or the forge CLI."
      });
    }
    const host = local?.ok === true ? "other" : (input.host ?? "github");
    const hostname =
      local?.ok === true ? "local" : (input.hostname ?? defaultHostname(host));
    // The hostname reaches this method from the renderer, and it is
    // interpolated straight into a git remote. Anything outside a bare
    // hostname could smuggle options or another host into the URL.
    if (local === null && !isSafeForgeHostname(hostname)) {
      return err({
        kind: "validation",
        code: "invalid_repository",
        message: `Not a usable host: ${hostname}`
      });
    }

    const repoName =
      local?.ok === true
        ? local.value.name
        : nameWithOwner.slice(nameWithOwner.lastIndexOf("/") + 1);
    const resolved = validateCheckoutDestination(
      profile,
      input.parentPath,
      repoName
    );
    if (!resolved.ok) return resolved;
    const { parentPath, destination } = resolved.value;

    // Asked before anything is transferred, so a refusal leaves nothing on
    // disk. The renderer only offers what the forge said; this re-asks rather
    // than writing a remote at any slug a renderer sends.
    const upstreamSlug = input.upstream ?? null;
    let upstream: string | null = null;
    if (upstreamSlug !== null) {
      const related = await this.forkOriginal(
        input.profileId,
        nameWithOwner,
        upstreamSlug,
        local === null ? host : null,
        hostname
      );
      if (!related.ok) return related;
      upstream = related.value;
    }

    if (operationWasCanceled(signal)) {
      return err(cancellationError(signal, "Clone canceled."));
    }

    onProgress({ phase: "starting", percent: null });
    const claimed = claimCheckoutDestination(destination, resolved.value.parentUnchanged, checkCheckoutRoot);
    if (!claimed.ok) return claimed;
    const cloned = await this.runClone(
      {
        host,
        hostname,
        nameWithOwner,
        protocol: input.protocol,
        ...(local?.ok === true ? { localPath: local.value.localPath } : {}),
        ...(history === null ? {} : { history })
      },
      destination,
      parentPath,
      onProgress,
      signal,
      claimed.value
    );
    if (!cloned.ok) {
      const cleaned = await removePartialCheckout(destination, claimed.value);
      if (operationWasCanceled(signal)) {
        return err({
          ...cancellationError(signal, "Clone canceled."),
          message: cleaned
            ? "Clone canceled. No partial checkout was kept."
            : `Clone canceled, but PwrGit could not remove ${destination}. Remove it before retrying.`
        });
      }
      return cloned;
    }
    if (operationWasCanceled(signal)) {
      const cleaned = await removePartialCheckout(destination, claimed.value);
      return err({
        ...cancellationError(signal, "Clone canceled."),
        message: cleaned
          ? "Clone canceled. No partial checkout was kept."
          : `Clone canceled, but PwrGit could not remove ${destination}. Remove it before retrying.`
      });
    }

    // A finished transfer is not thrown away over a remote: the checkout is
    // still indexed and returned as a success that says what it lacks, and
    // Refs → Remotes offers the fork parent from there.
    if (!claimed.value()) return checkoutDirectoryChanged();
    let upstreamFailure: string | null = null;
    if (upstream !== null) {
      onProgress({ phase: "adding_upstream", percent: null });
      const kept = await keepForkOriginal(
        this.git,
        destination,
        { hostname, nameWithOwner: upstream },
        input.protocol === "https" ? "https" : "ssh",
        this.hosts()
      );
      if (!kept.ok) {
        upstreamFailure = `Cloned to ${destination}, but couldn't add ${upstream} as a remote: ${kept.error.message.replace(/\.?\s*$/, ".")} Add it from Refs → Remotes.`;
      }
    }

    if (!claimed.value()) return checkoutDirectoryChanged();
    onProgress({ phase: "indexing", percent: null });
    const indexed = await this.indexer.indexRepoAt(input.profileId, destination);
    if (!indexed.ok) {
      return err({
        kind: "repo",
        code: "clone_index_failed",
        message: `Cloned to ${destination}, but couldn't add it to PwrGit: ${indexed.error.message}`
      });
    }
    this.rememberDestination(input.profileId, parentPath);
    return ok({
      ...indexed.value,
      path: canonicalExistingPath(indexed.value.path),
      ...(upstreamFailure === null ? {} : { upstreamFailure })
    });
  }

  /**
   * The forge's own spelling of `upstream`, once it is confirmed to be the
   * parent or the network root of the repository being cloned — the same
   * check `ForkService` makes before it writes one.
   */
  private async forkOriginal(
    profileId: string,
    nameWithOwner: string,
    upstream: string,
    host: ForgeHost | null,
    hostname: string
  ): Promise<Result<string>> {
    const slug = normalizeRepositoryPath(upstream);
    if (host === null || slug === null) {
      return err({
        kind: "validation",
        code: "invalid_repository",
        message: `Not a usable upstream: ${upstream}`
      });
    }
    const source = await this.checkSource(profileId, nameWithOwner, host, hostname);
    if (!source.ok) {
      return err({
        ...source.error,
        message: `Couldn't confirm ${nameWithOwner} is a fork of ${slug}. ${source.error.message}`
      });
    }
    const match = [source.value.parent, source.value.root].find(
      (candidate) => candidate?.nameWithOwner.toLowerCase() === slug.toLowerCase()
    );
    if (match === undefined) {
      return err({
        kind: "validation",
        code: "invalid_repository",
        message: `${slug} is not one of the repositories ${nameWithOwner} was forked from.`
      });
    }
    return ok(match.nameWithOwner);
  }

  /** Shared by clone and fork: run the transfer itself and normalize failure.
   *  Exposed so `ForkService` reuses the exact same protocol handling rather
   *  than growing a second copy that drifts. */
  async runClone(
    source: {
      host: ForgeHost;
      hostname: string;
      nameWithOwner: string;
      protocol: CloneProtocol;
      localPath?: string;
      /** Recent history only (`cloneHistoryArgs`). */
      history?: CloneHistoryLimit;
    },
    destination: string,
    workingDirectory: string,
    onProgress: (progress: CloneProgress) => void,
    signal?: AbortSignal,
    unchanged?: () => boolean
  ): Promise<Result<true>> {
    const readProgress = createCloneProgressParser(onProgress);
    const history = cloneHistoryArgs(source.history, this.now());
    if (!history.ok) return history;
    const limit = source.history;
    const shallowRefused = (stderr: string): Result<true> | null => {
      if (limit === undefined) return null;
      if (isNoCommitsInPeriodError(stderr)) {
        // A quiet project: nothing on any branch in the period. Git refuses
        // rather than clone nothing, and so does this — no full clone.
        return err({
          kind: "validation",
          code: "shallow_no_commits",
          message: `${source.localPath ?? source.nameWithOwner} has no commits in ${describeHistoryLimit(limit)}. Choose a longer period or a number of commits, or clear \u201cRecent history only\u201d.`
        });
      }
      return isShallowUnsupportedError(stderr)
        ? err(
            shallowUnsupportedError(
              source.localPath === undefined ? `The server for ${source.nameWithOwner}` : source.localPath,
              "Clear \u201cRecent history only\u201d to clone the full history."
            )
          )
        : null;
    };
    if (source.localPath !== undefined) {
      // Git ignores --depth and --shallow-since for a plain path ("use
      // file:// instead"): it hard-links the objects rather than running a
      // transfer. The file:// URL runs the real transport, so the limit holds.
      const from =
        limit === undefined ? source.localPath : pathToFileURL(source.localPath).href;
      const cloned = await this.git(
        ["clone", "--progress", ...history.value, "--", from, destination],
        workingDirectory,
        {
          onStderr: readProgress,
          env: CLONE_ENV,
          ...(signal === undefined ? {} : { signal })
        }
      );
      if (!cloned.ok) return cloned;
      const refused = cloned.value.exitCode === 0 ? null : shallowRefused(cloned.value.stderr);
      if (refused !== null) return refused;
      const checked = requireExit0(
        { ...cloned.value, stderr: sanitizeCloneStderr(cloned.value.stderr) },
        ["clone"]
      );
      return checked.ok ? ok(true) : checked;
    }
    // With the hostname: `gh repo clone`/`glab repo clone` must run against the
    // instance the source names, not the SaaS default. `source.hostname` is
    // right here and used below for the ssh/https URLs, so picking by kind
    // alone cloned a same-named stranger's repository from github.com/gitlab.com.
    const provider = this.forges.get(source.host, source.hostname);

    if (source.protocol === "cli") {
      if (provider === null) {
        return err({
          kind: "remote",
          code: "unsupported_host",
          message: unsupportedHostMessage("clone from")
        });
      }
      const product = forgeProductOrAssumed(source.host);
      if (limit !== undefined && !product.cliCloneTakesGitOptions) {
        return err({
          kind: "validation",
          code: "shallow_clone_unsupported",
          message: `The ${product.label} CLI can't make a recent-history-only clone. Choose SSH or HTTPS, or clone the full history.`
        });
      }
      // Only this branch spawns a CLI, so only this branch asks. SSH and HTTPS
      // are plain git against a URL: the per-host switch governs whether
      // PwrGit may talk to the FORGE, and refusing an ordinary `git clone`
      // over it would be a different, wrong promise.
      const blocked = forgeUnavailable(
        await this.statuses(),
        source.host,
        provider.hostname
      );
      if (blocked !== null) return blocked;
      if (unchanged && !unchanged()) return checkoutDirectoryChanged();
      try {
        await provider.cloneWithCli(source.nameWithOwner, destination, {
          onStderr: readProgress,
          env: CLONE_ENV,
          ...(signal === undefined ? {} : { signal }),
          ...(history.value.length === 0 ? {} : { gitOptions: history.value })
        });
      } catch (cause) {
        if (operationWasCanceled(signal)) {
          return err(cancellationError(signal, "Clone canceled."));
        }
        const refused = shallowRefused(
          `${(cause as { stderr?: unknown }).stderr ?? ""}\n${cause instanceof Error ? cause.message : ""}`
        );
        if (refused !== null) return refused;
        if (provider.isAuthError(cause)) {
          return err({
            kind: "remote",
            code: "forge_login_required",
            message: provider.errorMessage(cause)
          });
        }
        return err({
          kind: "git",
          code: "clone_failed",
          message: cloneMessageFromUnknown(provider, cause)
        });
      }
      return ok(true);
    }

    const urls = forgeCloneUrls(source.hostname, source.nameWithOwner);
    const remote = source.protocol === "ssh" ? urls.sshUrl : urls.httpsUrl;
    const cloned = await this.git(
      ["clone", "--progress", ...history.value, "--", remote, destination],
      workingDirectory,
      {
        onStderr: readProgress,
        env: CLONE_ENV,
        ...(signal === undefined ? {} : { signal })
      }
    );
    if (!cloned.ok) return cloned;
    const refused = cloned.value.exitCode === 0 ? null : shallowRefused(cloned.value.stderr);
    if (refused !== null) return refused;
    const checked = requireExit0(
      { ...cloned.value, stderr: sanitizeCloneStderr(cloned.value.stderr) },
      ["clone"]
    );
    if (!checked.ok) return checked;
    return ok(true);
  }

  /** Record an explicit checkout-folder choice for the MRU ordering. */
  rememberDestination(profileId: string, parentPath: string): void {
    this.db
      .prepare(
        `INSERT INTO clone_destinations (profile_id, path, last_used_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(profile_id, path) DO UPDATE SET last_used_at = datetime('now')`
      )
      .run(profileId, parentPath);
  }

  /** Every forge PwrGit knows about, whether or not its CLI is present.
   *  Delegated to the app-wide cached probe rather than asking each provider:
   *  a probe is a subprocess, and this runs every time a dialog opens. */
  async statuses(): Promise<ForgeStatus[]> {
    return this.forgeStatus.list();
  }
}

/**
 * Search one forge instance for a parsed clone query.
 *
 * - An explicit `owner/term` query stays strictly scoped to `owner`.
 * - A bare term on a private/self-hosted instance searches the whole instance
 *   so repositories in orgs the user has not cloned yet are never hidden behind
 *   previously-cloned orgs or `profile.org`.
 * - A bare term on a public SaaS host (`github.com`, `gitlab.com`, `git.cafe`)
 *   prefers the profile's known owners first so personal/org repositories are
 *   not drowned out by public results, then falls back to an instance-wide
 *   search when those owners yield no matches or a non-auth error (for example
 *   a `profile.org` from another forge returning 404 on GitLab, or too many
 *   `--owner=` qualifiers on GitHub). Auth errors always surface immediately.
 */
async function searchForProfile(
  provider: ForgeRepoProvider,
  parsed: { owner: string | null; term: string },
  profile: Profile,
  local: LocalForgeState,
  exact: string | null
): Promise<CloneRepository[]> {
  if (parsed.owner !== null) {
    return searchInstance(
      provider,
      { query: parsed.term, owners: [parsed.owner], limit: SEARCH_LIMIT },
      exact
    );
  }
  if (!isSaasForgeHost(provider.host, provider.hostname)) {
    return searchInstance(
      provider,
      { query: parsed.term, owners: [], limit: SEARCH_LIMIT },
      exact
    );
  }
  const scopedOwners = ownerLogins(profile, local, provider.hostname);
  if (scopedOwners.length === 0) {
    return searchInstance(
      provider,
      { query: parsed.term, owners: [], limit: SEARCH_LIMIT },
      exact
    );
  }
  try {
    const scoped = await searchInstance(
      provider,
      { query: parsed.term, owners: scopedOwners, limit: SEARCH_LIMIT },
      exact
    );
    if (scoped.length > 0) return scoped;
  } catch (cause) {
    if (provider.isAuthError(cause)) throw cause;
  }
  return searchInstance(
    provider,
    { query: parsed.term, owners: [], limit: SEARCH_LIMIT },
    exact
  );
}

/** Some providers omit forks or return only a bounded page. In All forges
 * there is no one instance for the dialog's exact check, so fill a missing
 * exact match here. Keep partial matches when the exact path is absent. */
async function searchInstance(
  provider: ForgeRepoProvider,
  search: RepoSearch,
  exact: string | null
): Promise<CloneRepository[]> {
  let rows: CloneRepository[];
  try {
    rows = await provider.searchRepos(search);
  } catch (cause) {
    if (exact === null || provider.isAuthError(cause)) throw cause;
    // A lookup can still succeed when the search endpoint is unavailable.
    try {
      return [await provider.viewRepo(exact)];
    } catch {
      throw cause;
    }
  }
  if (exact === null || rows.some((row) => row.nameWithOwner.toLowerCase() === exact.toLowerCase())) {
    return rows;
  }
  try {
    return [await provider.viewRepo(exact), ...rows];
  } catch (cause) {
    if (rows.length === 0 && !provider.isNotFoundError(cause)) throw cause;
    return rows;
  }
}

/** A bare term searches the owners used on this instance and the profile's default org. */
function ownerLogins(profile: Profile, local: LocalForgeState, hostname: string): string[] {
  const owners = local.owners.get(hostname);
  const logins = [...(owners?.values() ?? [])];
  const org = profile.org?.trim();
  if (org && !owners?.has(org.toLowerCase())) logins.push(org);
  return logins;
}

/** Split what is in the search box into an optional owner and a term.
 *
 *  `pwrdrvr/micro` scopes to `pwrdrvr` and searches for `micro`; `pwrdrvr/`
 *  scopes with nothing to match, which the forges answer with that account's
 *  most recent repositories. A bare term has no owner. Returns null when
 *  there is nothing to search at all — an empty box must not become a request
 *  for everything.
 *
 *  GitLab nests subgroups, so the owner is everything before the LAST slash;
 *  `group/sub/proj` searches `proj` inside `group/sub`. */
export function parseSearchInput(
  input: string
): { owner: string | null; term: string } | null {
  const trimmed = input.trim().replace(/^\/+/, "");
  if (trimmed === "") return null;
  const lastSlash = trimmed.lastIndexOf("/");
  if (lastSlash <= 0) return { owner: null, term: trimmed };
  const owner = trimmed.slice(0, lastSlash);
  const term = trimmed.slice(lastSlash + 1).replace(/\.git$/i, "");
  return isSafeProjectPath(`${owner}/x`) ? { owner, term } : null;
}

/** The forge-availability error, or null when the forge can answer.
 *
 *  Shared by every read that talks to a provider so the two cannot drift: the
 *  dialogs key off these exact codes to fall back to an unverified row rather
 *  than showing a failure. */
function forgeUnavailable(
  statuses: ForgeStatus[],
  host: ForgeHost,
  /** The instance the caller resolved a provider for. Omitted means the SaaS
   *  one, which is what a kind-only lookup reaches. */
  hostname?: string
): Err<PwrGitError> | null {
  const status = statuses.find((candidate) => candidate.kind === host);
  const label = forgeProductOrAssumed(host).label;
  const instance = hostname ?? defaultHostname(host);
  switch (forgeBlockAt(status, instance)) {
    case "cli_missing":
      return err({
        kind: "remote",
        code: "forge_cli_missing",
        message: `Install the ${label} CLI to look up repositories.`
      });
    case "host_off":
      // Not a sign-in problem: they turned the host off, and `auth login`
      // cannot change that.
      return err({
        kind: "remote",
        code: "forge_host_off",
        message: `${instance} is switched off in Settings → Forges.`
      });
    case "signed_out":
      return err({
        kind: "remote",
        code: "forge_login_required",
        message: `Sign in with the ${label} CLI to look up repositories.`
      });
    default:
      return null;
  }
}

/** Owners and existing checkouts, read from the identities already joined onto
 *  `repo:list`.
 *
 *  Pure and synchronous, and that is the point: the version this replaced ran
 *  `git remote -v` in every indexed repository — 52 subprocesses on this
 *  author's profile — on every catalog read AND on every exact-name check.
 *  `repo_identity` holds the same answer, written by the background refresh
 *  that already runs at launch.
 *
 *  Fork parents count as owners. A checkout of your fork of `openai/codex` is
 *  how you came to care about `openai`, and the remote scan saw that account
 *  through the same checkout's `upstream`. */
function localForgeState(repos: Repo[]): LocalForgeState {
  const pathsByRepo = new Map<string, string[]>();
  const owners: LocalForgeState["owners"] = new Map();
  for (const repo of repos) {
    const identity = repo.identity;
    if (identity === undefined || identity.host === "other") continue;
    const hostname = canonicalForgeHostname(identity.hostname) ?? identity.hostname;
    const logins = owners.get(hostname) ?? new Map<string, string>();
    owners.set(hostname, logins);
    logins.set(identity.owner.toLowerCase(), identity.owner);
    for (const related of [identity.parent, identity.root]) {
      if (related === undefined) continue;
      const split = splitOwner(related.nameWithOwner);
      if (split !== null) logins.set(split.toLowerCase(), split);
    }
    const key = repoKey(identity.hostname, identity.nameWithOwner);
    const paths = pathsByRepo.get(key) ?? [];
    const path = canonicalExistingPath(repo.path);
    if (!paths.includes(path)) paths.push(path);
    pathsByRepo.set(key, paths);
  }
  return { owners, pathsByRepo };
}

function splitOwner(nameWithOwner: string): string | null {
  const lastSlash = nameWithOwner.lastIndexOf("/");
  return lastSlash <= 0 ? null : nameWithOwner.slice(0, lastSlash);
}

function defaultHostname(host: ForgeHost): string {
  return forgeSaasHost(host);
}
