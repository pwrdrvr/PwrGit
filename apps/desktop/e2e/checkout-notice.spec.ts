import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";
import type { CheckoutNoticeHarness } from "./harness/checkout-notice/main";

type Scene = Parameters<CheckoutNoticeHarness["mount"]>[0];
const GONE = {
  kind: "remote",
  code: "upstream_branch_gone",
  message:
    "feat/tide-chart-cache no longer exists on origin, so there is nothing to pull. Switch to another branch to keep pulling.",
  detail: "fatal: couldn't find remote ref refs/heads/feat/tide-chart-cache"
};
const mount = (page: Page, scene: Scene): Promise<void> =>
  page.evaluate(
    (next) => (window as unknown as { __harness: CheckoutNoticeHarness }).__harness.mount(next),
    scene
  );

/**
 * The real `WorktreeHeader` in a window that is never shown.
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes PNGs there.
 */
test("a primary checkout off the default branch always shows the way back", async () => {
  const out = mkdtempSync(join(tmpdir(), "pwrgit-checkout-notice-"));
  const html = await buildHarness("checkout-notice", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      fileURLToPath(new URL("./harness/electron-main.cjs", import.meta.url))
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "900", PWRGIT_HARNESS_HEIGHT: "420" })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: CheckoutNoticeHarness }).__harness.ready);
    const shoot = async (name: string, height: number): Promise<void> => {
      if (shots) {
        await page.screenshot({ path: join(shots, `${name}.png`), clip: { x: 0, y: 0, width: 760, height } });
      }
    };

    const strip = page.locator(".checkout-notice");
    const back = strip.getByRole("button", { name: "Switch to main" });
    for (const kind of ["gone", "aside"] as const) {
      for (const width of [760, 480, 330]) {
        await mount(page, { kind, width, theme: "dark", error: GONE });
        await expect(back).toBeVisible();
        const [row, button] = [(await strip.boundingBox())!, (await back.boundingBox())!];
        expect(button.x).toBeGreaterThanOrEqual(row.x);
        expect(button.x + button.width).toBeLessThanOrEqual(row.x + row.width);
        expect(await strip.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      }
      for (const theme of ["dark", "light"] as const) {
        await mount(page, { kind, width: 760, theme, error: GONE });
        await expect(back).toBeVisible();
        await shoot(`${kind}-${theme}`, 90);
      }
    }

    await mount(page, { kind: "gone", width: 760, theme: "dark", error: GONE });
    await page.getByRole("button", { name: /^Pull/ }).first().click();
    const card = page.locator(".remote-activity__pinned");
    await expect(card).toContainText("no longer exists on origin");
    await expect(card.getByRole("button", { name: "Switch to main" })).toBeVisible();
    await shoot("pull-card", 380);
  } finally {
    await app.close();
    rmSync(out, { recursive: true, force: true });
  }
});
