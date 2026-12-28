import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { Mode, projectMirrorsHarness } from "./harness/project-mirrors/main";

declare global {
  interface Window {
    projectMirrorsHarness: typeof projectMirrorsHarness;
  }
}

// Hidden harness: real renderer components against a fake bridge, in a window
// that is never shown. Design: `design/Project Card, Mirrors and
// Consolidation - UX Review.dc.html`.

let out: string;
let app: ElectronApplication;
let page: Page;

const shotsDir = process.env["PWRGIT_HARNESS_SHOTS"];

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-project-mirrors-"));
  const html = await buildHarness("project-mirrors", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      fileURLToPath(new URL("./harness/electron-main.cjs", import.meta.url))
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html })
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => "projectMirrorsHarness" in window);
  await page.evaluate(() => window.projectMirrorsHarness.ready);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

const mount = async (mode: Mode, theme: "dark" | "light" = "dark"): Promise<void> => {
  await page.evaluate(([m, t]) => window.projectMirrorsHarness.mount(m as Mode, t as "dark" | "light"), [mode, theme]);
};

const CONSOLIDATE_FRAME = [".modal--consolidate", ".modal--consolidate .close-button"];

const shot = async (selector: string, name: string): Promise<void> => {
  if (shotsDir === undefined) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.locator(selector).first().screenshot({ path: join(shotsDir, `${name}.png`) });
};

/** Elements whose content runs past their own box, inside a card. */
const overflowing = (root: string) =>
  page.evaluate((selector) => {
    const bad: string[] = [];
    for (const card of document.querySelectorAll<HTMLElement>(selector)) {
      const box = card.getBoundingClientRect();
      for (const el of card.querySelectorAll<HTMLElement>("*")) {
        const r = el.getBoundingClientRect();
        // Visually hidden text is clipped to a pixel on purpose.
        if (r.width === 0 || el.classList.contains("a11y-sr-only")) continue;
        if (r.right > box.right + 0.5 || r.left < box.left - 0.5) bad.push(el.className || el.tagName);
      }
    }
    return bad;
  }, root);

test("project cards say which way consolidation goes, on both sides, without overflow", async () => {
  for (const theme of ["dark", "light"] as const) {
    await mount("cards", theme);
    const cards = page.locator(".project-card");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText("Bring it into this checkout…");
    await expect(cards.nth(0)).toContainText("mirror · in sync");
    await expect(cards.nth(0)).toContainText("214 behind");
    await expect(cards.nth(1)).toContainText("Consolidate into github/lumen…");
    await expect(cards.nth(1)).toContainText("newer");
    await expect(cards.nth(2)).toContainText("Consolidate…");
    await expect(cards.nth(2)).toContainText("diverged ↑214 ↓2");
    expect(await overflowing(".project-card")).toEqual([]);
    await shot(".shot-frame", `project-card-${theme}`);
  }
});

test("the index marks a project checked out twice", async () => {
  await mount("index");
  const copies = page.locator(".repo-index__copies");
  await expect(copies).toHaveCount(2);
  await expect(copies.first()).toHaveText("×2");
  await shot(".shot-frame", "repo-index-duplicates");
});

test("the consolidate dialog shows the plan, its blockers, the diverged question and the receipt", async () => {
  await mount("dialog-plan");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Consolidate lumen");
  await expect(page.locator(".consolidate__step")).toHaveCount(5);
  await expect(page.locator(".consolidate__mirror input")).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Consolidate", exact: true })).toBeEnabled();
  await shot(".modal--consolidate", "consolidate-plan");

  await mount("dialog-blocked");
  await expect(page.locator(".consolidate__blocker")).toHaveCount(2);
  await expect(page.locator(".modal--consolidate .modal__create")).toBeDisabled();
  await shot(".modal--consolidate", "consolidate-blocked");

  await mount("dialog-diverged");
  await expect(dialog).toContainText("Continue to plan");
  await shot(".modal--consolidate", "consolidate-diverged");

  await expectHoldsStill(page, CONSOLIDATE_FRAME, async () => {
    await dialog.getByRole("radio").first().check();
    await dialog.getByRole("button", { name: "Continue to plan" }).click();
    await expect(page.locator(".consolidate__step")).toHaveCount(5);
  });

  await mount("dialog-plan");
  await expect(page.locator(".consolidate__step")).toHaveCount(5);
  await expectHoldsStill(page, CONSOLIDATE_FRAME, async () => {
    await dialog.getByRole("button", { name: "Consolidate", exact: true }).click();
    await expect(dialog).toContainText("Consolidated lumen");
  });
  await shot(".modal--consolidate", "consolidate-receipt");
});

test("a mirror source's Pull menu, and the remotes tab's mirror toggle", async () => {
  await mount("pull-mirror");
  await page.locator(".wt-split__caret").click();
  const menu = page.locator(".pull-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitemradio")).toHaveCount(2);
  await expect(menu).toContainText("then update mirrors");
  await expect(menu.getByRole("menuitemcheckbox")).toHaveCount(1);
  await shot(".shot-frame", "pull-menu-mirror");
  await page.keyboard.press("Escape");

  await mount("remotes-mirror");
  await expect(page.locator(".refs-remotes")).toBeVisible();
  await expect(page.locator(".refs-remote-card__mirror")).toHaveText(["mirror"]);
  await expect(page.locator(".refs-remote-card__sync input")).toHaveCount(2);
  await shot(".refs-browser", "remotes-mirror");
});
