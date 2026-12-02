import path from "node:path";
import { BaseSequencer } from "vitest/node";
import { reporterContract, unitFilesForPlatform } from "./test-plan.mjs";
import costs from "./windows-unit-costs.json" with { type: "json" };

// The two full Windows lanes spend most of their time in real-Git and
// process tests. Assign expensive suites first, retaining Vitest's sort
// within each shard. Unknown suites use the measured remaining-file mean.
export default class WindowsUnitSequencer extends BaseSequencer {
  async shard(specifications) {
    const { root, shard: { index, count } } = this.ctx.config;
    const lanes = Array.from({ length: count }, () => ({ time: 0, specs: [] }));
    const entries = specifications.map((spec) => {
      const file = path.relative(root, spec.moduleId).split(path.sep).join("/");
      return { spec, file, ms: costs.files[file] ?? costs.fallbackMs };
    });
    entries.sort((a, b) => b.ms - a.ms || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    const plan = process.env.PWRGIT_TEST_PLAN;
    const narrowed = plan && unitFilesForPlatform(JSON.parse(plan), "win32").length > 0;
    for (const { spec, file, ms } of entries) {
      // Edited suites may all be platform-skipped. The completion verifier
      // needs one observed pass per lane, so replicate just the contract.
      if (narrowed && file === reporterContract) {
        for (const lane of lanes) lane.specs.push(spec);
        continue;
      }
      const lane = lanes.reduce((best, next) => next.time < best.time ? next : best);
      lane.time += ms;
      lane.specs.push(spec);
    }
    return lanes[index - 1].specs;
  }
}
