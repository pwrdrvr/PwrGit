import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";
import { decideUnitOutcome, planE2eRetry, unitRetryBudget, unitRetryOutcome, verifyE2eRetry, verifyInitialE2eRun } from "./retry-failures.mjs";
import { replayableTests, writeLaneResult } from "./unit-lane-results.mjs";

const directory = path.resolve(".local/ci/retry");
const read = (name) => JSON.parse(readFileSync(path.join(directory, name), "utf8"));
const summary = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};
const budget = unitRetryBudget;

const readOptional = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    summary(`Cannot read ${path.basename(file)}: ${error.message}`);
    return null;
  }
};

function isWindowsManifest(env) {
  return process.platform === "win32" && env.PWRGIT_WINDOWS_UNIT_MANIFEST === "true";
}

function isMacosReleaseManifest(env) {
  return process.platform === "darwin" && env.PWRGIT_UNIT_PLATFORM === "macos" && env.PWRGIT_UNIT_MANIFEST === "true";
}

function formatTestEvidence(test) {
  const seed = test.propertySeed === undefined ? "" : `, seed ${test.propertySeed}`;
  const shrinkPath = test.propertyPath ? `, path ${test.propertyPath}` : "";
  const kind = test.failureKind ? ` (${test.failureKind})` : "";
  return `${test.project}: ${test.file} — ${test.name}${kind}${seed}${shrinkPath}`;
}

function executeUnitRetry(tests, directory) {
  const modules = new Map();
  for (const test of tests) {
    const key = JSON.stringify([test.project, test.file]);
    if (!modules.has(key)) modules.set(key, { project: test.project, file: test.file, tests: [] });
    modules.get(key).tests.push(test);
  }
  const selection = path.join(directory, "unit-selection.json");
  const report = path.join(directory, "unit-retry-0.json");
  writeFileSync(selection, JSON.stringify([...modules.values()]));
  rmSync(report, { force: true });
  const result = spawnSync(process.execPath, ["scripts/ci/vitest-retry-runner.mjs", selection], {
    stdio: "inherit", env: { ...process.env, PWRGIT_CI_TEST_REPORT: report },
  });
  return { status: result.status, report: readOptional(report) };
}

function recordUnitVerdict(verdict) {
  const { outcome, reason } = verdict;
  writeFileSync(path.join(directory, "unit-verdict.json"), JSON.stringify({ outcome, reason }));
  summary(`Unit outcome: ${outcome}. ${reason}.`);
}

function retryUnits() {
  const first = readOptional(path.join(directory, "unit-first.json"));
  const initial = decideUnitOutcome({ first });
  if (initial.outcome !== "eligible") {
    recordUnitVerdict(initial);
    if (initial.outcome === "incomplete" && first?.completion) {
      const { finishedModules, plannedModules, unfinishedModules = [] } = first.completion;
      summary(`Progress snapshot: ${finishedModules}/${plannedModules} modules finished, ${unfinishedModules.length} unfinished.`);
      for (const [project, file] of unfinishedModules.slice(0, 10)) summary(`- Unfinished: ${project}: ${file}`);
    }
    process.exitCode = 1;
    return;
  }
  summary(`### Unit retry: ${initial.tests.length} initially failed test(s), budget ${budget}`);
  for (const test of initial.tests) summary(`- ${formatTestEvidence(test)}`);
  const { status, report: retry } = executeUnitRetry(initial.tests, directory);
  const verdict = decideUnitOutcome({ first, retry, retryStatus: status });
  const windowsManifest = isWindowsManifest(process.env);
  const macosManifest = isMacosReleaseManifest(process.env);
  if (windowsManifest || macosManifest) {
    const replay = replayableTests(verdict, { allowAssertions: macosManifest });
    if (verdict.outcome === "recovered" || replay.length) {
      const outcome = replay.length ? "delegated" : "recovered";
      writeLaneResult(process.env, directory, outcome, replay);
      const reason = replay.length
        ? (macosManifest
          ? `${replay.length} test(s) failed cleanly again and require a fresh macOS runner`
          : `${replay.length} tests timed out again and require a fresh runner`)
        : verdict.reason;
      recordUnitVerdict({ outcome, reason });
      if (replay.length) {
        summary("### Delegated to fresh runner replay");
        for (const test of replay) summary(`- ${formatTestEvidence(test)}`);
      }
      return;
    }
  }
  recordUnitVerdict(verdict);
  if (verdict.outcome !== "recovered") process.exitCode = 1;
}

