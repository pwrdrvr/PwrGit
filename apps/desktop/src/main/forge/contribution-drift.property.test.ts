import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  aggregateAuthorFlow,
  type ContributionEvent,
  type ContributionRecord,
  type ContributionRepo
} from "@pwrgit/shared";
import { combineContributionRecord } from "./contribution-ledger";
import {
  ContributionNodeMissingError,
  ContributionSsoError,
  type ContributionProvider
} from "./github/contribution-provider";
import {
  identity,
  ledgerService,
  MINUTE,
  scope,
  START,
  ZONE
} from "./contribution-ledger.test-support";

type MutableRepo = ContributionRepo & {
  deleted?: boolean;
  external?: boolean;
  pushedAtMs?: number;
};
type MutablePr = {
  id: string;
  repoId: string;
  number: number;
  author: string;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  mergedAt: number | null;
  mergedBy: string | null;
  state: "OPEN" | "CLOSED" | "MERGED";
  events: ContributionEvent[];
  deleted?: boolean;
};

type DriftWorld = {
  repos: MutableRepo[];
  prs: MutablePr[];
  nextRepo: number;
  nextPr: number;
  nextEvent: number;
  failNext: "network" | "sso-pushed" | null;
};

type Mutation =
  | { kind: "authorPr"; repoIdx: number }
  | { kind: "mergePr"; pick: number; byMe: boolean }
  | { kind: "otherMerge"; repoIdx: number; byMe: boolean }
  | { kind: "closePr"; pick: number }
  | { kind: "reopenPr"; pick: number }
  | { kind: "editPr"; pick: number }
  | { kind: "deletePr"; pick: number }
  | { kind: "addRepo" }
  | { kind: "deleteRepo"; pick: number }
  | { kind: "renameRepo"; pick: number }
  | { kind: "pushRepo"; pick: number };

type Interrupt =
  | { kind: "none" }
  | { kind: "cancel"; at: number }
  | { kind: "network"; at: number }
  | { kind: "sso-pushed"; at: number }
  | { kind: "mutate"; at: number; mutation: Mutation }
  | {
      kind: "multiMutate";
      events: { at: number; mutation: Mutation }[];
    };

type Op =
  | { kind: "advance"; minutes: number }
  | { kind: "mutate"; mutation: Mutation }
  | {
      kind: "sync";
      mode: "automatic" | "refresh" | "recheck" | "rebuild";
      interrupt: Interrupt;
    }
  | { kind: "backfill"; days: number; interrupt: Interrupt };

function makeRepo(index: number, external = false): MutableRepo {
  return {
    id: external ? `EXT${index}` : `R${index}`,
    path: external
      ? `external-user/ext-${String(index).padStart(3, "0")}`
      : `sample-org/repo-${String(index).padStart(3, "0")}`,
    owner: external ? "external-user" : "sample-org",
    ownerId: external ? "U_EXT" : "O1",
    ownerKind: external ? "user" : "organization",
    archived: false,
    fork: false,
    visibility: external ? "PUBLIC" : "PRIVATE",
    ...(external ? { external: true } : {})
  };
}

function activeRepos(world: DriftWorld) {
  return world.repos.filter((repo) => !repo.deleted && !repo.external);
}

function allLiveRepos(world: DriftWorld) {
  return world.repos.filter((repo) => !repo.deleted);
}

function repoById(world: DriftWorld, id: string) {
  return world.repos.find((repo) => repo.id === id);
}

function activePrs(world: DriftWorld) {
  return world.prs.filter((pr) => !pr.deleted && !repoById(world, pr.repoId)?.deleted);
}

