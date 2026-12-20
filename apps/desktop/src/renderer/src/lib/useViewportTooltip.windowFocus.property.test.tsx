// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hoverTooltip, useViewportTooltip } from "./useViewportTooltip";

/**
 * Model test: a card is on screen only while the user is on its trigger in
 * THIS activation of the window.
 *
 * Chromium deactivates a window by blurring the focused element and then the
 * window, and activates it by focusing the window and then re-focusing that
 * same element, in one task (FocusController's
 * DispatchEventsOnWindowAndFocusedElement). The re-focus is the page waking
 * up. Opening a card from it left "Pull recent"'s card up after the window
 * was raised, with the pointer nowhere near it.
 *
 * The model is what a user would expect to see:
 * - focusing or hovering a trigger shows its card;
 * - leaving a trigger, deactivating the window, or activating it shows none.
 */

const TRIGGERS = ["a", "b"] as const;
type Trigger = (typeof TRIGGERS)[number];

type Op =
  | { kind: "focus"; trigger: Trigger }
  | { kind: "hover"; trigger: Trigger }
  | { kind: "leave"; trigger: Trigger }
  | { kind: "deactivate" }
  | { kind: "activate" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("focus" as const), trigger: fc.constantFrom(...TRIGGERS) }),
  fc.record({ kind: fc.constant("hover" as const), trigger: fc.constantFrom(...TRIGGERS) }),
  fc.record({ kind: fc.constant("leave" as const), trigger: fc.constantFrom(...TRIGGERS) }),
  fc.constant({ kind: "deactivate" as const }),
  fc.constant({ kind: "activate" as const })
);

function Harness() {
  const tip = useViewportTooltip();
  return (
    <div>
      {TRIGGERS.map((t) => (
        <button key={t} id={`btn-${t}`} {...hoverTooltip(tip, `Tip ${t}`)}>
          {t}
        </button>
      ))}
      {tip.tooltipNode}
    </div>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document
    .querySelectorAll("[data-viewport-tooltip-layer]")
    .forEach((node) => node.remove());
});

const shownText = (): string | null =>
  document.querySelector('[role="tooltip"]')?.textContent ?? null;

/** Let the activation task end, as the next real event would find it. */
const nextTask = (): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, 0));

describe("useViewportTooltip across window activation", () => {
  it("never shows a card the user did not ask for in this activation", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 14 }), async (ops) => {
        await act(async () => root.render(<Harness />));
        const button = (t: Trigger): HTMLButtonElement =>
          container.querySelector<HTMLButtonElement>(`#btn-${t}`)!;

        let windowActive = true;
        let focused: Trigger | null = null;
        let expected: Trigger | null = null;

        for (const op of ops) {
          if (op.kind === "focus") {
            // The keyboard cannot reach a background window, and focusing the
            // element that already has focus fires nothing.
            if (!windowActive || focused === op.trigger) continue;
            await act(async () => button(op.trigger).focus());
            focused = op.trigger;
            expected = op.trigger;
          } else if (op.kind === "hover") {
            // macOS hovers inactive windows too.
            await act(async () => {
              button(op.trigger).dispatchEvent(
                new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })
              );
            });
            expected = op.trigger;
          } else if (op.kind === "leave") {
            await act(async () => {
              button(op.trigger).dispatchEvent(
                new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
              );
            });
            expected = null;
          } else if (op.kind === "deactivate") {
            if (!windowActive) continue;
            // Chromium's order: the focused element blurs (it stays the
            // document's activeElement), then the window.
            await act(async () => {
              if (focused !== null) {
                const el = button(focused);
                el.dispatchEvent(new FocusEvent("blur"));
                el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
              }
              window.dispatchEvent(new FocusEvent("blur"));
            });
            windowActive = false;
            expected = null;
          } else {
            if (windowActive) continue;
            // The window first, then the same element again, in one task.
            await act(async () => {
              window.dispatchEvent(new FocusEvent("focus"));
              if (focused !== null) {
                const el = button(focused);
                el.dispatchEvent(new FocusEvent("focus"));
                el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
              }
            });
            await act(nextTask);
            windowActive = true;
            expected = null;
          }

          expect(shownText(), JSON.stringify(op)).toBe(
            expected === null ? null : `Tip ${expected}`
          );
        }

        await act(async () => root.unmount());
        // Start the next run from a clean document: no focus carried over.
        (document.activeElement as HTMLElement | null)?.blur();
        root = createRoot(container);
      }),
      { numRuns: 150 }
    );
  });

  it("opens the card again for a real focus once the window is active", async () => {
    await act(async () => root.render(<Harness />));
    const a = container.querySelector<HTMLButtonElement>("#btn-a")!;
    const b = container.querySelector<HTMLButtonElement>("#btn-b")!;
    await act(async () => a.focus());
    await act(async () => {
      window.dispatchEvent(new FocusEvent("blur"));
      window.dispatchEvent(new FocusEvent("focus"));
      a.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(shownText()).toBeNull();
    await act(nextTask);
    await act(async () => b.focus());
    expect(shownText()).toBe("Tip b");
  });
});
