import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import fc from "fast-check";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

type Harness = {
  ready: Promise<void>;
  mount: (theme?: "light" | "dark") => void;
  rows: () => { top: number; bottom: number; label: string }[][];
};

/**
 * The profile dialog (`harness/profile-modal`, a Vite build of the real
 * `ProfileModal`): fields drawn side by side keep their inputs on one line at
 * every window width, whether or not one label wraps. "Author name" once
 * carried a hint that wrapped to two lines beside "Default org"'s one, and
 * dropped its input 10px below its neighbour's.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes the dialog as a PNG.
 */
test("side-by-side profile fields line up at every width", async () => {
  test.setTimeout(120_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-profile-modal-"));
  const html = await buildHarness("profile-modal", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1000", PWRGIT_HARNESS_HEIGHT: "900" })
  });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.mount());
    await page.waitForSelector(".field-row");

    const check = async (width: number): Promise<void> => {
      await app.evaluate(({ BrowserWindow }, w) => {
        BrowserWindow.getAllWindows()[0]!.setContentSize(w, 900);
      }, width);
      await page.waitForFunction((w) => window.innerWidth === w, width);
      const rows = await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.rows());
      expect(rows.length, "the dialog has a side-by-side row").toBeGreaterThan(0);
      for (const fields of rows) {
        const [first] = fields;
        for (const field of fields) {
          expect({ width, label: field.label, top: field.top, bottom: field.bottom }).toEqual({
            width,
            label: field.label,
            top: first!.top,
            bottom: first!.bottom
          });
        }
      }
    };

    // Pinned: the width the report was made at.
    await check(1000);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 360, max: 1400 }), check),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 8) }
    );

    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await check(1000);
      await page.locator(".modal--profile").screenshot({ path: join(shots, "profile-modal.png") });
      await page.getByRole("radio", { name: "Selected only" }).click();
      await expect(page.locator(".profile-forgelist__item")).toHaveCount(3);
      await page.getByLabel(/github\.com/).uncheck();
      await page.mouse.move(0, 0);
      await page.locator(".modal--profile").screenshot({ path: join(shots, "profile-modal-selected-forges.png") });
    }
  } finally {
    await app.close();
  }
});
