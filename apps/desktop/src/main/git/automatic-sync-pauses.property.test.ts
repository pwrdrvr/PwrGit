import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AutomaticSyncPause, AutomaticSyncPauseSource } from "@pwrgit/shared";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));

import { AutomaticSyncPauses } from "./automatic-sync-pauses";
import { gitCpuMonitor } from "./git-cpu-monitor";

type ModelState = {
  paused: AutomaticSyncPauseSource | null;
  stayResumed: boolean;
};

type Step =
  | { kind: "cpuRun"; repoId: string }
  | { kind: "manualPause"; repoId: string }
  | { kind: "resume"; repoId: string }
  | { kind: "restart" };

const REPOS = ["alpha", "beta"] as const;

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("cpuRun" as const), repoId: fc.constantFrom(...REPOS) }),
  fc.record({ kind: fc.constant("manualPause" as const), repoId: fc.constantFrom(...REPOS) }),
  fc.record({ kind: fc.constant("resume" as const), repoId: fc.constantFrom(...REPOS) }),
  fc.constant({ kind: "restart" as const })
);

describe("AutomaticSyncPauses state machine", () => {
  it("keeps resumed repositories resumed across high-CPU runs and restarts, while honoring manual pause", async () => {
    const measured = vi.spyOn(gitCpuMonitor, "measure").mockImplementation(async (work, exceeded) => {
      await work();
      exceeded({ cpuMs: 20_000, command: "fetch" });
    });
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 25 }), async (steps) => {
          const db = openDatabase(":memory:");
          try {
            const profileId = new ProfileService(db).create({
              name: "Work",
              email: "work@example.test",
              roots: []
            }).id;
            for (const id of REPOS) {
              db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
                .run(id, profileId, id, `/repos/${id}`);
            }

            let sut = new AutomaticSyncPauses(db);
            const model = new Map<string, ModelState>(
              REPOS.map((id) => [id, { paused: null, stayResumed: false }])
            );

            for (const step of steps) {
              if (step.kind === "restart") {
                sut = new AutomaticSyncPauses(db);
              } else if (step.kind === "cpuRun") {
                const state = model.get(step.repoId)!;
                let receivedPause: AutomaticSyncPause | undefined;
                await sut.run(profileId, { id: step.repoId, name: step.repoId }, "soft-pull", async (p) => {
                  receivedPause = p;
                });
                if (state.paused !== null) {
                  expect(receivedPause?.source).toBe(state.paused);
                } else {
                  expect(receivedPause).toBeUndefined();
                  if (!state.stayResumed) state.paused = "cpu";
                }
              } else if (step.kind === "manualPause") {
                const state = model.get(step.repoId)!;
                const result = sut.pause(profileId, step.repoId);
                if (state.paused === null) state.paused = "manual";
                expect(result?.source).toBe(state.paused);
              } else {
                const state = model.get(step.repoId)!;
                const resumed = sut.resume(profileId, step.repoId);
                expect(resumed).toBe(state.paused !== null);
                if (state.paused !== null) {
                  state.paused = null;
                  state.stayResumed = true;
                }
              }

              const listed = new Map(sut.list(profileId).map((p) => [p.repoId, p]));
              for (const id of REPOS) {
                const state = model.get(id)!;
                expect(sut.isPaused(id)).toBe(state.paused !== null);
                expect(sut.isAutoPauseDisabled(id)).toBe(state.stayResumed);
                expect(listed.get(id)?.source ?? null).toBe(state.paused);
              }
            }
          } finally {
            db.close();
          }
        }),
        { numRuns: 40 }
      );
    } finally {
      measured.mockRestore();
    }
  });
});
