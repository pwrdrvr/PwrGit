import { describe, expect, it, vi } from "vitest";
import {
  GitHubRepoProvider,
  parseGhLogin,
  parseGhOrgLogins,
  parseGhRestRepo,
  parseGhSearchRepos,
  parseViewerForks,
  SEARCH_JSON_FIELDS,
  VIEWER_FORKS_BATCH,
  VIEWER_FORKS_CONCURRENCY,
  viewerForksQuery
} from "./repo-provider";

describe("parseGhSearchRepos", () => {
  it("reads one `gh search repos --json` row", () => {
    expect(
      parseGhSearchRepos(
        JSON.stringify([
          {
            name: "react",
            fullName: "huntharo/react",
            description: "UI library",
            visibility: "public",
            isPrivate: false,
            url: "https://github.com/huntharo/react",
            updatedAt: "2026-08-01T12:00:00Z"
          }
        ])
      )
    ).toEqual([
      {
        name: "react",
        owner: "huntharo",
        nameWithOwner: "huntharo/react",
        description: "UI library",
        visibility: "public",
        host: "github",
        hostname: "github.com",
        // Search returns no clone URLs; both are derived from the slug.
        sshUrl: "git@github.com:huntharo/react.git",
        httpsUrl: "https://github.com/huntharo/react",
        updatedAt: "2026-08-01T12:00:00Z",
        localPaths: []
      }
    ]);
  });

  it("reads GitHub Enterprise's internal tier", () => {
    expect(
      parseGhSearchRepos(
        JSON.stringify([{ fullName: "acme/api", visibility: "internal" }])
      )[0]?.visibility
    ).toBe("internal");
  });

  it("falls back to isPrivate, and reports neither as unknown", () => {
    expect(
      parseGhSearchRepos(
        JSON.stringify([{ fullName: "acme/api", isPrivate: true }])
      )[0]?.visibility
    ).toBe("private");
    expect(
      parseGhSearchRepos(JSON.stringify([{ fullName: "acme/api" }]))[0]
        ?.visibility
    ).toBe("unknown");
  });

  it("carries no fork lineage — search does not report a parent", () => {
    // Absent, not guessed. `viewRepo` fills it in once a row is picked.
    expect(
      parseGhSearchRepos(
        JSON.stringify([{ fullName: "acme/api", visibility: "public" }])
      )[0]?.parent
    ).toBeUndefined();
  });

  it("says whether a row is a fork, and leaves an unreported answer absent", () => {
    // The Clone dialog draws the upstream row at the pick from this; a
    // missing field is "not asked", which must not read as "not a fork".
    const [fork, source, unasked] = parseGhSearchRepos(
      JSON.stringify([
        { fullName: "riverbend/sparkline", isFork: true },
        { fullName: "octo-labs/sparkline", isFork: false },
        { fullName: "acme/api" }
      ])
    );
    expect(fork?.isFork).toBe(true);
    expect(source?.isFork).toBe(false);
    expect(unasked).not.toHaveProperty("isFork");
    expect(SEARCH_JSON_FIELDS.split(",")).toContain("isFork");
  });

  it("drops rows with no fullName, and survives bad JSON shapes", () => {
    // `nameWithOwner` is `gh repo list`'s key, not search's — a parser that
    // accepted both would quietly return nothing if the field were renamed.
    expect(
      parseGhSearchRepos(JSON.stringify([{ nameWithOwner: "acme/api" }]))
    ).toEqual([]);
    expect(parseGhSearchRepos("null")).toEqual([]);
  });
});

