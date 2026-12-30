import { fullPlan, planChanges } from "./test-plan.mjs";
import { test } from "vitest";
import assert from "node:assert/strict";
import { createSlice, aggregateSlices, expectedSlices, matchingWindowsReplay } from "./flake-report.mjs";

const unit = (tests, complete = true) => ({ complete, reason: "failed", unhandledErrors: 0, completion: { reportedTests: tests.length }, suites: [{ project: "desktop-main", file: "/repo/a.test.ts", errors: 0, tests }] });
const item = (id, state) => ({ id, name: `suite > ${id}`, state, completed: true });

test("each initially failed unit test has its own retry outcome regardless of report order", () => {
  const initial = unit([item("a", "failed"), item("b", "failed"), item("c", "passed")]);
  for (const reports of [[unit([item("b", "failed"), item("a", "passed")])], [unit([item("a", "passed")]), unit([item("b", "failed")])]]) {
    const slice = createSlice({ kind: "unit", platform: "linux", lane: 1, sample: 1, workspace: "/repo", first: initial, retries: reports });
    assert.deepEqual(slice.failures.map(({ id, retry }) => [id, retry]), [["a", "recovered"], ["b", "failed"]]);
    assert.equal(slice.failures[0].file, "a.test.ts");
  }
});

test("missing, skipped, interrupted, and ambiguous retry results cannot count as recovered", () => {
  const first = unit([item("a", "failed"), item("b", "failed"), item("c", "failed"), item("d", "failed")], false);
  const retry = unit([item("a", "skipped"), { ...item("b", "passed"), completed: false }, item("c", "passed"), item("c", "failed")]);
  const slice = createSlice({ kind: "unit", platform: "windows-main", lane: 1, sample: 1, first, retries: [retry] });
  assert.equal(slice.first.complete, false);
  assert.deepEqual(slice.failures.map(({ retry }) => retry), ["unknown", "unknown", "unknown", "unknown"]);
});

test("E2E identifies first unexpected outcomes and matches retry results by ID", () => {
  const first = { status: "failed", complete: true, errors: 0, tests: [{ id: "x", name: "one", outcome: "unexpected", completed: true }, { id: "y", name: "two", outcome: "unexpected", completed: true }] };
  const retry = { status: "failed", complete: true, errors: 0, tests: [{ id: "y", outcome: "unexpected", completed: true }, { id: "x", outcome: "expected", status: "passed", expectedStatus: "passed", completed: true }] };
  const slice = createSlice({ kind: "e2e", platform: "macos", lane: 2, sample: 1, first, retries: [retry] });
  assert.deepEqual(slice.failures.map(({ retry }) => retry), ["recovered", "failed"]);
});

test("aggregation preserves missing slices, attempts, and distinct diagnostic samples", () => {
  const expected = expectedSlices();
  assert.equal(expected.length, 15);
  const slice = createSlice({ kind: "e2e", platform: "windows", lane: 1, sample: 1, first: null, retries: [] });
  const report = aggregateSlices({ slices: [slice], samples: 3, runId: "123", attempt: "2" });
  assert.equal(report.slices.length, 1);
  assert.equal(report.missingSlices.length, 14);
  assert.equal(report.slices.find((s) => s.key === slice.key).first.available, false);
  assert.equal(report.attempt, 2);
  assert.throws(() => aggregateSlices({ slices: [slice, slice], samples: 3 }), /duplicate/i);
});

test("the expected slice inventory follows every configured workflow matrix", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  for (const [job, kind, platform, lanes] of [
    ["linux-test", "unit", "linux", [1]], ["windows-test", "unit", "windows", [1, 2]],
    ["desktop-e2e", "e2e", "linux", [1, 2, 3, 4]], ["macos-e2e", "e2e", "macos", [1, 2, 3, 4]],
    ["windows-e2e", "e2e", "windows", [1, 2, 3, 4]],
  ]) {
    const section = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n  [a-z][a-z0-9-]*:\n/)[0];
    assert.ok(section, `missing job ${job}`);
    const field = section.match(/shard: \$\{\{ fromJSON\(needs.changes.outputs.plan\)\.(\w+) \}\}/)?.[1];
    for (const plan of [fullPlan("fixture"), planChanges([{ path: "scripts/example.test.mjs", status: "M" }]),
      planChanges([{ path: "apps/desktop/src/renderer/src/App.tsx", status: "M" }])]) {
      if (lanes.length > 1) assert.ok(field, job);
      const scheduled = field ? plan[field] : [1];
      assert.deepEqual(expectedSlices(plan).filter((slice) => slice.kind === kind && slice.platform === platform).map((slice) => slice.lane), scheduled);
      if (plan.reason === "fixture") assert.deepEqual(scheduled, lanes);
    }
    assert.match(section, /uses: \.\/\.github\/actions\/flake-slice/);
  }
});

