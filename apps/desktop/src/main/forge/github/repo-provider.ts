import {
  forgeWebUrl,
  type CloneRepository,
  type ForgeOwner,
  type ForgeRepoRef,
  type RepoVisibility
} from "@pwrgit/shared";
import {
  ownersFrom,
  parseJsonObject,
  splitNameWithOwner,
  type ForgeRepoProvider,
  type ForkInput,
  type RepoSearch
} from "../repo-provider";
import {
  ghErrorMessage,
  isGhAuthenticationError,
  isGhNotFoundError,
  runGh,
  type GhRunOptions
} from "../../github/gh-cli";
import { targetHost, type HostTargeting } from "../cli-runner";
import { limitConcurrency, mapLimit } from "../../util/map-limit";

const HOSTNAME = "github.com";

/** `gh search repos` is a different command with a different vocabulary: the
 *  slug is `fullName`, there is no `sshUrl`, and there is no `parent` — the
 *  search index says whether a row is a fork (`isFork`) but not of what. Both
 *  gaps are filled in when a row is picked and `viewRepo` reads the repository
 *  properly; `isFork` lets the Clone dialog draw the upstream row at the pick
 *  instead of when that read lands. */
export const SEARCH_JSON_FIELDS =
  "name,fullName,description,visibility,isPrivate,isFork,updatedAt,url";

type GhRunner = (args: string[], options?: GhRunOptions) => Promise<string>;

function visibilityFrom(raw: unknown): RepoVisibility {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "public" ||
    normalized === "private" ||
    normalized === "internal"
  ) {
    return normalized;
  }
  return "unknown";
}

