// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hoverTooltip, useViewportTooltip } from "./useViewportTooltip";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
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
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const tooltipEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("[data-viewport-tooltip]");

const domRect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({})
  }) as DOMRect;

/**
 * Promise: `hideFrom` restores ONLY an enclosing ancestor trigger whose
 * `mouseenter` will not re-fire when leaving a nested descendant — and only
 * while a tooltip is currently open. Leaving a sibling trigger onto another
 * previously-shown sibling trigger must NEVER reopen that sibling's tooltip.
 */
describe("useViewportTooltip hideFrom sibling vs nested invariant", () => {
  it("never resurrects a previously-hovered sibling trigger when leaving another sibling (closed or open)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 0, max: 2 }),
        async (interactive, secondOpen, firstIndex, secondIndex) => {
          fc.pre(firstIndex !== secondIndex);
          const ids = ["sib-0", "sib-1", "sib-2"] as const;

          function SiblingHost() {
            const tip = useViewportTooltip(
              interactive ? "pr-status-card" : "viewport-tooltip",
              interactive ? { interactive: true, label: "Sibling" } : {}
            );
            return (
              <div>
                {ids.map((id) => (
                  <button
                    key={id}
                    id={id}
                    type="button"
                    // Only `hideFrom` on leave (as hover-intent triggers do):
                    // entering is gated and does NOT call `show` synchronously.
                    onClick={(event) => tip.show(event.currentTarget, `Card ${id}`)}
                    onMouseLeave={tip.hideFrom}
                  >
                    {id}
                  </button>
                ))}
                {tip.tooltipNode}
              </div>
            );
          }

          await act(async () => {
            root.render(<SiblingHost />);
          });

          const first = container.querySelector<HTMLButtonElement>(`#${ids[firstIndex]}`)!;
          const second = container.querySelector<HTMLButtonElement>(`#${ids[secondIndex]}`)!;

          // Show first trigger once, then close it by leaving to body.
          await act(async () => {
            first.click();
          });
          expect(tooltipEl()?.textContent).toBe(`Card ${ids[firstIndex]}`);

          await act(async () => {
            first.dispatchEvent(
              new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
            );
            if (interactive) vi.advanceTimersByTime(1_000);
          });
          expect(tooltipEl()).toBeNull();

          // When `secondOpen` is true, open `second`'s tooltip so `hideFrom`
          // enters the ancestor-lookup loop (`snapshot.state !== undefined`)
          // and must reject sibling `first` via `el.contains(from)`.
          if (secondOpen) {
            await act(async () => {
              second.click();
            });
            expect(tooltipEl()?.textContent).toBe(`Card ${ids[secondIndex]}`);
          }

          // Now leave `second` directly onto `first` (sibling -> sibling).
          // Because `first` does not enclose `second`, `hideFrom` must never
          // restore `first`'s tooltip.
          await act(async () => {
            second.dispatchEvent(
              new MouseEvent("mouseout", { bubbles: true, relatedTarget: first })
            );
          });
          expect(tooltipEl()?.textContent).not.toBe(`Card ${ids[firstIndex]}`);
          if (!secondOpen || !interactive) {
            expect(tooltipEl()).toBeNull();
          }

          await act(async () => root.unmount());
          root = createRoot(container);
        }
      ),
      { numRuns: 30 }
    );
  });

  it("still restores an enclosing ancestor trigger when leaving a nested child trigger", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.hasAttribute("data-viewport-tooltip")) return domRect(0, 0, 120, 32);
      if (this.id === "outer") return domRect(40, 100, 200, 32);
      if (this.id === "inner") return domRect(60, 104, 80, 24);
      return domRect(0, 0, 0, 0);
    });

    function NestedHost() {
      const tip = useViewportTooltip();
      return (
        <div>
          <div id="outer" {...hoverTooltip(tip, "Outer row")}>
            <span id="inner" {...hoverTooltip(tip, "Inner path")}>
              path
            </span>
          </div>
          {tip.tooltipNode}
        </div>
      );
    }

    await act(async () => {
      root.render(<NestedHost />);
    });
    const outer = container.querySelector<HTMLElement>("#outer")!;
    const inner = container.querySelector<HTMLElement>("#inner")!;

    await act(async () => {
      outer.dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })
      );
    });
    expect(tooltipEl()?.textContent).toBe("Outer row");

    await act(async () => {
      inner.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: outer }));
      outer.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: inner }));
    });
    expect(tooltipEl()?.textContent).toBe("Inner path");

    // Moving from nested child back out to enclosing ancestor restores outer.
    await act(async () => {
      outer.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: inner }));
      inner.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: outer }));
    });
    expect(tooltipEl()?.textContent).toBe("Outer row");
  });
});
