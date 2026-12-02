// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BulkSyncSummary, Repo } from "@pwrgit/shared";
import type { FetchInterval } from "./bulk-sync-prefs";
import { useBulkSyncRun } from "./useBulkSyncRun";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const repo = (id: string): Repo => ({
  id,
  name: id,
  path: `/repos/${id}`,
  profileId: "personal",
  pinned: false,
  worktrees: []
});
const all = [repo("atlas"), repo("ledger")];
const recent = [all[0]!];

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useBulkSyncRun>;

function Harness({ profileId = "personal" }: { profileId?: string } = {}) {
  latest = useBulkSyncRun({ profileId, repos: all, recentRepos: recent });
  return null;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("useBulkSyncRun picks", () => {
  // 0.45.0 ran each pick, so setting the button up started a pull.
  it("sets the face up without starting anything, and the face runs it", () => {
    act(() => latest.pick("pull", "recent"));
    expect(latest.run).toBeNull();
    expect(latest.verb).toBe("pull");
    expect(latest.scope).toBe("recent");
    expect(window.localStorage.getItem("pwrgit.syncVerb")).toBe("pull");

    act(() => latest.runFace());
    expect(latest.run).toMatchObject({
      mode: "soft-pull",
      scope: "recent",
      repoIds: ["atlas"]
    });
  });

  // 0.45.0's timer always fetched, so a face set to Pull never pulled.
  it("runs the face's verb and scope on the timer", () => {
    vi.useFakeTimers();
    try {
      act(() => latest.pick("pull", "recent"));
      act(() => latest.pickInterval(5));
      act(() => vi.advanceTimersByTime(5 * 60_000));
      expect(latest.run).toMatchObject({
        mode: "soft-pull",
        scope: "recent",
        auto: true,
        repoIds: ["atlas"]
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("changes the interval without starting anything", () => {
    act(() => latest.pickInterval(5));
    expect(latest.interval).toBe(5);
    expect(latest.run).toBeNull();
  });
});

describe("useBulkSyncRun automatic cadence", () => {
  const minute = 60_000;
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    act(() => latest.pickInterval(0));
    vi.useRealTimers();
  });

  function expectCadence(interval: Exclude<FetchInterval, 0>, durations: readonly number[]) {
    const period = interval * minute;
    act(() => latest.pickInterval(interval));
    advance(period);
    for (const duration of durations) {
      expect(latest.run?.auto).toBe(true);
      const runKey = latest.run?.key;
      advance(duration);
      expect(latest.run?.key).toBe(runKey);
      act(() => latest.finish(null));

      // Short runs count toward the interval. Long runs need an entire idle interval.
      const idle = duration > period / 5 ? period : period - duration;
      advance(idle - 1);
      expect(latest.run).toBeNull();
      advance(1);
    }
    expect(latest.run?.auto).toBe(true);
  }

  it("times each run from its start or finish according to how long that run took", () => {
    const scenario = fc.constantFrom(1, 5, 15, 60).chain((interval) => {
      const period = interval * minute;
      const threshold = period / 5;
      const duration = fc.oneof(
        fc.constantFrom(threshold - 1, threshold, threshold + 1),
        fc.integer({ min: 0, max: 2 * period })
      );
      return fc.record({ interval: fc.constant(interval), durations: fc.array(duration, { minLength: 1, maxLength: 6 }) });
    });
    fc.assert(fc.property(scenario, ({ interval, durations }) => {
      try {
        expectCadence(interval, durations);
      } finally {
        act(() => {
          latest.close();
          latest.pickInterval(0);
        });
      }
    }));
  });

  it("waits a full minute after a run exceeds 20% by one millisecond", () => {
    expectCadence(1, [12_001]);
  });

  it("waits a full five minutes after the reported 87-second pull", () => {
    act(() => latest.pick("pull", "recent"));
    expectCadence(5, [87_000]);
  });

  it("keeps an hourly cadence for a five-minute run and a run at exactly 20%", () => {
    expectCadence(60, [5 * minute, 12 * minute]);
  });

  it("switches back to measuring from the start as soon as a run is short again", () => {
    expectCadence(1, [20_000, 20_000, 5_000]);
  });

  it("gives a long manual run the same quiet period before the next automatic run", () => {
    act(() => latest.pickInterval(1));
    advance(30_000);
    act(() => latest.runFace());
    advance(20_000);
    act(() => latest.finish(null));
    act(() => latest.close());

    advance(minute - 1);
    expect(latest.run).toBeNull();
    advance(1);
    expect(latest.run?.auto).toBe(true);
  });

  it("replaces a pending cooldown when the interval changes or a different profile takes over", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: minute - 1 }),
      fc.constantFrom("off", "five minutes", "other profile"),
      (changeAfter, change) => {
        try {
          act(() => latest.pickInterval(1));
          advance(minute);
          advance(20_000);
          act(() => latest.finish(null));
          advance(changeAfter);

          if (change === "other profile") {
            act(() => root.render(<Harness profileId="other" />));
          } else {
            act(() => latest.pickInterval(change === "off" ? 0 : 5));
          }

          const period = change === "five minutes" ? 5 * minute : minute;
          advance(period - 1);
          expect(latest.run).toBeNull();
          advance(1);
          if (change === "off") expect(latest.run).toBeNull();
          else expect(latest.run?.auto).toBe(true);
        } finally {
          act(() => {
            latest.close();
            latest.pickInterval(0);
            root.render(<Harness />);
          });
        }
      }
    ));
  });

  it("skips a tick while an opened result is visible and resumes on the next tick", () => {
    act(() => latest.pickInterval(1));
    advance(minute);
    act(() => latest.showRun());
    advance(20_000);
    act(() => latest.finish(null));
    const finishedRun = latest.run;
    expect(finishedRun).toMatchObject({ view: "dialog", finished: true });
    advance(minute + 1);
    expect(latest.run).toBe(finishedRun);
    act(() => latest.close());
    advance(minute - 2);
    expect(latest.run).toBeNull();
    advance(1);
    expect(latest.run?.auto).toBe(true);
  });
});

describe("useBulkSyncRun Show last run", () => {
  const summary = {
    operationId: "op",
    mode: "soft-pull",
    cancelled: false,
    startedAt: "2026-10-29T12:00:00.000Z",
    finishedAt: "2026-10-29T12:00:05.000Z",
    counts: { repos: { success: 1, partial: 0, skipped: 0, failed: 1, cancelled: 0 } },
    results: []
  } as unknown as BulkSyncSummary;

  it("shows a hidden timed run while it is going", () => {
    act(() => latest.start("fetch", { auto: true }));
    expect(latest.run?.view).toBe("hidden");
    act(() => latest.showRun());
    expect(latest.run).toMatchObject({ view: "dialog", finished: false, auto: true });
  });

  it("keeps the last finished run, and reopens it as a replay after it closed", () => {
    act(() => latest.start("soft-pull", { auto: true }));
    act(() => latest.finish(summary));
    // A timed run nobody opened leaves nothing on screen...
    expect(latest.run).toBeNull();
    // ...but is still there to read.
    expect(latest.lastRun).toMatchObject({ mode: "soft-pull", auto: true, summary });
    act(() => latest.showRun());
    expect(latest.run).toMatchObject({
      view: "dialog",
      finished: true,
      mode: "soft-pull",
      replay: summary
    });
  });
});
