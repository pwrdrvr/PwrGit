import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { openDatabase } from "../persistence/db";
import { fakeGitHub, identity, ledgerService, repos, scope, START, ZONE } from "./contribution-ledger.test-support";
import { ContributionService } from "./contribution-service";

async function replay(blocked: "active" | "queued", action: "cancel" | "clear", restarts: number) {
  const db = openDatabase(":memory:");
  db.exec(`INSERT INTO profiles(id,name,email) VALUES
    ('profile1','One','one@example.test'), ('profile2','Two','two@example.test')`);
  const other = { ...scope, profileId: "profile2" };
  const provider = fakeGitHub({ repos: repos(1), merges: [], calls: {}, pushedAt: new Map() });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  provider.verify = async (signal) => {
    if (++calls === 1) {
      started();
      await gate;
      if (restarts > 1) signal.throwIfAborted();
    }
    return identity;
  };
  const service = new ContributionService(db, {
    kindFor: () => ({ kind: "github", source: "auto" }),
    isEnabled: () => ({ enabled: true, source: "auto" })
  }, () => provider, async () => {});
  try {
    const sync = () => service.syncLedger(scope, "refresh", ZONE);
    const first = service.syncLedger(blocked === "active" ? scope : other, "refresh", ZONE);
    await ready;
    let current = blocked === "active" ? first : sync();
    const cancelled: Promise<unknown>[] = [];
    for (let i = 0; i < restarts; i++) {
      const previous = current;
      const stop = action === "clear" ? service.clearLedger(scope) : service.cancelLedger(scope);
      cancelled.push(previous, stop);
      // Observe one event loop turn with the unrelated provider still blocked.
      if (blocked === "queued" || i > 0) {
        let finished = false;
        void Promise.allSettled([previous, stop]).then(() => { finished = true; });
        await setImmediate();
        expect(finished).toBe(true);
      }
      current = sync();
      expect(current).not.toBe(previous);
      expect(sync()).toBe(current);
    }
    expect(calls).toBe(1);
    release();
    const results = await Promise.all(cancelled);
    expect(results[0]).toBeNull();
    if (blocked === "queued") expect((await first)?.accessibleComplete).toBe(true);
    expect((await current)?.accessibleComplete).toBe(true);
    expect(calls).toBe(2);
  } finally {
    release();
    await service.settled();
    db.close();
  }
}

it("cancels a queued sync without waiting for another profile", () => replay("queued", "cancel", 1));

it("starts a fresh sync when the cancelled provider is still unwinding", () => replay("active", "cancel", 1));

it("withdraws queued passes without consuming a provider turn", async () => {
  for (const action of ["cancel", "clear"] as const) {
    for (const restarts of [2, 4]) await replay("queued", action, restarts);
  }
});

it("treats an aborted identity check as cancellation during repeated restarts", () =>
  replay("active", "cancel", 2));

it("rebuilds the same coverage when refresh arrives before clear finishes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const earlier = START - 3 * 86_400_000;
  const provider = fakeGitHub({
    repos: repos(1), calls: {}, pushedAt: new Map(),
    merges: [{ id: "P1", repo: 0, mergedAt: earlier, updatedAt: earlier, visibleAt: earlier, byMe: true }]
  });
  const service = ledgerService(provider);
  const sync = () => service.syncLedger(scope, "refresh", ZONE);
  const initial = await sync();
  expect(initial?.records).toHaveLength(1);
  vi.setSystemTime(START + 1_000);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  provider.verify = async () => {
    started();
    await gate;
    return identity;
  };
  const active = sync();
  await ready;
  const clearing = service.clearLedger(scope);
  const next = sync();
  release();
  await Promise.all([active, clearing, next]);
  // A fresh account must include the older merge even though it is
  // outside the incremental lookback of the now-cleared account.
  expect(service.readLedger(scope)?.records).toEqual(initial?.records);
});
