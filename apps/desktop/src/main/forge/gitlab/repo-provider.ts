import {
  forgeWebUrl,
  type CloneRepository,
  type ForgeOwner,
  type RepoVisibility
} from "@pwrgit/shared";
import { delay } from "../../util/timing";
import {
  ownersFrom,
  parseJsonObject,
  splitNameWithOwner,
  type ForgeRepoProvider,
  type ForkInput,
  type RepoSearch
} from "../repo-provider";
import {
  glabErrorMessage,
  isGlabAuthenticationError,
  isGlabNotFoundError,
  runGlab,
  type GlabRunOptions
} from "./glab-cli";
import { targetHost, type HostTargeting } from "../cli-runner";

const DEFAULT_HOSTNAME = "gitlab.com";
/** A fork is queued server-side; GitLab reports the copy through
 *  `import_status`. These bound the wait so a stuck import fails loudly. */
const IMPORT_POLL_INTERVAL_MS = 1_500;
const IMPORT_POLL_ATTEMPTS = 40;

type GlabRunner = (args: string[], options?: GlabRunOptions) => Promise<string>;

/** GitLab addresses a project by its URL-encoded full path. */
export function encodeProjectPath(nameWithOwner: string): string {
  return encodeURIComponent(nameWithOwner.replace(/\.git$/i, ""));
}

function text(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

function visibilityFrom(raw: unknown): RepoVisibility {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase();
  return normalized === "public" ||
    normalized === "private" ||
    normalized === "internal"
    ? normalized
    : "unknown";
}

/** The access level that can push to an unprotected branch. GitLab's ladder is
 *  Guest 10, Reporter 20, Developer 30, Maintainer 40, Owner 50. */
const DEVELOPER_ACCESS_LEVEL = 30;

function accessLevel(raw: unknown): number | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const level = (raw as Record<string, unknown>)["access_level"];
  return typeof level === "number" ? level : undefined;
}

/**
 * Whether GitLab says the signed-in account may push.
 *
 * `permissions` carries the caller's project membership and their group
 * membership, either of which may be null; the higher of the two is what
 * GitLab enforces. An absent `permissions` object is *we could not tell* and
 * stays absent — but both members null is an answer, not a gap: an
 * authenticated read of a project you are not a member of is exactly how "you
 * cannot push here" is spelled.
 *
 * Protected branches sit on top of this and are deliberately not modelled: a
 * Developer who cannot push to `main` can still push the branch they are about
 * to open a merge request from, which is the question the fork offer asks.
 */
export function projectViewerCanPush(
  row: Record<string, unknown>
): boolean | undefined {
  const permissions = row["permissions"];
  if (permissions === null || typeof permissions !== "object") return undefined;
  const scopes = permissions as Record<string, unknown>;
  const levels = [
    accessLevel(scopes["project_access"]),
    accessLevel(scopes["group_access"])
  ].filter((level): level is number => level !== undefined);
  return levels.some((level) => level >= DEVELOPER_ACCESS_LEVEL);
}

/** The hostname a project actually lives on, read from its own web URL so a
 *  self-hosted instance is named correctly rather than as gitlab.com. */
function hostnameFrom(webUrl: string | undefined, fallback: string): string {
  if (webUrl === undefined) return fallback;
  const matched = /^https?:\/\/([^/:]+)/i.exec(webUrl);
  return matched?.[1]?.toLowerCase() ?? fallback;
}

