import { createRoot } from "react-dom/client";
import {
  ok,
  type MaintenanceAction,
  type MaintenanceProgress,
  type MaintenanceRepo,
  type MaintenanceRepoResult,
  type MaintenanceSummary
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { MaintenanceDialog } from "../../../src/renderer/src/features/sidebar/MaintenanceDialog";

type RepairRequest = { operationId: string; profileId: string; action: MaintenanceAction };
const listeners = new Set<(event: MaintenanceProgress) => void>();
let profileRepos: Pick<MaintenanceRepo, "id" | "name">[] = [
  { id: "atlas", name: "atlas-client" },
  { id: "beacon", name: "beacon-api" }
];
let repair: { request: RepairRequest; resolve: (summary: MaintenanceSummary) => void } | undefined;
let seq = 0;
const startedAt = "2026-11-19T12:00:00Z";

function progress(event: Omit<MaintenanceProgress, "operationId" | "profileId" | "seq">): void {
  if (repair === undefined) throw new Error("Repair must be requested before delivery");
  const { operationId, profileId } = repair.request;
  const payload = { ...event, operationId, profileId, seq: ++seq };
  for (const listener of listeners) listener(payload);
}

const bridge = {
  profileId: "demo", platform: "darwin",
  appearance: { theme: "light", resolvedTheme: "light" },
  dispatch: async (name: string, request: RepairRequest): Promise<unknown> => {
    if (name === "settings:read") return ok({ general: { branchCleanupPrProof: true, branchCleanupKeepDays: 7 } });
    if (name === "repo:list") return ok(profileRepos);
    if (name === "maintenance:run" && request.action.kind === "repair-worktrees") {
      const summary = await new Promise<MaintenanceSummary>((resolve) => {
        repair = { request, resolve };
        seq = 0;
      });
      return ok(summary);
    }
    return ok(null);
  },
  on: (channel: string, listener: (event: MaintenanceProgress) => void) => {
    if (channel === "maintenance:progress") listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getAppMenuModel: async () => [], popupAppMenu: () => undefined,
  runWindowControl: async () => undefined, readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["theme"] = "light";
document.documentElement.dataset["platform"] = "darwin";
await Promise.all([
  '400 13px "Geist Sans"', '500 11px "Geist Sans"', '600 13px "Geist Sans"', '700 12px "Geist Sans"',
  '400 11px "Geist Mono"', '500 10px "Geist Mono"', '600 11px "Geist Mono"'
].map((font) => document.fonts.load(font)));
await document.fonts.ready;
// Snapshot before mounting: layout tests must not pass just because the
// dialog happened to finish loading its faces before an assertion ran.
(window as unknown as { __maintenanceFonts: { family: string; weight: string; status: string }[] }).__maintenanceFonts =
  [...document.fonts].map((face) => ({ family: face.family.replaceAll('"', ""), weight: face.weight, status: face.status }));
const root = createRoot(document.getElementById("root")!);
const mount = (repairOnly = false): void => {
  root.render(<MaintenanceDialog key={repairOnly ? "repair" : "default"} profileId="demo" platform="darwin"
    {...(repairOnly ? { initialPlan: { repair: true, worktrees: false, branches: false, clones: false, gc: false } } : {})}
    onClose={() => undefined} onRemoveWorktrees={async () => ({ removed: [], keptDirty: [], failed: [] })} />);
};
mount();

const repairHarness = {
  mountRepairPlan: (repos: MaintenanceRepo[]) => {
    profileRepos = repos;
    mount(true);
  },
  requested: () => repair !== undefined,
  progress,
  finish: (results: MaintenanceRepoResult[]) => {
    if (repair === undefined) throw new Error("Repair must be requested before delivery");
    const summary: MaintenanceSummary = {
      operationId: repair.request.operationId, startedAt, finishedAt: "2026-11-19T12:00:01Z", cancelled: false, results
    };
    progress({ phase: "finished", summary });
    repair.resolve(summary);
    repair = undefined;
  }
};

declare global {
  interface Window {
    __repairHarness: typeof repairHarness;
  }
}
window.__repairHarness = repairHarness;