test("the CLI produces a consolidated report including incomplete and absent slices", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const cwd = mkdtempSync(join(tmpdir(), "flake-report-test-"));
  const script = resolve("scripts/ci/write-flake-report.mjs");
  try {
    mkdirSync(join(cwd, ".local/ci/retry"), { recursive: true });
    writeFileSync(join(cwd, ".local/ci/retry/unit-first.json"), JSON.stringify(unit([item("a", "failed")], false)));
    const env = { ...process.env, FLAKE_KIND: "unit", FLAKE_PLATFORM: "linux", FLAKE_LANE: "1", FLAKE_SAMPLE: "1", GITHUB_WORKSPACE: "/repo" };
    const slice = spawnSync(process.execPath, [script, "slice"], { cwd, env, encoding: "utf8" });
    assert.equal(slice.status, 0, slice.stderr);
    const downloads = join(cwd, ".local/ci/flake-slices");
    const namedArtifact = join(downloads, "flake-slice-1-unit-linux-lane-1-sample-1");
    for (const artifact of [downloads, namedArtifact]) {
      rmSync(downloads, { recursive: true, force: true });
      mkdirSync(artifact, { recursive: true });
      writeFileSync(join(artifact, "flake-slice.json"), readFileSync(join(cwd, ".local/ci/flake-slice.json")));
      const aggregate = spawnSync(process.execPath, [script, "aggregate"], { cwd, env: { ...env, FLAKE_SAMPLES: "1", GITHUB_RUN_ATTEMPT: "1" }, encoding: "utf8" });
      assert.equal(aggregate.status, 0, aggregate.stderr);
      const result = JSON.parse(readFileSync(join(cwd, ".local/ci/flake-report/flake-report.json")));
      assert.equal(result.expectedSlices, 15);
      assert.equal(result.missingSlices.length, 14);
      assert.equal(result.slices[0].first.complete, false);
      assert.equal(result.slices[0].failures[0].retry, "unknown");
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("the job summary counts every unavailable or incomplete first report even when all slices arrived", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const cwd = mkdtempSync(join(tmpdir(), "flake-summary-test-"));
  const script = resolve("scripts/ci/write-flake-report.mjs");
  try {
    const expected = expectedSlices();
    const summary = join(cwd, "summary.md");
    for (const incomplete of [1, 2, 3, 0]) {
      const downloads = join(cwd, ".local/ci/flake-slices");
      rmSync(downloads, { recursive: true, force: true });
      for (const [index, dimension] of expected.entries()) {
        const first = index >= incomplete ? (dimension.kind === "unit"
          ? unit([item("passing", "passed")])
          : { status: "passed", complete: true, errors: 0, tests: [{ id: "passing", name: "passing", outcome: "expected", completed: true }] })
          : index % 2 === 0 ? null : (dimension.kind === "unit" ? unit([], false) : { status: "interrupted", complete: false, errors: 0, tests: [] });
        const slice = createSlice({ ...dimension, first, retries: [] });
        const artifact = join(downloads, slice.key);
        mkdirSync(artifact, { recursive: true });
        writeFileSync(join(artifact, "flake-slice.json"), JSON.stringify(slice));
      }
      writeFileSync(summary, "");
      const result = spawnSync(process.execPath, [script, "aggregate"], { cwd, encoding: "utf8", env: { ...process.env, FLAKE_SAMPLES: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_STEP_SUMMARY: summary } });
      assert.equal(result.status, 0, result.stderr);
      const content = readFileSync(summary, "utf8");
      assert.match(content, /Slices received: 15\/15; missing: 0/);
      assert.match(content, new RegExp(`First reports unavailable or incomplete: ${incomplete}\\.`));
      if (incomplete > 0) assert.match(content, /failure counts may be incomplete/i);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("joins fresh Windows evidence with the original and in-lane results", () => {
  const slice = createSlice({ kind: "unit", platform: "windows", lane: 1, workspace: "/repo",
    first: unit([item("a", "failed")]), retries: [unit([item("a", "failed")])],
    unitVerdict: { outcome: "delegated" } });
  const [failure] = slice.failures;
  const report = aggregateSlices({ slices: [slice], windowsReplay: { outcome: "recovered",
    tests: [{ ...failure, lane: 1, outcome: "recovered" }] } });
  assert.equal(report.slices[0].failures[0].retry, "failed");
  assert.equal(report.slices[0].failures[0].replay, "recovered");
  assert.deepEqual(report.totals, { initialFailures: 1, recovered: 1, failed: 0, unknown: 0 });
});

test("uses a prior replay success only if the workflow still reports success", () => {
  const first = { digest: "selection", attempt: 1, outcome: "recovered", tests: [{}] };
  const next = { ...first, attempt: 2, outcome: "persistent" };
  const options = { digest: first.digest, attempt: 2, count: 1, result: "success" };
  assert.equal(matchingWindowsReplay([first], options), first);
  assert.equal(matchingWindowsReplay([first], { ...options, result: "failure" }), undefined);
  assert.equal(matchingWindowsReplay([first, next], { ...options, result: "failure" }), next);
  assert.equal(matchingWindowsReplay([first], { ...options, digest: "new-selection" }), undefined);
  assert.equal(matchingWindowsReplay([first], { ...options, attempt: 0 }), undefined);
});

test("a delegated failure without a matching verdict is unknown, not failed", () => {
  const slice = () => createSlice({ kind: "unit", platform: "windows", lane: 1, workspace: "/repo",
    first: unit([item("a", "failed"), item("b", "failed")]), retries: [unit([item("a", "failed"), item("b", "passed")])],
    unitVerdict: { outcome: "delegated" } });
  for (const windowsReplay of [undefined, { outcome: "incomplete", count: 1 }]) {
    const report = aggregateSlices({ slices: [slice()], windowsReplay });
    assert.equal(report.slices[0].failures[0].retry, "failed");
    assert.deepEqual(report.totals, { initialFailures: 2, recovered: 1, failed: 0, unknown: 1 });
  }
});

test("a killed unit run reports unknown counts, not zero", () => {
  const completion = { plannedModules: 2, finishedModules: 1 };
  const { first } = createSlice({ kind: "unit", platform: "windows", lane: 1,
    first: { reason: "running", complete: false, shutdownComplete: false, completion }, retries: [] });
  assert.deepEqual(first, { available: true, complete: false, status: "running", tests: null, errors: null, completion });
});
