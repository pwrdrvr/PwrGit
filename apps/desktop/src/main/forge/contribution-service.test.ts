import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { ContributionLedgerStore } from "./contribution-ledger";
import { openDatabase, type DB } from "../persistence/db";
import {
  LegacyContributionHarness,
  type ContributionScope
} from "./contribution-legacy.test-support";
import {
  GitHubContributionProvider,
  ContributionSsoError,
  type ContributionProvider
} from "./github/contribution-provider";
import { contributionRows, contributionWindow, type ContributionRepo, type ContributionRecord } from "@pwrgit/shared";

const identity = { id: "U1", login: "sample-user", host: "github.com" };
const repo: ContributionRepo = {
  id: "R1",
  path: "sample-org/widget",
  owner: "sample-org",
  ownerId: "O1",
  ownerKind: "organization",
  archived: true,
  fork: true,
  visibility: "PRIVATE"
};
const scope: ContributionScope = {
  profileId: "profile1",
  host: "github.com",
  viewerId: "U1",
  startDate: "2026-04-11",
  endDate: "2026-10-10",
  timezone: "America/New_York"
};
const row = (
  id: string,
  mergedAt = "2026-05-01T04:00:00Z"
): ContributionRecord => ({
  id,
  repo,
  number: 1,
  mergedAt,
  mergedBy: "U1",
  author: "U2"
});
const page = <T>(nodes: T[], cursor: string | null = null, more = false) => ({
  nodes,
  cursor,
  more,
  totalCount: nodes.length
});
const hosts = {
  kindFor: () => ({ kind: "github" as const, source: "auto" as const }),
  isEnabled: () => ({ enabled: true, source: "auto" as const })
};
const databases: DB[] = [];
const base = (): ContributionProvider => ({
  verify: async () => identity,
  repositories: async () => page([repo]),
  organizations: async () => page(["sample-org"]),
  pulls: async () => ({
    ...page([row("P1")]),
    oldestUpdatedAt: "2026-05-01T04:00:00Z",
    openCount: 0
  }),
  authored: async () => page([]),
  timelines: async () => []
});
function setup(
  provider = base(),
  pause: (signal: AbortSignal) => Promise<void> = async () => {},
  hostGate = hosts
) {
  const db = openDatabase(":memory:");
  databases.push(db);
  db.prepare("INSERT INTO profiles(id,name,email) VALUES(?,?,?)").run(
    "profile1",
    "Sample",
    "sample@example.test"
  );
  db.prepare("INSERT INTO profiles(id,name,email) VALUES(?,?,?)").run(
    "profile2",
    "Other",
    "other@example.test"
  );
  const service = new LegacyContributionHarness(db, hostGate, () => provider, pause);
  return { db, service };
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
describe("local contribution checkpoints", () => {
  it.each([
    ["repositories", "Repository discovery", null],
    ["organizations", "Organization discovery", null],
    ["authored", "Authored PR inventory", null],
    ["pulls", "Repository PR collection", repo.id]
  ] as const)(
    "identifies a failed %s stage without blaming an unrelated repository",
    async (method, stage, repoId) => {
      const provider = base();
      provider[method] = async () => {
        throw new Error(
          "SAML SSO authorization required; resume after authorizing GitHub CLI."
        );
      };
      const { service } = setup(provider);
      await service.start(scope, false);
      await service.settled();
      expect(service.read(scope)).toMatchObject({
        status: "partial",
        repoIndex: 0,
        issues: [
          {
            repoId,
            message: `${stage}: SAML SSO authorization required; resume after authorizing GitHub CLI.`
          }
        ]
      });
      expect(service.read({ ...scope, profileId: "profile2" })).toBeNull();
    }
  );
  it("keeps authored pages and resumes their cursor after an SSO refusal", async () => {
    const provider = base();
    let authorized = false;
    const cursors: (string | null)[] = [];
    provider.authored = async (_identity, cursor) => {
      cursors.push(cursor);
      if (cursor === "PAGE_3" && !authorized)
        throw new Error("SAML SSO authorization required.");
      const index = cursor === "PAGE_3" ? 3 : cursor === "PAGE_2" ? 2 : 1;
      return {
        ...page<ContributionRecord>(
          [
            {
              ...row(`A${index}`),
              author: identity.id,
              mergedAt: null,
              lifecycle: {
                createdAt: "2025-01-01T00:00:00Z",
                updatedAt: "2025-02-01T00:00:00Z",
                closedAt: "2025-02-01T00:00:00Z",
                state: "CLOSED",
                events: [],
                complete: false,
                cursor: null
              }
            }
          ],
          `PAGE_${index + 1}`,
          index < 3
        ),
        totalCount: 3
      };
    };
    provider.pulls = vi.fn(provider.pulls);
    const { db, service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    const partial = service.read(scope)!;
    expect(partial).toMatchObject({
      status: "partial",
      repoIndex: 0,
      authoredInventory: { received: 2, cursor: "PAGE_3", complete: false },
      issues: [
        {
          repoId: null,
          message: "Authored PR inventory: SAML SSO authorization required."
        }
      ]
    });
    expect(partial.records.map((record) => record.id)).toEqual(["A1", "A2"]);
    expect(provider.pulls).not.toHaveBeenCalled();
    authorized = true;
    const restarted = new LegacyContributionHarness(
      db,
      hosts,
      () => provider,
      async () => {}
    );
    await restarted.start(scope, false);
    await restarted.settled();
    const complete = restarted.read(scope)!;
    expect(complete.status).toBe("complete");
    expect(complete.authoredInventory).toMatchObject({
      received: 3,
      complete: true
    });
    expect(complete.records.map((record) => record.id)).toEqual([
      "A1",
      "A2",
      "A3",
      "P1"
    ]);
    expect(complete.window).toEqual(partial.window);
    expect(complete.startedAt).toBe(partial.startedAt);
    expect(complete.issues).toEqual([]);
    expect(cursors).toEqual([null, "PAGE_2", "PAGE_3", "PAGE_3"]);
    expect(service.read({ ...scope, profileId: "profile2" })).toBeNull();
  });
  it("finishes accessible activity after a blocked authored page and retries the gap after restart", async () => {
    const provider = base();
    let authorized = false;
    const cursors: (string | null)[] = [];
    provider.authored = async (_identity, cursor) => {
      cursors.push(cursor);
      const index = cursor ? 2 : 1;
      const nodes: ContributionRecord[] = [
        {
          ...row(`A${index}`),
          author: identity.id,
          mergedAt: null,
          lifecycle: {
            createdAt: "2025-01-01T00:00:00Z",
            updatedAt: "2025-02-01T00:00:00Z",
            closedAt: "2025-02-01T00:00:00Z",
            state: "CLOSED",
            events: [],
            complete: false,
            cursor: null
          }
        }
      ];
      if (!cursor && authorized) nodes.push({ ...nodes[0]!, id: "RECOVERED" });
      return {
        ...page(nodes, cursor ? null : "NEXT", !cursor),
        totalCount: 3,
        ...(!cursor && !authorized
          ? {
              skipped: 1,
              blockedOrganizations: [{ id: "42", login: "blocked-org" }]
            }
          : {})
      };
    };
    provider.pulls = vi.fn(provider.pulls);
    const { db, service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    const partial = service.read(scope)!;
    expect(partial).toMatchObject({
      status: "partial",
      accessibleComplete: true,
      repoIndex: 1,
      authoredInventory: {
        received: 2,
        skipped: 1,
        exhausted: true,
        complete: false
      },
      blockedOrganizations: [{ id: "42", login: "blocked-org" }]
    });
    expect(partial.records.map((record) => record.id)).toEqual([
      "A1",
      "A2",
      "P1"
    ]);
    expect(provider.pulls).toHaveBeenCalledTimes(1);
    authorized = true;
    const restarted = new LegacyContributionHarness(
      db,
      hosts,
      () => provider,
      async () => {}
    );
    await restarted.start(scope, false);
    await restarted.settled();
    const complete = restarted.read(scope)!;
    expect(complete.status).toBe("complete");
    expect(complete.authoredInventory).toMatchObject({
      received: 3,
      skipped: 0,
      complete: true
    });
    expect(complete.records.some((record) => record.id === "RECOVERED")).toBe(
      true
    );
    expect(complete.blockedOrganizations).toEqual([]);
    expect(complete.window).toEqual(partial.window);
    expect(cursors).toEqual([null, "NEXT", null, "NEXT"]);
    expect(service.read({ ...scope, profileId: "profile2" })).toBeNull();
  });
  it("skips the rest of an SSO-blocked organization and continues other repositories", async () => {
    const provider = base();
    const blocked = {
      ...repo,
      id: "BLOCKED",
      owner: "blocked-org",
      ownerId: "O42",
      path: "blocked-org/one"
    };
    provider.repositories = async () =>
      page([
        blocked,
        { ...blocked, id: "BLOCKED2", path: "blocked-org/two" },
        repo
      ]);
    const calls: string[] = [];
    let authorized = false;
    const denied = new GitHubContributionProvider(identity.host, async () =>
      JSON.stringify({
        data: {
          viewer: identity,
          rateLimit: { remaining: 4000, resetAt: "2026-10-28T00:00:00Z" },
          node: null
        },
        errors: [
          {
            type: "FORBIDDEN",
            extensions: { saml_failure: true },
            message: "SAML enforcement"
          }
        ]
      })
    );
    provider.pulls = async (viewer, item, cursor, signal) => {
      calls.push(item.id);
      if (item.owner === "blocked-org" && !authorized)
        return denied.pulls(viewer, item, cursor, signal);
      return {
        ...page([
          {
            ...row(item.id === repo.id ? "ACCESSIBLE" : `RECOVERED_${item.id}`),
            repo: item
          }
        ]),
        oldestUpdatedAt: "2026-05-01T00:00:00Z"
      };
    };
    const { service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    expect(calls).toEqual(["BLOCKED", repo.id]);
    expect(service.read(scope)).toMatchObject({
      status: "partial",
      accessibleComplete: true,
      repoIndex: 3,
      blockedRepoIds: ["BLOCKED", "BLOCKED2"],
      blockedOrganizations: [{ login: "blocked-org" }],
      records: [{ id: "ACCESSIBLE" }]
    });
    authorized = true;
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)).toMatchObject({
      status: "complete",
      blockedRepoIds: [],
      blockedOrganizations: []
    });
    expect(service.read(scope)?.records).toHaveLength(3);
    expect(calls).toEqual(["BLOCKED", repo.id, "BLOCKED", "BLOCKED2", repo.id]);
  });
  it("isolates SSO failures in mixed lifecycle batches and retries skipped histories", async () => {
    const provider = base();
    let authorized = false;
    const blockedRepo = {
      ...repo,
      id: "B",
      owner: "blocked-org",
      path: "blocked-org/widget"
    };
    const rows: ContributionRecord[] = ["BLOCKED1", "OPEN", "BLOCKED2"].map(
      (id) => ({
        ...row(id),
        repo: id === "OPEN" ? repo : blockedRepo,
        author: identity.id,
        mergedAt: null,
        lifecycle: {
          createdAt: "2026-05-01T00:00:00Z",
          updatedAt: "2026-06-01T00:00:00Z",
          closedAt: null,
          state: "OPEN",
          events: [],
          complete: false,
          cursor: null
        }
      })
    );
    provider.authored = async () =>
      page(rows.map((row) => structuredClone(row)));
    const calls: string[][] = [];
    provider.timelines = async (_identity, items) => {
      calls.push(items.map((item) => item.id));
      if (!authorized && items.some((item) => item.repo.id === "B"))
        throw new ContributionSsoError();
      return items.map((item) => ({
        id: item.id,
        events: [],
        cursor: null,
        more: false,
        filteredCount: 0
      }));
    };
    const { service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    const partial = service.read(scope)!;
    expect(partial).toMatchObject({
      status: "partial",
      accessibleComplete: true
    });
    expect(
      partial.records.find((row) => row.id === "OPEN")?.lifecycle?.complete
    ).toBe(true);
    expect(calls).toEqual([
      ["BLOCKED1", "OPEN", "BLOCKED2"],
      ["BLOCKED1"],
      ["OPEN"]
    ]);
    authorized = true;
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)?.status).toBe("complete");
    expect(
      service
        .read(scope)
        ?.records.filter((row) => row.lifecycle)
        .every((row) => row.lifecycle?.complete)
    ).toBe(true);
    expect(calls.at(-1)).toEqual(["BLOCKED1", "BLOCKED2"]);
  });
  it("retains readable partial checkpoints when a host is disabled, while refusing new network reads", async () => {
    let enabled = true;
    const hostGate = {
      ...hosts,
      isEnabled: () => ({ enabled, source: "auto" as const })
    };
    const provider = base();
    provider.repositories = async () => {
      enabled = false;
      return page([repo]);
    };
    provider.organizations = vi.fn(provider.organizations);
    const { service } = setup(provider, async () => {}, hostGate);
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)).toMatchObject({
      status: "partial",
      inventoryComplete: true,
      repos: [repo]
    });
    expect(provider.organizations).not.toHaveBeenCalled();
    await expect(service.verify(scope)).rejects.toThrow("Enable");
    await expect(service.start(scope, false)).rejects.toThrow("Enable");
    expect(service.read({ ...scope, profileId: "profile2" })).toBeNull();
    expect(service.read({ ...scope, viewerId: "U2" })).toBeNull();
    await service.cancel(scope);
    await service.clear(scope);
    expect(service.read(scope)).toBeNull();
    expect(() => service.read({ ...scope, profileId: "missing" })).toThrow(
      "profile"
    );
  });
  it("allows cancellation and deletion after a host is disabled during an in-flight collection", async () => {
    let enabled = true;
    const provider = base();
    provider.repositories = vi.fn(provider.repositories);
    const { service } = setup(
      provider,
      async (signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        signal.throwIfAborted();
      },
      { ...hosts, isEnabled: () => ({ enabled, source: "auto" as const }) }
    );
    await service.start(scope, false);
    enabled = false;
    expect(service.read(scope)?.status).toBe("collecting");
    await service.cancel(scope);
    expect(service.read(scope)?.status).toBe("canceled");
    expect(provider.repositories).not.toHaveBeenCalled();
    await service.clear(scope);
    expect(service.read(scope)).toBeNull();
  });
  it("walks beyond 1000 PRs, dedups repeated immutable IDs, processes boundary pages before stopping", async () => {
    let pages = 0;
    const provider = base();
    provider.pulls = async (_identity, _repo, cursor) => {
      pages++;
      const index = Number(cursor ?? 0);
      const rows = Array.from({ length: 100 }, (_, i) =>
        row(`P${index * 100 + i}`)
      );
      if (index === 11)
        rows.push(row("P0"), row("old-merge", "2020-01-01T00:00:00Z"));
      return {
        ...page(rows, String(index + 1), true),
        oldestUpdatedAt:
          index === 11 ? "2026-04-10T00:00:00Z" : "2026-07-01T00:00:00Z",
        openCount: 0
      };
    };
    const { service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    const snapshot = service.read(scope)!;
    expect(pages).toBe(12);
    expect(snapshot.status).toBe("complete");
    expect(snapshot.records).toHaveLength(1200);
    expect(snapshot.repoIndex).toBe(1);
    // A count-consistent search fixture omits a valid PR; native records win.
    const indexed = snapshot.records.filter((row) => row.id !== "P1199");
    const searchMetadata = {
      totalCount: indexed.length,
      incompleteResults: false
    };
    expect(searchMetadata.totalCount).toBe(1199);
    expect(snapshot.records.some((row) => row.id === "P1199")).toBe(true);
    expect(snapshot.repos[0]).toMatchObject({ archived: true, fork: true });
  });
  it("keeps failures incomplete and resumes the exact cursor and frozen UTC cutoff", async () => {
    const provider = base();
    let failed = false;
    provider.pulls = async (_identity, _repo, cursor) => {
      if (!cursor)
        return {
          ...page([row("P1")], "NEXT", true),
          oldestUpdatedAt: "2026-06-01T00:00:00Z",
          openCount: 0
        };
      if (!failed) {
        failed = true;
        throw new Error("SSO authorization required");
      }
      return {
        ...page([row("P1"), row("P2")]),
        oldestUpdatedAt: "2026-05-01T00:00:00Z",
        openCount: 0
      };
    };
    const { db, service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    const partial = service.read(scope)!;
    expect(partial.status).toBe("partial");
    expect(partial.prCursor).toBe("NEXT");
    expect(partial.records).toHaveLength(1);
    expect(partial.refreshedAt).toBeNull();
    const restarted = new LegacyContributionHarness(
      db,
      hosts,
      () => provider,
      async () => {}
    );
    await restarted.start(scope, false);
    await restarted.settled();
    const complete = restarted.read(scope)!;
    expect(complete.status).toBe("complete");
    expect(complete.records).toHaveLength(2);
    expect(complete.window).toEqual(partial.window);
    expect(complete.startedAt).toEqual(partial.startedAt);
  });
  it("isolates profile, account and host caches and clears only the requested scope", async () => {
    const { service } = setup();
    await service.start(scope, false);
    await service.settled();
    expect(service.read({ ...scope, profileId: "profile2" })).toBeNull();
    expect(service.read({ ...scope, viewerId: "U2" })).toBeNull();
    expect(service.read({ ...scope, host: "ghe.example.test" })).toBeNull();
    await service.start({ ...scope, profileId: "profile2" }, false);
    await service.settled();
    await service.clear(scope);
    expect(service.read(scope)).toBeNull();
    expect(service.read({ ...scope, profileId: "profile2" })).not.toBeNull();
  });
  it("cancels without reporting complete", async () => {
    let release!: () => void;
    const { service } = setup(base(), async (signal) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    });
    await service.start(scope, false);
    expect(service.read(scope)?.status).toBe("collecting");
    await service.cancel(scope);
    release();
    expect(service.read(scope)?.status).toBe("canceled");
    expect(service.read(scope)?.refreshedAt).toBeNull();
  });
  it("refuses repeated pagination, active account switches and disabled hosts", async () => {
    const provider = base();
    provider.repositories = async () => page([repo], "SAME", true);
    const { db, service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)?.status).toBe("partial");
    expect(service.read(scope)?.inventoryComplete).toBe(false);
    provider.verify = async () => ({ ...identity, id: "U2" });
    await expect(service.start(scope, false)).rejects.toThrow("active account");
    const off = new LegacyContributionHarness(
      db,
      { ...hosts, isEnabled: () => ({ enabled: false, source: "config" }) },
      () => provider,
      async () => {}
    );
    await expect(off.start(scope, false)).rejects.toThrow("Enable");
  });
  it("refuses changing inventory counts and final counts that disagree with distinct received nodes", async () => {
    for (const change of [true, false]) {
      const provider = base();
      provider.repositories = async (_identity, cursor) =>
        cursor
          ? { ...page([{ ...repo, id: "R2" }]), totalCount: change ? 3 : 4 }
          : { ...page([repo], "NEXT", true), totalCount: change ? 2 : 4 };
      const { service } = setup(provider);
      await service.start(scope, false);
      await service.settled();
      expect(service.read(scope)?.status).toBe("partial");
      expect(service.read(scope)?.inventoryComplete).toBe(false);
      expect(service.read(scope)?.repoIndex).toBe(0);
    }
  });
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true]
  ])(
    "promotes authored discoveries on inventory resume (prior inventory page=%s, legacy checkpoint=%s)",
    async (priorPage, legacy) => {
      const provider = base();
      const overlap = { ...repo, id: "OVERLAP", path: "sample-org/overlap" };
      const external = {
        ...repo,
        id: "EXTERNAL",
        path: "other-org/external",
        owner: "other-org",
        ownerId: "O2"
      };
      const added = { ...repo, id: "ADDED", path: "sample-org/added" };
      let authorized = false;
      const inventoryCursors: (string | null)[] = [];
      provider.repositories = async (_identity, cursor) => {
        inventoryCursors.push(cursor);
        if (!authorized && (!priorPage || cursor))
          throw new ContributionSsoError();
        return cursor
          ? { ...page([overlap, added]), totalCount: 3 }
          : { ...page([repo], "NEXT", true), totalCount: 3 };
      };
      provider.authored = async () =>
        page(
          [overlap, external].map(
            (item): ContributionRecord => ({
              ...row(`AUTHORED_${item.id}`),
              repo: item,
              author: identity.id,
              mergedAt: null,
              lifecycle: {
                createdAt: "2025-01-01T00:00:00Z",
                updatedAt: "2025-02-01T00:00:00Z",
                closedAt: "2025-02-01T00:00:00Z",
                state: "CLOSED",
                events: [],
                complete: false,
                cursor: null
              }
            })
          )
        );
      const pulls = vi.fn<ContributionProvider["pulls"]>(
        async (_identity, item) => ({
          ...page([{ ...row(`MERGED_${item.id}`), repo: item }]),
          oldestUpdatedAt: "2026-05-01T00:00:00Z"
        })
      );
      provider.pulls = pulls;
      const { db, service } = setup(provider);
      await service.start(scope, false);
      await service.settled();
      const partial = service.read(scope)!;
      expect(partial).toMatchObject({
        status: "partial",
        accessibleComplete: true,
        inventoryComplete: false,
        inventoryReceived: priorPage ? 1 : 0
      });
      expect(partial.repos.find((item) => item.id === overlap.id)?.source).toBe(
        "authored_inventory"
      );
      expect(partial.repoIndex).toBe(partial.repos.length);
      expect(pulls).toHaveBeenCalledTimes(priorPage ? 1 : 0);
      if (legacy) {
        const stored = db
          .prepare(
            "SELECT snapshot FROM contribution_snapshots WHERE profile_id=?"
          )
          .get(scope.profileId) as { snapshot: string };
        const checkpoint = JSON.parse(stored.snapshot);
        delete checkpoint.inventorySeen;
        db.prepare(
          "UPDATE contribution_snapshots SET snapshot=? WHERE profile_id=?"
        ).run(JSON.stringify(checkpoint), scope.profileId);
      }
      authorized = true;
      const restarted = new LegacyContributionHarness(
        db,
        hosts,
        () => provider,
        async () => {}
      );
      await restarted.start(scope, false);
      await restarted.settled();
      const complete = restarted.read(scope)!;
      expect(complete).toMatchObject({
        status: "complete",
        inventoryReceived: 3,
        inventoryComplete: true
      });
      expect(complete.inventorySeen).toEqual([repo.id, overlap.id, added.id]);
      expect(
        complete.repos.find((item) => item.id === overlap.id)?.source
      ).toBe("affiliated");
      expect(
        complete.repos.find((item) => item.id === external.id)?.source
      ).toBe("authored_inventory");
      expect(
        complete.records.some(
          (item) => item.id === `MERGED_${overlap.id}` && item.author === "U2"
        )
      ).toBe(true);
      expect(
        complete.records.find((item) => item.id === `AUTHORED_${overlap.id}`)
          ?.repo.source
      ).toBe("affiliated");
      expect(pulls.mock.calls.map(([, item]) => item.id)).toEqual(
        priorPage
          ? [repo.id, overlap.id, added.id]
          : [overlap.id, repo.id, added.id]
      );
      expect(inventoryCursors).toEqual(
        priorPage ? [null, "NEXT", "NEXT"] : [null, null, "NEXT"]
      );
      expect(complete.window).toEqual(partial.window);
      expect(complete.startedAt).toBe(partial.startedAt);
      expect(service.read({ ...scope, profileId: "profile2" })).toBeNull();
    }
  );
  it.each([false, true])(
    "still rejects repeated inventory IDs (same page=%s)",
    async (samePage) => {
      const provider = base();
      provider.repositories = async (_identity, cursor) =>
        samePage
          ? { ...page([repo, repo]), totalCount: 2 }
          : { ...page([repo], cursor ? null : "NEXT", !cursor), totalCount: 2 };
      const { service } = setup(provider);
      await service.start(scope, false);
      await service.settled();
      expect(service.read(scope)).toMatchObject({
        status: "partial",
        inventoryComplete: false,
        inventoryReceived: samePage ? 0 : 1,
        issues: [
          {
            message: expect.stringContaining(
              "Repository inventory repeated a node ID"
            )
          }
        ]
      });
    }
  );
  it("enumerates authored external/personal activity directly, retains old closed stock, and avoids unrelated external PR walks", async () => {
    const provider = base();
    let externalWalks = 0;
    const external = {
      ...repo,
      id: "EXT",
      path: "demo-personal/notes",
      ownerId: "EXT_OWNER",
      owner: "demo-personal",
      ownerKind: "user" as const
    };
    provider.authored = async (_identity, cursor) => {
      const index = cursor ? 100 : 0;
      const nodes = Array.from(
        { length: cursor ? 1 : 100 },
        (_, i): ContributionRecord => ({
          ...row(`A${index + i}`),
          repo: external,
          author: "U1",
          mergedAt: null,
          lifecycle: {
            createdAt: "2025-01-01T12:00:00Z",
            updatedAt: "2025-02-01T12:00:00Z",
            closedAt: "2025-02-01T12:00:00Z",
            state: "CLOSED",
            complete: false,
            cursor: null,
            events: []
          }
        })
      );
      return {
        ...page(nodes, cursor ? null : "AUTH_NEXT", !cursor),
        totalCount: 101
      };
    };
    const original = provider.pulls;
    provider.pulls = async (identity, repo, cursor, signal) => {
      if (repo.id === "EXT") externalWalks++;
      return original(identity, repo, cursor, signal);
    };
    const { service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    const snapshot = service.read(scope)!;
    expect(snapshot.status).toBe("complete");
    expect(snapshot.authoredInventory.received).toBe(101);
    expect(snapshot.records.filter((row) => row.author === "U1")).toHaveLength(
      101
    );
    expect(
      snapshot.records.find((row) => row.id === "A0")?.lifecycle
    ).toMatchObject({ complete: true, frozenState: "CLOSED" });
    expect(snapshot.repos.find((repo) => repo.id === "EXT")).toMatchObject({
      source: "authored_inventory",
      ownerKind: "user"
    });
    expect(externalWalks).toBe(0);
  });
  it("checkpoints paginated lifecycle history and resumes it after a failure", async () => {
    const provider = base();
    let failed = false;
    provider.authored = async () =>
      page([
        {
          ...row("A1"),
          author: "U1",
          mergedAt: null,
          lifecycle: {
            createdAt: "2026-04-01T12:00:00Z",
            updatedAt: "2026-09-02T12:00:00Z",
            closedAt: null,
            state: "OPEN",
            events: [],
            cursor: null,
            complete: false
          }
        }
      ]);
    provider.timelines = async (_identity, rows) => {
      if (!rows[0]?.lifecycle?.cursor)
        return [
          {
            id: "A1",
            cursor: "EVENT_NEXT",
            more: true,
            filteredCount: 2,
            events: [{ id: "E1", kind: "closed", at: "2026-08-01T12:00:00Z" }]
          }
        ];
      if (!failed) {
        failed = true;
        throw new Error("Lifecycle access unavailable");
      }
      return [
        {
          id: "A1",
          cursor: null,
          more: false,
          filteredCount: 1,
          events: [{ id: "E2", kind: "reopened", at: "2026-09-02T12:00:00Z" }]
        }
      ];
    };
    const { service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)?.status).toBe("partial");
    expect(
      service.read(scope)?.records.find((row) => row.id === "A1")?.lifecycle
        ?.cursor
    ).toBe("EVENT_NEXT");
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)?.status).toBe("complete");
    expect(
      service.read(scope)?.records.find((row) => row.id === "A1")?.lifecycle
        ?.events
    ).toHaveLength(2);
  });
  it("keeps a partial-today cutoff frozen when resumed on a later calendar day", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-03T16:00:00Z"));
      const provider = base();
      let fail = true;
      provider.pulls = async () => {
        if (fail) throw new Error("Access unavailable");
        return {
          ...page([
            row("P_NOW", "2026-08-03T15:59:00Z"),
            row("P_LATER", "2026-08-03T16:01:00Z")
          ]),
          oldestUpdatedAt: "2026-08-03T16:01:00Z"
        };
      };
      const currentScope = {
        ...scope,
        startDate: "2026-08-01",
        endDate: "2026-08-03"
      };
      const { service } = setup(provider);
      await service.start(currentScope, false);
      await service.settled();
      const pinned = service.read(currentScope)!.window;
      vi.setSystemTime(new Date("2026-08-04T20:00:00Z"));
      fail = false;
      await service.start(currentScope, false);
      await service.settled();
      const resumed = service.read(currentScope)!;
      expect(resumed.window).toEqual(pinned);
      expect(resumed.window.partialDay).toBe(true);
      expect(resumed.records.map((row) => row.id)).toEqual(["P_NOW"]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("refuses lifecycle exhaustion below the first filteredCount", async () => {
    const provider = base();
    provider.authored = async () =>
      page([
        {
          ...row("A1"),
          author: "U1",
          mergedAt: null,
          lifecycle: {
            createdAt: "2026-04-01T12:00:00Z",
            updatedAt: "2026-09-02T12:00:00Z",
            closedAt: null,
            state: "OPEN",
            events: [],
            cursor: null,
            complete: false
          }
        }
      ]);
    provider.timelines = async () => [
      { id: "A1", cursor: null, more: false, filteredCount: 2, events: [] }
    ];
    const { service } = setup(provider);
    await service.start(scope, false);
    await service.settled();
    expect(service.read(scope)?.status).toBe("partial");
    expect(
      service.read(scope)?.records.find((row) => row.id === "A1")?.lifecycle
        ?.complete
    ).toBe(false);
  });

  it.each([0, 1, 2])(
    "requires one terminal merge event, accepting scalar/event one-second lag (events=%s)",
    async (count) => {
      const provider = base(),
        mergedAt = "2026-10-11T03:59:59Z",
        eventAt = "2026-10-11T04:00:00Z";
      provider.authored = async () =>
        page([
          {
            ...row("A1", mergedAt),
            author: "U1",
            lifecycle: {
              createdAt: "2026-04-01T12:00:00Z",
              updatedAt: eventAt,
              closedAt: eventAt,
              state: "MERGED",
              events: [],
              cursor: null,
              complete: false
            }
          }
        ]);
      provider.timelines = async () => [
        {
          id: "A1",
          cursor: null,
          more: false,
          filteredCount: count + 1,
          events: [
            { id: "C", kind: "closed", at: eventAt },
            ...Array.from({ length: count }, (_, i) => ({
              id: `M${i}`,
              kind: "merged" as const,
              at: eventAt
            }))
          ]
        }
      ];
      const { service } = setup(provider);
      await service.start(scope, false);
      await service.settled();
      expect(service.read(scope)?.status).toBe(
        count === 1 ? "complete" : "partial"
      );
    }
  );

  it("clearing an account cancels its collector even when the screen selected a different cached range", async () => {
    const { service } = setup(base(), async (signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
      signal.throwIfAborted();
    });
    const running = { ...scope, startDate: "2026-08-01" };
    await service.start(running, false);
    expect(service.read(running)?.status).toBe("collecting");
    await service.clear(scope);
    expect(service.read(scope)).toBeNull();
    expect(service.read(running)).toBeNull();
  });
});