function text(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/** REST reports `visibility` on every plan; the older `private` boolean is
 *  the fallback for an Enterprise API that omits it. Absent both, the answer
 *  is `unknown` — never `public`, which would understate where code can go. */
function restVisibility(row: Record<string, unknown>): RepoVisibility {
  const stated = visibilityFrom(row["visibility"]);
  if (stated !== "unknown") return stated;
  if (row["private"] === true) return "private";
  if (row["private"] === false) return "public";
  return "unknown";
}

/** Search reports `visibility` like the rest of `gh`, with `isPrivate` as the
 *  older boolean beside it. Same rule as `restVisibility`: absent both, the
 *  answer is `unknown` rather than `public`. */
function searchVisibility(row: Record<string, unknown>): RepoVisibility {
  const stated = visibilityFrom(row["visibility"]);
  if (stated !== "unknown") return stated;
  if (row["isPrivate"] === true) return "private";
  if (row["isPrivate"] === false) return "public";
  return "unknown";
}

/**
 * Whether REST says the signed-in account may push.
 *
 * `permissions` is present on an authenticated read of one repository and
 * absent on an unauthenticated one, which is exactly the difference between
 * "GitHub said no" and "nobody asked". Absent stays absent: the offer to fork
 * is built on this boolean, and defaulting it to `false` would offer to fork
 * every repository read without a token.
 */
export function restViewerCanPush(row: Record<string, unknown>): boolean | undefined {
  const permissions = row["permissions"];
  if (permissions === null || typeof permissions !== "object") return undefined;
  const push = (permissions as Record<string, unknown>)["push"];
  return typeof push === "boolean" ? push : undefined;
}

/** One row of `gh search repos --json`. Kept apart from `parseGhRestRepo`
 *  rather than made tolerant of both shapes: a parser that accepts either key
 *  for the slug silently returns `[]` when a field is renamed, instead of
 *  failing where the command was invoked. */
export function parseGhSearchRepoJson(
  raw: unknown,
  hostname: string = HOSTNAME
): CloneRepository | null {
  if (raw === null || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const nameWithOwner = text(row["fullName"]);
  if (nameWithOwner === undefined) return null;
  const split = splitNameWithOwner(nameWithOwner);
  if (split === null) return null;

  const repository: CloneRepository = {
    name: text(row["name"]) ?? split.name,
    owner: split.owner,
    nameWithOwner,
    visibility: searchVisibility(row),
    host: "github",
    hostname,
    // Search does not return clone URLs; both forms are a pure function of the
    // slug on the instance, so deriving them costs nothing and invents nothing.
    sshUrl: `git@${hostname}:${nameWithOwner}.git`,
    httpsUrl: text(row["url"]) ?? forgeWebUrl(hostname, nameWithOwner),
    localPaths: []
  };
  const description = text(row["description"]);
  if (description !== undefined) repository.description = description;
  if (typeof row["isFork"] === "boolean") repository.isFork = row["isFork"];
  const updatedAt = text(row["updatedAt"]);
  if (updatedAt !== undefined) repository.updatedAt = updatedAt;
  return repository;
}

export function parseGhSearchRepos(
  stdout: string,
  hostname: string = HOSTNAME
): CloneRepository[] {
  const parsed = parseJsonObject(stdout, "GitHub repository search");
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .map((row) => parseGhSearchRepoJson(row, hostname))
    .filter((row): row is CloneRepository => row !== null);
}

/** `gh api repos/{owner}/{repo}` — REST, snake_case, and the only GitHub
 *  response that carries `source` (the fork-network root) alongside `parent`. */
/** `hostname` defaults to github.com only so existing single-instance callers
 *  and specs keep working; `GitHubRepoProvider` always passes `this.hostname`.
 *  Hardcoding it here reported every GitHub Enterprise repository as living on
 *  github.com, which is the fact the identity marks render and the key fork
 *  matching compares. */
export function parseGhRestRepo(
  stdout: string,
  hostname: string = HOSTNAME
): CloneRepository | null {
  const parsed = parseJsonObject(stdout, "GitHub repository");
  if (parsed === null || typeof parsed !== "object") return null;
  const row = parsed as Record<string, unknown>;
  const nameWithOwner = text(row["full_name"]);
  if (nameWithOwner === undefined) return null;
  const split = splitNameWithOwner(nameWithOwner);
  if (split === null) return null;

  const repository: CloneRepository = {
    name: text(row["name"]) ?? split.name,
    owner: split.owner,
    nameWithOwner,
    visibility: restVisibility(row),
    host: "github",
    hostname,
    sshUrl: text(row["ssh_url"]) ?? `git@${hostname}:${nameWithOwner}.git`,
    httpsUrl: text(row["html_url"]) ?? forgeWebUrl(hostname, nameWithOwner),
    localPaths: []
  };
  const description = text(row["description"]);
  if (description !== undefined) repository.description = description;
  const updatedAt = text(row["updated_at"]) ?? text(row["pushed_at"]);
  if (updatedAt !== undefined) repository.updatedAt = updatedAt;
  const viewerCanPush = restViewerCanPush(row);
  if (viewerCanPush !== undefined) repository.viewerCanPush = viewerCanPush;

  const refOf = (value: unknown): { nameWithOwner: string; url: string } | null => {
    if (value === null || typeof value !== "object") return null;
    const slug = text((value as Record<string, unknown>)["full_name"]);
    if (slug === undefined) return null;
    return {
      nameWithOwner: slug,
      url:
        text((value as Record<string, unknown>)["html_url"]) ??
        forgeWebUrl(hostname, slug)
    };
  };
  const parent = refOf(row["parent"]);
  if (parent !== null) repository.parent = parent;
  const source = refOf(row["source"]);
  // `source` equals `parent` for a fork of a source repo; recording it then
  // would make every fork look like it had an ambiguous upstream.
  if (source !== null && source.nameWithOwner !== parent?.nameWithOwner) {
    repository.root = source;
  }
  return repository;
}

export function parseGhLogin(stdout: string): string | null {
  const parsed = parseJsonObject(stdout, "GitHub account");
  if (parsed === null || typeof parsed !== "object") return null;
  return text((parsed as Record<string, unknown>)["login"]) ?? null;
}

export function parseGhOrgLogins(stdout: string): string[] {
  const parsed = parseJsonObject(stdout, "GitHub organizations");
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((row) =>
      row !== null && typeof row === "object"
        ? text((row as Record<string, unknown>)["login"])
        : undefined
    )
    .filter((login): login is string => login !== undefined);
}

/** Most slugs one viewer-forks query names. GitHub resolves the aliases one
 *  after another: measured on popular repositories, 10 take ~0.75s, 20
 *  ~1.5s and 40 ~2.2s, past the search's 2s budget. Ten per query, four
 *  queries at once, answers a 40-row page in ~1.1s. */
export const VIEWER_FORKS_BATCH = 10;
/** Viewer-forks `gh` processes in flight at once, across every lookup and
 *  every GitHub instance. Searches overlap as the user types, an All search
 *  asks each instance, and a lookup outlives the search's budget: a ceiling
 *  per lookup let those multiply (8 overlapping searches on 3 instances ran
 *  96 processes at once). Main decides how many processes exist. */
export const VIEWER_FORKS_CONCURRENCY = 4;
const viewerForksSlot = limitConcurrency(
  (run: () => Promise<string>) => run(),
  VIEWER_FORKS_CONCURRENCY
);

/** Forks per repository asked for. The filter keeps only the viewer's own
 *  and their organizations', so this is far more than anyone holds. */
const VIEWER_FORKS_PER_REPO = 20;

/**
 * One GraphQL query asking, for each slug, which of its forks the signed-in
 * account owns or reaches through an organization it belongs to.
 *
 * `affiliations` is about the VIEWER: `[OWNER, ORGANIZATION_MEMBER]` keeps
 * forks in your account and in your organizations, out of thousands.
 * (`ownerAffiliations` is about the fork's owner and keeps nearly all of
 * them.) Owners and names travel as variables, never spliced into the text.
 */
export function viewerForksQuery(slugs: readonly { owner: string; name: string }[]): {
  query: string;
  variables: Record<string, string>;
} {
  const params: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, string> = {};
  slugs.forEach((slug, index) => {
    params.push(`$o${index}: String!`, `$n${index}: String!`);
    variables[`o${index}`] = slug.owner;
    variables[`n${index}`] = slug.name;
    fields.push(
      `r${index}: repository(owner: $o${index}, name: $n${index}) { ` +
        `forks(first: ${VIEWER_FORKS_PER_REPO}, affiliations: [OWNER, ORGANIZATION_MEMBER]) ` +
        `{ nodes { nameWithOwner url } } }`
    );
  });
  return { query: `query(${params.join(", ")}) { ${fields.join(" ")} }`, variables };
}

/**
 * The answer to `viewerForksQuery`, keyed by the slugs it was asked about.
 *
 * A repository GitHub could not resolve (renamed, deleted, private to someone
 * else) comes back `null` beside an `errors` entry, and gets NO entry: it was
 * not answered, which is different from "has no fork". Returns null when the
 * payload holds no `data` at all.
 */
export function parseViewerForks(
  stdout: string,
  slugs: readonly string[],
  hostname: string = HOSTNAME
): Map<string, ForgeRepoRef[]> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const data = (parsed as Record<string, unknown>)["data"];
  if (data === null || typeof data !== "object") return null;
  const answers = new Map<string, ForgeRepoRef[]>();
  slugs.forEach((slug, index) => {
    const repository = (data as Record<string, unknown>)[`r${index}`];
    if (repository === null || typeof repository !== "object") return;
    const forks = (repository as Record<string, unknown>)["forks"];
    if (forks === null || typeof forks !== "object") return;
    const nodes = (forks as Record<string, unknown>)["nodes"];
    if (!Array.isArray(nodes)) return;
    const refs: ForgeRepoRef[] = [];
    for (const node of nodes) {
      if (node === null || typeof node !== "object") continue;
      const nameWithOwner = text((node as Record<string, unknown>)["nameWithOwner"]);
      if (nameWithOwner === undefined || splitNameWithOwner(nameWithOwner) === null) continue;
      refs.push({
        nameWithOwner,
        url: forgeWebUrl(hostname, nameWithOwner)
      });
    }
    answers.set(slug, refs);
  });
  return answers;
}

export class GitHubRepoProvider implements ForgeRepoProvider {
  readonly host = "github" as const;
  readonly hostname: string;

  constructor(
    private readonly gh: GhRunner = runGh,
    private readonly explicitHostname?: string
  ) {
    this.hostname = explicitHostname?.trim().toLowerCase() || HOSTNAME;
  }

  /** An explicit instance pins every CLI verb. A provider constructed
   * without a hostname preserves the CLI's ambient default. */
  private async runCli(rest: string[], extra?: GhRunOptions): Promise<string> {
    const targeted = this.target(rest, extra?.env);
    const hasEnv = Object.keys(targeted.env).length > 0;
    if (extra === undefined && !hasEnv) return await this.gh(targeted.args);
    return await this.gh(targeted.args, {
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
      hostEnvName: "GH_HOST",
      args: rest,
      ...(env === undefined ? {} : { env })
    });
  }

  async owners(): Promise<ForgeOwner[]> {
    const login = parseGhLogin(await this.runCli(["api", "user"]));
    let organizations: string[] = [];
    try {
      organizations = parseGhOrgLogins(
        await this.runCli(["api", "user/orgs", "--paginate"])
      );
    } catch {
      // A token without `read:org` can still fork into the personal account.
    }
    return ownersFrom("github", login, organizations);
  }

  async viewRepo(
    nameWithOwner: string,
    signal?: AbortSignal
  ): Promise<CloneRepository> {
    const args = ["api", `repos/${nameWithOwner}`];
    const stdout = await (signal === undefined
      ? this.runCli(args)
      : this.runCli(args, { signal }));
    const repository = parseGhRestRepo(stdout, this.hostname);
    if (repository === null) {
      throw new Error(`GitHub returned no repository for ${nameWithOwner}`);
    }
    return repository;
  }

  async searchRepos({
    query,
    owners,
    limit
  }: RepoSearch): Promise<CloneRepository[]> {
    const term = query.trim();
    // `gh search repos` rejects a call with neither a term nor a qualifier,
    // and rightly so — that is a request for all of GitHub.
    if (term === "" && owners.length === 0) return [];
    const args = ["search", "repos"];
    for (const owner of owners) args.push(`--owner=${owner}`);
    // `gh`'s default sort is best-match, which is what puts a typed name at
    // the top. With no term there is nothing to match on, so recency is the
    // only ordering that means anything — that is the `owner/` case, where the
    // user has named an account and wants to see what is in it.
    if (term === "") args.push("--sort", "updated");
    args.push("--limit", String(limit), "--json", SEARCH_JSON_FIELDS);
    // The term goes last, behind `--`. It is arbitrary user input, and `gh`
    // reads a leading dash as a flag: searching for `-ui` fails with "unknown
    // shorthand flag: 'u'", and a term of `--json` swallows the argument after
    // it. There is no shell involved — the runner spawns an argv array — so
    // this is about `gh`'s own parser, not injection.
    if (term !== "") args.push("--", term);
    return parseGhSearchRepos(await this.runCli(args), this.hostname);
  }

  async viewerForks(
    nameWithOwners: readonly string[],
    signal?: AbortSignal
  ): Promise<Map<string, ForgeRepoRef[]>> {
    const answers = new Map<string, ForgeRepoRef[]>();
    const asked = nameWithOwners.flatMap((nameWithOwner) => {
      const split = splitNameWithOwner(nameWithOwner);
      return split === null ? [] : [{ nameWithOwner, ...split }];
    });
    const batches: (typeof asked)[] = [];
    for (let start = 0; start < asked.length; start += VIEWER_FORKS_BATCH) {
      batches.push(asked.slice(start, start + VIEWER_FORKS_BATCH));
    }
    // A batch that fails leaves only its own slugs unanswered; the lookup
    // fails only when no batch answered at all.
    const failures: unknown[] = [];
    const parts = await mapLimit(batches, VIEWER_FORKS_CONCURRENCY, async (batch) => {
      const slugs = batch.map((slug) => slug.nameWithOwner);
      const { query, variables } = viewerForksQuery(batch);
      const args = ["api", "graphql", "-f", `query=${query}`];
      for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
      try {
        const stdout = await viewerForksSlot(() => this.runCli(args, {
          timeoutMs: 15_000,
          ...(signal === undefined ? {} : { signal })
        }));
        const parsed = parseViewerForks(stdout, slugs, this.hostname);
        if (parsed === null) throw new Error("GitHub returned no answer about your forks.");
        return parsed;
      } catch (cause) {
        // One unresolvable slug fails the whole command, but `gh` still
        // prints the answer for the rest. Keep those; rethrow anything that
        // carries no data (auth, network, a timeout).
        const partial = (cause as { stdout?: unknown }).stdout;
        const parsed = typeof partial === "string" ? parseViewerForks(partial, slugs, this.hostname) : null;
        if (parsed !== null) return parsed;
        failures.push(cause);
        return new Map<string, ForgeRepoRef[]>();
      }
    });
    if (batches.length > 0 && failures.length === batches.length) throw failures[0];
    for (const part of parts) for (const [key, value] of part) answers.set(key, value);
    return answers;
  }

  async fork(input: ForkInput): Promise<CloneRepository> {
    const args = ["repo", "fork", input.source, "--clone=false"];
    // `gh` forks into the authenticated user unless told otherwise, so --org
    // is passed only for an organization target.
    if (input.targetOwnerKind === "organization") {
      args.push("--org", input.targetOwner);
    }
    const sourceName = splitNameWithOwner(input.source)?.name;
    if (input.targetName !== sourceName) {
      args.push("--fork-name", input.targetName);
    }
    if (input.defaultBranchOnly) args.push("--default-branch-only");
    input.onPhase?.("creating");
    // gh prints a human line on both "created" and "already exists"; the fork
    // is read back either way, which makes the two outcomes identical here.
    // `gh repo fork` already waits for GitHub to finish preparing the copy.
    await this.runCli(args, {
      timeoutMs: 60_000,
      ...(input.signal === undefined ? {} : { signal: input.signal })
    });
    input.onPhase?.("awaiting_fork");
    return this.viewRepo(
      `${input.targetOwner}/${input.targetName}`,
      input.signal
    );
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
    const args = ["repo", "clone", nameWithOwner, destination];
    // gh otherwise fetches the fork parent without forwarding the history limit.
    if (options.gitOptions?.length) args.push("--no-upstream");
    args.push("--", "--progress", ...(options.gitOptions ?? []));
    await this.gh(
      args,
      {
        timeoutMs: 10 * 60_000,
        onStderr: options.onStderr,
        env: this.target(["repo", "clone"], options.env).env,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      }
    );
  }

  isAuthError(cause: unknown): boolean {
    return isGhAuthenticationError(cause);
  }

  isNotFoundError(cause: unknown): boolean {
    return isGhNotFoundError(cause);
  }

  errorMessage(cause: unknown): string {
    return ghErrorMessage(cause);
  }
}

