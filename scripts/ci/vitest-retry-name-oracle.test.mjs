import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideUnitOutcome, planUnitRetry, unitRetryOutcome, verifyUnitRetry } from "./retry-failures.mjs";

import { collectLaneResults, laneContext, replayableTests } from "./unit-lane-results.mjs";

const seedRunId = "52657434355";
const root = fileURLToPath(new URL("../..", import.meta.url));
const vitest = path.join(root, "node_modules/vitest/vitest.mjs");
const config = path.join(root, "scripts/ci/fixtures/vitest-retry-name-oracle.config.mjs");
const reporter = path.join(root, "scripts/ci/vitest-ci-reporter.mjs");

function run(directory, phase, shutdown, runId = seedRunId) {
  const reportPath = path.join(directory, `${phase}-${runId}.json`);
  const args = [vitest, "run", "--config", config, "--reporter", "default", "--reporter", reporter];
  if (shutdown) args.push("--reporter", path.join(root, "scripts/ci/fixtures/vitest-shutdown-oracle-reporter.mjs"));
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_RUN_ID: runId,
      PWRGIT_CI_TEST_REPORT: reportPath,
      PWRGIT_RETRY_NAME_ORACLE_PHASE: phase,
      PWRGIT_SHUTDOWN_ORACLE: shutdown ?? "",
    },
  });
  return { result, report: JSON.parse(readFileSync(reportPath, "utf8")) };
}

