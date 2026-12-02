import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitCpuMonitor, parseProcessCpu } from "./git-cpu-monitor";

const parent = process.pid;
const child = (pid: number) => Object.assign(new EventEmitter(), { pid }) as ChildProcess;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const row = (pid: number, ppid: number, cpuMs: number, started = "new") =>
  ({ pid, parent: ppid, cpuMs, started });

afterEach(() => vi.useRealTimers());

describe("scheduled Git CPU accounting", () => {
  it("pauses only the run whose own accumulated CPU crosses the budget, including helpers", async () => {
    vi.useFakeTimers();
    await fc.assert(fc.asyncProperty(
      fc.array(fc.tuple(fc.integer({ min: 0, max: 8000 }), fc.integer({ min: 0, max: 4000 })), { minLength: 1, maxLength: 8 }),
      async (increments) => {
        const [status, fetch, helper, unrelated] = [parent + 1, parent + 2, parent + 3, parent + 4];
        const a = deferred<void>(), b = deferred<void>();
        let statusCpu = 0, helperCpu = 0;
        const sample = vi.fn(async () => [row(status, parent, statusCpu), row(helper, status, helperCpu),
          row(fetch, parent, 10), row(unrelated, parent, 100_000)]);
        const monitor = new GitCpuMonitor(sample);
        const exceededA = vi.fn(), exceededB = vi.fn();
        const runA = monitor.measure(() => {
          monitor.observe(child(status), ["-C", "/hot", "status"]);
          return a.promise;
        }, exceededA);
        const runB = monitor.measure(() => {
          monitor.observe(child(fetch), ["fetch"]);
          return b.promise;
        }, exceededB);
        monitor.observe(child(unrelated), ["status"]);
        let trip: number | undefined;
        try {
          for (const [userAndSystem, helperDelta] of increments) {
            statusCpu += userAndSystem;
            helperCpu += helperDelta;
            const total = statusCpu + helperCpu;
            if (total >= 15_000) trip ??= total;
            await vi.advanceTimersByTimeAsync(2_000);
            expect(exceededA.mock.calls).toEqual(trip === undefined ? [] : [[{ cpuMs: trip, command: "status" }]]);
            expect(exceededB).not.toHaveBeenCalled();
          }
        } finally {
          a.resolve(); b.resolve();
          await Promise.all([runA, runB]);
        }
        expect(sample).toHaveBeenCalledTimes(increments.length);
        expect(vi.getTimerCount()).toBe(0);
      }
    ));
  });

  it("retains observed CPU across commands and discards a sample that outlives its process", async () => {
    vi.useFakeTimers();
    const pid = parent + 1;
    const first = child(pid), second = child(pid), third = child(pid);
    const stale = deferred<ReturnType<typeof row>[]>();
    const monitor = new GitCpuMonitor(vi.fn()
      .mockResolvedValueOnce([row(pid, parent, 9000, "first")])
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce([row(pid, parent, 6000, "third")]));
    const exceeded = vi.fn();
    const run = monitor.measure(async () => {
      monitor.observe(first, ["status"]);
      await vi.advanceTimersByTimeAsync(2_000);
      first.emit("exit");
      monitor.observe(second, ["log"]);
      await vi.advanceTimersByTimeAsync(2_000);
      second.emit("exit");
      monitor.observe(third, ["fetch"]);
      stale.resolve([row(pid, parent, 100_000, "second")]);
      await vi.advanceTimersByTimeAsync(0);
      expect(exceeded).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(exceeded).toHaveBeenCalledExactlyOnceWith({ cpuMs: 15_000, command: "status" });
    }, exceeded);
    await run;
  });

  it("samples a series of sub-interval commands across short gaps", async () => {
    vi.useFakeTimers();
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1_700, max: 1_900 }), async (duration) => {
      let live: { pid: number; start: number } | undefined;
      const sample = vi.fn(async () => live === undefined ? [] : [row(live.pid, parent, Date.now() - live.start)]);
      const monitor = new GitCpuMonitor(sample);
      const exceeded = vi.fn();
      await monitor.measure(async () => {
        for (let i = 0; i < 50; i++) {
          const process = child(parent + 1 + i);
          live = { pid: process.pid!, start: Date.now() };
          monitor.observe(process, ["status"]);
          await vi.advanceTimersByTimeAsync(duration);
          live = undefined;
          process.emit("exit");
          await vi.advanceTimersByTimeAsync(20);
        }
      }, exceeded);
      expect(exceeded).toHaveBeenCalledExactlyOnceWith({ cpuMs: expect.any(Number), command: "status" });
      expect(exceeded.mock.calls[0]![0].cpuMs).toBeGreaterThanOrEqual(15_000);
      expect(sample.mock.results.length).toBeLessThanOrEqual(48);
      expect(vi.getTimerCount()).toBe(0);
    }));
  });

  it("reads cumulative CPU from macOS, Linux, and Windows samples", () => {
    expect(parseProcessCpu("38128 76081 0:26.51 Tue Dec 1 18:51:55 2026\n4 1 2-01:03:04 Wed Jan 2 13:00:00 2026", false))
      .toEqual([row(38128, 76081, 26_510, "Tue Dec 1 18:51:55 2026"), row(4, 1, 176_584_000, "Wed Jan 2 13:00:00 2026")]);
    expect(parseProcessCpu("123 99 6120 134432331159274982\r\nthis is not a record", true))
      .toEqual([row(123, 99, 6120, "134432331159274982")]);
  });
});
