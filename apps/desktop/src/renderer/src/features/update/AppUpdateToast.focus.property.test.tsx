// @vitest-environment jsdom

import fc from "fast-check";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type EventChannel } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
const subscribeMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: subscribeMock
}));

import { AppUpdateToast } from "./AppUpdateToast";

/**
 * The update card's trailing slot is the way out: Cancel while downloading,
 * Dismiss once ready. A pointer aimed at Cancel lands on Dismiss when the
 * download finishes because the two share one box (`toast-stack.spec.ts`).
 * This is the same promise for the keyboard: focus resting in the trailing
 * slot stays there through every update the two channels can deliver, and
 * is never handed to Restart — where a keypress meant for Cancel would
 * install the update it was meant to stop.
 */

type Handler = (payload: unknown) => void;
let handlers: Map<EventChannel, Handler[]>;
let container: HTMLDivElement;
let root: Root;
let restartFails = false;

const emit = (channel: EventChannel, payload: unknown) =>
  act(async () => {
    for (const handler of handlers.get(channel) ?? []) handler(payload);
  });

/** The visible, enabled buttons of the card's button row, in order. */
function slotButtons(): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>(".app-update__buttons button")].filter(
    (button) => button.getAttribute("aria-hidden") !== "true"
  );
}
const label = (button: Element) => button.querySelector(".app-update__label")?.textContent ?? "";

beforeEach(async () => {
  handlers = new Map();
  restartFails = false;
  subscribeMock.mockImplementation((channel: EventChannel, handler: Handler) => {
    handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
    return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((h) => h !== handler));
  });
  dispatchMock.mockImplementation((name: string) =>
    Promise.resolve(
      name === "app:readUpdateStatus"
        ? ok({ status: "idle" })
        : name === "app:installUpdate"
          ? ok(restartFails ? { status: "error", message: "Restart refused." } : { status: "restarting" })
          : ok({ canceled: true })
    )
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AppUpdateToast />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

type Op =
  | { kind: "menuCheck" }
  | { kind: "status"; status: "available" | "downloading" | "downloaded" | "canceled"; version: string }
  | { kind: "result"; status: "downloaded" | "canceled"; version: string }
  | { kind: "failed" }
  | { kind: "click"; button: "Cancel" | "Restart" | "Dismiss"; failing: boolean }
  | { kind: "focusTrailing" };

const VERSION = fc.constantFrom("0.75.1", "0.76.0", "1.0.0-beta.2");
// Weighted toward what makes a live card and moves it along: a menu check,
// then statuses. Uniform weights left the land-under-focus case to a lucky
// seed in 100 runs.
const OP: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.constant({ kind: "menuCheck" } as const), weight: 3 },
  {
    arbitrary: fc.record({ status: fc.constantFrom("available", "downloading", "downloaded", "canceled"), version: VERSION })
      .map((r) => ({ kind: "status", ...r }) as const),
    weight: 5
  },
  fc.record({ status: fc.constantFrom("downloaded", "canceled"), version: VERSION })
    .map((r) => ({ kind: "result", ...r }) as const),
  fc.constant({ kind: "failed" } as const),
  fc.record({ button: fc.constantFrom("Cancel", "Restart", "Dismiss"), failing: fc.boolean() })
    .map((r) => ({ kind: "click", ...r }) as const),
  { arbitrary: fc.constant({ kind: "focusTrailing" } as const), weight: 3 }
);

async function apply(op: Op): Promise<void> {
  switch (op.kind) {
    case "menuCheck":
      await emit("app:updateCheckResult", { status: "checking" });
      return;
    case "status":
      await emit("app:updateStatus", {
        status: op.status,
        version: op.version,
        ...(op.status === "downloading" ? { percent: 50 } : {})
      });
      return;
    case "result":
      await emit("app:updateStatus", { status: op.status, version: op.version });
      await emit("app:updateCheckResult", { status: op.status, version: op.version });
      return;
    case "failed":
      await emit("app:updateCheckResult", { status: "error", message: "Network down" });
      return;
    case "click": {
      restartFails = op.failing;
      const button = slotButtons().find((b) => label(b) === op.button);
      await act(async () => button?.click());
      return;
    }
    case "focusTrailing":
      slotButtons().at(-1)?.focus();
      return;
  }
}

/** Every op, checking the promise after each one. */
async function replay(ops: readonly Op[]): Promise<void> {
  for (const [i, op] of ops.entries()) {
    const before = slotButtons();
    const wasTrailing = before.length > 0 && document.activeElement === before.at(-1);
    await apply(op);
    const after = slotButtons();
    const focused = document.activeElement;
    const where = `step ${i} ${JSON.stringify(op)}`;
    // Never Restart: nothing in this model focuses it on purpose.
    if (focused instanceof HTMLButtonElement && after.includes(focused)) {
      expect(label(focused), where).not.toBe("Restart");
    }
    // Focus resting on the way out stays on the way out while the card does.
    if (wasTrailing && after.length > 0 && op.kind !== "click") {
      expect(focused, `${where}: focus left the trailing slot`).toBe(after.at(-1));
    }
  }
}

describe("keyboard focus in the update card's trailing slot", () => {
  it("never moves to Restart under any sequence the channels and buttons can produce", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(OP, { minLength: 1, maxLength: 14 }), async (ops) => {
        // A fresh card per run, shrinking included.
        await act(async () => root.unmount());
        root = createRoot(container);
        await act(async () => root.render(<AppUpdateToast />));
        await replay(ops);
      }),
      { numRuns: 100 }
    );
  });

  it("stays on the way out when the download lands under a focused Cancel", async () => {
    await replay([
      { kind: "menuCheck" },
      { kind: "status", status: "downloading", version: "0.75.1" },
      { kind: "focusTrailing" },
      { kind: "status", status: "downloaded", version: "0.75.1" }
    ]);
    expect(label(document.activeElement!)).toBe("Dismiss");
  });
});