/** One GitLab project object (`GET /projects/:id` and every list endpoint). */
export function parseGitLabProject(
  raw: unknown,
  fallbackHostname = DEFAULT_HOSTNAME
): CloneRepository | null {
  if (raw === null || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const nameWithOwner = text(row["path_with_namespace"]);
  if (nameWithOwner === undefined) return null;
  const split = splitNameWithOwner(nameWithOwner);
  if (split === null) return null;
  const webUrl = text(row["web_url"]);
  const hostname = hostnameFrom(webUrl, fallbackHostname);

  const repository: CloneRepository = {
    // `path` is the URL segment; `name` is the human title and may contain
    // spaces, so the path is what a checkout folder should be named after.
    name: text(row["path"]) ?? split.name,
    owner: split.owner,
    nameWithOwner,
    visibility: visibilityFrom(row["visibility"]),
    host: "gitlab",
    hostname,
    sshUrl:
      text(row["ssh_url_to_repo"]) ?? `git@${hostname}:${nameWithOwner}.git`,
    httpsUrl:
      text(row["http_url_to_repo"]) ??
      `${forgeWebUrl(hostname, nameWithOwner)}.git`,
    localPaths: []
  };
  const description = text(row["description"]);
  if (description !== undefined) repository.description = description;
  const updatedAt = text(row["last_activity_at"]) ?? text(row["updated_at"]);
  if (updatedAt !== undefined) repository.updatedAt = updatedAt;
  const viewerCanPush = projectViewerCanPush(row);
  if (viewerCanPush !== undefined) repository.viewerCanPush = viewerCanPush;

  const forkedFrom = row["forked_from_project"];
  if (forkedFrom !== null && typeof forkedFrom === "object") {
    const parentRow = forkedFrom as Record<string, unknown>;
    const slug = text(parentRow["path_with_namespace"]);
    if (slug !== undefined) {
      repository.parent = {
        nameWithOwner: slug,
        url: text(parentRow["web_url"]) ?? forgeWebUrl(hostname, slug)
      };
    }
  }
  return repository;
}

export function parseGitLabProjects(
  stdout: string,
  fallbackHostname = DEFAULT_HOSTNAME
): CloneRepository[] {
  const parsed = parseJsonObject(stdout, "GitLab project list");
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .map((row) => parseGitLabProject(row, fallbackHostname))
    .filter((row): row is CloneRepository => row !== null);
}

export function parseGitLabUsername(stdout: string): string | null {
  const parsed = parseJsonObject(stdout, "GitLab account");
  if (parsed === null || typeof parsed !== "object") return null;
  return text((parsed as Record<string, unknown>)["username"]) ?? null;
}

/** Groups the user can create projects in. `full_path` (not `path`) is the
 *  addressable namespace for a subgroup. */
export function parseGitLabGroupPaths(rows: unknown[]): string[] {
  return rows
    .map((row) =>
      row !== null && typeof row === "object"
        ? text((row as Record<string, unknown>)["full_path"]) ??
          text((row as Record<string, unknown>)["path"])
        : undefined
    )
    .filter((path): path is string => path !== undefined);
}

/** `import_status` on a freshly created fork. `none` and `finished` both mean
 *  the repository is ready to clone. */
export function forkImportFinished(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const status = text((raw as Record<string, unknown>)["import_status"]);
  return status === undefined || status === "finished" || status === "none";
}

export function forkImportFailed(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (text(row["import_status"]) !== "failed") return null;
  return text(row["import_error"]) ?? "GitLab could not finish copying the fork.";
}

export class GitLabRepoProvider implements ForgeRepoProvider {
  readonly host = "gitlab" as const;

  readonly hostname: string;

  constructor(
    private readonly glab: GlabRunner = runGlab,
    private readonly explicitHostname?: string
  ) {
    this.hostname = explicitHostname ?? DEFAULT_HOSTNAME;
  }

  /** An explicit instance pins every CLI verb. A provider constructed
   * without a hostname preserves the CLI's ambient default. */
  private async runCli(
    rest: string[],
    extra?: GlabRunOptions
  ): Promise<string> {
    const targeted = this.target(rest, extra?.env);
    const hasEnv = Object.keys(targeted.env).length > 0;
    if (extra === undefined && !hasEnv) return await this.glab(targeted.args);
    return await this.glab(targeted.args, {
      ...extra,
      ...(hasEnv ? { env: targeted.env } : {})
    });
  }

  private target(
    rest: string[],
    env?: Record<string, string | undefined>
  ): HostTargeting {
    return targetHost({
      ...(this.explicitHostname ? { hostname: this.hostname } : {}),
      hostEnvName: "GITLAB_HOST",
      args: rest,
      ...(env === undefined ? {} : { env })
    });
  }

  async owners(): Promise<ForgeOwner[]> {
    const username = parseGitLabUsername(await this.runCli(["api", "user"]));
    const groups: string[] = [];
    try {
      // min_access_level 30 is Developer — the floor for creating a project
      // in a group, which is what a fork target has to allow.
      const endpoint = "groups?min_access_level=30&per_page=100&all_available=false";
      for (let page = 1; ; page++) {
        const response = await this.runCli(["api", page === 1 ? endpoint : `${endpoint}&page=${page}`]);
        const rows: unknown = parseJsonObject(response, "GitLab groups");
        if (!Array.isArray(rows)) break;
        groups.push(...parseGitLabGroupPaths(rows));
        if (rows.length < 100) break;
      }
    } catch {
      // Personal-namespace forks still work without the group listing.
    }
    return ownersFrom("gitlab", username, groups);
  }

  async viewRepo(nameWithOwner: string): Promise<CloneRepository> {
    const project = await this.project(nameWithOwner);
    const repository = parseGitLabProject(project, this.hostname);
    if (repository === null) {
      throw new Error(`GitLab returned no project for ${nameWithOwner}`);
    }
    // GitLab reports only the immediate parent. Resolving the network root
    // costs one more read and is what makes `upstream` unambiguous for a fork
    // of a fork — the case the fork dialog has to ask about.
    if (repository.parent !== undefined) {
      const root = await this.resolveRoot(repository.parent.nameWithOwner);
      if (root !== null && root.nameWithOwner !== repository.parent.nameWithOwner) {
        repository.root = root;
      }
    }
    return repository;
  }

  async searchRepos({
    query,
    owners,
    limit
  }: RepoSearch): Promise<CloneRepository[]> {
    const term = query.trim();
    const paging = `per_page=${Math.min(limit, 100)}&order_by=last_activity_at&sort=desc`;
    const search = term === "" ? "" : `&search=${encodeURIComponent(term)}`;

    // One named account is the case GitLab answers well: its project endpoints
    // take `search` directly, so the filtering happens server-side.
    const owner = owners.length === 1 ? owners[0] : undefined;
    if (owner !== undefined) {
      // An owner is a group or a user and the endpoints differ. Groups are
      // tried first because a subgroup path can never be a username.
      try {
        return parseGitLabProjects(
          await this.runCli([
                "api",
                `groups/${encodeProjectPath(owner)}/projects?include_subgroups=true&${paging}${search}`
              ]),
          this.hostname
        );
      } catch (cause) {
        if (this.isAuthError(cause)) throw cause;
      }
      return parseGitLabProjects(
        await this.runCli([
              "api",
              `users/${encodeProjectPath(owner)}/projects?${paging}${search}`
            ]),
        this.hostname
      );
    }

    // GitLab has no multi-owner filter, so several owners become one
    // membership-scoped search narrowed back down here — without
    // `membership=true`, gitlab.com returns the 40 most recently active public
    // projects on the whole site and client-side filtering drops all of them.
    // An unscoped search (`owners.length === 0`, e.g. self-managed instances
    // and SaaS fallback) omits `membership=true` so internal and public
    // repositories outside direct memberships are still discoverable.
    // Without a term this would be a listing of every project the token can
    // see — the enumeration this whole seam exists to avoid — so it is
    // declined rather than attempted.
    if (term === "") return [];
    const membership = owners.length > 0 ? "membership=true&" : "";
    const found = parseGitLabProjects(
      await this.runCli(["api", `projects?${membership}${paging}${search}`]),
      this.hostname
    );
    if (owners.length === 0) return found;
    // Namespace prefix, not equality. A project's owner is everything before
    // its last slash, so `pwrdrvr/qa/forge/PwrGit-Test` has owner
    // `pwrdrvr/qa/forge` — an equality check against the known owner
    // `pwrdrvr` would drop it, while the single-owner path above returns it
    // through `include_subgroups=true`. The same query must not depend on how
    // many other accounts happen to be indexed.
    const wanted = owners.map((candidate) => candidate.toLowerCase());
    return found.filter((project) => {
      const namespace = project.owner.toLowerCase();
      return wanted.some(
        (owner) => namespace === owner || namespace.startsWith(`${owner}/`)
      );
    });
  }

  async fork(input: ForkInput): Promise<CloneRepository> {
    const target = `${input.targetOwner}/${input.targetName}`;
    input.onPhase?.("creating");
    let created: unknown;
    try {
      // The REST endpoint is used rather than `glab repo fork` because it
      // returns the new project as JSON — including the import status the
      // clone has to wait on — and its parameters are stable across glab
      // versions in a way the command's flags are not.
      const forkArgs = ([
        "api",
        "--method",
        "POST",
        `projects/${encodeProjectPath(input.source)}/fork`,
        "--field",
        `namespace_path=${input.targetOwner}`,
        "--field",
        `name=${input.targetName}`,
        "--field",
        `path=${input.targetName}`
      ]);
      created = parseJsonObject(
        await this.runCli(forkArgs, {
          timeoutMs: 60_000,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        }),
        "GitLab fork"
      );
    } catch (cause) {
      if (input.signal?.aborted === true) throw cause;
      if (this.isAuthError(cause)) throw cause;
      // A name already taken in the namespace comes back as a 409 with a
      // "already exists"/"has already been taken" body. That is the
      // already-forked case — but only if the project sitting there actually
      // descends from the source. Any other failure (a group that forbids
      // forking, say) can leave an unrelated project at that path, and
      // returning it would have the caller clone a stranger's repository.
      const existing = await this.project(target).catch(() => null);
      const parsed =
        existing === null ? null : parseGitLabProject(existing, this.hostname);
      const descends =
        parsed?.parent?.nameWithOwner.toLowerCase() ===
        input.source.toLowerCase();
      if (!descends) throw cause;
      created = existing;
    }

    input.onPhase?.("awaiting_fork");
    const ready = await this.awaitImport(target, created, input.signal);
    const repository = parseGitLabProject(ready, this.hostname);
    if (repository === null) {
      throw new Error(`GitLab returned no project for ${target}`);
    }
    return repository;
  }

  async cloneWithCli(
    nameWithOwner: string,
    destination: string,
    options: {
      onStderr: (chunk: string) => void;
      env: Record<string, string>;
      signal?: AbortSignal;
      gitOptions?: readonly string[];
    }
  ): Promise<void> {
    // `glab repo clone` has no `--hostname`; GITLAB_HOST is the documented
    // way to point it at a self-managed instance, and targetHost routes it.
    await this.runCli(
      ["repo", "clone", nameWithOwner, destination, "--", "--progress", ...(options.gitOptions ?? [])],
      {
        timeoutMs: 10 * 60_000,
        onStderr: options.onStderr,
        env: options.env,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      }
    );
  }

  isAuthError(cause: unknown): boolean {
    return isGlabAuthenticationError(cause);
  }

  isNotFoundError(cause: unknown): boolean {
    return isGlabNotFoundError(cause);
  }

  errorMessage(cause: unknown): string {
    return glabErrorMessage(cause);
  }

  private async project(
    nameWithOwner: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    const args = ["api", `projects/${encodeProjectPath(nameWithOwner)}`];
    return parseJsonObject(
      await (signal === undefined
        ? this.runCli(args)
        : this.runCli(args, { signal })),
      "GitLab project"
    );
  }

  /** Walk the fork chain to its root, bounded — a cycle is impossible on the
   *  server but a bound keeps a malformed response from looping. */
  private async resolveRoot(
    startNameWithOwner: string
  ): Promise<{ nameWithOwner: string; url: string } | null> {
    let current = startNameWithOwner;
    for (let hop = 0; hop < 8; hop += 1) {
      let project: unknown;
      try {
        project = await this.project(current);
      } catch {
        return null;
      }
      const parsed = parseGitLabProject(project, this.hostname);
      if (parsed === null) return null;
      if (parsed.parent === undefined) {
        return {
          nameWithOwner: parsed.nameWithOwner,
          url: forgeWebUrl(parsed.hostname, parsed.nameWithOwner)
        };
      }
      current = parsed.parent.nameWithOwner;
    }
    return null;
  }

  private async awaitImport(
    nameWithOwner: string,
    created: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    let latest = created;
    for (let attempt = 0; attempt < IMPORT_POLL_ATTEMPTS; attempt += 1) {
      const failure = forkImportFailed(latest);
      if (failure !== null) throw new Error(failure);
      if (forkImportFinished(latest)) return latest;
      await delay(IMPORT_POLL_INTERVAL_MS, { signal });
      latest = await this.project(nameWithOwner, signal);
    }
    throw new Error(
      `GitLab is still copying ${nameWithOwner}. It will appear on GitLab shortly — clone it once the copy finishes.`
    );
  }
}