function applyMutation(world: DriftWorld, mutation: Mutation) {
  const now = Date.now();
  const liveRepos = activeRepos(world);
  if (mutation.kind === "addRepo") {
    world.repos.push(makeRepo(world.nextRepo++));
    return;
  }
  if (!liveRepos.length) return;
  if (mutation.kind === "deleteRepo") {
    if (liveRepos.length <= 1) return;
    liveRepos[mutation.pick % liveRepos.length]!.deleted = true;
    return;
  }
  if (mutation.kind === "renameRepo") {
    const target = liveRepos[mutation.pick % liveRepos.length]!;
    // Toggle prefix so NAME ASC ordering can shift across a page boundary.
    target.path = target.path.includes("zzz-")
      ? `sample-org/aaa-${target.id}`
      : `sample-org/zzz-${target.id}`;
    return;
  }
  if (mutation.kind === "pushRepo") {
    const target = liveRepos[mutation.pick % liveRepos.length]!;
    target.pushedAtMs = Math.max(target.pushedAtMs ?? 0, now);
    return;
  }
  if (mutation.kind === "otherMerge") {
    const repo = liveRepos[mutation.repoIdx % liveRepos.length]!;
    const n = world.nextPr++;
    world.prs.push({
      id: `PR${n}`,
      repoId: repo.id,
      number: n,
      author: "U2",
      createdAt: now - 60_000,
      updatedAt: now,
      closedAt: now,
      mergedAt: now,
      mergedBy: mutation.byMe ? identity.id : "U9",
      state: "MERGED",
      events: []
    });
    repo.pushedAtMs = Math.max(repo.pushedAtMs ?? 0, now);
    return;
  }
  if (mutation.kind === "authorPr") {
    const pool = allLiveRepos(world);
    const repo = pool[mutation.repoIdx % pool.length]!;
    const n = world.nextPr++;
    world.prs.push({
      id: `PR${n}`,
      repoId: repo.id,
      number: n,
      author: identity.id,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      mergedAt: null,
      mergedBy: null,
      state: "OPEN",
      events: []
    });
    return;
  }
  if (mutation.kind === "editPr") {
    const allLive = activePrs(world);
    if (!allLive.length) return;
    const target = allLive[mutation.pick % allLive.length]!;
    target.updatedAt = Math.max(target.updatedAt + 1000, now);
    return;
  }
  const live = activePrs(world).filter((pr) => pr.author === identity.id);
  if (!live.length) return;
  const target = live[mutation.pick % live.length]!;
  if (mutation.kind === "deletePr") {
    target.deleted = true;
    return;
  }
  if (mutation.kind === "closePr" && target.state === "OPEN") {
    const at = Math.max(target.updatedAt + 1000, now);
    target.state = "CLOSED";
    target.closedAt = at;
    target.updatedAt = at;
    target.events.push({
      id: `E${world.nextEvent++}`,
      kind: "closed",
      at: new Date(at).toISOString()
    });
    return;
  }
  if (mutation.kind === "reopenPr" && target.state === "CLOSED") {
    const at = Math.max(target.updatedAt + 1000, now);
    target.state = "OPEN";
    target.closedAt = null;
    target.updatedAt = at;
    target.events.push({
      id: `E${world.nextEvent++}`,
      kind: "reopened",
      at: new Date(at).toISOString()
    });
    return;
  }
  if (mutation.kind === "mergePr" && target.state === "OPEN") {
    const at = Math.max(target.updatedAt + 1000, now);
    target.state = "MERGED";
    target.closedAt = at;
    target.mergedAt = at;
    target.mergedBy = mutation.byMe ? identity.id : "U9";
    target.updatedAt = at;
    const iso = new Date(at).toISOString();
    target.events.push(
      { id: `E${world.nextEvent++}`, kind: "closed", at: iso },
      { id: `E${world.nextEvent++}`, kind: "merged", at: iso }
    );
    const repo = repoById(world, target.repoId);
    if (repo) repo.pushedAtMs = Math.max(repo.pushedAtMs ?? 0, at);
  }
}

