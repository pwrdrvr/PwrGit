import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");

const previewWorkflow = readFileSync(new URL("../.github/workflows/preview-build.yml", import.meta.url), "utf8");
const ciWorkflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

function dependencySetupJobs(source) {
  return source.split(/\n  [\w-]+:\n/).slice(1)
    .filter((body) => body.includes("uses: pwrdrvr/configure-nodejs@"));
}

test.each([
  ["release", workflow, 5, 45],
  ["preview", previewWorkflow, 2, 30],
])("%s dependency setup is bounded without shrinking the job budget", (_name, source, count, minimumJobMinutes) => {
  const ciMacJob = ciWorkflow.split("\n  macos-e2e:\n")[1].split(/\n  [\w-]+:\n/)[0];
  const ciSetup = ciMacJob.split(/^      - name: /m).find((step) => step.includes("uses: pwrdrvr/configure-nodejs@"));
  const provenMinutes = Number(ciSetup.match(/^        timeout-minutes: (\d+)$/m)[1]);
  expect(provenMinutes).toBe(10);
  const jobs = dependencySetupJobs(source);
  expect(jobs).toHaveLength(count);
  for (const job of jobs) {
    const jobMinutes = Number(job.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
    expect(jobMinutes).toBeGreaterThanOrEqual(minimumJobMinutes);
    const steps = job.split(/^      - name: /m).slice(1);
    const installs = steps.filter((step) => step.includes("uses: pwrdrvr/configure-nodejs@"));
    expect(installs).toHaveLength(1);
    for (const install of installs) {
      // A job-only timeout, an invented action input, or failure suppression
      // would allow a stalled install to consume packaging time again.
      expect(Number(install.match(/^        timeout-minutes: (\d+)$/m)?.[1])).toBe(provenMinutes);
      expect(install).not.toContain("continue-on-error:");
    }
  }
});

// Evaluate the boolean subset used by these actual job conditions. GitHub adds
// success() when no status function is present, so a skipped audit ancestor must
// be represented in the fixture rather than treating prepare's success as enough.
// https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#status-check-functions
// Actionlint separately validates the complete workflow syntax.
function eligible(job, fixture, source = workflow) {
  const body = source.split(`\n  ${job}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0];
  const expression = body?.match(/^    if: (?:>-\s*\n\s*)?\$\{\{([\s\S]*?)\}\}/m)?.[1];
  if (!expression) throw new Error(`Missing job condition for ${job}`);
  return matchesCondition(expression, fixture);
}

function matchesCondition(expression, { github, needs, inputs = {}, cancelled = false, ancestors }) {
  const success = () => ancestors.every((result) => result === "success");
  if (!/\b(?:success|failure|always|cancelled)\s*\(/.test(expression) && !success()) return false;
  const js = expression.replace(/needs\.([\w-]+)/g, 'needs["$1"]')
    .replace("github.event.pull_request.labels.*.name", "github.event.pull_request.labels.map(label => label.name)");
  return runInNewContext(js, { github, needs, inputs, cancelled: () => cancelled, success, always: () => true,
    contains: (items, value) => items.includes(value) });
}

function context({ event = "pull_request", action = "labeled", fork = false, label = "ci:windows-signing", audit = "skipped", prepare = "success", cancelled = false } = {}) {
  return {
    github: { repository: "pwrdrvr/PwrGit", event_name: event, event: {
      action, release: { prerelease: false, draft: false }, label: { name: label }, pull_request: {
        head: { repo: { full_name: fork ? "contributor/PwrGit" : "pwrdrvr/PwrGit" } }, labels: [{ name: label }],
      },
    } },
    needs: { "distribution-audit": { result: audit }, "windows-prepare": { result: prepare } },
    ancestors: [audit, prepare], cancelled,
  };
}

test.each(["labeled", "synchronize", "reopened"])("signed PR smoke remains eligible after its audit is skipped (%s)", (action) => {
  const fixture = context({ action });
  expect(eligible("windows-prepare", fixture)).toBe(true);
  expect(eligible("windows-sign", fixture)).toBe(true);
});

test.each(["failure", "skipped", "cancelled"])("does not sign when preparation ends with %s", (prepare) => {
  expect(eligible("windows-sign", context({ prepare }))).toBe(false);
});

test.each([{ fork: true }, { label: "unrelated" }, { cancelled: true }])("does not prepare/sign an ineligible PR %#", (options) => {
  const fixture = context(options);
  expect(eligible("windows-prepare", fixture)).toBe(false);
  expect(eligible("windows-sign", { ...fixture, needs: { ...fixture.needs, "windows-prepare": { result: "skipped" } } })).toBe(false);
});

test.each(["push", "workflow_dispatch"])("prepares and signs an audited release (%s)", (event) => {
  const fixture = context({ event, audit: "success" });
  expect(eligible("windows-prepare", fixture)).toBe(true);
  expect(eligible("windows-sign", fixture)).toBe(true);
});

test("failed preflight and cancellation do not enter signing", () => {
  const fixture = context({ event: "push", audit: "failure", prepare: "skipped" });
  expect(eligible("windows-prepare", fixture)).toBe(false);
  expect(eligible("windows-sign", fixture)).toBe(false);
  expect(eligible("windows-sign", context({ cancelled: true }))).toBe(false);
});

const publisher = workflow.split("\n  publish-release-assets:\n")[1].split(/\n  [\w-]+:\n/)[0];
const publicationSteps = publisher.split(/^      - name: /m).slice(1);

test("publication downloads signed macOS targets once and publishes the same directory it retains", () => {
  const transfers = publicationSteps.filter(step => step.includes("uses: actions/") && step.includes("path: mac-dist"));
  expect(transfers.map(step => [
    step.match(/uses: actions\/(download|upload)-artifact@/)?.[1],
    step.match(/^          (?:name|pattern): (.*)$/m)?.[1],
  ])).toEqual([
    ["download", "signed-macos-*"],
    ["upload", "desktop-release-macos-artifacts"],
  ]);
  expect(transfers[0]).toContain("merge-multiple: true");
  expect(transfers[1]).toContain("retention-days: 90");
  expect(transfers[1]).not.toContain("overwrite: true");
  expect(workflow.match(/pattern: signed-macos-\*/g)).toHaveLength(1);
  expect(publicationSteps.at(-1)).toContain('publish-desktop-release.mjs "$RELEASE_TAG" mac-dist');
});

// The retry step runs on Ubuntu. Stub only GitHub's read APIs and compare
// actual directories so missing files and same-length byte changes are visible.
test.skipIf(process.platform === "win32")("publication retries retain the original recovery bundle", () => {
  const lookup = publicationSteps.find(step => step.includes("id: recovery"));
  const upload = publicationSteps.find(step => step.includes("name: desktop-release-macos-artifacts"));
  expect(publicationSteps.indexOf(lookup)).toBeLessThan(publicationSteps.indexOf(upload));
  expect(lookup).toContain("if: github.run_attempt != '1'");
  expect(upload).toContain("if: github.run_attempt == '1' || steps.recovery.outputs.missing == 'true'");
  const run = lookup.split("        run: |\n")[1];
  const ghStub = `gh() {
    case "$1" in
      api) [[ "$2" == "repos/fixture/repo/actions/runs/42/artifacts?name=desktop-release-macos-artifacts" ]] || return 2
           [[ "$COUNT" != unavailable ]] || return 1
           echo "$COUNT" ;;
      run) [[ "$2 $3 $4 $5 $6 $7 $8" == "download 42 --repo fixture/repo --name desktop-release-macos-artifacts --dir" ]] || return 2
           cp -R original/. "$9/" || return 1
           return "$DOWNLOAD_STATUS" ;;
      *) return 2 ;;
    esac
  }`;
  const root = mkdtempSync(join(tmpdir(), "pwrgit-retained-mac-"));
  try {
    mkdirSync(join(root, "original"));
    mkdirSync(join(root, "mac-dist"));
    writeFileSync(join(root, "original", "signed.dmg"), "signed");
    const output = join(root, "output");
    for (const [count, bytes, success, shouldUpload, downloadStatus = 0] of [
      ["0", "signed", true, true],
      ["1", "signed", true, false],
      ["1", "edited", false, false],
      ["1", null, false, false],
      ["unavailable", "signed", false, false],
      ["1", "signed", false, false, 1],
      ["2", "signed", false, false],
    ]) {
      writeFileSync(output, "");
      const asset = join(root, "mac-dist", "signed.dmg");
      if (bytes === null) rmSync(asset);
      else writeFileSync(asset, bytes);
      const step = spawnSync("bash", ["-ec", ghStub + "\n" + run], { cwd: root, encoding: "utf8",
        env: { ...process.env, COUNT: count, DOWNLOAD_STATUS: String(downloadStatus), RUNNER_TEMP: root, GITHUB_OUTPUT: output,
          GITHUB_RUN_ID: "42", GITHUB_REPOSITORY: "fixture/repo" } });
      expect(step.status === 0, step.stderr + step.stdout).toBe(success);
      expect(readFileSync(output, "utf8").trim()).toBe(shouldUpload ? "missing=true" : "");
      expect(readFileSync(join(root, "original", "signed.dmg"), "utf8")).toBe("signed");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a fully green release can publish, and successful Mac signers keep a recovery bundle", () => {
  const gate = publicationSteps.findIndex(step => step.includes("exit 1") && step.includes("needs."));
  const retain = publicationSteps.findIndex(step => step.includes("name: desktop-release-macos-artifacts"));
  const publish = publicationSteps.findIndex(step => step.includes("secrets.RELEASES_PAT"));
  expect(retain).toBeGreaterThanOrEqual(0);
  expect(gate).toBeGreaterThan(retain);
  expect(gate).toBeLessThan(publish);
  expect(publicationSteps[gate]).not.toContain("continue-on-error:");
  expect(publicationSteps[publish]).not.toMatch(/^        if:/m);
  const gateCondition = publicationSteps[gate].match(/if: \$\{\{(.*?)\}\}/)[1];
  const outcomes = ["success", "failure", "skipped", "cancelled"];
  const release = context({ event: "push" });
  function fixture(sign, linux, windows, { macosTest = "success", collector = "success", replay = "skipped", count = "0" } = {}) {
    return { ...release, needs: {
      prepare: { result: "success" },
      "macos-test": { result: macosTest },
      "macos-unit-results": { result: collector, outputs: { count } },
      "macos-unit-replay": { result: replay },
      sign: { result: sign },
      "linux-build": { result: linux },
      "windows-sign": { result: windows },
    }, ancestors: [sign, linux, windows] };
  }
  for (const sign of outcomes) {
    for (const linux of outcomes) {
      for (const windows of outcomes) {
        const run = fixture(sign, linux, windows);
        const collect = eligible("publish-release-assets", run);
        expect(collect).toBe(sign === "success");
        // Step status starts fresh inside the admitted job.
        const blocked = matchesCondition(gateCondition, { ...run, ancestors: [] });
        expect(collect && !blocked).toBe([sign, linux, windows].every(result => result === "success"));
      }
    }
  }
  const green = fixture("success", "success", "success");
  expect(eligible("publish-release-assets", { ...green, cancelled: true })).toBe(false);
  expect(eligible("publish-release-assets", { ...green, github: { event_name: "pull_request" } })).toBe(false);
});

function jobSection(source, name) {
  const body = source.split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0];
  if (!body) throw new Error(`Missing job: ${name}`);
  return body;
}

function assertMacosReleaseRetryWiring(source) {
  const macosTest = jobSection(source, "macos-test");
  const collector = jobSection(source, "macos-unit-results");
  const replay = jobSection(source, "macos-unit-replay");
  const sign = jobSection(source, "sign");
  const publish = jobSection(source, "publish-release-assets");

  expect(macosTest).toContain("shard: [1, 2]");
  expect(macosTest).toContain('PWRGIT_UNIT_PLATFORM: macos');
  expect(macosTest).toContain('PWRGIT_UNIT_MANIFEST: "true"');
  expect(macosTest).toContain(`PWRGIT_UNIT_PLAN: '{"macosUnit":[1,2]}'`);
  expect(macosTest).toContain("if: matrix.shard == 1");
  expect(macosTest).toContain("run: pnpm typecheck");
  expect(macosTest).toContain("uses: ./.github/actions/select-xcode-for-actool");
  expect(macosTest).toContain('PWRGIT_REQUIRE_ACTOOL: "1"');
  expect(macosTest).toContain("name: mac-test-helper");
  expect(macosTest).toContain("--reporter=./scripts/ci/vitest-ci-reporter.mjs");
  expect(macosTest).toContain("run: node scripts/ci/run-retry-failures.mjs unit-verify");
  expect(macosTest).toContain("run: pnpm exec node scripts/ci/run-retry-failures.mjs unit");
  expect(macosTest).toContain("name: unit-lane-result-macos-${{ matrix.shard }}-attempt-${{ github.run_attempt }}");
  expect(macosTest).toContain("if-no-files-found: error");

  // Only the initial unit-tests step may continue-on-error in macos-test;
  // collector and replay must never suppress step failures.
  for (const [jobName, body, allowedIds] of [
    ["macos-test", macosTest, new Set(["unit-tests"])],
    ["macos-unit-results", collector, new Set()],
    ["macos-unit-replay", replay, new Set()],
  ]) {
    const parts = body.split(/^      - /m);
    expect(parts[0], jobName).not.toMatch(/^\s*continue-on-error:/m);
    const found = new Set();
    for (const step of parts.slice(1)) {
      if (!/^\s*continue-on-error:/m.test(step)) continue;
      const id = step.match(/^        id: (.+)$/m)?.[1];
      expect(allowedIds.has(id), `${jobName}: unguarded continue-on-error in ${step.split("\n")[0]}`).toBe(true);
      found.add(id);
    }
    expect(found, jobName).toEqual(allowedIds);
  }

  expect(collector).toContain("needs: [prepare, macos-test]");
  expect(collector).toContain("pattern: unit-lane-result-macos-*");
  expect(collector).toContain(`PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}'`);
  expect(collector).toContain("run: node scripts/ci/unit-lane-results.mjs collect");

  expect(replay).toContain("runs-on: macos-26");
  expect(replay).toContain("needs: [prepare, macos-unit-results]");
  expect(replay).toContain("uses: ./.github/actions/select-xcode-for-actool");
  expect(replay).toContain('PWRGIT_REQUIRE_ACTOOL: "1"');
  expect(replay).toContain("name: mac-test-helper");
  expect(replay).toContain("pnpm --filter @pwrgit/desktop run rebuild:electron-native");
  expect(replay).toContain("pattern: unit-lane-result-macos-*");
  expect(replay).toContain(`PWRGIT_TEST_PLAN: '{"macosUnit":[1,2]}'`);
  expect(replay).toContain("PWRGIT_UNIT_REPLAY_DIGEST: ${{ needs.macos-unit-results.outputs.digest }}");
  expect(replay).toContain("run: node scripts/ci/unit-lane-results.mjs prepare");
  expect(replay).toContain("run: pnpm exec node scripts/ci/run-retry-failures.mjs macos-replay");
  expect(replay).toContain("name: unit-replay-verdict-macos-attempt-${{ github.run_attempt }}");

  expect(sign).toContain("needs: [prepare, macos-test, macos-unit-results, macos-unit-replay]");
  expect(publish).toContain("- macos-test");
  expect(publish).toContain("- macos-unit-results");
  expect(publish).toContain("- macos-unit-replay");
  expect(publish).toContain("run: node scripts/ci/require-unit-jobs.mjs macos-release");
}