describe("parseGhRestRepo", () => {
  const REST = {
    full_name: "huntharo/react",
    name: "react",
    description: "UI library",
    visibility: "public",
    private: false,
    fork: true,
    parent: {
      full_name: "gaearon/react",
      html_url: "https://github.com/gaearon/react"
    },
    source: {
      full_name: "facebook/react",
      html_url: "https://github.com/facebook/react"
    },
    ssh_url: "git@github.com:huntharo/react.git",
    html_url: "https://github.com/huntharo/react",
    updated_at: "2026-08-04T12:00:00Z"
  };

  it("reads both the parent and the fork-network root", () => {
    const parsed = parseGhRestRepo(JSON.stringify(REST));
    expect(parsed?.parent?.nameWithOwner).toBe("gaearon/react");
    expect(parsed?.root?.nameWithOwner).toBe("facebook/react");
  });

  it("omits root when it merely repeats the parent", () => {
    const parsed = parseGhRestRepo(
      JSON.stringify({
        ...REST,
        parent: { full_name: "facebook/react" },
        source: { full_name: "facebook/react" }
      })
    );
    expect(parsed?.root).toBeUndefined();
  });

  it("falls back to `private` on an API that omits visibility", () => {
    const parsed = parseGhRestRepo(
      JSON.stringify({ full_name: "acme/api", private: true })
    );
    expect(parsed?.visibility).toBe("private");
    expect(
      parseGhRestRepo(JSON.stringify({ full_name: "acme/api", private: false }))
        ?.visibility
    ).toBe("public");
    // Neither field present is genuinely unknown, not public.
    expect(
      parseGhRestRepo(JSON.stringify({ full_name: "acme/api" }))?.visibility
    ).toBe("unknown");
  });
});

describe("push access", () => {
  it("reads `permissions.push` when REST reported it", () => {
    expect(
      parseGhRestRepo(
        JSON.stringify({
          full_name: "desktop/dugite",
          permissions: { admin: false, push: false, pull: true }
        })
      )?.viewerCanPush
    ).toBe(false);
    expect(
      parseGhRestRepo(
        JSON.stringify({
          full_name: "pwrdrvr/PwrGit",
          permissions: { admin: true, push: true, pull: true }
        })
      )?.viewerCanPush
    ).toBe(true);
  });

  it("stays silent when nobody was asked", () => {
    // `permissions` is absent on an unauthenticated read. Defaulting it to
    // false would offer to fork every repository read without a token.
    expect(
      parseGhRestRepo(JSON.stringify({ full_name: "desktop/dugite" }))
        ?.viewerCanPush
    ).toBeUndefined();
    expect(
      parseGhRestRepo(
        JSON.stringify({ full_name: "desktop/dugite", permissions: {} })
      )?.viewerCanPush
    ).toBeUndefined();
  });

  it("says nothing from a search row, which carries no permissions", () => {
    const rows = parseGhSearchRepos(
      JSON.stringify([{ fullName: "desktop/dugite", visibility: "public" }])
    );
    expect(rows[0]?.viewerCanPush).toBeUndefined();
  });
});

describe("account parsing", () => {
  it("reads the login and the org list", () => {
    expect(parseGhLogin('{"login":"huntharo"}')).toBe("huntharo");
    expect(parseGhLogin("{}")).toBeNull();
    expect(
      parseGhOrgLogins(JSON.stringify([{ login: "pwr" }, { id: 2 }]))
    ).toEqual(["pwr"]);
  });
});

