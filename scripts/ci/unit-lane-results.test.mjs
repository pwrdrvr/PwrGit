import fc from "fast-check";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyFailure, decideUnitOutcome, unitRetryOutcome } from "./retry-failures.mjs";
import { collectLaneResults, laneContext, repoRelativeFile, replayableTests } from "./unit-lane-results.mjs";
import { macosReleaseUnitJobsPassed, unitJobsPassed } from "./require-unit-jobs.mjs";

const windowsPath = "D:/a/PwrGit/PwrGit/apps/desktop/git.test.ts";
const test = (id, kind, state = "failed") => ({ id, name: id, state, failureKind: kind, unsafeFailure: kind === "unsafe", message: kind, propertySeed: 95 });
const report = (tests, reason = "failed") => ({
  complete: true, shutdownComplete: true, unhandledErrors: 0, hookErrors: 0, reason,
  suites: [{ file: windowsPath, project: "desktop", errors: 0, tests }],
});

describe("bounded unit outcome", () => {
  it("delegates only remaining exact body timeouts observed at both stages", () => {
    const kinds = ["assertion", "unsafe", "body-timeout"];
    const timeout = test("timeout", "body-timeout");
    for (const initial of kinds) {
      for (const retried of kinds) {
        for (const other of ["passed", "failed"]) {
          const verdict = decideUnitOutcome({
            first: report([test("variant", initial), timeout]),
            retry: report([test("variant", retried), test("timeout", "assertion", other)]),
            retryStatus: 1,
          });
          const expected = initial === "body-timeout" && retried === "body-timeout" && other === "passed";
          expect(replayableTests(verdict).map((test) => test.id), [initial, retried, other].join("/")).toEqual(expected ? ["variant"] : []);
        }
      }
    }
    const message = 'Test timed out in 30000ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".';
    expect(classifyFailure([{ name: "Error", message }, { name: "AssertionError" }], { allowVitestTimeout: true })).toBe("assertion");
  });

  it("delegates eligible macOS release persistent assertions and body timeouts while keeping Windows timeout-only", () => {
    const kinds = ["assertion", "unsafe", "body-timeout"];
    const eligible = new Set(["assertion", "body-timeout"]);
    const second = test("second", "assertion");
    for (const initial of kinds) {
      for (const retried of kinds) {
        for (const other of ["passed", "failed"]) {
          const verdict = decideUnitOutcome({
            first: report([{ ...test("variant", initial), propertyPath: "26:2:0:4:11:12:9" }, second]),
            retry: report([test("variant", retried), test("second", "assertion", other)]),
            retryStatus: 1,
          });
          const expectedWindows = initial === "body-timeout" && retried === "body-timeout" && other === "passed";
          const expectedMacos = eligible.has(initial) && eligible.has(retried) && (other === "passed" || other === "failed");
          expect(replayableTests(verdict).map((entry) => entry.id), `win:${initial}/${retried}/${other}`)
            .toEqual(expectedWindows ? ["variant"] : []);
          const macReplay = replayableTests(verdict, { allowAssertions: true });
          expect(macReplay.map((entry) => entry.id), `mac:${initial}/${retried}/${other}`)
            .toEqual(expectedMacos ? (other === "failed" ? ["variant", "second"] : ["variant"]) : []);
          if (expectedMacos) {
            expect(macReplay[0]).toMatchObject({ id: "variant", failureKind: retried, propertySeed: 95, propertyPath: "26:2:0:4:11:12:9" });
          }
        }
      }
    }
  });

  it("cannot clear an incomplete, unequally seeded or mismatched replay", () => {
    const selected = { ...test("timeout", "body-timeout"), file: windowsPath, project: "desktop" };
    const plan = { tests: [selected] };
    const passed = { ...selected, state: "passed" };
    const valid = report([passed], "passed");
    for (const [candidate, status] of [
      [null, 0], [valid, 1], [{ ...valid, shutdownComplete: false }, 0],
      [report([], "passed"), 0], [report([passed, test("extra", "assertion", "passed")], "passed"), 0],
      [report([{ ...passed, name: "other" }], "passed"), 0], [report([{ ...passed, state: "skipped" }], "passed"), 0],
      [report([{ ...passed, propertySeed: 96 }], "passed"), 0],
      [report([{ ...passed, propertySeed: undefined }], "passed"), 0],
    ]) expect(unitRetryOutcome(plan, candidate, status).outcome).toBe("incomplete");
    expect(unitRetryOutcome(plan, valid, 0).outcome).toBe("recovered");
  });
});

