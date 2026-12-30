// The workflow passes JSON through the environment. Paths travel as discrete
// process arguments on every OS, including Windows.
import { rmSync } from "node:fs";
import { reporterContract, unitFilesForPlatform } from "./test-plan.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

export function laneCommand(kind, plan, platform, lane) {
  const unit = kind === "unit";
  if (!unit && kind !== "e2e") throw new Error("Unknown test kind");
  const linux = platform === "linux";
  const shards = unit ? (linux ? [1] : plan.windowsUnit) : (linux ? plan.linuxE2e : plan.nativeE2e);
  if (!shards.includes(lane)) throw new Error(`Unscheduled ${platform} ${kind} shard ${lane}`);
  const shard = `--shard=${lane}/${shards.length}`;
  if (unit) {
    // A suite may contain exclusively platform-skipped or opt-in tests.
    // Keep a runnable reporter contract alongside such a narrowed selection.
    const selected = unitFilesForPlatform(plan, platform);
    const files = selected.length ? [...new Set([reporterContract, ...selected])] : [];
    return ["vitest", "run", shard, "--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs", ...files];
  }
  // Playwright interprets positional filters as regular expressions against
  // OS-native paths. Specs are top-level and uniquely named in the testDir.
  const specs = linux ? plan.linuxSpecs : plan.nativeSpecs;
  return ["playwright", "test", "-c", "playwright.config.ts", "--fully-parallel", shard, "--retries=0",
    ...specs.map((file) => `[/\\\\]${file.split("/").at(-1).replaceAll(".", "\\.")}$`)];
}

if (isCliEntrypoint(import.meta.url)) {
  const kind = process.argv[2];
  const args = laneCommand(kind, JSON.parse(process.env.PWRGIT_TEST_PLAN), process.platform, Number(process.env.PWRGIT_TEST_LANE));
  if (kind === "unit" && process.env.PWRGIT_CI_TEST_REPORT) rmSync(process.env.PWRGIT_CI_TEST_REPORT, { force: true });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../resource-run.mjs", import.meta.url)), ...args], {
    stdio: "inherit", env: { ...process.env, PWRGIT_PLAN_REPORT: process.env.PWRGIT_CI_TEST_REPORT },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
