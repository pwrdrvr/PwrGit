// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteActivity } from "@pwrgit/shared";
import { hoverIntentHandlers, type HoverIntent } from "./hoverIntent";
import { hoverTooltip, useViewportTooltip } from "./useViewportTooltip";
import {
  REMOTE_ACTIVITY_POPOVER_AFTER_MS,
  useRemoteActivityPopover
} from "../features/remote/useRemoteActivityPopover";

/**
 * Deterministic simulation: activating the window opens nothing, now or later.
 *
 * Chromium activates a window by focusing it and then, in the same task,
 * focusing again the element that had focus before (FocusController's
 * DispatchEventsOnWindowAndFocusedElement). Every focus path that opens a
 * hover card must ignore that second focus, not just `show`:
 *
 * - `hoverTooltip`: the card itself.
 * - `hoverIntentHandlers`: its `show` is the caller's and can do work before
 *   it opens anything. The commit card dispatches a "user" forge refresh.
 * - The remote-activity popover: its focus handler marks the trigger as
 *   rested on and arms a card for when the operation is old enough, which
 *   fires in a later task, past `show`'s own refusal.
 *
 * The clock is virtual (fake timers, Date included), so dwell, the popover's
 * age gate, the interactive grace period and the activation task's end all
 * run on the schedule the generator picks.
 *
 * Safety, checked after every step: from an activation until the user next
 * focuses something, no card is on screen and no `show` handler has run.
 */

const KINDS = ["plain", "intent", "remote"] as const;
type Kind = (typeof KINDS)[number];

type Op =
  | { kind: "focus"; trigger: Kind }
  | { kind: "deactivate" }
  | { kind: "activate" }
  | { kind: "advance"; ms: number }
  | { kind: "startOperation" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("focus" as const), trigger: fc.constantFrom(...KINDS) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "deactivate" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "activate" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 2_000 }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "startOperation" as const }) }
);

/** Dwell is the gate's business, not this one's: focus opens at once. */
const instantIntent: HoverIntent = {
  arm: (open) => open(),
  cancel: () => undefined,
  immediate: (open) => open(),
  cardClosed: () => undefined,
  claimCard: () => undefined
};

let operationSeq = 0;
const operation = (): RemoteActivity => ({
  id: `op-${(operationSeq += 1)}`,
  kind: "fetch",
  phase: "queued",
  profileId: "demo" as RemoteActivity["profileId"],
  repoId: "repo-1",
  repoName: "demo-repo",
  worktreeId: null,
  branch: "main",
  startedAt: Date.now(),
  phaseSince: Date.now(),
  lastOutputAt: Date.now(),
  silent: true,
  progress: null,
  command: null,
  tail: [],
  canceling: false
});

let startOperation: (() => void) | undefined;
let intentShows = 0;

function Harness() {
  const tip = useViewportTooltip();
  const card = useViewportTooltip("commit-context-card", { interactive: true });
  const [activity, setActivity] = useState<RemoteActivity | null>(operation);
  startOperation = () => setActivity(operation());
  const remote = useRemoteActivityPopover(activity);
  const intent = hoverIntentHandlers({
    intent: instantIntent,
    show: (target) => {
      // The work a real `show` does before its card: a forge refresh.
      intentShows += 1;
      card.show(target, "Commit card");
    },
    hide: card.hide,
    card
  });
  return (
    <div>
      <button id="plain" {...hoverTooltip(tip, "Plain card")}>
        plain
      </button>
      <button
        id="intent"
        onFocus={(event) => intent.onFocus(event.currentTarget)}
        onBlur={(event) => intent.onBlur(event)}
      >
        intent
      </button>
      <button
        id="remote"
        onFocus={(event) => remote.open(event.currentTarget)}
        onBlur={() => remote.close()}
      >
        remote
      </button>
      {tip.tooltipNode}
      {card.tooltipNode}
      {remote.node}
    </div>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll("[data-viewport-tooltip-layer], [data-viewport-tooltip]").forEach((node) => node.remove());
  vi.useRealTimers();
});

const cardsOnScreen = (): string[] =>
  [...document.querySelectorAll("[data-viewport-tooltip]")].map((el) => el.textContent ?? "");