describe("GitHubRepoProvider", () => {
  const baseGh = (overrides: Record<string, string> = {}) =>
    vi.fn(async (args: string[]) => {
      const key = args.join(" ");
      if (key in overrides) return overrides[key]!;
      if (args[0] === "--version") return "gh version 2.92.0";
      if (key === "api user") return '{"login":"huntharo"}';
      if (key === "api user/orgs --paginate") return '[{"login":"pwr-family"}]';
      if (args[1]?.startsWith("repos/")) {
        return JSON.stringify({
          full_name: args[1].slice("repos/".length),
          visibility: "public"
        });
      }
      return "[]";
    });

  it("lists the personal account first, then organizations", async () => {
    // Availability is ForgeStatusService's job; a repo provider only answers
    // "which accounts can this user fork into".
    expect(await new GitHubRepoProvider(baseGh()).owners()).toEqual([
      { login: "huntharo", kind: "user", host: "github" },
      { login: "pwr-family", kind: "organization", host: "github" }
    ]);
  });

  it("still reports the personal target without read:org", async () => {
    const gh = vi.fn(async (args: string[]) => {
      if (args[0] === "--version") return "gh version 2.92.0";
      if (args.join(" ") === "api user") return '{"login":"huntharo"}';
      throw new Error("403 Forbidden: missing read:org");
    });
    expect(await new GitHubRepoProvider(gh).owners()).toEqual([
      { login: "huntharo", kind: "user", host: "github" }
    ]);
  });

  it("searches every scoped owner in ONE call, not one call per owner", async () => {
    // The whole point of replacing the per-owner listing: a profile with
    // sixteen owners cost sixteen round trips before the dialog could paint.
    const gh = baseGh();
    await new GitHubRepoProvider(gh).searchRepos({
      query: "micro",
      owners: ["pwrdrvr", "huntharo"],
      limit: 40
    });
    expect(gh).toHaveBeenCalledTimes(1);
    expect(gh).toHaveBeenCalledWith([
      "search",
      "repos",
      "--owner=pwrdrvr",
      "--owner=huntharo",
      "--limit",
      "40",
      "--json",
      SEARCH_JSON_FIELDS,
      "--",
      "micro"
    ]);
    for (const field of ["fullName", "visibility"]) {
      expect(SEARCH_JSON_FIELDS).toContain(field);
    }
  });

  it("sorts by recency when an owner is named with no term to rank on", async () => {
    const gh = baseGh();
    await new GitHubRepoProvider(gh).searchRepos({
      query: "  ",
      owners: ["pwrdrvr"],
      limit: 40
    });
    expect(gh.mock.calls[0]?.[0]).toEqual([
      "search",
      "repos",
      "--owner=pwrdrvr",
      "--sort",
      "updated",
      "--limit",
      "40",
      "--json",
      SEARCH_JSON_FIELDS
    ]);
  });

  it("passes the term behind `--` so a leading dash is not read as a flag", async () => {
    // Verified against the real CLI: `gh search repos "-ui"` exits with
    // "unknown shorthand flag: 'u' in -ui", and a term of `--json` swallows
    // the argument after it. The box accepts arbitrary text, so the term can
    // never sit where `gh` is still parsing flags.
    const gh = baseGh();
    await new GitHubRepoProvider(gh).searchRepos({
      query: "-ui",
      owners: ["pwrdrvr"],
      limit: 40
    });
    const args = gh.mock.calls[0]?.[0] ?? [];
    expect(args.at(-2)).toBe("--");
    expect(args.at(-1)).toBe("-ui");
    expect(args.indexOf("--")).toBeGreaterThan(args.indexOf("--owner=pwrdrvr"));
  });

  it("refuses a search with neither a term nor an owner", async () => {
    // That is a request for all of GitHub, which is the enumeration this
    // seam exists to prevent — decline it rather than let `gh` reject it.
    const gh = baseGh();
    expect(
      await new GitHubRepoProvider(gh).searchRepos({
        query: "",
        owners: [],
        limit: 40
      })
    ).toEqual([]);
    expect(gh).not.toHaveBeenCalled();
  });

  it("forks into the personal account without passing --org", async () => {
    const gh = baseGh();
    await new GitHubRepoProvider(gh).fork({
      source: "facebook/react",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      defaultBranchOnly: false
    });
    const forkCall = gh.mock.calls.find((call) => call[0]?.[1] === "fork");
    expect(forkCall?.[0]).toEqual([
      "repo",
      "fork",
      "facebook/react",
      "--clone=false"
    ]);
  });

  it("passes --org for an organization target and --fork-name when renamed", async () => {
    const gh = baseGh();
    await new GitHubRepoProvider(gh).fork({
      source: "facebook/react",
      targetOwner: "pwr-family",
      targetOwnerKind: "organization",
      targetName: "react-fork",
      defaultBranchOnly: true
    });
    const forkCall = gh.mock.calls.find((call) => call[0]?.[1] === "fork");
    expect(forkCall?.[0]).toEqual([
      "repo",
      "fork",
      "facebook/react",
      "--clone=false",
      "--org",
      "pwr-family",
      "--fork-name",
      "react-fork",
      "--default-branch-only"
    ]);
  });

  it("reads the fork back, so 'created' and 'already exists' are one path", async () => {
    // `gh repo fork` prints a human line either way and no JSON at all; the
    // read-back is what makes the two outcomes identical to callers.
    const gh = baseGh();
    const repository = await new GitHubRepoProvider(gh).fork({
      source: "facebook/react",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      defaultBranchOnly: false
    });
    expect(repository.nameWithOwner).toBe("huntharo/react");
  });

  it("reports its fork phases in order", async () => {
    const phases: string[] = [];
    await new GitHubRepoProvider(baseGh()).fork({
      source: "facebook/react",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      defaultBranchOnly: false,
      onPhase: (phase) => phases.push(phase)
    });
    expect(phases).toEqual(["creating", "awaiting_fork"]);
  });

  it("passes cancellation through the fork read-back", async () => {
    const gh = vi.fn(
      async (
        args: string[],
        _options?: { signal?: AbortSignal }
      ): Promise<string> => {
        if (args[0] === "api" && args[1]?.startsWith("repos/")) {
          const nameWithOwner = args[1].slice("repos/".length);
          return JSON.stringify({
            full_name: nameWithOwner,
            visibility: "public"
          });
        }
        return "";
      }
    );
    const controller = new AbortController();

    await new GitHubRepoProvider(gh).fork({
      source: "facebook/react",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      defaultBranchOnly: false,
      signal: controller.signal
    });

    const readBack = gh.mock.calls.find(
      (call) => call[0][0] === "api" && call[0][1] === "repos/huntharo/react"
    );
    expect(readBack?.[1]?.signal).toBe(controller.signal);
  });
});

