import { describe, expect, it, vi } from "vitest";
import {
  GitHubContributionProvider,
  ContributionNodeMissingError,
  CONTRIBUTION_REPOS_QUERY,
  CONTRIBUTION_PULLS_QUERY,
  CONTRIBUTION_AUTHORED_QUERY
} from "./contribution-provider";
import type { ContributionRepo } from "@pwrgit/shared";
import { GhCliError, type runGh } from "../../github/gh-cli";

const identity = { id: "U1", login: "sample-user", host: "ghe.example.test" };
const repo: ContributionRepo = {
  id: "R1",
  path: "sample-org/widget",
  ownerId: "O1",
  owner: "sample-org",
  ownerKind: "organization",
  archived: true,
  fork: true,
  visibility: "PRIVATE"
};
const info = { hasNextPage: false, endCursor: null };
const response = (extra: Record<string, unknown>) =>
  JSON.stringify({
    data: {
      viewer: { id: "U1", login: "sample-user" },
      rateLimit: { remaining: 4000, resetAt: "2026-10-11T15:00:00Z" },
      ...extra
    }
  });
const signal = new AbortController().signal;
describe("GitHub contribution read adapter", () => {
  it.each(["cli failure", "resolved response"])(
    "identifies SAML SSO refusals in a %s without exposing partial data or private diagnostics",
    async (transport) => {
      const raw = JSON.stringify({
        data: { viewer: { pullRequests: { nodes: [null] } } },
        errors: [
          {
            type: "FORBIDDEN",
            path: ["viewer", "pullRequests", "nodes", 0],
            message:
              "Resource protected by organization SAML enforcement. You must grant your OAuth token access to private-org. private-payload ghp_secret12345678"
          }
        ]
      });
      let calls = 0;
      const provider = new GitHubContributionProvider(identity.host, async () => {
        calls++;
        if (transport === "cli failure")
          throw new GhCliError(
            "private stderr",
            "command_failed",
            raw,
            "private stderr"
          );
        return raw;
      });
      await expect(provider.authored(identity, "PAGE_3", signal)).rejects.toThrow(
        /SAML SSO.*GitHub CLI.*retry/
      );
      await expect(
        provider.authored(identity, "PAGE_3", signal)
      ).rejects.not.toThrow(/private|ghp_/);
      expect(calls).toBe(2); // Access refusals are not retried.
    }
  );
  it("distinguishes ordinary GraphQL access refusals from SSO requirements", async () => {
    const provider = new GitHubContributionProvider(identity.host, async () => {
      throw new GhCliError(
        "private stderr",
        "command_failed",
        JSON.stringify({
          errors: [{ type: "FORBIDDEN", message: "private-org access denied" }]
        }),
        "private stderr"
      );
    });
    await expect(provider.authored(identity, null, signal)).rejects.toThrow(
      /denied access.*access policy.*permissions/
    );
    await expect(provider.authored(identity, null, signal)).rejects.not.toThrow(
      /SAML|private-org/
    );
  });
  it("still retries transient HTTP failures carrying a GraphQL error envelope", async () => {
    vi.useFakeTimers();
    try {
      const run = vi
        .fn<typeof runGh>()
        .mockRejectedValueOnce(
          new GhCliError(
            "HTTP 502",
            "command_failed",
            JSON.stringify({ errors: [{ type: "INTERNAL", message: "private" }] }),
            "HTTP 502"
          )
        )
        .mockResolvedValue(response({}));
      const result = new GitHubContributionProvider(identity.host, run).verify(
        signal
      );
      await vi.runAllTimersAsync();
      await expect(result).resolves.toEqual(identity);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("pins both inventory affiliation filters, includes forks/archived and uses native pagination rather than unsupported search", async () => {
    const calls: string[][] = [];
    const run: typeof runGh = async (args) => {
      calls.push(args);
      return response({
        viewer: {
          id: "U1",
          login: "sample-user",
          repositories: {
            totalCount: 2,
            nodes: [
              {
                id: "R1",
                nameWithOwner: repo.path,
                owner: {
                  id: "O1",
                  login: "sample-org",
                  __typename: "Organization"
                },
                isFork: true,
                isArchived: true,
                visibility: "PRIVATE"
              }
            ],
            pageInfo: { hasNextPage: true, endCursor: "NEXT" }
          }
        }
      });
    };
    const page = await new GitHubContributionProvider(
      identity.host,
      run
    ).repositories(identity, "CURSOR", signal);
    expect(page.nodes).toEqual([repo]);
    expect(page.cursor).toBe("NEXT");
    expect(CONTRIBUTION_REPOS_QUERY).toContain(
      "ownerAffiliations:[OWNER,ORGANIZATION_MEMBER,COLLABORATOR]"
    );
    expect(CONTRIBUTION_REPOS_QUERY).toContain(
      "affiliations:[OWNER,ORGANIZATION_MEMBER,COLLABORATOR]"
    );
    expect(calls[0]).toContain("ghe.example.test");
    expect(calls[0]).toContain("cursor=CURSOR");
    expect(CONTRIBUTION_PULLS_QUERY).not.toContain("search");
    expect(CONTRIBUTION_PULLS_QUERY).not.toContain("merged-by");
    expect(CONTRIBUTION_PULLS_QUERY).toContain("UPDATED_AT");
  });
  it("preserves stable bot IDs regardless of REST [bot] suffix, null/deleted actors and distinct authors", async () => {
    const run: typeof runGh = async () =>
      response({
        node: {
          id: "R1",
          openPullRequests: { totalCount: 0 },
          pullRequests: {
            pageInfo: info,
            nodes: [
              {
                id: "P1",
                number: 1,
                createdAt: "2026-04-01T00:00:00Z",
                closedAt: "2026-05-01T00:00:00Z",
                state: "MERGED",
                mergedAt: "2026-05-01T00:00:00Z",
                updatedAt: "2026-06-01T00:00:00Z",
                mergedBy: { id: "BOT1", login: "samplebot", __typename: "Bot" },
                author: { id: "U1", login: "sample-user" }
              },
              {
                id: "P2",
                number: 2,
                createdAt: "2026-04-01T00:00:00Z",
                closedAt: "2026-05-01T00:00:00Z",
                state: "MERGED",
                mergedAt: "2026-05-01T00:00:00Z",
                updatedAt: "2026-05-01T00:00:00Z",
                mergedBy: null,
                author: null
              }
            ]
          }
        }
      });
    const page = await new GitHubContributionProvider(identity.host, run).pulls(
      identity,
      repo,
      null,
      signal
    );
    expect(page.nodes.map((p) => p.mergedBy)).toEqual(["BOT1", null]);
    expect(page.nodes[0]?.author).toBe("U1");
    expect(page.oldestUpdatedAt).toBe("2026-05-01T00:00:00Z");
  });
  it("fails closed for switched accounts, null repositories, partial GraphQL errors and missing fields", async () => {
    for (const raw of [
      response({ viewer: { id: "U2", login: "another-user" } }),
      response({ node: null }),
      JSON.stringify({
        errors: [{ message: "private payload should never appear" }],
        data: {}
      }),
      response({
        node: {
          id: "R1",
          pullRequests: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: null }
          }
        }
      })
    ]) {
      const provider = new GitHubContributionProvider(
        identity.host,
        async () => raw
      );
      await expect(
        provider.pulls(identity, repo, null, signal)
      ).rejects.toThrow();
      try {
        await provider.pulls(identity, repo, null, signal);
      } catch (error) {
        expect(String(error)).not.toContain("private payload");
      }
    }
  });
  it("stops before spending the remaining rate budget", async () => {
    const provider = new GitHubContributionProvider(identity.host, async () =>
      JSON.stringify({
        data: {
          viewer: identity,
          rateLimit: { remaining: 199, resetAt: "2026-10-11T15:00:00Z" }
        }
      })
    );
    await expect(provider.verify(signal)).rejects.toMatchObject({
      retryAt: "2026-10-11T15:00:00Z"
    });
  });
  it("uses the direct lifetime authored connection and verifies the author of every node", async () => {
    const pull = {
      id: "A1",
      number: 1,
      createdAt: "2026-04-01T00:00:00Z",
      updatedAt: "2026-06-01T00:00:00Z",
      closedAt: null,
      mergedAt: null,
      mergedBy: null,
      state: "OPEN",
      author: { id: "U1" },
      repository: {
        id: "EXT",
        nameWithOwner: "demo-user/notes",
        owner: { id: "EXT_OWNER", login: "demo-user", __typename: "User" },
        isArchived: false,
        isFork: false,
        visibility: "PUBLIC"
      }
    };
    const run: typeof runGh = async () =>
      response({
        viewer: {
          id: "U1",
          login: "sample-user",
          pullRequests: { totalCount: 1, nodes: [pull], pageInfo: info }
        }
      });
    const provider = new GitHubContributionProvider(identity.host, run);
    const result = await provider.authored(identity, null, signal);
    expect(result.nodes[0]?.repo.ownerKind).toBe("user");
    expect(result.nodes[0]?.mergedAt).toBeNull();
    expect(CONTRIBUTION_AUTHORED_QUERY).toContain("CREATED_AT");
    expect(CONTRIBUTION_AUTHORED_QUERY).not.toContain("search");
    pull.author.id = "U2";
    await expect(provider.authored(identity, null, signal)).rejects.toThrow(
      "another actor"
    );
  });
  it.each([0, 54])(
    "uses filteredCount %s rather than misleading timeline totalCount 29",
    async (filteredCount) => {
      let query = "";
      const run: typeof runGh = async (args) => {
        query = args.find((arg) => arg.startsWith("query="))!;
        return response({
          p0: {
            id: "A1",
            timelineItems: {
              totalCount: 29,
              filteredCount,
              nodes: Array.from({ length: filteredCount }, (_, i) => ({
                id: `E${i}`,
                __typename: "ReopenedEvent",
                createdAt: "2026-09-02T12:00:00Z"
              })),
              pageInfo: info
            }
          }
        });
      };
      const result = await new GitHubContributionProvider(
        identity.host,
        run
      ).timelines(
        identity,
        [
          {
            id: "A1",
            repo,
            author: "U1",
            mergedBy: null,
            mergedAt: null,
            number: 1
          }
        ],
        signal
      );
      expect(result[0]?.filteredCount).toBe(filteredCount);
      expect(result[0]?.events).toHaveLength(filteredCount);
      expect(query).toContain(
        "itemTypes:[CLOSED_EVENT,REOPENED_EVENT,MERGED_EVENT]"
      );
      expect(query).not.toContain("totalCount");
      expect(query).not.toMatch(/\b(body|title|comments)\b/);
    }
  );
});

it("reads batched merged first pages and the authored update prefix with the same verified viewer", async () => {
  const second = { ...repo, id: "R2", path: "sample-org/other" };
  const run = vi.fn<typeof runGh>()
    .mockResolvedValueOnce(response({
      r0: { id: repo.id, pullRequests: { nodes: [], pageInfo: info } },
      r1: { id: second.id, pullRequests: { nodes: [], pageInfo: info } }
    }))
    .mockResolvedValueOnce(response({ viewer: {
      id: identity.id, login: identity.login,
      pullRequests: { totalCount: 0, nodes: [], pageInfo: info }
    } }));
  const provider = new GitHubContributionProvider(identity.host, run);
  const batch = await provider.firstMergedPages(identity, [repo, second], signal);
  expect([...batch.keys()]).toEqual([repo.id, second.id]);
  expect(run.mock.calls[0]?.[0]).toEqual(expect.arrayContaining([
    "id0=R1", "id1=R2", expect.stringContaining("states:MERGED,orderBy:{field:UPDATED_AT,direction:DESC}")
  ]));
  const authored = await provider.authored(identity, null, signal, true);
  expect(authored.totalCount).toBe(0);
  expect(run.mock.calls[1]?.[0]).toContainEqual(expect.stringContaining("orderBy:{field:UPDATED_AT,direction:DESC}"));
});

it("lists only repositories pushed since a top-up's start, newest push first, and stops at an older push", async () => {
  const node = (id: string, pushedAt: string | null) => ({
    id,
    nameWithOwner: `sample-org/${id}`,
    owner: { id: "O1", login: "sample-org", __typename: "Organization" },
    isFork: false,
    isArchived: false,
    visibility: "PRIVATE",
    pushedAt
  });
  const run = vi.fn<typeof runGh>().mockResolvedValue(
    response({
      viewer: {
        id: identity.id,
        login: identity.login,
        repositories: {
          totalCount: 9,
          nodes: [
            node("R1", "2026-10-11T15:59:00Z"),
            node("R2", "2026-10-11T15:50:00Z"),
            node("R3", "2026-10-11T15:49:59Z"),
            node("R4", null)
          ],
          pageInfo: { hasNextPage: true, endCursor: "NEXT" }
        }
      }
    })
  );
  const provider = new GitHubContributionProvider(identity.host, run);
  const result = await provider.pushedSince(identity, "2026-10-11T15:50:00.000Z", null, signal);
  expect(result.nodes.map((repo) => repo.id)).toEqual(["R1", "R2"]);
  // An older push on this page means no later page can hold a newer one.
  expect(result.more).toBe(false);
  expect(run.mock.calls[0]?.[0]).toContainEqual(
    expect.stringContaining("orderBy:{field:PUSHED_AT,direction:DESC}")
  );
  expect(run.mock.calls[0]?.[0]).toContainEqual(expect.stringContaining("pushedAt"));
  expect(run.mock.calls[0]?.[0]).toContainEqual(
    expect.stringContaining("ownerAffiliations:[OWNER,ORGANIZATION_MEMBER,COLLABORATOR]")
  );
});

it("throws ContributionNodeMissingError when a repository or PR node is null or returns GraphQL NOT_FOUND", async () => {
  const nullRepoProvider = new GitHubContributionProvider(
    identity.host,
    async () => response({ node: null })
  );
  await expect(
    nullRepoProvider.pulls(identity, repo, null, signal)
  ).rejects.toBeInstanceOf(ContributionNodeMissingError);

  const notFoundPayload = JSON.stringify({
    data: {
      viewer: { id: "U1", login: "sample-user" },
      rateLimit: { remaining: 4000, resetAt: "2026-10-11T15:00:00Z" },
      node: null
    },
    errors: [
      {
        type: "NOT_FOUND",
        path: ["node"],
        message: "Could not resolve to a node with the global id of 'R1'."
      }
    ]
  });
  for (const transport of ["resolved", "cli failure"] as const) {
    const provider = new GitHubContributionProvider(identity.host, async () => {
      if (transport === "cli failure")
        throw new GhCliError("private stderr", "command_failed", notFoundPayload, "private stderr");
      return notFoundPayload;
    });
    await expect(
      provider.pulls(identity, repo, null, signal)
    ).rejects.toBeInstanceOf(ContributionNodeMissingError);
  }

  // Mixed NOT_FOUND + SAML SSO batch returns ContributionNodeMissingError so
  // the caller isolates the batch to single nodes and attributes each accurately.
  const mixedBatch = JSON.stringify({
    data: {
      viewer: { id: "U1", login: "sample-user" },
      rateLimit: { remaining: 4000, resetAt: "2026-10-11T15:00:00Z" },
      r0: null,
      r1: null
    },
    errors: [
      { type: "NOT_FOUND", path: ["r0"], message: "Could not resolve node" },
      {
        type: "FORBIDDEN",
        path: ["r1"],
        extensions: { saml_failure: true },
        message: "Resource protected by organization SAML enforcement"
      }
    ]
  });
  const mixedProvider = new GitHubContributionProvider(
    identity.host,
    async () => mixedBatch
  );
  await expect(
    mixedProvider.firstMergedPages(
      identity,
      [repo, { ...repo, id: "R2", path: "sample-org/other" }],
      signal
    )
  ).rejects.toBeInstanceOf(ContributionNodeMissingError);

  const nullPrProvider = new GitHubContributionProvider(
    identity.host,
    async () => response({ p0: null })
  );
  await expect(
    nullPrProvider.timelines(
      identity,
      [
        {
          id: "A1",
          repo,
          author: "U1",
          mergedBy: null,
          mergedAt: null,
          number: 1
        }
      ],
      signal
    )
  ).rejects.toBeInstanceOf(ContributionNodeMissingError);
});

it("fetches inline lifecycle timelines in authored() and falls back cleanly on inconsistent inline counts", async () => {
  expect(CONTRIBUTION_AUTHORED_QUERY).toContain(
    "timelineItems(first:10, itemTypes:[CLOSED_EVENT,REOPENED_EVENT,MERGED_EVENT])"
  );
  expect(CONTRIBUTION_AUTHORED_QUERY).not.toMatch(/\b(body|title|comments)\b/);

  const repoPayload = {
    id: "R1",
    nameWithOwner: "sample-org/widget",
    owner: { id: "O1", login: "sample-org", __typename: "Organization" },
    isArchived: false,
    isFork: false,
    visibility: "PRIVATE"
  };
  const basePull = {
    number: 1,
    createdAt: "2026-10-01T12:00:00Z",
    updatedAt: "2026-10-02T12:00:00Z",
    closedAt: "2026-10-02T12:00:00Z",
    mergedAt: "2026-10-02T12:00:00Z",
    mergedBy: { id: "U1", login: "sample-user" },
    state: "MERGED",
    author: { id: "U1", login: "sample-user" },
    repository: repoPayload
  };
  const provider = new GitHubContributionProvider(identity.host, async () =>
    response({
      viewer: {
        id: "U1",
        login: "sample-user",
        pullRequests: {
          totalCount: 3,
          pageInfo: info,
          nodes: [
            {
              ...basePull,
              id: "P_COMPLETE",
              timelineItems: {
                filteredCount: 1,
                nodes: [
                  {
                    __typename: "MergedEvent",
                    id: "E1",
                    createdAt: "2026-10-02T12:00:00Z"
                  }
                ],
                pageInfo: info
              }
            },
            {
              ...basePull,
              id: "P_MORE",
              number: 2,
              timelineItems: {
                filteredCount: 2,
                nodes: [
                  {
                    __typename: "ClosedEvent",
                    id: "E2",
                    createdAt: "2026-10-01T14:00:00Z"
                  }
                ],
                pageInfo: { hasNextPage: true, endCursor: "TL_CUR_1" }
              }
            },
            {
              ...basePull,
              id: "P_MISMATCH",
              number: 3,
              timelineItems: {
                filteredCount: 2,
                nodes: [
                  {
                    __typename: "MergedEvent",
                    id: "E3",
                    createdAt: "2026-10-02T12:00:00Z"
                  }
                ],
                pageInfo: info
              }
            }
          ]
        }
      }
    })
  );
  const result = await provider.authored(identity, null, signal);
  expect(result.nodes).toHaveLength(3);
  expect(result.nodes[0]!.lifecycle).toMatchObject({
    expected: 1,
    cursor: null,
    complete: false,
    events: [{ id: "E1", kind: "merged", at: "2026-10-02T12:00:00Z" }]
  });
  expect(result.nodes[1]!.lifecycle).toMatchObject({
    expected: 2,
    cursor: "TL_CUR_1",
    complete: false,
    events: [{ id: "E2", kind: "closed", at: "2026-10-01T14:00:00Z" }]
  });
  expect(result.nodes[2]!.lifecycle?.expected).toBeUndefined();
  expect(result.nodes[2]!.lifecycle?.events).toEqual([]);
  expect(result.nodes[2]!.lifecycle?.cursor).toBeNull();
});

it("fetches pushedAt in CONTRIBUTION_REPOS_QUERY and parses both timestamps and null", async () => {
  expect(CONTRIBUTION_REPOS_QUERY).toContain("pushedAt");
  const provider = new GitHubContributionProvider(identity.host, async () =>
    response({
      viewer: {
        id: "U1",
        login: "sample-user",
        repositories: {
          totalCount: 2,
          pageInfo: info,
          nodes: [
            {
              id: "R_ACTIVE",
              nameWithOwner: "sample-org/active",
              owner: { id: "O1", login: "sample-org", __typename: "Organization" },
              isArchived: false,
              isFork: false,
              visibility: "PRIVATE",
              pushedAt: "2026-10-10T12:00:00Z"
            },
            {
              id: "R_EMPTY",
              nameWithOwner: "sample-org/empty",
              owner: { id: "O1", login: "sample-org", __typename: "Organization" },
              isArchived: false,
              isFork: false,
              visibility: "PRIVATE",
              pushedAt: null
            }
          ]
        }
      }
    })
  );
  const result = await provider.repositories(identity, null, signal);
  expect(result.nodes[0]?.pushedAt).toBe("2026-10-10T12:00:00Z");
  expect(result.nodes[1]?.pushedAt).toBeNull();
});

it("leaves a repository GitHub would not read out of a direct-commit scan's replaced set", async () => {
  const repoNode = (id: string) => ({
    id,
    nameWithOwner: `sample-org/${id}`,
    owner: { id: "O1", login: "sample-org", __typename: "Organization" },
    isFork: false,
    isArchived: false,
    visibility: "PRIVATE",
    pushedAt: "2026-10-11T15:00:00Z"
  });
  const history = (value: unknown) => ({
    defaultBranchRef: { name: "trunk", target: { history: value } }
  });
  const run = vi.fn<typeof runGh>(async (args) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("contributionsCollection"))
      return response({
        viewer: {
          id: "U1",
          login: "sample-user",
          contributionsCollection: {
            commitContributionsByRepository: [
              { repository: repoNode("READ") },
              { repository: repoNode("BLOCKED") }
            ]
          }
        }
      });
    if (query.includes("totalCount") && query.includes("r1:"))
      // SSO or lost access: the count for BLOCKED resolves to null.
      return JSON.stringify({
        data: {
          viewer: { id: "U1", login: "sample-user" },
          rateLimit: { remaining: 4000, resetAt: "2026-10-11T15:00:00Z" },
          r0: history({ totalCount: 1 }),
          r1: null
        },
        errors: [{ type: "NOT_FOUND", path: ["r1"], message: "Could not resolve to a node." }]
      });
    if (query.includes("history(first:100"))
      return response({
        r: history({
          nodes: [
            {
              oid: "abc",
              committedDate: "2026-10-10T12:00:00Z",
              additions: 3,
              deletions: 1,
              changedFilesIfAvailable: 1,
              parents: { totalCount: 1 },
              associatedPullRequests: { nodes: [] }
            }
          ],
          pageInfo: info
        })
      });
    // Affiliated repositories pushed since: none beyond the summary's.
    return response({
      viewer: {
        id: "U1",
        login: "sample-user",
        repositories: { totalCount: 0, nodes: [], pageInfo: info }
      }
    });
  });
  const provider = new GitHubContributionProvider(identity.host, run);
  const result = await provider.defaultBranchCommits(
    identity,
    "2026-10-01T00:00:00.000Z",
    "2026-10-11T16:00:00.000Z",
    signal
  );
  expect(result.commits.map((commit) => commit.id)).toEqual(["abc"]);
  // A promotion of the default branch (trunk → production) subtracts it.
  expect(result.commits[0]?.baseRef).toBe("trunk");
  // Reporting BLOCKED as read would delete its saved commits.
  expect(result.repoIds).toEqual(["READ"]);
});

it("keeps no branch refs for a pull request opened from a fork", async () => {
  const run = vi.fn<typeof runGh>(async () =>
    response({
      nodes: [
        {
          id: "SAME",
          additions: 10,
          deletions: 2,
          changedFiles: 1,
          baseRefName: "main",
          headRefName: "develop",
          isCrossRepository: false
        },
        {
          id: "FORK",
          additions: 7,
          deletions: 0,
          changedFiles: 1,
          baseRefName: "main",
          headRefName: "main",
          isCrossRepository: true
        }
      ]
    })
  );
  const provider = new GitHubContributionProvider(identity.host, run);
  const counts = await provider.lines(identity, ["SAME", "FORK"], signal);
  expect(counts.get("SAME")).toMatchObject({ baseRef: "main", headRef: "develop" });
  expect(counts.get("FORK")).toEqual({ additions: 7, deletions: 0, changedFiles: 1 });
});
