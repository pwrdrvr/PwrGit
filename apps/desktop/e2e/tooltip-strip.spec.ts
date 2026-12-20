import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

type Harness = { ready: Promise<void>; mount: (theme: string) => void };

/**
 * A card never slides under the stoplights: "Pull recent"'s long card, in a
 * Vite build of the real `SidebarToolbar` under a `[data-window-strip]` title
 * strip (`harness/tooltip-strip`), opens below its button rather than in the
 * strip, which macOS draws its window controls over.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` also writes each theme as a PNG there.
 */
test("the Pull recent card stays out of the title strip", async () => {
  test.setTimeout(120_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-tooltip-strip-"));
  const html = await buildHarness("tooltip-strip", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "560", PWRGIT_HARNESS_HEIGHT: "420" })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
    for (const theme of ["light", "dark"]) {
      await page.mouse.move(400, 400);
      await page.evaluate((mode) => (window as unknown as { __harness: Harness }).__harness.mount(mode), theme);
      await page.getByRole("button", { name: "Try pull recent", exact: true }).hover();
      const card = page.getByRole("tooltip");
      await expect(card).toContainText("Last automatic pull at 7:05 AM");
      const stripBottom = await page.locator("[data-window-strip]").evaluate((el) => el.getBoundingClientRect().bottom);
      const box = (await card.boundingBox())!;
      if (shots) await page.screenshot({ path: join(shots, `${theme}.png`) });
      expect(box.y).toBeGreaterThanOrEqual(stripBottom);
    }
  } finally {
    await app.close();
    rmSync(out, { recursive: true, force: true });
  }
});