describe("macOS release lane manifests", () => {
  const macPath = "/Users/runner/work/PwrGit/PwrGit/apps/desktop/src/renderer/src/features/sidebar/clone-search.model.test.tsx";
  const context = laneContext({
    PWRGIT_UNIT_PLATFORM: "macos",
    GITHUB_RUN_ID: "52695132994",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_SHA: "unrelated-dispatch-head",
    GITHUB_REF: "refs/heads/main",
    PWRGIT_UNIT_SOURCE_SHA: "1e957e8d4eca19b210669e63ff39d0d70c2660db",
    PWRGIT_UNIT_SOURCE_REF: "refs/tags/v0.86.1",
    PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}',
  });
  const manifest = (number, attempt, outcome, replay = []) => ({
    name: `macos-${number}-attempt-${attempt}.json`,
    manifest: {
      schemaVersion: 1,
      run: { ...context.run, attempt },
      lane: { platform: "macos", number, total: 2 },
      outcome,
      evidence: { first: "a".repeat(64), retry: outcome === "passed" ? null : "b".repeat(64) },
      replay,
    },
  });
  const fcMessage = (seed, path) =>
    `Property failed after 27 tests\n{ seed: ${seed}, path: "${path}", endOnFailure: true }\nCounterexample: [true, []]\nShrunk 6 time(s)`;
  const replay = (id, overrides = {}) => ({
    id,
    file: "apps/desktop/src/renderer/src/features/sidebar/clone-search.model.test.tsx",
    name: id,
    project: "desktop",
    failureKind: "assertion",
    propertySeed: -1115973570,
    propertyPath: "26:2:0:4:11:12:9",
    first: fcMessage(-1115973570, "26:2:0:4:11:12:9"),
    retry: fcMessage(-1115973570, "26:2:0:4:11:12:9"),
    ...overrides,
  });

  it("binds receipts to source SHA/ref/plan, allows failed-replay reruns, and rejects unsafe or mismatched evidence", () => {
    expect(context.run.sha).toBe("1e957e8d4eca19b210669e63ff39d0d70c2660db");
    expect(context.run.ref).toBe("refs/tags/v0.86.1");
    // Attempt 2 replay rerun reuses Attempt 1 shard manifests without re-running shards.
    const shard1 = manifest(1, 1, "passed");
    const shard2 = manifest(2, 1, "delegated", [replay("clone-model")]);
    const collected = collectLaneResults(context, [shard2, shard1]);
    expect(collected.tests).toHaveLength(1);
    expect(collected.tests[0]).toMatchObject({
      id: "clone-model",
      lane: 2,
      failureKind: "assertion",
      propertySeed: -1115973570,
      propertyPath: "26:2:0:4:11:12:9",
    });
    expect(collectLaneResults(context, [shard1, shard2]).digest).toBe(collected.digest);

    // Partial shard rerun replaces only the re-run shard.
    const shard2Rerun = manifest(2, 2, "recovered");
    expect(collectLaneResults(context, [shard1, shard2, shard2Rerun]).tests).toEqual([]);

    // Reject missing/unsafe/mismatched fields, wrong platform, seed mismatches, over-budget.
    for (const bad of [
      [shard1],
      [shard1, { ...shard2, name: "windows-2-attempt-1.json" }],
      [shard1, { ...shard2, manifest: { ...shard2.manifest, lane: { platform: "windows", number: 2, total: 2 } } }],
      [shard1, manifest(2, 1, "delegated", [replay("bad-kind", { failureKind: "unsafe" })])],
      [shard1, manifest(2, 1, "delegated", [replay("missing-kind", { failureKind: undefined })])],
      [shard1, manifest(2, 1, "delegated", [replay("path-no-seed", { propertySeed: undefined, first: "plain", retry: "plain" })])],
      [shard1, manifest(2, 1, "delegated", [replay("unseeded-fc", { propertySeed: undefined, propertyPath: undefined })])],
      [shard1, manifest(2, 1, "delegated", [replay("wrong-seed-fc", { propertySeed: 42 })])],
      [manifest(1, 1, "delegated", Array.from({ length: 11 }, (_, i) => replay(`a-${i}`))),
        manifest(2, 1, "delegated", Array.from({ length: 10 }, (_, i) => replay(`b-${i}`)))],
    ]) expect(() => collectLaneResults(context, bad)).toThrow();

    expect(repoRelativeFile("/Users/runner/work/PwrGit/PwrGit", macPath))
      .toBe("apps/desktop/src/renderer/src/features/sidebar/clone-search.model.test.tsx");
    expect(() => repoRelativeFile("/Users/runner/work/PwrGit/PwrGit", "/Users/runner/work/PwrGit/Other/a.test.ts")).toThrow();
  });

  it("requires macOS release replay exactly when unresolved tests exist", () => {
    const states = ["success", "failure", "skipped", "cancelled", ""];
    const valid = new Set(["success/success/skipped/0", "success/success/success/1"]);
    for (const macos of states) for (const collector of states) for (const replayState of states) {
      for (const count of ["", "0", "1", "junk"]) {
        const key = [macos, collector, replayState, count].join("/");
        expect(macosReleaseUnitJobsPassed({ macos, collector, replay: replayState, count }), key).toBe(valid.has(key));
      }
    }
    const root = fileURLToPath(new URL("../..", import.meta.url));
    for (const [count, result, status] of [["0", "skipped", 0], ["1", "success", 0], ["1", "skipped", 1], ["0", "success", 1], ["", "skipped", 1]]) {
      const run = spawnSync(process.execPath, ["scripts/ci/require-unit-jobs.mjs", "macos-release"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          MACOS_RESULT: "success",
          MACOS_COLLECTOR_RESULT: "success",
          MACOS_REPLAY_COUNT: count,
          MACOS_REPLAY_RESULT: result,
        },
      });
      expect(run.status, run.stderr).toBe(status);
    }
  });

  it("supports Attempt 2 replay reruns via CLI collect/prepare using durable Attempt 1 lane receipts", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const script = join(root, "scripts/ci/unit-lane-results.mjs");
    const cwd = mkdtempSync(join(tmpdir(), "pwrgit-macos-lane-cli-"));
    try {
      const lanesDir = join(cwd, ".local/ci/unit-lanes");
      mkdirSync(lanesDir, { recursive: true });
      const shard1 = manifest(1, 1, "passed");
      const shard2 = manifest(2, 1, "delegated", [replay("clone-model")]);
      writeFileSync(join(lanesDir, shard1.name), JSON.stringify(shard1.manifest));
      writeFileSync(join(lanesDir, shard2.name), JSON.stringify(shard2.manifest));

      const outputFile = join(cwd, "github-output.txt");
      const summaryFile = join(cwd, "github-summary.md");
      const baseEnv = {
        ...process.env,
        PWRGIT_UNIT_PLATFORM: "macos",
        GITHUB_RUN_ID: "52695132994",
        GITHUB_RUN_ATTEMPT: "1",
        PWRGIT_UNIT_SOURCE_SHA: "1e957e8d4eca19b210669e63ff39d0d70c2660db",
        PWRGIT_UNIT_SOURCE_REF: "refs/tags/v0.86.1",
        PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}',
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      };
      writeFileSync(outputFile, "");
      writeFileSync(summaryFile, "");

      const collect = spawnSync(process.execPath, [script, "collect"], { cwd, encoding: "utf8", env: baseEnv });
      expect(collect.status, collect.stderr).toBe(0);
      const outputs = Object.fromEntries(readFileSync(outputFile, "utf8").trim().split("\n").map((line) => line.split("=")));
      expect(outputs.count).toBe("1");
      expect(outputs.digest).toMatch(/^[a-f0-9]{64}$/);
      const summaryText = readFileSync(summaryFile, "utf8");
      expect(summaryText).toContain("Shard 1 (attempt 1): passed");
      expect(summaryText).toContain("Shard 2 (attempt 1): delegated (1 delegated)");
      expect(summaryText).toContain("seed -1115973570");
      expect(summaryText).toContain("path 26:2:0:4:11:12:9");

      // Attempt 2 rerun of the failed replay job alone reuses Attempt 1 receipts and selects only the saved test.
      const prepareAttempt2 = spawnSync(process.execPath, [script, "prepare"], {
        cwd,
        encoding: "utf8",
        env: { ...baseEnv, GITHUB_RUN_ATTEMPT: "2", PWRGIT_UNIT_REPLAY_DIGEST: outputs.digest },
      });
      expect(prepareAttempt2.status, prepareAttempt2.stderr).toBe(0);
      const selection = JSON.parse(readFileSync(join(cwd, ".local/ci/unit-replay/selection.json"), "utf8"));
      expect(selection.digest).toBe(outputs.digest);
      expect(selection.tests.map((entry) => entry.id)).toEqual(["clone-model"]);

      // Mismatched digest or wrong source SHA fails closed.
      const badDigest = spawnSync(process.execPath, [script, "prepare"], {
        cwd,
        encoding: "utf8",
        env: { ...baseEnv, GITHUB_RUN_ATTEMPT: "2", PWRGIT_UNIT_REPLAY_DIGEST: "0".repeat(64) },
      });
      expect(badDigest.status).toBe(1);
      const badSha = spawnSync(process.execPath, [script, "prepare"], {
        cwd,
        encoding: "utf8",
        env: { ...baseEnv, GITHUB_RUN_ATTEMPT: "2", PWRGIT_UNIT_SOURCE_SHA: "deadbeef", PWRGIT_UNIT_REPLAY_DIGEST: outputs.digest },
      });
      expect(badSha.status).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("deterministic simulation: multi-attempt shard reruns, failed-replay reruns, and shuffled artifact delivery converge to the exact latest receipt per shard", () => {
    const stepArb = fc.oneof(
      fc.record({
        kind: fc.constant("shard"),
        shard: fc.constantFrom(1, 2),
        outcome: fc.constantFrom("passed", "recovered", "delegated"),
        count: fc.integer({ min: 1, max: 3 }),
      }),
      fc.record({ kind: fc.constant("replay-rerun") }),
    );
    fc.assert(fc.property(
      fc.array(stepArb, { minLength: 1, maxLength: 8 }),
      fc.boolean(),
      (steps, reverseOrder) => {
        let attempt = 1;
        // Start with a valid Attempt 1 baseline across both shards.
        const artifacts = [
          manifest(1, 1, "passed"),
          manifest(2, 1, "delegated", [replay("init-2")]),
        ];
        const expectedLatest = new Map([
          [1, artifacts[0].manifest],
          [2, artifacts[1].manifest],
        ]);
        let seq = 0;
        let lastDigest = collectLaneResults(
          laneContext({
            PWRGIT_UNIT_PLATFORM: "macos",
            GITHUB_RUN_ID: context.run.id,
            GITHUB_RUN_ATTEMPT: "1",
            PWRGIT_UNIT_SOURCE_SHA: context.run.sha,
            PWRGIT_UNIT_SOURCE_REF: context.run.ref,
            PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}',
          }),
          artifacts,
        ).digest;

        for (const step of steps) {
          attempt += 1;
          const attemptCtx = laneContext({
            PWRGIT_UNIT_PLATFORM: "macos",
            GITHUB_RUN_ID: context.run.id,
            GITHUB_RUN_ATTEMPT: String(attempt),
            PWRGIT_UNIT_SOURCE_SHA: context.run.sha,
            PWRGIT_UNIT_SOURCE_REF: context.run.ref,
            PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}',
          });
          if (step.kind === "shard") {
            const delegated = step.outcome === "delegated"
              ? Array.from({ length: step.count }, (_, i) => replay(`s${step.shard}-a${attempt}-${seq++}-${i}`))
              : [];
            const entry = manifest(step.shard, attempt, step.outcome, delegated);
            artifacts.push(entry);
            expectedLatest.set(step.shard, entry.manifest);
          }
          const delivered = reverseOrder ? artifacts.toReversed() : [...artifacts];
          const collected = collectLaneResults(attemptCtx, delivered);
          const expectedIds = [1, 2].flatMap((n) => expectedLatest.get(n).replay.map((test) => test.id));
          expect(collected.tests.map((test) => test.id)).toEqual(expectedIds);
          if (step.kind === "replay-rerun") {
            // Rerunning only the failed replay job preserves the exact digest and test set.
            expect(collected.digest).toBe(lastDigest);
          }
          lastDigest = collected.digest;
        }
      },
    ), { numRuns: 50 });
  });
});

