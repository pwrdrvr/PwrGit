import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AutomaticSyncPause } from "@pwrgit/shared";
import {
  emptyPauseView,
  foldPauseEvent,
  hydratePauseView,
  resumedPauseView,
  type AutomaticSyncPauseEvent,
  type PauseView
} from "./automatic-sync-pauses";

/*
 * The oracle is main itself, modelled: a durable pause per (profile, repo),
 * set only on the transition into it and cleared by a resume, each emitting
 * one `remote:automaticSyncPauseChanged`. A window for profile "work" opens
 * somewhere in that history (restart hydration), subscribes, sends its list
 * request, main snapshots at some later step, and the reply lands later
 * still. Every event after the subscription reaches the window in order,
 * sometimes twice. The window may also resume a pause itself, and its reply
 * may land after a re-trip.
 *
 * Whatever the interleaving, once the reply has landed the window must show
 * exactly main's pauses for its profile, and must have announced exactly the
 * trips for its profile that happened while it was subscribed: none from
 * hydration, none from another profile, none twice.
 */

const PROFILE = "work";
const OTHER = "personal";
const REPOS = ["atlas", "ledger", "quill"] as const;

type Op =
  | { kind: "trip"; profileId: string; repoId: string }
  | { kind: "manualPause"; profileId: string; repoId: string }
  | { kind: "resume"; profileId: string; repoId: string }
  | { kind: "resumeHere"; repoId: string }
  | { kind: "duplicate" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant("trip" as const),
    profileId: fc.constantFrom(PROFILE, OTHER),
    repoId: fc.constantFrom(...REPOS)
  }),
  fc.record({
    kind: fc.constant("manualPause" as const),
    profileId: fc.constantFrom(PROFILE, OTHER),
    repoId: fc.constantFrom(...REPOS)
  }),
  fc.record({
    kind: fc.constant("resume" as const),
    profileId: fc.constantFrom(PROFILE, OTHER),
    repoId: fc.constantFrom(...REPOS)
  }),
  fc.record({ kind: fc.constant("resumeHere" as const), repoId: fc.constantFrom(...REPOS) }),
  fc.constant({ kind: "duplicate" as const })
);

const scenarioArb = fc
  .record({
    ops: fc.array(opArb, { maxLength: 40 }),
    // Subscribe ≤ snapshot ≤ reply, as fractions of the history.
    marks: fc.tuple(fc.nat(40), fc.nat(40), fc.nat(40)).map((m) => m.sort((a, b) => a - b)),
    // How many steps later the window's own resume reply lands.
    replyLag: fc.nat(4)
  })
  .map(({ ops, marks, replyLag }) => ({
    ops,
    subscribeAt: Math.min(marks[0]!, ops.length),
    snapshotAt: Math.min(marks[1]!, ops.length),
    replyAt: Math.min(marks[2]!, ops.length),
    replyLag
  }));

type Scenario = {
  ops: Op[];
  subscribeAt: number;
  snapshotAt: number;
  replyAt: number;
  replyLag: number;
};

const key = (profileId: string, repoId: string) => `${profileId}/${repoId}`;

