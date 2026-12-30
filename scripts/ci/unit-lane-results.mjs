import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";
import { unitRetryBudget } from "./retry-failures.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isString = (value) => typeof value === "string" && value.length > 0;
const laneFile = (lane, attempt) => `windows-${lane}-attempt-${attempt}.json`;
const laneDirectory = ".local/ci/unit-lanes";
const replayDirectory = ".local/ci/unit-replay";
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

export function laneContext(env) {
  const plan = JSON.parse(env.PWRGIT_TEST_PLAN);
  const run = { id: env.GITHUB_RUN_ID, attempt: Number(env.GITHUB_RUN_ATTEMPT), sha: env.GITHUB_SHA,
    ref: env.GITHUB_REF, planSha256: hash(env.PWRGIT_TEST_PLAN) };
  const lanes = plan.windowsUnit;
  if (!isString(run.id) || !isString(run.sha) || !isString(run.ref) || !Number.isSafeInteger(run.attempt) || run.attempt < 1
    || !Array.isArray(lanes) || !lanes.length || !lanes.every((lane, index) => lane === index + 1)) {
    throw new Error("Missing workflow identity or Windows unit plan");
  }
  return { run, lanes };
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

export function replayableTests(verdict) {
  return verdict.outcome === "persistent" && verdict.tests.length
    && verdict.tests.every(({ initial, retry }) => initial.failureKind === "body-timeout" && retry.failureKind === "body-timeout"
      && initial.propertySeed === retry.propertySeed)
    ? verdict.tests.map(({ initial, retry }) => ({ id: initial.id, name: initial.name, project: initial.project,
      file: initial.file, propertySeed: initial.propertySeed, first: initial.message, retry: retry.message }))
    : [];
}

function validateLane(context, name, manifest) {
  const { schemaVersion, run, lane, outcome, evidence, replay } = manifest;
  const expected = context.run;
  if (schemaVersion !== 1 || !run || !lane || !evidence || !Array.isArray(replay)
    || !Number.isSafeInteger(run.attempt) || run.attempt < 1 || run.attempt > expected.attempt
    || run.id !== expected.id || run.sha !== expected.sha || run.ref !== expected.ref || run.planSha256 !== expected.planSha256
    || lane.platform !== "windows" || !context.lanes.includes(lane.number) || lane.total !== context.lanes.length
    || name !== laneFile(lane.number, run.attempt) || !["passed", "recovered", "delegated"].includes(outcome)
    || !isHash(evidence.first) || (outcome === "passed" ? evidence.retry !== null : !isHash(evidence.retry))
    || (outcome === "delegated") !== (replay.length > 0) || replay.length > unitRetryBudget) {
    throw new Error(`Invalid Windows unit lane manifest: ${name}`);
  }
  for (const test of replay) {
    if (!test || !isString(test.id) || !isString(test.name) || typeof test.project !== "string" || !repoFile(test.file)
      || !isString(test.first) || !isString(test.retry)
      || (test.propertySeed !== undefined && !Number.isSafeInteger(test.propertySeed))) {
      throw new Error(`Invalid Windows replay test: ${name}`);
    }
  }
}

export function collectLaneResults(context, manifests) {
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
    if (!manifest) throw new Error(`Missing Windows unit lane ${number}`);
    return manifest;
  });
  const tests = selected.flatMap((manifest) => manifest.replay.map((test) => ({ ...test, lane: manifest.lane.number })));
  if (tests.length > unitRetryBudget || new Set(tests.map((test) => test.id)).size !== tests.length) {
    throw new Error("Windows replay has duplicate IDs or exceeds its test budget");
  }
  return { tests, digest: hash(JSON.stringify(selected)) };
}

export function writeLaneResult(env, directory, outcome, tests = []) {
  const context = laneContext({ ...env, PWRGIT_TEST_PLAN: env.PWRGIT_WINDOWS_UNIT_PLAN });
  const number = Number(env.PWRGIT_TEST_LANE);
  const name = laneFile(number, context.run.attempt);
  const manifest = { schemaVersion: 1, run: context.run, lane: { platform: "windows", number, total: context.lanes.length },
    outcome, evidence: { first: hash(readFileSync(path.join(directory, "unit-first.json"))),
      retry: outcome === "passed" ? null : hash(readFileSync(path.join(directory, "unit-retry-0.json"))) },
    replay: tests.map((test) => ({ ...test, file: repoRelativeFile(env.GITHUB_WORKSPACE, test.file) })) };
  validateLane(context, name, manifest);
  mkdirSync(laneDirectory, { recursive: true });
  writeFileSync(path.join(laneDirectory, name), JSON.stringify(manifest));
}

if (isCliEntrypoint(import.meta.url)) {
  const context = laneContext(process.env);
  const manifests = readdirSync(laneDirectory).map((name) => ({ name, manifest: read(path.join(laneDirectory, name)) }));
  const result = collectLaneResults(context, manifests);
  if (process.argv[2] === "collect") {
    appendFileSync(process.env.GITHUB_OUTPUT, `count=${result.tests.length}\ndigest=${result.digest}\n`);
    console.log(`Verified Windows lane manifests: ${result.tests.length} selected replay test(s)`);
  } else if (process.argv[2] === "prepare") {
    if (!result.tests.length || result.digest !== process.env.PWRGIT_WINDOWS_REPLAY_DIGEST) {
      throw new Error("Windows replay selection did not match the collector");
    }
    mkdirSync(replayDirectory, { recursive: true });
    writeFileSync(path.join(replayDirectory, "selection.json"), JSON.stringify(result));
  } else {
    throw new Error("Expected collect or prepare");
  }
}