describe("Windows lane manifests", () => {
  const context = laneContext({ GITHUB_RUN_ID: "62", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "example",
    GITHUB_REF: "refs/heads/main", PWRGIT_TEST_PLAN: '{"windowsUnit":[1,2]}' });
  const manifest = (number, attempt, outcome, replay = []) => ({
    name: `windows-${number}-attempt-${attempt}.json`,
    manifest: { schemaVersion: 1, run: { ...context.run, attempt }, lane: { platform: "windows", number, total: 2 },
      outcome, evidence: { first: "1".repeat(64), retry: outcome === "passed" ? null : "2".repeat(64) }, replay },
  });
  const replay = (id, file = "apps/desktop/git.test.ts") => ({ id, file, name: id, project: "desktop", first: "timeout", retry: "timeout" });

  it("uses the newest valid result per lane and refuses incomplete or mixed run evidence", () => {
    const oldLane = manifest(1, 1, "delegated", [replay("old")]);
    const newLane = manifest(1, 2, "recovered");
    const otherLane = manifest(2, 1, "delegated", [replay("current")]);
    const set = [otherLane, oldLane, newLane];
    const result = collectLaneResults(context, set);
    expect(result.tests.map((test) => test.id)).toEqual(["current"]);
    expect(collectLaneResults(context, set.toReversed()).digest).toBe(result.digest);
    expect(collectLaneResults(context, [otherLane, oldLane]).digest).not.toBe(result.digest);
    for (const field of Object.keys(context.run)) {
      const modified = structuredClone(oldLane);
      modified.manifest.run[field] = field === "attempt" ? 3 : "different";
      expect(() => collectLaneResults(context, [modified, otherLane]), field).toThrow();
    }
    for (const invalid of [
      [oldLane], [oldLane, otherLane, manifest(3, 2, "passed")], [oldLane, oldLane, otherLane],
      [otherLane, manifest(1, 2, "delegated", [replay("current")])],
      [otherLane, manifest(1, 2, "delegated", [replay("escape", "../git.test.ts")])],
      [otherLane, manifest(1, 2, "delegated")],
      [otherLane, manifest(1, 2, "delegated", Array.from({ length: 20 }, (_, i) => replay(String(i))))],
    ]) expect(() => collectLaneResults(context, invalid)).toThrow();
  });

  it("round trips a Windows module across checkout roots and refuses unsafe paths", () => {
    const relative = repoRelativeFile("d:\\a\\pwrgit\\PwrGit", windowsPath);
    expect(relative).toBe("apps/desktop/git.test.ts");
    expect(repoRelativeFile("C:/runner/work/new", `C:/runner/work/new/${relative}`)).toBe(relative);
    for (const file of ["D:/a/PwrGit/PwrGit2/file", "D:/a/PwrGit/PwrGit/../file", "D:/a/PwrGit/PwrGit/file:stream"]) {
      expect(() => repoRelativeFile("D:/a/PwrGit/PwrGit", file)).toThrow();
    }
  });
});

