import path from "node:path";
import { expect, it, vi } from "vitest";
import WindowsUnitSequencer from "./windows-unit-sequencer.mjs";
import { laneCommand } from "./run-test-lane.mjs";
import { planChanges } from "./test-plan.mjs";
import { verifyInitialUnitRun } from "./retry-failures.mjs";
import costs from "./windows-unit-costs.json" with { type: "json" };

it("partitions full and narrowed inputs exactly once regardless of discovery order", async () => {
  const files = [...Object.keys(costs.files), "unknown-a", "unknown-b"];
  const root = path.resolve("fixture");
  for (const selected of [files.slice(-2), files.slice(20, 50), files]) {
    const specs = selected.map((name) => ({ moduleId: path.join(root, name) }));
    for (const count of [1, 2]) {
      const lanes = [];
      for (let index = 1; index <= count; index++) {
        const sequencer = new WindowsUnitSequencer({ config: { root, shard: { count, index } } });
        const lane = await sequencer.shard(specs);
        expect(await sequencer.shard([...specs].reverse())).toEqual(lane);
        lanes.push(lane);
      }
      expect(lanes.flat().map((spec) => spec.moduleId).sort()).toEqual(specs.map((spec) => spec.moduleId).sort());
      const weights = lanes.map((lane) => lane.reduce((ms, spec) =>
        ms + (costs.files[path.relative(root, spec.moduleId).split(path.sep).join("/")] ?? costs.fallbackMs), 0));
      expect(Math.max(...weights) - Math.min(...weights)).toBeLessThanOrEqual(Math.max(...selected.map((file) => costs.files[file] ?? costs.fallbackMs)));
    }
  }
});

it("completes every narrowed Windows shard when all edited suites skip on Windows", async () => {
  const root = path.resolve("fixture");
  const reporter = "scripts/ci/ci-reporters.test.mjs";
  try {
    for (const mixed of [false, true]) for (const size of [1, 25, 26, mixed ? 99 : 100]) {
      const files = Array.from({ length: size }, (_, i) => `apps/desktop/src/renderer/src/lib/posix-${i}.test.ts`);
      const paths = mixed ? [...files, "apps/desktop/src/renderer/src/App.tsx"] : files;
      const plan = planChanges(paths.map((file) => ({ path: file, status: "A" })));
      vi.stubEnv("PWRGIT_TEST_PLAN", JSON.stringify(plan));
      const edited = [];
      for (const index of plan.windowsUnit) {
        const command = laneCommand("unit", plan, "win32", index);
        const specs = command.filter((arg) => /\.test\.(ts|mjs)$/.test(arg)).map((file) => ({ moduleId: path.join(root, file) }));
        const sequencer = new WindowsUnitSequencer({ config: { root, shard: { count: plan.windowsUnit.length, index } } });
        const selected = (await sequencer.shard(specs)).map((spec) => path.relative(root, spec.moduleId).split(path.sep).join("/"));
        edited.push(...selected.filter((file) => file !== reporter));
        const suites = selected.map((file) => ({ errors: 0, tests: [{ state: file === reporter ? "passed" : "skipped" }] }));
        expect(verifyInitialUnitRun({ reason: "passed", complete: true, unhandledErrors: 0, hookErrors: 0, suites }),
          `${size} edited suites, Windows shard ${index}`).toBe(true);
      }
      expect(edited.sort()).toEqual(files.sort());
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