test("macOS release signing and publication gate on all shards, collector, and exact replay only when needed", () => {
  assertMacosReleaseRetryWiring(workflow);

  const states = ["success", "failure", "skipped", "cancelled"];
  for (const event of ["push", "workflow_dispatch", "pull_request"]) {
    for (const prepare of states) {
      for (const macosTest of states) {
        for (const collector of states) {
          for (const replay of states) {
            for (const count of ["", "0", "1"]) {
              const run = {
                github: { repository: "pwrdrvr/PwrGit", event_name: event, event: {} },
                needs: {
                  prepare: { result: prepare },
                  "macos-test": { result: macosTest },
                  "macos-unit-results": { result: collector, outputs: { count } },
                  "macos-unit-replay": { result: replay },
                  sign: { result: "success" },
                  "linux-build": { result: "success" },
                  "windows-sign": { result: "success" },
                },
                ancestors: [prepare, collector],
                cancelled: false,
              };
              const replayExpected = event !== "pull_request" && prepare === "success" && collector === "success" && count === "1";
              expect(eligible("macos-unit-replay", run), `replay:${event}/${prepare}/${collector}/${count}`).toBe(replayExpected);

              const gateExpected = event !== "pull_request"
                && prepare === "success"
                && macosTest === "success"
                && collector === "success"
                && ((count === "0" && replay === "skipped") || (count === "1" && replay === "success"));
              expect(eligible("sign", { ...run, ancestors: [prepare, macosTest, collector, replay] }),
                `sign:${event}/${prepare}/${macosTest}/${collector}/${replay}/${count}`).toBe(gateExpected);
              expect(eligible("publish-release-assets", { ...run, ancestors: [prepare, macosTest, collector, replay, "success"] }),
                `publish:${event}/${prepare}/${macosTest}/${collector}/${replay}/${count}`).toBe(gateExpected);
            }
          }
        }
      }
    }
  }

  // Reject mutated gates: removing any critical receipt/gate step or widening continue-on-error fails.
  for (const snippet of [
    "run: node scripts/ci/run-retry-failures.mjs unit-verify",
    "run: pnpm exec node scripts/ci/run-retry-failures.mjs unit",
    "run: node scripts/ci/unit-lane-results.mjs collect",
    "run: node scripts/ci/unit-lane-results.mjs prepare",
    "run: pnpm exec node scripts/ci/run-retry-failures.mjs macos-replay",
    "needs: [prepare, macos-test, macos-unit-results, macos-unit-replay]",
    "run: node scripts/ci/require-unit-jobs.mjs macos-release",
  ]) {
    expect(() => assertMacosReleaseRetryWiring(workflow.replace(snippet, "# mutated gate")), snippet).toThrow();
  }
  expect(() => assertMacosReleaseRetryWiring(
    workflow.replace("      - name: Verify unit completion\n", "      - name: Verify unit completion\n        continue-on-error: true\n"),
  )).toThrow();
});