function run(scenario: Scenario) {
  const main = new Map<string, AutomaticSyncPause>();
  let clock = 1_000;
  let view: PauseView | null = null;
  let snapshot: AutomaticSyncPause[] | null = null;
  let lastEvent: AutomaticSyncPauseEvent | null = null;
  const alerts: AutomaticSyncPause[] = [];
  const expectedAlerts: AutomaticSyncPause[] = [];
  const pendingReplies: { at: number; resumed: AutomaticSyncPause }[] = [];

  const deliver = (event: AutomaticSyncPauseEvent) => {
    // Before the subscription nothing is received, so nothing repeats.
    if (view === null) return;
    lastEvent = event;
    const folded = foldPauseEvent(view, event);
    view = folded.view;
    if (folded.alert !== null) alerts.push(folded.alert);
  };
  const resumeInMain = (profileId: string, repoId: string) => {
    if (!main.delete(key(profileId, repoId))) return;
    deliver({ profileId, repoId, pause: null });
  };

  const step = (at: number) => {
    if (at === scenario.subscribeAt) view = emptyPauseView(PROFILE);
    if (at === scenario.snapshotAt) {
      snapshot = [...main.entries()]
        .filter(([k]) => k.startsWith(`${PROFILE}/`))
        .map(([, pause]) => pause);
    }
    if (at === scenario.replyAt && view !== null) view = hydratePauseView(view, snapshot ?? []);
    for (const reply of pendingReplies.filter((r) => r.at === at)) {
      if (view !== null) view = resumedPauseView(view, reply.resumed);
    }
  };

  scenario.ops.forEach((op, at) => {
    step(at);
    clock += 1;
    switch (op.kind) {
      case "trip": {
        const k = key(op.profileId, op.repoId);
        if (main.has(k)) break;
        const pause: AutomaticSyncPause = {
          repoId: op.repoId,
          repoName: op.repoId,
          pausedAtMs: clock,
          source: "cpu",
          mode: "fetch",
          cpuMs: 15_000 + clock,
          command: "fetch"
        };
        main.set(k, pause);
        if (view !== null && op.profileId === PROFILE) expectedAlerts.push(pause);
        deliver({ profileId: op.profileId, repoId: op.repoId, pause });
        break;
      }
      case "manualPause": {
        const k = key(op.profileId, op.repoId);
        if (main.has(k)) break;
        const pause: AutomaticSyncPause = {
          repoId: op.repoId,
          repoName: op.repoId,
          pausedAtMs: clock,
          source: "manual",
          mode: "fetch",
          cpuMs: 0,
          command: ""
        };
        main.set(k, pause);
        // Manual pauses never raise the CPU-budget alert toast.
        deliver({ profileId: op.profileId, repoId: op.repoId, pause });
        break;
      }
      case "resume":
        resumeInMain(op.profileId, op.repoId);
        break;
      case "resumeHere": {
        // Only a pause the window shows has a Resume to press.
        const shown = view?.pauses.get(op.repoId);
        if (shown === undefined) break;
        resumeInMain(PROFILE, op.repoId);
        pendingReplies.push({ at: at + 1 + scenario.replyLag, resumed: shown });
        break;
      }
      case "duplicate":
        if (lastEvent !== null) deliver(lastEvent);
        break;
    }
  });
  // Drain: everything still in flight lands.
  for (let at = scenario.ops.length; at <= scenario.ops.length + 5; at += 1) step(at);

  const mainForProfile = new Map(
    [...main.entries()]
      .filter(([k]) => k.startsWith(`${PROFILE}/`))
      .map(([, pause]) => [pause.repoId, pause])
  );
  return { view: view as PauseView | null, mainForProfile, alerts, expectedAlerts };
}

describe("automatic sync pause view", () => {
  it("matches main once hydrated, and announces each live trip once", () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const { view, mainForProfile, alerts, expectedAlerts } = run(scenario);
        expect(view).not.toBeNull();
        expect(view!.sinceRequest).toBeNull();
        expect(view!.profileId).toBe(PROFILE);
        expect(new Map(view!.pauses)).toEqual(mainForProfile);
        expect(alerts).toEqual(expectedAlerts);
      }),
      { numRuns: 2_000 }
    );
  });

  it("restart: a pause main already holds shows without an alert", () => {
    const scenario: Scenario = {
      ops: [{ kind: "trip", profileId: PROFILE, repoId: "atlas" }, { kind: "duplicate" }],
      subscribeAt: 2,
      snapshotAt: 2,
      replyAt: 2,
      replyLag: 0
    };
    const { view, alerts } = run(scenario);
    expect([...view!.pauses.keys()]).toEqual(["atlas"]);
    expect(alerts).toEqual([]);
  });

  it("a resume that races the list wins over the snapshot", () => {
    const { view } = run({
      ops: [
        { kind: "trip", profileId: PROFILE, repoId: "atlas" },
        { kind: "resume", profileId: PROFILE, repoId: "atlas" }
      ],
      subscribeAt: 1,
      snapshotAt: 1,
      replyAt: 2,
      replyLag: 0
    });
    expect(view!.pauses.size).toBe(0);
  });

  it("a re-trip that beats the resume reply stays paused and alerts again", () => {
    const { view, alerts } = run({
      ops: [
        { kind: "trip", profileId: PROFILE, repoId: "atlas" },
        { kind: "resumeHere", repoId: "atlas" },
        { kind: "trip", profileId: PROFILE, repoId: "atlas" }
      ],
      subscribeAt: 0,
      snapshotAt: 0,
      replyAt: 0,
      replyLag: 2
    });
    expect([...view!.pauses.keys()]).toEqual(["atlas"]);
    expect(alerts.map((a) => a.pausedAtMs)).toHaveLength(2);
  });
});
