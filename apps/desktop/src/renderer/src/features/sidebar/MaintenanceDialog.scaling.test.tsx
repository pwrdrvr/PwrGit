// @vitest-environment jsdom
/**
 * One progress event may cost time in proportion to the list it redraws, never
 * to its square: Maintenance reports a few events for each repository.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MaintenanceProgress, MaintenanceRepo } from "@pwrgit/shared";

const { dispatch, subscribe } = vi.hoisted(() => ({ dispatch: vi.fn(), subscribe: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch, subscribe }));

import { MaintenanceDialog } from "./MaintenanceDialog";

/** Repository ids read while drawing one event, with `size` cards already up. */
async function idReadsPerEvent(size: number): Promise<number> {
  let reads = 0;
  const repos = Array.from({ length: size }, (_, index): MaintenanceRepo => ({
    get id() {
      reads += 1;
      return `repo-${index}`;
    },
    name: `repo-${index}`, path: `/repos/${index}`, profileId: "p", profileName: "Demo"
  }));
  let listener: ((event: MaintenanceProgress) => void) | undefined;
  subscribe.mockImplementation((_name: string, handler: typeof listener) => {
    listener = handler;
    return () => undefined;
  });
  dispatch.mockImplementation((name: string) =>
    name === "maintenance:run" ? new Promise(() => undefined)
      : Promise.resolve({ ok: name !== "settings:read", value: null, error: { message: "" } }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <MaintenanceDialog
      initialTab="gc" profileId="p" platform="linux" onClose={() => undefined}
      onRemoveWorktrees={async () => ({ removed: [], keptDirty: [], failed: [] })}
    />
  ));
  await act(async () =>
    [...container.querySelectorAll("button")].find((el) => el.textContent === "Run garbage collection")!.click());
  const { operationId } = dispatch.mock.calls.findLast(([name]) => name === "maintenance:run")![1] as { operationId: string };
  const event = (fields: object): MaintenanceProgress =>
    ({ operationId, profileId: "p", ...fields }) as unknown as MaintenanceProgress;
  await act(async () => {
    listener!(event({ phase: "started", repos }));
    for (const repo of repos) {
      listener!(event({
        phase: "repo_finished", repo,
        result: { repo, outcome: "success", message: "", beforeBytes: 9 * 1024 ** 2, afterBytes: 1024 }
      }));
    }
  });
  expect(container.querySelectorAll(".bulk-sync__repo")).toHaveLength(size);
  reads = 0;
  await act(async () => listener!(event({ phase: "repo_progress", repo: repos[0]!, detail: "Packing" })));
  await act(async () => root.unmount());
  container.remove();
  return reads;
}

it("draws one progress event in linear time", async () => {
  const [small, large] = [await idReadsPerEvent(40), await idReadsPerEvent(160)];
  expect(large / small).toBeLessThan(6);
});