function driftProvider(world: DriftWorld): ContributionProvider {
  const PAGE = 2;
  const maybeFail = (stage: "network" | "sso-pushed") => {
    if (world.failNext === "network") {
      world.failNext = null;
      throw new Error(
        "GitHub analytics read failed. Check CLI sign-in, SSO authorization, repository access and rate limits, then resume."
      );
    }
    if (stage === "sso-pushed" && world.failNext === "sso-pushed") {
      world.failNext = null;
      throw new ContributionSsoError([{ id: "O1", login: "sample-org" }]);
    }
  };
  const toRecord = (pr: MutablePr): ContributionRecord => {
    const repo = repoById(world, pr.repoId)!;
    const { deleted: _deleted, external: _external, pushedAtMs: _pushedAtMs, ...cleanRepo } = repo;
    return {
      id: pr.id,
      repo: cleanRepo,
      number: pr.number,
      mergedAt: pr.mergedAt === null ? null : new Date(pr.mergedAt).toISOString(),
      mergedBy: pr.mergedBy,
      author: pr.author,
      ...(pr.author === identity.id
        ? {
            lifecycle: {
              createdAt: new Date(pr.createdAt).toISOString(),
              updatedAt: new Date(pr.updatedAt).toISOString(),
              closedAt:
                pr.closedAt === null ? null : new Date(pr.closedAt).toISOString(),
              state: pr.state,
              events: [],
              complete: false,
              cursor: null
            }
          }
        : {})
    };
  };
  const mergedPage = (repo: ContributionRepo, cursor: string | null) => {
    const live = repoById(world, repo.id);
    if (!live || live.deleted)
      throw new ContributionNodeMissingError(
        "GitHub repository identity changed or access was lost."
      );
    const all = activePrs(world)
      .filter((pr) => pr.repoId === repo.id && pr.mergedAt !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    let start = 0;
    if (cursor) {
      const [ts, id] = JSON.parse(cursor) as [number, string];
      start = all.findIndex(
        (pr) => pr.updatedAt < ts || (pr.updatedAt === ts && pr.id < id)
      );
      if (start < 0) start = all.length;
    }
    const slice = all.slice(start, start + PAGE);
    const more = start + PAGE < all.length;
    const last = slice.at(-1);
    return {
      nodes: slice.map(toRecord),
      cursor: more && last ? JSON.stringify([last.updatedAt, last.id]) : null,
      more,
      totalCount: all.length,
      oldestUpdatedAt: last ? new Date(last.updatedAt).toISOString() : null
    };
  };
  return {
    verify: async () => identity,
    repositories: async (_identity, cursor) => {
      maybeFail("network");
      const all = activeRepos(world).sort(
        (a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id)
      );
      let start = 0;
      if (cursor) {
        const [path, id] = JSON.parse(cursor) as [string, string];
        start = all.findIndex(
          (repo) =>
            repo.path.localeCompare(path) > 0 ||
            (repo.path === path && repo.id.localeCompare(id) > 0)
        );
        if (start < 0) start = all.length;
      }
      const slice = all.slice(start, start + PAGE);
      const more = start + PAGE < all.length;
      const last = slice.at(-1);
      return {
        nodes: slice.map(({ deleted: _deleted, external: _external, pushedAtMs: _pushedAtMs, ...clean }) => clean),
        cursor: more && last ? JSON.stringify([last.path, last.id]) : null,
        more,
        totalCount: all.length
      };
    },
    pushedSince: async (_identity, since, cursor) => {
      maybeFail("sso-pushed");
      const pushed = new Map<string, number>();
      for (const repo of activeRepos(world)) {
        if (repo.pushedAtMs !== undefined) pushed.set(repo.id, repo.pushedAtMs);
      }
      for (const pr of activePrs(world)) {
        if (pr.mergedAt !== null && !repoById(world, pr.repoId)?.external) {
          pushed.set(
            pr.repoId,
            Math.max(pushed.get(pr.repoId) ?? 0, pr.mergedAt)
          );
        }
      }
      const ordered = activeRepos(world)
        .filter((repo) => pushed.has(repo.id))
        .sort(
          (a, b) =>
            pushed.get(b.id)! - pushed.get(a.id)! || a.id.localeCompare(b.id)
        );
      let start = 0;
      if (cursor) {
        const [ts, id] = JSON.parse(cursor) as [number, string];
        start = ordered.findIndex(
          (repo) =>
            pushed.get(repo.id)! < ts ||
            (pushed.get(repo.id)! === ts && repo.id.localeCompare(id) > 0)
        );
        if (start < 0) start = ordered.length;
      }
      const slice = ordered.slice(start, start + PAGE);
      const recent = slice.filter(
        (repo) => pushed.get(repo.id)! >= Date.parse(since)
      );
      const more =
        start + PAGE < ordered.length && recent.length === slice.length;
      const last = recent.at(-1);
      return {
        nodes: recent.map(({ deleted: _deleted, external: _external, pushedAtMs: _pushedAtMs, ...clean }) => clean),
        cursor:
          more && last ? JSON.stringify([pushed.get(last.id)!, last.id]) : null,
        more
      };
    },
    organizations: async () => {
      maybeFail("network");
      return { nodes: ["sample-org"], cursor: null, more: false, totalCount: 1 };
    },
    pulls: async (_identity, repo, cursor) => {
      maybeFail("network");
      return mergedPage(repo, cursor);
    },
    firstMergedPages: async (_identity, batch) => {
      maybeFail("network");
      return new Map(batch.map((repo) => [repo.id, mergedPage(repo, null)]));
    },
    authored: async (_identity, cursor, _signal, recentFirst = false) => {
      maybeFail("network");
      const all = activePrs(world)
        .filter((pr) => pr.author === identity.id)
        .sort((a, b) =>
          recentFirst
            ? b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)
            : b.createdAt - a.createdAt || b.id.localeCompare(a.id)
        );
      let start = 0;
      if (cursor) {
        const [mode, ts, id] = JSON.parse(cursor) as [string, number, string];
        if (mode !== (recentFirst ? "upd" : "cre"))
          throw new Error("Mismatched cursor ordering");
        start = all.findIndex((pr) => {
          const val = recentFirst ? pr.updatedAt : pr.createdAt;
          return val < ts || (val === ts && pr.id < id);
        });
        if (start < 0) start = all.length;
      }
      const slice = all.slice(start, start + PAGE);
      const more = start + PAGE < all.length;
      const last = slice.at(-1);
      const oldestUpdatedAt = slice.length
        ? new Date(
            slice.reduce((min, pr) => Math.min(min, pr.updatedAt), Infinity)
          ).toISOString()
        : null;
      return {
        nodes: slice.map(toRecord),
        cursor:
          more && last
            ? JSON.stringify([
                recentFirst ? "upd" : "cre",
                recentFirst ? last.updatedAt : last.createdAt,
                last.id
              ])
            : null,
        more,
        totalCount: all.length,
        ...(recentFirst ? { oldestUpdatedAt } : {})
      };
    },
    timelines: async (_identity, records) => {
      maybeFail("network");
      return records.map((record) => {
        const pr = world.prs.find((item) => item.id === record.id);
        if (!pr || pr.deleted || repoById(world, pr.repoId)?.deleted)
          throw new ContributionNodeMissingError(
            "PR lifecycle identity could not be resolved."
          );
        const from = record.lifecycle?.cursor
          ? Number(record.lifecycle.cursor)
          : 0;
        const remaining = pr.events.slice(from);
        const slice = remaining.slice(0, PAGE);
        const more = from + PAGE < pr.events.length;
        return {
          id: pr.id,
          events: slice,
          cursor: more ? String(from + PAGE) : null,
          more,
          filteredCount: remaining.length
        };
      });
    }
  };
}