function retrySelected(directory, selected, phase = "retry", runId = seedRunId) {
  const selection = path.join(directory, "selection.json");
  const retryPath = path.join(directory, "retry.json");
  rmSync(retryPath, { force: true });
  writeFileSync(selection, JSON.stringify([{ project: selected[0].project, file: selected[0].file, tests: selected }]));
  const result = spawnSync(process.execPath, [path.join(root, "scripts/ci/vitest-retry-runner.mjs"), selection, config], {
    cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_RUN_ID: runId, PWRGIT_CI_TEST_REPORT: retryPath, PWRGIT_RETRY_NAME_ORACLE_PHASE: phase },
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

  it("replays reproducible fast-check assertions with exact seeds and refuses unseeded or mismatched generated failures", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwrgit-retry-property-oracle-"));
    try {
      // Unseeded and seed-ignoring property failures cannot be faithfully replayed and must stay red.
      for (const phase of ["unseeded-property-fail", "mismatched-seed-property-fail"]) {
        const bad = run(directory, phase);
        expect(bad.result.status, phase).toBe(1);
        expect(bad.report.complete, phase).toBe(true);
        expect(() => planUnitRetry(bad.report, 20), phase).toThrow(/infrastructure or unclassified/i);
      }

      // Seeded property failure records its exact seed + shrink path and reproduces across attempts.
      const first = run(directory, "seeded-property-fail");
      expect(first.result.status).toBe(1);
      expect(first.report.complete).toBe(true);
      expect(first.report.shutdownComplete).toBe(true);
      const plan = planUnitRetry(first.report, 20);
      expect(plan.tests).toHaveLength(1);
      const [failedTest] = plan.tests;
      expect(failedTest.name).toBe("seeded property assertion");
      expect(failedTest.failureKind).toBe("assertion");
      expect(Number.isSafeInteger(failedTest.propertySeed)).toBe(true);
      expect(failedTest.propertyPath).toMatch(/^\d+(?::\d+)*$/);

      // Independent workflow runs produce distinct seeds (preserving random variation across runs).
      const otherRun = run(directory, "seeded-property-fail", undefined, "52657434356");
      const otherPlan = planUnitRetry(otherRun.report, 20);
      expect(otherPlan.tests[0].propertySeed).not.toBe(failedTest.propertySeed);

      // Persistent failure in Stage 1 preserves seed + shrink path and transfers cleanly for macOS release replay,
      // while Windows CI stays timeout-only.
      const persistent = retrySelected(directory, plan.tests, "seeded-property-fail");
      expect(persistent.result.status).toBe(1);
      const verdict = decideUnitOutcome({ first: first.report, retry: persistent.retry, retryStatus: persistent.result.status });
      expect(verdict.outcome).toBe("persistent");
      expect(replayableTests(verdict)).toEqual([]);
      const delegated = replayableTests(verdict, { allowAssertions: true });
      expect(delegated).toHaveLength(1);
      expect(delegated[0]).toMatchObject({
        id: failedTest.id,
        failureKind: "assertion",
        propertySeed: failedTest.propertySeed,
        propertyPath: failedTest.propertyPath,
      });

      // Fresh replay with a DIFFERENT run ID (different seed) is rejected as incomplete even when passing.
      const wrongSeed = retrySelected(directory, plan.tests, "retry", "52657434356");
      expect(wrongSeed.result.status).toBe(0);
      expect(unitRetryOutcome(plan, wrongSeed.retry, wrongSeed.result.status).outcome).toBe("incomplete");

      // Fresh replay with the SAME run ID reproduces the seed and clears the delegated selection via receipts.
      const context = laneContext({
        PWRGIT_UNIT_PLATFORM: "macos",
        GITHUB_RUN_ID: seedRunId,
        GITHUB_RUN_ATTEMPT: "2",
        PWRGIT_UNIT_SOURCE_SHA: "1e957e8d4eca19b210669e63ff39d0d70c2660db",
        PWRGIT_UNIT_SOURCE_REF: "refs/tags/v0.86.1",
        PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}',
      });
      const relativeFile = path.relative(root, delegated[0].file).replaceAll("\\", "/");
      const collected = collectLaneResults(context, [
        {
          name: "macos-1-attempt-1.json",
          manifest: {
            schemaVersion: 1,
            run: { ...context.run, attempt: 1 },
            lane: { platform: "macos", number: 1, total: 2 },
            outcome: "passed",
            evidence: { first: "a".repeat(64), retry: null },
            replay: [],
          },
        },
        {
          name: "macos-2-attempt-1.json",
          manifest: {
            schemaVersion: 1,
            run: { ...context.run, attempt: 1 },
            lane: { platform: "macos", number: 2, total: 2 },
            outcome: "delegated",
            evidence: { first: "b".repeat(64), retry: "c".repeat(64) },
            replay: [{ ...delegated[0], file: relativeFile }],
          },
        },
      ]);
      expect(collected.tests).toHaveLength(1);
      const replaySelection = collected.tests.map((test) => ({ ...test, file: path.resolve(root, test.file).replaceAll("\\", "/") }));
      const recovered = retrySelected(directory, replaySelection, "retry");
      expect(recovered.result.status).toBe(0);
      expect(unitRetryOutcome({ tests: replaySelection }, recovered.retry, recovered.result.status).outcome).toBe("recovered");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves clone-search.model property seeds across exact Vitest retries and varies across runs", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwrgit-clone-model-seed-"));
    const cloneModel = "apps/desktop/src/renderer/src/features/sidebar/clone-search.model.test.tsx";
    const runClone = (name, runId) => {
      const reportPath = path.join(directory, `${name}.json`);
      const env = { ...process.env, PWRGIT_CI_TEST_REPORT: reportPath, MBT_RUNS: "2" };
      if (runId === undefined) delete env.GITHUB_RUN_ID;
      else env.GITHUB_RUN_ID = runId;
      const result = spawnSync(process.execPath, [
        vitest, "run", cloneModel, "--reporter", "default", "--reporter", reporter,
      ], { cwd: root, encoding: "utf8", env });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      return JSON.parse(readFileSync(reportPath, "utf8"));
    };
    try {
      const first = runClone("run-1", seedRunId);
      expect(first).toMatchObject({ complete: true, shutdownComplete: true, reason: "passed" });
      const suite = first.suites[0];
      const propTest = suite.tests.find((entry) => entry.name.includes("keeps its promises"));
      expect(Number.isSafeInteger(propTest.propertySeed)).toBe(true);

      // Independent run ID gets a different seed; local run leaves seed unset.
      const second = runClone("run-2", "52657434356");
      const otherProp = second.suites[0].tests.find((entry) => entry.id === propTest.id);
      expect(otherProp.propertySeed).not.toBe(propTest.propertySeed);

      const local = runClone("local", undefined);
      const localProp = local.suites[0].tests.find((entry) => entry.id === propTest.id);
      expect(localProp.propertySeed).toBeUndefined();

      // Exact retry via vitest-retry-runner reproduces the exact same ID and propertySeed.
      const selection = path.join(directory, "selection.json");
      const retryPath = path.join(directory, "retry.json");
      const selected = { ...propTest, project: suite.project, file: suite.file };
      writeFileSync(selection, JSON.stringify([{ project: suite.project, file: suite.file, tests: [selected] }]));
      const retried = spawnSync(process.execPath, [path.join(root, "scripts/ci/vitest-retry-runner.mjs"), selection], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GITHUB_RUN_ID: seedRunId, PWRGIT_CI_TEST_REPORT: retryPath, MBT_RUNS: "2" },
      });
      expect(retried.status, `${retried.stdout}\n${retried.stderr}`).toBe(0);
      const retryReport = JSON.parse(readFileSync(retryPath, "utf8"));
      expect(retryReport.shutdownComplete).toBe(true);
      expect(verifyUnitRetry({ tests: [selected] }, retryReport)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("reports complete inventory and normal shutdown across --shard=1/2 and --shard=2/2", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwrgit-shard-complete-"));
    try {
      const files = ["scripts/ci/ci-reporters.test.mjs", "scripts/ci/retry-failures.test.mjs"];
      const seen = new Set();
      for (const shard of ["1/2", "2/2"]) {
        const reportPath = path.join(directory, `shard-${shard.replace("/", "-")}.json`);
        const result = spawnSync(process.execPath, [
          vitest, "run", `--shard=${shard}`, "--reporter", "default", "--reporter", reporter, ...files,
        ], {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, PWRGIT_CI_TEST_REPORT: reportPath },
        });
        expect(result.status, `${shard}: ${result.stdout}\n${result.stderr}`).toBe(0);
        const report = JSON.parse(readFileSync(reportPath, "utf8"));
        expect(report, shard).toMatchObject({ complete: true, shutdownComplete: true, reason: "passed", unhandledErrors: 0, hookErrors: 0 });
        expect(report.suites).toHaveLength(1);
        seen.add(path.relative(root, report.suites[0].file).replaceAll("\\", "/"));
      }
      expect(seen).toEqual(new Set(files));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