async function replay(ops: readonly Op[]): Promise<void> {
  intentShows = 0;
  await act(async () => root.render(<Harness />));
  const button = (k: Kind): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`#${k}`)!;

  let windowActive = true;
  let focused: Kind | null = null;
  // From an activation until the next focus the user makes.
  let quiet = false;
  let showsAtActivation = 0;

  for (const [step, op] of ops.entries()) {
    if (op.kind === "focus") {
      if (!windowActive || focused === op.trigger) continue;
      await act(async () => button(op.trigger).focus());
      focused = op.trigger;
      quiet = false;
    } else if (op.kind === "deactivate") {
      if (!windowActive) continue;
      await act(async () => {
        if (focused !== null) {
          const el = button(focused);
          el.dispatchEvent(new FocusEvent("blur"));
          el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        }
        window.dispatchEvent(new FocusEvent("blur"));
      });
      windowActive = false;
    } else if (op.kind === "activate") {
      if (windowActive) continue;
      // Counted from before the activation task: it is the one under test.
      showsAtActivation = intentShows;
      await act(async () => {
        window.dispatchEvent(new FocusEvent("focus"));
        if (focused !== null) {
          const el = button(focused);
          el.dispatchEvent(new FocusEvent("focus"));
          el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        }
      });
      // The activation task ends; anything it armed is now on the clock.
      await act(async () => vi.advanceTimersByTime(0));
      windowActive = true;
      quiet = true;
    } else if (op.kind === "advance") {
      await act(async () => vi.advanceTimersByTime(op.ms));
    } else {
      await act(async () => startOperation!());
    }

    if (quiet) {
      const where = `step ${step}: ${JSON.stringify(op)}`;
      expect(cardsOnScreen(), where).toEqual([]);
      expect(intentShows - showsAtActivation, where).toBe(0);
    }
  }
}

describe("window activation opens no card, now or later", () => {
  it("holds across focus, activation, time and new operations", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 2, maxLength: 16 }), async (ops) => {
        await replay(ops);
        await act(async () => root.unmount());
        root = createRoot(container);
      }),
      { numRuns: 120 }
    );
  });

  // Shrunk counterexamples from the pre-fix code, kept by name.

  it("does not run a hover-intent trigger's show on the focus the window hands back", async () => {
    await replay([
      { kind: "focus", trigger: "intent" },
      { kind: "deactivate" },
      { kind: "activate" }
    ]);
  });

  it("does not arm the remote popover from the focus the window hands back", async () => {
    await replay([
      { kind: "focus", trigger: "remote" },
      { kind: "deactivate" },
      { kind: "startOperation" },
      { kind: "activate" },
      { kind: "advance", ms: REMOTE_ACTIVITY_POPOVER_AFTER_MS }
    ]);
  });

  it("opens a hover card for the pointer in the same moment the window activates", async () => {
    await act(async () => root.render(<Harness />));
    const button = (k: Kind): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`#${k}`)!;
    await act(async () => button("intent").focus());
    await act(async () => {
      button("intent").dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      window.dispatchEvent(new FocusEvent("blur"));
    });
    // The click that activates the window lands on "plain" before the
    // activation task's timer has run.
    await act(async () => {
      window.dispatchEvent(new FocusEvent("focus"));
      button("intent").dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      button("plain").dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })
      );
    });
    expect(cardsOnScreen()).toEqual(["Plain card"]);
    expect(intentShows).toBe(1);
  });

  it("still opens each card for a real focus after activation", async () => {
    await act(async () => root.render(<Harness />));
    const button = (k: Kind): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`#${k}`)!;
    await act(async () => {
      window.dispatchEvent(new FocusEvent("focus"));
      vi.advanceTimersByTime(0);
    });
    await act(async () => button("plain").focus());
    expect(cardsOnScreen()).toEqual(["Plain card"]);
    await act(async () => button("intent").focus());
    expect(cardsOnScreen()).toContain("Commit card");
    await act(async () => startOperation!());
    await act(async () => button("remote").focus());
    await act(async () => vi.advanceTimersByTime(REMOTE_ACTIVITY_POPOVER_AFTER_MS + 500));
    expect(document.querySelector(".remote-activity-popover")).not.toBeNull();
  });
});