function seedWorld(): DriftWorld {
  const world: DriftWorld = {
    repos: [makeRepo(0), makeRepo(1), makeRepo(2), makeRepo(3), makeRepo(0, true)],
    prs: [],
    nextRepo: 4,
    nextPr: 1,
    nextEvent: 1,
    failNext: null
  };
  for (let i = 0; i < 6; i++) {
    const createdAt = START - (20 - i * 3) * 86_400_000;
    const merged = i % 2 === 0;
    const mergedAt = merged ? createdAt + 3_600_000 : null;
    const iso = mergedAt ? new Date(mergedAt).toISOString() : null;
    const repoId = i === 5 ? "EXT0" : `R${i % 4}`;
    // Give one open PR 3 historical events so multi-page timelines are exercised immediately.
    const multiEvents: ContributionEvent[] =
      i === 1
        ? [
            { id: `E${world.nextEvent++}`, kind: "closed", at: new Date(createdAt + 60_000).toISOString() },
            { id: `E${world.nextEvent++}`, kind: "reopened", at: new Date(createdAt + 120_000).toISOString() },
            { id: `E${world.nextEvent++}`, kind: "closed", at: new Date(createdAt + 180_000).toISOString() },
            { id: `E${world.nextEvent++}`, kind: "reopened", at: new Date(createdAt + 240_000).toISOString() }
          ]
        : [];
    world.prs.push({
      id: `PR${world.nextPr++}`,
      repoId,
      number: i + 1,
      author: identity.id,
      createdAt,
      updatedAt: mergedAt ?? (i === 1 ? createdAt + 240_000 : createdAt),
      closedAt: mergedAt,
      mergedAt,
      mergedBy: merged ? identity.id : null,
      state: merged ? "MERGED" : "OPEN",
      events: iso
        ? [
            { id: `E${world.nextEvent++}`, kind: "closed", at: iso },
            { id: `E${world.nextEvent++}`, kind: "merged", at: iso }
          ]
        : multiEvents
    });
  }
  return world;
}

async function replayDrift(ops: Op[]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const world = seedWorld();
  let activeInterrupt: Interrupt = { kind: "none" };
  let step = 0;
  const service = ledgerService(driftProvider(world), () => {
    step++;
    if (activeInterrupt.kind === "cancel" && step === activeInterrupt.at) {
      activeInterrupt = { kind: "none" };
      void service.cancelLedger(scope);
    } else if (activeInterrupt.kind === "network" && step === activeInterrupt.at) {
      activeInterrupt = { kind: "none" };
      world.failNext = "network";
    } else if (
      activeInterrupt.kind === "sso-pushed" &&
      step === activeInterrupt.at
    ) {
      activeInterrupt = { kind: "none" };
      world.failNext = "sso-pushed";
    } else if (activeInterrupt.kind === "mutate" && step === activeInterrupt.at) {
      const m = activeInterrupt.mutation;
      activeInterrupt = { kind: "none" };
      vi.setSystemTime(Date.now() + 2_000);
      applyMutation(world, m);
    } else if (activeInterrupt.kind === "multiMutate") {
      const match = activeInterrupt.events.find((item) => item.at === step);
      if (match) {
        activeInterrupt = {
          kind: "multiMutate",
          events: activeInterrupt.events.filter((item) => item !== match)
        };
        vi.setSystemTime(Date.now() + 2_000);
        applyMutation(world, match.mutation);
      }
    }
  });

  for (const op of ops) {
    if (op.kind === "advance") {
      vi.setSystemTime(Date.now() + op.minutes * MINUTE);
    } else if (op.kind === "mutate") {
      applyMutation(world, op.mutation);
    } else if (op.kind === "backfill") {
      activeInterrupt = op.interrupt;
      step = 0;
      world.failNext = null;
      const now = Date.now();
      await service.syncLedger(scope, "backfill", ZONE, {
        start: new Date(now - op.days * 86_400_000).toISOString(),
        end: new Date(now).toISOString()
      });
      activeInterrupt = { kind: "none" };
      world.failNext = null;
    } else {
      activeInterrupt = op.interrupt;
      step = 0;
      world.failNext = null;
      await service.syncLedger(scope, op.mode, ZONE);
      activeInterrupt = { kind: "none" };
      world.failNext = null;
    }
  }

  // After all chaos settles, a single Resume / Refresh (mode: "refresh") MUST
  // recover and converge (no poisoned checkpoint, no lingering sync issues).
  // If an SSO refusal occurred earlier, follow up with retry-sso to confirm
  // recovery from pushedSince SSO errors too.
  const hadSso = ops.some(
    (op) =>
      (op.kind === "sync" || op.kind === "backfill") &&
      op.interrupt.kind === "sso-pushed"
  );
  vi.setSystemTime(Date.now() + 5 * MINUTE);
  let settled = await service.syncLedger(scope, "refresh", ZONE);
  expect(settled, "settled ledger exists").not.toBeNull();
  expect(
    settled!.issues,
    `no lingering issues: ${JSON.stringify(settled!.issues)}`
  ).toEqual([]);
  expect(settled!.accessibleComplete).toBe(true);
  expect(settled!.syncedThrough).toBe(new Date(Date.now()).toISOString());
  if (hadSso && settled!.blockedOrganizations.length) {
    settled = await service.syncLedger(scope, "retry-sso", ZONE);
    expect(settled!.issues).toEqual([]);
    expect(settled!.blockedOrganizations).toEqual([]);
  }
  const deletedWithSavedRecords = world.repos.filter(
    (repo) =>
      repo.deleted &&
      settled!.records.some(
        (record) =>
          record.repo.id === repo.id && record.repo.source === "affiliated"
      )
  ).length;
  if (deletedWithSavedRecords === 0) {
    expect(settled!.lostRepoCount).toBe(0);
    expect(settled!.status, "converged to complete after Resume/Refresh").toBe(
      "complete"
    );
  } else {
    expect(settled!.lostRepoCount).toBeLessThanOrEqual(deletedWithSavedRecords);
    expect(settled!.status).toBe(
      settled!.lostRepoCount > 0 ? "partial" : "complete"
    );
  }

  // Oracle: every active merge by viewer in coverage is saved, and open PR flow matches world.
  const inCoverage = (at: number) =>
    settled!.coverage.some(
      (range) => Date.parse(range.start) <= at && at < Date.parse(range.end)
    );
  const expectedMerged = activePrs(world)
    .filter(
      (pr) =>
        pr.mergedAt !== null &&
        pr.mergedBy === identity.id &&
        inCoverage(pr.mergedAt)
    )
    .map((pr) => pr.id)
    .sort();
  const savedMerged = settled!.records
    .filter(
      (row) =>
        row.mergedAt !== null &&
        row.mergedBy === identity.id &&
        inCoverage(Date.parse(row.mergedAt)) &&
        !world.prs.find((pr) => pr.id === row.id)?.deleted &&
        !repoById(world, row.repo.id)?.deleted
    )
    .map((row) => row.id)
    .sort();
  expect(savedMerged, "saved merges match active world merges").toEqual(expectedMerged);

  // Author flow oracle: open PR count at syncedThrough matches live open authored PRs
  // (excluding any deleted PRs/repos whose historical records may remain in the ledger).
  const activeRecords = settled!.records.filter(
    (row) =>
      !world.prs.find((pr) => pr.id === row.id)?.deleted &&
      !repoById(world, row.repo.id)?.deleted
  );
  const flow = aggregateAuthorFlow(activeRecords, identity.id, {
    start: settled!.coveredFrom!,
    end: settled!.syncedThrough!,
    timezone: "UTC",
    startDate: settled!.coveredFrom!.slice(0, 10),
    endDate: settled!.syncedThrough!.slice(0, 10)
  });
  expect(flow.complete, "author flow lifecycles are complete").toBe(true);
  const expectedOpen = activePrs(world).filter(
    (pr) => pr.author === identity.id && pr.state === "OPEN"
  ).length;
  expect(flow.ending, "open PR count matches live world").toBe(expectedOpen);
}

