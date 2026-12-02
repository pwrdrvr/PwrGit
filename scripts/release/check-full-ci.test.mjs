import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { eligibleShas, requireFullCi } from "./check-full-ci.mjs";

it("requires full discovery and every product gate on the exact successful release-branch run", () => {
  const step = { name: "Full product test selection", conclusion: "success" };
  const jobs = ["Classify Changes", "Typecheck", "Build", "Test", "Desktop E2E"]
    .map((name) => ({ name, conclusion: "success", steps: name === "Classify Changes" ? [step] : [] }));
  const run = { workflowName: "CI", event: "push", headBranch: "main", headSha: "source", status: "completed", conclusion: "success", jobs };
  const check = (changes) => requireFullCi({ ...run, ...changes }, "main", ["checkpoint", "source"]);
  for (const event of ["push", "workflow_dispatch"]) for (const headSha of ["source", "checkpoint"]) {
    expect(() => check({ event, headSha })).not.toThrow();
  }
  for (const invalid of [{ workflowName: "MCP native transport" }, { event: "pull_request" }, { headBranch: "topic" },
    { headSha: "older" }, { status: "in_progress" }, { conclusion: "failure" }, { jobs: [] }]) {
    expect(() => check(invalid)).toThrow();
  }
  for (const job of jobs) for (const conclusion of ["skipped", "failure", "cancelled"]) {
    expect(() => check({ jobs: jobs.map((item) => item === job ? { ...item, conclusion } : item) })).toThrow();
  }
  for (const steps of [[], [{ ...step, conclusion: "skipped" }]]) {
    expect(() => check({ jobs: [{ ...jobs[0], steps }, ...jobs.slice(1)] })).toThrow();
  }
});

it("allows reuse of the direct parent only for a landed version and changelog checkpoint", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pwrgit-release-ci-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  const manifest = join(cwd, "apps/desktop/package.json");
  function commit() {
    git("add", ".");
    git("commit", "-qm", "fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    return git("rev-parse", "HEAD");
  }
  try {
    git("init", "-q", "-b", "main");
    mkdirSync(join(cwd, "apps/desktop"), { recursive: true });
    writeFileSync(manifest, '{"version":"1"}');
    const source = commit();
    writeFileSync(manifest, '{"version":"2"}');
    writeFileSync(join(cwd, "CHANGELOG.md"), "release");
    const checkpoint = commit();
    expect(eligibleShas("main", cwd)).toEqual([checkpoint, source]);
    writeFileSync(manifest, '{"version":"3","main":"new.js"}');
    const changedManifest = commit();
    expect(eligibleShas("main", cwd)).toEqual([changedManifest]);
    writeFileSync(manifest, '{"version":"4","main":"new.js"}');
    writeFileSync(join(cwd, "product.js"), "export {};");
    const changedSource = commit();
    expect(eligibleShas("main", cwd)).toEqual([changedSource]);
    git("checkout", "-q", checkpoint);
    expect(() => eligibleShas("main", cwd)).toThrow(/landed/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
