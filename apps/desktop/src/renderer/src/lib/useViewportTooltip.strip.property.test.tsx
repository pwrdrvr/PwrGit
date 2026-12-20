// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WINDOW_STRIP_ATTR,
  hoverTooltip,
  placeViewportTooltip,
  useViewportTooltip
} from "./useViewportTooltip";

/**
 * A card never reaches into the window's title strip from below it.
 *
 * macOS draws the stoplights and Windows its caption buttons over the strip,
 * on top of the page, so a card placed there is partly hidden under them.
 * "Pull recent"'s card did exactly that: its trigger sits about 100px down
 * the sidebar, and "above" only had to clear the window's 12px edge padding.
 */

const geometry = fc
  .record({
    vw: fc.integer({ min: 320, max: 1920 }),
    vh: fc.integer({ min: 240, max: 1200 }),
    stripBottom: fc.integer({ min: 0, max: 60 }),
    tipW: fc.integer({ min: 40, max: 640 }),
    tipH: fc.integer({ min: 20, max: 240 }),
    x: fc.integer({ min: 0, max: 1900 }),
    y: fc.integer({ min: 0, max: 1180 }),
    w: fc.integer({ min: 8, max: 400 }),
    h: fc.integer({ min: 8, max: 60 }),
    anchored: fc.boolean(),
    ax: fc.double({ min: 0, max: 1, noNaN: true }),
    ay: fc.double({ min: 0, max: 1, noNaN: true })
  })
  .map((g) => {
    const left = Math.min(g.x, g.vw - g.w);
    const top = Math.min(g.y, g.vh - g.h);
    const target = { left, top, right: left + g.w, bottom: top + g.h };
    const anchor = g.anchored
      ? { x: left + g.ax * g.w, y: top + g.ay * g.h }
      : undefined;
    return { ...g, target, anchor };
  });

describe("placeViewportTooltip and the window's title strip", () => {
  it("keeps every card for a trigger reaching below the strip out of the strip", () => {
    fc.assert(
      fc.property(
        // Including one scrolled partly up past the strip's edge.
        geometry.filter((g) => g.target.bottom > g.stripBottom),
        (g) => {
          const { top } = placeViewportTooltip({
            target: g.target,
            tooltip: { width: g.tipW, height: g.tipH },
            viewport: { width: g.vw, height: g.vh },
            stripBottom: g.stripBottom,
            ...(g.anchor === undefined ? {} : { anchor: g.anchor })
          });
          expect(top).toBeGreaterThanOrEqual(g.stripBottom);
        }
      ),
      { numRuns: 2000 }
    );
  });

  it("places a card for a trigger wholly in the strip as it did before there was one", () => {
    fc.assert(
      fc.property(
        geometry.filter((g) => g.target.bottom <= g.stripBottom),
        (g) => {
          const base = {
            target: g.target,
            tooltip: { width: g.tipW, height: g.tipH },
            viewport: { width: g.vw, height: g.vh },
            ...(g.anchor === undefined ? {} : { anchor: g.anchor })
          };
          expect(
            placeViewportTooltip({ ...base, stripBottom: g.stripBottom })
          ).toEqual(placeViewportTooltip(base));
        }
      ),
      { numRuns: 1000 }
    );
  });
});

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

afterEach(() => {
  vi.restoreAllMocks();
  document
    .querySelectorAll("[data-viewport-tooltip-layer]")
    .forEach((node) => node.remove());
});

describe("a trigger straddling the strip's edge", () => {
  it("keeps a pointer-anchored card above the pointer out of the strip", () => {
    // A tall trigger scrolled so its top is under the strip while the pointer
    // rests on its visible part; there is no room below the pointer.
    const { top } = placeViewportTooltip({
      target: { left: 100, right: 300, top: 20, bottom: 400 },
      tooltip: { width: 160, height: 30 },
      viewport: { width: 800, height: 100 },
      anchor: { x: 200, y: 60 },
      stripBottom: 41
    });
    expect(top).toBeGreaterThanOrEqual(41);
  });
});

describe("useViewportTooltip reads the strip from the page", () => {
  it("flips the Pull recent card below its button instead of under the stoplights", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1130 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 700 });
    // The reported layout: a 41px strip, the toolbar button at y=106, and a
    // four-line card 86px tall. Above it would start at 12, inside the strip.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute(WINDOW_STRIP_ATTR)) return domRect(0, 0, 1130, 41);
        if (this.hasAttribute("data-viewport-tooltip")) return domRect(0, 0, 380, 86);
        if (this.id === "pull") return domRect(76, 106, 228, 26);
        return domRect(0, 0, 0, 0);
      }
    );
    function Harness() {
      const tip = useViewportTooltip();
      return (
        <>
          <div data-window-strip="" />
          <button id="pull" {...hoverTooltip(tip, "Fetch 30 repositories…")}>
            Pull recent
          </button>
          {tip.tooltipNode}
        </>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Harness />));
    await act(async () => {
      container
        .querySelector("#pull")!
        .dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const card = document.querySelector<HTMLElement>("[data-viewport-tooltip]")!;
    // Below the button: 106 + 26 + 8.
    expect(card.style.transform).toBe("translate(12px, 140px)");
    await act(async () => root.unmount());
    container.remove();
  });
});

describe("useViewportTooltip strip reads scale with placements", () => {
  it("reads the strip once per card placed, however many triggers share the tooltip", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
    let stripReads = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute(WINDOW_STRIP_ATTR)) {
          stripReads += 1;
          return domRect(0, 0, 1200, 41);
        }
        if (this.hasAttribute("data-viewport-tooltip")) return domRect(0, 0, 200, 40);
        const row = Number(this.dataset["row"] ?? "0");
        return domRect(20, 60 + row * 20, 200, 20);
      }
    );
    // A pointer sweeping a list: every row's card opens once, then the
    // pointer leaves. Rows are 1x, 2x and 4x; reads must track opens only.
    for (const rows of [25, 50, 100]) {
      function List() {
        const tip = useViewportTooltip();
        return (
          <>
            <div data-window-strip="" />
            {Array.from({ length: rows }, (_, i) => (
              <button key={i} data-row={i} {...hoverTooltip(tip, `Row ${i}`)}>
                {i}
              </button>
            ))}
            {tip.tooltipNode}
          </>
        );
      }
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<List />));
      stripReads = 0;
      const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
      for (const button of buttons) {
        await act(async () => {
          button.dispatchEvent(
            new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })
          );
        });
      }
      expect(stripReads, `${rows} rows`).toBe(rows);
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