const mutationArb: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({ kind: fc.constant("authorPr" as const), repoIdx: fc.nat(10) }),
  fc.record({
    kind: fc.constant("mergePr" as const),
    pick: fc.nat(10),
    byMe: fc.boolean()
  }),
  fc.record({
    kind: fc.constant("otherMerge" as const),
    repoIdx: fc.nat(10),
    byMe: fc.boolean()
  }),
  fc.record({ kind: fc.constant("closePr" as const), pick: fc.nat(10) }),
  fc.record({ kind: fc.constant("reopenPr" as const), pick: fc.nat(10) }),
  fc.record({ kind: fc.constant("editPr" as const), pick: fc.nat(10) }),
  fc.record({ kind: fc.constant("deletePr" as const), pick: fc.nat(10) }),
  fc.record({ kind: fc.constant("addRepo" as const) }),
  fc.record({ kind: fc.constant("deleteRepo" as const), pick: fc.nat(10) }),
  fc.record({ kind: fc.constant("renameRepo" as const), pick: fc.nat(10) }),
  fc.record({ kind: fc.constant("pushRepo" as const), pick: fc.nat(10) })
);

const interruptArb: fc.Arbitrary<Interrupt> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ kind: "none" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("cancel" as const),
      at: fc.integer({ min: 1, max: 14 })
    })
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("network" as const),
      at: fc.integer({ min: 1, max: 14 })
    })
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("sso-pushed" as const),
      at: fc.integer({ min: 1, max: 4 })
    })
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("mutate" as const),
      at: fc.integer({ min: 1, max: 14 }),
      mutation: mutationArb
    })
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("multiMutate" as const),
      events: fc.array(
        fc.record({
          at: fc.integer({ min: 1, max: 16 }),
          mutation: mutationArb
        }),
        { minLength: 2, maxLength: 4 }
      )
    })
  }
);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      minutes: fc.oneof(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 60, max: 2_000 })
      )
    })
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("mutate" as const),
      mutation: mutationArb
    })
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("sync" as const),
      mode: fc.constantFrom(
        "automatic" as const,
        "refresh" as const,
        "recheck" as const,
        "rebuild" as const
      ),
      interrupt: interruptArb
    })
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("backfill" as const),
      days: fc.integer({ min: 30, max: 180 }),
      interrupt: interruptArb
    })
  }
);

