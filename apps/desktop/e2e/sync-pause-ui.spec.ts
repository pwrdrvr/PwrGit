import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

type Harness = {
  ready: Promise<void>;
  mount: (view: "rail" | "toast" | "menu-active" | "menu-paused", theme?: "light" | "dark") => void;
};
const mount = (
  page: Page,
  view: "rail" | "toast" | "menu-active" | "menu-paused",
  theme: "light" | "dark" = "light"
): Promise<void> =>
  page.evaluate(
    ([nextView, nextTheme]) => (window as unknown as { __harness: Harness }).__harness.mount(nextView, nextTheme),
    [view, theme] as const
  );

/**
 * Scheduled-sync pause rail indicator (`RepoIndex`) and sticky pause toast
 * (`ToastHost` + `useAutomaticSyncPauses`) rendered with contrived data in a
 * hidden harness window.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes each state as a PNG there.
 */
test("RepoIndex pause indicator and stacked pause toast close button layout", async () => {
  test.setTimeout(120_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-sync-pause-ui-"));
  const html = await buildHarness("sync-pause-ui", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "720", PWRGIT_HARNESS_HEIGHT: "520" })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
    const shoot = async (name: string, selector: string): Promise<void> => {
      if (!shots) return;
      await page.mouse.move(0, 0);
      await page.locator(selector).first().screenshot({ path: join(shots, `${name}.png`) });
    };

    // 1. Repo index rail with paused repositories in light and dark themes.
    for (const theme of ["light", "dark"] as const) {
      await mount(page, "rail", theme);
      const nav = page.locator(".repo-index");
      await expect(nav).toBeVisible();
      await expect(nav.locator(".repo-index__item")).toHaveCount(7);
      const pausedItems = nav.locator(".repo-index__item:has(.repo-index__paused)");
      await expect(pausedItems).toHaveCount(2);
      // Paused items keep ordinary mixed-case names and right-aligned || marks.
      const metrics = await nav.evaluate((el) => {
        const items = [...el.querySelectorAll<HTMLElement>(".repo-index__item")];
        return items.map((item) => {
          const rect = item.getBoundingClientRect();
          const paused = item.querySelector<HTMLElement>(".repo-index__paused");
          const pausedRect = paused?.getBoundingClientRect() ?? null;
          return {
            text: item.textContent?.trim() ?? "",
            textTransform: getComputedStyle(item).textTransform,
            fitsInside: pausedRect === null ? true : pausedRect.right <= rect.right + 1
          };
        });
      });
      expect(metrics.every((row) => row.textTransform === "none")).toBe(true);
      expect(metrics.every((row) => row.fitsInside)).toBe(true);
      await shoot(`repo-index-${theme}`, ".rail-stage");
    }

    // 2. Scheduled sync paused toast: close button sits in the top-right corner, never at the bottom.
    for (const theme of ["light", "dark"] as const) {
      await mount(page, "toast", theme);
      const card = page.locator(".app-toast").first();
      await expect(card).toContainText("Scheduled sync paused");
      await expect(card).toContainText("cinder-mono");
      const box = await card.evaluate((el) => {
        const cardRect = el.getBoundingClientRect();
        const eyebrowRect = el.querySelector<HTMLElement>(".app-toast__eyebrow")!.getBoundingClientRect();
        const messageRect = el.querySelector<HTMLElement>(".app-toast__message")!.getBoundingClientRect();
        const dismissRect = el.querySelector<HTMLElement>('[aria-label="Dismiss"]')!.getBoundingClientRect();
        return {
          dismissInTopHalf: dismissRect.top < messageRect.top,
          dismissNearTopRight:
            Math.abs(dismissRect.right - (cardRect.right - 14)) <= 4 &&
            Math.abs(dismissRect.top - (cardRect.top + 12)) <= 4,
          eyebrowAlignedWithDismiss:
            Math.abs(
              (eyebrowRect.top + eyebrowRect.bottom) / 2 -
                (dismissRect.top + dismissRect.bottom) / 2
            ) <= 4,
          hasBottomActions: el.querySelector(".app-toast__actions") !== null
        };
      });
      expect(box).toEqual({
        dismissInTopHalf: true,
        dismissNearTopRight: true,
        eyebrowAlignedWithDismiss: true,
        hasBottomActions: false
      });
      await shoot(`pause-toast-${theme}`, ".app-toast");
    }

    // 3. Repository context menu offers Pause scheduled sync as one checkbox:
    // unchecked when active, checked when paused.
    await mount(page, "menu-active", "light");
    const activeMenu = page.locator(".pop-menu").first();
    await expect(
      activeMenu.getByRole("menuitemcheckbox", { name: "Pause scheduled sync" })
    ).toHaveAttribute("aria-checked", "false");
    await expect(activeMenu).toContainText("Copy forge URL");
    await expect(activeMenu).toContainText("Copy fork parent URL");
    // PwrAgnt's native density: every one-line entry is a 24px row.
    const rowHeights = await activeMenu.evaluate((menu) =>
      [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')]
        .filter((row) => row.querySelector(".pop-menu__stack") === null)
        .map((row) => Math.round(row.getBoundingClientRect().height))
    );
    expect(new Set(rowHeights)).toEqual(new Set([24]));
    await shoot("repo-menu-active-light", ".pop-menu");

    await mount(page, "menu-paused", "light");
    const pausedMenu = page.locator(".pop-menu").first();
    await expect(
      pausedMenu.getByRole("menuitemcheckbox", { name: "Pause scheduled sync" })
    ).toHaveAttribute("aria-checked", "true");
    await shoot("repo-menu-paused-light", ".pop-menu");
  } finally {
    await app.close();
    rmSync(out, { recursive: true, force: true });
  }
});