function replayPlatformUnits(platform) {
  const macos = platform === "macos";
  const label = macos ? "macOS" : "Windows";
  const expectedOs = macos ? "darwin" : "win32";
  const expectedSha = macos ? (process.env.PWRGIT_UNIT_SOURCE_SHA || process.env.GITHUB_SHA) : process.env.GITHUB_SHA;
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error(`Invalid ${label} replay run attempt`);
  }
  const replayDir = path.resolve(".local/ci/unit-replay");
  const { tests: selection, digest } = JSON.parse(readFileSync(path.join(replayDir, "selection.json"), "utf8"));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (process.platform !== expectedOs || !expectedSha || head !== expectedSha) {
    throw new Error(`${label} replay checked out the wrong platform or commit`);
  }
  summary(`### Fresh ${label} replay: ${selection.length} selected test(s)`);
  for (const test of selection) summary(`- Shard ${test.lane}: ${formatTestEvidence(test)}`);
  const tests = selection.map((test) => ({ ...test, file: path.resolve(test.file).replaceAll("\\", "/") }));
  const { status, report } = executeUnitRetry(tests, replayDir);
  const verdict = unitRetryOutcome({ tests }, report, status);
  const failedById = new Map(verdict.tests.map(({ retry }) => [retry.id, retry]));
  const verdictTests = selection.map(({ id, lane, name, file, failureKind, propertySeed, propertyPath, first, retry }) => {
    const replayFailure = failedById.get(id);
    return {
      id,
      lane,
      name,
      file,
      ...(failureKind ? { failureKind } : {}),
      ...(propertySeed === undefined ? {} : { propertySeed }),
      ...(propertyPath ? { propertyPath } : {}),
      first,
      retry,
      ...(replayFailure?.message ? { replay: replayFailure.message } : {}),
      outcome: verdict.outcome === "incomplete" ? "unknown" : replayFailure ? "failed" : "recovered",
    };
  });
  writeFileSync(path.join(replayDir, `verdict-attempt-${attempt}.json`), JSON.stringify({
    platform,
    digest,
    attempt,
    outcome: verdict.outcome,
    reason: verdict.reason,
    tests: verdictTests,
  }));
  summary(`Fresh ${label} runner: ${verdict.outcome}. ${verdict.reason}.`);
  for (const test of verdictTests) {
    const seed = test.propertySeed === undefined ? "" : `, seed ${test.propertySeed}`;
    const shrinkPath = test.propertyPath ? `, path ${test.propertyPath}` : "";
    summary(`- Shard ${test.lane}: ${test.file} — ${test.name} => ${test.outcome}${seed}${shrinkPath}`);
  }
  if (verdict.outcome !== "recovered") process.exitCode = 1;
}

function prepareE2e() {
  const plan = planE2eRetry(read("e2e-first.json"), read("e2e-last.json"), budget);
  summary(`### E2E retry: ${plan.tests.length} initially failed test(s), budget ${budget}`);
  for (const test of plan.tests) summary(`- ${test.name}`);
  // Playwright clears these locations at startup. Preserve the first attempt.
  for (const name of ["test-results", "playwright-report"]) {
    const source = path.resolve("apps/desktop", name);
    if (existsSync(source)) cpSync(source, path.join(directory, `first-${name}`), { recursive: true });
  }
}

function verifyE2e() {
  const plan = planE2eRetry(read("e2e-first.json"), read("e2e-first-last.json"), budget);
  const passed = process.env.PWRGIT_RETRY_OUTCOME === "success" && verifyE2eRetry(plan, read("e2e-retry.json"));
  summary(passed ? "All selected E2E tests passed on retry." : "E2E retry failed or did not run the selected tests.");
  if (!passed) process.exitCode = 1;
}

if (isCliEntrypoint(import.meta.url)) try {
  mkdirSync(directory, { recursive: true });
  switch (process.argv[2]) {
    case "unit": retryUnits(); break;
    case "windows-replay": replayPlatformUnits("windows"); break;
    case "macos-replay": replayPlatformUnits("macos"); break;
    case "unit-verify": {
      const report = readOptional(path.join(directory, "unit-first.json"));
      const macosManifest = isMacosReleaseManifest(process.env);
      const verdict = decideUnitOutcome({ first: report, firstPassed: true, requireShutdown: macosManifest });
      if (verdict.outcome !== "passed") {
        recordUnitVerdict({
          outcome: "incomplete",
          reason: macosManifest
            ? "First run did not report complete inventory and normal process shutdown"
            : "First run exited successfully without a verified pass",
        });
        process.exitCode = 1;
        break;
      }
      if (report.shutdownComplete !== true) summary("Warning: successful unit run had no normal-shutdown receipt.");
      if (isWindowsManifest(process.env) || macosManifest) {
        writeLaneResult(process.env, directory, "passed");
      }
      recordUnitVerdict(verdict);
      const tests = report.suites.flatMap((suite) => suite.tests);
      const passed = tests.filter((test) => test.state === "passed").length;
      summary(`Unit slice completed: ${tests.length} discovered, ${passed} passed, ${tests.length - passed} skipped.`);
      break;
    }
    case "e2e-first-verify": {
      const report = read("e2e-first.json");
      if (!verifyInitialE2eRun(report)) throw new Error("The E2E slice did not complete successfully");
      const expected = report.tests.filter((test) => test.outcome === "expected").length;
      summary(`E2E slice completed: ${report.tests.length} discovered, ${expected} expected outcomes, ${report.tests.length - expected} skipped.`);
      break;
    }
    case "e2e-prepare":
      prepareE2e();
      cpSync(path.join(directory, "e2e-last.json"), path.join(directory, "e2e-first-last.json"));
      break;
    case "e2e-verify": verifyE2e(); break;
    default: throw new Error("Unknown CI test verification command");
  }
} catch (error) {
  summary(`Retry unavailable: ${error.message}`);
  process.exitCode = 1;
}
