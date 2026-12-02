// Run after fetching the landed release checkpoint, immediately before tagging.
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

const manifest = "apps/desktop/package.json";
const productChecks = ["Typecheck", "Build", "Test", "Desktop E2E"];

export function requireFullCi(run, branch, allowedShas) {
  if (run.workflowName !== "CI" || !["push", "workflow_dispatch"].includes(run.event) ||
      run.headBranch !== branch || !allowedShas.includes(run.headSha) ||
      run.status !== "completed" || run.conclusion !== "success") {
    throw new Error("Expected a completed successful release-branch CI run on the checkpoint or its eligible source.");
  }
  const successful = run.jobs.filter((job) => job.conclusion === "success");
  const classifier = successful.find((job) => job.name === "Classify Changes");
  const full = classifier?.steps.some((step) => step.name === "Full product test selection" && step.conclusion === "success");
  if (!full || !productChecks.every((name) => successful.some((job) => job.name === name))) {
    throw new Error("Full product selection and successful Typecheck, Build, Test and Desktop E2E checks are required.");
  }
}

export function eligibleShas(branch, cwd) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
  const checkpoint = git("rev-parse", "HEAD");
  if (checkpoint !== git("rev-parse", `refs/remotes/origin/${branch}`)) {
    throw new Error("Fetch and check out the landed release-branch checkpoint.");
  }
  const [parent, ...otherParents] = git("show", "-s", "--format=%P", checkpoint).split(" ");
  if (!parent || otherParents.length) return [checkpoint];
  const files = git("diff", "--name-only", "--no-renames", "-z", parent, checkpoint).split("\0").filter(Boolean);
  if (!files.includes(manifest) || files.some((file) => file !== manifest && file !== "CHANGELOG.md")) return [checkpoint];
  // A dependency or build-script change in the desktop manifest is a product change.
  const before = JSON.parse(git("show", `${parent}:${manifest}`));
  const after = JSON.parse(git("show", `${checkpoint}:${manifest}`));
  if (before.version === after.version) return [checkpoint];
  return isDeepStrictEqual({ ...before, version: after.version }, after) ? [checkpoint, parent] : [checkpoint];
}

if (isCliEntrypoint(import.meta.url)) {
  const [branch, runId] = process.argv.slice(2);
  if (!branch || !/^\d+$/.test(runId)) throw new Error("Usage: node scripts/release/check-full-ci.mjs <release-branch> <run-id>");
  const allowed = eligibleShas(branch, process.cwd());
  const fields = "workflowName,event,headBranch,headSha,status,conclusion,jobs,url";
  const run = JSON.parse(execFileSync("gh", ["run", "view", runId, "--repo", "pwrdrvr/PwrGit", "--json", fields], { encoding: "utf8" }));
  requireFullCi(run, branch, allowed);
  console.log(`Full product CI for ${run.headSha} succeeded: ${run.url}`);
}
