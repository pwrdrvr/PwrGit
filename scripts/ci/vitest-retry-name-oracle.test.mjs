import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideUnitOutcome, planUnitRetry, verifyUnitRetry } from "./retry-failures.mjs";

import { replayableTests } from "./unit-lane-results.mjs";

const seedRunId = "52657434355";
const root = fileURLToPath(new URL("../..", import.meta.url));
const vitest = path.join(root, "node_modules/vitest/vitest.mjs");
const config = path.join(root, "scripts/ci/fixtures/vitest-retry-name-oracle.config.mjs");
const reporter = path.join(root, "scripts/ci/vitest-ci-reporter.mjs");

function run(directory, phase, shutdown) {
  const reportPath = path.join(directory, `${phase}.json`);
  const args = [vitest, "run", "--config", config, "--reporter", reporter];
  if (shutdown) args.push("--reporter", path.join(root, "scripts/ci/fixtures/vitest-shutdown-oracle-reporter.mjs"));
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_RUN_ID: seedRunId,
      PWRGIT_CI_TEST_REPORT: reportPath,
      PWRGIT_RETRY_NAME_ORACLE_PHASE: phase,
      PWRGIT_SHUTDOWN_ORACLE: shutdown ?? "",
    },
  });
  return { result, report: JSON.parse(readFileSync(reportPath, "utf8")) };
}

function retrySelected(directory, selected, phase = "retry") {
  const selection = path.join(directory, "selection.json");
  const retryPath = path.join(directory, "retry.json");
  rmSync(retryPath, { force: true });
  writeFileSync(selection, JSON.stringify([{ project: selected[0].project, file: selected[0].file, tests: selected }]));
  const result = spawnSync(process.execPath, [path.join(root, "scripts/ci/vitest-retry-runner.mjs"), selection, config], {
    cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_RUN_ID: seedRunId, PWRGIT_CI_TEST_REPORT: retryPath, PWRGIT_RETRY_NAME_ORACLE_PHASE: phase },
  });
  return { result, retry: JSON.parse(readFileSync(retryPath, "utf8")) };
}

function expectVerifiedRetry(directory, selected) {
  const { result, retry } = retrySelected(directory, selected);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(retry.shutdownComplete).toBe(true);
  expect(verifyUnitRetry({ tests: selected }, retry)).toBe(true);
}

describe("Vitest retry oracle", () => {
  it("selects exactly the initial IDs at every nesting depth", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-retry-name-oracle-"));
    try {
      const first = run(directory, "first");
      expect(first.result.status).toBe(1);
      const hook = run(directory, "hook");
      expect(hook.result.status).toBe(1);
      expect(hook.report.hookErrors).toBeGreaterThan(0);
      expect(() => planUnitRetry(hook.report, 20)).toThrow();
      const infra = run(directory, "infra");
      expect(infra.report.suites.flatMap((suite) => suite.tests).some((test) => test.unsafeFailure)).toBe(true);
      expect(() => planUnitRetry(infra.report, 20)).toThrow();
      const plan = planUnitRetry(first.report, 20);
      expect(plan.tests).toHaveLength(3);
      for (const selected of [...plan.tests.map((test) => [test]), plan.tests]) {
        expectVerifiedRetry(directory, selected);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("only trusts shutdown after the subprocess drains without errors", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwrgit-retry-shutdown-oracle-"));
    try {
      for (const shutdown of [undefined, "interrupt", "forced", "late-error"]) {
        const { result, report } = run(directory, "first", shutdown);
        expect(result.status, shutdown).toBe(1);
        expect(report.shutdownComplete, shutdown).toBe(shutdown === undefined);
        expect(report.complete, shutdown).toBe(shutdown !== "interrupt");
        if (shutdown === "interrupt") {
          expect(report.reason).toBe("running");
          expect(report.completion).toMatchObject({ plannedModules: 1, finishedModules: 0 });
          expect(report.completion.unfinishedModules).toHaveLength(1);
        }
        if (shutdown) expect(() => planUnitRetry(report, 20)).toThrow();
      }
      const locked = run(directory, "passing", "rename-denied");
      expect(locked.result.status, locked.result.stderr).toBe(0);
      expect(locked.result.stderr).toContain("simulated report rename lock");
      expect(locked.report).toMatchObject({ complete: true, reason: "passed", shutdownComplete: true });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("retries only the timed-out body and refuses hook and fixture setup timeouts", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwrgit-retry-timeout-oracle-"));
    try {
      const hook = run(directory, "hook-timeout");
      expect(hook.result.status).toBe(1);
      expect(() => planUnitRetry(hook.report, 20)).toThrow();

      for (const phase of ["fixture-timeout", "fixture-released-on-abort"]) {
        const fixture = run(directory, phase);
        expect(fixture.result.status, phase).toBe(1);
        expect(fixture.report.complete, phase).toBe(true);
        expect(fixture.report.hookErrors, phase).toBe(0);
        expect(() => planUnitRetry(fixture.report, 20), phase).toThrow(/infrastructure or unclassified/i);
      }

      for (const [phase, name] of [["timeout", "timeout batch 2"], ["fixture-body-timeout", "uses a fixture"]]) {
        const first = run(directory, phase);
        expect(first.result.status, phase).toBe(1);
        expect(first.report.complete, phase).toBe(true);
        const plan = planUnitRetry(first.report, 20);
        expect(plan.tests.map((test) => test.name)).toEqual([name]);
        expectVerifiedRetry(directory, plan.tests);
      }

      // The Windows incident had two body timeouts and one missing marker.
      const unmarked = run(directory, "mixed-body-timeout");
      expect(unmarked.result.status).toBe(1);
      expect(unmarked.report.complete).toBe(true);
      expect(() => planUnitRetry(unmarked.report, 20)).toThrow(/infrastructure or unclassified/i);

      const marked = run(directory, "two-body-timeouts");
      expect(marked.result.status).toBe(1);
      expect(marked.report.complete).toBe(true);
      const plan = planUnitRetry(marked.report, 20);
      expect(plan.tests.map((test) => test.name).sort()).toEqual(["timeout batch 2", "timeout batch 3"]);
      const seeds = Object.fromEntries(plan.tests.map((test) => [test.id, test.propertySeed]));
      expect(Object.values(seeds).every(Number.isInteger)).toBe(true);
      expect(new Set(Object.values(seeds)).size).toBe(2);
      const persistent = retrySelected(directory, plan.tests, "two-body-timeouts");
      expect(persistent.result.status).toBe(1);
      expect(persistent.retry.shutdownComplete).toBe(true);
      const verdict = decideUnitOutcome({ first: marked.report, retry: persistent.retry, retryStatus: persistent.result.status });
      expect(verdict.outcome).toBe("persistent");
      expect(Object.fromEntries(verdict.tests.map(({ retry }) => [retry.id, retry.propertySeed]))).toEqual(seeds);
      expect(replayableTests(verdict).map((test) => test.id).sort()).toEqual(plan.tests.map((test) => test.id).sort());
      expectVerifiedRetry(directory, plan.tests);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
