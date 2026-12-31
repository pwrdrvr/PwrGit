import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";
import { parseFastCheckFailure, unitRetryBudget } from "./retry-failures.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isString = (value) => typeof value === "string" && value.length > 0;
const laneFile = (platform, lane, attempt) => `${platform}-${lane}-attempt-${attempt}.json`;
const laneDirectory = ".local/ci/unit-lanes";
const replayDirectory = ".local/ci/unit-replay";
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const platforms = {
  windows: { planKey: "windowsUnit", label: "Windows" },
  macos: { planKey: "macosUnit", label: "macOS" },
};
const fastCheckPrefix = /^Property failed after \d+ tests\r?\n/;

function summary(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

function platformSpec(platform = "windows") {
  const spec = platforms[platform];
  if (!spec) throw new Error(`Unsupported unit lane platform: ${platform}`);
  return { platform, ...spec };
}

export function laneContext(env) {
  const { platform, planKey, label } = platformSpec(env.PWRGIT_UNIT_PLATFORM || "windows");
  const planText = env.PWRGIT_TEST_PLAN;
  if (!isString(planText)) throw new Error(`Missing workflow identity or ${label} unit plan`);
  const plan = JSON.parse(planText);
  const sha = platform === "macos" ? (env.PWRGIT_UNIT_SOURCE_SHA || env.GITHUB_SHA) : env.GITHUB_SHA;
  const ref = platform === "macos" ? (env.PWRGIT_UNIT_SOURCE_REF || env.GITHUB_REF) : env.GITHUB_REF;
  const run = {
    id: env.GITHUB_RUN_ID,
    attempt: Number(env.GITHUB_RUN_ATTEMPT),
    sha,
    ref,
    planSha256: hash(planText),
  };
  const lanes = plan[planKey];
  if (!isString(run.id) || !isString(run.sha) || !isString(run.ref) || !Number.isSafeInteger(run.attempt) || run.attempt < 1
    || !Array.isArray(lanes) || !lanes.length || !lanes.every((lane, index) => lane === index + 1)) {
    throw new Error(`Missing workflow identity or ${label} unit plan`);
  }
  return { platform, run, lanes };
}

function repoFile(file) {
  return isString(file) && !/[:\\\x00-\x1f]/.test(file) && file.split("/").every((part) => part && !part.endsWith(".") && !part.endsWith(" "));
}

export function repoRelativeFile(root, file) {
  const workspace = root.replaceAll("\\", "/").replace(/\/$/, "");
  const absolute = file.replaceAll("\\", "/");
  const windows = /^[a-z]:\//i.test(workspace);
  const withinRoot = windows ? absolute.toLowerCase().startsWith(`${workspace.toLowerCase()}/`) : absolute.startsWith(`${workspace}/`);
  const relative = absolute.slice(workspace.length + 1);
  if (!withinRoot || !repoFile(relative)) throw new Error(`Invalid retry module path: ${file}`);
  return relative;
}

export function replayableTests(verdict, { allowAssertions = false } = {}) {
  const allowed = allowAssertions ? new Set(["assertion", "body-timeout"]) : new Set(["body-timeout"]);
  return verdict.outcome === "persistent" && verdict.tests.length
    && verdict.tests.every(({ initial, retry }) => allowed.has(initial.failureKind) && allowed.has(retry.failureKind)
      && initial.unsafeFailure !== true && retry.unsafeFailure !== true
      && initial.propertySeed === retry.propertySeed
      && (initial.propertySeed === undefined || Number.isSafeInteger(initial.propertySeed)))
    ? verdict.tests.map(({ initial, retry }) => {
      const propertyPath = initial.propertyPath ?? retry.propertyPath;
      return {
        id: initial.id,
        name: initial.name,
        project: initial.project,
        file: initial.file,
        failureKind: retry.failureKind,
        ...(initial.propertySeed === undefined ? {} : { propertySeed: initial.propertySeed }),
        ...(propertyPath ? { propertyPath } : {}),
        first: initial.message,
        retry: retry.message,
      };
    })
    : [];
}

function hasConsistentPropertySeed(message, propertySeed) {
  if (!fastCheckPrefix.test(message)) return true;
  const parsed = parseFastCheckFailure({ name: "Error", message });
  return parsed !== null && Number.isSafeInteger(propertySeed) && parsed.seed === propertySeed;
}

function validateLane(context, name, manifest) {
  const { platform, label } = platformSpec(context.platform);
  const { schemaVersion, run, lane, outcome, evidence, replay } = manifest;
  const expected = context.run;
  if (schemaVersion !== 1 || !run || !lane || !evidence || !Array.isArray(replay)
    || !Number.isSafeInteger(run.attempt) || run.attempt < 1 || run.attempt > expected.attempt
    || run.id !== expected.id || run.sha !== expected.sha || run.ref !== expected.ref || run.planSha256 !== expected.planSha256
    || lane.platform !== platform || !context.lanes.includes(lane.number) || lane.total !== context.lanes.length
    || name !== laneFile(platform, lane.number, run.attempt) || !["passed", "recovered", "delegated"].includes(outcome)
    || !isHash(evidence.first) || (outcome === "passed" ? evidence.retry !== null : !isHash(evidence.retry))
    || (outcome === "delegated") !== (replay.length > 0) || replay.length > unitRetryBudget) {
    throw new Error(`Invalid ${label} unit lane manifest: ${name}`);
  }
  const allowedKinds = platform === "macos" ? new Set(["assertion", "body-timeout"]) : new Set(["body-timeout"]);
  for (const test of replay) {
    const validKind = platform === "macos"
      ? allowedKinds.has(test?.failureKind)
      : test?.failureKind === undefined || allowedKinds.has(test.failureKind);
    const validSeed = test?.propertySeed === undefined || Number.isSafeInteger(test.propertySeed);
    const validPath = test?.propertyPath === undefined
      || (isString(test.propertyPath) && Number.isSafeInteger(test.propertySeed));
    if (!test || !isString(test.id) || !isString(test.name) || typeof test.project !== "string" || !repoFile(test.file)
      || !isString(test.first) || !isString(test.retry) || !validKind || !validSeed || !validPath
      || !hasConsistentPropertySeed(test.first, test.propertySeed)
      || !hasConsistentPropertySeed(test.retry, test.propertySeed)) {
      throw new Error(`Invalid ${label} replay test: ${name}`);
    }
  }
}

export function collectLaneResults(context, manifests) {
  const { label } = platformSpec(context.platform);
  const latest = new Map();
  const names = new Set();
  for (const { name, manifest } of manifests) {
    validateLane(context, name, manifest);
    if (names.has(name)) throw new Error(`Duplicate lane manifest: ${name}`);
    names.add(name);
    const number = manifest.lane.number;
    if (!latest.has(number) || manifest.run.attempt > latest.get(number).run.attempt) latest.set(number, manifest);
  }
  const selected = context.lanes.map((number) => {
    const manifest = latest.get(number);
    if (!manifest) throw new Error(`Missing ${label} unit lane ${number}`);
    return manifest;
  });
  const tests = selected.flatMap((manifest) => manifest.replay.map((test) => ({ ...test, lane: manifest.lane.number })));
  if (tests.length > unitRetryBudget || new Set(tests.map((test) => test.id)).size !== tests.length) {
    throw new Error(`${label} replay has duplicate IDs or exceeds its test budget`);
  }
  return {
    tests,
    digest: hash(JSON.stringify(selected)),
    lanes: selected.map((manifest) => ({
      number: manifest.lane.number,
      attempt: manifest.run.attempt,
      outcome: manifest.outcome,
      delegated: manifest.replay.length,
    })),
  };
}

export function writeLaneResult(env, directory, outcome, tests = []) {
  const { platform } = platformSpec(env.PWRGIT_UNIT_PLATFORM || "windows");
  const planText = platform === "macos" ? (env.PWRGIT_UNIT_PLAN ?? env.PWRGIT_TEST_PLAN) : env.PWRGIT_WINDOWS_UNIT_PLAN;
  const context = laneContext({ ...env, PWRGIT_UNIT_PLATFORM: platform, PWRGIT_TEST_PLAN: planText });
  const number = Number(env.PWRGIT_TEST_LANE);
  const name = laneFile(platform, number, context.run.attempt);
  const manifest = {
    schemaVersion: 1,
    run: context.run,
    lane: { platform, number, total: context.lanes.length },
    outcome,
    evidence: {
      first: hash(readFileSync(path.join(directory, "unit-first.json"))),
      retry: outcome === "passed" ? null : hash(readFileSync(path.join(directory, "unit-retry-0.json"))),
    },
    replay: tests.map((test) => ({ ...test, file: repoRelativeFile(env.GITHUB_WORKSPACE, test.file) })),
  };
  validateLane(context, name, manifest);
  mkdirSync(laneDirectory, { recursive: true });
  writeFileSync(path.join(laneDirectory, name), JSON.stringify(manifest));
}

if (isCliEntrypoint(import.meta.url)) {
  const context = laneContext(process.env);
  const { label } = platformSpec(context.platform);
  const manifests = readdirSync(laneDirectory).map((name) => ({ name, manifest: read(path.join(laneDirectory, name)) }));
  const result = collectLaneResults(context, manifests);
  if (process.argv[2] === "collect") {
    appendFileSync(process.env.GITHUB_OUTPUT, `count=${result.tests.length}\ndigest=${result.digest}\n`);
    summary(`### ${label} unit lane results: ${result.tests.length} selected replay test(s)`);
    for (const lane of result.lanes) {
      summary(`- Shard ${lane.number} (attempt ${lane.attempt}): ${lane.outcome}${lane.delegated ? ` (${lane.delegated} delegated)` : ""}`);
    }
    if (result.tests.length) {
      for (const test of result.tests) {
        const seedInfo = test.propertySeed === undefined ? "" : `, seed ${test.propertySeed}`;
        const pathInfo = test.propertyPath ? `, path ${test.propertyPath}` : "";
        const kindInfo = test.failureKind ? ` (${test.failureKind})` : "";
        summary(`  - Shard ${test.lane}: ${test.project}: ${test.file} — ${test.name}${kindInfo}${seedInfo}${pathInfo}`);
      }
    } else {
      summary(`All ${label} unit shards verified; skipping fresh ${label} replay.`);
    }
  } else if (process.argv[2] === "prepare") {
    const expectedDigest = process.env.PWRGIT_UNIT_REPLAY_DIGEST ?? process.env.PWRGIT_WINDOWS_REPLAY_DIGEST;
    if (!result.tests.length || result.digest !== expectedDigest) {
      throw new Error(`${label} replay selection did not match the collector`);
    }
    mkdirSync(replayDirectory, { recursive: true });
    writeFileSync(path.join(replayDirectory, "selection.json"), JSON.stringify(result));
  } else {
    throw new Error("Expected collect or prepare");
  }
}