it.each(["UTC", "Asia/Tokyo"])("retains previously collected events when changing the range and zone to %s", async (timezone) => {
  const { service } = setup();
  await service.start(scope, false);
  await service.settled();
  expect(service.openLedger(scope, identity)?.records.map(record => record.id)).toEqual(["P1"]);
  const window = contributionWindow("2026-05-01", "2026-05-31", timezone);
  expect(contributionRows(service.readLedger(scope)!.records, identity.id, window).map(record => record.id)).toEqual(["P1"]);
  expect(service.readLedger({ ...scope, profileId: "profile2" })).toBeNull();
});

describe("account ledger sync model", () => {
  it("merges overlapping updates across the fall DST transition, with a bounded repo request count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-01T05:55:00Z"));
      const repos = Array.from({ length: 41 }, (_, index) => ({ ...repo, id: `repo-${index}` }));
      const allMerges = [
        "2026-11-01T05:21:00Z", "2026-11-01T05:48:00Z", "2026-11-01T05:50:00Z", "2026-11-01T06:15:00Z",
        "2026-11-01T06:45:00Z", "2026-11-02T05:06:00Z"
      ].map((at, index) => ({ ...row(`merge-${index}`, at), repo: repos[index]! }));
      const observedAt = (merge: ContributionRecord) => merge.id === "merge-2"
        ? Date.parse("2026-11-01T06:00:00Z") : Date.parse(merge.mergedAt!);
      const pageAt = (target: ContributionRepo) => {
        const found = allMerges.filter(merge => merge.repo.id === target.id && observedAt(merge) < Date.now());
        return { ...page(found), oldestUpdatedAt: found[0]?.mergedAt ?? null };
      };
      const provider = base();
      provider.repositories = async () => page(repos);
      provider.pulls = vi.fn(async (_identity, target) => pageAt(target));
      provider.firstMergedPages = vi.fn<NonNullable<ContributionProvider["firstMergedPages"]>>(
        async (_identity, batch) => new Map(batch.map(target => [target.id, pageAt(target)]))
      );
      provider.authored = vi.fn(async () => page([]));
      const { service } = setup(provider);
      const observed = [];
      for (const now of ["2026-11-01T05:55:00Z", "2026-11-01T06:20:00Z", "2026-11-01T06:48:00Z", "2026-11-02T05:10:00Z"]) {
        vi.setSystemTime(new Date(now));
        const ledger = await service.syncLedger(scope, "automatic", "America/New_York");
        const expected = allMerges.filter(merge => observedAt(merge) < Date.now());
        expect(ledger?.records.map(merge => merge.id).sort()).toEqual(expected.map(merge => merge.id).sort());
        expect(ledger?.syncedThrough).toBe(new Date(now).toISOString());
        expect(service.readLedger({ ...scope, profileId: "profile2" })).toBeNull();
        observed.push(ledger);
      }
      expect(observed[0]?.coveredFrom).toBe(observed[3]?.coveredFrom);
      expect(observed[2]?.settledAt).toBe(observed[0]?.settledAt);
      expect(observed[3]?.settledAt).toBe("2026-11-02T05:10:00.000Z");
      // Every pass of 41 repos asks for two 20-repo batches plus the single-repo tail.
      expect(provider.pulls).toHaveBeenCalledTimes(4);
      expect(provider.firstMergedPages).toHaveBeenCalledTimes(8);
      expect(provider.authored).toHaveBeenLastCalledWith(identity, null, expect.any(AbortSignal), true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fills only the first gap and folds duplicate saved PRs into one row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
      const provider = base();
      provider.pulls = async () => ({
        ...page([
          row("same", "2026-05-02T03:30:00Z"), row("gap", "2026-07-01T04:00:00Z"),
          row("after", "2026-10-02T12:00:00Z"), row("older", "2026-01-01T12:00:00Z")
        ]), oldestUpdatedAt: "2026-01-01T12:00:00Z"
      });
      const { service, db } = setup(provider);
      const earlier = { ...scope, startDate: "2026-04-11", endDate: "2026-05-31" };
      const newer = { ...scope, startDate: "2026-08-01", endDate: "2026-10-10" };
      const overlapping = { ...earlier, startDate: "2026-04-30", endDate: "2026-05-10", timezone: "UTC" };
      for (const old of [earlier, newer, overlapping]) {
        await service.start(old, false);
        await service.settled();
      }
      const migrated = service.openLedger(scope, identity);
      expect(migrated?.coverage).toHaveLength(2);
      expect(migrated?.records.map(merge => merge.id).sort()).toEqual(["after", "same"]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM contribution_snapshots").get()).toEqual({ n: 0 });
      const backfilled = await service.syncLedger(scope, "backfill", "America/New_York", {
        start: "2026-04-11T04:00:00Z", end: "2026-10-11T16:00:00Z"
      });
      expect(backfilled?.coverage).toEqual([{ start: "2026-04-11T04:00:00.000Z", end: "2026-10-11T04:00:00.000Z" }]);
      expect(backfilled?.records.map(merge => merge.id).sort()).toEqual(["after", "gap", "same"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("line counts and direct commits", () => {
  it("fills unknown counts once and keeps one row per commit across overlapping scans", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
      const provider = base();
      provider.pulls = async () => ({
        ...page([row("P1", "2026-10-01T12:00:00Z")]),
        oldestUpdatedAt: "2026-10-01T12:00:00Z",
        openCount: 0
      });
      provider.lines = vi.fn<NonNullable<ContributionProvider["lines"]>>(async (_identity, ids) =>
        new Map(ids.map((id) => [id, { additions: 40, deletions: 2, changedFiles: 3, baseRef: "main", headRef: "topic" }]))
      );
      const commit = (id: string, at: string): ContributionRecord => ({
        id, kind: "commit", repo, number: 0, mergedAt: at, mergedBy: "U1", author: "U1",
        additions: 7, deletions: 1, changedFiles: 1
      });
      provider.defaultBranchCommits = vi.fn<NonNullable<ContributionProvider["defaultBranchCommits"]>>(
        async () => ({
          commits: [commit("c1", "2026-10-10T12:00:00Z"), commit("c2", "2026-10-11T15:00:00Z")],
          repoIds: [repo.id]
        })
      );
      const { service } = setup(provider);
      const first = await service.syncLedger(scope, "automatic", "America/New_York");
      vi.setSystemTime(new Date("2026-10-11T16:30:00Z"));
      const second = await service.syncLedger(scope, "automatic", "America/New_York");
      for (const ledger of [first, second]) {
        const records = ledger?.records ?? [];
        expect(records.filter((r) => r.kind === "commit").map((r) => r.id).sort()).toEqual(["c1", "c2"]);
        expect(records.find((r) => r.id === "P1")).toMatchObject({ additions: 40, deletions: 2, headRef: "topic" });
      }
      // Counts are asked for once: the second pass finds nothing unknown.
      expect(provider.lines).toHaveBeenCalledTimes(1);
      expect(provider.defaultBranchCommits).toHaveBeenCalledTimes(2);
      // The rescan starts two weeks before the last one ended, not at the beginning.
      const [, since] = vi.mocked(provider.defaultBranchCommits).mock.calls[1]!;
      expect(since).toBe("2026-09-27T16:00:00.000Z");
      expect(service.readLedger({ ...scope, profileId: "profile2" })).toBeNull();
      // Another profile's scan of the same account keeps its own commits.
      vi.mocked(provider.defaultBranchCommits).mockResolvedValue({
        commits: [commit("c9", "2026-10-11T15:10:00Z")],
        repoIds: [repo.id]
      });
      const other = await service.syncLedger({ ...scope, profileId: "profile2" }, "automatic", "America/New_York");
      expect(other?.records.filter((r) => r.kind === "commit").map((r) => r.id)).toEqual(["c9"]);
      expect(service.readLedger(scope)?.records.filter((r) => r.kind === "commit").map((r) => r.id).sort()).toEqual(["c1", "c2"]);
      // Commits never become saved PRs.
      expect(contributionRows(second?.records ?? [], "U1", contributionWindow(scope.startDate, scope.endDate, scope.timezone), { metric: "merged" }).map((r) => r.id)).toEqual(["P1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fills every PR GitHub can answer when some line-count requests fail", () =>
    fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 260 }),
        fc.uniqueArray(fc.nat(259), { maxLength: 4 }),
        async (count, poisonIndexes) => {
          vi.useFakeTimers({ toFake: ["Date"] });
          try {
            vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
            const ids = Array.from({ length: count }, (_, i) => `P${i}`);
            const poison = new Set(poisonIndexes.filter((i) => i < count).map((i) => `P${i}`));
            const provider = base();
            provider.pulls = async () => ({
              ...page(ids.map((id) => row(id, "2026-10-01T12:00:00Z"))),
              oldestUpdatedAt: "2026-10-01T12:00:00Z",
              openCount: 0
            });
            // A batch holding a PR GitHub cannot answer fails as a whole.
            provider.lines = async (_identity, batch) => {
              if (batch.some((id) => poison.has(id))) throw new Error("GitHub analytics read failed.");
              return new Map(batch.map((id) => [id, { additions: 5, deletions: 1, changedFiles: 1 }]));
            };
            provider.defaultBranchCommits = vi.fn<NonNullable<ContributionProvider["defaultBranchCommits"]>>(
              async () => ({ commits: [], repoIds: [repo.id] })
            );
            const { service } = setup(provider);
            const ledger = await service.syncLedger(scope, "automatic", "America/New_York");
            for (const record of ledger?.records ?? []) {
              // Unknown stays unknown; everything else is filled despite its neighbours.
              if (poison.has(record.id)) expect(record.additions).toBeUndefined();
              else expect(record.additions).toBe(5);
            }
            expect(ledger?.records).toHaveLength(count);
            // A few failing PRs do not stop the direct-commit scan.
            expect(provider.defaultBranchCommits).toHaveBeenCalledTimes(1);
          } finally {
            vi.useRealTimers();
          }
        }
      ),
      { numRuns: 25 }
    ));

  it("remembers a PR GitHub answered without, and asks again only after a while", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
      const provider = base();
      provider.pulls = async () => ({
        ...page(["P1", "P2", "GONE"].map((id) => row(id, "2026-10-01T12:00:00Z"))),
        oldestUpdatedAt: "2026-10-01T12:00:00Z",
        openCount: 0
      });
      const asked: string[][] = [];
      // GONE resolves to a null node: the batch succeeds without it.
      provider.lines = async (_identity, batch) => {
        asked.push([...batch]);
        return new Map(
          batch
            .filter((id) => id !== "GONE")
            .map((id) => [id, { additions: 5, deletions: 1, changedFiles: 1 }])
        );
      };
      const { service } = setup(provider);
      const first = await service.syncLedger(scope, "automatic", "America/New_York");
      expect(first?.records.find((record) => record.id === "GONE")?.additions).toBeUndefined();
      expect(asked.flat().sort()).toEqual(["GONE", "P1", "P2"]);
      asked.length = 0;
      vi.setSystemTime(new Date("2026-10-11T16:30:00Z"));
      await service.syncLedger(scope, "refresh", "America/New_York");
      expect(asked.flat()).toEqual([]);
      vi.setSystemTime(new Date("2026-10-11T23:00:00Z"));
      await service.syncLedger(scope, "refresh", "America/New_York");
      expect(asked.flat()).toEqual(["GONE"]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Syncs `ids` at each of `minutes` (after 16:00), against a GitHub that
   *  refuses any batch holding a `refused` PR and answers `unanswered` ones
   *  with a null node. */
  async function replayLinePasses(
    ids: readonly string[],
    refused: ReadonlySet<string>,
    unanswered: ReadonlySet<string>,
    minutes: readonly number[]
  ) {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.parse("2026-10-11T16:00:00Z");
      vi.setSystemTime(new Date(start));
      const provider = base();
      provider.pulls = async () => ({
        ...page(ids.map((id) => row(id, "2026-10-01T12:00:00Z"))),
        oldestUpdatedAt: "2026-10-01T12:00:00Z",
        openCount: 0
      });
      // When each PR was asked in a request whose reply settles it: alone, or
      // in a batch GitHub answered. A refused batch says nothing about its
      // other PRs.
      const asked = new Map<string, number[]>();
      provider.lines = async (_identity, batch) => {
        const fails = batch.some((id) => refused.has(id));
        if (batch.length === 1 || !fails)
          for (const id of batch) asked.set(id, [...(asked.get(id) ?? []), Date.now()]);
        if (fails) throw new Error("GitHub returned 502.");
        return new Map(
          batch
            .filter((id) => !unanswered.has(id))
            .map((id) => [id, { additions: 5, deletions: 1, changedFiles: 1 }])
        );
      };
      const scans: number[] = [];
      provider.defaultBranchCommits = async () => {
        scans.push(Date.now());
        return { commits: [], repoIds: [repo.id] };
      };
      const { service } = setup(provider);
      const passes = [];
      for (const minute of minutes) {
        vi.setSystemTime(new Date(start + minute * 60_000));
        const before = scans.length;
        const ledger = await service.syncLedger(scope, "automatic", "America/New_York");
        passes.push({ at: Date.now(), ledger, scanned: scans.length > before });
      }
      return { asked, passes };
    } finally {
      vi.useRealTimers();
    }
  }

  it("asks a PR GitHub cannot answer once per retry window, and still reads direct commits", () =>
    fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 140 }),
        fc.uniqueArray(fc.nat(139), { maxLength: 9 }),
        fc.uniqueArray(fc.nat(139), { maxLength: 3 }),
        fc.array(fc.constantFrom(15, 45, 400), { minLength: 1, maxLength: 4 }),
        async (count, refusedIndexes, nullIndexes, gaps) => {
          const ids = Array.from({ length: count }, (_, i) => `P${i}`);
          const refused = new Set(refusedIndexes.filter((i) => i < count).map((i) => `P${i}`));
          const unanswered = new Set(
            nullIndexes.filter((i) => i < count && !refused.has(`P${i}`)).map((i) => `P${i}`)
          );
          const minutes = gaps.reduce<number[]>((list, gap) => [...list, (list.at(-1) ?? 0) + gap], [0]);
          const { asked, passes } = await replayLinePasses(ids, refused, unanswered, minutes);
          for (const { at, ledger, scanned } of passes) {
            // Five lone refusals in a row stop the fill, leaving later PRs for
            // the next pass; nothing else leaves an answerable PR unknown.
            const stopped =
              [...refused].filter((id) => asked.get(id)?.includes(at)).length >= 5;
            for (const record of ledger?.records ?? [])
              if (refused.has(record.id) || unanswered.has(record.id))
                expect(record.additions).toBeUndefined();
              else if (!stopped) expect(record.additions).toBe(5);
            // Every pass here is due a scan: each is ≥ 10 minutes after the last.
            expect(scanned).toBe(true);
          }
          // A PR without an answer is asked again only after the retry window.
          // (A refused batch's other PRs may be asked again sooner.)
          for (const id of [...refused, ...unanswered]) {
            const passesAsked = [...new Set(asked.get(id) ?? [])];
            for (let i = 1; i < passesAsked.length; i++)
              expect(passesAsked[i]! - passesAsked[i - 1]!).toBeGreaterThanOrEqual(6 * 3_600_000);
          }
        }
      ),
      { numRuns: 40 }
    ));

  it("waits out the retry window before asking again for a PR GitHub refuses alone", async () => {
    // A PR GitHub 502s on every time was asked again on every sync.
    const { asked, passes } = await replayLinePasses(["P0", "P1", "P2"], new Set(["P0"]), new Set(), [0, 15, 400]);
    expect(asked.get("P0")).toEqual([passes[0]!.at, passes[2]!.at]);
  });

  it("reads direct commits after five lone refusals stop the line fill", async () => {
    // The stopped fill threw past the commit scan, so a repository with five
    // PRs GitHub cannot diff never had its direct commits read.
    const ids = ["P0", "P1", "P2", "P3", "P4", "P5"];
    const { passes } = await replayLinePasses(ids, new Set(ids.slice(0, 5)), new Set(), [0]);
    expect(passes[0]!.scanned).toBe(true);
    expect(passes[0]!.ledger?.records.find((record) => record.id === "P5")?.additions).toBeUndefined();
  });

  it("keeps line counts and refused attempts to the profile that asked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
      const provider = base();
      provider.pulls = async () => ({
        ...page([row("P1", "2026-10-01T12:00:00Z")]),
        oldestUpdatedAt: "2026-10-01T12:00:00Z",
        openCount: 0
      });
      let refuse = true;
      const asked: string[] = [];
      provider.lines = async (_identity, batch) => {
        asked.push(...batch);
        if (refuse) throw new Error("GitHub returned 502.");
        return new Map(batch.map((id) => [id, { additions: 5, deletions: 1, changedFiles: 1 }]));
      };
      const { service } = setup(provider);
      const other = { ...scope, profileId: "profile2" };
      const additions = (account: typeof scope) =>
        service.readLedger(account)?.records.find((record) => record.id === "P1")?.additions;
      await service.syncLedger(scope, "automatic", "America/New_York");
      expect(asked).toEqual(["P1"]);
      refuse = false;
      // profile1's refused attempt does not hold back profile2's question …
      await service.syncLedger(other, "automatic", "America/New_York");
      expect(asked).toEqual(["P1", "P1"]);
      expect(additions(other)).toBe(5);
      // … and profile2's answer is not written into profile1's ledger.
      expect(additions(scope)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not take a database failure for GitHub refusing a batch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
      const ids = Array.from({ length: 8 }, (_, i) => `P${i}`);
      const provider = base();
      provider.pulls = async () => ({
        ...page(ids.map((id) => row(id, "2026-10-01T12:00:00Z"))),
        oldestUpdatedAt: "2026-10-01T12:00:00Z",
        openCount: 0
      });
      const lines = vi.fn<NonNullable<ContributionProvider["lines"]>>(async (_identity, batch) =>
        new Map(batch.map((id) => [id, { additions: 5, deletions: 1, changedFiles: 1 }]))
      );
      provider.lines = lines;
      const { service } = setup(provider);
      const update = vi.spyOn(ContributionLedgerStore.prototype, "updateLines").mockImplementation(() => {
        throw new Error("database is locked");
      });
      await service.syncLedger(scope, "automatic", "America/New_York");
      // One request; the failure is not split into single-PR retries.
      expect(lines).toHaveBeenCalledTimes(1);
      update.mockRestore();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

it("retries known SSO repositories without re-reading unrelated merge connections or advancing the cursor", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-10-11T16:00:00Z"));
    const blockedRepo = { ...repo, id: "R2", owner: "blocked-org", ownerId: "O2" };
    const availableAt = "2026-10-10T12:00:00Z";
    let authorized = false;
    const provider = base();
    provider.repositories = async () => page([repo, blockedRepo]);
    provider.pulls = vi.fn<ContributionProvider["pulls"]>(async (_viewer, target) => {
      if (target.id === blockedRepo.id && !authorized)
        throw new ContributionSsoError([{ id: blockedRepo.ownerId, login: blockedRepo.owner }]);
      return {
        ...page([{ ...row(target.id, availableAt), repo: target }]),
        oldestUpdatedAt: availableAt
      };
    });
    const { service } = setup(provider);
    const original = await service.syncLedger(scope, "automatic", "America/New_York");
    expect(original?.records.map(record => record.repo.id)).toEqual([repo.id]);
    expect(original?.blockedRepoIds).toEqual([blockedRepo.id]);
    authorized = true;
    vi.setSystemTime(new Date("2026-10-11T17:00:00Z"));
    vi.mocked(provider.pulls).mockClear();
    const retried = await service.syncLedger(scope, "retry-sso", "America/New_York");
    expect(vi.mocked(provider.pulls).mock.calls.map(call => call[1].id)).toEqual([blockedRepo.id]);
    expect(retried?.records.map(record => record.repo.id).sort()).toEqual([repo.id, blockedRepo.id]);
    expect(retried?.blockedRepoIds).toEqual([]);
    expect(retried?.syncedThrough).toEqual(original?.syncedThrough);
  } finally {
    vi.useRealTimers();
  }
});