test("retrying the publication step reproduces the manifest and stable aliases from signed bytes", () => {
  const step = publicationSteps.find(body => body.includes("writeMacReleaseArtifacts"));
  const script = step.match(/node --input-type=module <<'NODE'\n([\s\S]*?)\n\s+NODE/)[1];
  const root = mkdtempSync(join(tmpdir(), "pwrgit-release-retry-"));
  try {
    mkdirSync(join(root, "apps/desktop/scripts"), { recursive: true });
    copyFileSync(new URL("../apps/desktop/scripts/mac-release-artifacts.mjs", import.meta.url),
      join(root, "apps/desktop/scripts/mac-release-artifacts.mjs"));
    writeFileSync(join(root, "apps/desktop/package.json"), '{"version":"1.2.3"}');
    // Simulate invocation from a Git hook. An inherited GIT_DIR would direct
    // both the fixture commit and the workflow's nested git show elsewhere.
    vi.stubEnv("GIT_DIR", join(root, "apps/desktop/package.json"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    env.GIT_CONFIG_GLOBAL = join(root, "empty.gitconfig");
    env.GIT_CONFIG_NOSYSTEM = "1";
    const options = { cwd: root, env, encoding: "utf8" };
    const git = (...args) => execFileSync("git", args, options);
    git("init", "--quiet");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "--allow-empty", "-qm", "Release source");
    const expectedDate = new Date(git("show", "-s", "--format=%cI", "HEAD").trim()).toISOString();
    const dist = join(root, "mac-dist");
    mkdirSync(dist);
    for (const arch of ["universal", "arm64"]) {
      for (const suffix of [".dmg", "-mac.zip", "-mac.zip.blockmap"]) {
        writeFileSync(join(dist, `PwrGit-1.2.3-${arch}${suffix}`), arch + suffix);
      }
    }
    function assemble() {
      execFileSync(process.execPath, ["--input-type=module", "-e", script], options);
      return readFileSync(join(dist, "latest-mac.yml"), "utf8");
    }
    const first = assemble();
    expect(JSON.parse(first).releaseDate).toBe(expectedDate);
    expect(assemble()).toBe(first);
    expect(readFileSync(join(dist, "PwrGit.dmg"), "utf8")).toBe("universal.dmg");
    expect(readFileSync(join(dist, "PwrGit-arm64.dmg"), "utf8")).toBe("arm64.dmg");
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

function linuxContext({ event = "pull_request", action = "synchronize", label, labels = [], fork = false } = {}) {
  const fixture = context({ event, action, fork, label });
  fixture.github.event.pull_request.labels = labels.map((name) => ({ name }));
  return { ...fixture, ancestors: [] };
}

test.each([
  { action: "labeled", label: "ci:linux-packages", labels: ["ci:linux-packages"] },
  { action: "synchronize", labels: ["ci:linux-packages"] },
  { action: "reopened", labels: ["build-preview", "ci:linux-packages"] },
])("packages Linux for a PR that opted in ($action)", (options) => {
  expect(eligible("linux-build", linuxContext(options))).toBe(true);
});

test.each([
  { action: "synchronize" },
  { action: "reopened" },
  { action: "labeled", label: "build-preview", labels: ["build-preview"] },
  { action: "labeled", label: "ci:windows-signing", labels: ["ci:windows-signing"] },
  // Adding an unrelated label must not re-run packaging the label already ran.
  { action: "labeled", label: "build-preview", labels: ["build-preview", "ci:linux-packages"] },
  { action: "labeled", label: "ci:linux-packages", labels: ["ci:linux-packages"], fork: true },
])("does not package Linux for an unlabeled, re-labeled or fork PR %#", (options) => {
  expect(eligible("linux-build", linuxContext(options))).toBe(false);
});

test.each(["push", "workflow_dispatch"])("always packages Linux for a release (%s)", (event) => {
  expect(eligible("linux-build", linuxContext({ event }))).toBe(true);
});

test("opening an unlabeled PR does not start the release workflow", () => {
  const types = workflow.split("\n  pull_request:\n")[1]?.split(/\n\S/)[0].match(/^ {6}- (\w+)$/gm);
  expect(types?.map((line) => line.trim().slice(2))).toEqual(["labeled", "synchronize", "reopened"]);
});

const distributionWorkflow = readFileSync(new URL("../.github/workflows/package-distribution.yml", import.meta.url), "utf8");

test.each(["workflow_dispatch", "release", "schedule"])("read-only package audit cannot dispatch Homebrew (%s)", (event) => {
  const fixture = context({ event, audit: "success" });
  fixture.github.ref = "refs/heads/main";
  // Successful dependencies exercise the explicit audit-only guard instead of
  // passing solely because preparation happens to be skipped by today's DAG.
  expect(eligible("homebrew", { ...fixture, inputs: { audit_only: true } }, distributionWorkflow)).toBe(false);
  expect(eligible("homebrew", { ...fixture, inputs: { audit_only: false } }, distributionWorkflow)).toBe(true);
});

test("PR package validation cannot publish Homebrew", () => {
  const fixture = context({ audit: "success" });
  fixture.github.ref = "refs/heads/main";
  expect(eligible("homebrew", { ...fixture, inputs: { audit_only: false } }, distributionWorkflow)).toBe(false);
});

test.each(["pull_request", "schedule", "release", "workflow_dispatch"])("routine distribution checks never download installers (%s)", (event) => {
  const fixture = context({ event, audit: "success" });
  fixture.github.event.release = { prerelease: false, draft: false };
  expect(eligible("prepare", fixture, distributionWorkflow)).toBe(false);
});

test("native validation requires an explicit manual opt-in and cannot override audit-only", () => {
  const fixture = context({ event: "workflow_dispatch", audit: "success" });
  expect(eligible("prepare", { ...fixture, inputs: { validate_assets: true } }, distributionWorkflow)).toBe(true);
  expect(eligible("prepare", { ...fixture, inputs: { validate_assets: true, audit_only: true } }, distributionWorkflow)).toBe(false);
  expect(eligible("prepare", { ...fixture, ancestors: ["failure"], inputs: { validate_assets: true } }, distributionWorkflow)).toBe(false);
  expect(eligible("prepare", { ...fixture, inputs: { force_validation: true } }, distributionWorkflow)).toBe(false);
  expect(eligible("prepare", { ...fixture, inputs: { validate_assets: true, force_validation: true } }, distributionWorkflow)).toBe(true);
  expect(eligible("prepare", { ...fixture, inputs: { validate_assets: true, force_validation: true, audit_only: true } }, distributionWorkflow)).toBe(false);
});

test.each(["pull_request", "schedule", "release"])("native-validation input cannot enable automatic downloads (%s)", (event) => {
  const fixture = context({ event, audit: "success" });
  expect(eligible("prepare", { ...fixture, inputs: { validate_assets: true } }, distributionWorkflow)).toBe(false);
});

test.each(["homebrew", "freshness"])("scheduled %s does not depend on skipped native validation", (job) => {
  const body = distributionWorkflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
  expect(body.match(/^    needs: (.*)$/m)[1]).not.toContain("prepare");
  const fixture = context({ event: "schedule", audit: "success" });
  fixture.github.ref = "refs/heads/main";
  expect(eligible(job, fixture, distributionWorkflow)).toBe(true);
});

test.each(["macos", "windows", "submissions"])("%s remains downstream of explicitly opted-in preparation", (job) => {
  const body = distributionWorkflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
  expect(body.match(/^    needs: (.*)$/m)[1]).toContain("prepare");
  // No job-level status override may bypass the skipped preparation ancestor.
  expect(body.match(/^    if:/m)).toBeNull();
});

test("scheduled publication freshness is reported even after Homebrew synchronization fails", () => {
  const fixture = context({ event: "schedule", audit: "success" });
  expect(eligible("freshness", { ...fixture, ancestors: ["success", "failure"] }, distributionWorkflow)).toBe(true);
  expect(eligible("freshness", { ...fixture, cancelled: true }, distributionWorkflow)).toBe(false);
});

test.each([{ prerelease: true, draft: false }, { prerelease: false, draft: true }])("ineligible release cannot sync Homebrew %#", (release) => {
  const fixture = context({ event: "release", audit: "success" });
  fixture.github.event.release = release;
  expect(eligible("homebrew", fixture, distributionWorkflow)).toBe(false);
});
