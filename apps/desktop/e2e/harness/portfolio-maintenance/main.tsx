import { createRoot } from "react-dom/client";
import { ok, type GitReflinkStatus, type MaintenanceRepo, type MaintenanceRepoResult, type ReshareWorktreeResult } from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { MaintenanceDialog } from "../../../src/renderer/src/features/sidebar/MaintenanceDialog";
import type { MaintenancePlan } from "../../../src/renderer/src/features/sidebar/MaintenancePlan";

/**
 * A Combined maintenance run that went well, for a portfolio render
 * (`portfolio-renders.spec.ts`): Clones re-shares the linked worktrees
 * copy-on-write, then garbage collection packs each repository. All contrived:
 * invented repositories, paths, counts and sizes, against a fake bridge.
 */
const repo = (name: string): MaintenanceRepo => ({ id: name, name, path: `/Users/dana/src/${name}`, profileId: "demo", profileName: "Demo" });
const MiB = 1024 * 1024;
const shared = (name: string, branch: string, files: number, bytes: number): ReshareWorktreeResult => ({
  worktreeId: `${name}:${branch}`, path: `/Users/dana/src/${name}-worktrees/${branch.split("/").pop()}`, branch,
  outcome: "reshared", message: `${files.toLocaleString("en-US")} files re-shared.`,
  reshared: files, alreadyShared: 0, skipped: 0, failed: 0, sharedBytes: bytes
});
const already = (name: string, branch: string, files: number): ReshareWorktreeResult => ({
  worktreeId: `${name}:${branch}`, path: `/Users/dana/src/${name}-worktrees/${branch.split("/").pop()}`, branch,
  outcome: "already_shared", message: "Already shared.", reshared: 0, alreadyShared: files, skipped: 0, failed: 0, sharedBytes: 0
});
const clones = (name: string, worktrees: ReshareWorktreeResult[]): MaintenanceRepoResult => {
  const files = worktrees.reduce((sum, wt) => sum + wt.reshared, 0);
  return {
    repo: repo(name), outcome: "success",
    message: `main up to date · ${worktrees.length} ${worktrees.length === 1 ? "worktree" : "worktrees"} · ${files > 0 ? `${files.toLocaleString("en-US")} files re-shared` : "nothing new to share"}.`,
    reshare: { main: { outcome: "up_to_date", branch: "main", defaultBranch: "main", message: "main up to date." }, worktrees }
  };
};
const reshareResults: MaintenanceRepoResult[] = [
  clones("acme-web", [shared("acme-web", "feat/checkout-redesign", 1842, 412 * MiB), shared("acme-web", "fix/session-timeout", 1836, 409 * MiB),
    shared("acme-web", "agent/cart-rounding", 1851, 414 * MiB), already("acme-web", "chore/bump-deps", 1829)]),
  clones("acme-api", [shared("acme-api", "feat/rate-limits", 964, 188 * MiB)]),
  clones("billing-service", [shared("billing-service", "fix/invoice-rounding", 711, 96 * MiB)]),
  clones("acme-mobile", [shared("acme-mobile", "fix/gateway-timeout", 2310, 538 * MiB)])
];
const collected = (name: string, before: number, after: number): MaintenanceRepoResult => ({
  repo: repo(name), outcome: "success", message: "Collected.", beforeBytes: before * MiB, afterBytes: after * MiB
});
const gcResults: MaintenanceRepoResult[] = [
  collected("acme-web", 612, 438), collected("acme-api", 240, 197), collected("billing-service", 131, 118),
  collected("acme-mobile", 705, 522), collected("design-tokens", 22, 21), collected("infra-terraform", 58, 49)
];
const reflink: GitReflinkStatus = { path: "/Applications/PwrGit.app/Contents/Resources/git/bin/git", version: "git version 2.56.0-dev-pwrgit.3", support: { checkout: true, reshare: true }, enabled: true, active: true };
const calls: string[] = [];
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const summary = (results: MaintenanceRepoResult[], seconds: number) => ({
  operationId: "demo", startedAt: "2026-12-03T15:00:00Z", finishedAt: new Date(Date.parse("2026-12-03T15:00:00Z") + seconds * 1000).toISOString(),
  cancelled: false, results
});
const bridge = {
  profileId: "demo", platform: "darwin",
  dispatch: async (name: string, req: { action?: { kind: string } }) => {
    calls.push(req?.action?.kind === undefined ? name : `${name}:${req.action.kind}`);
    if (name === "git:reflinkSupport") return ok(reflink);
    if (name === "settings:read") return ok({ general: { maintenanceBranchMode: "auto", branchCleanupPrProof: true, branchCleanupKeepDays: null } });
    if (name === "maintenance:current") return ok(null);
    // The dialog times the run on the wall clock; an instant answer reads "took 0s".
    if (name === "maintenance:run" && req.action?.kind === "reshare") return pause(9_000).then(() => ok(summary(reshareResults, 9)));
    if (name === "maintenance:run" && req.action?.kind === "gc") return pause(5_000).then(() => ok(summary(gcResults, 5)));
    return ok(null);
  },
  on: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["theme"] = "light";
document.documentElement.dataset["platform"] = "darwin";
const plan: MaintenancePlan = { repair: false, worktrees: false, branches: false, clones: true, gc: true };
const ready = (async () => {
  await Promise.all([
    '400 13px "Geist Sans"', '500 11px "Geist Sans"', '600 13px "Geist Sans"', '700 12px "Geist Sans"',
    '400 11px "Geist Mono"', '500 10px "Geist Mono"', '600 11px "Geist Mono"'
  ].map((font) => document.fonts.load(font)));
  await document.fonts.ready;
  createRoot(document.getElementById("root")!).render(<MaintenanceDialog profileId="demo" platform="darwin" initialTab="combined"
    initialPlan={plan} autoStart onClose={() => undefined} onRemoveWorktrees={async () => ({ removed: [], keptDirty: [], failed: [] })} />);
})();
(window as unknown as { __harness: unknown }).__harness = { ready, calls };
