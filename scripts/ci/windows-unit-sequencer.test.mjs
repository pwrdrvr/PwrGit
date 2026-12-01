import path from "node:path";
import { expect, it } from "vitest";
import WindowsUnitSequencer from "./windows-unit-sequencer.mjs";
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
