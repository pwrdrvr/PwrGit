import { afterEach, expect, it, vi } from "vitest";
import {
  fakeGitHub,
  ledgerService,
  repos,
  scope,
  START,
  ZONE,
  type World
} from "./contribution-ledger.test-support";

afterEach(() => vi.useRealTimers());

/** Requests made by a top-up five minutes after a full pass. */
async function topUp(repoCount: number, pushedRepos: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const world: World = { repos: repos(repoCount), merges: [], calls: {}, pushedAt: new Map() };
  const service = ledgerService(fakeGitHub(world));
  await service.syncLedger(scope, "automatic", ZONE);
  vi.setSystemTime(START + 5 * 60_000);
  for (let index = 0; index < pushedRepos; index++)
    world.merges.push({
      id: `P${index}`,
      repo: index,
      mergedAt: Date.now() - 60_000,
      visibleAt: Date.now(),
      updatedAt: Date.now(),
      byMe: true
    });
  world.calls = {};
  const ledger = await service.syncLedger(scope, "automatic", ZONE);
  expect(ledger?.records).toHaveLength(pushedRepos);
  return world.calls;
}

// Before: a top-up listed the whole inventory (1 request per 100 repos) and
// read a first merged page for every repo (1 per 20), so 50 → 7 requests and
// 800 → 51. A top-up now lists repositories pushed since its start and reads
// only those.
it("a top-up's request count follows the repositories that changed, not the inventory size", async () => {
  const total = (calls: Record<string, number>) =>
    Object.values(calls).reduce((sum, value) => sum + value, 0);
  const small = await topUp(50, 0);
  const large = await topUp(800, 0);
  expect(total(large)).toBe(total(small));
  expect(total(large)).toBeLessThanOrEqual(3);
  expect(large["repositories"] ?? 0).toBe(0);
  const changed = await topUp(800, 3);
  expect(changed["pulls"] ?? 0).toBe(0);
  expect(changed["firstMergedPages"]).toBe(1);
});
