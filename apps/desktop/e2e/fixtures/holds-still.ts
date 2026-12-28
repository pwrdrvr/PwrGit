import { expect, type Page } from "@playwright/test";

type Box = { x: number; y: number; width: number; height: number };

const boxes = (page: Page, selectors: readonly string[]): Promise<Record<string, Box[]>> =>
  page.evaluate(
    (list) =>
      Object.fromEntries(
        list.map((selector) => [
          selector,
          [...document.querySelectorAll(selector)].map((el) => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return { x, y, width, height };
          })
        ])
      ),
    [...selectors]
  );

/** Waits out entrance animations: overlays slide in 4px. Endless ones (spinners) are skipped. */
const settled = (page: Page, selectors: readonly string[]): Promise<void> =>
  page.evaluate(async (list) => {
    const parts = list.flatMap((selector) => [...document.querySelectorAll(selector)]);
    const entering = document.getAnimations().filter((animation) => {
      const effect = animation.effect;
      return (
        effect instanceof KeyframeEffect &&
        Number.isFinite(effect.getComputedTiming().endTime) &&
        parts.some((part) => effect.target?.contains(part))
      );
    });
    // A cancelled animation rejects; it is over either way.
    await Promise.allSettled(entering.map((animation) => animation.finished));
  }, [...selectors]);

/**
 * Runs `change` and checks that every element matching `selectors` is where it
 * was, to the pixel. docs/guides/ui/ground-rules.md, "Holding still". Pass the
 * parts a person aims at: a dialog's frame, its tabs, its footer's buttons.
 */
export async function expectHoldsStill(
  page: Page,
  selectors: readonly string[],
  change: () => Promise<void>
): Promise<void> {
  await settled(page, selectors);
  const before = await boxes(page, selectors);
  for (const selector of selectors) {
    expect(before[selector]?.length, `${selector} is on screen`).toBeGreaterThan(0);
  }
  await change();
  expect(await boxes(page, selectors)).toEqual(before);
}
