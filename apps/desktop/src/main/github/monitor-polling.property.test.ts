import { expect, it, vi } from "vitest";
import { CommitAssociationMonitor, COMMIT_ASSOCIATION_POLL_INTERVAL_MS } from "./commit-association-monitor";
import { PrStatusMonitor, PR_STATUS_POLL_INTERVAL_MS } from "./pr-status-monitor";

// A viewport replacement may arm another timer while a previous poll
// awaits the forge. The slow repo gets one outstanding refresh at most.
// The other repo can continue polling and the next turn uses current IDs.
async function replay(kind: "status" | "association", ticks: number) {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: Record<string, string[]> = { slow: [], fast: [] };
  const refresh = async (repo: string, ids: (string | number)[]) => {
    calls[repo]!.push(ids.join());
    if (repo === "slow") await gate;
  };
  const status = new PrStatusMonitor({ refresh });
  const association = new CommitAssociationMonitor({ refresh });
  const replace = (repoId: string, number: number) => {
    if (kind === "status") status.replace(repoId, [{ repoId, number }]);
    else association.replace(repoId, repoId, [String(number)]);
  };
  const interval = kind === "status" ? PR_STATUS_POLL_INTERVAL_MS : COMMIT_ASSOCIATION_POLL_INTERVAL_MS;
  try {
    replace("slow", 1);
    await vi.advanceTimersByTimeAsync(interval);
    for (let tick = 1; tick <= ticks; tick++) {
      replace("slow", tick + 1);
      replace("fast", tick);
      await vi.advanceTimersByTimeAsync(interval);
    }
    expect(calls.slow).toEqual(["1"]);
    expect(calls.fast).toHaveLength(ticks);
    release();
    await vi.advanceTimersByTimeAsync(interval);
    expect(calls.slow).toEqual(["1", String(ticks + 1)]);
  } finally {
    release();
    status.stop();
    association.stop();
    vi.useRealTimers();
  }
}

it.each(["status", "association"] as const)("bounds %s polls during slow refresh and viewport churn", async (kind) => {
  for (const ticks of [1, 2, 4]) await replay(kind, ticks);
});