describe("contribution ledger drift and recovery model", () => {
  it("always converges to a complete, accurate ledger after Resume/Refresh despite mid-pass drift, network failures, and suspend/resume", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 8 }), replayDrift),
      { numRuns: Number(process.env["PWRGIT_PROPERTY_RUNS"] ?? 40) }
    );
  }, 30_000);

  it("reconciles an interrupted authored inventory checkpoint via head-splice when new PRs arrive during sleep/offline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const world = seedWorld();
    // Add 14 older authored PRs so authoredInventory spans 10 pages (20 PRs, PAGE=2).
    for (let i = 0; i < 14; i++) {
      vi.setSystemTime(Date.now() + MINUTE);
      applyMutation(world, { kind: "authorPr", repoIdx: i });
    }
    const base = driftProvider(world);
    let fullAuthoredCalls = 0;
    const provider: ContributionProvider = {
      ...base,
      authored: async (viewer, cursor, signal, recentFirst) => {
        if (!recentFirst) fullAuthoredCalls++;
        return base.authored(viewer, cursor, signal, recentFirst);
      }
    };
    let step = 0;
    const service = ledgerService(provider, () => {
      step++;
      // Fail on network after repos (2) + orgs (1) + 9 pages of authored (18 of 20 PRs).
      if (step === 13) world.failNext = "network";
    });
    const partial = await service.syncLedger(scope, "automatic", ZONE);
    expect(partial?.status).toBe("partial");
    expect(partial?.coverage).toEqual([]);
    expect(partial?.accessibleComplete).toBe(false);

    // While laptop is asleep / offline, 2 new PRs are authored (totalCount 20 -> 22).
    vi.setSystemTime(Date.now() + 30 * MINUTE);
    applyMutation(world, { kind: "authorPr", repoIdx: 0 });
    vi.setSystemTime(Date.now() + MINUTE);
    applyMutation(world, { kind: "authorPr", repoIdx: 1 });

    // Clicking Resume (mode: "refresh") MUST reconcile head and complete without
    // re-reading all 11 pages from scratch!
    fullAuthoredCalls = 0;
    step = 100; // disable network failure
    const resumed = await service.syncLedger(scope, "refresh", ZONE);
    expect(resumed?.status).toBe("complete");
    expect(resumed?.issues).toEqual([]);
    expect(resumed?.accessibleComplete).toBe(true);
    expect(resumed?.coverage.length).toBeGreaterThan(0);
    expect(resumed?.syncedThrough).toBe(new Date(Date.now()).toISOString());
    // Head-splice: 1 drifted probe + 2 head pages + 1 final page = 4 full calls,
    // preserving the 9 already-walked pages instead of re-reading all 11 pages.
    expect(fullAuthoredCalls).toBe(4);
  });

  it("recovers when an authored PR is deleted mid-pass (totalCount decreases)", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 5,
          mutation: { kind: "deletePr", pick: 0 }
        }
      }
    ]));

  it("recovers when a repository is renamed across a NAME ASC page boundary mid-pass", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 2,
          mutation: { kind: "renameRepo", pick: 0 }
        }
      }
    ]));

  it("recovers when a repository is deleted between discovery and pulls collection", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 7,
          mutation: { kind: "deleteRepo", pick: 0 }
        }
      }
    ]));

  it("tolerates an open authored PR being merged after authored inventory and before timelines", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 8,
          mutation: { kind: "mergePr", pick: 1, byMe: true }
        }
      }
    ]));

  it("recovers when a multi-page PR timeline grows between page 1 and page 2", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 12,
          mutation: { kind: "closePr", pick: 1 }
        }
      }
    ]));

  it("recovers when an authored PR is deleted between authored inventory and timelines", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 8,
          mutation: { kind: "deletePr", pick: 1 }
        }
      }
    ]));

  it("does not pass a pushedSince cursor into repositories() after a pushedSince SSO refusal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const world = seedWorld();
    const base = driftProvider(world);
    const repoCursors: (string | null)[] = [];
    const provider: ContributionProvider = {
      ...base,
      repositories: async (viewer, cursor, signal) => {
        repoCursors.push(cursor);
        return base.repositories(viewer, cursor, signal);
      }
    };
    let step = 0;
    let injectSso = false;
    const service = ledgerService(provider, () => {
      step++;
      if (injectSso && step === 2) world.failNext = "sso-pushed";
    });
    // Complete initial pass so subsequent top-up uses pushedSince (recentOnly).
    await service.syncLedger(scope, "automatic", ZONE);
    vi.setSystemTime(Date.now() + 20 * MINUTE);
    applyMutation(world, { kind: "otherMerge", repoIdx: 0, byMe: true });
    vi.setSystemTime(Date.now() + MINUTE);
    applyMutation(world, { kind: "otherMerge", repoIdx: 1, byMe: true });
    vi.setSystemTime(Date.now() + MINUTE);
    applyMutation(world, { kind: "otherMerge", repoIdx: 2, byMe: true });

    repoCursors.length = 0;
    step = 0;
    injectSso = true;
    const partial = await service.syncLedger(scope, "automatic", ZONE);
    expect(partial?.status).toBe("partial");
    expect(partial?.blockedOrganizations).toEqual([{ id: "O1", login: "sample-org" }]);
    // repositories() MUST NOT have been called with a pushedSince cursor!
    expect(repoCursors).toEqual([]);
  });

  it("resuming an interrupted pushedSince pass does not miss a repo pushed ahead of its saved cursor", () =>
    replayDrift([
      { kind: "sync", mode: "automatic", interrupt: { kind: "none" } },
      { kind: "advance", minutes: 30 },
      { kind: "mutate", mutation: { kind: "otherMerge", repoIdx: 0, byMe: true } },
      { kind: "advance", minutes: 30 },
      { kind: "mutate", mutation: { kind: "otherMerge", repoIdx: 1, byMe: true } },
      { kind: "advance", minutes: 30 },
      { kind: "mutate", mutation: { kind: "otherMerge", repoIdx: 2, byMe: true } },
      { kind: "advance", minutes: 10 },
      { kind: "sync", mode: "automatic", interrupt: { kind: "network", at: 2 } },
      { kind: "advance", minutes: 30 },
      { kind: "mutate", mutation: { kind: "pushRepo", pick: 0 } }
    ]));

  it("explicit rebuild starts from scratch instead of resuming a previous interrupted rebuild checkpoint", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const world = seedWorld();
    const base = driftProvider(world);
    const authoredCursors: (string | null)[] = [];
    const provider: ContributionProvider = {
      ...base,
      authored: async (viewer, cursor, signal, recentFirst) => {
        authoredCursors.push(cursor);
        return base.authored(viewer, cursor, signal, recentFirst);
      }
    };
    let step = 0;
    const service = ledgerService(provider, () => {
      step++;
      if (step === 5) world.failNext = "network";
    });
    const partial = await service.syncLedger(scope, "rebuild", ZONE);
    expect(partial?.status).toBe("partial");
    expect(authoredCursors.length).toBeGreaterThan(0);

    // Explicitly invoking rebuild again must start from cursor=null, not resume the old cursor.
    authoredCursors.length = 0;
    step = 100;
    const rebuilt = await service.syncLedger(scope, "rebuild", ZONE);
    expect(rebuilt?.status).toBe("complete");
    expect(authoredCursors[0]).toBeNull();
  });

  it("preserves backfill mode and requested window when a resumed backfill hits drift", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const world = seedWorld();
    // Seed an older merge 150 days before START (outside initial 90-day window).
    const oldAt = START - 150 * 86_400_000;
    world.prs.push({
      id: "PR_OLD_BACKFILL",
      repoId: "R0",
      number: 999,
      author: "U2",
      createdAt: oldAt - 60_000,
      updatedAt: oldAt,
      closedAt: oldAt,
      mergedAt: oldAt,
      mergedBy: identity.id,
      state: "MERGED",
      events: []
    });
    let step = 0;
    let interruptMode: "none" | "network" | "deleteRepo" = "none";
    const service = ledgerService(driftProvider(world), () => {
      step++;
      if (interruptMode === "network" && step === 5) world.failNext = "network";
      if (interruptMode === "deleteRepo" && step === 1) {
        interruptMode = "none";
        applyMutation(world, { kind: "deleteRepo", pick: 3 });
      }
    });
    const initial = await service.syncLedger(scope, "automatic", ZONE);
    expect(initial?.status).toBe("complete");
    expect(initial?.records.some((r) => r.id === "PR_OLD_BACKFILL")).toBe(false);

    // Start a 180-day backfill and interrupt it mid-way with bad wifi.
    const backfillStart = new Date(START - 180 * 86_400_000).toISOString();
    const backfillEnd = new Date(START).toISOString();
    step = 0;
    interruptMode = "network";
    const partial = await service.syncLedger(scope, "backfill", ZONE, {
      start: backfillStart,
      end: backfillEnd
    });
    expect(partial?.status).toBe("partial");

    // Resume via Refresh 20 minutes later (after a new merge landed at +15m) while R3
    // disappears (triggering staleCheckpoint restart). The drift retry MUST
    // preserve backfill mode AND still run the Refresh follow-up up to now!
    vi.setSystemTime(Date.now() + 15 * MINUTE);
    applyMutation(world, { kind: "otherMerge", repoIdx: 0, byMe: true });
    const latestMergeId = world.prs.at(-1)!.id;
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    step = 0;
    interruptMode = "deleteRepo";
    const resumed = await service.syncLedger(scope, "refresh", ZONE);
    expect(resumed?.issues).toEqual([]);
    expect(resumed?.accessibleComplete).toBe(true);
    expect(resumed?.records.some((r) => r.id === "PR_OLD_BACKFILL")).toBe(true);
    expect(resumed!.coveredFrom! <= backfillStart).toBe(true);
    expect(resumed?.syncedThrough).toBe(new Date(Date.now()).toISOString());
    expect(resumed?.records.some((r) => r.id === latestMergeId)).toBe(true);
  });

  it("recovers from a same-second merge between authored inventory and timelines", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const world = seedWorld();
    // Create an OPEN PR right at START (updatedAt === START).
    applyMutation(world, { kind: "authorPr", repoIdx: 0 });
    const openPr = world.prs.at(-1)!;
    let step = 0;
    let mergedSameSecond = false;
    const service = ledgerService(driftProvider(world), () => {
      step++;
      // After authored inventory reads openPr at updatedAt === START, merge it
      // at the EXACT SAME timestamp (same 1-second GitHub resolution) before timelines().
      if (!mergedSameSecond && step === 7) {
        mergedSameSecond = true;
        const iso = new Date(openPr.updatedAt).toISOString();
        openPr.state = "MERGED";
        openPr.closedAt = openPr.updatedAt;
        openPr.mergedAt = openPr.updatedAt;
        openPr.mergedBy = identity.id;
        openPr.events.push(
          { id: `E${world.nextEvent++}`, kind: "closed", at: iso },
          { id: `E${world.nextEvent++}`, kind: "merged", at: iso }
        );
      }
    });
    const result = await service.syncLedger(scope, "automatic", ZONE);
    expect(result?.status).toBe("complete");
    expect(result?.issues).toEqual([]);
    expect(result?.records.find((r) => r.id === openPr.id)?.mergedAt).not.toBeNull();
  });

  it("never downgrades or orphans completed PR lifecycles when an interrupted rebuild is superseded by recheck", () =>
    replayDrift([
      {
        kind: "sync",
        mode: "automatic",
        interrupt: {
          kind: "mutate",
          at: 1,
          mutation: { kind: "reopenPr", pick: 0 }
        }
      },
      {
        kind: "backfill",
        days: 91,
        interrupt: {
          kind: "mutate",
          at: 1,
          mutation: { kind: "editPr", pick: 0 }
        }
      },
      { kind: "sync", mode: "rebuild", interrupt: { kind: "cancel", at: 1 } },
      { kind: "sync", mode: "automatic", interrupt: { kind: "network", at: 7 } },
      {
        kind: "sync",
        mode: "recheck",
        interrupt: { kind: "sso-pushed", at: 1 }
      },
      { kind: "advance", minutes: 1 }
    ]));

  it("resuming an interrupted pass with non-null prCursor does not lose a non-authored merge edited while paused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const world = seedWorld();
    // Seed 3 merged PRs by another author (merged by viewer) in R0 (PAGE=2 -> 2 pages).
    for (let i = 0; i < 3; i++) {
      const mergedAt = START - (5 + i) * 86_400_000;
      world.prs.push({
        id: `OTHER_M${i}`,
        repoId: "R0",
        number: 500 + i,
        author: "U2",
        createdAt: mergedAt - 60_000,
        updatedAt: mergedAt,
        closedAt: mergedAt,
        mergedAt,
        mergedBy: identity.id,
        state: "MERGED",
        events: []
      });
    }
    let step = 0;
    const service = ledgerService(driftProvider(world), () => {
      step++;
      // repos (2) + orgs (1) + authored (3) + R0 pulls page 1 (1) = 7; fail on R0 pulls page 2 (step 8).
      if (step === 8) world.failNext = "network";
    });
    const partial = await service.syncLedger(scope, "automatic", ZONE);
    expect(partial?.status).toBe("partial");
    expect(partial?.records.some((r) => r.id === "OTHER_M2")).toBe(false);

    // While paused, OTHER_M2 (which was on page 2 behind prCursor) gets edited,
    // moving its updatedAt to the front of UPDATED_AT DESC!
    vi.setSystemTime(Date.now() + 20 * MINUTE);
    const edited = world.prs.find((pr) => pr.id === "OTHER_M2")!;
    edited.updatedAt = Date.now();

    step = 100;
    const resumed = await service.syncLedger(scope, "refresh", ZONE);
    expect(resumed?.status).toBe("complete");
    expect(resumed?.records.some((r) => r.id === "OTHER_M2")).toBe(true);
  });

  it("combineContributionRecord prefers newer incomplete lifecycles over stale complete ones and rejects older complete lifecycles", () => {
    const repo = makeRepo(0);
    const baseRecord: ContributionRecord = {
      id: "PR_LIFECYCLE",
      repo,
      number: 42,
      mergedAt: null,
      mergedBy: null,
      author: identity.id,
      lifecycle: {
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-05T00:00:00Z",
        closedAt: null,
        state: "OPEN",
        events: [],
        complete: true,
        cursor: null
      }
    };
    const newerIncomplete: ContributionRecord = {
      ...baseRecord,
      mergedAt: "2026-10-10T00:00:00Z",
      mergedBy: identity.id,
      lifecycle: {
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-10T00:00:00Z",
        closedAt: "2026-10-10T00:00:00Z",
        state: "MERGED",
        events: [],
        complete: false,
        cursor: null
      }
    };
    const forward = combineContributionRecord(baseRecord, newerIncomplete);
    expect(forward.lifecycle?.updatedAt).toBe("2026-10-10T00:00:00Z");
    expect(forward.lifecycle?.complete).toBe(false);

    // An older complete snapshot must not overwrite a newer incomplete lifecycle.
    const backward = combineContributionRecord(newerIncomplete, baseRecord);
    expect(backward.lifecycle?.updatedAt).toBe("2026-10-10T00:00:00Z");
    expect(backward.lifecycle?.complete).toBe(false);
  });
});
