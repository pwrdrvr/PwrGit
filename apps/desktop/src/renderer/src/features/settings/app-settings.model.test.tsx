// @vitest-environment jsdom
import fc from "fast-check";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { err, ok, type AppSettingsSnapshot } from "@pwrgit/shared";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), subscribe: vi.fn() }));
vi.mock("../../lib/pwrgit", () => mocks);

import { useAppSettings, type AppSettingsState } from "./useAppSettings";

/**
 * Settings against an in-process main: writes and reads are answered in the
 * order main handled them, `settings:changed` goes out before a write's own
 * reply, and either can reach the window late. Another window may write too.
 *
 * Edits append to one list, the way a capture-rule edit rewrites the whole
 * rules object, so a lost or reordered edit changes the answer.
 */
type Op =
  | { op: "edit"; outcome: "saved" | "refused" | "throws" }
  | { op: "elsewhere" }
  | { op: "reload"; outcome: "read" | "refused" | "throws" }
  | { op: "event" }
  | { op: "reply"; pick: number };

type General = { log: number[] };
const snapshotOf = (log: readonly number[]) =>
  ({ general: { log: [...log] } }) as unknown as AppSettingsSnapshot;
const logOf = (snapshot: AppSettingsSnapshot | null) =>
  (snapshot?.general as unknown as General | undefined)?.log;

let unmount: (() => Promise<void>) | undefined;

async function replay(
  ops: readonly Op[],
  opening: "read" | "late" | "throws" = "read"
): Promise<AppSettingsState> {
  await unmount?.();
  let saved: number[] = [];
  const events: AppSettingsSnapshot[] = [];
  let sent = 0;
  let received = 0;
  const replies: { after: number; settle: () => void }[] = [];
  let outcome: "ok" | "refused" | "throws" = "ok";
  let outcomes: Extract<Op, { op: "edit" }>["outcome"][] = [];
  let listener: ((snapshot: AppSettingsSnapshot) => void) | undefined;
  mocks.subscribe.mockImplementation((_channel, handler) => {
    listener = handler;
    return () => (listener = undefined);
  });
  const broadcast = () => {
    events.push(snapshotOf(saved));
    sent += 1;
  };
  mocks.dispatch.mockImplementation((name: string, req) => {
    let how = outcome;
    if (name === "settings:update") {
      const next = outcomes.shift();
      how = next === "saved" || next === undefined ? "ok" : next;
      if (how === "ok") {
        saved = (req as { patch: { general: General } }).patch.general.log;
        broadcast();
      }
    }
    const answer =
      how === "ok"
        ? ok(snapshotOf(saved))
        : err({ kind: "validation", code: "refused", message: "refused" });
    return new Promise((resolve, reject) =>
      replies.push({
        after: sent,
        settle: () => (how === "throws" ? reject(new Error("threw")) : resolve(answer))
      })
    );
  });

  let state!: AppSettingsState;
  function Probe() {
    state = useAppSettings();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  if (opening === "throws") outcome = "throws";
  await act(async () => root.render(<Probe />));
  outcome = "ok";
  unmount = async () => {
    unmount = undefined;
    await act(async () => root.unmount());
  };
  const deliver = () => {
    const event = events.shift();
    if (event === undefined) return;
    received += 1;
    listener?.(event);
  };
  const reply = (pick: number) => {
    const next = replies.splice(pick, 1)[0];
    // A reply never overtakes the events main sent before it.
    while (next !== undefined && received < next.after) deliver();
    next?.settle();
  };
  if (opening !== "late") await act(async () => reply(0));

  let edits = 0;
  const wanted: number[] = [];
  for (const op of ops) {
    await act(async () => {
      switch (op.op) {
        case "edit": {
          // Every control is off until the first snapshot is here.
          if (state.snapshot === null) break;
          const id = ++edits;
          if (op.outcome === "saved") wanted.push(id);
          outcomes.push(op.outcome);
          void state.update((current) => ({
            general: { log: [...logOf(current)!, id] } as never
          }));
          break;
        }
        case "elsewhere": {
          const id = ++edits;
          saved = [...saved, id];
          broadcast();
          break;
        }
        case "reload":
          outcome = op.outcome === "read" ? "ok" : op.outcome;
          void state.refresh();
          outcome = "ok";
          break;
        case "event":
          deliver();
          break;
        case "reply":
          if (replies.length) reply(op.pick % replies.length);
      }
    });
  }
  for (let turns = 0; replies.length || events.length; turns++) {
    if (turns > 200) throw new Error("Settings never settled");
    await act(async () => (replies.length ? reply(0) : deliver()));
  }
  if (state.snapshot === null) expect(state.error, "it says why there is nothing").not.toBeNull();
  else expect(logOf(state.snapshot), "Settings shows what is saved").toEqual(saved);
  expect(state.loading, "nothing is loading").toBe(false);
  expect(state.saving, "nothing is saving").toBe(false);
  // Two windows rewriting one list can still lose an edit; one window cannot.
  if (!ops.some(({ op }) => op === "elsewhere")) expect(saved).toEqual(wanted);
  return state;
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant("edit" as const), outcome: fc.constantFrom("saved" as const, "refused" as const, "throws" as const) }) },
  { weight: 2, arbitrary: fc.constant<Op>({ op: "elsewhere" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("reload" as const), outcome: fc.constantFrom("read" as const, "refused" as const, "throws" as const) }) },
  { weight: 3, arbitrary: fc.constant<Op>({ op: "event" }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("reply" as const), pick: fc.nat(3) }) }
);

afterEach(() => unmount?.());

describe("Settings", () => {
  it("shows what main saved, whatever arrives first", { timeout: 60_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(op, { maxLength: 14 }),
        fc.constantFrom("read" as const, "late" as const, "throws" as const),
        async (ops, opening) => {
          await replay(ops, opening);
        }
      ),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 100) }
    );
  });

  it("does not go back to an older read that lands after a change", () =>
    replay([{ op: "elsewhere" }, { op: "event" }], "late"));

  it("does not go back to its own save after another window's newer one", () =>
    replay([{ op: "edit", outcome: "saved" }, { op: "elsewhere" }, { op: "event" }, { op: "event" }]));

  it("stops loading when the read fails outright", async () => {
    const state = await replay([], "throws");
    expect(state.error).toBe("threw");
  });

  it("still says a save failed when the next one, already waiting, succeeds", async () => {
    const state = await replay([
      { op: "edit", outcome: "refused" },
      { op: "edit", outcome: "saved" }
    ]);
    expect(state.error).toBe("refused");
  });

  it("clears an old failure when the reader makes the next change", async () => {
    const state = await replay([
      { op: "edit", outcome: "refused" },
      { op: "reply", pick: 0 },
      { op: "edit", outcome: "saved" }
    ]);
    expect(state.error).toBeNull();
  });
});