describe("viewerForks", () => {
  // The shape `gh api graphql` prints when one alias cannot be resolved: the
  // other answers in `data`, the miss as `null` beside an `errors` entry, and
  // a non-zero exit.
  const partial = JSON.stringify({
    data: {
      r0: { forks: { nodes: [{ nameWithOwner: "octodev/Telegram-iOS", url: "https://github.com/octodev/Telegram-iOS" }] } },
      r1: null,
      r2: { forks: { nodes: [] } }
    },
    errors: [{ type: "NOT_FOUND", path: ["r1"], message: "Could not resolve to a Repository" }]
  });

  it("asks for the viewer's forks only, with every slug as a variable", () => {
    const { query, variables } = viewerForksQuery([
      { owner: "TelegramMessenger", name: "Telegram-iOS" },
      { owner: "a\"b", name: "x){y" }
    ]);
    expect(query).toContain("affiliations: [OWNER, ORGANIZATION_MEMBER]");
    expect(query).not.toContain("ownerAffiliations");
    expect(query).not.toContain("TelegramMessenger");
    expect(query).not.toContain("x){y");
    expect(variables).toEqual({ o0: "TelegramMessenger", n0: "Telegram-iOS", o1: "a\"b", n1: "x){y" });
  });

  it("keys answers by slug, and leaves an unresolved repository unanswered rather than fork-less", () => {
    const answers = parseViewerForks(partial, ["TelegramMessenger/Telegram-iOS", "gone/repo", "dracula/telegram-ios"]);
    expect(answers).toEqual(new Map([
      ["TelegramMessenger/Telegram-iOS", [{ nameWithOwner: "octodev/Telegram-iOS", url: "https://github.com/octodev/Telegram-iOS" }]],
      ["dracula/telegram-ios", []]
    ]));
    expect(parseViewerForks("not json", ["a/b"])).toBeNull();
    expect(parseViewerForks(JSON.stringify({ errors: [] }), ["a/b"])).toBeNull();
  });

  it("builds fork URLs on the instance asked, never from the payload", () => {
    const answers = parseViewerForks(
      JSON.stringify({ data: { r0: { forks: { nodes: [{ nameWithOwner: "me/x", url: "https://evil.example/me/x" }] } } } }),
      ["org/x"],
      "ghe.acme.example"
    );
    expect(answers?.get("org/x")).toEqual([{ nameWithOwner: "me/x", url: "https://ghe.acme.example/me/x" }]);
  });

  it("keeps the answered slugs when gh exits non-zero over one it could not resolve", async () => {
    const gh = vi.fn(async (_args: string[]): Promise<string> => {
      throw Object.assign(new Error("gh: Could not resolve"), { stdout: partial });
    });
    const answers = await new GitHubRepoProvider(gh).viewerForks([
      "TelegramMessenger/Telegram-iOS", "gone/repo", "dracula/telegram-ios"
    ]);
    expect([...answers.keys()]).toEqual(["TelegramMessenger/Telegram-iOS", "dracula/telegram-ios"]);
    const args = gh.mock.calls[0]![0];
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(args).toContain("o1=gone");
  });

  it("rethrows a failure with no answer in it", async () => {
    const gh = vi.fn(async (_args: string[]): Promise<string> => {
      throw Object.assign(new Error("HTTP 401"), { stdout: "" });
    });
    await expect(new GitHubRepoProvider(gh).viewerForks(["a/b"])).rejects.toThrow("HTTP 401");
  });

  it("keeps the batches that answered when another fails, and runs at most four at once", async () => {
    let running = 0;
    let peak = 0;
    const gh = vi.fn(async (args: string[]) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      const count = args.filter((arg) => /^o\d+=/.test(arg)).length;
      if (args.includes("o0=o") && args.includes("n0=r10")) {
        throw Object.assign(new Error("HTTP 502"), { stdout: "" });
      }
      const data = Object.fromEntries(Array.from({ length: count }, (_, i) => [`r${i}`, { forks: { nodes: [] } }]));
      return JSON.stringify({ data });
    });
    const slugs = Array.from({ length: VIEWER_FORKS_BATCH * 6 }, (_, i) => `o/r${i}`);
    const answers = await new GitHubRepoProvider(gh).viewerForks(slugs);
    expect(gh).toHaveBeenCalledTimes(6);
    expect(peak).toBeLessThanOrEqual(VIEWER_FORKS_CONCURRENCY);
    // The second batch (r10…r19) is unanswered; the rest are answered.
    expect(answers.size).toBe(slugs.length - VIEWER_FORKS_BATCH);
    expect(answers.has("o/r10")).toBe(false);
    expect(answers.get("o/r20")).toEqual([]);
  });

  it("fails when no batch answered", async () => {
    const gh = vi.fn(async (_args: string[]): Promise<string> => {
      throw Object.assign(new Error("HTTP 401"), { stdout: "" });
    });
    await expect(
      new GitHubRepoProvider(gh).viewerForks(Array.from({ length: 25 }, (_, i) => `o/r${i}`))
    ).rejects.toThrow("HTTP 401");
  });

  it("splits a long list into bounded requests", async () => {
    const gh = vi.fn(async (args: string[]) => {
      const count = args.filter((arg) => /^o\d+=/.test(arg)).length;
      const data = Object.fromEntries(Array.from({ length: count }, (_, i) => [`r${i}`, { forks: { nodes: [] } }]));
      return JSON.stringify({ data });
    });
    const slugs = Array.from({ length: VIEWER_FORKS_BATCH + 3 }, (_, i) => `o/r${i}`);
    const answers = await new GitHubRepoProvider(gh).viewerForks(slugs);
    expect(gh).toHaveBeenCalledTimes(2);
    expect(answers.size).toBe(slugs.length);
  });
});
