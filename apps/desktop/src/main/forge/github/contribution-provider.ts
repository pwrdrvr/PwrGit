import type {
  ContributionIdentity,
  ContributionRepo,
  ContributionRecord,
  ContributionEvent,
  ContributionBlockedOrganization
} from "@pwrgit/shared";
import { runGh, GhCliError } from "../../github/gh-cli";
import { forgeRetryDelayMs } from "../retry";
import { delay } from "../../util/timing";
import { logMain } from "../../logs";

type Page<T> = {
  nodes: T[];
  cursor: string | null;
  more: boolean;
  totalCount?: number;
  skipped?: number;
  oldestUpdatedAt?: string | null;
  blockedOrganizations?: ContributionBlockedOrganization[];
};
export interface ContributionProvider {
  verify(signal: AbortSignal): Promise<ContributionIdentity>;
  repositories(
    identity: ContributionIdentity,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<ContributionRepo>>;
  organizations(
    identity: ContributionIdentity,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<string>>;
  /**
   * Affiliated repositories pushed at or after `since`, newest push first.
   * `more` is false once a page reaches an older push: a merge always pushes
   * to its base branch, so nothing older can hold a newer merge.
   */
  pushedSince?(
    identity: ContributionIdentity,
    since: string,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<ContributionRepo>>;
  pulls(
    identity: ContributionIdentity,
    repo: ContributionRepo,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<ContributionRecord> & { oldestUpdatedAt: string | null }>;
  firstMergedPages?(
    identity: ContributionIdentity,
    repos: readonly ContributionRepo[],
    signal: AbortSignal
  ): Promise<Map<string, Page<ContributionRecord> & { oldestUpdatedAt: string | null }>>;
  authored(
    identity: ContributionIdentity,
    cursor: string | null,
    signal: AbortSignal,
    recentFirst?: boolean
  ): Promise<Page<ContributionRecord>>;
  timelines(
    identity: ContributionIdentity,
    records: ContributionRecord[],
    signal: AbortSignal
  ): Promise<
    {
      id: string;
      events: ContributionEvent[];
      cursor: string | null;
      more: boolean;
      filteredCount: number;
    }[]
  >;
  /**
   * Line counts for up to 100 saved pull requests. An id missing from the
   * result could not be read (deleted, or access lost) and stays unknown.
   */
  lines?(
    identity: ContributionIdentity,
    ids: readonly string[],
    signal: AbortSignal
  ): Promise<Map<string, ContributionLineCounts>>;
  /**
   * The viewer's direct commits since `since`: non-merge commits on each
   * non-fork repository's default branch that no merged pull request brought
   * in. `repoIds` lists every repository read in full, including those with
   * none; one GitHub would not read (SSO, lost access) is left out.
   */
  defaultBranchCommits?(
    identity: ContributionIdentity,
    since: string,
    until: string,
    signal: AbortSignal,
    /** Repositories finished out of those found to read. */
    onProgress?: (completed: number, total: number) => void
  ): Promise<{ commits: ContributionRecord[]; repoIds: string[] }>;
}
export type ContributionLineCounts = {
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  baseRef?: string;
  headRef?: string;
};
/** Which kind of failure, never what it said: the code and an HTTP status. */
function logFailureClass(cause: unknown) {
  const code = cause instanceof GhCliError ? cause.code : "unexpected";
  const status = cause instanceof Error ? /HTTP (\d{3})/i.exec(cause.message)?.[1] : undefined;
  logMain("warn", "contributions", `GitHub analytics request failed: ${code}${status ? ` (HTTP ${status})` : ""}`);
}

const VIEWER = "viewer { id login } rateLimit { remaining resetAt }";
const REPO_FIELDS =
  "id nameWithOwner visibility isArchived isFork owner { id login __typename }";
const LINE_FIELDS = "additions deletions changedFiles baseRefName headRefName isCrossRepository";
// Line counts are not read here: GitHub computes them from each diff, and a
// 100-PR page with them times out on busy repositories. `lines` fills them in
// afterwards, in node batches.
const PULL_FIELDS = `id number createdAt closedAt state mergedAt updatedAt
  mergedBy { ... on Node { id } login }
  author { ... on Node { id } login }`;
const TIMELINE_ITEMS_FIELDS = `filteredCount
  nodes { __typename ... on Node { id }
    ... on ClosedEvent { createdAt }
    ... on ReopenedEvent { createdAt }
    ... on MergedEvent { createdAt } }
  pageInfo { hasNextPage endCursor }`;
export const CONTRIBUTION_AUTHORED_QUERY = `query($cursor:String) {
  viewer { id login pullRequests(first:100, after:$cursor,
    states:[OPEN,CLOSED,MERGED],
    orderBy:{field:CREATED_AT,direction:DESC}) {
      totalCount
      nodes { ${PULL_FIELDS}
        timelineItems(first:10, itemTypes:[CLOSED_EVENT,REOPENED_EVENT,MERGED_EVENT]) {
          ${TIMELINE_ITEMS_FIELDS}
        }
        repository { ${REPO_FIELDS} } }
      pageInfo { hasNextPage endCursor }
  } } rateLimit { remaining resetAt }
}`;
// Both filters are explicit: ownerAffiliations otherwise defaults to OWNER.
export const CONTRIBUTION_REPOS_QUERY = `query($cursor:String) {
  viewer { id login repositories(first:100, after:$cursor,
    affiliations:[OWNER,ORGANIZATION_MEMBER,COLLABORATOR],
    ownerAffiliations:[OWNER,ORGANIZATION_MEMBER,COLLABORATOR],
    orderBy:{field:NAME,direction:ASC}) {
      totalCount nodes { ${REPO_FIELDS} pushedAt }
      pageInfo { hasNextPage endCursor }
  } } rateLimit { remaining resetAt }
}`;
export const CONTRIBUTION_PUSHED_REPOS_QUERY = CONTRIBUTION_REPOS_QUERY.replace(
  "orderBy:{field:NAME,direction:ASC}",
  "orderBy:{field:PUSHED_AT,direction:DESC}"
);
const MERGED_CONNECTION = `states:MERGED,orderBy:{field:UPDATED_AT,direction:DESC}) {
  nodes { ${PULL_FIELDS} }
  pageInfo { hasNextPage endCursor }
}`;
export const CONTRIBUTION_PULLS_QUERY = `query($id:ID!,$cursor:String) {
  ${VIEWER} node(id:$id) { ... on Repository { id pullRequests(first:100,after:$cursor,
    ${MERGED_CONNECTION} } }
}`;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("GitHub returned incomplete analytics metadata.");
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value)
    throw new Error("GitHub returned incomplete analytics metadata.");
  return value;
}
function timestamp(value: unknown): string {
  const text = string(value);
  if (!Number.isFinite(Date.parse(text)))
    throw new Error("GitHub returned an invalid analytics timestamp.");
  return text;
}
function actorId(value: unknown): string | null {
  if (value === null) return null;
  const actor = object(value);
  // Actor can be a bot or a deleted account; do not infer identity from author.
  return typeof actor.id === "string" ? actor.id : null;
}
function repository(value: unknown): ContributionRepo {
  const repo = object(value),
    owner = object(repo.owner);
  if (owner.__typename !== "Organization" && owner.__typename !== "User")
    throw new Error("GitHub returned an unknown repository namespace.");
  if (typeof repo.isArchived !== "boolean" || typeof repo.isFork !== "boolean")
    throw new Error("GitHub returned incomplete repository metadata.");
  const pushedAt =
    repo.pushedAt === undefined
      ? undefined
      : repo.pushedAt === null
        ? null
        : timestamp(repo.pushedAt);
  return {
    id: string(repo.id),
    path: string(repo.nameWithOwner),
    owner: string(owner.login),
    ownerId: string(owner.id),
    ownerKind: owner.__typename === "Organization" ? "organization" : "user",
    archived: repo.isArchived,
    fork: repo.isFork,
    visibility: string(repo.visibility),
    ...(pushedAt !== undefined ? { pushedAt } : {})
  };
}
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("GitHub did not report analytics page coverage.");
  return value;
}
const TIMELINE_EVENT_KINDS: Record<string, ContributionEvent["kind"]> = {
  ClosedEvent: "closed",
  ReopenedEvent: "reopened",
  MergedEvent: "merged"
};
function parseTimelineConnection(value: unknown) {
  const connection = object(value);
  const result = page(connection, (item) => {
    const event = object(item);
    const kind =
      typeof event.__typename === "string"
        ? TIMELINE_EVENT_KINDS[event.__typename]
        : undefined;
    const id = string(event.id);
    if (!kind)
      throw new Error(
        "GitHub returned an unexpected filtered lifecycle event."
      );
    return { id, kind, at: timestamp(event.createdAt) };
  });
  return {
    events: result.nodes,
    cursor: result.cursor,
    more: result.more,
    filteredCount: count(connection.filteredCount)
  };
}
const lineCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
/** Lenient: a missing or odd count is unknown, never 0, and never fails a page. */
function lineCounts(pull: Record<string, unknown>): ContributionLineCounts {
  const counts: ContributionLineCounts = {
    additions: lineCount(pull.additions),
    deletions: lineCount(pull.deletions),
    changedFiles: lineCount(pull.changedFiles)
  };
  // A fork's head branch is not a branch of this repository: a PR from a
  // fork's `main` is no promotion of `main`, so it keeps no refs.
  if (
    pull.isCrossRepository === false &&
    typeof pull.baseRefName === "string" &&
    typeof pull.headRefName === "string"
  ) {
    counts.baseRef = pull.baseRefName;
    counts.headRef = pull.headRefName;
  }
  return counts;
}
function pullRecord(
  value: unknown,
  repo: ContributionRepo,
  identity: ContributionIdentity
): ContributionRecord {
  const pull = object(value),
    updatedAt = timestamp(pull.updatedAt),
    createdAt = timestamp(pull.createdAt);
  if (
    typeof pull.number !== "number" ||
    !Number.isSafeInteger(pull.number) ||
    pull.number < 1
  )
    throw new Error("GitHub returned an invalid pull request number.");
  if (
    pull.state !== "OPEN" &&
    pull.state !== "CLOSED" &&
    pull.state !== "MERGED"
  )
    throw new Error("GitHub returned an unknown PR state.");
  const author = actorId(pull.author);
  const record: ContributionRecord = {
    id: string(pull.id),
    repo,
    number: pull.number,
    mergedAt: pull.mergedAt === null ? null : timestamp(pull.mergedAt),
    mergedBy: actorId(pull.mergedBy),
    author,
    ...("additions" in pull ? lineCounts(pull) : {})
  };
  if (author === identity.id) {
    const lifecycle: NonNullable<ContributionRecord["lifecycle"]> = {
      createdAt,
      updatedAt,
      closedAt: pull.closedAt === null ? null : timestamp(pull.closedAt),
      state: pull.state,
      events: [],
      complete: false,
      cursor: null
    };
    if (pull.timelineItems !== undefined) {
      const timeline = parseTimelineConnection(pull.timelineItems);
      const unique = new Set<string>();
      for (const event of timeline.events) {
        if (unique.has(event.id)) break;
        unique.add(event.id);
      }
      const consistent =
        unique.size === timeline.events.length &&
        timeline.events.length <= timeline.filteredCount &&
        (!timeline.more
          ? timeline.events.length === timeline.filteredCount
          : timeline.cursor !== null);
      if (consistent) {
        lifecycle.events = timeline.events;
        lifecycle.cursor = timeline.more ? timeline.cursor : null;
        lifecycle.expected = timeline.filteredCount;
      }
    }
    record.lifecycle = lifecycle;
  }
  return record;
}
function page<T>(
  value: unknown,
  parse: (value: unknown) => T,
  skipped: number[] = []
): Page<T> {
  const connection = object(value),
    info = object(connection.pageInfo);
  if (!Array.isArray(connection.nodes) || typeof info.hasNextPage !== "boolean")
    throw new Error("GitHub returned an incomplete analytics page.");
  const cursor = info.endCursor === null ? null : string(info.endCursor);
  if (info.hasNextPage && (!cursor || !connection.nodes.length))
    throw new Error("GitHub returned a stalled analytics page.");
  return {
    nodes: connection.nodes.flatMap((node, index) =>
      skipped.includes(index) ? [] : [parse(node)]
    ),
    cursor,
    more: info.hasNextPage
  };
}
export class ContributionRateLimitError extends Error {
  constructor(readonly retryAt: string) {
    super("GitHub rate budget is low. Resume after the displayed reset time.");
  }
}
export class ContributionSsoError extends Error {
  constructor(readonly organizations: ContributionBlockedOrganization[] = []) {
    super(
      "GitHub requires SAML SSO authorization for an organization in this collection. Sign in through the organization's SSO and reauthorize GitHub CLI, then resume collection."
    );
  }
}
export class ContributionNodeMissingError extends Error {
  constructor(message: string) {
    super(message);
  }
}
function isSsoRefusal(error: Record<string, unknown>): boolean {
  return (
    error.type === "FORBIDDEN" &&
    ((typeof error.extensions === "object" &&
      error.extensions !== null &&
      (error.extensions as Record<string, unknown>).saml_failure === true) ||
      (typeof error.message === "string" &&
        /\bSAML\b|\bSSO\b|single.sign.on/i.test(error.message)))
  );
}
function isNotFound(error: Record<string, unknown>): boolean {
  return error.type === "NOT_FOUND";
}
type QueryResult = {
  data: Record<string, unknown>;
  skipped: number[];
  blockedOrganizations: ContributionBlockedOrganization[];
};
/** Classify structured failures without exposing GitHub's private error messages. */
function graphqlFailure(response: Record<string, unknown>): Error | null {
  if (response.errors === undefined) return null;
  const errors: Record<string, unknown>[] = Array.isArray(response.errors)
    ? response.errors.filter(
        (error): error is Record<string, unknown> =>
          error !== null && typeof error === "object" && !Array.isArray(error)
      )
    : [];
  const allStructured =
    errors.length > 0 &&
    Array.isArray(response.errors) &&
    errors.length === response.errors.length;
  if (allStructured && errors.every(isSsoRefusal))
    return new ContributionSsoError();
  if (
    allStructured &&
    errors.every((error) => isNotFound(error) || isSsoRefusal(error))
  )
    return new ContributionNodeMissingError(
      "GitHub node could not be resolved."
    );
  if (errors.some((error) => error.type === "FORBIDDEN"))
    return new Error(
      "GitHub denied access to analytics metadata. Check organization access policies and repository permissions for GitHub CLI, then resume collection."
    );
  return new Error(
    "GitHub refused analytics metadata; partial data was retained. Check access and rate limits."
  );
}
/** Same audited CLI/auth/host transport as other GitHub reads; never extracts a token. */
export class GitHubContributionProvider implements ContributionProvider {
  private ssoOrganizations = new Map<
    string,
    ContributionBlockedOrganization[]
  >();
  private async identifySsoOrganizations(
    identity: ContributionIdentity,
    signal: AbortSignal
  ): Promise<ContributionBlockedOrganization[]> {
    const cached = this.ssoOrganizations.get(identity.id);
    if (cached) return cached;
    const organizations: ContributionBlockedOrganization[] = [];
    try {
      const headers = await this.run(
        [
          "api",
          "--hostname",
          this.host,
          "--include",
          "user/repos?per_page=1",
          "--jq",
          "empty"
        ],
        { signal, timeoutMs: 45_000 }
      );
      const match =
        /^x-github-sso:\s*partial-results;\s*organizations=([\d, ]+)\s*$/im.exec(
          headers
        );
      const ids = [
        ...new Set(match?.[1].split(",").map((id) => Number(id.trim())) ?? [])
      ]
        .filter((id) => Number.isSafeInteger(id) && id > 0)
        .slice(0, 100);
      for (const id of ids) {
        let login: string | null = null;
        try {
          // Public directory lookup avoids requiring SSO/admin:org for the
          // identity itself. Never substitute the next org if this ID is gone.
          const raw = await this.run(
            [
              "api",
              "--hostname",
              this.host,
              `organizations?since=${id - 1}&per_page=1`,
              "--jq",
              "map({id,login})"
            ],
            { signal, timeoutMs: 45_000 }
          );
          const result: unknown = JSON.parse(raw);
          if (Array.isArray(result) && result.length === 1) {
            const org = object(result[0]);
            if (
              org.id === id &&
              typeof org.login === "string" &&
              /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(org.login)
            )
              login = org.login;
          }
        } catch {
          signal.throwIfAborted();
        }
        organizations.push({ id: String(id), login });
      }
    } catch {
      signal.throwIfAborted();
    }
    if (!organizations.length) organizations.push({ id: null, login: null });
    this.ssoOrganizations.set(identity.id, organizations);
    return organizations;
  }
  constructor(
    readonly host: string,
    private readonly run: typeof runGh = runGh
  ) {}
  private async query(
    query: string,
    variables: Record<string, string | null>,
    signal: AbortSignal,
    identity?: ContributionIdentity,
    recoverConnection?: "pullRequests",
    /** Return nodes GitHub could resolve; unresolved and SSO-blocked ones come back null. */
    tolerateMissing = false
  ): Promise<QueryResult> {
    const args = [
      "api",
      "graphql",
      "--hostname",
      this.host,
      "-f",
      `query=${query}`
    ];
    for (const [key, value] of Object.entries(variables))
      if (value !== null) args.push("-f", `${key}=${value}`);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let raw: string;
      try {
        raw = await this.run(args, { signal, timeoutMs: 45_000 });
      } catch (cause) {
        if (signal.aborted) throw new Error("Collection canceled.");
        const transient =
          cause instanceof GhCliError &&
          (cause.code === "timed_out" || /HTTP 5\d\d/i.test(cause.message));
        const wait =
          transient && attempt < 2
            ? forgeRetryDelayMs({
                kind: "github",
                status: undefined,
                header: () => null,
                attempt: attempt + 1
              })
            : null;
        if (wait !== null) {
          await delay(wait, { signal });
          continue;
        }
        // gh exits nonzero on GraphQL errors even for an HTTP 200. Only
        // structured GraphQL failures may reach the shared response parser.
        if (cause instanceof GhCliError && cause.code === "command_failed") {
          try {
            const response = object(JSON.parse(cause.stdout));
            if (response.errors !== undefined) {
              raw = cause.stdout;
            } else throw new Error();
          } catch {
            logFailureClass(cause);
            throw new Error(
              "GitHub analytics read failed. Check CLI sign-in, SSO authorization, repository access and rate limits, then resume."
            );
          }
        } else {
          // Do not log private API payloads or stderr. Auth/SSO/access/rate failure is never zero.
          logFailureClass(cause);
          throw new Error(
            "GitHub analytics read failed. Check CLI sign-in, SSO authorization, repository access and rate limits, then resume."
          );
        }
      }
      let response: Record<string, unknown>;
      try {
        response = object(JSON.parse(raw));
      } catch {
        throw new Error("GitHub returned invalid analytics metadata.");
      }
      const failure = graphqlFailure(response);
      const tolerated =
        tolerateMissing &&
        (failure instanceof ContributionNodeMissingError ||
          failure instanceof ContributionSsoError);
      if (failure && !tolerated && !(failure instanceof ContributionSsoError)) throw failure;
      let data: Record<string, unknown>, viewer: Record<string, unknown>;
      let id: string, login: string;
      try {
        data = object(response.data);
        viewer = object(data.viewer);
        id = string(viewer.id);
        login = string(viewer.login);
      } catch (cause) {
        // Without the identity envelope an SSO page is not recoverable.
        throw failure ?? cause;
      }
      if (
        identity &&
        (id !== identity.id ||
          login.toLowerCase() !== identity.login.toLowerCase())
      )
        throw new Error(
          "The active GitHub account changed. Reconnect analytics before continuing."
        );
      const rate = object(data.rateLimit);
      if (typeof rate.remaining !== "number")
        throw new Error("GitHub did not report its analytics rate budget.");
      if (rate.remaining < 200)
        throw new ContributionRateLimitError(timestamp(rate.resetAt));
      let skipped: number[] = [];
      let blockedOrganizations: ContributionBlockedOrganization[] = [];
      if (failure instanceof ContributionSsoError && !tolerated) {
        blockedOrganizations = identity
          ? await this.identifySsoOrganizations(identity, signal)
          : [];
        if (!recoverConnection || !identity)
          throw new ContributionSsoError(blockedOrganizations);
        const refusal = new ContributionSsoError(blockedOrganizations);
        const connection = viewer[recoverConnection];
        if (
          !connection ||
          typeof connection !== "object" ||
          Array.isArray(connection)
        )
          throw refusal;
        const nodes = (connection as Record<string, unknown>).nodes;
        const errors = response.errors as Record<string, unknown>[];
        const indices = errors.map((error) => {
          const path = error.path;
          if (
            !Array.isArray(path) ||
            path[0] !== "viewer" ||
            path[1] !== recoverConnection ||
            path[2] !== "nodes" ||
            !Number.isSafeInteger(path[3]) ||
            path[3] < 0 ||
            !Array.isArray(nodes) ||
            path[3] >= nodes.length
          )
            throw refusal;
          return path[3] as number;
        });
        skipped = [...new Set(indices)];
      }
      return { data, skipped, blockedOrganizations };
    }
  }
  async verify(signal: AbortSignal): Promise<ContributionIdentity> {
    const { data } = await this.query(`query { ${VIEWER} }`, {}, signal),
      viewer = object(data.viewer);
    return {
      id: string(viewer.id),
      login: string(viewer.login),
      host: this.host
    };
  }
  async repositories(
    identity: ContributionIdentity,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<ContributionRepo>> {
    const { data } = await this.query(
      CONTRIBUTION_REPOS_QUERY,
      { cursor },
      signal,
      identity
    );
    const connection = object(object(data.viewer).repositories);
    if (
      typeof connection.totalCount !== "number" ||
      !Number.isSafeInteger(connection.totalCount) ||
      connection.totalCount < 0
    )
      throw new Error("GitHub did not report repository inventory coverage.");
    return {
      ...page(connection, repository),
      totalCount: connection.totalCount
    };
  }
  async pushedSince(
    identity: ContributionIdentity,
    since: string,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<ContributionRepo>> {
    const { data } = await this.query(
      CONTRIBUTION_PUSHED_REPOS_QUERY,
      { cursor },
      signal,
      identity
    );
    const connection = object(object(data.viewer).repositories);
    const floor = Date.parse(since);
    let older = false;
    const result = page(connection, (value) => {
      const pushedAt = object(value).pushedAt;
      // A repository never pushed to has no merges to find.
      const recent =
        typeof pushedAt === "string" && Date.parse(pushedAt) >= floor;
      if (!recent) older = true;
      return recent ? repository(value) : null;
    });
    return {
      ...result,
      nodes: result.nodes.filter((repo): repo is ContributionRepo => repo !== null),
      more: result.more && !older
    };
  }
  async organizations(
    identity: ContributionIdentity,
    cursor: string | null,
    signal: AbortSignal
  ): Promise<Page<string>> {
    const { data } = await this.query(
      `query($cursor:String) {
        viewer { id login organizations(first:100, after:$cursor) {
          nodes { login }
          pageInfo { hasNextPage endCursor }
        } } rateLimit { remaining resetAt }
      }`,
      { cursor },
      signal,
      identity
    );
    return page(object(data.viewer).organizations, (value) =>
      string(object(value).login)
    );
  }
  async pulls(
    identity: ContributionIdentity,
    repo: ContributionRepo,
    cursor: string | null,
    signal: AbortSignal
  ) {
    const { data } = await this.query(
      CONTRIBUTION_PULLS_QUERY,
      { id: repo.id, cursor },
      signal,
      identity
    );
    return this.mergedPage(data.node, repo, identity);
  }
  async firstMergedPages(
    identity: ContributionIdentity,
    repos: readonly ContributionRepo[],
    signal: AbortSignal
  ) {
    const variables = Object.fromEntries(repos.map((repo, index) => [`id${index}`, repo.id]));
    const definitions = Object.keys(variables).map(id => `$${id}:ID!`).join(",");
    const fields = repos.map((_, index) => `r${index}: node(id:$id${index}) {
      ... on Repository { id pullRequests(first:100,${MERGED_CONNECTION} }
    }`).join("\n");
    const { data } = await this.query(`query(${definitions}) { ${VIEWER} ${fields} }`, variables, signal, identity);
    return new Map(repos.map((repo, index) => [repo.id, this.mergedPage(data[`r${index}`], repo, identity)]));
  }
  private mergedPage(value: unknown, repo: ContributionRepo, identity: ContributionIdentity) {
    if (value === null)
      throw new ContributionNodeMissingError("GitHub repository identity changed or access was lost.");
    const node = object(value);
    if (node.id !== repo.id)
      throw new ContributionNodeMissingError("GitHub repository identity changed or access was lost.");
    const updates: string[] = [];
    const result = page(node.pullRequests, (value) => {
      const pull = object(value);
      updates.push(timestamp(pull.updatedAt));
      return pullRecord(pull, repo, identity);
    });
    return {
      ...result,
      oldestUpdatedAt: updates.length
        ? updates.reduce((a, b) => (Date.parse(a) < Date.parse(b) ? a : b))
        : null
    };
  }
  async authored(
    identity: ContributionIdentity,
    cursor: string | null,
    signal: AbortSignal,
    recentFirst = false
  ): Promise<Page<ContributionRecord>> {
    const { data, skipped, blockedOrganizations } = await this.query(
      recentFirst ? CONTRIBUTION_AUTHORED_QUERY.replace("CREATED_AT", "UPDATED_AT") : CONTRIBUTION_AUTHORED_QUERY,
      { cursor },
      signal,
      identity,
      "pullRequests"
    );
    const connection = object(object(data.viewer).pullRequests);
    let oldestUpdatedAt: string | null = null;
    const result = page(
      connection,
      (value) => {
        const pull = object(value),
          record = pullRecord(pull, repository(pull.repository), identity);
        const updatedAt = record.lifecycle?.updatedAt;
        if (updatedAt && (oldestUpdatedAt === null || Date.parse(updatedAt) < Date.parse(oldestUpdatedAt)))
          oldestUpdatedAt = updatedAt;
        if (record.author !== identity.id)
          throw new Error(
            "GitHub's authored inventory returned a PR by another actor. Author coverage is unverified."
          );
        return record;
      },
      skipped
    );
    return {
      ...result,
      totalCount: count(connection.totalCount),
      ...(recentFirst ? { oldestUpdatedAt } : {}),
      ...(skipped.length
        ? { skipped: skipped.length, blockedOrganizations }
        : {})
    };
  }
  async timelines(
    identity: ContributionIdentity,
    records: ContributionRecord[],
    signal: AbortSignal
  ) {
    if (records.length > 25)
      throw new Error("Lifecycle request exceeds its 25-PR batch limit.");
    // filteredCount is scoped to the cursor range. Pin the first page count;
    // totalCount is not a count of either filtered or all timeline nodes.
    const fields = records
      .map((record, index) => {
        const id = JSON.stringify(record.id);
        const after = JSON.stringify(record.lifecycle?.cursor ?? null);
        return `p${index}:node(id:${id}) { ... on PullRequest { id
          timelineItems(first:100, after:${after},
            itemTypes:[CLOSED_EVENT,REOPENED_EVENT,MERGED_EVENT]) {
              ${TIMELINE_ITEMS_FIELDS}
        } } }`;
      })
      .join("\n");
    const { data } = await this.query(
      `query { ${VIEWER} ${fields} }`,
      {},
      signal,
      identity
    );
    return records.map((record, index) => {
      const rawNode = data[`p${index}`];
      if (rawNode === null)
        throw new ContributionNodeMissingError("PR lifecycle identity could not be resolved.");
      const node = object(rawNode);
      if (node.id !== record.id)
        throw new ContributionNodeMissingError("PR lifecycle identity could not be resolved.");
      return {
        id: record.id,
        ...parseTimelineConnection(node.timelineItems)
      };
    });
  }
  async lines(
    identity: ContributionIdentity,
    ids: readonly string[],
    signal: AbortSignal
  ): Promise<Map<string, ContributionLineCounts>> {
    if (ids.length > 100) throw new Error("Line count request exceeds its 100-PR batch limit.");
    const { data } = await this.query(
      `query { ${VIEWER} nodes(ids:${JSON.stringify(ids)}) {
        ... on PullRequest { id ${LINE_FIELDS} } } }`,
      {},
      signal,
      identity,
      undefined,
      true
    );
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const result = new Map<string, ContributionLineCounts>();
    for (const value of nodes) {
      if (!value || typeof value !== "object") continue;
      const pull = value as Record<string, unknown>;
      if (typeof pull.id === "string" && ids.includes(pull.id))
        result.set(pull.id, lineCounts(pull));
    }
    return result;
  }
  async defaultBranchCommits(
    identity: ContributionIdentity,
    since: string,
    until: string,
    signal: AbortSignal,
    onProgress?: (completed: number, total: number) => void
  ): Promise<{ commits: ContributionRecord[]; repoIds: string[] }> {
    // contributionsCollection names repositories where the viewer has
    // default-branch commits, including ones they are not affiliated with;
    // it spans at most a year per request.
    const repos = new Map<string, ContributionRepo>();
    for (let to = Date.parse(until); to > Date.parse(since); to -= 364 * 86_400_000) {
      const from = Math.max(Date.parse(since), to - 364 * 86_400_000);
      const { data } = await this.query(
        `query($from:DateTime!,$to:DateTime!) { viewer { id login
          contributionsCollection(from:$from, to:$to) {
            commitContributionsByRepository(maxRepositories:100) {
              repository { ${REPO_FIELDS} } } } }
          rateLimit { remaining resetAt } }`,
        { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
        signal,
        identity
      );
      const entries = object(object(object(data.viewer).contributionsCollection))
        .commitContributionsByRepository;
      if (!Array.isArray(entries)) throw new Error("GitHub returned an incomplete commit summary.");
      for (const entry of entries) {
        const repo = repository(object(entry).repository);
        if (!repo.fork) repos.set(repo.id, repo);
      }
    }
    // The summary lags and can miss a new repository entirely, so also read
    // every affiliated repository pushed since the scan start.
    for (let cursor: string | null = null, more = true; more; ) {
      const result = await this.pushedSince(identity, since, cursor, signal);
      for (const repo of result.nodes) if (!repo.fork) repos.set(repo.id, repo);
      cursor = result.cursor;
      more = result.more;
    }
    const author = `author:{id:${JSON.stringify(identity.id)}}`;
    const rangeOf = (from: string, to: string) =>
      `since:${JSON.stringify(from)}, until:${JSON.stringify(to)}`;
    const branchHistory = (alias: string, repoId: string, fields: string) =>
      `${alias}: node(id:${JSON.stringify(repoId)}) { ... on Repository {
        defaultBranchRef { name target { ... on Commit { ${fields} } } } } }`;
    // null when GitHub would not read the repository (SSO, lost access: the
    // node resolves null); an empty repository has no default branch and no
    // commits.
    const historyOf = (node: unknown): Record<string, unknown> | null => {
      if (node === null || node === undefined) return null;
      const branch = object(node).defaultBranchRef;
      if (branch === null) return { totalCount: 0 };
      const history = object(object(branch).target).history;
      return history && typeof history === "object" ? object(history) : null;
    };
    // A cheap count first: most affiliated repositories have no commits by the
    // viewer in the range, and the detailed page below costs ~1.5s each.
    const all = [...repos.values()];
    // Busy repositories split into time slices of about 200 commits, so their
    // pages run side by side instead of one cursor after another.
    const slices: { repo: ContributionRepo; since: string; until: string }[] = [];
    const start = Date.parse(since),
      end = Date.parse(until);
    let finished = 0;
    const pending = new Map<string, number>();
    const unread = new Set<string>();
    const report = () => onProgress?.(finished, all.length);
    report();
    for (let offset = 0; offset < all.length; offset += 25) {
      const batch = all.slice(offset, offset + 25);
      const { data } = await this.query(
        `query { ${VIEWER} ${batch
          .map((repo, index) =>
            branchHistory(
              `r${index}`,
              repo.id,
              `history(${rangeOf(since, until)}, ${author}) { totalCount }`
            )
          )
          .join("\n")} }`,
        {},
        signal,
        identity,
        undefined,
        true
      );
      batch.forEach((repo, index) => {
        const total = historyOf(data[`r${index}`])?.totalCount;
        // A repository GitHub would not read is not one with no commits:
        // leave it out of `repoIds`, so its saved commits stay.
        if (typeof total !== "number") {
          unread.add(repo.id);
          finished++;
          return;
        }
        if (total <= 0) {
          finished++;
          return;
        }
        const parts = Math.min(12, Math.ceil(total / 200));
        pending.set(repo.id, parts);
        for (let part = 0; part < parts; part++)
          slices.push({
            repo,
            // GitHub's since/until are both inclusive; a commit on a seam is
            // read twice and kept once below.
            since: new Date(start + ((end - start) * part) / parts).toISOString(),
            until: new Date(start + ((end - start) * (part + 1)) / parts).toISOString()
          });
      });
      report();
    }
    // Each repository pages on its own so one busy repository does not hold
    // the rest; a few run at once.
    const commits = new Map<string, ContributionRecord>();
    const scan = async ({ repo, since, until }: (typeof slices)[number]) => {
      for (let cursor: string | null = null, more = true; more; ) {
        const { data } = await this.query(
          `query { ${VIEWER} ${branchHistory(
            "r",
            repo.id,
            `history(first:100, after:${JSON.stringify(cursor)}, ${rangeOf(since, until)}, ${author}) {
              nodes { oid committedDate additions deletions changedFilesIfAvailable
                parents { totalCount }
                associatedPullRequests(first:2) { nodes { mergedAt } } }
              pageInfo { hasNextPage endCursor } }`
          )} }`,
          {},
          signal,
          identity,
          undefined,
          true
        );
        const history = historyOf(data.r);
        if (!history || !Array.isArray(history.nodes)) {
          unread.add(repo.id);
          return;
        }
        const result = page(history, (value) => object(value));
        // The branch a promotion of it (main → production) re-lands.
        const branch = object(object(data.r).defaultBranchRef).name;
        for (const commit of result.nodes) {
          // Merge commits and commits a merged PR brought in are already
          // counted by that PR.
          if (count(object(commit.parents).totalCount) > 1) continue;
          const associated = object(commit.associatedPullRequests).nodes;
          if (
            Array.isArray(associated) &&
            associated.some((pull) => typeof object(pull).mergedAt === "string")
          )
            continue;
          const oid = string(commit.oid);
          commits.set(`${repo.id}\n${oid}`, {
            id: oid,
            kind: "commit",
            repo,
            number: 0,
            mergedAt: timestamp(commit.committedDate),
            mergedBy: identity.id,
            author: identity.id,
            ...(typeof branch === "string" && branch ? { baseRef: branch } : {}),
            additions: lineCount(commit.additions),
            deletions: lineCount(commit.deletions),
            changedFiles: lineCount(commit.changedFilesIfAvailable)
          });
        }
        cursor = result.cursor;
        more = result.more;
      }
    };
    const queue = [...slices];
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (let slice = queue.shift(); slice; slice = queue.shift()) {
          await scan(slice);
          const left = (pending.get(slice.repo.id) ?? 1) - 1;
          pending.set(slice.repo.id, left);
          if (!left) {
            finished++;
            report();
          }
        }
      })
    );
    // Only repositories read in full replace what was saved for them; the
    // commits a partly read one did return are still upserted.
    return {
      commits: [...commits.values()],
      repoIds: [...repos.keys()].filter((id) => !unread.has(id))
    };
  }
}
