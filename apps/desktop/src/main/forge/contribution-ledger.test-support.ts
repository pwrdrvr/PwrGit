import { afterEach, vi } from "vitest";
import type { ContributionRecord, ContributionRepo } from "@pwrgit/shared";
import { openDatabase, type DB } from "../persistence/db";
import { ContributionService } from "./contribution-service";
import type { ContributionProvider } from "./github/contribution-provider";

export const identity = { id: "U1", login: "sample-user", host: "github.com" };
export const scope = { profileId: "profile1", host: "github.com", viewerId: "U1" };
export const ZONE = "America/New_York";
export const MINUTE = 60_000;
export const START = Date.parse("2026-10-11T16:00:00Z");

export type Merge = {
  id: string;
  repo: number;
  mergedAt: number;
  /** When the API starts returning it. */
  visibleAt: number;
  updatedAt: number;
  byMe: boolean;
};
export type World = {
  repos: ContributionRepo[];
  merges: Merge[];
  calls: Record<string, number>;
  pushedAt: Map<string, number>;
};

export function fakeGitHub(world: World, pageSize = 3): ContributionProvider {
  const visible = (repoId: string) =>
    world.merges
      .filter(
        (merge) =>
          world.repos[merge.repo]!.id === repoId && merge.visibleAt <= Date.now()
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const record = (merge: Merge): ContributionRecord => ({
    id: merge.id,
    repo: world.repos[merge.repo]!,
    number: Number(merge.id.slice(1)),
    mergedAt: new Date(merge.mergedAt).toISOString(),
    mergedBy: merge.byMe ? "U1" : "U9",
    author: "U2"
  });
  const pullPage = (repo: ContributionRepo, cursor: string | null) => {
    const all = visible(repo.id);
    const from = cursor ? Number(cursor) : 0;
    const nodes = all.slice(from, from + pageSize);
    const more = from + pageSize < all.length;
    const last = nodes.at(-1);
    return {
      nodes: nodes.map(record),
      cursor: more ? String(from + pageSize) : null,
      more,
      totalCount: all.length,
      oldestUpdatedAt: last ? new Date(last.updatedAt).toISOString() : null
    };
  };
  const count = (name: string) =>
    (world.calls[name] = (world.calls[name] ?? 0) + 1);
  return {
    verify: async () => (count("verify"), identity),
    repositories: async (_identity, cursor) => {
      count("repositories");
      const from = cursor ? Number(cursor) : 0;
      const nodes = world.repos.slice(from, from + 100);
      const more = from + 100 < world.repos.length;
      return {
        nodes,
        cursor: more ? String(from + 100) : null,
        more,
        totalCount: world.repos.length
      };
    },
    pushedSince: async (_identity, since, cursor) => {
      count("pushedSince");
      // A merge pushes its base branch when it lands; an edit pushes nothing.
      const pushed = new Map<string, number>();
      for (const merge of world.merges)
        if (merge.visibleAt <= Date.now()) {
          const id = world.repos[merge.repo]!.id;
          pushed.set(id, Math.max(pushed.get(id) ?? 0, merge.visibleAt));
        }
      const ordered = world.repos
        .filter((repo) => pushed.has(repo.id))
        .sort((a, b) => pushed.get(b.id)! - pushed.get(a.id)!);
      const from = cursor ? Number(cursor) : 0;
      const slice = ordered.slice(from, from + 100);
      const recent = slice.filter((repo) => pushed.get(repo.id)! >= Date.parse(since));
      const more = from + 100 < ordered.length && recent.length === slice.length;
      return { nodes: recent, cursor: more ? String(from + 100) : null, more };
    },
    organizations: async () => (
      count("organizations"),
      { nodes: ["sample-org"], cursor: null, more: false, totalCount: 1 }
    ),
    pulls: async (_identity, repo, cursor) => (
      count("pulls"),
      pullPage(repo, cursor)
    ),
    firstMergedPages: async (_identity, batch) => (
      count("firstMergedPages"),
      new Map(batch.map((repo) => [repo.id, pullPage(repo, null)]))
    ),
    authored: async () => (
      count("authored"),
      { nodes: [], cursor: null, more: false, totalCount: 0, oldestUpdatedAt: null }
    ),
    timelines: async () => []
  };
}

export function repos(count: number): ContributionRepo[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `R${index}`,
    path: `sample-org/repo-${index}`,
    owner: "sample-org",
    ownerId: "O1",
    ownerKind: "organization" as const,
    archived: false,
    fork: false,
    visibility: "PRIVATE"
  }));
}

const databases: DB[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.useRealTimers();
});

export function ledgerService(provider: ContributionProvider, onPause?: () => void) {
  const db = openDatabase(":memory:");
  databases.push(db);
  db.prepare("INSERT INTO profiles(id,name,email) VALUES(?,?,?)").run(
    "profile1",
    "Sample",
    "sample@example.test"
  );
  const hosts = {
    kindFor: () => ({ kind: "github" as const, source: "auto" as const }),
    isEnabled: () => ({ enabled: true, source: "auto" as const })
  };
  return new ContributionService(db, hosts, () => provider, async () => onPause?.());
}

