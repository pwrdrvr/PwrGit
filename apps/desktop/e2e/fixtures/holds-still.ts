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
  const before = await boxes(page, selectors);
  for (const selector of selectors) {
    expect(before[selector]?.length, `${selector} is on screen`).toBeGreaterThan(0);
  }
  await change();
  expect(await boxes(page, selectors)).toEqual(before);
}