it("requires replay exactly when eligible Windows timeouts exist", () => {
  const states = ["success", "failure", "skipped", "cancelled", ""];
  for (const windowsScheduled of [false, true]) {
    const valid = windowsScheduled ? new Set(["success/success/success/skipped/0", "success/success/success/success/1"]) : new Set();
    for (const linux of states) for (const windows of states) for (const collector of states) for (const replay of states) {
      for (const count of ["", "0", "1", "junk"]) {
        const key = [linux, windows, collector, replay, count].join("/");
        const expected = windowsScheduled ? valid.has(key)
          : linux === "success" && windows === "skipped" && collector === "skipped" && replay === "skipped";
        expect(unitJobsPassed({ linux, windows, collector, replay, count, windowsScheduled }), key).toBe(expected);
      }
    }
  }
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const gate = workflow.split("\n  test:\n")[1].split("\n  desktop-e2e:\n")[0];
  expect(gate).toContain("needs: [changes, linux-test, windows-test, windows-unit-results, windows-unit-replay]");
  // Branch protection counts a skipped required check as satisfied.
  expect(gate).toMatch(/^    name: Test$/m);
  expect(gate).toContain("    if: >-\n      always() &&\n      needs.changes.outputs.code_impacting == 'true'\n");
  for (const [name, value] of Object.entries({
    LINUX_RESULT: "needs.linux-test.result",
    WINDOWS_SCHEDULED: "fromJSON(needs.changes.outputs.plan).windowsUnit[0] == 1",
    WINDOWS_RESULT: "needs.windows-test.result",
    WINDOWS_COLLECTOR_RESULT: "needs.windows-unit-results.result",
    WINDOWS_REPLAY_RESULT: "needs.windows-unit-replay.result",
    WINDOWS_REPLAY_COUNT: "needs.windows-unit-results.outputs.count",
  })) expect(gate.split("\n"), name).toContain(`          ${name}: \${{ ${value} }}`);
  const script = gate.match(/run: node (.+)/)[1];
  expect(script).toBe("scripts/ci/require-unit-jobs.mjs");
  const root = fileURLToPath(new URL("../..", import.meta.url));
  for (const [count, result, status] of [["0", "skipped", 0], ["1", "success", 0], ["1", "skipped", 1], ["", "skipped", 1]]) {
    const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { ...process.env, LINUX_RESULT: "success",
      WINDOWS_RESULT: "success", WINDOWS_COLLECTOR_RESULT: "success", WINDOWS_SCHEDULED: "true",
      WINDOWS_REPLAY_COUNT: count, WINDOWS_REPLAY_RESULT: result } });
    expect(run.status, run.stderr).toBe(status);
  }
});
