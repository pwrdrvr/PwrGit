import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

type Harness = {
  ready: Promise<void>;
  mount: (view: "chip" | "modal", options?: { theme?: "light" | "dark"; monogram?: boolean }) => void;
};

type Box = { x: number; y: number; width: number; height: number };

/**
 * A profile's avatar tile (`harness/profile-avatar`, a Vite build of the real
 * `ProfileChip` and `ProfileModal`): the email domain's icon takes exactly the
 * box the monogram took, so swapping one for the other moves nothing beside
 * it, and the icon is drawn whole inside it (contain, never cropped or
 * stretched).
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes before (monogram) and after (icon)
 * shots of the chip, its menu and the editor's Icon field.
 */
test("a domain icon fills the monogram's box and is drawn whole", async () => {
  test.setTimeout(120_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-profile-avatar-"));
  const html = await buildHarness("profile-avatar", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "760", PWRGIT_HARNESS_HEIGHT: "900" })
  });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
    const mount = async (view: "chip" | "modal", options: { theme?: "light" | "dark"; monogram?: boolean }) => {
      await page.evaluate(
        ([v, o]) => (window as unknown as { __harness: Harness }).__harness.mount(v, o),
        [view, options] as const
      );
    };
    const box = async (selector: string): Promise<Box> => {
      const found = await page.locator(selector).first().boundingBox();
      expect(found, selector).not.toBeNull();
      return found!;
    };
    const openMenu = async (): Promise<void> => {
      await page.locator(".profile-chip").click();
      await page.waitForSelector(".profile-menu");
      await page.mouse.move(700, 880);
    };

    for (const theme of ["dark", "light"] as const) {
      await mount("chip", { theme, monogram: true });
      await page.waitForSelector('.profile-chip [data-avatar="monogram"]');
      const monoTile = await box(".profile-chip [data-avatar]");
      const monoName = await box(".profile-chip__name");

      await mount("chip", { theme });
      await page.waitForSelector('.profile-chip [data-avatar="icon"] img');
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>(".profile-chip img");
        return img !== null && img.complete && img.naturalWidth > 0;
      });
      expect(await box(".profile-chip [data-avatar]"), `${theme}: icon tile`).toEqual(monoTile);
      expect(await box(".profile-chip__name"), `${theme}: the name does not move`).toEqual(monoName);
      await expectContained(page, ".profile-chip [data-avatar]", theme);

      await openMenu();
      // The menu draws each profile's own answer: two domains with icons,
      // one with none.
      await expect(page.locator(".profile-menu__item [data-avatar]")).toHaveCount(3);
      expect(
        await page.locator(".profile-menu__item [data-avatar]").evaluateAll((tiles) =>
          tiles.map((tile) => tile.getAttribute("data-avatar"))
        )
      ).toEqual(["icon", "icon", "monogram"]);
      for (let i = 0; i < 3; i += 1) {
        await expectContained(page, `.profile-menu__item:nth-of-type(${i + 1}) [data-avatar]`, theme);
      }
    }

    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) {
      mkdirSync(shots, { recursive: true });
      for (const theme of ["dark", "light"] as const) {
        for (const monogram of [true, false]) {
          const tag = `${monogram ? "before" : "after"}-${theme}`;
          await mount("chip", { theme, monogram });
          await page.waitForSelector(".profile-chip [data-avatar]");
          await page.waitForTimeout(100);
          await page.locator(".harness-sidebar").screenshot({ path: join(shots, `profile-chip-${tag}.png`) });
          await openMenu();
          // The menu fades in (pg-fade); shoot it settled, images decoded.
          await page.locator(".profile-menu").evaluate(async (menu) => {
            await Promise.all(menu.getAnimations({ subtree: true }).map((a) => a.finished));
            await Promise.all([...menu.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined)));
          });
          const chip = await box(".harness-sidebar");
          const menu = await box(".profile-menu");
          await page.screenshot({
            path: join(shots, `profile-menu-${tag}.png`),
            clip: { x: chip.x, y: chip.y, width: chip.width, height: menu.y + menu.height - chip.y + 12 }
          });
        }
        await mount("modal", { theme });
        await page.waitForSelector(".profile-icon-picker__tile img");
        const field = page.locator(".field").filter({ has: page.locator(".profile-icon-picker") });
        await page.mouse.move(700, 880);
        await page.waitForTimeout(100);
        await field.screenshot({ path: join(shots, `profile-icon-picker-${theme}.png`) });
        await page.locator(".modal--profile").screenshot({ path: join(shots, `profile-modal-${theme}.png`) });
      }
    }
  } finally {
    await app.close();
  }
});

/** The tile's image, if any, sits inside the tile's padding box, uncropped. */
async function expectContained(page: Page, tileSelector: string, theme: string): Promise<void> {
  const result = await page.locator(tileSelector).first().evaluate((tile) => {
    const img = tile.querySelector("img");
    if (img === null) return null;
    const t = tile.getBoundingClientRect();
    const i = img.getBoundingClientRect();
    return {
      inside: i.left >= t.left && i.top >= t.top && i.right <= t.right && i.bottom <= t.bottom,
      fit: getComputedStyle(img).objectFit,
      square: Math.abs(i.width - i.height) < 0.5
    };
  });
  if (result === null) return;
  expect(result, `${theme}: ${tileSelector}`).toEqual({ inside: true, fit: "contain", square: true });
}
